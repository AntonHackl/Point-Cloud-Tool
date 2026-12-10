//! The library: folders of LAS/LAZ files that the server lists without importing
//! them. Opening a library file creates its workspace on first use (see
//! `workspace.rs`), so the library itself is read only.
//!
//! ```text
//! <data>/library.json         {"folders": ["C:\\data\\plots", …]}
//! <data>/library-index.json   fingerprints by path, size and change time
//! <folder>/manifest.json      optional: collection names, class names, unassigned labels
//! <file>.tutorial.json        optional, next to a LAS/LAZ file: the tutorial's steps and checks
//! ```
//!
//! `POINT_CLOUD_LIBRARY` adds folders (separated like `PATH`) that the viewer
//! shows but cannot remove, and so does a `samples` folder next to the
//! executable, which the Windows release ships with.
//!
//! A manifest maps the first subfolder of a library folder to its description:
//!
//! ```json
//! { "lautx": { "name": "LAUTx", "domain": "forest, handheld scanner", "licence": "CC BY 4.0",
//!              "classification": { "2": "non-tree", "4": "tree" },
//!              "unassigned": { "instance_id": -1 } } }
//! ```
//!
//! `unassigned` names, per integer field, the label of points that belong to no
//! instance, for files that don't declare it in their Extra Bytes descriptor.

use std::{
    collections::{BTreeMap, HashMap},
    path::{Path, PathBuf},
    sync::Mutex,
    time::UNIX_EPOCH,
};

use serde::{Deserialize, Serialize};
use ts_rs::TS;

use crate::cloud::fingerprint;

const CONFIG: &str = "library.json";
const INDEX: &str = "library-index.json";
const MANIFEST: &str = "manifest.json";
/// Deeper folders are skipped, so a library folder set to a drive root stays quick.
const MAX_DEPTH: usize = 6;

/// A library folder as the viewer shows it.
#[derive(Debug, Clone, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct LibraryFolder {
    pub path: String,
    /// Set through `POINT_CLOUD_LIBRARY`, or the release's samples, so it can't be removed in the viewer.
    pub fixed: bool,
    pub exists: bool,
}

/// The body of `PUT /api/library/folders`.
#[derive(Debug, Deserialize, TS)]
#[ts(export)]
pub struct LibraryFolders {
    pub folders: Vec<String>,
}

#[derive(Debug, Clone, Default, Deserialize)]
struct Collection {
    name: Option<String>,
    domain: Option<String>,
    licence: Option<String>,
    #[serde(default)]
    classification: BTreeMap<String, String>,
    #[serde(default)]
    unassigned: BTreeMap<String, i64>,
}

/// A LAS/LAZ file found in a library folder.
#[derive(Debug, Clone)]
pub struct Entry {
    /// Identifies the file in requests. Only files found by a scan can be opened.
    pub key: String,
    pub path: PathBuf,
    pub name: String,
    /// The groups from the outside in, such as `["for-instance", "NIBIO"]`.
    pub groups: Vec<String>,
    /// The groups joined with " / ".
    pub collection: String,
    pub description: Option<String>,
    pub point_count: u64,
    pub has_rgb: bool,
    pub instances: bool,
    pub fingerprint: Option<String>,
    class_names: BTreeMap<String, String>,
    unassigned: BTreeMap<String, i64>,
    size: u64,
    modified: u64,
}

impl Entry {
    /// Whether `<name>.tutorial.json` lies next to the file, so the viewer can offer the tutorial.
    pub fn has_tutorial(&self) -> bool {
        tutorial_path(&self.path).is_file()
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
struct Indexed {
    size: u64,
    modified: u64,
    fingerprint: String,
}

#[derive(Default)]
struct State {
    folders: Vec<LibraryFolder>,
    entries: Vec<Entry>,
    /// Fingerprints of files seen before, by path.
    index: HashMap<String, Indexed>,
    hashing: bool,
}

pub struct Library {
    data_dir: PathBuf,
    fixed: Vec<PathBuf>,
    state: Mutex<State>,
}

#[derive(Default, Serialize, Deserialize)]
struct Config {
    #[serde(default)]
    folders: Vec<String>,
}

fn modified(meta: &std::fs::Metadata) -> u64 {
    meta.modified()
        .ok()
        .and_then(|time| time.duration_since(UNIX_EPOCH).ok())
        .map_or(0, |time| time.as_millis() as u64)
}

fn is_cloud(path: &Path) -> bool {
    path.extension()
        .and_then(|extension| extension.to_str())
        .is_some_and(|extension| {
            extension.eq_ignore_ascii_case("las") || extension.eq_ignore_ascii_case("laz")
        })
}

/// Natural order, so `plot_2` comes before `plot_10`.
pub fn natural_cmp(a: &str, b: &str) -> std::cmp::Ordering {
    let (mut a, mut b) = (a.as_bytes(), b.as_bytes());
    loop {
        match (a.first(), b.first()) {
            (None, None) => return std::cmp::Ordering::Equal,
            (None, _) => return std::cmp::Ordering::Less,
            (_, None) => return std::cmp::Ordering::Greater,
            (Some(x), Some(y)) if x.is_ascii_digit() && y.is_ascii_digit() => {
                let digits = |s: &[u8]| s.iter().take_while(|c| c.is_ascii_digit()).count();
                let (da, db) = (digits(a), digits(b));
                let trim = |s: &[u8]| s.iter().skip_while(|c| **c == b'0').count();
                let (na, nb) = (&a[..da], &b[..db]);
                let order = trim(na)
                    .cmp(&trim(nb))
                    .then_with(|| na[da - trim(na)..].cmp(&nb[db - trim(nb)..]));
                if order.is_ne() {
                    return order;
                }
                (a, b) = (&a[da..], &b[db..]);
            }
            (Some(x), Some(y)) => {
                let order = x.to_ascii_lowercase().cmp(&y.to_ascii_lowercase());
                if order.is_ne() {
                    return order;
                }
                (a, b) = (&a[1..], &b[1..]);
            }
        }
    }
}

/// Reads what the list shows from the header only, without decoding points.
fn read_header(path: &Path) -> Result<(u64, bool, bool), String> {
    let reader = las::Reader::from_path(path).map_err(|error| error.to_string())?;
    let header = reader.header();
    let names = header
        .all_vlrs()
        .filter(|record| record.user_id == "LASF_Spec" && record.record_id == 4)
        .flat_map(|record| record.data.as_chunks::<192>().0)
        .map(|descriptor| {
            let name = &descriptor[4..36];
            let end = name
                .iter()
                .position(|byte| *byte == 0)
                .unwrap_or(name.len());
            String::from_utf8_lossy(&name[..end]).to_ascii_lowercase()
        });
    let instances = names
        .into_iter()
        .any(|name| name.contains("instance") || name.contains("tree") || name.ends_with("_id"));
    Ok((
        header.number_of_points(),
        header.point_format().has_color,
        instances,
    ))
}

/// `<folder>/tutorial.laz` → `<folder>/tutorial.tutorial.json`.
fn tutorial_path(file: &Path) -> PathBuf {
    let stem = file.file_stem().unwrap_or_default().to_string_lossy();
    file.with_file_name(format!("{stem}.tutorial.json"))
}

fn read_manifest(folder: &Path) -> HashMap<String, Collection> {
    let Ok(bytes) = std::fs::read(folder.join(MANIFEST)) else {
        return HashMap::new();
    };
    // Notepad and PowerShell 5.1 may start the file with a byte order mark.
    let json = bytes.strip_prefix(b"\xEF\xBB\xBF").unwrap_or(&bytes);
    let Ok(serde_json::Value::Object(map)) = serde_json::from_slice(json) else {
        eprintln!(
            "Ignoring {}: not a JSON object",
            folder.join(MANIFEST).display()
        );
        return HashMap::new();
    };
    // Other keys, such as notes, are skipped.
    map.into_iter()
        .filter_map(|(key, value)| Some((key, serde_json::from_value(value).ok()?)))
        .collect()
}

fn scan_folder(
    root: &Path,
    folder: usize,
    index: &HashMap<String, Indexed>,
    entries: &mut Vec<Entry>,
) {
    let manifest = read_manifest(root);
    let label = root.file_name().map_or_else(
        || root.display().to_string(),
        |name| name.to_string_lossy().into_owned(),
    );
    let mut pending = vec![(root.to_path_buf(), 0)];
    while let Some((directory, depth)) = pending.pop() {
        let Ok(items) = std::fs::read_dir(&directory) else {
            continue;
        };
        for item in items.flatten() {
            let path = item.path();
            let hidden = item.file_name().to_string_lossy().starts_with('.');
            let Ok(meta) = item.metadata() else { continue };
            if hidden {
                continue;
            }
            if meta.is_dir() {
                if depth < MAX_DEPTH {
                    pending.push((path, depth + 1));
                }
                continue;
            }
            if !is_cloud(&path) {
                continue;
            }
            let (point_count, has_rgb, instances) = match read_header(&path) {
                Ok(header) => header,
                Err(error) => {
                    eprintln!("Skipping {}: {error}", path.display());
                    continue;
                }
            };
            let relative = path.strip_prefix(root).unwrap_or(&path);
            let parts: Vec<String> = relative
                .parent()
                .into_iter()
                .flat_map(|parent| parent.components())
                .map(|part| part.as_os_str().to_string_lossy().into_owned())
                .collect();
            let described = parts.first().and_then(|first| manifest.get(first));
            let named: Vec<String> = match described.and_then(|entry| entry.name.clone()) {
                Some(name) => std::iter::once(name)
                    .chain(parts[1..].iter().cloned())
                    .collect(),
                None => std::iter::once(label.clone())
                    .chain(parts.iter().cloned())
                    .collect(),
            };
            let collection = named.join(" / ");
            let description = described.and_then(|entry| {
                let parts: Vec<&str> = [entry.domain.as_deref(), entry.licence.as_deref()]
                    .into_iter()
                    .flatten()
                    .collect();
                (!parts.is_empty()).then(|| parts.join(" · "))
            });
            let size = meta.len();
            let modified = modified(&meta);
            let path_key = path.to_string_lossy().into_owned();
            let fingerprint = index
                .get(&path_key)
                .filter(|known| known.size == size && known.modified == modified)
                .map(|known| known.fingerprint.clone());
            entries.push(Entry {
                key: format!("{folder}:{}", relative.to_string_lossy().replace('\\', "/")),
                name: path
                    .file_stem()
                    .map_or_else(String::new, |stem| stem.to_string_lossy().into_owned()),
                path,
                collection,
                groups: named,
                description,
                point_count,
                has_rgb,
                instances,
                fingerprint,
                class_names: described
                    .map(|entry| entry.classification.clone())
                    .unwrap_or_default(),
                unassigned: described
                    .map(|entry| entry.unassigned.clone())
                    .unwrap_or_default(),
                size,
                modified,
            });
        }
    }
}

impl Library {
    /// `data_dir` holds the configuration and the fingerprint index.
    pub fn new(data_dir: PathBuf) -> Self {
        let fixed = std::env::var_os("POINT_CLOUD_LIBRARY")
            .map(|value| {
                std::env::split_paths(&value)
                    .filter(|path| !path.as_os_str().is_empty())
                    .collect()
            })
            .unwrap_or_default();
        let index = std::fs::read(data_dir.join(INDEX))
            .ok()
            .and_then(|bytes| serde_json::from_slice(&bytes).ok())
            .unwrap_or_default();
        Self {
            data_dir,
            fixed,
            state: Mutex::new(State {
                index,
                ..State::default()
            }),
        }
    }

    /// Adds a folder the viewer shows but cannot remove, like those in `POINT_CLOUD_LIBRARY`.
    pub fn with_fixed(mut self, folder: PathBuf) -> Self {
        if !self.fixed.contains(&folder) {
            self.fixed.push(folder);
        }
        self
    }

    fn state(&self) -> std::sync::MutexGuard<'_, State> {
        self.state.lock().expect("library state lock")
    }

    fn configured(&self) -> Vec<String> {
        std::fs::read(self.data_dir.join(CONFIG))
            .ok()
            .and_then(|bytes| serde_json::from_slice::<Config>(&bytes).ok())
            .unwrap_or_default()
            .folders
    }

    /// Reads the folders again. Files whose size and change time are unchanged keep their fingerprint.
    pub fn rescan(&self) {
        let mut folders: Vec<(PathBuf, bool)> =
            self.fixed.iter().map(|path| (path.clone(), true)).collect();
        for path in self.configured() {
            let path = PathBuf::from(path);
            if !folders.iter().any(|(known, _)| *known == path) {
                folders.push((path, false));
            }
        }
        let index = self.state().index.clone();
        let mut entries = Vec::new();
        for (number, (path, _)) in folders.iter().enumerate() {
            if path.is_dir() {
                scan_folder(path, number, &index, &mut entries);
            }
        }
        entries.sort_by(|a, b| {
            natural_cmp(&a.collection, &b.collection).then_with(|| natural_cmp(&a.name, &b.name))
        });
        let mut state = self.state();
        state.folders = folders
            .into_iter()
            .map(|(path, fixed)| LibraryFolder {
                exists: path.is_dir(),
                path: path.to_string_lossy().into_owned(),
                fixed,
            })
            .collect();
        state.entries = entries;
    }

    /// Saves the folders set in the viewer (without the fixed ones) and rescans.
    pub fn set_folders(&self, folders: Vec<String>) -> Result<(), String> {
        let mut kept: Vec<String> = Vec::new();
        for folder in folders {
            let folder = folder.trim().trim_matches('"').to_owned();
            if folder.is_empty() || kept.contains(&folder) {
                continue;
            }
            if !Path::new(&folder).is_absolute() {
                return Err(format!(
                    "Use a full path, such as C:\\data\\plots, not \"{folder}\"."
                ));
            }
            if !Path::new(&folder).is_dir() {
                return Err(format!("The folder {folder} does not exist."));
            }
            if self.fixed.iter().any(|fixed| fixed == Path::new(&folder)) {
                continue;
            }
            kept.push(folder);
        }
        let bytes = serde_json::to_vec_pretty(&Config { folders: kept })
            .map_err(|error| error.to_string())?;
        crate::workspace::write_atomic(&self.data_dir.join(CONFIG), &bytes)?;
        self.rescan();
        Ok(())
    }

    pub fn folders(&self) -> Vec<LibraryFolder> {
        self.state().folders.clone()
    }

    pub fn entries(&self) -> Vec<Entry> {
        self.state().entries.clone()
    }

    /// Whether fingerprints are still being computed.
    pub fn indexing(&self) -> bool {
        let state = self.state();
        state.hashing
            || state
                .entries
                .iter()
                .any(|entry| entry.fingerprint.is_none())
    }

    /// Computes missing fingerprints, one file at a time, and saves the index.
    /// Returns at once when another call is already doing it.
    pub fn index_pending(&self) {
        {
            let mut state = self.state();
            if state.hashing {
                return;
            }
            state.hashing = true;
        }
        loop {
            let next = self
                .state()
                .entries
                .iter()
                .find(|entry| entry.fingerprint.is_none())
                .map(|entry| (entry.path.clone(), entry.size, entry.modified));
            let Some((path, size, modified)) = next else {
                break;
            };
            let result = fingerprint(&path);
            let mut state = self.state();
            match result {
                Ok(print) => {
                    state.index.insert(
                        path.to_string_lossy().into_owned(),
                        Indexed {
                            size,
                            modified,
                            fingerprint: print.clone(),
                        },
                    );
                    for entry in state.entries.iter_mut().filter(|entry| entry.path == path) {
                        entry.fingerprint = Some(print.clone());
                    }
                }
                Err(error) => {
                    eprintln!("Could not read {}: {error}", path.display());
                    state.entries.retain(|entry| entry.path != path);
                }
            }
        }
        let mut state = self.state();
        state.hashing = false;
        // Keep only files that still exist in a library folder.
        let present: std::collections::HashSet<String> = state
            .entries
            .iter()
            .map(|entry| entry.path.to_string_lossy().into_owned())
            .collect();
        state.index.retain(|path, _| present.contains(path));
        match serde_json::to_vec(&state.index) {
            Ok(bytes) => {
                if let Err(error) =
                    crate::workspace::write_atomic(&self.data_dir.join(INDEX), &bytes)
                {
                    eprintln!("Could not save the library index: {error}");
                }
            }
            Err(error) => eprintln!("Could not save the library index: {error}"),
        }
    }

    /// The file behind a key, with its fingerprint (computed now if still missing).
    pub fn resolve(&self, key: &str) -> Result<Entry, String> {
        let entry = self
            .state()
            .entries
            .iter()
            .find(|entry| entry.key == key)
            .cloned()
            .ok_or("This file is no longer in the library. Refresh the list.")?;
        if entry.fingerprint.is_some() {
            return Ok(entry);
        }
        let print = fingerprint(&entry.path).map_err(|error| error.to_string())?;
        let mut state = self.state();
        state.index.insert(
            entry.path.to_string_lossy().into_owned(),
            Indexed {
                size: entry.size,
                modified: entry.modified,
                fingerprint: print.clone(),
            },
        );
        for known in state
            .entries
            .iter_mut()
            .filter(|known| known.path == entry.path)
        {
            known.fingerprint = Some(print.clone());
        }
        Ok(Entry {
            fingerprint: Some(print),
            ..entry
        })
    }

    /// Class names for the `classification` field, from the manifest of a library file with this content.
    pub fn class_names(&self, fingerprint: &str) -> BTreeMap<String, BTreeMap<String, String>> {
        self.state()
            .entries
            .iter()
            .find(|entry| {
                entry.fingerprint.as_deref() == Some(fingerprint) && !entry.class_names.is_empty()
            })
            .map(|entry| BTreeMap::from([("classification".to_owned(), entry.class_names.clone())]))
            .unwrap_or_default()
    }

    /// The tutorial of a library file with this content: `<name>.tutorial.json` next to it, as
    /// `tutorial/build_scene.py` writes it. The viewer reads the steps' checks from it.
    pub fn tutorial(&self, fingerprint: &str) -> Option<serde_json::Value> {
        let path = self
            .state()
            .entries
            .iter()
            .find(|entry| entry.fingerprint.as_deref() == Some(fingerprint))
            .map(|entry| tutorial_path(&entry.path))?;
        let bytes = std::fs::read(&path).ok()?;
        match serde_json::from_slice(&bytes) {
            Ok(value @ serde_json::Value::Object(_)) => Some(value),
            _ => {
                eprintln!("Ignoring {}: not a JSON object", path.display());
                None
            }
        }
    }

    /// The unassigned label of each field the manifest names, for the plot with this ID.
    pub fn unassigned(&self, plot_id: &str) -> BTreeMap<String, i64> {
        self.state()
            .entries
            .iter()
            .find(|entry| {
                entry
                    .fingerprint
                    .as_deref()
                    .is_some_and(|print| crate::workspace::plot_id(print) == plot_id)
                    && !entry.unassigned.is_empty()
            })
            .map(|entry| entry.unassigned.clone())
            .unwrap_or_default()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn cloud(path: &Path, rgb: bool) {
        let mut builder = las::Builder::from((1, 4));
        builder.point_format = las::point::Format::new(if rgb { 7 } else { 6 }).unwrap();
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        let mut writer = las::Writer::from_path(path, builder.into_header().unwrap()).unwrap();
        for x in 0..3 {
            writer
                .write_point(las::Point {
                    x: f64::from(x),
                    gps_time: Some(0.0),
                    color: rgb.then(las::Color::default),
                    ..las::Point::default()
                })
                .unwrap();
        }
        writer.close().unwrap();
    }

    #[test]
    fn reads_a_manifest_that_starts_with_a_byte_order_mark() {
        let directory = tempfile::tempdir().unwrap();
        std::fs::write(
            directory.path().join(MANIFEST),
            b"\xEF\xBB\xBF{\"demo\": {\"name\": \"Demo\"}}",
        )
        .unwrap();
        assert_eq!(read_manifest(directory.path())["demo"].name.as_deref(), Some("Demo"));
    }

    #[test]
    fn scans_folders_names_collections_and_indexes_fingerprints() {
        let directory = tempfile::tempdir().unwrap();
        let data = directory.path().join("data");
        let root = directory.path().join("plots");
        std::fs::create_dir_all(&data).unwrap();
        cloud(&root.join("lautx/p10.las"), true);
        cloud(&root.join("lautx/p2.las"), false);
        cloud(&root.join("other/area/x.las"), false);
        cloud(&root.join(".hidden/y.las"), false);
        std::fs::write(root.join("notes.txt"), "not a cloud").unwrap();
        std::fs::write(
            root.join(MANIFEST),
            r#"{"lautx": {"name": "LAUTx", "domain": "forest", "licence": "CC BY 4.0",
                "classification": {"4": "tree"}, "unassigned": {"instance_id": -1}},
                "note": "skipped"}"#,
        )
        .unwrap();

        let library = Library::new(data.clone());
        assert!(library.set_folders(vec!["relative/path".into()]).is_err());
        assert!(
            library
                .set_folders(vec![
                    directory.path().join("missing").to_string_lossy().into()
                ])
                .is_err()
        );
        library
            .set_folders(vec![root.to_string_lossy().into(), String::new()])
            .unwrap();

        let entries = library.entries();
        let names: Vec<_> = entries
            .iter()
            .map(|entry| (entry.collection.as_str(), entry.name.as_str()))
            .collect();
        assert_eq!(
            names,
            [
                ("LAUTx", "p2"),
                ("LAUTx", "p10"),
                ("plots / other / area", "x")
            ]
        );
        assert_eq!(
            entries[0].description.as_deref(),
            Some("forest · CC BY 4.0")
        );
        assert_eq!(entries[0].groups, ["LAUTx"]);
        assert_eq!(entries[2].groups, ["plots", "other", "area"]);
        assert!(entries[1].has_rgb && !entries[0].has_rgb && entries[0].point_count == 3);
        assert!(library.indexing());

        library.index_pending();
        assert!(!library.indexing());
        let print = library.entries()[0].fingerprint.clone().unwrap();
        assert_eq!(print, fingerprint(&root.join("lautx/p2.las")).unwrap());
        assert_eq!(library.class_names(&print)["classification"]["4"], "tree");
        let id = crate::workspace::plot_id(&print);
        assert_eq!(library.unassigned(&id)["instance_id"], -1);
        assert!(library.unassigned("unknown").is_empty());
        assert!(library.tutorial(&print).is_none());
        assert!(!library.entries()[0].has_tutorial());
        std::fs::write(root.join("lautx/p2.tutorial.json"), r#"{"parts": {}}"#).unwrap();
        assert!(library.entries()[0].has_tutorial() && !library.entries()[1].has_tutorial());
        assert_eq!(library.tutorial(&print).unwrap()["parts"], serde_json::json!({}));
        std::fs::write(root.join("lautx/p2.tutorial.json"), "[]").unwrap();
        assert!(library.tutorial(&print).is_none());

        // A new scan reuses the saved index instead of hashing again.
        let reopened = Library::new(data);
        reopened.rescan();
        assert!(!reopened.indexing());
        assert_eq!(reopened.folders()[0].path, root.to_string_lossy());
        let key = reopened.entries()[2].key.clone();
        assert_eq!(reopened.resolve(&key).unwrap().name, "x");
        assert!(reopened.resolve("0:../outside.las").is_err());
    }

    #[test]
    fn sorts_numbers_naturally() {
        let mut names = vec!["plot_10", "plot_2", "Plot_1", "a", "plot_02b"];
        names.sort_by(|a, b| natural_cmp(a, b));
        assert_eq!(names, ["a", "Plot_1", "plot_2", "plot_02b", "plot_10"]);
    }
}
