//! Where an operation came from, as the viewer saw it: who made it and when, and for an
//! edit, how the selection it was made with came about. The edit log keeps it with each
//! operation so annotation errors can be traced to their cause. Applying and replaying
//! edits never look at it.
//!
//! The log stores a source as the JSON the viewer sent, checked against these types when
//! the edit arrives. Reading a log doesn't check it again, so a later version can add to
//! it without older builds failing to read its logs.

use serde::{Deserialize, Serialize};
use ts_rs::TS;

use crate::{
    area::CameraView,
    edits::EditOperation,
    segment::{SegmentDomain, SegmentModel},
};

/// The format version of `EditSource`.
pub const SOURCE_VERSION: u32 = 1;

/// Where an operation came from. `at` and `session` come with every operation; the
/// rest only with an edit: a step, or a commit that carries changes.
///
/// After the points of an edit's assignments, the points part holds each step's added
/// points, then its removed points, every run sorted ascending. Starting from nothing,
/// taking each step as (selection − removed) ∪ added gives the selection the edit was
/// made with.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct EditSource {
    /// Format version, 1.
    #[ts(type = "1")]
    pub v: u32,
    /// The viewer's clock when the operation was made, in milliseconds since the Unix epoch.
    #[ts(type = "number")]
    pub at: u64,
    /// A random ID per viewer page load, to group operations into sessions.
    pub session: String,
    /// An annotator code, such as "P07". The viewer no longer sends it, since each plot
    /// has one annotator; logs written before may still carry it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub annotator: Option<String>,
    /// For an edit: the kind of edit.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub tool: Option<EditTool>,
    /// For an edit: how many points the selection it was made with held. The points it
    /// changed are among them.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub selected: Option<u32>,
    /// For an edit: how that selection came about, oldest first, since it was last empty
    /// or replaced.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub steps: Option<Vec<SelectionStep>>,
    /// For an edit: what the lasso and the brush could select when it was made.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub context: Option<SelectionContext>,
    /// For a split into trees: the clicked seeds and how the instance was divided. The
    /// selection is then the instance's points the split took.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub trees: Option<TreeSplit>,
}

/// How Split into trees divided an instance: each point went to the seed it reaches by the
/// shortest path through the instance's cubes of `voxel` metres (comparative shortest path).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct TreeSplit {
    /// The clicked seeds, one per tree, in the order clicked. The first tree keeps the
    /// instance's label.
    pub seeds: Vec<TreeSeed>,
    /// The edge of the cubes, in metres.
    pub voxel: f64,
    /// Points in parts that no path from a seed reaches. Each such part went, whole, to the
    /// tree with the reached point nearest to it.
    pub unreached: u32,
}

/// One seed of a split into trees.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct TreeSeed {
    pub point: u32,
    /// The point's position, in the coordinates of `…/positions`.
    pub xyz: [f64; 3],
    /// The label of the tree's instance after the split.
    pub label: String,
    /// How many points the tree took.
    pub points: u32,
}

/// The kind of edit, as the viewer's tools name it.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "lowercase")]
#[ts(export)]
pub enum EditTool {
    Class,
    Move,
    Split,
    Unassign,
    Merge,
    Revert,
}

/// One change of the selection.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct SelectionStep {
    #[serde(flatten)]
    #[ts(flatten)]
    pub by: StepKind,
    pub mode: SelectionMode,
    /// The viewer's clock when the step began and ended, in milliseconds since the Unix epoch.
    #[ts(type = "number")]
    pub start: u64,
    #[ts(type = "number")]
    pub end: u64,
    /// How many points the step added to and removed from the selection. The points
    /// follow in the points part.
    pub added: u32,
    pub removed: u32,
    /// The view the step selected through, for steps made in the view.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub view: Option<StepView>,
    /// What the lasso and the brush could select then, for steps made in the view.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub context: Option<SelectionContext>,
}

/// What made a selection step, with what only that kind records.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(tag = "kind", rename_all = "lowercase")]
#[ts(export)]
pub enum StepKind {
    /// One object of the Segment tool, from its first click until it was finished.
    Snap {
        /// The clicks, in order.
        clicks: Vec<SnapClick>,
        domain: SegmentDomain,
        /// The model's estimate of the IoU of the object's last mask.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        #[ts(optional)]
        score: Option<f64>,
        /// The checkpoint that computed the mask, when the service reports it.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        #[ts(optional)]
        model: Option<SegmentModel>,
    },
    /// One closed lasso polygon.
    Lasso {
        /// The corners in CSS pixels of the view, from its top left.
        #[ts(type = "Array<[number, number]>")]
        corners: Vec<[f64; 2]>,
    },
    /// One brush stroke, from pressing the button to letting go.
    Brush {
        /// Each dab's centre and radius, in CSS pixels of the view.
        #[ts(type = "Array<[number, number, number]>")]
        dabs: Vec<[f64; 3]>,
    },
    /// Every point of one label within the area: an instance as Merge takes it, or the
    /// class or instance the Wand selects. With `gap`, only the part of the label connected
    /// to the clicked point, as the Wand's connected mode takes it.
    Instance {
        #[ts(type = "number")]
        field: usize,
        label: String,
        /// The largest gap between points the connected part bridged, in metres.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        #[ts(optional)]
        gap: Option<f64>,
        /// The index of the point clicked, which the connected part grew from.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        #[ts(optional, type = "number")]
        seed: Option<u64>,
    },
    /// The points of a commit, as Revert takes them.
    Commit {
        #[ts(type = "number")]
        commit: u64,
    },
    /// A change of the selection that no tool explains, such as a lasso applied again
    /// after points were hidden.
    Other {
        #[serde(default, skip_serializing_if = "Option::is_none")]
        #[ts(optional)]
        reason: Option<String>,
    },
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "lowercase")]
#[ts(export)]
pub enum SelectionMode {
    Replace,
    Add,
    Subtract,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct SnapClick {
    pub point: u32,
    /// The point's position, in the coordinates of `…/positions`.
    pub xyz: [f64; 3],
}

/// The view a step selected through. Positions are in the coordinates of `…/positions`:
/// metres from the centre of the file's bounds.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct StepView {
    pub camera: CameraView,
    /// The view-projection matrix the step selected with, column-major.
    #[ts(type = "number[]")]
    pub matrix: [f64; 16],
    /// The view's size in CSS pixels; lasso corners and brush dabs are in these.
    pub width: f64,
    pub height: f64,
    /// Vertical field of view, in degrees.
    pub fov: f64,
    /// The near and far planes in metres; `far` is the depth limit when one is set.
    pub near: f64,
    pub far: f64,
}

/// What the lasso and the brush could select at one moment.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct SelectionContext {
    /// How many points could be selected.
    pub selectable: u32,
    /// The depth limit in metres, if one was set.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub far_limit: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub hidden: Option<HiddenPoints>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub hidden_classes: Option<Vec<HiddenClasses>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub focus: Option<FocusContext>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub area: Option<AreaContext>,
    /// The height slice, if one was set: points outside it could not be selected.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub height: Option<HeightContext>,
}

/// The height slice, in metres above the plot's lowest point (the lowest z among its
/// points), or with `ground`, above the ground under each point. Up is +z. An end at the
/// bottom or top of the plot keeps everything beyond it.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct HeightContext {
    pub min: f64,
    pub max: f64,
    /// Whether the heights were measured from the ground, as the viewer estimates it from
    /// the lowest points. Slices written before the choice existed have none.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub ground: Option<bool>,
}

/// Points hidden with H or Shift+H.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct HiddenPoints {
    pub points: u32,
    /// The key that hid points last.
    pub key: HideKey,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[ts(export)]
pub enum HideKey {
    #[serde(rename = "H")]
    H,
    #[serde(rename = "Shift+H")]
    ShiftH,
}

/// Class labels hidden in one class field.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct HiddenClasses {
    #[ts(type = "number")]
    pub field: usize,
    pub labels: Vec<String>,
}

/// The instance in focus.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct FocusContext {
    pub mode: FocusMode,
    #[ts(type = "number")]
    pub field: usize,
    pub label: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "lowercase")]
#[ts(export)]
pub enum FocusMode {
    /// The instance and the ones touching it.
    Neighbours,
    /// The instance alone.
    Isolated,
}

/// The isolated area.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct AreaContext {
    pub points: u32,
    /// The saved area's name, if the area came from one.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub name: Option<String>,
    /// Whether extend mode was on, so faded points could be selected too.
    pub extending: bool,
}

impl EditSource {
    /// How many points the steps add and remove in all.
    pub fn step_points(&self) -> usize {
        self.steps
            .iter()
            .flatten()
            .map(|step| step.added as usize + step.removed as usize)
            .sum()
    }
}

/// How many of an edit's points belong to its assignments.
pub fn assignment_points(op: &EditOperation) -> usize {
    op.changes
        .iter()
        .flatten()
        .map(|assignment| assignment.count as usize)
        .sum()
}

/// Checks the source of an edit as it arrives, and fits it to the points part. An edit
/// is never refused because of its source: one that doesn't read, or whose step points
/// don't match what follows the assignments' points, is dropped with those points, and
/// the edit is stored without it. Returns why it was dropped.
pub fn fit_source(op: &mut EditOperation, points: &mut Vec<u32>, point_count: usize) -> Option<String> {
    let value = op.source.as_ref()?;
    let own = assignment_points(op);
    if points.len() < own {
        // The edit itself is short of points; checking it refuses it.
        return None;
    }
    let extra = points.len() - own;
    let problem = match serde_json::from_value::<EditSource>(value.clone()) {
        Err(error) => format!("it doesn't read: {error}"),
        Ok(source) if source.v != SOURCE_VERSION => format!("it has version {}", source.v),
        Ok(source) if source.step_points() != extra => format!(
            "its steps declare {} points, the request has {extra}",
            source.step_points()
        ),
        Ok(source) => runs_problem(&source, &points[own..], point_count)?,
    };
    op.source = None;
    points.truncate(own);
    Some(problem)
}

/// Why the step points don't form sorted runs inside the plot, if they don't.
fn runs_problem(source: &EditSource, mut points: &[u32], point_count: usize) -> Option<String> {
    for (index, step) in source.steps.iter().flatten().enumerate() {
        for count in [step.added, step.removed] {
            let (run, rest) = points.split_at(count as usize);
            points = rest;
            let sorted = run.windows(2).all(|pair| pair[0] < pair[1]);
            let inside = run.last().is_none_or(|last| (*last as usize) < point_count);
            if !sorted || !inside {
                return Some(format!(
                    "the points of step {} are not sorted inside the plot",
                    index + 1
                ));
            }
        }
    }
    None
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::edits::{Assignment, EditKind, EditTarget};

    fn step(added: u32, removed: u32) -> serde_json::Value {
        serde_json::json!({
            "kind": "lasso", "corners": [[1.0, 2.0], [3.0, 4.0], [5.0, 1.0]],
            "mode": "add", "start": 1, "end": 2, "added": added, "removed": removed,
        })
    }

    fn edit(source: serde_json::Value) -> EditOperation {
        EditOperation {
            seq: 1,
            kind: EditKind::Commit,
            field: None,
            message: None,
            changes: Some(vec![Assignment {
                field: 0,
                to: EditTarget::Unassigned,
                count: 2,
            }]),
            commit: None,
            step: None,
            time: None,
            source: Some(source),
        }
    }

    fn source(steps: Vec<serde_json::Value>) -> serde_json::Value {
        serde_json::json!({
            "v": 1, "at": 5, "session": "s", "annotator": "P07", "tool": "class",
            "selected": 3, "steps": steps,
        })
    }

    #[test]
    fn keeps_a_source_that_matches_its_points() {
        let mut op = edit(source(vec![step(3, 0), step(0, 1)]));
        let mut points = vec![1, 2, 1, 2, 7, 7];
        assert_eq!(fit_source(&mut op, &mut points, 10), None);
        assert!(op.source.is_some());
        assert_eq!(points.len(), 6);
    }

    #[test]
    fn drops_a_source_whose_counts_dont_match() {
        let mut op = edit(source(vec![step(3, 0)]));
        let mut points = vec![1, 2, 1, 2];
        assert!(fit_source(&mut op, &mut points, 10).is_some());
        assert!(op.source.is_none());
        assert_eq!(points, vec![1, 2]);
    }

    #[test]
    fn drops_a_source_that_doesnt_read_or_has_unsorted_points() {
        let mut op = edit(serde_json::json!({ "v": 1, "steps": "many" }));
        let mut points = vec![1, 2];
        assert!(fit_source(&mut op, &mut points, 10).is_some());
        assert!(op.source.is_none());

        let mut op = edit(source(vec![step(2, 0)]));
        let mut points = vec![1, 2, 5, 4];
        assert!(fit_source(&mut op, &mut points, 10).is_some());
        assert_eq!(points, vec![1, 2]);

        let mut op = edit(source(vec![step(1, 0)]));
        let mut points = vec![1, 2, 10];
        assert!(fit_source(&mut op, &mut points, 10).is_some());
    }

    #[test]
    fn reads_every_kind_of_step() {
        let view = serde_json::json!({
            "camera": { "position": [0, 0, 10], "target": [0, 0, 0], "rotation": [0, 0, 0, 1] },
            "matrix": [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1],
            "width": 800, "height": 600, "fov": 50, "near": 0.1, "far": 100,
        });
        let context = serde_json::json!({
            "selectable": 100, "farLimit": 30, "hidden": { "points": 4, "key": "Shift+H" },
            "hiddenClasses": [{ "field": 1, "labels": ["2"] }],
            "focus": { "mode": "isolated", "field": 0, "label": "7" },
            "area": { "points": 50, "name": "North", "extending": false },
        });
        let steps = serde_json::json!([
            { "kind": "snap", "clicks": [{ "point": 3, "xyz": [1, 2, 3] }], "domain": "Outdoor",
              "score": 0.9, "model": { "file": "SNAP_C.pth", "sha256": "ab" },
              "mode": "replace", "start": 1, "end": 2, "added": 0, "removed": 0, "view": view, "context": context },
            { "kind": "brush", "dabs": [[1, 2, 3]], "mode": "subtract", "start": 1, "end": 2, "added": 0, "removed": 0 },
            { "kind": "instance", "field": 0, "label": "4", "mode": "replace", "start": 1, "end": 2, "added": 0, "removed": 0 },
            { "kind": "commit", "commit": 12, "mode": "replace", "start": 1, "end": 2, "added": 0, "removed": 0 },
            { "kind": "other", "reason": "visibility", "mode": "add", "start": 1, "end": 2, "added": 0, "removed": 0 },
        ]);
        let source: EditSource = serde_json::from_value(serde_json::json!({
            "v": 1, "at": 5, "session": "s", "tool": "merge", "selected": 0, "steps": steps, "context": context,
        }))
        .unwrap();
        assert_eq!(source.steps.as_ref().unwrap().len(), 5);
        assert!(matches!(source.steps.unwrap()[0].by, StepKind::Snap { .. }));
    }

    #[test]
    fn reads_contexts_with_and_without_a_height_slice() {
        // Logs written before the height slice have no `height`.
        let old: SelectionContext = serde_json::from_value(serde_json::json!({ "selectable": 10, "farLimit": 30 })).unwrap();
        assert_eq!(old.height, None);
        assert_eq!(serde_json::to_value(&old).unwrap(), serde_json::json!({ "selectable": 10, "farLimit": 30.0 }));

        let sliced = serde_json::json!({ "selectable": 10, "height": { "min": 1.0, "max": 6.5 } });
        let context: SelectionContext = serde_json::from_value(sliced.clone()).unwrap();
        assert_eq!(context.height, Some(HeightContext { min: 1.0, max: 6.5, ground: None }));
        assert_eq!(serde_json::to_value(&context).unwrap(), sliced);

        let above_ground = serde_json::json!({ "selectable": 10, "height": { "min": 0.5, "max": 3.0, "ground": true } });
        let context: SelectionContext = serde_json::from_value(above_ground.clone()).unwrap();
        assert_eq!(context.height.as_ref().and_then(|height| height.ground), Some(true));
        assert_eq!(serde_json::to_value(&context).unwrap(), above_ground);

        // An edit whose steps were made with a slice keeps its source.
        let mut step = step(2, 0);
        step["context"] = sliced;
        let mut op = edit(source(vec![step]));
        let mut points = vec![1, 2, 3, 4];
        assert_eq!(fit_source(&mut op, &mut points, 10), None);
        assert!(op.source.is_some());
    }

    #[test]
    fn reads_sources_with_and_without_a_split_into_trees() {
        // Sources written before Split into trees have no `trees`.
        let old: EditSource = serde_json::from_value(serde_json::json!({
            "v": 1, "at": 5, "session": "s", "tool": "split", "selected": 0,
        }))
        .unwrap();
        assert_eq!(old.trees, None);

        let split = serde_json::json!({
            "v": 1, "at": 5, "session": "s", "tool": "split", "selected": 0,
            "trees": {
                "seeds": [
                    { "point": 3, "xyz": [1.0, 2.0, 0.5], "label": "7", "points": 40 },
                    { "point": 9, "xyz": [4.0, 2.0, 0.75], "label": "12", "points": 25 },
                ],
                "voxel": 0.15, "unreached": 2,
            },
        });
        let source: EditSource = serde_json::from_value(split.clone()).unwrap();
        let trees = source.trees.as_ref().unwrap();
        assert_eq!(trees.seeds[1].label, "12");
        assert_eq!(serde_json::to_value(&source).unwrap(), split);
    }
}
