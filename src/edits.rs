//! Server-side edit state. The viewer sends each edit once as a small operation;
//! the server applies it to its copy of the labels and appends it to the plot's
//! edit log. Replaying the log from the original file restores the state.

use std::{
    collections::HashMap,
    io::{self, Read, Write},
};

use serde::{Deserialize, Serialize};
use ts_rs::TS;

use crate::cloud::{Cloud, FieldEdits, LabelInfo, LabelRules};

/// One edit as the viewer sends it. Assignments carry their points in a separate
/// binary part: little-endian `u32` point indices in strictly increasing order.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct EditOperation {
    /// Position in the plot's edit log, starting at 1.
    #[ts(type = "number")]
    pub seq: u64,
    #[ts(type = "number")]
    pub field: usize,
    pub kind: EditKind,
    /// Destination of an assignment.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub to: Option<EditTarget>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "lowercase")]
#[ts(export)]
pub enum EditKind {
    Assign,
    Undo,
    Redo,
}

/// A label as text, so 64-bit labels stay exact, or the field's unassigned value.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub enum EditTarget {
    Label(String),
    Unassigned,
}

#[derive(Debug)]
pub enum EditError {
    /// The operation doesn't continue the log. Carries the expected `seq`.
    OutOfOrder(u64),
    Invalid(String),
}

impl From<String> for EditError {
    fn from(message: String) -> Self {
        Self::Invalid(message)
    }
}

impl From<&str> for EditError {
    fn from(message: &str) -> Self {
        Self::Invalid(message.into())
    }
}

struct Label {
    text: String,
    value: Option<i128>,
    /// A point of the original file with this label. None for labels created by edits.
    representative: Option<usize>,
    color: [u8; 3],
}

struct Change {
    points: Vec<u32>,
    before: Vec<u32>,
    after: u32,
}

/// The current labels of one edited field, with undo and redo history.
pub struct FieldState {
    original: Vec<u32>,
    groups: Vec<u32>,
    /// Labels in group order. Group `g` is `labels[g - 1]`; group 0 means unassigned.
    labels: Vec<Label>,
    by_text: HashMap<String, u32>,
    rules: LabelRules,
    undo: Vec<Change>,
    redo: Vec<Change>,
}

/// What an assignment resolves to before anything changes.
enum Destination {
    Group(u32),
    NewLabel(i128),
}

impl FieldState {
    pub fn new(cloud: &Cloud, field: usize) -> Option<Self> {
        let (bytes, labels) = cloud.labels(field)?;
        let original: Vec<u32> = bytes
            .chunks_exact(4)
            .map(|chunk| u32::from_le_bytes(chunk.try_into().unwrap()))
            .collect();
        let labels: Vec<Label> = labels
            .into_iter()
            .map(
                |LabelInfo {
                     text,
                     value,
                     representative,
                     color,
                 }| Label {
                    text,
                    value,
                    representative: Some(representative),
                    color,
                },
            )
            .collect();
        let by_text = labels
            .iter()
            .enumerate()
            .map(|(index, label)| (label.text.clone(), index as u32 + 1))
            .collect();
        Some(Self {
            groups: original.clone(),
            original,
            labels,
            by_text,
            rules: cloud.label_rules(field)?,
            undo: Vec::new(),
            redo: Vec::new(),
        })
    }

    pub fn groups(&self) -> &[u32] {
        &self.groups
    }

    /// Labels in group order with their current point counts.
    pub fn label_table(&self) -> Vec<LabelEntry> {
        let mut counts = vec![0_u32; self.labels.len() + 1];
        for group in &self.groups {
            counts[*group as usize] += 1;
        }
        self.labels
            .iter()
            .enumerate()
            .map(|(index, label)| LabelEntry {
                group: index as u32 + 1,
                label: label.text.clone(),
                color: label.color,
                count: counts[index + 1],
            })
            .collect()
    }

    /// Integer labels in use, including labels created by edits.
    pub fn used_values(&self) -> impl Iterator<Item = i128> + '_ {
        self.labels.iter().filter_map(|label| label.value)
    }

    fn destination(&self, target: &EditTarget) -> Result<Destination, EditError> {
        match target {
            EditTarget::Unassigned => {
                if self.rules.unassigned.is_none() {
                    return Err("This field has no value for unassigned points.".into());
                }
                Ok(Destination::Group(0))
            }
            EditTarget::Label(text) => {
                if let Some(group) = self.by_text.get(text) {
                    return Ok(Destination::Group(*group));
                }
                let value = text
                    .parse::<i128>()
                    .ok()
                    .filter(|value| value.to_string() == *text && self.rules.accepts_new(*value))
                    .ok_or_else(|| {
                        format!("Label {text} doesn't exist in this field and can't be created.")
                    })?;
                if self.labels.len() >= u32::MAX as usize - 1 {
                    return Err("This field has no free instance groups.".into());
                }
                Ok(Destination::NewLabel(value))
            }
        }
    }

    /// Checks an operation without changing anything.
    fn validate(
        &self,
        kind: EditKind,
        target: Option<&EditTarget>,
        points: &[u32],
    ) -> Result<Option<Destination>, EditError> {
        match kind {
            EditKind::Undo | EditKind::Redo => {
                if target.is_some() || !points.is_empty() {
                    return Err("Undo and redo take no destination or points.".into());
                }
                let stack = if kind == EditKind::Undo {
                    &self.undo
                } else {
                    &self.redo
                };
                if stack.is_empty() {
                    return Err(format!(
                        "There is nothing to {}.",
                        if kind == EditKind::Undo {
                            "undo"
                        } else {
                            "redo"
                        }
                    )
                    .into());
                }
                Ok(None)
            }
            EditKind::Assign => {
                let target = target.ok_or("An assignment needs a destination.")?;
                if points.is_empty() {
                    return Err("An assignment needs points.".into());
                }
                if points.windows(2).any(|pair| pair[0] >= pair[1])
                    || *points.last().unwrap() as usize >= self.groups.len()
                {
                    return Err("Points must be in increasing order and inside the plot.".into());
                }
                Ok(Some(self.destination(target)?))
            }
        }
    }

    fn apply(&mut self, kind: EditKind, destination: Option<Destination>, points: &[u32]) {
        match kind {
            EditKind::Undo => {
                let change = self.undo.pop().expect("validated");
                for (point, before) in change.points.iter().zip(&change.before) {
                    self.groups[*point as usize] = *before;
                }
                self.redo.push(change);
            }
            EditKind::Redo => {
                let change = self.redo.pop().expect("validated");
                for point in &change.points {
                    self.groups[*point as usize] = change.after;
                }
                self.undo.push(change);
            }
            EditKind::Assign => {
                let after = match destination.expect("validated") {
                    Destination::Group(group) => group,
                    Destination::NewLabel(value) => {
                        let text = value.to_string();
                        self.labels.push(Label {
                            color: self.rules.color(value),
                            text: text.clone(),
                            value: Some(value),
                            representative: None,
                        });
                        let group = self.labels.len() as u32;
                        self.by_text.insert(text, group);
                        group
                    }
                };
                // Mirrors the viewer: points that already have the label are left out,
                // and an assignment that changes nothing adds no undo step.
                let points: Vec<u32> = points
                    .iter()
                    .copied()
                    .filter(|point| self.groups[*point as usize] != after)
                    .collect();
                if points.is_empty() {
                    return;
                }
                let before = points
                    .iter()
                    .map(|point| self.groups[*point as usize])
                    .collect();
                for point in &points {
                    self.groups[*point as usize] = after;
                }
                self.undo.push(Change {
                    points,
                    before,
                    after,
                });
                self.redo.clear();
            }
        }
    }

    /// The changed points in the export format: point and representative point,
    /// or point and 64-bit label when the field has labels the file doesn't contain.
    pub fn export(&self, field: usize) -> Option<FieldEdits> {
        let changed: Vec<usize> = (0..self.groups.len())
            .filter(|point| self.groups[*point] != self.original[*point])
            .collect();
        if changed.is_empty() {
            return None;
        }
        let literal = changed.iter().any(|point| {
            let group = self.groups[*point];
            group == 0 || self.labels[group as usize - 1].representative.is_none()
        });
        let mut bytes = Vec::with_capacity(changed.len() * if literal { 12 } else { 8 });
        for point in changed {
            bytes.extend_from_slice(&(point as u32).to_le_bytes());
            let group = self.groups[point];
            if literal {
                let value = if group == 0 {
                    self.rules.unassigned?
                } else {
                    self.labels[group as usize - 1].value?
                };
                bytes.extend_from_slice(&(value as i64 as u64).to_le_bytes());
            } else {
                let representative = self.labels[group as usize - 1].representative?;
                bytes.extend_from_slice(&(representative as u32).to_le_bytes());
            }
        }
        Some(FieldEdits {
            id: field,
            literal,
            assignments: bytes.into(),
        })
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct LabelEntry {
    pub group: u32,
    pub label: String,
    #[ts(type = "[number, number, number]")]
    pub color: [u8; 3],
    pub count: u32,
}

/// The edit state of a plot: the last applied `seq` and the edited fields.
#[derive(Default)]
pub struct EditState {
    pub seq: u64,
    pub fields: HashMap<usize, FieldState>,
}

impl EditState {
    /// Checks an operation against the log position and the field. Returns false for
    /// an operation that was already applied, so retries are harmless.
    pub fn check(
        &mut self,
        cloud: &Cloud,
        op: &EditOperation,
        points: &[u32],
    ) -> Result<bool, EditError> {
        if op.seq <= self.seq {
            return Ok(false);
        }
        if op.seq != self.seq + 1 {
            return Err(EditError::OutOfOrder(self.seq + 1));
        }
        self.field(cloud, op.field)?
            .validate(op.kind, op.to.as_ref(), points)?;
        Ok(true)
    }

    /// Applies an operation that passed `check`.
    pub fn apply(
        &mut self,
        cloud: &Cloud,
        op: &EditOperation,
        points: &[u32],
    ) -> Result<(), EditError> {
        let state = self.field(cloud, op.field)?;
        let destination = state.validate(op.kind, op.to.as_ref(), points)?;
        state.apply(op.kind, destination, points);
        self.seq = op.seq;
        Ok(())
    }

    fn field(&mut self, cloud: &Cloud, field: usize) -> Result<&mut FieldState, EditError> {
        if !self.fields.contains_key(&field) {
            let state = FieldState::new(cloud, field).ok_or("The edited field does not exist.")?;
            self.fields.insert(field, state);
        }
        Ok(self.fields.get_mut(&field).unwrap())
    }

    pub fn export(&self) -> Vec<FieldEdits> {
        let mut fields: Vec<_> = self
            .fields
            .iter()
            .filter_map(|(id, state)| state.export(*id))
            .collect();
        fields.sort_by_key(|edits| edits.id);
        fields
    }
}

/// Writes one log record: header length, JSON header, points length, points.
pub fn write_record(out: &mut impl Write, op: &EditOperation, points: &[u32]) -> io::Result<()> {
    let header = serde_json::to_vec(op)?;
    let mut record = Vec::with_capacity(8 + header.len() + points.len() * 4);
    record.extend_from_slice(&(header.len() as u32).to_le_bytes());
    record.extend_from_slice(&header);
    record.extend_from_slice(&(points.len() as u32 * 4).to_le_bytes());
    for point in points {
        record.extend_from_slice(&point.to_le_bytes());
    }
    out.write_all(&record)
}

/// Reads log records until the end. Returns the records and the length of the
/// complete ones, so a record cut short by a crash can be dropped.
pub fn read_records(input: &mut impl Read) -> io::Result<(Vec<(EditOperation, Vec<u32>)>, u64)> {
    let mut bytes = Vec::new();
    input.read_to_end(&mut bytes)?;
    let mut records = Vec::new();
    let mut offset = 0;
    let take = |offset: &mut usize, length: usize| -> Option<&[u8]> {
        let slice = bytes.get(*offset..offset.checked_add(length)?)?;
        *offset += length;
        Some(slice)
    };
    loop {
        let start = offset;
        let Some(record) = (|| {
            let header_length = u32::from_le_bytes(take(&mut offset, 4)?.try_into().ok()?) as usize;
            let op: EditOperation =
                serde_json::from_slice(take(&mut offset, header_length)?).ok()?;
            let points_length = u32::from_le_bytes(take(&mut offset, 4)?.try_into().ok()?) as usize;
            let points = take(&mut offset, points_length)?
                .chunks_exact(4)
                .map(|chunk| u32::from_le_bytes(chunk.try_into().unwrap()))
                .collect();
            Some((op, points))
        })() else {
            return Ok((records, start as u64));
        };
        records.push(record);
    }
}

/// Decodes the points part of an assignment request.
pub fn decode_points(bytes: &[u8]) -> Result<Vec<u32>, EditError> {
    if !bytes.len().is_multiple_of(4) {
        return Err("The points part must hold whole u32 values.".into());
    }
    Ok(bytes
        .chunks_exact(4)
        .map(|chunk| u32::from_le_bytes(chunk.try_into().unwrap()))
        .collect())
}
