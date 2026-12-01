use std::collections::BTreeMap;

use las::{Header, Vlr};
use serde::{Deserialize, Serialize};

pub const MAX_REVIEW_BYTES: usize = 16 * 1024 * 1024;
const USER_ID: &str = "PointCloudTool";
const RECORD_ID: u16 = 1;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ts_rs::TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct ReviewDocument {
    #[ts(type = "1")]
    version: u8,
    #[ts(as = "BTreeMap<u32, FieldReview>")]
    pub fields: BTreeMap<usize, FieldReview>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional, type = "number")]
    pub active_field: Option<usize>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ts_rs::TS)]
#[ts(export)]
pub struct FieldReview {
    reviewed: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    current: Option<String>,
}

pub fn is_review_vlr(vlr: &Vlr) -> bool {
    vlr.user_id == USER_ID && vlr.record_id == RECORD_ID
}

impl ReviewDocument {
    pub fn decode(bytes: &[u8]) -> Result<Self, String> {
        let document: Self = serde_json::from_slice(bytes)
            .map_err(|error| format!("Invalid tree review progress: {error}"))?;
        document.validate()?;
        Ok(document)
    }

    pub fn validate(&self) -> Result<(), String> {
        if self.version != 1 || self.fields.is_empty() {
            return Err("Unsupported or empty tree review progress.".into());
        }
        if self
            .active_field
            .is_some_and(|id| !self.fields.contains_key(&id))
        {
            return Err("The active review field has no saved progress.".into());
        }
        Ok(())
    }

    pub fn from_header(header: &Header) -> Option<Self> {
        let mut bytes = Vec::new();
        for record in header.vlrs().iter().filter(|vlr| is_review_vlr(vlr)) {
            if record.data.len() > MAX_REVIEW_BYTES - bytes.len() {
                return None;
            }
            bytes.extend_from_slice(&record.data);
        }
        Self::decode(&bytes).ok()
    }

    pub fn to_vlrs(&self) -> Result<Vec<Vlr>, String> {
        let bytes = serde_json::to_vec(self).map_err(|error| error.to_string())?;
        if bytes.len() > MAX_REVIEW_BYTES {
            return Err("Tree review progress is too large to export.".into());
        }
        // VLR payload lengths are 16-bit. Consecutive records hold one JSON document.
        Ok(bytes
            .chunks(usize::from(u16::MAX))
            .map(|data| Vlr {
                user_id: USER_ID.into(),
                record_id: RECORD_ID,
                description: "Tree review progress".into(),
                data: data.to_vec(),
            })
            .collect())
    }
}
