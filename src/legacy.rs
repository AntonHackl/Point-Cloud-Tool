//! Moves edit logs of earlier versions into the history. Those logs held one
//! assignment per record, with undo and redo per field. Replaying them gives the
//! labels the plot had; the assignments still in effect, in log order, become one
//! commit each. Undo per field only ever took back the field's latest assignment,
//! so these commits give exactly the same labels, which `migrate` checks.

use std::collections::HashMap;

use serde::Deserialize;

use crate::{
    cloud::Cloud,
    edits::{Assignment, EditKind, EditOperation, EditState, EditTarget, FieldChange, Record},
};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "lowercase")]
enum LegacyKind {
    Assign,
    Undo,
    Redo,
}

/// A record of an earlier edit log.
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LegacyOperation {
    seq: u64,
    field: usize,
    kind: LegacyKind,
    #[serde(default)]
    to: Option<EditTarget>,
}

/// An assignment that changed points, with what it changed.
struct Applied {
    seq: u64,
    to: EditTarget,
    change: FieldChange,
}

/// Replays an earlier log. Returns the new edit state and the records of the new
/// log, one commit per assignment still in effect.
pub fn migrate(
    cloud: &Cloud,
    records: Vec<Record<LegacyOperation>>,
) -> Result<(EditState, Vec<Record<EditOperation>>), String> {
    let mut legacy = EditState::default();
    let mut undo: HashMap<usize, Vec<Applied>> = HashMap::new();
    let mut redo: HashMap<usize, Vec<Applied>> = HashMap::new();
    let mut seq = 0;
    for (op, points) in records {
        // Earlier versions skipped records that repeated an applied `seq`.
        if op.seq <= seq {
            continue;
        }
        if op.seq != seq + 1 {
            return Err(format!("Edit {} follows edit {seq}.", op.seq));
        }
        seq = op.seq;
        let fail = |message: String| format!("Could not replay edit {}: {message}", op.seq);
        let state = legacy
            .field(cloud, op.field)
            .map_err(|error| fail(format!("{error:?}")))?;
        let undo = undo.entry(op.field).or_default();
        let redo = redo.entry(op.field).or_default();
        match op.kind {
            LegacyKind::Assign => {
                let to = op.to.ok_or_else(|| fail("no destination".into()))?;
                state
                    .check_points(&points)
                    .map_err(|error| fail(format!("{error:?}")))?;
                let destination = state
                    .destination(&to)
                    .map_err(|error| fail(format!("{error:?}")))?;
                let group = state.group_of(destination);
                if let Some(change) = state.set(op.field, &points, group) {
                    undo.push(Applied {
                        seq: op.seq,
                        to,
                        change,
                    });
                    redo.clear();
                }
            }
            LegacyKind::Undo => {
                let applied = undo.pop().ok_or_else(|| fail("nothing to undo".into()))?;
                state.restore(&applied.change, true);
                redo.push(applied);
            }
            LegacyKind::Redo => {
                let applied = redo.pop().ok_or_else(|| fail("nothing to redo".into()))?;
                state.restore(&applied.change, false);
                undo.push(applied);
            }
        }
    }

    let mut kept: Vec<Applied> = undo.into_values().flatten().collect();
    kept.sort_by_key(|applied| applied.seq);
    let mut state = EditState::default();
    let mut log = Vec::with_capacity(kept.len());
    for (index, Applied { seq, to, change }) in kept.into_iter().enumerate() {
        let FieldChange { field, points, .. } = change;
        let field_name = cloud
            .meta
            .fields
            .iter()
            .find(|info| info.id == field)
            .map_or_else(|| format!("field {field}"), |info| info.name.clone());
        let count = points.len();
        let message = match &to {
            EditTarget::Label(label) => format!("{count} points → {label} ({field_name})"),
            EditTarget::Unassigned => format!("{count} points unassigned ({field_name})"),
        };
        let op = EditOperation {
            seq: index as u64 + 1,
            kind: EditKind::Commit,
            message: Some(message),
            changes: Some(vec![Assignment {
                field,
                to,
                count: count as u32,
            }]),
            field: None,
            commit: None,
            step: None,
            time: None,
            source: None,
        };
        let replay = state
            .check(cloud, &op, &points)
            .and_then(|_| state.apply(cloud, &op, &points));
        replay.map_err(|error| format!("Could not move edit {seq} into the history: {error:?}"))?;
        log.push((op, points));
    }

    // Compare by label text: group numbers differ where undone assignments created labels.
    for (field, before) in &legacy.fields {
        let after = state
            .field(cloud, *field)
            .map_err(|error| format!("{error:?}"))?;
        let same = before
            .groups()
            .iter()
            .zip(after.groups())
            .all(|(old, new)| before.label_text(*old) == after.label_text(*new));
        if !same {
            return Err(format!(
                "Moving the edits into the history would change the labels of field {field}."
            ));
        }
    }
    Ok((state, log))
}
