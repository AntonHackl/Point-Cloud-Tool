use std::{
    fs::File,
    io::{self, BufReader, BufWriter, Read, Write},
    path::Path,
};

use serde::{Deserialize, Serialize};
use tempfile::NamedTempFile;
use zip::{CompressionMethod, ZipArchive, ZipWriter, write::SimpleFileOptions};

use crate::review::{MAX_REVIEW_BYTES, ReviewDocument};

pub const MAX_MANIFEST_BYTES: usize = MAX_REVIEW_BYTES + 1024;
const CLOUD_ENTRY: &str = "cloud.laz";
const MANIFEST_ENTRY: &str = "project.json";

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProjectManifest {
    version: u8,
    selected_instance_field: Option<usize>,
    #[serde(skip_serializing_if = "Option::is_none")]
    mode: Option<EditMode>,
    pub review: Option<ReviewDocument>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
enum EditMode {
    Semantic,
    Instances,
}

impl ProjectManifest {
    pub fn decode(bytes: &[u8]) -> Result<Self, String> {
        let manifest: Self = serde_json::from_slice(bytes)
            .map_err(|error| format!("Invalid project manifest: {error}"))?;
        if manifest.version != 1 {
            return Err("This project version is unsupported.".into());
        }
        if let Some(review) = &manifest.review {
            review.validate()?;
        }
        Ok(manifest)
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

pub fn read(path: &Path) -> Result<(ProjectManifest, NamedTempFile), String> {
    let read = || -> Result<_, Box<dyn std::error::Error>> {
        let mut archive = ZipArchive::new(BufReader::new(File::open(path)?))?;
        if archive.len() != 2 {
            return Err("A project must contain project.json and cloud.laz.".into());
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
        let mut cloud = NamedTempFile::new()?;
        if io::copy(&mut file, cloud.as_file_mut())? != size {
            return Err("The embedded LAZ is incomplete.".into());
        }
        Ok((manifest, cloud))
    };
    read().map_err(|error| format!("Could not open project: {error}"))
}

pub fn write(cloud: &Path, manifest: &ProjectManifest) -> Result<NamedTempFile, String> {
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
        zip.finish()?.flush()?;
        Ok(archive)
    };
    write().map_err(|error| format!("Could not save project: {error}"))
}
