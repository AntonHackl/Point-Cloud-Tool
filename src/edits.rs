//! Server-side edit state. The viewer sends each edit once as a small operation;
//! the server applies it to its copy of the labels and appends it to the plot's
//! edit log. Replaying the log from the original file restores the state.
//!
//! Each field has its own history: its commits, and its open transaction. A commit
//! is a set of changes of one field made together; undo and redo move over whole
//! commits. Each commit keeps which points it changed and their labels before and
//! after, so undoing and redoing doesn't depend on the tool that made it. All
//! fields share one edit log.

use std::{
    collections::{BTreeMap, HashMap},
    hash::{DefaultHasher, Hasher},
    io::{self, Write},
};

use serde::{Deserialize, Serialize, de::DeserializeOwned};
use ts_rs::TS;

use crate::cloud::{Cloud, FieldEdits, LabelInfo, LabelRules};
use crate::source::{self, EditSource};

/// One edit as the viewer sends it. The points of a commit's assignments follow
/// one another in a separate binary part: little-endian `u32` point indices,
/// strictly increasing within each assignment. With a `source`, the points of its
/// selection steps follow them (see `EditSource`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
#[ts(export)]
pub struct EditOperation {
    /// Position in the plot's edit log, starting at 1.
    #[ts(type = "number")]
    pub seq: u64,
    pub kind: EditKind,
    /// The field whose history the edit belongs to. Edits with changes may leave it
    /// out, since their changes name it. Logs from before histories were kept per
    /// field leave it out too.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional, type = "number")]
    pub field: Option<usize>,
    /// For a commit or a step: what it does, as the history shows it. For a name:
    /// the checkpoint name, empty to remove it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub message: Option<String>,
    /// For a commit without an open transaction, or a step: its assignments, applied in order.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub changes: Option<Vec<Assignment>>,
    /// For undo and redo: the ID of the commit to undo or redo, so the viewer and
    /// the server can't disagree about it. For a name: the commit to name.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional, type = "number")]
    pub commit: Option<u64>,
    /// For back and forward: the ID of the step to take back or apply again.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional, type = "number")]
    pub step: Option<u64>,
    /// When the server stored a commit or a step, in milliseconds since the Unix
    /// epoch. The server sets it; a value from the viewer is ignored.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional, type = "number")]
    pub time: Option<u64>,
    /// Where the operation came from, as the viewer saw it. Kept as the JSON that
    /// arrived, after `source::fit_source` checked it; applying edits ignores it.
    /// Logs from before it was recorded leave it out.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional, as = "Option<EditSource>")]
    pub source: Option<serde_json::Value>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "lowercase")]
#[ts(export)]
pub enum EditKind {
    /// With changes and no open transaction: commits them. Without changes: commits
    /// the open transaction.
    Commit,
    Undo,
    Redo,
    /// Adds an edit to the open transaction, and opens one if none is open.
    Step,
    /// Takes back the latest applied step of the open transaction.
    Back,
    /// Applies the next step of the open transaction again.
    Forward,
    /// Takes back every step of the open transaction and closes it.
    Discard,
    /// Names a commit as a checkpoint, or removes its name. Changes no labels.
    Name,
}

/// The longest checkpoint name, in characters.
pub const MAX_NAME: usize = 200;

/// Gives points of one field a label. The points are the next `count` entries of
/// the request's points part.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
#[ts(export)]
pub struct Assignment {
    #[ts(type = "number")]
    pub field: usize,
    pub to: EditTarget,
    pub count: u32,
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
    /// The log already holds a different operation at this `seq`: another tab or
    /// window numbered its edit the same way. Carries the expected `seq`.
    Conflict(u64),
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

/// What one commit did to one field: the points whose group changed, their groups
/// before, and the group they got.
pub struct FieldChange {
    pub field: usize,
    pub points: Vec<u32>,
    pub before: Vec<u32>,
    pub after: u32,
}

/// The current labels of one edited field.
pub struct FieldState {
    original: Vec<u32>,
    groups: Vec<u32>,
    /// Labels in group order. Group `g` is `labels[g - 1]`; group 0 means unassigned.
    labels: Vec<Label>,
    by_text: HashMap<String, u32>,
    rules: LabelRules,
}

/// What an assignment resolves to before anything changes.
pub enum Destination {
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
        })
    }

    pub fn groups(&self) -> &[u32] {
        &self.groups
    }

    /// The label of a group as text, or None for unassigned points.
    pub fn label_text(&self, group: u32) -> Option<&str> {
        group
            .checked_sub(1)
            .map(|index| self.labels[index as usize].text.as_str())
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

    /// A group as an assignment's target.
    fn target(&self, group: u32) -> EditTarget {
        self.label_text(group)
            .map_or(EditTarget::Unassigned, |text| EditTarget::Label(text.to_owned()))
    }

    /// For each of this state's groups, the group with the same label in another
    /// state of the same field, if it has one.
    fn translation(&self, other: &FieldState) -> Vec<Option<u32>> {
        std::iter::once(Some(0))
            .chain(self.labels.iter().map(|label| other.by_text.get(&label.text).copied()))
            .collect()
    }

    /// Integer labels in use, including labels created by edits.
    pub fn used_values(&self) -> impl Iterator<Item = i128> + '_ {
        self.labels.iter().filter_map(|label| label.value)
    }

    pub fn destination(&self, target: &EditTarget) -> Result<Destination, EditError> {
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

    /// The group of a destination. A new label gets the next group.
    pub fn group_of(&mut self, destination: Destination) -> u32 {
        match destination {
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
        }
    }

    pub fn check_points(&self, points: &[u32]) -> Result<(), EditError> {
        if points.is_empty() {
            return Err("An assignment needs points.".into());
        }
        if points.windows(2).any(|pair| pair[0] >= pair[1])
            || *points.last().unwrap() as usize >= self.groups.len()
        {
            return Err("Points must be in increasing order and inside the plot.".into());
        }
        Ok(())
    }

    /// Gives the points a group. Points that already have it are left out, as in
    /// the viewer. Returns None when nothing changed.
    pub fn set(&mut self, field: usize, points: &[u32], after: u32) -> Option<FieldChange> {
        let points: Vec<u32> = points
            .iter()
            .copied()
            .filter(|point| self.groups[*point as usize] != after)
            .collect();
        if points.is_empty() {
            return None;
        }
        let before = points
            .iter()
            .map(|point| self.groups[*point as usize])
            .collect();
        for point in &points {
            self.groups[*point as usize] = after;
        }
        Some(FieldChange {
            field,
            points,
            before,
            after,
        })
    }

    /// Puts the points of a change back to their groups before it, or again after it.
    pub fn restore(&mut self, change: &FieldChange, before: bool) {
        if before {
            for (point, group) in change.points.iter().zip(&change.before) {
                self.groups[*point as usize] = *group;
            }
        } else {
            for point in &change.points {
                self.groups[*point as usize] = change.after;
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

/// Changes made together, undone and redone as one.
pub struct Commit {
    /// The `seq` of the edit that made it.
    pub id: u64,
    pub message: String,
    pub time: Option<u64>,
    /// The checkpoint name given to it, if any.
    pub name: Option<String>,
    pub changes: Vec<FieldChange>,
}

/// A commit in the history, without its points.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct CommitInfo {
    #[ts(type = "number")]
    pub id: u64,
    pub message: String,
    /// Milliseconds since the Unix epoch; null for edits from before commits had times.
    #[ts(type = "number | null")]
    pub time: Option<u64>,
    /// The fields it changes.
    #[ts(type = "number[]")]
    pub fields: Vec<usize>,
    /// How many point labels it changes, over all fields.
    pub points: u32,
    /// The checkpoint name given to it, if any.
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub name: Option<String>,
}

/// The commits of one field, oldest first. The first `head` are applied; the rest can be redone.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct HistoryInfo {
    #[ts(type = "number")]
    pub field: usize,
    #[ts(type = "number")]
    pub head: usize,
    pub commits: Vec<CommitInfo>,
    /// The open transaction, if any.
    pub transaction: Option<TransactionInfo>,
}

/// The steps of the open transaction, oldest first. The first `cursor` are applied.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct TransactionInfo {
    #[ts(type = "number")]
    pub cursor: usize,
    pub steps: Vec<CommitInfo>,
}

/// Edits made one step at a time, which become one commit. Its labels are part
/// of the current labels.
#[derive(Default)]
struct Transaction {
    steps: Vec<Commit>,
    /// How many steps are applied.
    cursor: usize,
}

/// The commits and the open transaction of one field.
#[derive(Default)]
struct History {
    commits: Vec<Commit>,
    /// How many commits are applied.
    head: usize,
    transaction: Option<Transaction>,
}

/// The edit state of a plot: the last applied `seq`, the edited fields, and their histories.
#[derive(Default)]
pub struct EditState {
    pub seq: u64,
    pub fields: HashMap<usize, FieldState>,
    histories: BTreeMap<usize, History>,
    /// Whether an applied operation carried a source.
    sources: bool,
    /// A fingerprint of each applied operation, by `seq` - 1, which tells a retry from
    /// a different operation with the same `seq`.
    fingerprints: Vec<u64>,
}

impl History {
    /// Adds a commit after the applied ones. A commit that changes nothing adds no
    /// history, as in the viewer.
    fn add_commit(&mut self, commit: Commit) {
        if commit.changes.is_empty() {
            return;
        }
        self.commits.truncate(self.head);
        self.commits.push(commit);
        self.head = self.commits.len();
    }
}

impl Commit {
    fn info(&self) -> CommitInfo {
        let mut fields: Vec<usize> = Vec::new();
        for change in &self.changes {
            if !fields.contains(&change.field) {
                fields.push(change.field);
            }
        }
        CommitInfo {
            id: self.id,
            message: self.message.clone(),
            time: self.time,
            fields,
            points: self
                .changes
                .iter()
                .map(|change| change.points.len() as u32)
                .sum(),
            name: self.name.clone(),
        }
    }
}

impl EditState {
    /// Checks an operation against the log position and the state. Returns false
    /// for an operation that was already applied, so retries are harmless. A
    /// different operation with the `seq` of an applied one is a conflict.
    pub fn check(
        &mut self,
        cloud: &Cloud,
        op: &EditOperation,
        points: &[u32],
    ) -> Result<bool, EditError> {
        if op.seq <= self.seq {
            let applied = op
                .seq
                .checked_sub(1)
                .and_then(|index| self.fingerprints.get(index as usize));
            return match applied {
                Some(&applied) if applied == fingerprint(op, points) => Ok(false),
                _ => Err(EditError::Conflict(self.seq + 1)),
            };
        }
        if op.seq != self.seq + 1 {
            return Err(EditError::OutOfOrder(self.seq + 1));
        }
        self.validate(cloud, op, own_points(op, points))?;
        Ok(true)
    }

    /// Whether the log may be compacted: not once an operation in it carries a source.
    /// Compacting drops undone and discarded edits and merges steps, which is what the
    /// evaluation of annotation errors needs.
    pub fn compactable(&self) -> Result<(), String> {
        if self.sources {
            return Err("This plot's edit log records how each edit was made, for evaluating annotation errors. \
                Compacting would drop undone and discarded edits, so it is turned off for this plot."
                .into());
        }
        Ok(())
    }

    fn validate(
        &mut self,
        cloud: &Cloud,
        op: &EditOperation,
        points: &[u32],
    ) -> Result<(), EditError> {
        let names = |commit: bool, step: bool| {
            if op.commit.is_some() != commit || op.step.is_some() != step {
                return Err(EditError::from(
                    "The edit names a commit or step it doesn't take.",
                ));
            }
            Ok(())
        };
        let field = self.field_of(op)?;
        let history = self.histories.get(&field);
        let open = history.is_some_and(|history| history.transaction.is_some());
        match op.kind {
            EditKind::Commit if open => {
                names(false, false)?;
                if op.changes.is_some() || !points.is_empty() {
                    return Err("Committing the open transaction takes no changes.".into());
                }
                Ok(())
            }
            EditKind::Commit | EditKind::Step => {
                names(false, false)?;
                self.validate_changes(cloud, op, points)
            }
            EditKind::Back | EditKind::Forward | EditKind::Discard => {
                names(false, op.kind != EditKind::Discard)?;
                if op.changes.is_some() || !points.is_empty() {
                    return Err("Moving through a transaction takes no changes.".into());
                }
                let transaction = history
                    .and_then(|history| history.transaction.as_ref())
                    .ok_or("There is no open transaction.")?;
                let target = match op.kind {
                    EditKind::Back => transaction
                        .cursor
                        .checked_sub(1)
                        .map(|index| &transaction.steps[index]),
                    EditKind::Forward => transaction.steps.get(transaction.cursor),
                    _ => return Ok(()),
                };
                let target = target.ok_or("There is no step to move to.")?;
                if op.step != Some(target.id) {
                    return Err(format!(
                        "The step to move over is {}, not {}.",
                        target.id,
                        op.step.unwrap_or_default()
                    )
                    .into());
                }
                Ok(())
            }
            EditKind::Name => {
                names(true, false)?;
                if op.changes.is_some() || !points.is_empty() {
                    return Err("Naming a commit takes no changes.".into());
                }
                if op.message.as_deref().unwrap_or_default().trim().chars().count() > MAX_NAME {
                    return Err(format!("A checkpoint name has at most {MAX_NAME} characters.").into());
                }
                let known = history.is_some_and(|history| {
                    history.commits.iter().any(|commit| Some(commit.id) == op.commit)
                });
                if !known {
                    return Err("The commit to name is not in this field's history.".into());
                }
                Ok(())
            }
            EditKind::Undo | EditKind::Redo => {
                names(true, false)?;
                if open {
                    return Err("Commit or discard the open transaction first.".into());
                }
                if op.changes.is_some() || !points.is_empty() {
                    return Err("Undo and redo take no changes or points.".into());
                }
                let undo = op.kind == EditKind::Undo;
                let target = history.and_then(|history| {
                    if undo {
                        history.head.checked_sub(1).map(|index| &history.commits[index])
                    } else {
                        history.commits.get(history.head)
                    }
                });
                let target = target.ok_or(if undo {
                    "There is nothing to undo."
                } else {
                    "There is nothing to redo."
                })?;
                if op.commit != Some(target.id) {
                    return Err(format!(
                        "The edit to {} is {}, not {}.",
                        if undo { "undo" } else { "redo" },
                        target.id,
                        op.commit.map_or("missing".into(), |id| id.to_string())
                    )
                    .into());
                }
                Ok(())
            }
        }
    }

    /// The field an operation is for: the one its changes name, or `field`. Logs from
    /// before histories were kept per field don't name it; it is then the field of the
    /// commit or step the operation names, or of the only open transaction.
    fn field_of(&self, op: &EditOperation) -> Result<usize, EditError> {
        if let Some(changes) = &op.changes {
            let field = changes.first().ok_or("An edit needs changes.")?.field;
            if changes.iter().any(|change| change.field != field) || op.field.is_some_and(|named| named != field) {
                return Err("An edit changes one field.".into());
            }
            return Ok(field);
        }
        if let Some(field) = op.field {
            return Ok(field);
        }
        let found = self.histories.iter().find(|(_, history)| {
            let steps = history.transaction.iter().flat_map(|transaction| &transaction.steps);
            match (op.commit, op.step) {
                (Some(id), _) => history.commits.iter().any(|commit| commit.id == id),
                (_, Some(id)) => steps.clone().any(|step| step.id == id),
                _ => history.transaction.is_some(),
            }
        });
        found
            .map(|(field, _)| *field)
            .ok_or_else(|| "The edit doesn't name its field.".into())
    }

    /// Checks the assignments of a commit or a step against their points.
    fn validate_changes(
        &mut self,
        cloud: &Cloud,
        op: &EditOperation,
        points: &[u32],
    ) -> Result<(), EditError> {
        let changes = op.changes.as_deref().unwrap_or_default();
        if changes.is_empty() {
            return Err("An edit needs changes.".into());
        }
        let mut offset = 0_usize;
        for assignment in changes {
            let end = offset
                .checked_add(assignment.count as usize)
                .filter(|end| *end <= points.len())
                .ok_or("The commit has fewer points than its changes count.")?;
            let state = self.field(cloud, assignment.field)?;
            state.check_points(&points[offset..end])?;
            state.destination(&assignment.to)?;
            offset = end;
        }
        if offset != points.len() {
            return Err("The commit has more points than its changes count.".into());
        }
        Ok(())
    }

    /// Applies an operation that passed `check`.
    pub fn apply(
        &mut self,
        cloud: &Cloud,
        op: &EditOperation,
        points: &[u32],
    ) -> Result<(), EditError> {
        let applied = fingerprint(op, points);
        let points = own_points(op, points);
        self.validate(cloud, op, points)?;
        let field = self.field_of(op)?;
        let made = |changes| Commit {
            id: op.seq,
            message: op.message.clone().unwrap_or_default(),
            time: op.time,
            name: None,
            changes,
        };
        let open = self
            .histories
            .get(&field)
            .is_some_and(|history| history.transaction.is_some());
        match op.kind {
            EditKind::Commit if open => {
                let changes = self.squash(field);
                let history = self.histories.get_mut(&field).expect("open");
                history.transaction = None;
                history.add_commit(made(changes));
            }
            EditKind::Commit => {
                let changes = self.assign(op, points)?;
                self.histories.entry(field).or_default().add_commit(made(changes));
            }
            EditKind::Step => {
                let changes = self.assign(op, points)?;
                let history = self.histories.entry(field).or_default();
                let transaction = history.transaction.get_or_insert_with(Transaction::default);
                // A step that changes nothing adds no step, as in the viewer.
                if !changes.is_empty() {
                    transaction.steps.truncate(transaction.cursor);
                    transaction.steps.push(made(changes));
                    transaction.cursor = transaction.steps.len();
                }
            }
            EditKind::Back => {
                let history = self.histories.get_mut(&field).expect("validated");
                let transaction = history.transaction.as_mut().expect("validated");
                transaction.cursor -= 1;
                Self::restore(
                    &mut self.fields,
                    &transaction.steps[transaction.cursor],
                    true,
                );
            }
            EditKind::Forward => {
                let history = self.histories.get_mut(&field).expect("validated");
                let transaction = history.transaction.as_mut().expect("validated");
                Self::restore(
                    &mut self.fields,
                    &transaction.steps[transaction.cursor],
                    false,
                );
                transaction.cursor += 1;
            }
            EditKind::Discard => {
                let history = self.histories.get_mut(&field).expect("validated");
                let transaction = history.transaction.take().expect("validated");
                for step in transaction.steps[..transaction.cursor].iter().rev() {
                    Self::restore(&mut self.fields, step, true);
                }
            }
            EditKind::Undo => {
                let history = self.histories.get_mut(&field).expect("validated");
                history.head -= 1;
                Self::restore(&mut self.fields, &history.commits[history.head], true);
            }
            EditKind::Redo => {
                let history = self.histories.get_mut(&field).expect("validated");
                Self::restore(&mut self.fields, &history.commits[history.head], false);
                history.head += 1;
            }
            EditKind::Name => {
                let history = self.histories.get_mut(&field).expect("validated");
                let commit = history
                    .commits
                    .iter_mut()
                    .find(|commit| Some(commit.id) == op.commit)
                    .expect("validated");
                let name = op.message.as_deref().unwrap_or_default().trim();
                commit.name = (!name.is_empty()).then(|| name.to_owned());
            }
        }
        self.seq = op.seq;
        self.sources |= op.source.is_some();
        self.fingerprints.resize(op.seq as usize - 1, 0);
        self.fingerprints.push(applied);
        Ok(())
    }

    /// Applies the assignments of a validated commit or step.
    fn assign(
        &mut self,
        op: &EditOperation,
        points: &[u32],
    ) -> Result<Vec<FieldChange>, EditError> {
        let mut changes = Vec::new();
        let mut offset = 0;
        for assignment in op.changes.as_deref().unwrap_or_default() {
            let end = offset + assignment.count as usize;
            let state = self.fields.get_mut(&assignment.field).expect("validated");
            // An earlier change of the same edit may have created the label.
            let destination = state.destination(&assignment.to)?;
            let group = state.group_of(destination);
            changes.extend(state.set(assignment.field, &points[offset..end], group));
            offset = end;
        }
        Ok(changes)
    }

    /// Puts the points of a commit or step back to their groups before it, or again after it.
    fn restore(fields: &mut HashMap<usize, FieldState>, commit: &Commit, before: bool) {
        let changes: Box<dyn Iterator<Item = &FieldChange>> = if before {
            Box::new(commit.changes.iter().rev())
        } else {
            Box::new(commit.changes.iter())
        };
        for change in changes {
            fields
                .get_mut(&change.field)
                .expect("changed field")
                .restore(change, before);
        }
    }

    /// The net change of the open transaction's applied steps: the points whose groups
    /// differ from before the transaction, one change per field and group after. A point
    /// changed and then changed back drops out.
    fn squash(&self, field: usize) -> Vec<FieldChange> {
        let Some(transaction) = self
            .histories
            .get(&field)
            .and_then(|history| history.transaction.as_ref())
        else {
            return Vec::new();
        };
        let mut first: Vec<(usize, BTreeMap<u32, u32>)> = Vec::new();
        for step in &transaction.steps[..transaction.cursor] {
            for change in &step.changes {
                let index = match first.iter().position(|(field, _)| *field == change.field) {
                    Some(index) => index,
                    None => {
                        first.push((change.field, BTreeMap::new()));
                        first.len() - 1
                    }
                };
                for (point, before) in change.points.iter().zip(&change.before) {
                    first[index].1.entry(*point).or_insert(*before);
                }
            }
        }
        let mut changes = Vec::new();
        for (field, before) in first {
            let groups = self.fields[&field].groups();
            let mut by_group: BTreeMap<u32, FieldChange> = BTreeMap::new();
            for (point, before) in before {
                let after = groups[point as usize];
                if after == before {
                    continue;
                }
                let change = by_group.entry(after).or_insert_with(|| FieldChange {
                    field,
                    points: Vec::new(),
                    before: Vec::new(),
                    after,
                });
                change.points.push(point);
                change.before.push(before);
            }
            changes.extend(by_group.into_values());
        }
        changes
    }

    pub fn field(&mut self, cloud: &Cloud, field: usize) -> Result<&mut FieldState, EditError> {
        if !self.fields.contains_key(&field) {
            let state = FieldState::new(cloud, field).ok_or("The edited field does not exist.")?;
            self.fields.insert(field, state);
        }
        Ok(self.fields.get_mut(&field).unwrap())
    }

    /// The history of each field that has commits or an open transaction.
    pub fn history(&self) -> Vec<HistoryInfo> {
        self.histories
            .iter()
            .filter(|(_, history)| !history.commits.is_empty() || history.transaction.is_some())
            .map(|(field, history)| HistoryInfo {
                field: *field,
                head: history.head,
                commits: history.commits.iter().map(Commit::info).collect(),
                transaction: history.transaction.as_ref().map(|transaction| TransactionInfo {
                    cursor: transaction.cursor,
                    steps: transaction.steps.iter().map(Commit::info).collect(),
                }),
            })
            .collect()
    }

    /// The points whose labels an applied commit, undo, or redo changed, by field.
    /// Steps of an open transaction don't count until they are committed.
    pub fn changed_by(&self, op: &EditOperation) -> Vec<(usize, &[u32])> {
        let id = match op.kind {
            EditKind::Commit => Some(op.seq),
            EditKind::Undo | EditKind::Redo => op.commit,
            _ => None,
        };
        id.and_then(|id| {
            self.histories
                .values()
                .find_map(|history| history.commits.iter().find(|commit| commit.id == id))
        })
        .map(|commit| {
            commit
                .changes
                .iter()
                .map(|change| (change.field, change.points.as_slice()))
                .collect()
        })
        .unwrap_or_default()
    }

    /// The changes of a commit or a step of the open transaction, in the binary
    /// format of `GET …/commits/{id}`.
    pub fn commit_bytes(&self, id: u64) -> Option<Vec<u8>> {
        let commit = self.histories.values().find_map(|history| {
            let steps = history.transaction.iter().flat_map(|transaction| &transaction.steps);
            history.commits.iter().chain(steps).find(|commit| commit.id == id)
        })?;
        let size: usize = commit
            .changes
            .iter()
            .map(|change| 12 + 8 * change.points.len())
            .sum();
        let mut bytes = Vec::with_capacity(4 + size);
        bytes.extend_from_slice(&(commit.changes.len() as u32).to_le_bytes());
        for change in &commit.changes {
            for value in [
                change.field as u32,
                change.after,
                change.points.len() as u32,
            ] {
                bytes.extend_from_slice(&value.to_le_bytes());
            }
            for value in change.points.iter().chain(&change.before) {
                bytes.extend_from_slice(&value.to_le_bytes());
            }
        }
        Some(bytes)
    }

    /// Replays log records from the original file. On failure, returns the `seq` of
    /// the record that failed and why.
    pub fn replay(cloud: &Cloud, records: &[Record<EditOperation>]) -> Result<Self, (u64, EditError)> {
        let mut state = Self::default();
        for (op, points) in records {
            // Logs from before conflicts were refused may repeat a `seq`; the first counts.
            if op.seq <= state.seq {
                continue;
            }
            state.check(cloud, op, points).map_err(|error| (op.seq, error))?;
            state.apply(cloud, op, points).map_err(|error| (op.seq, error))?;
        }
        Ok(state)
    }

    /// The shortest log that rebuilds the current state: per field, its commits (with
    /// the undone ones undone again), checkpoint names, and the open transaction's steps
    /// (with the ones moved back moved back again). What was discarded, dropped by a
    /// later commit, or undone and redone leaves no trace. Commits and steps get new
    /// IDs; labels created by edits that left no trace aren't created again.
    pub fn compacted(&self) -> Vec<Record<EditOperation>> {
        let mut log: Vec<Record<EditOperation>> = Vec::new();
        let op = |seq: u64, kind: EditKind, field: usize| EditOperation {
            seq,
            kind,
            field: Some(field),
            message: None,
            changes: None,
            commit: None,
            step: None,
            time: None,
            source: None,
        };
        for (&field, history) in &self.histories {
            if history.commits.is_empty() && history.transaction.is_none() {
                continue;
            }
            let state = &self.fields[&field];
            let add = |log: &mut Vec<Record<EditOperation>>, kind: EditKind, commit: &Commit| {
                let seq = log.len() as u64 + 1;
                let mut points = Vec::new();
                let changes = commit
                    .changes
                    .iter()
                    .map(|change| {
                        points.extend_from_slice(&change.points);
                        Assignment {
                            field: change.field,
                            to: state.target(change.after),
                            count: change.points.len() as u32,
                        }
                    })
                    .collect();
                log.push((
                    EditOperation {
                        message: Some(commit.message.clone()),
                        changes: Some(changes),
                        time: commit.time,
                        ..op(seq, kind, field)
                    },
                    points,
                ));
                seq
            };
            let ids: Vec<u64> = history
                .commits
                .iter()
                .map(|commit| add(&mut log, EditKind::Commit, commit))
                .collect();
            for index in (history.head..ids.len()).rev() {
                let seq = log.len() as u64 + 1;
                log.push((
                    EditOperation {
                        commit: Some(ids[index]),
                        ..op(seq, EditKind::Undo, field)
                    },
                    Vec::new(),
                ));
            }
            for (commit, id) in history.commits.iter().zip(&ids) {
                if let Some(name) = &commit.name {
                    let seq = log.len() as u64 + 1;
                    log.push((
                        EditOperation {
                            message: Some(name.clone()),
                            commit: Some(*id),
                            ..op(seq, EditKind::Name, field)
                        },
                        Vec::new(),
                    ));
                }
            }
            let Some(transaction) = &history.transaction else {
                continue;
            };
            if transaction.steps.is_empty() {
                // An open transaction without steps: a step that changes nothing opens it.
                let seq = log.len() as u64 + 1;
                let group = state.groups()[0];
                log.push((
                    EditOperation {
                        changes: Some(vec![Assignment {
                            field,
                            to: state.target(group),
                            count: 1,
                        }]),
                        ..op(seq, EditKind::Step, field)
                    },
                    vec![0],
                ));
                continue;
            }
            let steps: Vec<u64> = transaction
                .steps
                .iter()
                .map(|step| add(&mut log, EditKind::Step, step))
                .collect();
            for index in (transaction.cursor..steps.len()).rev() {
                let seq = log.len() as u64 + 1;
                log.push((
                    EditOperation {
                        step: Some(steps[index]),
                        ..op(seq, EditKind::Back, field)
                    },
                    Vec::new(),
                ));
            }
        }
        log
    }

    /// Whether another state has the same labels and histories, apart from the IDs of
    /// commits and steps and the numbering of groups. Labels are compared as text.
    pub fn same_as(&self, other: &EditState) -> bool {
        for (field, state) in &self.fields {
            let Some(theirs) = other.fields.get(field) else {
                if state.groups != state.original {
                    return false;
                }
                continue;
            };
            let translate = state.translation(theirs);
            if state.groups.len() != theirs.groups.len()
                || state
                    .groups
                    .iter()
                    .zip(&theirs.groups)
                    .any(|(mine, their)| translate[*mine as usize] != Some(*their))
            {
                return false;
            }
        }
        let kept = |state: &EditState| -> Vec<usize> {
            state
                .histories
                .iter()
                .filter(|(_, history)| !history.commits.is_empty() || history.transaction.is_some())
                .map(|(field, _)| *field)
                .collect()
        };
        if kept(self) != kept(other) {
            return false;
        }
        for field in kept(self) {
            let (mine, theirs) = (&self.histories[&field], &other.histories[&field]);
            let same_commits = |a: &[Commit], b: &[Commit]| {
                a.len() == b.len()
                    && a.iter().zip(b).all(|(a, b)| {
                        a.message == b.message
                            && a.time == b.time
                            && a.name == b.name
                            && a.changes.len() == b.changes.len()
                            && a.changes.iter().zip(&b.changes).all(|(a, b)| {
                                let translate = self.fields[&a.field].translation(&other.fields[&b.field]);
                                a.field == b.field
                                    && a.points == b.points
                                    && translate[a.after as usize] == Some(b.after)
                                    && a.before.len() == b.before.len()
                                    && a.before.iter().zip(&b.before).all(|(x, y)| translate[*x as usize] == Some(*y))
                            })
                    })
            };
            let same_transaction = match (&mine.transaction, &theirs.transaction) {
                (None, None) => true,
                (Some(a), Some(b)) => a.cursor == b.cursor && same_commits(&a.steps, &b.steps),
                _ => false,
            };
            if mine.head != theirs.head || !same_commits(&mine.commits, &theirs.commits) || !same_transaction {
                return false;
            }
        }
        true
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

/// Identifies an operation with its points, leaving out the time the server set.
fn fingerprint(op: &EditOperation, points: &[u32]) -> u64 {
    let content = (
        op.seq,
        op.kind,
        op.field,
        &op.message,
        &op.changes,
        op.commit,
        op.step,
        &op.source,
    );
    let mut hasher = DefaultHasher::new();
    hasher.write(&serde_json::to_vec(&content).unwrap_or_default());
    hasher.write_usize(points.len());
    for point in points {
        hasher.write_u32(*point);
    }
    hasher.finish()
}

/// The points of an operation's own assignments. An operation with a source carries
/// the points of its selection steps after them, which applying it ignores.
fn own_points<'a>(op: &EditOperation, points: &'a [u32]) -> &'a [u32] {
    if op.source.is_none() {
        return points;
    }
    &points[..source::assignment_points(op).min(points.len())]
}

/// The first bytes of the history log, so it can't be mistaken for an older log.
pub const LOG_MAGIC: &[u8; 8] = b"PCTLOG02";

/// Writes one log record: header length, JSON header, points length, points.
pub fn write_record(out: &mut impl Write, op: &impl Serialize, points: &[u32]) -> io::Result<()> {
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

/// A log record: the operation and its points.
pub type Record<T> = (T, Vec<u32>);

/// Reads log records from `start` until the end. Returns the records and the end of
/// the complete ones, so a record cut short by a crash can be dropped. A complete
/// record that doesn't parse is an error, so a log is never cut at a record that
/// another version wrote.
pub fn read_records<T: DeserializeOwned>(
    bytes: &[u8],
    start: usize,
) -> Result<(Vec<Record<T>>, u64), String> {
    let mut records = Vec::new();
    let mut offset = start;
    let take = |offset: &mut usize, length: usize| -> Option<&[u8]> {
        let slice = bytes.get(*offset..offset.checked_add(length)?)?;
        *offset += length;
        Some(slice)
    };
    loop {
        let start = offset;
        let Some((header, points)) = (|| {
            let header_length = u32::from_le_bytes(take(&mut offset, 4)?.try_into().ok()?) as usize;
            let header = take(&mut offset, header_length)?;
            let points_length = u32::from_le_bytes(take(&mut offset, 4)?.try_into().ok()?) as usize;
            let points = take(&mut offset, points_length)?
                .chunks_exact(4)
                .map(|chunk| u32::from_le_bytes(chunk.try_into().unwrap()))
                .collect::<Vec<u32>>();
            Some((header, points))
        })() else {
            return Ok((records, start as u64));
        };
        let op = serde_json::from_slice(header).map_err(|error| {
            format!("The edit log has a record this version can't read: {error}")
        })?;
        records.push((op, points));
    }
}

/// Decodes the points part of a commit request.
pub fn decode_points(bytes: &[u8]) -> Result<Vec<u32>, EditError> {
    if !bytes.len().is_multiple_of(4) {
        return Err("The points part must hold whole u32 values.".into());
    }
    Ok(bytes
        .chunks_exact(4)
        .map(|chunk| u32::from_le_bytes(chunk.try_into().unwrap()))
        .collect())
}
