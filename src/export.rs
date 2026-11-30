use std::{
    fs::File,
    io::{BufReader, BufWriter, Read, Seek, SeekFrom, Write},
    path::Path,
};

use axum::body::Bytes;
use las::{Builder, Header, Vlr, point::Format, raw};
use laz::{LasZipCompressor, LasZipDecompressor};
use tempfile::NamedTempFile;

type ExportResult<T> = Result<T, Box<dyn std::error::Error>>;

pub struct PointSlot {
    offset: usize,
    encoding: Encoding,
}

enum Encoding {
    Bytes,
    Bits { mask: u8, shift: u8 },
    LegacyClassification,
    ScanAngle { extended: bool },
}

impl PointSlot {
    pub fn new(
        name: &str,
        extra_offset: Option<usize>,
        width: usize,
        format: &Format,
    ) -> Result<Self, String> {
        let extended = format.is_extended;
        let bits = |mask, shift| Encoding::Bits { mask, shift };
        let (offset, encoding) = if let Some(extra) = extra_offset {
            (
                usize::from(format.len() - format.extra_bytes) + extra,
                Encoding::Bytes,
            )
        } else {
            match name {
                "intensity" => (12, Encoding::Bytes),
                "classification" if extended => (16, Encoding::Bytes),
                "classification" => (15, Encoding::LegacyClassification),
                "return_number" => (14, bits(if extended { 15 } else { 7 }, 0)),
                "number_of_returns" => (14, if extended { bits(240, 4) } else { bits(56, 3) }),
                "scan_angle" => (
                    if extended { 18 } else { 16 },
                    Encoding::ScanAngle { extended },
                ),
                "user_data" => (17, Encoding::Bytes),
                "point_source_id" => (if extended { 20 } else { 18 }, Encoding::Bytes),
                "scanner_channel" if extended => (15, bits(48, 4)),
                "synthetic" => (15, if extended { bits(1, 0) } else { bits(32, 5) }),
                "key_point" => (15, if extended { bits(2, 1) } else { bits(64, 6) }),
                "withheld" => (15, if extended { bits(4, 2) } else { bits(128, 7) }),
                "overlap" if extended => (15, bits(8, 3)),
                "edge_of_flight_line" => (if extended { 15 } else { 14 }, bits(128, 7)),
                "scan_direction" => (if extended { 15 } else { 14 }, bits(64, 6)),
                "gps_time" => (if extended { 22 } else { 20 }, Encoding::Bytes),
                "nir" => (36, Encoding::Bytes),
                _ => {
                    return Err(format!(
                        "This LAS point format cannot export edits to {name}."
                    ));
                }
            }
        };
        if matches!(encoding, Encoding::Bytes) && offset + width > usize::from(format.len()) {
            return Err("An edited field extends beyond the point record.".into());
        }
        Ok(Self { offset, encoding })
    }

    fn apply(&self, record: &mut [u8], value: &[u8]) -> ExportResult<()> {
        let offset = self.offset;
        match self.encoding {
            Encoding::Bytes => record[offset..offset + value.len()].copy_from_slice(value),
            Encoding::Bits { mask, shift } => {
                record[offset] = (record[offset] & !mask) | ((value[0] << shift) & mask);
            }
            Encoding::LegacyClassification => {
                if record[offset] & 31 == 12 {
                    return Err("A legacy overlap point cannot change classification without losing its overlap flag.".into());
                }
                record[offset] = (record[offset] & 224) | (value[0] & 31);
            }
            Encoding::ScanAngle { extended } => {
                let angle = f32::from_le_bytes(value.try_into()?);
                if extended {
                    record[offset..offset + 2]
                        .copy_from_slice(&((angle / 0.006).round() as i16).to_le_bytes());
                } else {
                    record[offset] = angle as i8 as u8;
                }
            }
        }
        Ok(())
    }
}

pub struct FieldPatch<'a> {
    pub slot: PointSlot,
    pub values: &'a [u8],
    pub width: usize,
    pub assignments: Bytes,
    pub literal_descriptor: Option<usize>,
    pub no_data: Option<[u8; 8]>,
}

pub fn write_laz(
    source: &Path,
    header: Header,
    patches: Vec<FieldPatch<'_>>,
    review_records: Vec<Vlr>,
) -> Result<NamedTempFile, String> {
    rewrite(source, header, patches, review_records)
        .map_err(|error| format!("Could not export LAZ: {error}"))
}

fn rewrite(
    source: &Path,
    header: Header,
    patches: Vec<FieldPatch<'_>>,
    review_records: Vec<Vlr>,
) -> ExportResult<NamedTempFile> {
    let format = *header.point_format();
    if format.has_waveform
        || header
            .all_vlrs()
            .any(|vlr| vlr.user_id.eq_ignore_ascii_case("copc"))
    {
        return Err("Export of waveform and COPC files is currently unsupported.".into());
    }
    let count = header.number_of_points();
    let mut input = BufReader::new(File::open(source)?);
    let mut raw_header = raw::Header::read_from(&mut input)?;
    input.seek(SeekFrom::Start(u64::from(raw_header.offset_to_point_data)))?;
    let mut read_record: Box<dyn FnMut(&mut [u8]) -> std::io::Result<()>> = if format.is_compressed
    {
        let mut decoder = LasZipDecompressor::new(input, header.laz_vlr()?)?;
        Box::new(move |record| decoder.decompress_one(record))
    } else {
        Box::new(move |record| input.read_exact(record))
    };
    let mut builder = Builder::from(header);
    for patch in &patches {
        if let Some(index) = patch.literal_descriptor {
            let descriptor = builder
                .vlrs
                .iter_mut()
                .chain(&mut builder.evlrs)
                .find(|vlr| vlr.user_id == "LASF_Spec" && vlr.record_id == 4)
                .and_then(|vlr| vlr.data.get_mut(index * 192..(index + 1) * 192))
                .ok_or("Missing tree label descriptor.")?;
            // The original optional minimum and maximum may no longer describe this field.
            descriptor[3] &= !6;
            if let Some(no_data) = patch.no_data {
                descriptor[3] |= 1;
                descriptor[40..48].copy_from_slice(&no_data);
            }
        }
    }
    builder.vlrs.retain(|vlr| !las::laz::is_laszip_vlr(vlr));
    builder.evlrs.retain(|vlr| !las::laz::is_laszip_vlr(vlr));
    builder
        .vlrs
        .retain(|vlr| !crate::review::is_review_vlr(vlr));
    builder.vlrs.extend(review_records);
    builder.point_format.is_compressed = true;
    let mut output_header = builder.into_header()?;
    output_header.add_laz_vlr()?;
    raw_header.point_data_record_format = output_header.point_format().to_u8()? | 128;
    raw_header.number_of_variable_length_records = output_header.vlrs().len().try_into()?;

    let temp = NamedTempFile::new()?;
    let mut output = BufWriter::new(temp.reopen()?);
    raw_header.write_to(&mut output)?;
    for vlr in output_header.vlrs() {
        vlr.clone().into_raw(false)?.write_to(&mut output)?;
    }
    output.write_all(output_header.vlr_padding())?;
    raw_header.offset_to_point_data = output.stream_position()?.try_into()?;
    let mut encoder = LasZipCompressor::new(output, output_header.laz_vlr()?)?;

    let mut record = vec![0; usize::from(format.len())];
    let mut assignments: Vec<_> = patches
        .iter()
        .map(|patch| {
            patch
                .assignments
                .chunks_exact(if patch.literal_descriptor.is_some() {
                    12
                } else {
                    8
                })
                .peekable()
        })
        .collect();
    let mut returns = [0_u64; 15];
    let edits_returns = patches.iter().any(|patch| {
        patch.slot.offset == 14 && matches!(patch.slot.encoding, Encoding::Bits { shift: 0, .. })
    });
    for point in 0..count {
        read_record(&mut record)?;
        for (patch, assignments) in patches.iter().zip(&mut assignments) {
            if let Some(entry) = assignments.peek()
                && u64::from(u32::from_le_bytes(entry[..4].try_into()?)) == point
            {
                let value = if patch.literal_descriptor.is_some() {
                    &entry[4..4 + patch.width]
                } else {
                    let target = u32::from_le_bytes(entry[4..].try_into()?) as usize;
                    let start = target * patch.width;
                    &patch.values[start..start + patch.width]
                };
                patch.slot.apply(&mut record, value)?;
                assignments.next();
            }
        }
        if edits_returns {
            let number = record[14] & if format.is_extended { 15 } else { 7 };
            if number > 0 {
                returns[usize::from(number - 1)] += 1;
            }
        }
        encoder.compress_one(&record)?;
    }
    encoder.done()?;

    let mut output = encoder.into_inner();
    if !output_header.evlrs().is_empty() {
        output.write_all(output_header.point_padding())?;
        raw_header.evlr = Some(raw::header::Evlr {
            start_of_first_evlr: output.stream_position()?,
            number_of_evlrs: output_header.evlrs().len().try_into()?,
        });
        for vlr in output_header.evlrs() {
            vlr.clone().into_raw(true)?.write_to(&mut output)?;
        }
    }
    if edits_returns {
        if let Some(large_file) = &mut raw_header.large_file {
            large_file.number_of_points_by_return = returns;
        }
        if !format.is_extended {
            for (value, count) in raw_header
                .number_of_points_by_return
                .iter_mut()
                .zip(returns)
            {
                *value = count.try_into()?;
            }
        }
    }
    output.seek(SeekFrom::Start(0))?;
    raw_header.write_to(&mut output)?;
    output.flush()?;
    Ok(temp)
}
