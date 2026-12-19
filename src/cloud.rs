use std::{
    collections::{BTreeMap, HashMap, HashSet},
    io::{BufReader, Read},
    path::{Path, PathBuf},
    sync::{Arc, Mutex},
};

use las::Reader;
use serde::Serialize;
use sha2::{Digest, Sha256};

pub fn fingerprint(path: &Path) -> std::io::Result<String> {
    let mut reader = BufReader::new(std::fs::File::open(path)?);
    let mut hash = Sha256::new();
    let mut bytes = [0; 64 * 1024];
    loop {
        let len = reader.read(&mut bytes)?;
        if len == 0 {
            return Ok(format!("{:x}", hash.finalize()));
        }
        hash.update(&bytes[..len]);
    }
}

#[derive(Clone, Copy)]
enum Kind {
    U8,
    I8,
    U16,
    I16,
    U32,
    I32,
    U64,
    I64,
    F32,
    F64,
}

impl Kind {
    fn integer_range(self) -> Option<(i128, i128)> {
        Some(match self {
            Self::U8 => (0, i128::from(u8::MAX)),
            Self::I8 => (i128::from(i8::MIN), i128::from(i8::MAX)),
            Self::U16 => (0, i128::from(u16::MAX)),
            Self::I16 => (i128::from(i16::MIN), i128::from(i16::MAX)),
            Self::U32 => (0, i128::from(u32::MAX)),
            Self::I32 => (i128::from(i32::MIN), i128::from(i32::MAX)),
            Self::U64 => (0, i128::from(u64::MAX)),
            Self::I64 => (i128::from(i64::MIN), i128::from(i64::MAX)),
            Self::F32 | Self::F64 => return None,
        })
    }

    fn literal(self, bytes: [u8; 8]) -> Option<i128> {
        let (min, max) = self.integer_range()?;
        let value = if min < 0 {
            i128::from(i64::from_le_bytes(bytes))
        } else {
            i128::from(u64::from_le_bytes(bytes))
        };
        (min..=max).contains(&value).then_some(value)
    }

    fn from_las(code: u8) -> Option<Self> {
        [
            Self::U8,
            Self::I8,
            Self::U16,
            Self::I16,
            Self::U32,
            Self::I32,
            Self::U64,
            Self::I64,
            Self::F32,
            Self::F64,
        ]
        .get(usize::from(code.checked_sub(1)?))
        .copied()
    }

    fn width(self) -> usize {
        match self {
            Self::U8 | Self::I8 => 1,
            Self::U16 | Self::I16 => 2,
            Self::U32 | Self::I32 | Self::F32 => 4,
            Self::U64 | Self::I64 | Self::F64 => 8,
        }
    }

    fn read(self, bytes: &[u8]) -> Option<Value> {
        macro_rules! read {
            ($t:ty) => {
                <$t>::from_le_bytes(bytes.try_into().expect("scalar width"))
            };
        }
        Some(match self {
            Self::U8 => Value::Unsigned(u64::from(bytes[0])),
            Self::I8 => Value::Signed(i64::from(bytes[0] as i8)),
            Self::U16 => Value::Unsigned(u64::from(read!(u16))),
            Self::I16 => Value::Signed(i64::from(read!(i16))),
            Self::U32 => Value::Unsigned(u64::from(read!(u32))),
            Self::I32 => Value::Signed(i64::from(read!(i32))),
            Self::U64 => Value::Unsigned(read!(u64)),
            Self::I64 => Value::Signed(read!(i64)),
            Self::F32 => Value::float(f64::from(read!(f32)))?,
            Self::F64 => Value::float(read!(f64))?,
        })
    }
}

#[derive(Clone, Copy, Hash, Eq, PartialEq)]
enum Value {
    Unsigned(u64),
    Signed(i64),
    Float(u64),
}

impl Value {
    fn integer(self) -> Option<i128> {
        match self {
            Self::Signed(value) => Some(i128::from(value)),
            Self::Unsigned(value) => Some(i128::from(value)),
            Self::Float(_) => None,
        }
    }

    fn float(value: f64) -> Option<Self> {
        value
            .is_finite()
            .then(|| Self::Float(if value == 0.0 { 0 } else { value.to_bits() }))
    }

    fn number(self) -> f64 {
        match self {
            Self::Unsigned(value) => value as f64,
            Self::Signed(value) => value as f64,
            Self::Float(bits) => f64::from_bits(bits),
        }
    }

    fn distance(self, origin: Self) -> f64 {
        match (self, origin) {
            (Self::Unsigned(value), Self::Unsigned(origin)) => {
                (i128::from(value) - i128::from(origin)) as f64
            }
            (Self::Signed(value), Self::Signed(origin)) => {
                (i128::from(value) - i128::from(origin)) as f64
            }
            _ => self.number() - origin.number(),
        }
    }

    fn label(self) -> String {
        match self {
            Self::Unsigned(value) => value.to_string(),
            Self::Signed(value) => value.to_string(),
            Self::Float(bits) => f64::from_bits(bits).to_string(),
        }
    }

    fn color(self) -> [u8; 3] {
        let small = match self {
            Self::Unsigned(value) => usize::try_from(value).ok(),
            Self::Signed(value) => usize::try_from(value).ok(),
            Self::Float(_) => None,
        };
        if let Some(&color) = small.and_then(|index| LABEL_PALETTE.get(index)) {
            return color;
        }
        let bits = match self {
            Self::Unsigned(value) | Self::Float(value) => value,
            Self::Signed(value) => value as u64,
        };
        let mut hash = bits.wrapping_add(0x9e3779b97f4a7c15);
        hash = (hash ^ (hash >> 30)).wrapping_mul(0xbf58476d1ce4e5b9);
        hash = (hash ^ (hash >> 27)).wrapping_mul(0x94d049bb133111eb);
        hash ^= hash >> 31;
        [0, 8, 16].map(|shift| 70 + ((hash >> shift) & 255) as u8 % 171)
    }
}

/// Colors of the labels 0 to 19, which class fields and the first instances use: distinct, with
/// neighbouring values far apart, bright enough on the viewer's dark background, and none of them
/// the selection's pink or the grey of unassigned points. Other labels get a color from a hash.
/// The viewer has the same list (`instanceColor` in `web/src/instance-edits.ts`).
const LABEL_PALETTE: [[u8; 3]; 20] = [
    [78, 121, 167],
    [242, 142, 43],
    [89, 161, 79],
    [225, 87, 89],
    [237, 201, 72],
    [176, 122, 161],
    [118, 183, 178],
    [156, 117, 95],
    [160, 203, 232],
    [140, 209, 125],
    [255, 190, 125],
    [182, 153, 45],
    [73, 152, 148],
    [212, 166, 200],
    [120, 110, 230],
    [190, 80, 40],
    [40, 190, 120],
    [210, 180, 140],
    [0, 150, 200],
    [160, 60, 160],
];

#[derive(Clone, Serialize, ts_rs::TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct FieldInfo {
    #[ts(type = "number")]
    pub id: usize,
    pub name: String,
    pub categorical: bool,
    pub tree_edits: bool,
}

struct Field {
    info: FieldInfo,
    kind: Kind,
    data: Vec<u8>,
    no_data: Option<Value>,
    /// `no_data` comes from a library manifest, not from the file's descriptor.
    assumed_no_data: bool,
    scale: f64,
    extra_offset: Option<usize>,
    scalar_descriptor: Option<usize>,
}

impl Field {
    fn new(id: usize, name: &str, kind: Kind) -> Self {
        let lower_name = name.to_ascii_lowercase();
        Self {
            info: FieldInfo {
                id,
                name: name.into(),
                tree_edits: false,
                categorical: lower_name.contains("class")
                    || lower_name.contains("instance")
                    || lower_name.ends_with("_id"),
            },
            kind,
            data: Vec::new(),
            no_data: None,
            assumed_no_data: false,
            scale: 1.0,
            extra_offset: None,
            scalar_descriptor: None,
        }
    }

    fn values(&self) -> impl Iterator<Item = Option<Value>> + '_ {
        self.data.chunks_exact(self.kind.width()).map(|bytes| {
            self.kind
                .read(bytes)
                .filter(|value| Some(*value) != self.no_data)
        })
    }

    fn colors(&self, categorical: bool) -> Vec<u8> {
        const GREY: [u8; 3] = [133, 144, 153];
        let mut colors = Vec::with_capacity(self.data.len() / self.kind.width() * 3);
        if categorical {
            for value in self.values() {
                colors.extend_from_slice(&value.map_or(GREY, Value::color));
            }
            return colors;
        }
        let mut values = self.values().flatten();
        let range = values.next().map(|first| {
            values.fold((first, first), |(min, max), value| {
                (
                    if value.distance(min) < 0.0 {
                        value
                    } else {
                        min
                    },
                    if value.distance(max) > 0.0 {
                        value
                    } else {
                        max
                    },
                )
            })
        });
        for value in self.values() {
            let color = match (value, range) {
                (Some(value), Some((min, max))) => {
                    let span = max.distance(min);
                    let mut t = if span == 0.0 || self.scale == 0.0 {
                        0.5
                    } else if span.is_finite() {
                        value.distance(min) / span
                    } else {
                        (value.number() / 2.0 - min.number() / 2.0)
                            / (max.number() / 2.0 - min.number() / 2.0)
                    };
                    if self.scale < 0.0 {
                        t = 1.0 - t;
                    }
                    gradient(t)
                }
                _ => GREY,
            };
            colors.extend_from_slice(&color);
        }
        colors
    }
}

fn gradient(t: f64) -> [u8; 3] {
    const STOPS: [[u8; 3]; 5] = [
        [57, 34, 109],
        [48, 93, 151],
        [31, 154, 138],
        [123, 198, 88],
        [248, 225, 89],
    ];
    let t = t.clamp(0.0, 1.0) * (STOPS.len() - 1) as f64;
    let index = (t as usize).min(STOPS.len() - 2);
    std::array::from_fn(|channel| {
        let low = f64::from(STOPS[index][channel]);
        let high = f64::from(STOPS[index + 1][channel]);
        (low + (high - low) * (t - index as f64)).round() as u8
    })
}

struct Extra {
    offset: usize,
    field: Field,
}

fn extra_columns(data: &[u8], width: usize, first_id: usize) -> Result<Vec<Extra>, String> {
    if data.len() % 192 != 0 {
        return Err("Malformed LAS Extra Bytes descriptors.".into());
    }
    let mut offset = 0;
    let mut columns = Vec::new();
    for (index, descriptor) in data.chunks_exact(192).enumerate() {
        let code = descriptor[2];
        let options = descriptor[3];
        if code == 0 {
            offset += usize::from(options);
            if offset > width {
                return Err("Extra Bytes descriptors exceed the point record length.".into());
            }
            continue;
        }
        let components = (code - 1) / 10 + 1;
        let kind = Kind::from_las((code - 1) % 10 + 1).expect("LAS scalar code");
        if components > 3 || offset + kind.width() * usize::from(components) > width {
            return Err("Unsupported or malformed LAS Extra Bytes descriptor.".into());
        }
        let name = String::from_utf8_lossy(&descriptor[4..36]);
        let name = name.split('\0').next().unwrap_or_default().trim();
        for component in 0..usize::from(components) {
            if !name.is_empty() {
                let name = if components == 1 {
                    name.to_owned()
                } else {
                    format!("{name}[{component}]")
                };
                let mut field = Field::new(first_id + columns.len(), &name, kind);
                field.extra_offset = Some(offset);
                if components == 1 && kind.integer_range().is_some() {
                    field.scalar_descriptor = Some(index);
                    field.info.tree_edits = true;
                }
                if options & 1 != 0 {
                    let start = 40 + 8 * component;
                    field.no_data = kind.read(&descriptor[start..start + kind.width()]);
                }
                if options & 8 != 0 {
                    let start = 112 + 8 * component;
                    let scale =
                        f64::from_le_bytes(descriptor[start..start + 8].try_into().unwrap());
                    if scale.is_finite() {
                        field.scale = scale;
                    }
                }
                columns.push(Extra { offset, field });
            }
            offset += kind.width();
        }
    }
    Ok(columns)
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Metadata {
    pub id: u64,
    pub fingerprint: String,
    pub name: String,
    pub point_count: usize,
    pub bounds: [[f64; 3]; 2],
    pub origin: [f64; 3],
    pub has_rgb: bool,
    pub fields: Vec<FieldInfo>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub review: Option<crate::review::ReviewDocument>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub project: Option<crate::project::ProjectManifest>,
}

struct Instance {
    label: Value,
    point_count: u32,
    representative: usize,
}

pub struct Groups {
    bytes: axum::body::Bytes,
    instances: Vec<Instance>,
}

pub struct Cloud {
    pub meta: Metadata,
    pub positions: axum::body::Bytes,
    pub rgb: Option<axum::body::Bytes>,
    fields: Vec<Field>,
    groups: Mutex<Option<(usize, Arc<Groups>)>>,
    source: PathBuf,
    /// Keeps a temporary source file alive for as long as the cloud.
    _temp: Option<tempfile::NamedTempFile>,
}

/// One label of a field, as the plot stores it.
pub struct LabelInfo {
    pub text: String,
    pub value: Option<i128>,
    pub representative: usize,
    pub color: [u8; 3],
}

/// What a field accepts besides its existing labels.
#[derive(Clone, Copy)]
pub struct LabelRules {
    /// Range of integer labels the field can store directly. Only LAS Extra Bytes
    /// integer fields can take labels that don't occur in the plot yet.
    pub direct: Option<(i128, i128)>,
    /// The value written for points that belong to no instance.
    pub unassigned: Option<i128>,
}

impl LabelRules {
    pub fn accepts_new(&self, value: i128) -> bool {
        self.direct
            .is_some_and(|(min, max)| (min..=max).contains(&value))
            && Some(value) != self.unassigned
    }

    /// The same color the plot uses for existing labels with this value.
    pub fn color(&self, value: i128) -> [u8; 3] {
        let signed = self.direct.is_some_and(|(min, _)| min < 0);
        if signed {
            Value::Signed(value as i64).color()
        } else {
            Value::Unsigned(value as u64).color()
        }
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TreeLabels {
    pub next_tree: Option<String>,
    pub unassigned: Option<String>,
}

pub struct FieldEdits {
    pub id: usize,
    pub literal: bool,
    pub assignments: axum::body::Bytes,
}

impl Cloud {
    #[cfg(test)]
    pub fn read(path: &Path, id: u64, name: String) -> Result<Self, String> {
        let mut source = tempfile::NamedTempFile::new().map_err(|error| error.to_string())?;
        std::io::copy(
            &mut std::fs::File::open(path).map_err(|error| error.to_string())?,
            source.as_file_mut(),
        )
        .map_err(|error| error.to_string())?;
        Self::from_source(source, id, name)
    }

    #[cfg(test)]
    pub fn from_source(
        source: tempfile::NamedTempFile,
        id: u64,
        name: String,
    ) -> Result<Self, String> {
        let mut cloud = Self::open(source.path().to_path_buf(), id, name)?;
        cloud._temp = Some(source);
        Ok(cloud)
    }

    /// Reads a LAS/LAZ file in place. The file must not change while the cloud exists.
    pub fn open(source: PathBuf, id: u64, name: String) -> Result<Self, String> {
        let mut reader = Reader::from_path(&source)
            .map_err(|error| format!("Could not open LAS/LAZ: {error}"))?;
        let header = reader.header();
        let review = crate::review::ReviewDocument::from_header(header);
        let count = header.number_of_points();
        if count == 0 {
            return Err("This file contains no points.".into());
        }
        if count > u64::from(u32::MAX) {
            return Err("Too many points for the viewer's point IDs.".into());
        }
        let format = *header.point_format();
        let bounds = header.bounds();
        let bounds = [
            [bounds.min.x, bounds.min.y, bounds.min.z],
            [bounds.max.x, bounds.max.y, bounds.max.z],
        ];
        if bounds.iter().flatten().any(|value| !value.is_finite())
            || (0..3).any(|axis| bounds[0][axis] > bounds[1][axis])
        {
            return Err("The file has invalid coordinate bounds.".into());
        }
        let origin = std::array::from_fn(|axis| bounds[0][axis] / 2.0 + bounds[1][axis] / 2.0);

        macro_rules! standard {
            ($(($name:literal, $kind:ident, $read:expr)),* $(,)?) => {
                [$(($name, Kind::$kind, $read as fn(&las::Point, &mut Vec<u8>))),*]
            };
        }
        let mut definitions = standard![
            ("intensity", U16, |p, out| out
                .extend_from_slice(&p.intensity.to_le_bytes())),
            ("classification", U8, |p, out| out
                .push(p.classification.into())),
            ("return_number", U8, |p, out| out.push(p.return_number)),
            ("number_of_returns", U8, |p, out| out
                .push(p.number_of_returns)),
            ("scan_angle", F32, |p, out| out
                .extend_from_slice(&p.scan_angle.to_le_bytes())),
            ("user_data", U8, |p, out| out.push(p.user_data)),
            ("point_source_id", U16, |p, out| out
                .extend_from_slice(&p.point_source_id.to_le_bytes())),
            ("scanner_channel", U8, |p, out| out.push(p.scanner_channel)),
            ("synthetic", U8, |p, out| out.push(u8::from(p.is_synthetic))),
            ("key_point", U8, |p, out| out.push(u8::from(p.is_key_point))),
            ("withheld", U8, |p, out| out.push(u8::from(p.is_withheld))),
            ("overlap", U8, |p, out| out.push(u8::from(p.is_overlap))),
            ("edge_of_flight_line", U8, |p, out| out
                .push(u8::from(p.is_edge_of_flight_line))),
            ("scan_direction", U8, |p, out| out.push(u8::from(matches!(
                p.scan_direction,
                las::point::ScanDirection::RightToLeft
            )))),
        ]
        .to_vec();
        if format.has_gps_time {
            definitions.extend(standard![("gps_time", F64, |p, out| out
                .extend_from_slice(&p.gps_time.unwrap_or(f64::NAN).to_le_bytes()))]);
        }
        if format.has_nir {
            definitions.extend(standard![("nir", U16, |p, out| out
                .extend_from_slice(&p.nir.unwrap_or_default().to_le_bytes()))]);
        }
        let mut fields: Vec<_> = definitions
            .iter()
            .enumerate()
            .map(|(id, (name, kind, _))| Field::new(id, name, *kind))
            .collect();
        let mut extras = match header
            .all_vlrs()
            .find(|record| record.user_id == "LASF_Spec" && record.record_id == 4)
        {
            Some(record) => {
                extra_columns(&record.data, usize::from(format.extra_bytes), fields.len())?
            }
            None => Vec::new(),
        };

        let mut positions = Vec::new();
        let mut rgb = format.has_color.then(Vec::new);
        let mut point_count = 0;
        for point in reader.points() {
            let point =
                point.map_err(|error| format!("Could not decode point {point_count}: {error}"))?;
            for (coordinate, center) in [point.x, point.y, point.z].into_iter().zip(origin) {
                let relative = (coordinate - center) as f32;
                if !relative.is_finite() {
                    return Err("The file contains an invalid coordinate.".into());
                }
                positions.extend_from_slice(&relative.to_le_bytes());
            }
            if let Some(rgb) = &mut rgb {
                let color = point
                    .color
                    .ok_or("A point is missing RGB values declared by its format.")?;
                rgb.extend(
                    [color.red, color.green, color.blue]
                        .map(|value| ((u32::from(value) + 128) / 257) as u8),
                );
            }
            for ((_, _, read), field) in definitions.iter().zip(&mut fields) {
                read(&point, &mut field.data);
            }
            for extra in &mut extras {
                let end = extra.offset + extra.field.kind.width();
                let bytes = point
                    .extra_bytes
                    .get(extra.offset..end)
                    .ok_or("A point is missing declared Extra Bytes.")?;
                extra.field.data.extend_from_slice(bytes);
            }
            point_count += 1;
        }
        if point_count as u64 != count {
            return Err("The file ended before all declared points were read.".into());
        }
        fields.extend(extras.into_iter().map(|extra| extra.field));
        let meta = Metadata {
            id,
            fingerprint: fingerprint(&source).map_err(|error| error.to_string())?,
            name,
            point_count,
            bounds,
            origin,
            has_rgb: rgb.is_some(),
            fields: fields.iter().map(|field| field.info.clone()).collect(),
            review: review.filter(|review| review.fields.keys().all(|id| *id < fields.len())),
            project: None,
        };
        Ok(Self {
            meta,
            positions: positions.into(),
            rgb: rgb.map(Into::into),
            fields,
            groups: Mutex::new(None),
            source,
            _temp: None,
        })
    }

    #[cfg(test)]
    pub fn from_project(source: &Path, id: u64, name: String) -> Result<Self, String> {
        let project = crate::project::read(source, &std::env::temp_dir())?;
        let mut cloud = Self::from_source(project.cloud, id, name)?;
        project.manifest.validate_fields(cloud.fields.len())?;
        cloud.meta.project = Some(project.manifest);
        Ok(cloud)
    }

    pub fn save_project(
        &self,
        edits: Vec<FieldEdits>,
        manifest: &crate::project::ProjectManifest,
        areas: &[(crate::area::SavedArea, Vec<u8>)],
    ) -> Result<tempfile::NamedTempFile, String> {
        manifest.validate_fields(self.fields.len())?;
        let laz = self.export_laz(edits, None)?;
        crate::project::write(laz.path(), manifest, areas)
    }

    /// Treats `values[name]` as the unassigned label of the integer Extra Bytes field
    /// `name` when the file declares none, as a library manifest says. Points with that
    /// label then belong to no instance, and an export declares it.
    pub fn assume_unassigned(&mut self, values: &BTreeMap<String, i64>) {
        for field in &mut self.fields {
            let Some(&value) = values.get(&field.info.name) else {
                continue;
            };
            let Some((min, max)) = field.kind.integer_range() else {
                continue;
            };
            if field.no_data.is_some()
                || field.scalar_descriptor.is_none()
                || !(min..=max).contains(&i128::from(value))
            {
                continue;
            }
            field.no_data = Some(if min < 0 {
                Value::Signed(value)
            } else {
                Value::Unsigned(value as u64)
            });
            field.assumed_no_data = true;
        }
        *self.groups.lock().expect("groups lock") = None;
    }

    fn reserved_tree_values(&self, id: usize) -> Option<(HashSet<i128>, Option<i128>)> {
        let field = self.fields.get(id)?;
        field.scalar_descriptor?;
        let (min, max) = field.kind.integer_range()?;
        let used: HashSet<_> = self
            .grouping(id)?
            .instances
            .iter()
            .filter_map(|instance| instance.label.integer())
            .collect();
        let unassigned = field.no_data.and_then(Value::integer).or_else(|| {
            let preferred = if min < 0 { -1 } else { max };
            if !used.contains(&preferred) {
                return Some(preferred);
            }
            // Walking past occupied values costs at most one step per distinct label.
            if min < 0 {
                (min..=max).find(|value| !used.contains(value))
            } else {
                (min..=max).rev().find(|value| !used.contains(value))
            }
        });
        Some((used, unassigned))
    }

    /// The next free label after `after` (or after the largest label in use) and the
    /// unassigned value. `extra` holds labels in use that the file doesn't contain yet.
    pub fn tree_labels(
        &self,
        id: usize,
        after: Option<i128>,
        extra: &[i128],
    ) -> Option<TreeLabels> {
        let (_, max) = self.fields.get(id)?.kind.integer_range()?;
        let (mut used, unassigned) = self.reserved_tree_values(id)?;
        used.extend(extra);
        let is_free = |value: &i128| Some(*value) != unassigned && !used.contains(value);
        let start = after.map_or_else(
            || used.iter().copied().max().unwrap_or(0).max(0),
            |value| value,
        );
        let next_tree = (start.saturating_add(1).max(1)..=max)
            .find(is_free)
            .or_else(|| {
                if after.is_some() {
                    None
                } else {
                    (1..=max).find(is_free)
                }
            });
        Some(TreeLabels {
            next_tree: next_tree.map(|value| value.to_string()),
            unassigned: unassigned.map(|value| value.to_string()),
        })
    }

    /// Validates edits for one field. Returns the direct-label descriptor and the value
    /// that marks unassigned points when the field has no declared missing value.
    #[allow(clippy::type_complexity)]
    pub fn check_assignments(
        &self,
        edit: &FieldEdits,
    ) -> Result<(Option<(usize, Option<i128>)>, Option<[u8; 8]>), String> {
        let FieldEdits {
            id,
            literal,
            assignments: data,
        } = edit;
        let (id, literal) = (*id, *literal);
        let field = self
            .fields
            .get(id)
            .ok_or("The edited field does not exist.")?;
        let literal_field = if literal {
            let descriptor = field
                .scalar_descriptor
                .ok_or("Direct labels need an integer LAS Extra Bytes field.")?;
            Some((
                descriptor,
                self.reserved_tree_values(id)
                    .ok_or("This field has no tree labels.")?
                    .1,
            ))
        } else {
            None
        };
        let mut entries = data.chunks_exact(if literal { 12 } else { 8 });
        if !entries.remainder().is_empty() || data.is_empty() {
            return Err("An edit field has incomplete point assignments.".into());
        }
        let mut previous = None;
        // A label assumed from a manifest goes into the exported descriptor.
        let mut no_data = literal_field
            .and_then(|(_, unassigned)| unassigned)
            .filter(|_| field.assumed_no_data)
            .map(|value| (value as i64).to_le_bytes());
        for entry in &mut entries {
            let point = u32::from_le_bytes(entry[..4].try_into().unwrap());
            if point as usize >= self.meta.point_count || previous.is_some_and(|last| point <= last)
            {
                return Err("Invalid or unordered point assignments.".into());
            }
            previous = Some(point);
            if let Some((_, unassigned)) = literal_field {
                let bytes = entry[4..].try_into().unwrap();
                let value = field
                    .kind
                    .literal(bytes)
                    .ok_or("A tree label is out of range for its field.")?;
                if Some(value) == unassigned && field.no_data.is_none() {
                    no_data = Some(bytes);
                }
                continue;
            }
            let target = u32::from_le_bytes(entry[4..].try_into().unwrap()) as usize;
            if target >= self.meta.point_count {
                return Err("Invalid destination point.".into());
            }
            let start = target * field.kind.width();
            let value = field
                .kind
                .read(&field.data[start..start + field.kind.width()]);
            if value.is_none() || value == field.no_data {
                return Err("A destination tree has no label.".into());
            }
        }
        Ok((literal_field, no_data))
    }

    pub fn export_laz(
        &self,
        edits: Vec<FieldEdits>,
        review: Option<crate::review::ReviewDocument>,
    ) -> Result<tempfile::NamedTempFile, String> {
        let header = Reader::from_path(&self.source)
            .map_err(|e| e.to_string())?
            .header()
            .clone();
        if edits.is_empty()
            && review.is_none()
            && header.point_format().is_compressed
            && !header.vlrs().iter().any(crate::review::is_review_vlr)
        {
            let mut output = tempfile::NamedTempFile::new().map_err(|error| error.to_string())?;
            let mut source =
                std::fs::File::open(&self.source).map_err(|error| error.to_string())?;
            std::io::Seek::rewind(&mut source).map_err(|error| error.to_string())?;
            std::io::copy(&mut source, output.as_file_mut()).map_err(|error| error.to_string())?;
            std::io::Seek::rewind(output.as_file_mut()).map_err(|error| error.to_string())?;
            return Ok(output);
        }
        let format = *header.point_format();
        let mut patches = Vec::with_capacity(edits.len());
        for edit in edits {
            let (literal_field, no_data) = self.check_assignments(&edit)?;
            let field = &self.fields[edit.id];
            let slot = crate::export::PointSlot::new(
                &field.info.name,
                field.extra_offset,
                field.kind.width(),
                &format,
            )?;
            let data = edit.assignments;
            patches.push(crate::export::FieldPatch {
                slot,
                values: &field.data,
                width: field.kind.width(),
                assignments: data,
                literal_descriptor: literal_field.map(|(descriptor, _)| descriptor),
                no_data,
            });
        }
        if review
            .as_ref()
            .is_some_and(|document| document.fields.keys().any(|id| *id >= self.fields.len()))
        {
            return Err("Tree review progress references an unknown instance field.".into());
        }
        let review_records = review
            .map(|document| document.to_vlrs())
            .transpose()?
            .unwrap_or_default();
        crate::export::write_laz(&self.source, header, patches, review_records)
    }

    pub fn colors(&self, field: usize, categorical: bool) -> Option<Vec<u8>> {
        Some(self.fields.get(field)?.colors(categorical))
    }

    pub fn field_count(&self) -> usize {
        self.fields.len()
    }

    /// Group per point (0 for points without a label) and the labels in group order, starting at group 1.
    pub fn labels(&self, field: usize) -> Option<(axum::body::Bytes, Vec<LabelInfo>)> {
        let groups = self.grouping(field)?;
        let labels = groups
            .instances
            .iter()
            .map(|instance| LabelInfo {
                text: instance.label.label(),
                value: instance.label.integer(),
                representative: instance.representative,
                color: instance.label.color(),
            })
            .collect();
        Some((groups.bytes.clone(), labels))
    }

    pub fn label_rules(&self, field: usize) -> Option<LabelRules> {
        let data = self.fields.get(field)?;
        let direct = data
            .scalar_descriptor
            .and_then(|_| data.kind.integer_range());
        let unassigned = direct.and_then(|_| self.reserved_tree_values(field)?.1);
        Some(LabelRules { direct, unassigned })
    }

    #[cfg(test)]
    pub fn group_indexes(&self, field: usize) -> Option<axum::body::Bytes> {
        Some(self.grouping(field)?.bytes.clone())
    }

    #[cfg(test)]
    pub fn instance(&self, field: usize, point: usize) -> Option<(u32, Option<String>, u32)> {
        let start = point.checked_mul(4)?;
        let groups = self.grouping(field)?;
        let code = u32::from_le_bytes(
            groups
                .bytes
                .get(start..start.checked_add(4)?)?
                .try_into()
                .ok()?,
        );
        if code == 0 {
            return Some((0, None, 0));
        }
        let instance = groups.instances.get(code as usize - 1)?;
        Some((code, Some(instance.label.label()), instance.point_count))
    }

    fn grouping(&self, field: usize) -> Option<Arc<Groups>> {
        let mut cache = self.groups.lock().expect("groups lock");
        if let Some((id, groups)) = cache.as_ref() {
            if *id == field {
                return Some(groups.clone());
            }
        }
        let field_data = self.fields.get(field)?;
        let mut codes = HashMap::new();
        let mut instances: Vec<Instance> = Vec::new();
        let mut bytes = Vec::with_capacity(self.meta.point_count * 4);
        for (point, value) in field_data.values().enumerate() {
            let code = value.map_or(0, |value| {
                let code = *codes.entry(value).or_insert_with(|| {
                    instances.push(Instance {
                        label: value,
                        point_count: 0,
                        representative: point,
                    });
                    instances.len() as u32
                });
                instances[code as usize - 1].point_count += 1;
                code
            });
            bytes.extend_from_slice(&code.to_le_bytes());
        }
        let groups = Arc::new(Groups {
            bytes: bytes.into(),
            instances,
        });
        *cache = Some((field, groups.clone()));
        Some(groups)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use las::{Builder, Color, Point, Vlr, Writer, point::Format};

    #[test]
    fn small_labels_get_distinct_palette_colors() {
        assert_eq!(Value::Unsigned(0).color(), LABEL_PALETTE[0]);
        assert_eq!(Value::Signed(19).color(), LABEL_PALETTE[19]);
        let unique: std::collections::HashSet<_> = LABEL_PALETTE.iter().collect();
        assert_eq!(unique.len(), LABEL_PALETTE.len());
        // Larger and negative labels keep their hashed colors, in the same range as before.
        for value in [Value::Unsigned(20), Value::Signed(-1), Value::Unsigned(123_456)] {
            assert!(value.color().iter().all(|channel| (70..241).contains(channel)));
        }
        assert_eq!(Value::Unsigned(20).color(), Value::Signed(20).color());
    }

    #[test]
    fn reads_colors_coordinates_and_exact_labels_in_source_order() {
        let directory = tempfile::tempdir().unwrap();
        for extension in ["las", "laz"] {
            let path = directory.path().join(format!("fixture.{extension}"));
            let mut builder = Builder::from((1, 4));
            builder.point_format = Format::new(7).unwrap();
            builder.point_format.extra_bytes = 8;
            let mut descriptor = vec![0; 192];
            descriptor[2] = 8;
            descriptor[3] = 1;
            descriptor[4..15].copy_from_slice(b"instance_id");
            descriptor[40..48].copy_from_slice(&(-1_i64).to_le_bytes());
            builder.vlrs.push(Vlr {
                user_id: "LASF_Spec".into(),
                record_id: 4,
                data: descriptor,
                ..Vlr::default()
            });
            builder.transforms.x.offset = 1_000_000.0;

            let mut writer = Writer::from_path(&path, builder.into_header().unwrap()).unwrap();
            let labels = [
                9_007_199_254_740_992_i64,
                9_007_199_254_740_993,
                9_007_199_254_740_993,
                -1,
            ];
            for (index, label) in labels.into_iter().enumerate() {
                writer
                    .write_point(Point {
                        x: 1_000_000.0 + index as f64,
                        gps_time: Some(1.0),
                        color: Some(Color::new(65535, 32768, 0)),
                        extra_bytes: label.to_le_bytes().to_vec(),
                        ..Point::default()
                    })
                    .unwrap();
            }
            writer.close().unwrap();

            let cloud = Cloud::read(&path, 1, "fixture".into()).unwrap();
            let field = cloud
                .meta
                .fields
                .iter()
                .find(|field| field.name == "instance_id")
                .unwrap()
                .id;
            assert_eq!(cloud.meta.origin, [1_000_001.5, 0.0, 0.0]);
            assert_eq!(cloud.meta.point_count, 4);
            assert_eq!(
                f32::from_le_bytes(cloud.positions[..4].try_into().unwrap()),
                -1.5
            );
            assert_eq!(&cloud.rgb.as_ref().unwrap()[..3], &[255, 128, 0]);
            let bytes = cloud.group_indexes(field).unwrap();
            let groups: Vec<_> = bytes
                .chunks_exact(4)
                .map(|bytes| u32::from_le_bytes(bytes.try_into().unwrap()))
                .collect();
            assert_eq!(groups, [1, 2, 2, 0]);
            assert_eq!(
                cloud.instance(field, 1),
                Some((2, Some("9007199254740993".into()), 2))
            );
            assert_eq!(cloud.instance(field, 3), Some((0, None, 0)));

            let source_bytes = std::fs::read(&path).unwrap();
            let assignments = [0_u32, 1].map(u32::to_le_bytes).concat();
            let exported = cloud
                .export_laz(
                    vec![FieldEdits {
                        id: field,
                        literal: false,
                        assignments: assignments.into(),
                    }],
                    None,
                )
                .unwrap();
            let reopened = Cloud::read(exported.path(), 2, "edited.laz".into()).unwrap();
            assert_eq!(
                reopened.instance(field, 0),
                Some((1, Some("9007199254740993".into()), 3))
            );
            assert_eq!(reopened.instance(field, 3), Some((0, None, 0)));
            assert_eq!(reopened.positions, cloud.positions);
            assert_eq!(reopened.rgb, cloud.rgb);
            let mut source_reader = Reader::from_path(&path).unwrap();
            let mut exported_reader = Reader::from_path(exported.path()).unwrap();
            assert!(exported_reader.header().point_format().is_compressed);
            assert_eq!(
                exported_reader.header().transforms(),
                source_reader.header().transforms()
            );
            for (index, (original, saved)) in source_reader
                .points()
                .zip(exported_reader.points())
                .enumerate()
            {
                let mut original = original.unwrap();
                if index == 0 {
                    original.extra_bytes = labels[1].to_le_bytes().to_vec();
                }
                assert_eq!(original, saved.unwrap());
            }
            assert_eq!(std::fs::read(&path).unwrap(), source_bytes);
            let missing_target = [0_u32, 3].map(u32::to_le_bytes).concat();
            assert!(
                cloud
                    .export_laz(
                        vec![FieldEdits {
                            id: field,
                            literal: false,
                            assignments: missing_target.into()
                        }],
                        None
                    )
                    .is_err()
            );
        }
    }

    #[test]
    fn new_and_unassigned_labels_use_free_integer_values_on_reopen() {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("trees.las");
        let mut builder = Builder::from((1, 4));
        builder.point_format.extra_bytes = 2;
        let mut descriptors = vec![0; 384];
        descriptors[3] = 1; // One opaque byte before the integer instance field.
        descriptors[192 + 2] = 1;
        descriptors[196..207].copy_from_slice(b"instance_id");
        builder.vlrs.push(Vlr {
            user_id: "LASF_Spec".into(),
            record_id: 4,
            data: descriptors,
            ..Vlr::default()
        });
        let mut writer = Writer::from_path(&path, builder.into_header().unwrap()).unwrap();
        for (index, label) in [0, 255, 18, 18].into_iter().enumerate() {
            writer
                .write_point(Point {
                    extra_bytes: vec![index as u8, label],
                    ..Point::default()
                })
                .unwrap();
        }
        writer.close().unwrap();

        let cloud = Cloud::read(&path, 1, "trees.las".into()).unwrap();
        let field = cloud
            .meta
            .fields
            .iter()
            .find(|field| field.name == "instance_id")
            .unwrap()
            .id;
        let labels = cloud.tree_labels(field, None, &[]).unwrap();
        assert_eq!(labels.next_tree.as_deref(), Some("1"));
        assert_eq!(labels.unassigned.as_deref(), Some("254"));
        assert_eq!(
            cloud
                .tree_labels(field, Some(1), &[])
                .unwrap()
                .next_tree
                .as_deref(),
            Some("2")
        );

        let mut assignments = Vec::new();
        for (point, label) in [(2_u32, 1_u64), (3, 254)] {
            assignments.extend(point.to_le_bytes());
            assignments.extend(label.to_le_bytes());
        }
        let output = cloud
            .export_laz(
                vec![FieldEdits {
                    id: field,
                    literal: true,
                    assignments: assignments.into(),
                }],
                None,
            )
            .unwrap();
        let reopened = Cloud::read(output.path(), 2, "edited.laz".into()).unwrap();
        let labels: Vec<_> = (0..4)
            .map(|point| reopened.instance(field, point).unwrap().1)
            .collect();
        assert_eq!(
            labels,
            [Some("0".into()), Some("255".into()), Some("1".into()), None]
        );
        let mut reader = Reader::from_path(output.path()).unwrap();
        let extra: Vec<_> = reader
            .points()
            .map(|point| point.unwrap().extra_bytes)
            .collect();
        assert_eq!(extra, [vec![0, 0], vec![1, 255], vec![2, 1], vec![3, 254]]);
    }

    #[test]
    fn a_manifest_label_marks_unassigned_points_and_is_declared_on_export() {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("trees.las");
        let mut builder = Builder::from((1, 4));
        builder.point_format.extra_bytes = 1;
        let mut descriptor = vec![0; 192];
        descriptor[2] = 2; // A signed byte without a declared missing value.
        descriptor[4..15].copy_from_slice(b"instance_id");
        builder.vlrs.push(Vlr {
            user_id: "LASF_Spec".into(),
            record_id: 4,
            data: descriptor,
            ..Vlr::default()
        });
        let mut writer = Writer::from_path(&path, builder.into_header().unwrap()).unwrap();
        for label in [-1_i8, -1, 3, 3] {
            writer
                .write_point(Point {
                    extra_bytes: vec![label as u8],
                    ..Point::default()
                })
                .unwrap();
        }
        writer.close().unwrap();

        let mut cloud = Cloud::read(&path, 1, "trees.las".into()).unwrap();
        let field = cloud
            .meta
            .fields
            .iter()
            .find(|field| field.name == "instance_id")
            .unwrap()
            .id;
        assert_eq!(cloud.instance(field, 0).unwrap().1.as_deref(), Some("-1"));
        cloud.assume_unassigned(&BTreeMap::from([("instance_id".into(), -1)]));
        assert_eq!(cloud.instance(field, 0).unwrap().1, None);
        assert_eq!(cloud.instance(field, 2).unwrap().1.as_deref(), Some("3"));
        let labels = cloud.tree_labels(field, None, &[]).unwrap();
        assert_eq!(labels.unassigned.as_deref(), Some("-1"));

        let mut assignments = Vec::new();
        for (point, label) in [(0_u32, 5_i64), (2, -1)] {
            assignments.extend(point.to_le_bytes());
            assignments.extend(label.to_le_bytes());
        }
        let output = cloud
            .export_laz(
                vec![FieldEdits {
                    id: field,
                    literal: true,
                    assignments: assignments.into(),
                }],
                None,
            )
            .unwrap();
        // The exported file declares -1 itself, so it reads the same without a manifest.
        let reopened = Cloud::read(output.path(), 2, "edited.laz".into()).unwrap();
        let labels: Vec<_> = (0..4)
            .map(|point| reopened.instance(field, point).unwrap().1)
            .collect();
        assert_eq!(labels, [Some("5".into()), None, None, Some("3".into())]);
    }

    #[test]
    fn review_only_export_replaces_embedded_progress_and_keeps_points() {
        let directory = tempfile::tempdir().unwrap();
        let source = directory.path().join("review.las");
        let mut writer = Writer::from_path(&source, las::Header::default()).unwrap();
        for intensity in [4_u16, 6, 9] {
            writer
                .write_point(Point {
                    intensity,
                    ..Point::default()
                })
                .unwrap();
        }
        writer.close().unwrap();
        let cloud = Cloud::read(&source, 1, "review.las".into()).unwrap();
        let progress = |current: &str| {
            crate::review::ReviewDocument::decode(
            format!(r#"{{"version":1,"activeField":0,"fields":{{"0":{{"reviewed":["4"],"current":"{current}"}}}}}}"#).as_bytes()
        ).unwrap()
        };
        let first = progress("6");
        let copy = cloud.export_laz(Vec::new(), Some(first.clone())).unwrap();
        let reopened = Cloud::read(copy.path(), 2, "reviewed.laz".into()).unwrap();
        assert_eq!(reopened.meta.review, Some(first));
        let second = progress("9");
        let new_copy = reopened
            .export_laz(Vec::new(), Some(second.clone()))
            .unwrap();
        let latest = Cloud::read(new_copy.path(), 3, "reviewed-again.laz".into()).unwrap();
        assert_eq!(latest.meta.review, Some(second));
        assert_eq!(latest.positions, cloud.positions);
        assert_eq!(latest.group_indexes(0), cloud.group_indexes(0));
        assert!(cloud.meta.review.is_none());
    }

    #[test]
    fn project_keeps_review_and_edited_cloud_separate_from_regular_export() {
        let directory = tempfile::tempdir().unwrap();
        let source = directory.path().join("source.laz");
        let mut writer = Writer::from_path(&source, las::Header::default()).unwrap();
        for intensity in [4_u16, 6, 9] {
            writer
                .write_point(Point {
                    intensity,
                    ..Point::default()
                })
                .unwrap();
        }
        writer.close().unwrap();
        let original = Cloud::read(&source, 1, "source.laz".into()).unwrap();
        let manifest = crate::project::ProjectManifest::decode(br#"{
            "version": 1,
            "selectedInstanceField": 0,
            "review": {"version": 1, "activeField": 0, "fields": {"0": {"reviewed": ["6"], "current": "9"}}}
        }"#).unwrap();
        let assignments = [0_u32, 1].map(u32::to_le_bytes).concat();
        let project = original
            .save_project(
                vec![FieldEdits {
                    id: 0,
                    literal: false,
                    assignments: assignments.into(),
                }],
                &manifest,
                &[],
            )
            .unwrap();

        let reopened = Cloud::from_project(project.path(), 2, "work.pctproject".into()).unwrap();
        assert_eq!(reopened.meta.project, Some(manifest));
        assert!(reopened.meta.review.is_none());
        assert_eq!(reopened.instance(0, 0).unwrap().1.as_deref(), Some("6"));
        assert_eq!(original.instance(0, 0).unwrap().1.as_deref(), Some("4"));
        assert_eq!(reopened.positions, original.positions);

        let regular = reopened.export_laz(Vec::new(), None).unwrap();
        let saved = Cloud::read(regular.path(), 3, "export.laz".into()).unwrap();
        assert!(saved.meta.project.is_none() && saved.meta.review.is_none());
        assert_eq!(saved.group_indexes(0), reopened.group_indexes(0));
        assert_eq!(saved.meta.fingerprint, reopened.meta.fingerprint);
    }

    #[test]
    fn rejects_empty_cloud_and_accepts_points_without_rgb_or_custom_fields() {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("plain.las");
        Writer::from_path(&path, las::Header::default())
            .unwrap()
            .close()
            .unwrap();
        assert!(
            matches!(Cloud::read(&path, 1, "empty".into()), Err(error) if error.contains("no points"))
        );

        let mut writer = Writer::from_path(&path, las::Header::default()).unwrap();
        writer.write_point(Point::default()).unwrap();
        writer.close().unwrap();
        let cloud = Cloud::read(&path, 2, "plain".into()).unwrap();
        assert!(!cloud.meta.has_rgb);
        assert_eq!(cloud.meta.point_count, 1);
        assert_eq!(cloud.meta.bounds, [[0.0; 3]; 2]);
        assert_eq!(cloud.meta.fields[0].name, "intensity");
        assert!(
            !cloud
                .meta
                .fields
                .iter()
                .any(|field| field.name == "instance_id")
        );
    }
}
