//! The part of a plot the viewer works on, and where its camera was, so a reload
//! brings both back.
//!
//! An area is a set of point indices, stored as ranges: pairs of little-endian
//! `u32` (first point, number of points), in increasing order. Ranges neither
//! overlap nor touch, so every set has one encoding. Spatial cutouts of scans
//! are mostly long runs in record order, so this is much smaller than a list.

use std::collections::BTreeMap;

use serde::{Deserialize, Serialize};
use ts_rs::TS;

/// Starts a file holding an area's ranges, such as `area.bin`.
pub const AREA_MAGIC: &[u8; 8] = b"PCTAREA1";

/// Where the camera was, in the coordinates of `…/positions` (relative to the
/// center of the file's bounds).
#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
#[ts(export)]
pub struct CameraView {
    pub position: [f64; 3],
    /// The point the camera orbits.
    pub target: [f64; 3],
    /// The viewing direction relative to looking at `target`, as a quaternion
    /// `[x, y, z, w]`: the view keeps its direction when the orbit point moves.
    pub rotation: [f64; 4],
}

impl CameraView {
    pub fn decode(bytes: &[u8]) -> Result<Self, String> {
        let view: Self =
            serde_json::from_slice(bytes).map_err(|error| format!("Invalid camera: {error}"))?;
        view.validate()?;
        Ok(view)
    }

    pub fn validate(&self) -> Result<(), String> {
        let view = self;
        let values = view
            .position
            .iter()
            .chain(&view.target)
            .chain(&view.rotation);
        if !values.clone().all(|value| value.is_finite()) {
            return Err("The camera has a value that is not a finite number.".into());
        }
        let length = view
            .rotation
            .iter()
            .map(|value| value * value)
            .sum::<f64>()
            .sqrt();
        if (length - 1.0).abs() > 1e-3 {
            return Err("The camera's rotation is not a unit quaternion.".into());
        }
        if view.position == view.target {
            return Err("The camera is at its orbit point.".into());
        }
        Ok(())
    }
}

/// The most saved areas a plot keeps.
pub const MAX_SAVED_AREAS: usize = 200;
const MAX_AREA_NAME: usize = 80;

/// An area saved under a name, to go back to: its points (`GET …/areas/{id}`) and
/// where the camera was.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
#[ts(export)]
pub struct SavedArea {
    pub id: u32,
    pub name: String,
    pub camera: CameraView,
    /// How many points the area holds.
    pub points: u32,
    /// Milliseconds since the Unix epoch.
    #[ts(type = "number")]
    pub created_at: u64,
    /// When its points were last replaced, in milliseconds since the Unix epoch.
    #[ts(type = "number")]
    pub updated_at: u64,
    /// The fields this area is done for, by field name.
    #[serde(default)]
    pub done: BTreeMap<String, DoneMark>,
}

/// That a saved area is done for a field.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
#[ts(export)]
pub struct DoneMark {
    /// When it was marked done, in milliseconds since the Unix epoch.
    #[ts(type = "number")]
    pub at: u64,
    /// True once a commit, undo, or redo changed the field's labels of a point in the
    /// area after it was marked done. Marking it done again clears this.
    pub changed: bool,
}

/// How much of a plot the areas done for a field cover.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct Coverage {
    /// Points in at least one area done for the field.
    pub points: u32,
    /// Points of the plot.
    pub total: u32,
    /// Saved areas done for the field.
    pub areas: u32,
}

/// The ranges as half-open intervals of point indices.
pub fn intervals(bytes: &[u8]) -> impl Iterator<Item = (u64, u64)> + '_ {
    bytes.chunks_exact(8).map(|pair| {
        let start = u32::from_le_bytes(pair[..4].try_into().unwrap()) as u64;
        let count = u32::from_le_bytes(pair[4..].try_into().unwrap()) as u64;
        (start, start + count)
    })
}

/// The union of several areas, as sorted intervals that neither overlap nor touch.
pub fn union<'a>(areas: impl IntoIterator<Item = &'a [u8]>) -> Vec<(u64, u64)> {
    let mut all: Vec<_> = areas.into_iter().flat_map(intervals).collect();
    all.sort_unstable();
    let mut merged: Vec<(u64, u64)> = Vec::with_capacity(all.len());
    for (start, end) in all {
        match merged.last_mut() {
            Some(last) if start <= last.1 => last.1 = last.1.max(end),
            _ => merged.push((start, end)),
        }
    }
    merged
}

/// How many points sorted, separate intervals hold.
pub fn count(intervals: &[(u64, u64)]) -> u64 {
    intervals.iter().map(|(start, end)| end - start).sum()
}

/// The points of a plot of `point_count` points outside sorted, separate intervals,
/// as ranges. Empty when the intervals hold every point.
pub fn complement(intervals: &[(u64, u64)], point_count: usize) -> Vec<u8> {
    let mut bytes = Vec::new();
    let mut push = |start: u64, end: u64| {
        if end > start {
            bytes.extend_from_slice(&(start as u32).to_le_bytes());
            bytes.extend_from_slice(&((end - start) as u32).to_le_bytes());
        }
    };
    let mut next = 0;
    for &(start, end) in intervals {
        push(next, start.min(point_count as u64));
        next = end;
    }
    push(next, point_count as u64);
    bytes
}

/// Whether any of `points` lies in the area.
pub fn touches(area: &[u8], points: &[u32]) -> bool {
    let intervals: Vec<_> = intervals(area).collect();
    points.iter().any(|&point| {
        let point = point as u64;
        let index = intervals.partition_point(|(start, _)| *start <= point);
        index > 0 && intervals[index - 1].1 > point
    })
}

/// Whether every point of area `inner` is in area `outer`.
pub fn subset(inner: &[u8], outer: &[u8]) -> bool {
    let outer: Vec<_> = intervals(outer).collect();
    intervals(inner).all(|(start, end)| {
        let index = outer.partition_point(|(first, _)| *first <= start);
        index > 0 && outer[index - 1].1 >= end
    })
}

/// Saves the current area under a name, or replaces a saved area's points with it.
#[derive(Debug, Clone, Deserialize, TS)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
#[ts(export)]
pub struct SaveArea {
    pub name: String,
    pub camera: CameraView,
}

/// Renames a saved area.
#[derive(Debug, Clone, Deserialize, TS)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
#[ts(export)]
pub struct RenameArea {
    pub name: String,
}

/// Trims a saved area's name and checks it.
pub fn area_name(name: &str) -> Result<String, String> {
    let name = name.trim();
    if name.is_empty() || name.chars().count() > MAX_AREA_NAME || name.chars().any(char::is_control)
    {
        return Err(format!(
            "An area's name must have 1 to {MAX_AREA_NAME} characters and no line breaks."
        ));
    }
    Ok(name.to_owned())
}

/// Checks a list of saved areas, as stored in a workspace or a project.
pub fn validate_saved(areas: &[SavedArea]) -> Result<(), String> {
    if areas.len() > MAX_SAVED_AREAS {
        return Err("There are too many saved areas.".into());
    }
    let mut ids = std::collections::HashSet::new();
    for area in areas {
        area_name(&area.name)?;
        area.camera.validate()?;
        if !ids.insert(area.id) {
            return Err(format!("Saved area {} appears twice.", area.id));
        }
    }
    Ok(())
}

/// Checks ranges for a plot of `point_count` points and returns how many points
/// they hold.
pub fn validate(bytes: &[u8], point_count: usize) -> Result<u32, String> {
    if bytes.is_empty() {
        return Err("The area holds no points.".into());
    }
    if bytes.len() % 8 != 0 {
        return Err("The area must be pairs of u32.".into());
    }
    let mut end = None::<u64>;
    let mut total = 0_u64;
    for pair in bytes.chunks_exact(8) {
        let start = u32::from_le_bytes(pair[..4].try_into().unwrap()) as u64;
        let count = u32::from_le_bytes(pair[4..].try_into().unwrap()) as u64;
        if count == 0 {
            return Err("An area range holds no points.".into());
        }
        if end.is_some_and(|end| start <= end) {
            return Err("Area ranges must increase and not touch.".into());
        }
        if start + count > point_count as u64 {
            return Err("The area names a point the plot doesn't have.".into());
        }
        end = Some(start + count);
        total += count;
    }
    Ok(total as u32)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn ranges(pairs: &[(u32, u32)]) -> Vec<u8> {
        pairs
            .iter()
            .flat_map(|(start, count)| [start.to_le_bytes(), count.to_le_bytes()].concat())
            .collect()
    }

    #[test]
    fn counts_the_points_of_valid_ranges() {
        assert_eq!(validate(&ranges(&[(0, 3), (5, 1), (9, 1)]), 10), Ok(5));
    }

    #[test]
    fn refuses_ranges_that_are_not_canonical() {
        assert!(validate(&[], 10).is_err());
        assert!(validate(&[0; 4], 10).is_err());
        // Touching ranges must be one range.
        assert!(validate(&ranges(&[(0, 3), (3, 1)]), 10).is_err());
        assert!(validate(&ranges(&[(5, 1), (0, 1)]), 10).is_err());
        assert!(validate(&ranges(&[(0, 0)]), 10).is_err());
        assert!(validate(&ranges(&[(8, 3)]), 10).is_err());
        assert!(validate(&ranges(&[(u32::MAX, 1)]), 10).is_err());
    }

    #[test]
    fn combines_areas() {
        let a = ranges(&[(0, 3), (10, 2)]);
        let b = ranges(&[(2, 4), (12, 1), (20, 1)]);
        let merged = union([&a[..], &b[..]]);
        assert_eq!(merged, [(0, 6), (10, 13), (20, 21)]);
        assert_eq!(count(&merged), 10);
        assert_eq!(complement(&merged, 25), ranges(&[(6, 4), (13, 7), (21, 4)]));
        assert_eq!(complement(&merged, 21), ranges(&[(6, 4), (13, 7)]));
        assert!(complement(&[(0, 5)], 5).is_empty());
        assert_eq!(complement(&[], 3), ranges(&[(0, 3)]));
        assert!(touches(&a, &[7, 11]));
        assert!(!touches(&a, &[3, 9, 12]));
        assert!(subset(&ranges(&[(1, 2), (10, 1)]), &a));
        assert!(!subset(&ranges(&[(1, 3)]), &a));
        assert!(!subset(&ranges(&[(5, 1)]), &a));
    }

    #[test]
    fn checks_saved_area_names() {
        assert_eq!(area_name("  NE corner ").unwrap(), "NE corner");
        assert!(area_name("   ").is_err());
        assert!(area_name("two\nlines").is_err());
        assert!(area_name(&"x".repeat(81)).is_err());
    }

    #[test]
    fn checks_the_camera() {
        let good = br#"{"position":[1,2,3],"target":[0,0,0],"rotation":[0,0,0,1]}"#;
        assert_eq!(CameraView::decode(good).unwrap().position, [1.0, 2.0, 3.0]);
        let unnormalized = br#"{"position":[1,2,3],"target":[0,0,0],"rotation":[0,0,0,2]}"#;
        assert!(CameraView::decode(unnormalized).is_err());
        let inside = br#"{"position":[0,0,0],"target":[0,0,0],"rotation":[0,0,0,1]}"#;
        assert!(CameraView::decode(inside).is_err());
        let extra = br#"{"position":[1,2,3],"target":[0,0,0],"rotation":[0,0,0,1],"fov":4}"#;
        assert!(CameraView::decode(extra).is_err());
    }
}
