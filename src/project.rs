use std::{
    collections::{BTreeMap, HashSet},
    fs::File,
    io::{self, BufReader, BufWriter, Read, Write},
    path::Path,
};

use serde::{Deserialize, Serialize};
use tempfile::NamedTempFile;
use zip::{CompressionMethod, ZipArchive, ZipWriter, write::SimpleFileOptions};

use crate::{
    area::{self, SavedArea},
    review::{MAX_REVIEW_BYTES, ReviewDocument},
};

pub const MAX_MANIFEST_BYTES: usize = MAX_REVIEW_BYTES + 256 * 1024;
const MAX_CLASS_FIELDS: usize = 64;
const MAX_CLASSES: usize = 256;
const MAX_CLASS_NAME: usize = 64;
const MAX_CLASS_VALUE: usize = 32;
const CLOUD_ENTRY: &str = "cloud.laz";
const MANIFEST_ENTRY: &str = "project.json";
/// Lists the saved areas, if the plot has any; `areas/<id>.bin` holds each one's ranges.
const AREAS_ENTRY: &str = "areas.json";
const MAX_AREAS_ENTRY: u64 = 1024 * 1024;
/// A saved area's ranges: at most two per point of a cloud of `u32::MAX` points.
const MAX_AREA_ENTRY: u64 = 512 * 1024 * 1024;

/// The editing session of a plot: stored in its workspace and in project files.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ts_rs::TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct ProjectManifest {
    #[ts(type = "1")]
    version: u8,
    #[ts(type = "number | null")]
    selected_instance_field: Option<usize>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    mode: Option<EditMode>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub review: Option<ReviewDocument>,
    /// Class names, colors, and keys per field name, so one class list fits every plot with that field.
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    #[ts(optional, as = "Option<BTreeMap<String, Vec<ClassDefinition>>>")]
    classes: BTreeMap<String, Vec<ClassDefinition>>,
    /// Names of class values per field name, from the library's `manifest.json`, so a project
    /// opened without that library still shows them. A saved class list takes precedence.
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    #[ts(optional, as = "Option<BTreeMap<String, BTreeMap<String, String>>>")]
    class_names: BTreeMap<String, BTreeMap<String, String>>,
}

impl Default for ProjectManifest {
    fn default() -> Self {
        Self {
            version: 1,
            selected_instance_field: None,
            mode: None,
            review: None,
            classes: BTreeMap::new(),
            class_names: BTreeMap::new(),
        }
    }
}

/// Whether a project can hold a class with this value and name.
fn valid_class(value: &str, name: &str) -> bool {
    let name = name.trim();
    !value.is_empty()
        && value.len() <= MAX_CLASS_VALUE
        && !name.is_empty()
        && name.chars().count() <= MAX_CLASS_NAME
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ts_rs::TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct ClassDefinition {
    value: String,
    name: String,
    #[ts(type = "[number, number, number]")]
    color: [u8; 3],
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    key: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, ts_rs::TS)]
#[serde(rename_all = "lowercase")]
#[ts(export)]
enum EditMode {
    Semantic,
    Instances,
}

impl ProjectManifest {
    /// A session holding review progress that an earlier version embedded in a LAZ export.
    pub fn from_review(review: ReviewDocument) -> Self {
        Self {
            selected_instance_field: review.active_field,
            mode: Some(EditMode::Instances),
            review: Some(review),
            ..Self::default()
        }
    }

    pub fn decode(bytes: &[u8]) -> Result<Self, String> {
        let manifest: Self = serde_json::from_slice(bytes)
            .map_err(|error| format!("Invalid project manifest: {error}"))?;
        if manifest.version != 1 {
            return Err("This project version is unsupported.".into());
        }
        if let Some(review) = &manifest.review {
            review.validate()?;
        }
        manifest.validate_classes()?;
        Ok(manifest)
    }

    /// Names of class values per field name, as `PlotDetails.class_names` gives them.
    pub fn class_names(&self) -> &BTreeMap<String, BTreeMap<String, String>> {
        &self.class_names
    }

    /// Adds names of class values, replacing the names of the same fields. Leaves out
    /// names a project can't hold.
    pub fn add_class_names(&mut self, names: BTreeMap<String, BTreeMap<String, String>>) {
        for (field, names) in names {
            let names: BTreeMap<_, _> = names
                .into_iter()
                .filter(|(value, name)| valid_class(value, name))
                .take(MAX_CLASSES)
                .collect();
            if !field.is_empty()
                && !names.is_empty()
                && (self.class_names.contains_key(&field) || self.class_names.len() < MAX_CLASS_FIELDS)
            {
                self.class_names.insert(field, names);
            }
        }
    }

    /// Keeps the class names of `stored` when this session has none: the viewer doesn't
    /// send the names a project brought along.
    pub fn keep_class_names(&mut self, stored: &Self) {
        if self.class_names.is_empty() {
            self.class_names.clone_from(&stored.class_names);
        }
    }

    fn validate_classes(&self) -> Result<(), String> {
        if self.class_names.len() > MAX_CLASS_FIELDS {
            return Err("The project names classes of too many fields.".into());
        }
        for (field, names) in &self.class_names {
            if field.is_empty()
                || names.is_empty()
                || names.len() > MAX_CLASSES
                || !names.iter().all(|(value, name)| valid_class(value, name))
            {
                return Err(format!("The class names for {field:?} are invalid."));
            }
        }
        if self.classes.len() > MAX_CLASS_FIELDS {
            return Err("The project defines classes for too many fields.".into());
        }
        for (field, classes) in &self.classes {
            if field.is_empty() || classes.is_empty() || classes.len() > MAX_CLASSES {
                return Err(format!(
                    "The class list for {field:?} is empty or too long."
                ));
            }
            let mut values = HashSet::new();
            let mut keys = HashSet::new();
            for class in classes {
                if !valid_class(&class.value, &class.name) {
                    return Err(format!(
                        "A class in {field:?} has an invalid value or name."
                    ));
                }
                if !values.insert(class.value.as_str()) {
                    return Err(format!(
                        "Class value {} appears twice in {field:?}.",
                        class.value
                    ));
                }
                if let Some(key) = &class.key
                    && (!matches!(key.as_bytes(), [b'0'..=b'9']) || !keys.insert(key.as_str()))
                {
                    return Err(format!("Class keys in {field:?} must be unique digits."));
                }
            }
        }
        Ok(())
    }

    pub fn validate_fields(&self, count: usize) -> Result<(), String> {
        if self.selected_instance_field.is_some_and(|id| id >= count)
            || self
                .review
                .as_ref()
                .is_some_and(|review| review.fields.keys().any(|id| *id >= count))
        {
            return Err("The project references an instance field missing from its cloud.".into());
        }
        Ok(())
    }
}

/// What a project file holds.
pub struct Project {
    pub manifest: ProjectManifest,
    /// The embedded LAZ, extracted to a temporary file.
    pub cloud: NamedTempFile,
    /// Saved areas with their ranges, not yet checked against the cloud.
    pub areas: Vec<(SavedArea, Vec<u8>)>,
}

fn area_entry(id: u32) -> String {
    format!("areas/{id}.bin")
}

/// Reads a stored entry of at most `limit` bytes.
fn read_entry<R: Read + io::Seek>(
    archive: &mut ZipArchive<R>,
    name: &str,
    limit: u64,
) -> Result<Vec<u8>, Box<dyn std::error::Error>> {
    let file = archive.by_name(name)?;
    if file.size() > limit || file.compression() != CompressionMethod::Stored {
        return Err(format!("{name} is too large or has an unsupported encoding.").into());
    }
    let mut bytes = Vec::new();
    file.take(limit + 1).read_to_end(&mut bytes)?;
    if bytes.len() as u64 > limit {
        return Err(format!("{name} is too large.").into());
    }
    Ok(bytes)
}

/// Reads a project. The embedded LAZ is extracted to a temporary file in `temp_dir`.
pub fn read(path: &Path, temp_dir: &Path) -> Result<Project, String> {
    let read = || -> Result<_, Box<dyn std::error::Error>> {
        let mut archive = ZipArchive::new(BufReader::new(File::open(path)?))?;
        let areas = if archive.index_for_name(AREAS_ENTRY).is_some() {
            let list: Vec<SavedArea> =
                serde_json::from_slice(&read_entry(&mut archive, AREAS_ENTRY, MAX_AREAS_ENTRY)?)?;
            area::validate_saved(&list)?;
            let mut areas = Vec::with_capacity(list.len());
            for saved in list {
                let bytes = read_entry(&mut archive, &area_entry(saved.id), MAX_AREA_ENTRY)?;
                let ranges = bytes
                    .strip_prefix(&area::AREA_MAGIC[..])
                    .ok_or("A saved area has an unknown format.")?
                    .to_vec();
                areas.push((saved, ranges));
            }
            areas
        } else {
            Vec::new()
        };
        let expected = 2 + if areas.is_empty() { 0 } else { 1 + areas.len() };
        if archive.len() != expected {
            return Err(
                "A project must contain project.json, cloud.laz, and its saved areas only.".into(),
            );
        }
        let manifest = {
            let file = archive.by_name(MANIFEST_ENTRY)?;
            if file.size() > MAX_MANIFEST_BYTES as u64
                || file.compression() != CompressionMethod::Stored
            {
                return Err(
                    "The project manifest is too large or has an unsupported encoding.".into(),
                );
            }
            let mut bytes = Vec::new();
            file.take(MAX_MANIFEST_BYTES as u64 + 1)
                .read_to_end(&mut bytes)?;
            if bytes.len() > MAX_MANIFEST_BYTES {
                return Err("The project manifest is too large.".into());
            }
            ProjectManifest::decode(&bytes)?
        };
        let mut file = archive.by_name(CLOUD_ENTRY)?;
        if file.compression() != CompressionMethod::Stored {
            return Err("The project must store cloud.laz without additional compression.".into());
        }
        let size = file.size();
        let mut cloud = NamedTempFile::new_in(temp_dir)?;
        if io::copy(&mut file, cloud.as_file_mut())? != size {
            return Err("The embedded LAZ is incomplete.".into());
        }
        Ok(Project {
            manifest,
            cloud,
            areas,
        })
    };
    read().map_err(|error| format!("Could not open project: {error}"))
}

/// Writes a project. Saved areas go in only when there are some, so projects
/// without them still open in versions that don't know saved areas.
pub fn write(
    cloud: &Path,
    manifest: &ProjectManifest,
    areas: &[(SavedArea, Vec<u8>)],
) -> Result<NamedTempFile, String> {
    let write = || -> Result<_, Box<dyn std::error::Error>> {
        let bytes = serde_json::to_vec(manifest)?;
        if bytes.len() > MAX_MANIFEST_BYTES {
            return Err("The project manifest is too large.".into());
        }
        let file = File::open(cloud)?;
        let large = file.metadata()?.len() >= u64::from(u32::MAX);
        let archive = NamedTempFile::new()?;
        let mut zip = ZipWriter::new(BufWriter::new(archive.reopen()?));
        let options = SimpleFileOptions::default().compression_method(CompressionMethod::Stored);
        zip.start_file(MANIFEST_ENTRY, options)?;
        zip.write_all(&bytes)?;
        zip.start_file(CLOUD_ENTRY, options.large_file(large))?;
        io::copy(&mut BufReader::new(file), &mut zip)?;
        if !areas.is_empty() {
            let list: Vec<_> = areas.iter().map(|(area, _)| area.clone()).collect();
            zip.start_file(AREAS_ENTRY, options)?;
            zip.write_all(&serde_json::to_vec(&list)?)?;
            for (area, ranges) in areas {
                zip.start_file(area_entry(area.id), options)?;
                zip.write_all(area::AREA_MAGIC)?;
                zip.write_all(ranges)?;
            }
        }
        zip.finish()?.flush()?;
        Ok(archive)
    };
    write().map_err(|error| format!("Could not save project: {error}"))
}

#[cfg(test)]
mod tests {
    use super::ProjectManifest;

    #[test]
    fn accepts_manifests_without_classes_and_keeps_class_lists() {
        let old = ProjectManifest::decode(br#"{"version":1,"selectedInstanceField":2}"#).unwrap();
        assert!(old.classes.is_empty());
        assert!(!serde_json::to_string(&old).unwrap().contains("classes"));

        let json = br#"{"version":1,"selectedInstanceField":1,"mode":"semantic","classes":{"classification":[
            {"value":"2","name":"Terrain","color":[155,123,85],"key":"1"},
            {"value":"4","name":"Stem","color":[224,164,88]}
        ]}}"#;
        let manifest = ProjectManifest::decode(json).unwrap();
        let reopened = ProjectManifest::decode(&serde_json::to_vec(&manifest).unwrap()).unwrap();
        assert_eq!(reopened, manifest);
        assert_eq!(manifest.classes["classification"][1].name, "Stem");
    }

    #[test]
    fn rejects_invalid_class_lists() {
        for classes in [
            r#"{"f":[{"value":"1","name":"A","color":[0,0,0]},{"value":"1","name":"B","color":[0,0,0]}]}"#,
            r#"{"f":[{"value":"1","name":"A","color":[0,0,0],"key":"1"},{"value":"2","name":"B","color":[0,0,0],"key":"1"}]}"#,
            r#"{"f":[{"value":"1","name":"A","color":[0,0,0],"key":"x"}]}"#,
            r#"{"f":[{"value":"1","name":"  ","color":[0,0,0]}]}"#,
            r#"{"f":[]}"#,
        ] {
            let json =
                format!(r#"{{"version":1,"selectedInstanceField":null,"classes":{classes}}}"#);
            assert!(
                ProjectManifest::decode(json.as_bytes()).is_err(),
                "{classes}"
            );
        }
    }
}
