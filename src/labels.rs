//! Where a plot's original labels came from: for each label field, the model and
//! checkpoint that produced its values, or none when annotation starts from scratch.
//! The tool can't tell this from the file, so whoever writes a pre-labelled file puts
//! `<file name>.labels.json` next to it, and importing the file copies it into the plot
//! folder as `labels.json`. The tool only checks and keeps it; evaluations read it.

use std::collections::BTreeMap;

use serde::Deserialize;

use crate::cloud::FieldInfo;

/// The name of the file next to a LAS/LAZ file, and the one in the plot folder.
pub const SIDECAR_SUFFIX: &str = ".labels.json";
pub const FILE: &str = "labels.json";
pub const MAX_BYTES: usize = 64 * 1024;

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct LabelProvenance {
    v: u32,
    fields: BTreeMap<String, FieldProvenance>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct FieldProvenance {
    producer: Producer,
    #[serde(default)]
    model: Option<String>,
    #[serde(default)]
    checkpoint: Option<Checkpoint>,
}

#[derive(Deserialize, PartialEq)]
#[serde(rename_all = "lowercase")]
enum Producer {
    /// A segmentation model produced the field's values.
    Model,
    /// The field starts without labels.
    None,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Checkpoint {
    file: String,
    sha256: String,
}

/// Checks a `labels.json` against the fields of the plot it is for.
pub fn validate(bytes: &[u8], fields: &[FieldInfo]) -> Result<(), String> {
    let problem = |text: String| format!("The labels file can't be used: {text}");
    if bytes.len() > MAX_BYTES {
        return Err(problem(format!("it is larger than {} KB.", MAX_BYTES / 1024)));
    }
    let provenance: LabelProvenance =
        serde_json::from_slice(bytes).map_err(|error| problem(error.to_string()))?;
    if provenance.v != 1 {
        return Err(problem(format!("it has version {}; this version reads 1.", provenance.v)));
    }
    if provenance.fields.is_empty() {
        return Err(problem("it names no fields.".into()));
    }
    for (name, field) in &provenance.fields {
        if !fields.iter().any(|info| &info.name == name) {
            return Err(problem(format!("the file has no field {name:?}.")));
        }
        let named = field.model.as_deref().is_some_and(|model| !model.trim().is_empty());
        match field.producer {
            Producer::Model if !named => {
                return Err(problem(format!("field {name:?} needs the model's name.")));
            }
            Producer::None if field.model.is_some() || field.checkpoint.is_some() => {
                return Err(problem(format!(
                    "field {name:?} has no producer, so it takes no model or checkpoint."
                )));
            }
            _ => {}
        }
        if let Some(checkpoint) = &field.checkpoint {
            let hex = checkpoint.sha256.len() == 64
                && checkpoint.sha256.bytes().all(|byte| byte.is_ascii_hexdigit());
            if checkpoint.file.trim().is_empty() || !hex {
                return Err(problem(format!(
                    "the checkpoint of field {name:?} needs a file name and a SHA-256 of 64 hex digits."
                )));
            }
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn fields() -> Vec<FieldInfo> {
        ["classification", "instance_id"]
            .iter()
            .enumerate()
            .map(|(id, name)| FieldInfo {
                id,
                name: name.to_string(),
                categorical: true,
                tree_edits: false,
            })
            .collect()
    }

    #[test]
    fn accepts_models_and_fields_without_labels() {
        let sha = "a".repeat(64);
        let json = format!(
            r#"{{"v": 1, "fields": {{
                "classification": {{"producer": "model", "model": "Seg", "checkpoint": {{"file": "seg.pth", "sha256": "{sha}"}}}},
                "instance_id": {{"producer": "none"}}}}}}"#
        );
        assert_eq!(validate(json.as_bytes(), &fields()), Ok(()));
    }

    #[test]
    fn refuses_unknown_fields_and_incomplete_entries() {
        for json in [
            r#"{"v": 1, "fields": {"intensity": {"producer": "none"}}}"#,
            r#"{"v": 1, "fields": {"classification": {"producer": "model"}}}"#,
            r#"{"v": 1, "fields": {"classification": {"producer": "none", "model": "Seg"}}}"#,
            r#"{"v": 1, "fields": {"classification": {"producer": "model", "model": "Seg", "checkpoint": {"file": "a", "sha256": "xyz"}}}}"#,
            r#"{"v": 1, "fields": {"classification": {"producer": "model", "model": "Seg", "chekpoint": {}}}}"#,
            r#"{"v": 2, "fields": {"classification": {"producer": "none"}}}"#,
            r#"{"v": 1, "fields": {}}"#,
            "not json",
        ] {
            assert!(validate(json.as_bytes(), &fields()).is_err(), "{json}");
        }
    }
}
