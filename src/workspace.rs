//! Plots live in workspaces on the server:
//!
//! ```text
//! <data>/plots/<plotId>/
//!   source.laz     the original file, never modified
//!   plot.json      name, fingerprint, creation time, point count
//!   session.json   editing mode, selected field, review progress, class lists
//!   area.bin       the points the viewer works on, if it isolated part of the plot
//!   camera.json    where the viewer's camera was
//!   areas/         areas saved under a name: index.json lists them, <id>.bin holds
//!                  each one's points in the format of area.bin
//!   history.log    append-only edit operations
//!   history.before-compact.log   the history log before it was last compacted
//!   labels.json    where the original labels came from, if the import brought it
//!   edits.v1.log   the edit log of earlier versions, kept after moving it into history.log
//! ```
//!
//! The plot ID is the start of the file's SHA-256 fingerprint, so importing the
//! same file again resumes its workspace.

use std::{
    fs::{File, OpenOptions},
    io::{Seek, SeekFrom, Write},
    path::{Path, PathBuf},
    sync::Mutex,
    time::{SystemTime, UNIX_EPOCH},
};

use serde::{Deserialize, Serialize};
use ts_rs::TS;

use crate::{
    area::{
        self, AREA_MAGIC, CameraView, Coverage, DoneMark, MAX_SAVED_AREAS, RenameArea, SaveArea,
        SavedArea,
    },
    cloud::{Cloud, FieldEdits, FieldInfo, fingerprint},
    edits::{
        self, EditError, EditKind, EditOperation, EditState, HistoryInfo, LOG_MAGIC, LabelEntry,
    },
    labels,
    legacy::{self, LegacyOperation},
    project::ProjectManifest,
};

const SOURCE: &str = "source.laz";
const INFO: &str = "plot.json";
const SESSION: &str = "session.json";
const LOG: &str = "history.log";
const AREA: &str = "area.bin";
const CAMERA: &str = "camera.json";
const AREAS: &str = "areas";
const AREAS_INDEX: &str = "index.json";
/// The history log as it was before the last compaction.
const COMPACT_BACKUP: &str = "history.before-compact.log";
/// The edit log of earlier versions. Opening a plot moves it into the history log
/// and renames it, so servers of earlier versions don't see the old edits as current.
const LEGACY_LOG: &str = "edits.log";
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
    /// The history of each field that has commits or an open transaction.
    pub history: Vec<HistoryInfo>,
    /// True when an import found an existing workspace for the same file.
    pub resumed: bool,
    /// How many points the viewer's area holds; null when it works on the whole plot.
    /// `GET …/area` sends them.
    pub area_points: Option<u32>,
    /// Where the viewer's camera was last.
    pub camera: Option<CameraView>,
    /// Areas saved under a name, oldest first.
    pub areas: Vec<SavedArea>,
    /// Class names from the library's manifest, by field name and label.
    pub class_names: std::collections::BTreeMap<String, std::collections::BTreeMap<String, String>>,
    /// The tutorial of a library file (`<name>.tutorial.json` next to it), or null.
    #[ts(type = "unknown")]
    pub tutorial: Option<serde_json::Value>,
    /// Whether the edit log may be compacted: not once an edit recorded its source,
    /// which evaluating annotation errors needs whole.
    pub compactable: bool,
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
    /// When several were asked for: that many unused labels, `next` first, or fewer when
    /// the field runs out.
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub several: Option<Vec<String>>,
}

/// What compacting a plot's edit log did.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct CompactResult {
    /// The size of the log before, in bytes.
    #[ts(type = "number")]
    pub before: u64,
    /// The size of the log after, in bytes.
    #[ts(type = "number")]
    pub after: u64,
}

pub struct Workspaces {
    root: PathBuf,
}

/// The kind of file an import holds.
#[derive(Clone, Copy, PartialEq, Eq)]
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

/// Reads a file that only restores the view. A missing file gives `None`; one that
/// can't be read or decoded is renamed to `<name>.damaged` and gives `None`, so the
/// plot still opens and the next save starts over.
fn read_view_file<T>(path: &Path, decode: impl FnOnce(&[u8]) -> Result<T, String>) -> Option<T> {
    let result = match std::fs::read(path) {
        Ok(bytes) => decode(&bytes),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return None,
        Err(error) => Err(error.to_string()),
    };
    result
        .inspect_err(|error| {
            eprintln!("Setting aside {}: {error}", path.display());
            let mut damaged = path.as_os_str().to_owned();
            damaged.push(".damaged");
            let _ = std::fs::rename(path, damaged);
        })
        .ok()
}

/// Why a saved area could not be read or changed.
#[derive(Debug)]
pub enum AreaError {
    Missing(String),
    Conflict(String),
    Invalid(String),
    Internal(String),
}

fn saved_area_file(id: u32) -> String {
    format!("{id}.bin")
}

/// The ranges of an area file (`area.bin` or a saved area), checked against the plot.
fn decode_area(bytes: &[u8], point_count: usize) -> Result<(Vec<u8>, u32), String> {
    let ranges = bytes.strip_prefix(AREA_MAGIC).ok_or("Unknown format.")?;
    Ok((ranges.to_vec(), area::validate(ranges, point_count)?))
}

fn encode_area(ranges: &[u8]) -> Vec<u8> {
    [&AREA_MAGIC[..], ranges].concat()
}

/// Writes saved areas into a plot's `areas` folder.
fn write_saved_areas(directory: &Path, areas: &[(SavedArea, Vec<u8>)]) -> Result<(), String> {
    let folder = directory.join(AREAS);
    std::fs::create_dir_all(&folder).map_err(|error| error.to_string())?;
    for (area, ranges) in areas {
        write_atomic(&folder.join(saved_area_file(area.id)), &encode_area(ranges))?;
    }
    let index: Vec<_> = areas.iter().map(|(area, _)| area.clone()).collect();
    let bytes = serde_json::to_vec(&index).map_err(|error| error.to_string())?;
    write_atomic(&folder.join(AREAS_INDEX), &bytes)
}

/// Writes the history log of a plot without one: empty, or with the edits of an
/// earlier version's log as commits.
fn migrate_legacy_log(cloud: &Cloud, directory: &Path) -> Result<(), String> {
    let legacy = match std::fs::read(directory.join(LEGACY_LOG)) {
        Ok(bytes) => bytes,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Vec::new(),
        Err(error) => return Err(error.to_string()),
    };
    let mut bytes = LOG_MAGIC.to_vec();
    if !legacy.is_empty() {
        let (records, _) = edits::read_records::<LegacyOperation>(&legacy, 0)?;
        let (_, log) = legacy::migrate(cloud, records)?;
        for (op, points) in &log {
            edits::write_record(&mut bytes, op, points).map_err(|error| error.to_string())?;
        }
        eprintln!(
            "Moved {} edits of {} into the history",
            log.len(),
            directory.display()
        );
    }
    write_atomic(&directory.join(LOG), &bytes)
}

/// Renames an earlier version's edit log once the history log holds its edits. A
/// server of an earlier version may also have written one since; it is kept too.
fn set_aside_legacy_log(directory: &Path) -> Result<(), String> {
    let legacy = directory.join(LEGACY_LOG);
    let Ok(meta) = legacy.metadata() else {
        return Ok(());
    };
    if meta.len() == 0 {
        return std::fs::remove_file(&legacy).map_err(|error| error.to_string());
    }
    let backup = (1..)
        .map(|number| {
            directory.join(if number == 1 {
                "edits.v1.log".to_owned()
            } else {
                format!("edits.v1-{number}.log")
            })
        })
        .find(|path| !path.exists())
        .unwrap();
    eprintln!("Keeping the earlier edit log as {}", backup.display());
    std::fs::rename(&legacy, &backup).map_err(|error| error.to_string())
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
                let legacy = directory.join(LEGACY_LOG);
                let updated_at = [
                    modified(&log),
                    modified(&legacy),
                    modified(&directory.join(SESSION)),
                ]
                .into_iter()
                .flatten()
                .max()
                .unwrap_or(info.created_at);
                Some(PlotSummary {
                    id,
                    name: info.name,
                    point_count: info.point_count,
                    updated_at,
                    edited: log
                        .metadata()
                        .is_ok_and(|meta| meta.len() > LOG_MAGIC.len() as u64)
                        || legacy.metadata().is_ok_and(|meta| meta.len() > 0),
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
        let (laz, manifest, areas) = match kind {
            Import::Cloud => (None, None, Vec::new()),
            Import::Project => {
                let project = crate::project::read(file, &self.root)?;
                (Some(project.cloud), Some(project.manifest), project.areas)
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
        let point_count = cloud.meta.point_count;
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
        for (area, ranges) in &areas {
            if area::validate(ranges, point_count)? != area.points {
                return Err(format!("Saved area {:?} doesn't fit the cloud.", area.name));
            }
        }
        if !areas.is_empty() {
            write_saved_areas(staging.path(), &areas)?;
        }
        if let Some(session) = session {
            write(
                SESSION,
                serde_json::to_vec(&session).map_err(|error| error.to_string())?,
            )?;
        }
        write(LOG, LOG_MAGIC.to_vec())?;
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

    /// Whether a plot has a labels file (see `labels.rs`).
    pub fn has_labels(&self, id: &str) -> bool {
        self.directory(id)
            .is_ok_and(|directory| directory.join(labels::FILE).exists())
    }

    pub fn open(&self, id: &str) -> Result<Plot, String> {
        self.open_with(id, &Default::default())
    }

    /// Opens a plot whose integer fields use the given labels for unassigned points,
    /// unless the file declares its own (see `Cloud::assume_unassigned`).
    pub fn open_with(
        &self,
        id: &str,
        unassigned: &std::collections::BTreeMap<String, i64>,
    ) -> Result<Plot, String> {
        Plot::open(id.to_owned(), self.directory(id)?, unassigned)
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
    /// The area's ranges and how many points they hold.
    area: Option<(Vec<u8>, u32)>,
    camera: Option<CameraView>,
    saved: Vec<SavedArea>,
}

impl Plot {
    fn open(
        id: String,
        directory: PathBuf,
        unassigned: &std::collections::BTreeMap<String, i64>,
    ) -> Result<Self, String> {
        let info: PlotInfo = serde_json::from_slice(
            &std::fs::read(directory.join(INFO)).map_err(|error| error.to_string())?,
        )
        .map_err(|error| format!("The workspace is damaged: {error}"))?;
        let mut cloud = Cloud::open(directory.join(SOURCE), 0, info.name.clone())?;
        cloud.assume_unassigned(unassigned);
        let session = match std::fs::read(directory.join(SESSION)) {
            Ok(bytes) => Some(ProjectManifest::decode(&bytes)?),
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => None,
            Err(error) => return Err(error.to_string()),
        };
        let point_count = cloud.meta.point_count;
        // The area and the camera only restore the view, so a damaged file is set aside, not fatal.
        let area = read_view_file(&directory.join(AREA), |bytes| {
            decode_area(bytes, point_count)
        });
        let camera = read_view_file(&directory.join(CAMERA), CameraView::decode);
        let saved = read_view_file(&directory.join(AREAS).join(AREAS_INDEX), |bytes| {
            let saved: Vec<SavedArea> =
                serde_json::from_slice(bytes).map_err(|error| error.to_string())?;
            area::validate_saved(&saved)?;
            Ok(saved)
        })
        .unwrap_or_default();
        let log_path = directory.join(LOG);
        if !log_path.exists() {
            migrate_legacy_log(&cloud, &directory)
                .map_err(|error| format!("Could not open the edits of {}: {error}", info.name))?;
        }
        set_aside_legacy_log(&directory)?;
        let bytes = std::fs::read(&log_path).map_err(|error| error.to_string())?;
        if !bytes.starts_with(LOG_MAGIC) {
            return Err(format!("The edit log of {} is damaged.", info.name));
        }
        let (records, complete) = edits::read_records::<EditOperation>(&bytes, LOG_MAGIC.len())
            .map_err(|error| format!("Could not open the edits of {}: {error}", info.name))?;
        let log = OpenOptions::new()
            .read(true)
            .write(true)
            .open(&log_path)
            .map_err(|error| error.to_string())?;
        if complete < bytes.len() as u64 {
            eprintln!(
                "Dropping an incomplete record at the end of {}",
                log_path.display()
            );
            log.set_len(complete).map_err(|error| error.to_string())?;
        }
        let edits = EditState::replay(&cloud, &records).map_err(|(seq, error)| {
            format!("Could not replay edit {seq} of {}: {error:?}", info.name)
        })?;
        Ok(Self {
            id,
            directory,
            info,
            cloud,
            state: Mutex::new(PlotState {
                edits,
                log,
                session,
                area,
                camera,
                saved,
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
            history: state.edits.history(),
            resumed,
            area_points: state.area.as_ref().map(|(_, points)| *points),
            camera: state.camera,
            areas: state.saved.clone(),
            class_names: state
                .session
                .as_ref()
                .map(|session| session.class_names().clone())
                .unwrap_or_default(),
            tutorial: None,
            compactable: state.edits.compactable().is_ok(),
        }
    }

    /// Keeps where the plot's original labels came from, as `labels.json`, when the
    /// plot has none yet. Returns whether it was stored.
    pub fn import_labels(&self, bytes: &[u8]) -> Result<bool, String> {
        let path = self.directory.join(labels::FILE);
        if path.exists() {
            return Ok(false);
        }
        labels::validate(bytes, &self.cloud.meta.fields)?;
        let mut temp = tempfile::NamedTempFile::new_in(&self.directory).map_err(|error| error.to_string())?;
        temp.write_all(bytes).map_err(|error| error.to_string())?;
        temp.persist(&path).map_err(|error| error.to_string())?;
        Ok(true)
    }

    /// The area's ranges, if the viewer works on part of the plot.
    pub fn area(&self) -> Option<Vec<u8>> {
        self.state().area.as_ref().map(|(ranges, _)| ranges.clone())
    }

    /// Stores the area the viewer works on; `None` returns to the whole plot.
    pub fn set_area(&self, ranges: Option<Vec<u8>>) -> Result<(), String> {
        let path = self.directory.join(AREA);
        let Some(ranges) = ranges else {
            let mut state = self.state();
            match std::fs::remove_file(&path) {
                Ok(()) => {}
                Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
                Err(error) => return Err(error.to_string()),
            }
            state.area = None;
            return Ok(());
        };
        let points = area::validate(&ranges, self.cloud.meta.point_count)?;
        let mut state = self.state();
        write_atomic(&path, &[&AREA_MAGIC[..], &ranges].concat())?;
        state.area = Some((ranges, points));
        Ok(())
    }

    pub fn set_camera(&self, camera: CameraView) -> Result<(), String> {
        let bytes = serde_json::to_vec(&camera).map_err(|error| error.to_string())?;
        let mut state = self.state();
        write_atomic(&self.directory.join(CAMERA), &bytes)?;
        state.camera = Some(camera);
        Ok(())
    }

    /// The points of a saved area, as ranges.
    pub fn saved_area(&self, id: u32) -> Result<Vec<u8>, AreaError> {
        if !self.state().saved.iter().any(|area| area.id == id) {
            return Err(AreaError::Missing(format!("There is no saved area {id}.")));
        }
        self.read_saved_area(id)
    }

    /// Reads a saved area's ranges without the state lock, so callers may hold it.
    fn read_saved_area(&self, id: u32) -> Result<Vec<u8>, AreaError> {
        let path = self.directory.join(AREAS).join(saved_area_file(id));
        let bytes = std::fs::read(&path).map_err(|error| AreaError::Internal(error.to_string()))?;
        decode_area(&bytes, self.cloud.meta.point_count)
            .map(|(ranges, _)| ranges)
            .map_err(|error| AreaError::Internal(format!("Saved area {id} is damaged: {error}")))
    }

    /// Saves the current area under a name. With `replace`, the current area replaces
    /// that saved area's points, name, and camera instead.
    pub fn save_area(
        &self,
        request: SaveArea,
        replace: Option<u32>,
    ) -> Result<SavedArea, AreaError> {
        let name = area::area_name(&request.name).map_err(AreaError::Invalid)?;
        request.camera.validate().map_err(AreaError::Invalid)?;
        let mut state = self.state();
        let Some((ranges, points)) = state.area.clone() else {
            return Err(AreaError::Conflict(
                "There is no area to save: isolate part of the plot first.".into(),
            ));
        };
        let time = now();
        let area = match replace {
            Some(id) => {
                let old = state
                    .saved
                    .iter()
                    .find(|area| area.id == id)
                    .ok_or_else(|| AreaError::Missing(format!("There is no saved area {id}.")))?;
                // Done marks stay only if the area lost points: added points aren't done.
                let done = match self.read_saved_area(id) {
                    Ok(old_ranges) if area::subset(&ranges, &old_ranges) => old.done.clone(),
                    _ => Default::default(),
                };
                SavedArea {
                    id,
                    name,
                    camera: request.camera,
                    points,
                    created_at: old.created_at,
                    updated_at: time,
                    done,
                }
            }
            None => {
                if state.saved.len() >= MAX_SAVED_AREAS {
                    return Err(AreaError::Conflict(format!(
                        "A plot keeps at most {MAX_SAVED_AREAS} saved areas; delete one first."
                    )));
                }
                let id = state
                    .saved
                    .iter()
                    .map(|area| area.id)
                    .max()
                    .map_or(1, |id| id + 1);
                SavedArea {
                    id,
                    name,
                    camera: request.camera,
                    points,
                    created_at: time,
                    updated_at: time,
                    done: Default::default(),
                }
            }
        };
        let folder = self.directory.join(AREAS);
        std::fs::create_dir_all(&folder).map_err(|error| AreaError::Internal(error.to_string()))?;
        write_atomic(
            &folder.join(saved_area_file(area.id)),
            &encode_area(&ranges),
        )
        .map_err(AreaError::Internal)?;
        let mut saved = state.saved.clone();
        match saved.iter_mut().find(|entry| entry.id == area.id) {
            Some(entry) => *entry = area.clone(),
            None => saved.push(area.clone()),
        }
        self.write_saved_index(&saved)?;
        state.saved = saved;
        Ok(area)
    }

    pub fn saved_areas(&self) -> Vec<SavedArea> {
        self.state().saved.clone()
    }

    fn field_name(&self, field: usize) -> Result<String, AreaError> {
        self.cloud
            .meta
            .fields
            .get(field)
            .map(|field| field.name.clone())
            .ok_or_else(|| AreaError::Missing(format!("There is no field {field}.")))
    }

    /// Marks a saved area done for a field, or not done. Marking it done again clears
    /// its changed mark.
    pub fn set_done(&self, id: u32, field: usize, done: bool) -> Result<SavedArea, AreaError> {
        let name = self.field_name(field)?;
        let mut state = self.state();
        let mut saved = state.saved.clone();
        let area = saved
            .iter_mut()
            .find(|area| area.id == id)
            .ok_or_else(|| AreaError::Missing(format!("There is no saved area {id}.")))?;
        if done {
            area.done.insert(
                name,
                DoneMark {
                    at: now(),
                    changed: false,
                },
            );
        } else {
            area.done.remove(&name);
        }
        let area = area.clone();
        self.write_saved_index(&saved)?;
        state.saved = saved;
        Ok(area)
    }

    /// The union of the areas done for a field.
    fn done_union(&self, field: usize) -> Result<(Vec<(u64, u64)>, u32), AreaError> {
        let name = self.field_name(field)?;
        let done: Vec<u32> = self
            .state()
            .saved
            .iter()
            .filter(|area| area.done.contains_key(&name))
            .map(|area| area.id)
            .collect();
        let ranges = done
            .iter()
            .map(|id| self.saved_area(*id))
            .collect::<Result<Vec<_>, _>>()?;
        Ok((
            area::union(ranges.iter().map(Vec::as_slice)),
            done.len() as u32,
        ))
    }

    /// How much of the plot the areas done for a field cover.
    pub fn coverage(&self, field: usize) -> Result<Coverage, AreaError> {
        let (union, areas) = self.done_union(field)?;
        Ok(Coverage {
            points: area::count(&union) as u32,
            total: self.cloud.meta.point_count as u32,
            areas,
        })
    }

    /// The points in no area done for a field, as ranges; empty when every point is in one.
    pub fn left(&self, field: usize) -> Result<Vec<u8>, AreaError> {
        let (union, _) = self.done_union(field)?;
        Ok(area::complement(&union, self.cloud.meta.point_count))
    }

    pub fn rename_area(&self, id: u32, request: RenameArea) -> Result<SavedArea, AreaError> {
        let name = area::area_name(&request.name).map_err(AreaError::Invalid)?;
        let mut state = self.state();
        let mut saved = state.saved.clone();
        let area = saved
            .iter_mut()
            .find(|area| area.id == id)
            .ok_or_else(|| AreaError::Missing(format!("There is no saved area {id}.")))?;
        area.name = name;
        let area = area.clone();
        self.write_saved_index(&saved)?;
        state.saved = saved;
        Ok(area)
    }

    pub fn delete_saved_area(&self, id: u32) -> Result<(), AreaError> {
        let mut state = self.state();
        if !state.saved.iter().any(|area| area.id == id) {
            return Err(AreaError::Missing(format!("There is no saved area {id}.")));
        }
        let saved: Vec<_> = state
            .saved
            .iter()
            .filter(|area| area.id != id)
            .cloned()
            .collect();
        self.write_saved_index(&saved)?;
        state.saved = saved;
        let _ = std::fs::remove_file(self.directory.join(AREAS).join(saved_area_file(id)));
        Ok(())
    }

    fn write_saved_index(&self, saved: &[SavedArea]) -> Result<(), AreaError> {
        let bytes =
            serde_json::to_vec(saved).map_err(|error| AreaError::Internal(error.to_string()))?;
        write_atomic(&self.directory.join(AREAS).join(AREAS_INDEX), &bytes)
            .map_err(AreaError::Internal)
    }

    /// Every saved area with its points, for a project file. Damaged ones are left out.
    fn saved_areas_with_points(&self) -> Vec<(SavedArea, Vec<u8>)> {
        let saved = self.state().saved.clone();
        saved
            .into_iter()
            .filter_map(|area| match self.saved_area(area.id) {
                Ok(ranges) => Some((area, ranges)),
                Err(error) => {
                    eprintln!(
                        "Leaving saved area {} out of the project: {error:?}",
                        area.id
                    );
                    None
                }
            })
            .collect()
    }

    pub fn name(&self) -> &str {
        &self.info.name
    }

    /// Applies an edit and appends it to the log. Returns the plot's last `seq`.
    pub fn edit(&self, op: &EditOperation, points: &[u32]) -> Result<u64, EditError> {
        let mut state = self.state();
        if state.edits.check(&self.cloud, op, points)? {
            let op = &EditOperation {
                time: matches!(op.kind, EditKind::Commit | EditKind::Step).then(now),
                ..op.clone()
            };
            // Log first: an edit counts once it is on disk.
            let log = &mut state.log;
            let stored = (|| {
                log.seek(SeekFrom::End(0))?;
                edits::write_record(log, op, points)?;
                log.flush()
            })();
            stored.map_err(|error| format!("Could not store the edit: {error}"))?;
            state.edits.apply(&self.cloud, op, points)?;
            self.flag_changed_areas(&mut state, op);
        }
        Ok(state.edits.seq)
    }

    /// Marks the done areas whose labels an applied commit, undo, or redo changed as
    /// changed since done. The edit is stored already, so a failure is only logged.
    fn flag_changed_areas(&self, state: &mut PlotState, op: &EditOperation) {
        let PlotState { edits, saved, .. } = state;
        let changed = edits.changed_by(op);
        let mut flagged = false;
        for area in saved.iter_mut() {
            let mut ranges = None;
            for (field, points) in &changed {
                let Some(name) = self.cloud.meta.fields.get(*field).map(|field| &field.name) else {
                    continue;
                };
                let Some(mark) = area.done.get_mut(name).filter(|mark| !mark.changed) else {
                    continue;
                };
                if ranges.is_none() {
                    ranges = self.read_saved_area(area.id).ok();
                }
                if ranges
                    .as_deref()
                    .is_some_and(|ranges| area::touches(ranges, points))
                {
                    mark.changed = true;
                    flagged = true;
                }
            }
        }
        if flagged && let Err(error) = self.write_saved_index(saved) {
            eprintln!("Could not mark saved areas as changed since done: {error:?}");
        }
    }

    /// Rewrites the history log with only what the current state needs (see
    /// `EditState::compacted`), after checking that replaying the new log gives the same
    /// labels and histories. The old log is kept as `history.before-compact.log`.
    /// Commits and steps get new IDs, so viewers must reload the plot.
    /// Whether the edit log may be compacted, and why not.
    pub fn compactable(&self) -> Result<(), String> {
        self.state().edits.compactable()
    }

    pub fn compact(&self) -> Result<CompactResult, String> {
        let mut state = self.state();
        state.edits.compactable()?;
        let records = state.edits.compacted();
        let replayed = EditState::replay(&self.cloud, &records)
            .map_err(|(seq, error)| format!("The compacted log fails at edit {seq}: {error:?}"))?;
        if !state.edits.same_as(&replayed) {
            return Err("The compacted log would change the edits, so the log was left as it is.".into());
        }
        let mut bytes = LOG_MAGIC.to_vec();
        for (op, points) in &records {
            edits::write_record(&mut bytes, op, points).map_err(|error| error.to_string())?;
        }
        let path = self.directory.join(LOG);
        let backup = self.directory.join(COMPACT_BACKUP);
        let before = state.log.metadata().map_err(|error| error.to_string())?.len();
        std::fs::copy(&path, &backup).map_err(|error| error.to_string())?;
        let mut temp = tempfile::NamedTempFile::new_in(&self.directory).map_err(|error| error.to_string())?;
        temp.write_all(&bytes).map_err(|error| error.to_string())?;
        temp.as_file().sync_all().map_err(|error| error.to_string())?;
        // Windows replaces only a file nobody has open, so the log's handle is closed
        // first. Edits wait for the state lock meanwhile.
        drop(std::mem::replace(
            &mut state.log,
            File::open(&backup).map_err(|error| error.to_string())?,
        ));
        match temp.persist(&path) {
            Ok(log) => {
                // Later edits are appended to the new log.
                state.log = log;
                state.edits = replayed;
            }
            Err(error) => {
                state.log = OpenOptions::new()
                    .read(true)
                    .write(true)
                    .open(&path)
                    .map_err(|error| format!("Could not reopen the edit log: {error}"))?;
                return Err(format!("Could not replace the edit log: {}", error.error));
            }
        }
        Ok(CompactResult {
            before,
            after: bytes.len() as u64,
        })
    }

    /// Removes all edits and returns to the original file.
    pub fn discard_edits(&self) -> Result<(), String> {
        let mut state = self.state();
        state
            .log
            .set_len(LOG_MAGIC.len() as u64)
            .map_err(|error| error.to_string())?;
        state.edits = EditState::default();
        // Every label may have changed back, so no done area is sure to be done any more.
        let mut saved = state.saved.clone();
        let mut flagged = false;
        for mark in saved.iter_mut().flat_map(|area| area.done.values_mut()) {
            flagged |= !mark.changed;
            mark.changed = true;
        }
        if flagged {
            self.write_saved_index(&saved)
                .map_err(|error| format!("{error:?}"))?;
            state.saved = saved;
        }
        Ok(())
    }

    /// The changes of a commit in the binary format of `GET …/commits/{id}`.
    pub fn commit_bytes(&self, id: u64) -> Option<Vec<u8>> {
        self.state().edits.commit_bytes(id)
    }

    pub fn set_session(&self, mut session: ProjectManifest) -> Result<(), String> {
        session.validate_fields(self.cloud.field_count())?;
        let mut state = self.state();
        if let Some(stored) = &state.session {
            session.keep_class_names(stored);
        }
        let bytes = serde_json::to_vec(&session).map_err(|error| error.to_string())?;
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

    /// The next free label and the unassigned value. With `count` above 1, also that many
    /// distinct free labels, for an edit that makes several instances at once.
    pub fn free_labels(&self, field: usize, count: usize) -> Option<FreeLabels> {
        let state = self.state();
        let mut extra: Vec<i128> = state
            .edits
            .fields
            .get(&field)
            .map(|edited| edited.used_values().collect())
            .unwrap_or_default();
        let labels = self.cloud.tree_labels(field, None, &extra)?;
        let several = (count > 1).then(|| {
            let mut several = Vec::new();
            let mut next = labels.next_tree.clone();
            // Each label taken counts as used, so the next one is free as well.
            while let Some(label) = next.filter(|_| several.len() < count) {
                extra.push(label.parse().expect("free labels are integers"));
                several.push(label);
                next = self
                    .cloud
                    .tree_labels(field, None, &extra)
                    .and_then(|labels| labels.next_tree);
            }
            several
        });
        Some(FreeLabels {
            next: labels.next_tree,
            unassigned: labels.unassigned,
            several,
        })
    }

    fn edits(&self) -> Vec<FieldEdits> {
        self.state().edits.export()
    }

    pub fn export_laz(&self) -> Result<tempfile::NamedTempFile, String> {
        self.cloud.export_laz(self.edits(), None)
    }

    /// The plot's fingerprint, which the library matches its files by.
    pub fn fingerprint(&self) -> &str {
        &self.info.fingerprint
    }

    /// A project of the plot. `class_names` are the library's names of class values,
    /// kept in the project so it shows them where that library isn't.
    pub fn export_project(
        &self,
        class_names: std::collections::BTreeMap<String, std::collections::BTreeMap<String, String>>,
    ) -> Result<tempfile::NamedTempFile, String> {
        let mut session = self.session().unwrap_or_default();
        session.add_class_names(class_names);
        self.cloud
            .save_project(self.edits(), &session, &self.saved_areas_with_points())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::edits::{Assignment, CommitInfo, EditTarget};
    use las::{Builder, Point, Vlr, Writer, point::Format};

    /// Writes a LAS file with two `i64` Extra Bytes fields, `instance_id` and
    /// `tree_id`, with the same labels (missing value -1).
    fn fixture(path: &Path, labels: &[i64]) {
        let mut builder = Builder::from((1, 4));
        builder.point_format = Format::new(6).unwrap();
        builder.point_format.extra_bytes = 16;
        let mut descriptors = Vec::new();
        for name in [&b"instance_id"[..], b"tree_id"] {
            let mut descriptor = vec![0; 192];
            descriptor[2] = 8;
            descriptor[3] = 1;
            descriptor[4..4 + name.len()].copy_from_slice(name);
            descriptor[40..48].copy_from_slice(&(-1_i64).to_le_bytes());
            descriptors.extend(descriptor);
        }
        builder.vlrs.push(Vlr {
            user_id: "LASF_Spec".into(),
            record_id: 4,
            data: descriptors,
            ..Vlr::default()
        });
        let mut writer = Writer::from_path(path, builder.into_header().unwrap()).unwrap();
        for (index, label) in labels.iter().enumerate() {
            writer
                .write_point(Point {
                    x: index as f64,
                    gps_time: Some(0.0),
                    extra_bytes: [label.to_le_bytes(), label.to_le_bytes()].concat(),
                    ..Point::default()
                })
                .unwrap();
        }
        writer.close().unwrap();
    }

    /// Imports a fixture. Returns the folder to keep, the workspaces, the plot ID,
    /// and the instance field.
    fn workspace(labels: &[i64]) -> (tempfile::TempDir, Workspaces, String, usize) {
        let directory = tempfile::tempdir().unwrap();
        let source = directory.path().join("trees.las");
        fixture(&source, labels);
        let workspaces = Workspaces::new(directory.path().join("plots")).unwrap();
        let (id, _) = workspaces
            .import(&source, "trees.las".into(), Import::Cloud)
            .unwrap();
        let field = instance_field(&workspaces.open(&id).unwrap());
        (directory, workspaces, id, field)
    }

    fn instance_field(plot: &Plot) -> usize {
        plot.cloud
            .meta
            .fields
            .iter()
            .find(|field| field.name == "instance_id")
            .unwrap()
            .id
    }

    /// A commit of assignments, each a label ("-" for unassigned) and a point count.
    fn commit(seq: u64, field: usize, changes: &[(&str, u32)]) -> EditOperation {
        EditOperation {
            seq,
            kind: EditKind::Commit,
            message: Some(format!("commit {seq}")),
            changes: Some(
                changes
                    .iter()
                    .map(|(label, count)| Assignment {
                        field,
                        to: if *label == "-" {
                            EditTarget::Unassigned
                        } else {
                            EditTarget::Label((*label).into())
                        },
                        count: *count,
                    })
                    .collect(),
            ),
            field: None,
            commit: None,
            step: None,
            time: None,
            source: None,
        }
    }

    fn history(seq: u64, kind: EditKind, commit: u64) -> EditOperation {
        EditOperation {
            seq,
            kind,
            message: None,
            changes: None,
            field: None,
            commit: Some(commit),
            step: None,
            time: None,
            source: None,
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

    /// The history of a field.
    fn field_history(plot: &Plot, field: usize) -> Option<HistoryInfo> {
        plot.details(false)
            .history
            .into_iter()
            .find(|history| history.field == field)
    }

    /// The head and the commit IDs of the history of the only edited field.
    fn commit_ids(plot: &Plot) -> (usize, Vec<u64>) {
        let history = plot.details(false).history;
        assert!(history.len() <= 1);
        history.first().map_or((0, vec![]), |history| {
            (
                history.head,
                history.commits.iter().map(|commit| commit.id).collect(),
            )
        })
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
        assert!(!workspaces.list()[0].edited);

        let plot = workspaces.open(&id).unwrap();
        let field = instance_field(&plot);
        assert_eq!(groups_as_labels(&plot, field), ["1", "1", "2", "2", "-"]);

        assert_eq!(plot.edit(&commit(1, field, &[("2", 1)]), &[0]).unwrap(), 1);
        // A new label, as after a split, and points that already have the label.
        assert_eq!(
            plot.edit(&commit(2, field, &[("3", 2)]), &[3, 4]).unwrap(),
            2
        );
        plot.edit(&commit(3, field, &[("-", 1)]), &[1]).unwrap();
        // Undo names the commit it takes back.
        assert!(matches!(
            plot.edit(&history(4, EditKind::Undo, 2), &[]),
            Err(EditError::Invalid(_))
        ));
        plot.edit(&history(4, EditKind::Undo, 3), &[]).unwrap();
        // Retrying an applied edit is harmless; skipping ahead is rejected.
        assert_eq!(plot.edit(&history(4, EditKind::Undo, 3), &[]).unwrap(), 4);
        assert_eq!(plot.edit(&commit(2, field, &[("3", 2)]), &[3, 4]).unwrap(), 4);
        // Another tab that numbered a different edit the same way is refused, not
        // taken for a retry.
        assert!(matches!(
            plot.edit(&history(4, EditKind::Undo, 2), &[]),
            Err(EditError::Conflict(5))
        ));
        assert!(matches!(
            plot.edit(&commit(2, field, &[("3", 2)]), &[2, 4]),
            Err(EditError::Conflict(5))
        ));
        assert!(matches!(
            plot.edit(&history(9, EditKind::Undo, 2), &[]),
            Err(EditError::OutOfOrder(5))
        ));
        for (op, points) in [
            (commit(5, field, &[("1.5", 1)]), vec![0]),
            (commit(5, field, &[("1", 2)]), vec![2, 1]),
            (commit(5, field, &[("1", 2)]), vec![1]),
            (commit(5, field, &[("1", 1)]), vec![1, 2]),
            (commit(5, field, &[]), vec![]),
            (history(5, EditKind::Redo, 2), vec![]),
        ] {
            assert!(matches!(
                plot.edit(&op, &points),
                Err(EditError::Invalid(_))
            ));
        }
        let expected = ["2", "1", "2", "3", "3"];
        assert_eq!(groups_as_labels(&plot, field), expected);
        let next = plot.free_labels(field, 1).unwrap().next;
        assert_eq!(next.as_deref(), Some("4"));
        let several = plot.free_labels(field, 3).unwrap();
        assert_eq!(several.next.as_deref(), Some("4"));
        assert_eq!(several.several.unwrap(), ["4", "5", "6"]);
        assert_eq!(plot.free_labels(field, 1).unwrap().several, None);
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
        let info = field_history(&plot, field).unwrap();
        assert_eq!((info.head, info.commits.len()), (2, 3));
        assert_eq!(info.commits[1].message, "commit 2");
        assert_eq!(info.commits[1].points, 2);
        assert_eq!(info.commits[1].fields, [field]);
        assert!(info.commits[1].time.is_some());
        // One change: point 1 went from group 1 to unassigned.
        let words: Vec<u32> = plot
            .commit_bytes(3)
            .unwrap()
            .chunks_exact(4)
            .map(|chunk| u32::from_le_bytes(chunk.try_into().unwrap()))
            .collect();
        assert_eq!(words, [1, field as u32, 0, 1, 1, 1]);
        assert!(plot.commit_bytes(7).is_none());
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
        // A retry still counts as one after replaying; another edit at its seq doesn't.
        assert_eq!(reopened.edit(&commit(2, field, &[("3", 2)]), &[3, 4]).unwrap(), 4);
        assert!(matches!(
            reopened.edit(&history(4, EditKind::Redo, 3), &[]),
            Err(EditError::Conflict(5))
        ));
        assert_eq!(commit_ids(&reopened), (2, vec![1, 2, 3]));
        assert!(reopened.details(false).session.is_some());
        // Redo still works after replaying, since the history is part of the log.
        reopened.edit(&history(5, EditKind::Redo, 3), &[]).unwrap();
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
        assert_eq!(commit_ids(&reopened), (0, vec![]));
        drop(reopened);
        assert_eq!(workspaces.open(&id).unwrap().details(false).edit_seq, 0);
        assert!(!workspaces.list()[0].edited);
        workspaces.delete(&id).unwrap();
        assert!(workspaces.list().is_empty() && workspaces.open(&id).is_err());
    }

    /// An operation that moves through the open transaction, or commits or discards it.
    fn move_op(seq: u64, kind: EditKind, step: Option<u64>) -> EditOperation {
        EditOperation {
            seq,
            kind,
            message: Some(format!("edit {seq}")),
            changes: None,
            field: None,
            commit: None,
            step,
            time: None,
            source: None,
        }
    }

    fn step(seq: u64, field: usize, changes: &[(&str, u32)]) -> EditOperation {
        EditOperation {
            kind: EditKind::Step,
            ..commit(seq, field, changes)
        }
    }

    /// The cursor and step IDs of the open transaction.
    fn steps(plot: &Plot) -> Option<(usize, Vec<u64>)> {
        let history = plot.details(false).history;
        assert!(history.len() <= 1);
        let transaction = history.into_iter().next()?.transaction?;
        Some((
            transaction.cursor,
            transaction.steps.iter().map(|step| step.id).collect(),
        ))
    }

    #[test]
    fn transactions_step_back_and_forth_and_commit_their_net_change() {
        let (_directory, workspaces, id, field) = workspace(&[1, 1, 2, 2]);
        let plot = workspaces.open(&id).unwrap();
        let edit = |op: EditOperation, points: &[u32]| plot.edit(&op, points);
        let invalid = |op: EditOperation| matches!(plot.edit(&op, &[]), Err(EditError::Invalid(_)));

        assert!(invalid(move_op(1, EditKind::Back, Some(1))));
        assert!(invalid(move_op(1, EditKind::Discard, None)));
        edit(step(1, field, &[("5", 2)]), &[0, 1]).unwrap();
        edit(step(2, field, &[("1", 1)]), &[1]).unwrap();
        edit(step(3, field, &[("2", 1)]), &[0]).unwrap();
        assert_eq!(groups_as_labels(&plot, field), ["2", "1", "2", "2"]);
        // Commit history stays out of reach while the transaction is open.
        assert!(invalid(history(4, EditKind::Undo, 1)));
        assert!(invalid(move_op(4, EditKind::Back, Some(2))));
        assert!(invalid(move_op(4, EditKind::Forward, Some(3))));
        edit(move_op(4, EditKind::Back, Some(3)), &[]).unwrap();
        edit(move_op(5, EditKind::Back, Some(2)), &[]).unwrap();
        assert_eq!(groups_as_labels(&plot, field), ["5", "5", "2", "2"]);
        edit(move_op(6, EditKind::Forward, Some(2)), &[]).unwrap();
        edit(move_op(7, EditKind::Back, Some(2)), &[]).unwrap();
        // A new step drops the steps that could be applied again.
        edit(step(8, field, &[("-", 1)]), &[3]).unwrap();
        assert_eq!(steps(&plot), Some((2, vec![1, 8])));
        assert!(plot.commit_bytes(8).is_some());
        drop(plot);

        // The open transaction survives a restart.
        let plot = workspaces.open(&id).unwrap();
        assert_eq!(groups_as_labels(&plot, field), ["5", "5", "2", "-"]);
        assert_eq!(steps(&plot), Some((2, vec![1, 8])));
        assert!(matches!(
            plot.edit(&commit(9, field, &[("1", 1)]), &[0]),
            Err(EditError::Invalid(_))
        ));
        plot.edit(&move_op(9, EditKind::Commit, None), &[]).unwrap();
        assert_eq!(steps(&plot), None);
        let info = field_history(&plot, field).unwrap();
        assert_eq!(info.head, 1);
        assert_eq!(info.commits[0].id, 9);
        assert_eq!(info.commits[0].message, "edit 9");
        assert_eq!(info.commits[0].points, 3);
        plot.edit(&history(10, EditKind::Undo, 9), &[]).unwrap();
        assert_eq!(groups_as_labels(&plot, field), ["1", "1", "2", "2"]);
        plot.edit(&history(11, EditKind::Redo, 9), &[]).unwrap();
        assert_eq!(groups_as_labels(&plot, field), ["5", "5", "2", "-"]);

        // Steps that cancel out commit nothing.
        plot.edit(&step(12, field, &[("2", 1)]), &[0]).unwrap();
        plot.edit(&step(13, field, &[("5", 1)]), &[0]).unwrap();
        plot.edit(&move_op(14, EditKind::Commit, None), &[])
            .unwrap();
        assert_eq!(commit_ids(&plot), (1, vec![9]));

        // Discarding takes back every applied step.
        plot.edit(&step(15, field, &[("1", 2)]), &[0, 3]).unwrap();
        plot.edit(&step(16, field, &[("2", 1)]), &[1]).unwrap();
        plot.edit(&move_op(17, EditKind::Back, Some(16)), &[])
            .unwrap();
        plot.edit(&move_op(18, EditKind::Discard, None), &[])
            .unwrap();
        assert_eq!(steps(&plot), None);
        assert_eq!(groups_as_labels(&plot, field), ["5", "5", "2", "-"]);
        drop(plot);
        let plot = workspaces.open(&id).unwrap();
        assert_eq!(groups_as_labels(&plot, field), ["5", "5", "2", "-"]);
        assert_eq!(commit_ids(&plot), (1, vec![9]));
    }

    #[test]
    fn each_field_has_its_own_history_and_transaction() {
        let (_directory, workspaces, id, instances) = workspace(&[1, 1, 2, 2]);
        let plot = workspaces.open(&id).unwrap();
        let classes = plot
            .cloud
            .meta
            .fields
            .iter()
            .find(|field| field.name == "tree_id")
            .unwrap()
            .id;
        let ops = |history: Option<HistoryInfo>| history.map(|history| (history.head, history.commits.iter().map(|commit| commit.id).collect::<Vec<_>>()));
        let named = |mut op: EditOperation, field: usize| {
            op.field = Some(field);
            op
        };
        plot.edit(&commit(1, instances, &[("5", 1)]), &[0]).unwrap();
        plot.edit(&commit(2, classes, &[("6", 2)]), &[0, 1]).unwrap();
        // An edit changes one field.
        let mut both = commit(3, instances, &[("5", 1), ("6", 1)]);
        both.changes.as_mut().unwrap()[1].field = classes;
        assert!(matches!(plot.edit(&both, &[1, 2]), Err(EditError::Invalid(_))));
        // Undo takes back the latest commit of its field, even with a later one in another field.
        plot.edit(&named(history(3, EditKind::Undo, 1), instances), &[]).unwrap();
        assert_eq!(groups_as_labels(&plot, instances), ["1", "1", "2", "2"]);
        assert_eq!(groups_as_labels(&plot, classes), ["6", "6", "2", "2"]);
        assert_eq!(ops(field_history(&plot, instances)), Some((0, vec![1])));
        assert_eq!(ops(field_history(&plot, classes)), Some((1, vec![2])));
        // A commit in one field keeps the redo of another.
        plot.edit(&commit(4, classes, &[("7", 1)]), &[3]).unwrap();
        assert_eq!(ops(field_history(&plot, instances)), Some((0, vec![1])));

        // Each field can have an open transaction.
        plot.edit(&step(5, instances, &[("8", 1)]), &[2]).unwrap();
        plot.edit(&step(6, classes, &[("9", 1)]), &[2]).unwrap();
        assert!(matches!(
            plot.edit(&named(move_op(7, EditKind::Back, Some(6)), instances), &[]),
            Err(EditError::Invalid(_))
        ));
        plot.edit(&named(move_op(7, EditKind::Back, Some(6)), classes), &[]).unwrap();
        // Without a field, an operation that names a step or commit finds it.
        plot.edit(&move_op(8, EditKind::Back, Some(5)), &[]).unwrap();
        plot.edit(&move_op(9, EditKind::Forward, Some(5)), &[]).unwrap();
        plot.edit(&named(move_op(10, EditKind::Commit, None), instances), &[]).unwrap();
        assert!(field_history(&plot, instances).unwrap().transaction.is_none());
        assert_eq!(field_history(&plot, classes).unwrap().transaction.unwrap().cursor, 0);
        drop(plot);
        let plot = workspaces.open(&id).unwrap();
        assert_eq!(ops(field_history(&plot, instances)), Some((1, vec![10])));
        assert_eq!(groups_as_labels(&plot, instances), ["1", "1", "8", "2"]);
        assert_eq!(groups_as_labels(&plot, classes), ["6", "6", "2", "7"]);
        assert!(field_history(&plot, classes).unwrap().transaction.is_some());
    }

    fn name_op(seq: u64, field: usize, commit: u64, name: &str) -> EditOperation {
        EditOperation {
            message: Some(name.into()),
            field: Some(field),
            ..history(seq, EditKind::Name, commit)
        }
    }

    #[test]
    fn names_commits_as_checkpoints() {
        let (_directory, workspaces, id, field) = workspace(&[1, 1, 2, 2]);
        let plot = workspaces.open(&id).unwrap();
        let name_of = |plot: &Plot| field_history(plot, field).unwrap().commits[0].name.clone();
        plot.edit(&commit(1, field, &[("5", 1)]), &[0]).unwrap();
        plot.edit(&name_op(2, field, 1, "  before review "), &[]).unwrap();
        assert_eq!(name_of(&plot).as_deref(), Some("before review"));
        // Naming changes no labels and works while a transaction is open.
        plot.edit(&step(3, field, &[("2", 1)]), &[1]).unwrap();
        plot.edit(&name_op(4, field, 1, "first"), &[]).unwrap();
        assert!(matches!(plot.edit(&name_op(5, field, 3, "a step"), &[]), Err(EditError::Invalid(_))));
        assert!(matches!(plot.edit(&name_op(5, field, 9, "unknown"), &[]), Err(EditError::Invalid(_))));
        assert!(matches!(plot.edit(&name_op(5, field, 1, &"x".repeat(201)), &[]), Err(EditError::Invalid(_))));
        drop(plot);
        let plot = workspaces.open(&id).unwrap();
        assert_eq!(name_of(&plot).as_deref(), Some("first"));
        plot.edit(&name_op(5, field, 1, " "), &[]).unwrap();
        assert_eq!(name_of(&plot), None);
    }

    #[test]
    fn compacts_the_log_without_changing_the_edits() {
        let (directory, workspaces, id, instances) = workspace(&[1, 1, 2, 2, 3]);
        let plot = workspaces.open(&id).unwrap();
        let classes = plot.cloud.meta.fields.iter().find(|field| field.name == "tree_id").unwrap().id;
        let edit = |op: EditOperation, points: &[u32]| plot.edit(&op, points).unwrap();
        let named = |mut op: EditOperation, field: usize| {
            op.field = Some(field);
            op
        };
        // Instances: commits, one undone and replaced, one undone and kept for redo,
        // a discarded transaction, a step moved back and forth, a new label, a name.
        edit(commit(1, instances, &[("5", 2)]), &[0, 1]);
        edit(commit(2, instances, &[("7", 1)]), &[4]);
        edit(named(history(3, EditKind::Undo, 2), instances), &[]);
        edit(commit(4, instances, &[("-", 1), ("2", 1)]), &[2, 2]);
        edit(step(5, instances, &[("9", 2)]), &[0, 3]);
        edit(move_op(6, EditKind::Discard, None), &[]);
        edit(commit(7, instances, &[("3", 1)]), &[1]);
        edit(named(history(8, EditKind::Undo, 7), instances), &[]);
        edit(name_op(9, instances, 4, "checkpoint"), &[]);
        // Classes: an open transaction with a step moved back, and one moved back and forth.
        edit(step(10, classes, &[("6", 1)]), &[0]);
        edit(named(move_op(11, EditKind::Back, Some(10)), classes), &[]);
        edit(named(move_op(12, EditKind::Forward, Some(10)), classes), &[]);
        edit(step(13, classes, &[("8", 2)]), &[1, 2]);
        edit(named(move_op(14, EditKind::Back, Some(13)), classes), &[]);

        let labels = |plot: &Plot| (groups_as_labels(plot, instances), groups_as_labels(plot, classes));
        let summary = |plot: &Plot| {
            plot.details(false)
                .history
                .into_iter()
                .map(|history| {
                    let commits = |list: &[CommitInfo]| {
                        list.iter()
                            .map(|commit| (commit.message.clone(), commit.points, commit.time, commit.name.clone()))
                            .collect::<Vec<_>>()
                    };
                    let transaction = history.transaction.map(|transaction| (transaction.cursor, commits(&transaction.steps)));
                    (history.field, history.head, commits(&history.commits), transaction)
                })
                .collect::<Vec<_>>()
        };
        let before = (labels(&plot), summary(&plot));
        let log = directory.path().join("plots").join(&id).join(LOG);
        let old = std::fs::read(&log).unwrap();
        let result = plot.compact().unwrap();
        assert_eq!(result.before, old.len() as u64);
        assert!(result.after < result.before);
        assert_eq!((labels(&plot), summary(&plot)), before);
        assert_eq!(std::fs::read(log.with_file_name(COMPACT_BACKUP)).unwrap(), old);

        // Edits go on from the new log, and it replays to the same state.
        let info = field_history(&plot, classes).unwrap().transaction.unwrap();
        let seq = plot.details(false).edit_seq;
        plot.edit(&named(move_op(seq + 1, EditKind::Forward, Some(info.steps[1].id)), classes), &[]).unwrap();
        let undone = field_history(&plot, instances).unwrap().commits[2].id;
        plot.edit(&named(history(seq + 2, EditKind::Redo, undone), instances), &[]).unwrap();
        let after = (labels(&plot), summary(&plot));
        drop(plot);
        let plot = workspaces.open(&id).unwrap();
        assert_eq!((labels(&plot), summary(&plot)), after);
        assert_eq!(after.0.0, ["5", "3", "2", "2", "3"]);
        assert_eq!(after.0.1, ["6", "8", "8", "2", "3"]);
    }

    #[test]
    fn commits_undo_and_redo_their_changes_together() {
        let (_directory, workspaces, id, field) = workspace(&[1, 1, 2, 2]);
        let plot = workspaces.open(&id).unwrap();
        // The first change creates label 5; the second one finds it.
        let op = commit(1, field, &[("5", 2), ("5", 1), ("2", 1)]);
        plot.edit(&op, &[0, 1, 3, 1]).unwrap();
        assert_eq!(groups_as_labels(&plot, field), ["5", "2", "2", "5"]);
        plot.edit(&history(2, EditKind::Undo, 1), &[]).unwrap();
        assert_eq!(groups_as_labels(&plot, field), ["1", "1", "2", "2"]);
        plot.edit(&history(3, EditKind::Redo, 1), &[]).unwrap();
        assert_eq!(groups_as_labels(&plot, field), ["5", "2", "2", "5"]);
        // A commit that changes nothing adds no history.
        plot.edit(&commit(4, field, &[("2", 1)]), &[1]).unwrap();
        assert_eq!(commit_ids(&plot), (1, vec![1]));
        // A new commit drops the commits that could be redone.
        plot.edit(&history(5, EditKind::Undo, 1), &[]).unwrap();
        plot.edit(&commit(6, field, &[("-", 1)]), &[0]).unwrap();
        assert_eq!(commit_ids(&plot), (1, vec![6]));
        drop(plot);
        let plot = workspaces.open(&id).unwrap();
        assert_eq!(groups_as_labels(&plot, field), ["-", "1", "2", "2"]);
        assert_eq!(commit_ids(&plot), (1, vec![6]));
    }

    #[test]
    fn drops_a_cut_off_log_record_and_rejects_bad_ids() {
        let (_directory, workspaces, id, field) = workspace(&[1, 2]);
        let plot = workspaces.open(&id).unwrap();
        plot.edit(&commit(1, field, &[("2", 1)]), &[0]).unwrap();
        drop(plot);
        let log = workspaces.root().join(&id).join(LOG);
        let complete = std::fs::metadata(&log).unwrap().len();
        let mut file = OpenOptions::new().append(true).open(&log).unwrap();
        file.write_all(&[9, 0, 0, 0, b'{']).unwrap();
        drop(file);

        let plot = workspaces.open(&id).unwrap();
        assert_eq!(plot.details(false).edit_seq, 1);
        assert_eq!(std::fs::metadata(&log).unwrap().len(), complete);
        assert_eq!(plot.edit(&commit(2, field, &[("1", 1)]), &[1]).unwrap(), 2);
        drop(plot);

        // A complete record this version can't read stops the plot from opening
        // instead of cutting the log there.
        let mut file = OpenOptions::new().append(true).open(&log).unwrap();
        let unknown = serde_json::json!({ "seq": 3, "kind": "branch" });
        edits::write_record(&mut file, &unknown, &[]).unwrap();
        drop(file);
        let length = std::fs::metadata(&log).unwrap().len();
        assert!(workspaces.open(&id).is_err());
        assert_eq!(std::fs::metadata(&log).unwrap().len(), length);

        for id in ["", "../etc", "zzzzzzzzzzzzzzzz", "0123456789abcdef"] {
            assert!(workspaces.open(id).is_err());
        }
    }

    #[test]
    fn moves_an_earlier_edit_log_into_the_history() {
        let (_directory, workspaces, id, field) = workspace(&[1, 1, 2, 2, -1]);
        let directory = workspaces.root().join(&id);
        std::fs::remove_file(directory.join(LOG)).unwrap();
        let assign = |seq: u64, to: serde_json::Value| serde_json::json!({ "seq": seq, "field": field, "kind": "assign", "to": to });
        let step =
            |seq: u64, kind: &str| serde_json::json!({ "seq": seq, "field": field, "kind": kind });
        let records = [
            (assign(1, serde_json::json!({ "label": "2" })), vec![0]),
            (assign(2, serde_json::json!({ "label": "3" })), vec![3, 4]),
            (assign(3, serde_json::json!("unassigned")), vec![1]),
            (step(4, "undo"), vec![]),
            // Clears the redo of 3 and creates label 9, which ends up unused.
            (assign(5, serde_json::json!({ "label": "9" })), vec![2]),
            (step(6, "undo"), vec![]),
            (step(7, "redo"), vec![]),
            (step(8, "undo"), vec![]),
            // A resent record is skipped, as earlier versions did.
            (step(8, "undo"), vec![]),
        ];
        let mut legacy = Vec::new();
        for (op, points) in &records {
            edits::write_record(&mut legacy, op, points).unwrap();
        }
        // A record cut short by a crash.
        legacy.extend_from_slice(&[40, 0, 0, 0]);
        std::fs::write(directory.join(LEGACY_LOG), &legacy).unwrap();
        assert!(workspaces.list()[0].edited);

        let plot = workspaces.open(&id).unwrap();
        assert_eq!(groups_as_labels(&plot, field), ["2", "1", "2", "3", "3"]);
        assert_eq!(plot.details(false).edit_seq, 2);
        let info = field_history(&plot, field).unwrap();
        assert_eq!(info.head, 2);
        let messages: Vec<_> = info
            .commits
            .iter()
            .map(|commit| commit.message.as_str())
            .collect();
        assert_eq!(
            messages,
            ["1 points → 2 (instance_id)", "2 points → 3 (instance_id)"]
        );
        assert!(info.commits.iter().all(|commit| commit.time.is_none()));
        assert!(!directory.join(LEGACY_LOG).exists());
        assert_eq!(
            std::fs::read(directory.join("edits.v1.log")).unwrap(),
            legacy
        );

        plot.edit(&history(3, EditKind::Undo, 2), &[]).unwrap();
        assert_eq!(groups_as_labels(&plot, field), ["2", "1", "2", "2", "-"]);
        drop(plot);
        let plot = workspaces.open(&id).unwrap();
        assert_eq!(groups_as_labels(&plot, field), ["2", "1", "2", "2", "-"]);
        assert_eq!(commit_ids(&plot), (1, vec![1, 2]));
        drop(plot);

        // A server of an earlier version finds no edits. An empty log it leaves is
        // removed, and one with edits is kept aside.
        std::fs::write(directory.join(LEGACY_LOG), b"").unwrap();
        drop(workspaces.open(&id).unwrap());
        assert!(!directory.join(LEGACY_LOG).exists());
        std::fs::write(directory.join(LEGACY_LOG), b"later").unwrap();
        let plot = workspaces.open(&id).unwrap();
        assert_eq!(
            std::fs::read(directory.join("edits.v1-2.log")).unwrap(),
            b"later"
        );
        assert_eq!(groups_as_labels(&plot, field), ["2", "1", "2", "2", "-"]);
    }

    #[test]
    fn keeps_an_earlier_log_it_cannot_replay() {
        let (_directory, workspaces, id, field) = workspace(&[1, 2]);
        let directory = workspaces.root().join(&id);
        std::fs::remove_file(directory.join(LOG)).unwrap();
        let mut legacy = Vec::new();
        let undo = serde_json::json!({ "seq": 1, "field": field, "kind": "undo" });
        edits::write_record(&mut legacy, &undo, &[]).unwrap();
        std::fs::write(directory.join(LEGACY_LOG), &legacy).unwrap();
        assert!(workspaces.open(&id).is_err());
        assert_eq!(std::fs::read(directory.join(LEGACY_LOG)).unwrap(), legacy);
        assert!(!directory.join(LOG).exists());
    }

    #[test]
    fn keeps_the_area_and_the_camera_across_reopening() {
        let (_directory, workspaces, id, _) = workspace(&[1, 2, 3, 4, 5]);
        let directory = workspaces.root().join(&id);
        let ranges = [1_u32, 2, 4, 1]
            .iter()
            .flat_map(|value| value.to_le_bytes())
            .collect::<Vec<_>>();
        let camera = CameraView {
            position: [1.0, 2.0, 3.0],
            target: [0.0; 3],
            rotation: [0.0, 0.0, 0.0, 1.0],
        };
        let plot = workspaces.open(&id).unwrap();
        assert!(plot.details(false).area_points.is_none());
        // Points 5 and up don't exist.
        assert!(
            plot.set_area(Some(
                [4_u32, 2].iter().flat_map(|v| v.to_le_bytes()).collect()
            ))
            .is_err()
        );
        plot.set_area(Some(ranges.clone())).unwrap();
        plot.set_camera(camera).unwrap();
        drop(plot);

        let plot = workspaces.open(&id).unwrap();
        let details = plot.details(false);
        assert_eq!(details.area_points, Some(3));
        assert_eq!(details.camera, Some(camera));
        assert_eq!(plot.area(), Some(ranges));
        // Discarding the edits keeps the view.
        plot.discard_edits().unwrap();
        assert_eq!(plot.details(false).area_points, Some(3));
        plot.set_area(None).unwrap();
        plot.set_area(None).unwrap();
        assert!(plot.area().is_none());
        drop(plot);
        assert!(!directory.join(AREA).exists());
        assert!(workspaces.open(&id).unwrap().area().is_none());
    }

    #[test]
    fn saves_areas_under_a_name_and_carries_them_into_projects() {
        let (directory, workspaces, id, _) = workspace(&[1, 2, 3, 4, 5]);
        let camera = CameraView {
            position: [1.0, 2.0, 3.0],
            target: [0.0; 3],
            rotation: [0.0, 0.0, 0.0, 1.0],
        };
        let request = |name: &str| SaveArea {
            name: name.into(),
            camera,
        };
        let ranges = |pairs: &[u32]| {
            pairs
                .iter()
                .flat_map(|v| v.to_le_bytes())
                .collect::<Vec<_>>()
        };
        let plot = workspaces.open(&id).unwrap();
        // Without an area there is nothing to save.
        assert!(matches!(
            plot.save_area(request("a"), None),
            Err(AreaError::Conflict(_))
        ));
        plot.set_area(Some(ranges(&[0, 2]))).unwrap();
        assert!(matches!(
            plot.save_area(request("  "), None),
            Err(AreaError::Invalid(_))
        ));
        let first = plot.save_area(request(" corner "), None).unwrap();
        assert_eq!(
            (first.id, first.name.as_str(), first.points),
            (1, "corner", 2)
        );
        plot.set_area(Some(ranges(&[3, 2]))).unwrap();
        let second = plot.save_area(request("edge"), None).unwrap();
        assert_eq!(second.id, 2);
        plot.rename_area(
            1,
            RenameArea {
                name: "NE corner".into(),
            },
        )
        .unwrap();
        // Replacing keeps the id and the creation time.
        plot.set_area(Some(ranges(&[1, 3]))).unwrap();
        let replaced = plot.save_area(request("edge"), Some(2)).unwrap();
        assert_eq!(
            (replaced.id, replaced.points, replaced.created_at),
            (2, 3, second.created_at)
        );
        assert!(matches!(plot.saved_area(9), Err(AreaError::Missing(_))));
        drop(plot);

        let plot = workspaces.open(&id).unwrap();
        let names: Vec<_> = plot
            .details(false)
            .areas
            .into_iter()
            .map(|area| area.name)
            .collect();
        assert_eq!(names, ["NE corner", "edge"]);
        assert_eq!(plot.saved_area(1).unwrap(), ranges(&[0, 2]));
        assert_eq!(plot.saved_area(2).unwrap(), ranges(&[1, 3]));

        // A project carries the saved areas into a new workspace.
        let project = plot.export_project(Default::default()).unwrap();
        let other = Workspaces::new(directory.path().join("other")).unwrap();
        let (copy, _) = other
            .import(project.path(), "trees.pctproject".into(), Import::Project)
            .unwrap();
        let copy = other.open(&copy).unwrap();
        assert_eq!(copy.details(false).areas, plot.details(false).areas);
        assert_eq!(copy.saved_area(2).unwrap(), ranges(&[1, 3]));

        plot.delete_saved_area(1).unwrap();
        assert!(matches!(
            plot.delete_saved_area(1),
            Err(AreaError::Missing(_))
        ));
        drop(plot);
        let plot = workspaces.open(&id).unwrap();
        assert_eq!(plot.details(false).areas.len(), 1);
        assert!(
            !workspaces
                .root()
                .join(&id)
                .join(AREAS)
                .join("1.bin")
                .exists()
        );
    }

    #[test]
    fn marks_areas_done_per_field_and_flags_later_changes() {
        let (_directory, workspaces, id, field) = workspace(&[1, 1, 2, 2, 3, 3]);
        let plot = workspaces.open(&id).unwrap();
        let other = plot
            .cloud
            .meta
            .fields
            .iter()
            .find(|f| f.name == "tree_id")
            .unwrap()
            .id;
        let camera = CameraView {
            position: [1.0, 2.0, 3.0],
            target: [0.0; 3],
            rotation: [0.0, 0.0, 0.0, 1.0],
        };
        let ranges = |pairs: &[u32]| {
            pairs
                .iter()
                .flat_map(|v| v.to_le_bytes())
                .collect::<Vec<_>>()
        };
        let save = |pairs: &[u32], name: &str| {
            plot.set_area(Some(ranges(pairs))).unwrap();
            plot.save_area(
                SaveArea {
                    name: name.into(),
                    camera,
                },
                None,
            )
            .unwrap()
        };
        let first = save(&[0, 3], "first");
        let second = save(&[2, 2], "second");
        assert_eq!(plot.coverage(field).unwrap().points, 0);
        assert_eq!(plot.left(field).unwrap(), ranges(&[0, 6]));

        plot.set_done(first.id, field, true).unwrap();
        plot.set_done(second.id, field, true).unwrap();
        // Overlapping areas count once, and done is per field.
        let coverage = plot.coverage(field).unwrap();
        assert_eq!((coverage.points, coverage.total, coverage.areas), (4, 6, 2));
        assert_eq!(plot.left(field).unwrap(), ranges(&[4, 2]));
        assert_eq!(plot.coverage(other).unwrap().points, 0);
        assert!(matches!(
            plot.set_done(first.id, 99, true),
            Err(AreaError::Missing(_))
        ));

        // A commit that changes a point of the second area flags only that one.
        plot.edit(&commit(1, field, &[("9", 1)]), &[3]).unwrap();
        let flags = |plot: &Plot| {
            plot.saved_areas()
                .iter()
                .map(|area| area.done.values().any(|mark| mark.changed))
                .collect::<Vec<_>>()
        };
        assert_eq!(flags(&plot), [false, true]);
        // Undoing it changes point 3 back, in the second area only.
        plot.edit(&history(2, EditKind::Undo, 1), &[]).unwrap();
        assert_eq!(flags(&plot), [false, true]);
        // A change of the other field leaves both alone.
        plot.edit(&commit(3, other, &[("9", 1)]), &[0]).unwrap();
        assert_eq!(flags(&plot), [false, true]);
        // Marking it done again clears the flag; the marks survive reopening.
        plot.set_done(second.id, field, true).unwrap();
        drop(plot);
        let plot = workspaces.open(&id).unwrap();
        assert_eq!(flags(&plot), [false, false]);

        // Updating an area keeps its marks only if it lost points.
        plot.set_area(Some(ranges(&[2, 1]))).unwrap();
        let kept = plot
            .save_area(
                SaveArea {
                    name: "second".into(),
                    camera,
                },
                Some(second.id),
            )
            .unwrap();
        assert!(kept.done.contains_key(&plot.cloud.meta.fields[field].name));
        plot.set_area(Some(ranges(&[2, 3]))).unwrap();
        let grown = plot
            .save_area(
                SaveArea {
                    name: "second".into(),
                    camera,
                },
                Some(second.id),
            )
            .unwrap();
        assert!(grown.done.is_empty());

        plot.set_done(first.id, field, false).unwrap();
        assert_eq!(plot.coverage(field).unwrap().areas, 0);
        plot.set_done(first.id, field, true).unwrap();
        plot.discard_edits().unwrap();
        assert_eq!(flags(&plot), [true, false]);
    }

    #[test]
    fn sets_aside_a_damaged_area() {
        let (_directory, workspaces, id, _) = workspace(&[1, 2]);
        let directory = workspaces.root().join(&id);
        std::fs::write(directory.join(AREA), b"PCTAREA1\x00").unwrap();
        std::fs::write(directory.join(CAMERA), b"{").unwrap();
        let plot = workspaces.open(&id).unwrap();
        assert!(plot.area().is_none());
        assert!(plot.details(false).camera.is_none());
        assert!(directory.join("area.bin.damaged").exists());
        assert!(directory.join("camera.json.damaged").exists());
    }

    /// A source with one lasso step that added `added` points.
    fn lasso_source(added: u32) -> serde_json::Value {
        serde_json::json!({
            "v": 1, "at": 1765370000000_u64, "session": "test", "annotator": "P07", "tool": "class",
            "selected": added,
            "steps": [{ "kind": "lasso", "corners": [[0, 0], [10, 0], [0, 10]], "mode": "replace",
                        "start": 1, "end": 2, "added": added, "removed": 0 }],
        })
    }

    #[test]
    fn stores_sources_with_their_step_points_and_replays_without_them() {
        let (_directory, workspaces, id, field) = workspace(&[1, 1, 2, 2, 3]);
        let plot = workspaces.open(&id).unwrap();
        assert!(plot.details(false).compactable);
        // Points 0 and 1 change; the lasso selected 0 to 2, and point 2 already had the label.
        let mut edit = commit(1, field, &[("5", 2)]);
        edit.source = Some(lasso_source(3));
        plot.edit(&edit, &[0, 1, 0, 1, 2]).unwrap();
        let mut undo = history(2, EditKind::Undo, 1);
        undo.field = Some(field);
        undo.source = Some(serde_json::json!({ "v": 1, "at": 1765370001000_u64, "session": "test", "annotator": "P07" }));
        plot.edit(&undo, &[]).unwrap();
        assert!(!plot.details(false).compactable);
        assert!(plot.compact().is_err());
        let labels = groups_as_labels(&plot, field);
        drop(plot);

        let plot = workspaces.open(&id).unwrap();
        assert_eq!(groups_as_labels(&plot, field), labels);
        assert!(!plot.details(false).compactable);
        let bytes = std::fs::read(plot.directory.join(LOG)).unwrap();
        let (records, _) = edits::read_records::<EditOperation>(&bytes, LOG_MAGIC.len()).unwrap();
        assert_eq!(records[0].0.source, Some(lasso_source(3)));
        assert_eq!(records[0].1, vec![0, 1, 0, 1, 2]);
        assert_eq!(records[1].0.source.as_ref().unwrap()["annotator"], "P07");
    }

    #[test]
    fn keeps_the_labels_file_once_and_refuses_one_that_doesnt_fit() {
        let (_directory, workspaces, id, _) = workspace(&[1, 2]);
        let plot = workspaces.open(&id).unwrap();
        assert!(!workspaces.has_labels(&id));
        let wrong = br#"{"v": 1, "fields": {"species": {"producer": "none"}}}"#;
        assert!(plot.import_labels(wrong).is_err());
        assert!(!workspaces.has_labels(&id));
        let first = br#"{"v": 1, "fields": {"instance_id": {"producer": "model", "model": "Seg"}}}"#;
        assert_eq!(plot.import_labels(first), Ok(true));
        let second = br#"{"v": 1, "fields": {"tree_id": {"producer": "none"}}}"#;
        assert_eq!(plot.import_labels(second), Ok(false));
        assert!(workspaces.has_labels(&id));
        assert_eq!(std::fs::read(plot.directory.join(labels::FILE)).unwrap(), first);
    }

    #[test]
    fn a_project_keeps_the_library_class_names() {
        let (directory, workspaces, id, _) = workspace(&[1, 2]);
        let plot = workspaces.open(&id).unwrap();
        assert!(plot.details(false).class_names.is_empty());
        let names = std::collections::BTreeMap::from([(
            "classification".to_owned(),
            std::collections::BTreeMap::from([
                ("2".to_owned(), "ground".to_owned()),
                ("4".to_owned(), "tree".to_owned()),
                // Too long for a project: left out.
                ("5".to_owned(), "x".repeat(65)),
            ]),
        )]);
        let project = plot.export_project(names).unwrap();
        let other = Workspaces::new(directory.path().join("other")).unwrap();
        let (copy, _) = other
            .import(project.path(), "trees.pctproject".into(), Import::Project)
            .unwrap();
        let copy = other.open(&copy).unwrap();
        let expected = std::collections::BTreeMap::from([(
            "classification".to_owned(),
            std::collections::BTreeMap::from([
                ("2".to_owned(), "ground".to_owned()),
                ("4".to_owned(), "tree".to_owned()),
            ]),
        )]);
        assert_eq!(copy.details(false).class_names, expected);
        // The viewer saves its session without the names; they stay.
        copy.set_session(ProjectManifest::default()).unwrap();
        assert_eq!(copy.details(false).class_names, expected);
        let id = copy.id.clone();
        drop(copy);
        assert_eq!(other.open(&id).unwrap().details(false).class_names, expected);
    }
}
