//! Plots live in workspaces on the server:
//!
//! ```text
//! <data>/plots/<plotId>/
//!   source.laz     the original file, never modified
//!   plot.json      name, fingerprint, creation time, point count
//!   session.json   editing mode, selected field, review progress, class lists
//!   edits.log      append-only edit operations
//! ```
//!
//! The plot ID is the start of the file's SHA-256 fingerprint, so importing the
//! same file again resumes its workspace.

use std::{
    fs::{File, OpenOptions},
    io::{BufReader, Seek, SeekFrom, Write},
    path::{Path, PathBuf},
    sync::Mutex,
    time::{SystemTime, UNIX_EPOCH},
};

use serde::{Deserialize, Serialize};
use ts_rs::TS;

use crate::{
    cloud::{Cloud, FieldEdits, FieldInfo, fingerprint},
    edits::{self, EditError, EditOperation, EditState, LabelEntry},
    project::ProjectManifest,
};

const SOURCE: &str = "source.laz";
const INFO: &str = "plot.json";
const SESSION: &str = "session.json";
const LOG: &str = "edits.log";
const ID_LENGTH: usize = 16;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct PlotInfo {
    name: String,
    fingerprint: String,
    created_at: u64,
    point_count: usize,
}

/// A plot in the list of workspaces.
#[derive(Debug, Clone, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct PlotSummary {
    pub id: String,
    pub name: String,
    #[ts(type = "number")]
    pub point_count: usize,
    /// Milliseconds since the Unix epoch.
    #[ts(type = "number")]
    pub updated_at: u64,
    pub edited: bool,
}

/// Everything the viewer needs to open a plot.
#[derive(Clone, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct PlotDetails {
    pub id: String,
    pub name: String,
    pub fingerprint: String,
    #[ts(type = "number")]
    pub point_count: usize,
    #[ts(type = "[[number, number, number], [number, number, number]]")]
    pub bounds: [[f64; 3]; 2],
    pub has_rgb: bool,
    pub fields: Vec<FieldInfo>,
    pub session: Option<ProjectManifest>,
    /// The `seq` of the last applied edit. The next edit uses `editSeq + 1`.
    #[ts(type = "number")]
    pub edit_seq: u64,
    /// True when an import found an existing workspace for the same file.
    pub resumed: bool,
    /// Class names from the library's manifest, by field name and label.
    pub class_names: std::collections::BTreeMap<String, std::collections::BTreeMap<String, String>>,
}

#[derive(Debug, Clone, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct LabelTable {
    #[ts(type = "number")]
    pub seq: u64,
    pub labels: Vec<LabelEntry>,
}

#[derive(Debug, Clone, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct FreeLabels {
    /// The next unused label for a new instance.
    pub next: Option<String>,
    /// The value written for points that belong to no instance.
    pub unassigned: Option<String>,
}

pub struct Workspaces {
    root: PathBuf,
}

/// The kind of file an import holds.
pub enum Import {
    Cloud,
    Project,
}

/// The plot ID for a file's SHA-256 fingerprint.
pub fn plot_id(fingerprint: &str) -> String {
    fingerprint.chars().take(ID_LENGTH).collect()
}

fn now() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |time| time.as_millis() as u64)
}

fn modified(path: &Path) -> Option<u64> {
    let time = path.metadata().ok()?.modified().ok()?;
    Some(time.duration_since(UNIX_EPOCH).ok()?.as_millis() as u64)
}

pub(crate) fn write_atomic(path: &Path, bytes: &[u8]) -> Result<(), String> {
    let directory = path.parent().ok_or("Invalid workspace path.")?;
    let mut temp = tempfile::NamedTempFile::new_in(directory).map_err(|error| error.to_string())?;
    temp.write_all(bytes).map_err(|error| error.to_string())?;
    temp.persist(path).map_err(|error| error.to_string())?;
    Ok(())
}

impl Workspaces {
    /// Uses `POINT_CLOUD_DATA_DIR`, else the per-user data folder, else `./point-cloud-data`.
    pub fn from_env() -> Result<Self, String> {
        let root = std::env::var_os("POINT_CLOUD_DATA_DIR")
            .map(PathBuf::from)
            .or_else(|| {
                std::env::var_os("LOCALAPPDATA")
                    .map(|base| PathBuf::from(base).join("point-cloud-tool"))
            })
            .or_else(|| {
                std::env::var_os("XDG_DATA_HOME")
                    .map(PathBuf::from)
                    .or_else(|| {
                        std::env::var_os("HOME")
                            .map(|home| PathBuf::from(home).join(".local/share"))
                    })
                    .map(|base| base.join("point-cloud-tool"))
            })
            .unwrap_or_else(|| PathBuf::from("point-cloud-data"));
        Self::new(root.join("plots"))
    }

    pub fn new(root: PathBuf) -> Result<Self, String> {
        std::fs::create_dir_all(&root)
            .map_err(|error| format!("Could not create {}: {error}", root.display()))?;
        Ok(Self { root })
    }

    pub fn root(&self) -> &Path {
        &self.root
    }

    fn directory(&self, id: &str) -> Result<PathBuf, String> {
        if id.len() != ID_LENGTH || !id.bytes().all(|byte| byte.is_ascii_hexdigit()) {
            return Err("This plot does not exist.".into());
        }
        let directory = self.root.join(id);
        if !directory.join(INFO).is_file() {
            return Err("This plot does not exist.".into());
        }
        Ok(directory)
    }

    pub fn list(&self) -> Vec<PlotSummary> {
        let mut plots: Vec<_> = std::fs::read_dir(&self.root)
            .into_iter()
            .flatten()
            .flatten()
            .filter_map(|entry| {
                let id = entry.file_name().to_str()?.to_owned();
                let directory = self.directory(&id).ok()?;
                let info: PlotInfo =
                    serde_json::from_slice(&std::fs::read(directory.join(INFO)).ok()?).ok()?;
                let log = directory.join(LOG);
                let updated_at = [modified(&log), modified(&directory.join(SESSION))]
                    .into_iter()
                    .flatten()
                    .max()
                    .unwrap_or(info.created_at);
                Some(PlotSummary {
                    id,
                    name: info.name,
                    point_count: info.point_count,
                    updated_at,
                    edited: log.metadata().is_ok_and(|meta| meta.len() > 0),
                })
            })
            .collect();
        plots.sort_by_key(|plot| std::cmp::Reverse(plot.updated_at));
        plots
    }

    /// Creates a workspace for an uploaded or local file, or finds the existing one.
    /// Returns the plot ID, whether it resumed, and the plot when it was opened anyway.
    pub fn import(
        &self,
        file: &Path,
        name: String,
        kind: Import,
    ) -> Result<(String, bool), String> {
        let (laz, manifest) = match kind {
            Import::Cloud => (None, None),
            Import::Project => {
                let (manifest, laz) = crate::project::read(file, &self.root)?;
                (Some(laz), Some(manifest))
            }
        };
        let source = laz.as_ref().map_or(file, |laz| laz.path());
        let print = fingerprint(source).map_err(|error| error.to_string())?;
        let id = plot_id(&print);
        let directory = self.root.join(&id);
        if directory.join(INFO).is_file() {
            return Ok((id, true));
        }

        // Build the workspace next to the others, then move it into place.
        let staging = tempfile::Builder::new()
            .prefix(".import-")
            .tempdir_in(&self.root)
            .map_err(|error| error.to_string())?;
        match laz {
            Some(laz) => laz
                .persist(staging.path().join(SOURCE))
                .map(drop)
                .map_err(|error| error.to_string())?,
            None => std::fs::copy(file, staging.path().join(SOURCE))
                .map(drop)
                .map_err(|error| error.to_string())?,
        }
        let cloud = Cloud::open(staging.path().join(SOURCE), 0, name.clone())?;
        let session = match manifest {
            Some(manifest) => {
                manifest.validate_fields(cloud.field_count())?;
                Some(manifest)
            }
            // Exports from earlier versions embed review progress in the LAZ.
            None => cloud.meta.review.clone().map(ProjectManifest::from_review),
        };
        let info = PlotInfo {
            name,
            fingerprint: print,
            created_at: now(),
            point_count: cloud.meta.point_count,
        };
        drop(cloud);
        let write = |file: &str, bytes: Vec<u8>| {
            std::fs::write(staging.path().join(file), bytes).map_err(|error| error.to_string())
        };
        if let Some(session) = session {
            write(
                SESSION,
                serde_json::to_vec(&session).map_err(|error| error.to_string())?,
            )?;
        }
        write(LOG, Vec::new())?;
        write(
            INFO,
            serde_json::to_vec(&info).map_err(|error| error.to_string())?,
        )?;
        let staged = staging.keep();
        std::fs::rename(&staged, &directory).map_err(|error| {
            let _ = std::fs::remove_dir_all(&staged);
            format!("Could not create the workspace: {error}")
        })?;
        Ok((id, false))
    }

    /// The plot ID a local LAS/LAZ file would get, without copying it.
    pub fn id_for(path: &Path) -> Result<String, String> {
        Ok(plot_id(
            &fingerprint(path).map_err(|error| error.to_string())?,
        ))
    }

    pub fn exists(&self, id: &str) -> bool {
        self.directory(id).is_ok()
    }

    pub fn open(&self, id: &str) -> Result<Plot, String> {
        Plot::open(id.to_owned(), self.directory(id)?)
    }

    pub fn delete(&self, id: &str) -> Result<(), String> {
        std::fs::remove_dir_all(self.directory(id)?).map_err(|error| error.to_string())
    }
}

/// A plot loaded into memory with its edit state.
pub struct Plot {
    pub id: String,
    directory: PathBuf,
    info: PlotInfo,
    pub cloud: Cloud,
    state: Mutex<PlotState>,
}

struct PlotState {
    edits: EditState,
    log: File,
    session: Option<ProjectManifest>,
}

impl Plot {
    fn open(id: String, directory: PathBuf) -> Result<Self, String> {
        let info: PlotInfo = serde_json::from_slice(
            &std::fs::read(directory.join(INFO)).map_err(|error| error.to_string())?,
        )
        .map_err(|error| format!("The workspace is damaged: {error}"))?;
        let cloud = Cloud::open(directory.join(SOURCE), 0, info.name.clone())?;
        let session = match std::fs::read(directory.join(SESSION)) {
            Ok(bytes) => Some(ProjectManifest::decode(&bytes)?),
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => None,
            Err(error) => return Err(error.to_string()),
        };
        let log_path = directory.join(LOG);
        let mut log = OpenOptions::new()
            .read(true)
            .write(true)
            .create(true)
            .truncate(false)
            .open(&log_path)
            .map_err(|error| error.to_string())?;
        let (records, complete) = edits::read_records(&mut BufReader::new(&mut log))
            .map_err(|error| error.to_string())?;
        if complete < log.metadata().map_err(|error| error.to_string())?.len() {
            eprintln!(
                "Dropping an incomplete record at the end of {}",
                log_path.display()
            );
            log.set_len(complete).map_err(|error| error.to_string())?;
        }
        let mut edits = EditState::default();
        for (op, points) in records {
            let replay = edits.check(&cloud, &op, &points).and_then(|fresh| {
                if fresh {
                    edits.apply(&cloud, &op, &points)
                } else {
                    Ok(())
                }
            });
            if let Err(error) = replay {
                return Err(format!(
                    "Could not replay edit {} of {}: {error:?}",
                    op.seq, info.name
                ));
            }
        }
        Ok(Self {
            id,
            directory,
            info,
            cloud,
            state: Mutex::new(PlotState {
                edits,
                log,
                session,
            }),
        })
    }

    fn state(&self) -> std::sync::MutexGuard<'_, PlotState> {
        self.state.lock().expect("plot state lock")
    }

    pub fn details(&self, resumed: bool) -> PlotDetails {
        let state = self.state();
        PlotDetails {
            id: self.id.clone(),
            name: self.info.name.clone(),
            fingerprint: self.info.fingerprint.clone(),
            point_count: self.cloud.meta.point_count,
            bounds: self.cloud.meta.bounds,
            has_rgb: self.cloud.meta.has_rgb,
            fields: self.cloud.meta.fields.clone(),
            session: state.session.clone(),
            edit_seq: state.edits.seq,
            resumed,
            class_names: Default::default(),
        }
    }

    pub fn name(&self) -> &str {
        &self.info.name
    }

    /// Applies an edit and appends it to the log. Returns the plot's last `seq`.
    pub fn edit(&self, op: &EditOperation, points: &[u32]) -> Result<u64, EditError> {
        let mut state = self.state();
        if state.edits.check(&self.cloud, op, points)? {
            // Log first: an edit counts once it is on disk.
            let log = &mut state.log;
            let stored = (|| {
                log.seek(SeekFrom::End(0))?;
                edits::write_record(log, op, points)?;
                log.flush()
            })();
            stored.map_err(|error| format!("Could not store the edit: {error}"))?;
            state.edits.apply(&self.cloud, op, points)?;
        }
        Ok(state.edits.seq)
    }

    /// Removes all edits and returns to the original file.
    pub fn discard_edits(&self) -> Result<(), String> {
        let mut state = self.state();
        state.log.set_len(0).map_err(|error| error.to_string())?;
        state.edits = EditState::default();
        Ok(())
    }

    pub fn set_session(&self, session: ProjectManifest) -> Result<(), String> {
        session.validate_fields(self.cloud.field_count())?;
        let bytes = serde_json::to_vec(&session).map_err(|error| error.to_string())?;
        let mut state = self.state();
        write_atomic(&self.directory.join(SESSION), &bytes)?;
        state.session = Some(session);
        Ok(())
    }

    pub fn session(&self) -> Option<ProjectManifest> {
        self.state().session.clone()
    }

    /// Current group per point as little-endian `u32`, and the label table.
    pub fn labels(&self, field: usize) -> Option<(Vec<u8>, LabelTable)> {
        let state = self.state();
        let seq = state.edits.seq;
        if let Some(edited) = state.edits.fields.get(&field) {
            let bytes = edited
                .groups()
                .iter()
                .flat_map(|group| group.to_le_bytes())
                .collect();
            return Some((
                bytes,
                LabelTable {
                    seq,
                    labels: edited.label_table(),
                },
            ));
        }
        drop(state);
        let (bytes, labels) = self.cloud.labels(field)?;
        let mut counts = vec![0_u32; labels.len() + 1];
        for chunk in bytes.chunks_exact(4) {
            counts[u32::from_le_bytes(chunk.try_into().unwrap()) as usize] += 1;
        }
        let labels = labels
            .into_iter()
            .enumerate()
            .map(|(index, label)| LabelEntry {
                group: index as u32 + 1,
                label: label.text,
                color: label.color,
                count: counts[index + 1],
            })
            .collect();
        Some((bytes.to_vec(), LabelTable { seq, labels }))
    }

    /// Colors each point by its current label.
    pub fn label_colors(&self, field: usize) -> Option<Vec<u8>> {
        const GREY: [u8; 3] = [133, 144, 153];
        let (bytes, table) = self.labels(field)?;
        let mut palette = vec![GREY];
        palette.extend(table.labels.iter().map(|label| label.color));
        Some(
            bytes
                .chunks_exact(4)
                .flat_map(|chunk| palette[u32::from_le_bytes(chunk.try_into().unwrap()) as usize])
                .collect(),
        )
    }

    pub fn free_labels(&self, field: usize) -> Option<FreeLabels> {
        let state = self.state();
        let extra: Vec<i128> = state
            .edits
            .fields
            .get(&field)
            .map(|edited| edited.used_values().collect())
            .unwrap_or_default();
        let labels = self.cloud.tree_labels(field, None, &extra)?;
        Some(FreeLabels {
            next: labels.next_tree,
            unassigned: labels.unassigned,
        })
    }

    fn edits(&self) -> Vec<FieldEdits> {
        self.state().edits.export()
    }

    pub fn export_laz(&self) -> Result<tempfile::NamedTempFile, String> {
        self.cloud.export_laz(self.edits(), None)
    }

    pub fn export_project(&self) -> Result<tempfile::NamedTempFile, String> {
        let session = self.session().unwrap_or_default();
        self.cloud.save_project(self.edits(), &session)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::edits::{EditKind, EditTarget};
    use las::{Builder, Point, Vlr, Writer, point::Format};

    /// Writes a LAS file with an `i64` Extra Bytes field `instance_id` (missing value -1).
    fn fixture(path: &Path, labels: &[i64]) {
        let mut builder = Builder::from((1, 4));
        builder.point_format = Format::new(6).unwrap();
        builder.point_format.extra_bytes = 8;
        let mut descriptor = vec![0; 192];
        descriptor[2] = 8;
        descriptor[3] = 1;
        descriptor[4..15].copy_from_slice(b"instance_id");
        descriptor[40..48].copy_from_slice(&(-1_i64).to_le_bytes());
        builder.vlrs.push(Vlr {
            user_id: "LASF_Spec".into(),
            record_id: 4,
            data: descriptor,
            ..Vlr::default()
        });
        let mut writer = Writer::from_path(path, builder.into_header().unwrap()).unwrap();
        for (index, label) in labels.iter().enumerate() {
            writer
                .write_point(Point {
                    x: index as f64,
                    gps_time: Some(0.0),
                    extra_bytes: label.to_le_bytes().to_vec(),
                    ..Point::default()
                })
                .unwrap();
        }
        writer.close().unwrap();
    }

    fn assign(seq: u64, field: usize, label: &str) -> EditOperation {
        EditOperation {
            seq,
            field,
            kind: EditKind::Assign,
            to: Some(EditTarget::Label(label.into())),
        }
    }

    fn history(seq: u64, field: usize, kind: EditKind) -> EditOperation {
        EditOperation {
            seq,
            field,
            kind,
            to: None,
        }
    }

    fn groups_as_labels(plot: &Plot, field: usize) -> Vec<String> {
        let (bytes, table) = plot.labels(field).unwrap();
        bytes
            .chunks_exact(4)
            .map(
                |chunk| match u32::from_le_bytes(chunk.try_into().unwrap()) {
                    0 => "-".into(),
                    group => table.labels[group as usize - 1].label.clone(),
                },
            )
            .collect()
    }

    #[test]
    fn imports_resume_and_replay_edits_after_reopening() {
        let directory = tempfile::tempdir().unwrap();
        let source = directory.path().join("trees.las");
        fixture(&source, &[1, 1, 2, 2, -1]);
        let workspaces = Workspaces::new(directory.path().join("plots")).unwrap();
        let (id, resumed) = workspaces
            .import(&source, "trees.las".into(), Import::Cloud)
            .unwrap();
        assert!(!resumed);
        assert_eq!(
            workspaces
                .import(&source, "again.las".into(), Import::Cloud)
                .unwrap(),
            (id.clone(), true)
        );
        assert_eq!(Workspaces::id_for(&source).unwrap(), id);

        let plot = workspaces.open(&id).unwrap();
        let field = plot
            .cloud
            .meta
            .fields
            .iter()
            .find(|field| field.name == "instance_id")
            .unwrap()
            .id;
        assert_eq!(groups_as_labels(&plot, field), ["1", "1", "2", "2", "-"]);

        assert_eq!(plot.edit(&assign(1, field, "2"), &[0]).unwrap(), 1);
        // A new label, as after a split, and points that already have the label.
        assert_eq!(plot.edit(&assign(2, field, "3"), &[3, 4]).unwrap(), 2);
        let unassign = EditOperation {
            seq: 3,
            field,
            kind: EditKind::Assign,
            to: Some(EditTarget::Unassigned),
        };
        plot.edit(&unassign, &[1]).unwrap();
        plot.edit(&history(4, field, EditKind::Undo), &[]).unwrap();
        // Retrying an applied edit is harmless; skipping ahead is rejected.
        assert_eq!(
            plot.edit(&history(4, field, EditKind::Undo), &[]).unwrap(),
            4
        );
        assert!(matches!(
            plot.edit(&history(9, field, EditKind::Undo), &[]),
            Err(EditError::OutOfOrder(5))
        ));
        assert!(matches!(
            plot.edit(&assign(5, field, "1.5"), &[0]),
            Err(EditError::Invalid(_))
        ));
        assert!(matches!(
            plot.edit(&assign(5, field, "1"), &[2, 1]),
            Err(EditError::Invalid(_))
        ));
        let expected = ["2", "1", "2", "3", "3"];
        assert_eq!(groups_as_labels(&plot, field), expected);
        assert_eq!(plot.free_labels(field).unwrap().next.as_deref(), Some("4"));
        let table = plot.labels(field).unwrap().1;
        assert_eq!(table.seq, 4);
        assert_eq!(
            table
                .labels
                .iter()
                .map(|label| label.count)
                .collect::<Vec<_>>(),
            [1, 2, 2]
        );
        plot.set_session(
            ProjectManifest::decode(
                br#"{"version":1,"selectedInstanceField":null,"mode":"instances"}"#,
            )
            .unwrap(),
        )
        .unwrap();
        drop(plot);

        let reopened = workspaces.open(&id).unwrap();
        assert_eq!(groups_as_labels(&reopened, field), expected);
        assert_eq!(reopened.details(false).edit_seq, 4);
        assert!(reopened.details(false).session.is_some());
        // Redo still works after replaying, since the history is part of the log.
        reopened
            .edit(&history(5, field, EditKind::Redo), &[])
            .unwrap();
        assert_eq!(
            groups_as_labels(&reopened, field),
            ["2", "-", "2", "3", "3"]
        );

        let exported = reopened.export_laz().unwrap();
        let saved = Cloud::read(exported.path(), 0, "export.laz".into()).unwrap();
        let labels: Vec<_> = (0..5)
            .map(|point| {
                saved
                    .instance(field, point)
                    .unwrap()
                    .1
                    .unwrap_or_else(|| "-".into())
            })
            .collect();
        assert_eq!(labels, ["2", "-", "2", "3", "3"]);

        let summary = &workspaces.list()[0];
        assert!(summary.edited && summary.id == id && summary.point_count == 5);
        reopened.discard_edits().unwrap();
        assert_eq!(
            groups_as_labels(&reopened, field),
            ["1", "1", "2", "2", "-"]
        );
        drop(reopened);
        assert_eq!(workspaces.open(&id).unwrap().details(false).edit_seq, 0);
        workspaces.delete(&id).unwrap();
        assert!(workspaces.list().is_empty() && workspaces.open(&id).is_err());
    }

    #[test]
    fn drops_a_cut_off_log_record_and_rejects_bad_ids() {
        let directory = tempfile::tempdir().unwrap();
        let source = directory.path().join("trees.las");
        fixture(&source, &[1, 2]);
        let workspaces = Workspaces::new(directory.path().join("plots")).unwrap();
        let (id, _) = workspaces
            .import(&source, "trees.las".into(), Import::Cloud)
            .unwrap();
        let plot = workspaces.open(&id).unwrap();
        let field = plot.cloud.field_count() - 1;
        plot.edit(&assign(1, field, "2"), &[0]).unwrap();
        drop(plot);
        let log = workspaces.root().join(&id).join(LOG);
        let complete = std::fs::metadata(&log).unwrap().len();
        let mut file = OpenOptions::new().append(true).open(&log).unwrap();
        file.write_all(&[9, 0, 0, 0, b'{']).unwrap();
        drop(file);

        let plot = workspaces.open(&id).unwrap();
        assert_eq!(plot.details(false).edit_seq, 1);
        assert_eq!(std::fs::metadata(&log).unwrap().len(), complete);
        assert_eq!(plot.edit(&assign(2, field, "1"), &[1]).unwrap(), 2);

        for id in ["", "../etc", "zzzzzzzzzzzzzzzz", "0123456789abcdef"] {
            assert!(workspaces.open(id).is_err());
        }
    }
}
