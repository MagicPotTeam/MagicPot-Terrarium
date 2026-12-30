//! Byte-only ZIP container reader, ported from the ZIP half of `zipXmlReader.ts`.
//!
//! It parses the central directory and every local record itself, refuses everything the
//! legacy reader refuses with the same code and in the same order, and inflates white-listed
//! parts only. The XML checks the legacy reader runs on `[Content_Types].xml` and `.rels`
//! parts after reading them are not here yet; they belong to the XML step.

use std::collections::BTreeMap;
use std::collections::BTreeSet;
use std::str::FromStr;
use std::time::Instant;

use crc32fast::Hasher;

use crate::inflate;
use crate::js_case_tables::{CASED, CASE_IGNORABLE};
use crate::limits;
use crate::saxes::XmlTag;
use crate::xml::{parse_bounded_xml, BoundedXmlHandlers};
use crate::{check_deadline, Format, ParseCode};

const MAX_INPUT_BYTES: usize = limits::INPUT_BYTES;
const MAX_ENTRIES: usize = limits::ZIP_ENTRIES;
const MAX_ENTRY_BYTES: usize = limits::ZIP_ENTRY_BYTES;
const MAX_EXPANDED_BYTES: usize = limits::ZIP_EXPANDED_BYTES;
/// Size of the chunks the legacy reader copies or writes at a time (`MAX_XML_CHUNK`).
const CHUNK: usize = 64 * 1024;
/// The legacy reader caps every operation at five seconds.
pub const MAX_OPERATION_MS: u64 = limits::DEADLINE_MS;

const UTF8_FLAG: u16 = 0x800;
const DATA_DESCRIPTOR_FLAG: u16 = 0x8;
const ALLOWED_FLAGS: u16 = UTF8_FLAG | DATA_DESCRIPTOR_FLAG;
const EOCD_SIGNATURE: u32 = 0x06054b50;
const ZIP64_EOCD_SIGNATURE: u32 = 0x06064b50;
const ZIP64_LOCATOR_SIGNATURE: u32 = 0x07064b50;
const CENTRAL_SIGNATURE: u32 = 0x02014b50;
const LOCAL_SIGNATURE: u32 = 0x04034b50;
const DATA_DESCRIPTOR_SIGNATURE: u32 = 0x08074b50;
const ZIP64_EXTRA: u16 = 0x0001;
const UNICODE_PATH_EXTRA: u16 = 0x7075;

/// Which white list `read_allowed_part` applies. `Auto` tries all three formats.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ZipFormat {
    Auto,
    Docx,
    Xlsx,
    Pptx,
}

impl ZipFormat {
    pub fn from_format(format: Format) -> ZipFormat {
        match format {
            Format::Docx => ZipFormat::Docx,
            Format::Xlsx => ZipFormat::Xlsx,
            Format::Pptx => ZipFormat::Pptx,
            Format::Pdf => ZipFormat::Auto,
        }
    }
}

impl FromStr for ZipFormat {
    type Err = ();

    fn from_str(value: &str) -> Result<ZipFormat, ()> {
        match value {
            "auto" => Ok(ZipFormat::Auto),
            "docx" => Ok(ZipFormat::Docx),
            "xlsx" => Ok(ZipFormat::Xlsx),
            "pptx" => Ok(ZipFormat::Pptx),
            _ => Err(()),
        }
    }
}

/// What `listEntries()` exposes: metadata only, no offsets.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct EntryInfo {
    pub name: String,
    pub compression_method: u16,
    pub compressed_size: usize,
    pub uncompressed_size: usize,
    pub directory: bool,
    pub media: bool,
}

#[derive(Clone, Debug)]
struct EntryRecord {
    name: String,
    name_bytes: Vec<u8>,
    flags: u16,
    method: u16,
    crc: u32,
    compressed_size: usize,
    uncompressed_size: usize,
    local_offset: usize,
    directory: bool,
    data_start: usize,
    data_end: usize,
    region_end: usize,
}

/// A parsed package. Holds a private copy of the bytes, so the caller may reuse its buffer.
pub struct ZipReader {
    bytes: Vec<u8>,
    format: ZipFormat,
    deadline: Instant,
    records: Vec<EntryRecord>,
    by_name: BTreeMap<String, usize>,
    infos: Vec<EntryInfo>,
    cache: BTreeMap<String, Vec<u8>>,
    cache_bytes: usize,
    closed: bool,
}

impl ZipReader {
    /// `snapshotBytes` then `parseZip`. `deadline` is the caller's; it is capped at five
    /// seconds from now like the legacy constructor does.
    pub fn new(
        bytes: Vec<u8>,
        format: ZipFormat,
        deadline: Instant,
    ) -> Result<ZipReader, ParseCode> {
        if bytes.is_empty() {
            return Err(ParseCode::Invalid);
        }
        if bytes.len() > MAX_INPUT_BYTES {
            return Err(ParseCode::Limit);
        }
        let deadline =
            deadline.min(Instant::now() + std::time::Duration::from_millis(MAX_OPERATION_MS));
        check_deadline(deadline)?;
        let records = parse_zip(&bytes, deadline)?;
        let by_name = records
            .iter()
            .enumerate()
            .map(|(index, record)| (record.name.clone(), index))
            .collect();
        let infos = records
            .iter()
            .map(|record| EntryInfo {
                name: record.name.clone(),
                compression_method: record.method,
                compressed_size: record.compressed_size,
                uncompressed_size: record.uncompressed_size,
                directory: record.directory,
                media: is_media_name(&record.name),
            })
            .collect();
        Ok(ZipReader {
            bytes,
            format,
            deadline,
            records,
            by_name,
            infos,
            cache: BTreeMap::new(),
            cache_bytes: 0,
            closed: false,
        })
    }

    pub fn entries(&self) -> &[EntryInfo] {
        &self.infos
    }

    pub fn has_entry(&self, name: &str) -> bool {
        self.by_name.contains_key(name)
    }

    pub fn close(&mut self) {
        self.closed = true;
    }

    /// `readAllowedPart`: only white-listed names, never media, CRC-checked, cached.
    pub fn read_allowed_part(&mut self, name: &str) -> Result<Vec<u8>, ParseCode> {
        if self.closed {
            return Err(ParseCode::Cancelled);
        }
        check_deadline(self.deadline)?;
        if !allowed_part(name, self.format) {
            return Err(ParseCode::Unsupported);
        }
        if let Some(cached) = self.cache.get(name) {
            return Ok(cached.clone());
        }
        let record = match self.by_name.get(name) {
            Some(&index) => Some(&self.records[index]),
            None => None,
        };
        let Some(record) = record
            .filter(|record| !record.directory)
            .filter(|_| !is_media_name(name))
        else {
            return Err(ParseCode::Unsupported);
        };
        let bytes = self.read_record(record)?;
        check_deadline(self.deadline)?;
        if name == "[Content_Types].xml" {
            validate_content_types_part(&bytes, self.deadline)?;
        }
        if name.ends_with(".rels") {
            validate_relationship_part(&bytes, name, self.deadline)?;
        }
        if self.cache_bytes + bytes.len() > MAX_EXPANDED_BYTES {
            return Err(ParseCode::Limit);
        }
        self.cache.insert(name.to_string(), bytes.clone());
        self.cache_bytes += bytes.len();
        Ok(bytes)
    }

    fn read_record(&self, record: &EntryRecord) -> Result<Vec<u8>, ParseCode> {
        check_deadline(self.deadline)?;
        if record.method == 0 {
            let mut output = vec![0u8; record.uncompressed_size];
            let mut hasher = Hasher::new();
            let mut offset = 0;
            while offset < record.uncompressed_size {
                check_deadline(self.deadline)?;
                let end = record.uncompressed_size.min(offset + CHUNK);
                let chunk = &self.bytes[record.data_start + offset..record.data_start + end];
                output[offset..end].copy_from_slice(chunk);
                hasher.update(chunk);
                offset = end;
            }
            if hasher.finalize() != record.crc {
                return Err(ParseCode::Invalid);
            }
            return Ok(output);
        }

        let input = &self.bytes[record.data_start..record.data_end];
        let inflated = inflate::inflate_raw(input, record.uncompressed_size, self.deadline)?;
        check_deadline(self.deadline)?;
        let crc = {
            let mut hasher = Hasher::new();
            hasher.update(&inflated.data);
            hasher.finalize()
        };
        if inflated.data.len() != record.uncompressed_size || crc != record.crc {
            return Err(ParseCode::Invalid);
        }
        if inflated.consumed != record.compressed_size {
            return Err(ParseCode::Invalid);
        }
        Ok(inflated.data)
    }
}

fn read_u16(bytes: &[u8], offset: usize) -> Result<u16, ParseCode> {
    if offset.checked_add(2).is_none_or(|end| end > bytes.len()) {
        return Err(ParseCode::Invalid);
    }
    Ok(u16::from(bytes[offset]) | u16::from(bytes[offset + 1]) << 8)
}

fn read_u32(bytes: &[u8], offset: usize) -> Result<u32, ParseCode> {
    if offset.checked_add(4).is_none_or(|end| end > bytes.len()) {
        return Err(ParseCode::Invalid);
    }
    Ok(u32::from(bytes[offset])
        | u32::from(bytes[offset + 1]) << 8
        | u32::from(bytes[offset + 2]) << 16
        | u32::from(bytes[offset + 3]) << 24)
}

fn parse_extra_field_ids(extra: &[u8]) -> Result<(), ParseCode> {
    let mut offset = 0;
    while offset < extra.len() {
        if offset + 4 > extra.len() {
            return Err(ParseCode::Invalid);
        }
        let id = read_u16(extra, offset)?;
        let size = usize::from(read_u16(extra, offset + 2)?);
        offset += 4;
        if offset + size > extra.len() {
            return Err(ParseCode::Invalid);
        }
        if id == ZIP64_EXTRA || id == UNICODE_PATH_EXTRA {
            return Err(ParseCode::Unsupported);
        }
        offset += size;
    }
    Ok(())
}

/// Lowercase key under which two entry names count as the same: JavaScript's
/// `toLocaleLowerCase('en-US')` in the legacy reader. It agrees with `toLowerCase()` on every
/// input checked (every code point and the final-sigma contexts of tests/case_fold.rs).
pub fn case_fold_key(name: &str) -> String {
    javascript_to_lower_case(name)
}

/// Code points Rust lowercases but JavaScript's lowercasing leaves alone (four added in
/// Unicode 16, sixteen in Unicode 17).
const JAVASCRIPT_UNCASED: [char; 20] = [
    '\u{A7DD}',
    '\u{A7E2}',
    '\u{AB6C}',
    '\u{AB6D}',
    '\u{1DF40}',
    '\u{1DF48}',
    '\u{1DF4A}',
    '\u{1DF4D}',
    '\u{1DF51}',
    '\u{1DF68}',
    '\u{1DF6A}',
    '\u{1DF6C}',
    '\u{1DF6E}',
    '\u{1DF72}',
    '\u{1DF74}',
    '\u{1DF76}',
    '\u{1DF78}',
    '\u{1DF7A}',
    '\u{1DF7C}',
    '\u{1DF7E}',
];

/// JavaScript's `String.prototype.toLowerCase()`: the per-code-point mapping plus the
/// final-sigma rule, applied with the engine's own `Cased` and `Case_Ignorable` tables.
///
/// Rust's `str::to_lowercase` agrees with it for every code point except `JAVASCRIPT_UNCASED`,
/// but its final-sigma rule uses a newer `Case_Ignorable` table than the engine (179 code
/// points), so the rule is applied here with the engine's tables instead.
pub fn javascript_to_lower_case(name: &str) -> String {
    if !name.contains('Σ') && !name.contains(JAVASCRIPT_UNCASED) {
        return name.to_lowercase();
    }
    let characters: Vec<char> = name.chars().collect();
    let mut out = String::with_capacity(name.len());
    for (index, &character) in characters.iter().enumerate() {
        if character == 'Σ' {
            let preceded = preceded_by_cased(&characters[..index]);
            let followed = followed_by_cased(&characters[index + 1..]);
            out.push(if preceded && !followed { 'ς' } else { 'σ' });
        } else if JAVASCRIPT_UNCASED.contains(&character) {
            out.push(character);
        } else {
            out.extend(character.to_lowercase());
        }
    }
    out
}

fn in_table(table: &[(u32, u32)], character: char) -> bool {
    let point = character as u32;
    table
        .binary_search_by(|&(low, high)| {
            if point < low {
                std::cmp::Ordering::Greater
            } else if point > high {
                std::cmp::Ordering::Less
            } else {
                std::cmp::Ordering::Equal
            }
        })
        .is_ok()
}

/// Final_Sigma, before: a cased letter, then any number of case-ignorable characters.
fn preceded_by_cased(before: &[char]) -> bool {
    for &character in before.iter().rev() {
        if in_table(CASE_IGNORABLE, character) {
            continue;
        }
        return in_table(CASED, character);
    }
    false
}

/// Final_Sigma, after: any number of case-ignorable characters, then a cased letter.
fn followed_by_cased(after: &[char]) -> bool {
    for &character in after {
        if in_table(CASE_IGNORABLE, character) {
            continue;
        }
        return in_table(CASED, character);
    }
    false
}

/// Binary search over the generated inclusive ranges.
fn unassigned_in_engine(code: u32) -> bool {
    crate::engine_unassigned::UNASSIGNED
        .binary_search_by(|&(from, to)| {
            if code < from {
                std::cmp::Ordering::Greater
            } else if code > to {
                std::cmp::Ordering::Less
            } else {
                std::cmp::Ordering::Equal
            }
        })
        .is_ok()
}

/// `name.normalize('NFC') === name` as the ENGINE judges it. The normalization library may
/// know characters the engine does not; in the engine those are inert starters (no combining
/// class, no decomposition), so a name is NFC exactly when every stretch of assigned code
/// points in it is NFC on its own.
pub fn is_engine_nfc(name: &str) -> bool {
    let mut stretch = String::new();
    for character in name.chars() {
        if unassigned_in_engine(character as u32) {
            if !unicode_normalization::is_nfc(&stretch) {
                return false;
            }
            stretch.clear();
        } else {
            stretch.push(character);
        }
    }
    unicode_normalization::is_nfc(&stretch)
}

/// `decodeFileName`: every failure here is `UNSUPPORTED`.
fn decode_file_name(raw: &[u8], flags: u16) -> Result<String, ParseCode> {
    decode_file_name_inner(raw, flags).map_err(|_| ParseCode::Unsupported)
}

fn decode_file_name_inner(raw: &[u8], flags: u16) -> Result<String, ()> {
    let name: String = if flags & UTF8_FLAG != 0 {
        // `TextDecoder` drops a leading UTF-8 BOM and refuses anything that is not UTF-8.
        let raw = raw.strip_prefix(&[0xef, 0xbb, 0xbf]).unwrap_or(raw);
        std::str::from_utf8(raw).map_err(|_| ())?.to_string()
    } else {
        if raw.iter().any(|&byte| byte > 0x7f) {
            return Err(());
        }
        raw.iter().map(|&byte| byte as char).collect()
    };
    if name.is_empty() || !is_engine_nfc(&name) || name.contains('%') {
        return Err(());
    }
    if name.contains('\\') || name.contains(':') || name.starts_with('/') {
        return Err(());
    }
    if name
        .chars()
        .any(|character| (character as u32) < 0x20 || character as u32 == 0x7f)
    {
        return Err(());
    }
    let segments: Vec<&str> = name.split('/').collect();
    let last = segments.len() - 1;
    if segments.iter().enumerate().any(|(index, segment)| {
        *segment == "." || *segment == ".." || (segment.is_empty() && index < last)
    }) {
        return Err(());
    }
    let mut characters = name.chars();
    if let Some(first) = characters.next() {
        if first.is_ascii_alphabetic() && characters.next() == Some(':') {
            return Err(());
        }
    }
    Ok(name)
}

/// `forbiddenPayloadName`, with JavaScript's `toLowerCase()`.
fn forbidden_payload_name(name: &str) -> bool {
    let lower = javascript_to_lower_case(name);
    lower.contains("vbaproject")
        || lower.contains("/vba")
        || lower.contains("activex")
        || lower.contains("oleobject")
        || lower.contains("embedding")
        || lower.contains("customui")
        || lower.ends_with(".bin")
}

fn validate_entry_type(
    version_made_by: u16,
    external_attributes: u32,
    directory: bool,
) -> Result<(), ParseCode> {
    let host = version_made_by >> 8;
    if host != 3 {
        return Ok(());
    }
    let mode = external_attributes >> 16;
    let file_type = mode & 0xf000;
    if file_type == 0xa000 || (!directory && file_type != 0 && file_type != 0x8000) {
        return Err(ParseCode::Unsupported);
    }
    Ok(())
}

fn is_media_name(name: &str) -> bool {
    for prefix in ["word/media/", "xl/media/", "ppt/media/"] {
        let prefix = prefix.as_bytes();
        match name.as_bytes().get(..prefix.len()) {
            Some(head) if head.eq_ignore_ascii_case(prefix) => return true,
            _ => {}
        }
    }
    false
}

/// `parseZip`: the end record, the central directory, every local record, then the layout.
fn parse_zip(bytes: &[u8], deadline: Instant) -> Result<Vec<EntryRecord>, ParseCode> {
    check_deadline(deadline)?;
    let length = bytes.len();
    let search_start = length.saturating_sub(0xffff + 22);
    let mut candidates = Vec::new();
    let mut offset = search_start;
    while offset + 22 <= length {
        if read_u32(bytes, offset)? == EOCD_SIGNATURE {
            let comment_length = usize::from(read_u16(bytes, offset + 20)?);
            if offset + 22 + comment_length == length {
                candidates.push(offset);
            }
        }
        offset += 1;
    }
    if candidates.len() != 1 {
        return Err(ParseCode::Invalid);
    }
    let eocd = candidates[0];
    let disk = read_u16(bytes, eocd + 4)?;
    let central_disk = read_u16(bytes, eocd + 6)?;
    let entries_on_disk = read_u16(bytes, eocd + 8)?;
    let entry_count = usize::from(read_u16(bytes, eocd + 10)?);
    // Sums of two 32-bit file fields are taken in 64 bits, so they cannot wrap on any target.
    let central_size = u64::from(read_u32(bytes, eocd + 12)?);
    let central_offset = u64::from(read_u32(bytes, eocd + 16)?);
    if disk != 0 || central_disk != 0 || entries_on_disk as usize != entry_count {
        return Err(ParseCode::Unsupported);
    }
    if entry_count == 0xffff || central_size == 0xffff_ffff || central_offset == 0xffff_ffff {
        return Err(ParseCode::Unsupported);
    }
    if entry_count > MAX_ENTRIES {
        return Err(ParseCode::Limit);
    }
    if central_offset + central_size != eocd as u64 || central_offset > length as u64 {
        return Err(ParseCode::Invalid);
    }
    // From here on every offset is bounded by the input length, which fits in a usize.
    let central_offset = central_offset as usize;
    if eocd >= 20 && read_u32(bytes, eocd - 20)? == ZIP64_LOCATOR_SIGNATURE {
        return Err(ParseCode::Unsupported);
    }
    if eocd >= 56 && read_u32(bytes, eocd - 56)? == ZIP64_EOCD_SIGNATURE {
        return Err(ParseCode::Unsupported);
    }

    let mut records: Vec<EntryRecord> = Vec::with_capacity(entry_count);
    let mut case_names: BTreeSet<String> = BTreeSet::new();
    let mut cursor = central_offset;
    let mut declared_total = 0usize;
    for _ in 0..entry_count {
        check_deadline(deadline)?;
        if cursor + 46 > eocd || read_u32(bytes, cursor)? != CENTRAL_SIGNATURE {
            return Err(ParseCode::Invalid);
        }
        let version_made_by = read_u16(bytes, cursor + 4)?;
        let version_needed = read_u16(bytes, cursor + 6)?;
        let flags = read_u16(bytes, cursor + 8)?;
        let method = read_u16(bytes, cursor + 10)?;
        let crc = read_u32(bytes, cursor + 16)?;
        let compressed_size = read_u32(bytes, cursor + 20)?;
        let uncompressed_size = read_u32(bytes, cursor + 24)?;
        let name_length = usize::from(read_u16(bytes, cursor + 28)?);
        let extra_length = usize::from(read_u16(bytes, cursor + 30)?);
        let comment_length = usize::from(read_u16(bytes, cursor + 32)?);
        let disk_start = read_u16(bytes, cursor + 34)?;
        let external_attributes = read_u32(bytes, cursor + 38)?;
        let local_offset = read_u32(bytes, cursor + 42)? as usize;
        let payload_start = cursor + 46;
        // Sums of lengths read from the file are checked, not wrapped (a 32-bit target).
        let Some(payload_end) = payload_start
            .checked_add(name_length)
            .and_then(|end| end.checked_add(extra_length))
            .and_then(|end| end.checked_add(comment_length))
        else {
            return Err(ParseCode::Invalid);
        };
        if payload_end > eocd {
            return Err(ParseCode::Invalid);
        }
        if disk_start != 0 {
            return Err(ParseCode::Unsupported);
        }
        if flags & !ALLOWED_FLAGS != 0 || flags & 1 != 0 {
            return Err(ParseCode::Unsupported);
        }
        if method != 0 && method != 8 {
            return Err(ParseCode::Unsupported);
        }
        if !(10..=20).contains(&version_needed) {
            return Err(ParseCode::Unsupported);
        }
        if compressed_size == 0xffff_ffff
            || uncompressed_size == 0xffff_ffff
            || local_offset == 0xffff_ffff
        {
            return Err(ParseCode::Unsupported);
        }
        let uncompressed_size = uncompressed_size as usize;
        let compressed_size = compressed_size as usize;
        if uncompressed_size > MAX_ENTRY_BYTES {
            return Err(ParseCode::Limit);
        }
        declared_total += uncompressed_size;
        if declared_total > MAX_EXPANDED_BYTES {
            return Err(ParseCode::Limit);
        }

        let name_bytes = bytes[payload_start..payload_start + name_length].to_vec();
        let extra = &bytes[payload_start + name_length..payload_start + name_length + extra_length];
        parse_extra_field_ids(extra)?;
        let name = decode_file_name(&name_bytes, flags)?;
        let directory = name.ends_with('/');
        if directory && (compressed_size != 0 || uncompressed_size != 0) {
            return Err(ParseCode::Invalid);
        }
        validate_entry_type(version_made_by, external_attributes, directory)?;
        if forbidden_payload_name(&name) {
            return Err(ParseCode::Unsupported);
        }
        let case_name = case_fold_key(&name);
        if !case_names.insert(case_name) {
            return Err(ParseCode::Unsupported);
        }
        if method == 0 && compressed_size != uncompressed_size {
            return Err(ParseCode::Invalid);
        }
        records.push(EntryRecord {
            name,
            name_bytes,
            flags,
            method,
            crc,
            compressed_size,
            uncompressed_size,
            local_offset,
            directory,
            data_start: 0,
            data_end: 0,
            region_end: 0,
        });
        cursor = payload_end;
    }
    if cursor != eocd {
        return Err(ParseCode::Invalid);
    }

    let mut ranges: Vec<(usize, usize)> = Vec::with_capacity(records.len());
    for record in &mut records {
        check_deadline(deadline)?;
        let offset = record.local_offset;
        if offset
            .checked_add(30)
            .is_none_or(|end| end > central_offset)
            || read_u32(bytes, offset)? != LOCAL_SIGNATURE
        {
            return Err(ParseCode::Invalid);
        }
        let local_version = read_u16(bytes, offset + 4)?;
        let local_flags = read_u16(bytes, offset + 6)?;
        let local_method = read_u16(bytes, offset + 8)?;
        let local_crc = read_u32(bytes, offset + 14)?;
        let local_compressed_size = read_u32(bytes, offset + 18)?;
        let local_uncompressed_size = read_u32(bytes, offset + 22)?;
        let local_name_length = usize::from(read_u16(bytes, offset + 26)?);
        let local_extra_length = usize::from(read_u16(bytes, offset + 28)?);
        let local_payload = offset + 30;
        let Some(local_end) = local_payload
            .checked_add(local_name_length)
            .and_then(|end| end.checked_add(local_extra_length))
        else {
            return Err(ParseCode::Invalid);
        };
        if local_end > central_offset {
            return Err(ParseCode::Invalid);
        }
        let local_name = &bytes[local_payload..local_payload + local_name_length];
        let local_extra = &bytes[local_payload + local_name_length..local_end];
        parse_extra_field_ids(local_extra)?;
        if !(10..=20).contains(&local_version)
            || local_flags != record.flags
            || local_method != record.method
            || local_name != record.name_bytes
        {
            return Err(ParseCode::Invalid);
        }
        let descriptor = record.flags & DATA_DESCRIPTOR_FLAG != 0;
        if descriptor {
            // A data descriptor may repeat the values in the local header or leave them zero.
            let optional_match = |local: u32, central: u32| local == 0 || local == central;
            if !optional_match(local_crc, record.crc)
                || !optional_match(local_compressed_size, record.compressed_size as u32)
                || !optional_match(local_uncompressed_size, record.uncompressed_size as u32)
            {
                return Err(ParseCode::Invalid);
            }
        } else if local_crc != record.crc
            || local_compressed_size as usize != record.compressed_size
            || local_uncompressed_size as usize != record.uncompressed_size
        {
            return Err(ParseCode::Invalid);
        }
        let data_start = local_end;
        // A compressed size from the file may be up to 4 GiB - 2: the sum is checked, not wrapped.
        let Some(data_end) = data_start.checked_add(record.compressed_size) else {
            return Err(ParseCode::Invalid);
        };
        if data_end > central_offset {
            return Err(ParseCode::Invalid);
        }
        let mut region_end = data_end;
        if descriptor {
            let Some(descriptor_limit) = data_end.checked_add(12) else {
                return Err(ParseCode::Invalid);
            };
            if descriptor_limit > central_offset {
                return Err(ParseCode::Invalid);
            }
            let has_signature = read_u32(bytes, data_end)? == DATA_DESCRIPTOR_SIGNATURE;
            let descriptor_start = data_end + if has_signature { 4 } else { 0 };
            let Some(descriptor_end) = descriptor_start.checked_add(12) else {
                return Err(ParseCode::Invalid);
            };
            if descriptor_end > central_offset {
                return Err(ParseCode::Invalid);
            }
            if read_u32(bytes, descriptor_start)? != record.crc
                || read_u32(bytes, descriptor_start + 4)? as usize != record.compressed_size
                || read_u32(bytes, descriptor_start + 8)? as usize != record.uncompressed_size
            {
                return Err(ParseCode::Invalid);
            }
            region_end = descriptor_end;
        }
        record.data_start = data_start;
        record.data_end = data_end;
        record.region_end = region_end;
        ranges.push((offset, region_end));
    }

    // The local records must tile the file from byte 0 to the central directory.
    ranges.sort_by_key(|&(start, _)| start);
    let mut expected_start = 0;
    for &(start, end) in &ranges {
        if start != expected_start || end < start || end > central_offset {
            return Err(ParseCode::Invalid);
        }
        expected_start = end;
    }
    if expected_start != central_offset && !records.is_empty() {
        return Err(ParseCode::Invalid);
    }
    Ok(records)
}

/// `allowedPart`: the names `readAllowedPart` may open for a format.
pub fn allowed_part(name: &str, format: ZipFormat) -> bool {
    if name == "[Content_Types].xml" || name == "_rels/.rels" {
        return true;
    }
    let allowed = |format: ZipFormat| match format {
        ZipFormat::Docx => {
            matches!(
                name,
                "word/document.xml"
                    | "word/styles.xml"
                    | "word/numbering.xml"
                    | "word/settings.xml"
                    | "word/fontTable.xml"
            ) || numbered(name, "word/header", ".xml")
                || numbered(name, "word/footer", ".xml")
                || rels_under(name, "word/_rels/")
        }
        ZipFormat::Xlsx => {
            matches!(
                name,
                "xl/workbook.xml"
                    | "xl/sharedStrings.xml"
                    | "xl/styles.xml"
                    | "xl/theme/theme1.xml"
            ) || numbered(name, "xl/worksheets/sheet", ".xml")
                || rels_under(name, "xl/_rels/")
                || numbered(name, "xl/worksheets/_rels/sheet", ".xml.rels")
        }
        ZipFormat::Pptx => {
            name == "ppt/presentation.xml"
                || numbered(name, "ppt/slides/slide", ".xml")
                || numbered(name, "ppt/slideMasters/slideMaster", ".xml")
                || numbered(name, "ppt/slideLayouts/slideLayout", ".xml")
                || numbered(name, "ppt/theme/theme", ".xml")
                || rels_under(name, "ppt/_rels/")
                || numbered(name, "ppt/slides/_rels/slide", ".xml.rels")
        }
        ZipFormat::Auto => false,
    };
    match format {
        ZipFormat::Auto => {
            allowed(ZipFormat::Docx) || allowed(ZipFormat::Xlsx) || allowed(ZipFormat::Pptx)
        }
        other => allowed(other),
    }
}

/// `prefix[1-9][0-9]*suffix`
fn numbered(name: &str, prefix: &str, suffix: &str) -> bool {
    let Some(middle) = name
        .strip_prefix(prefix)
        .and_then(|rest| rest.strip_suffix(suffix))
    else {
        return false;
    };
    let mut digits = middle.chars();
    let Some(first) = digits.next() else {
        return false;
    };
    ('1'..='9').contains(&first) && digits.all(|digit| digit.is_ascii_digit())
}

/// `dir[A-Za-z0-9._-]+.rels`
fn rels_under(name: &str, dir: &str) -> bool {
    let Some(middle) = name
        .strip_prefix(dir)
        .and_then(|rest| rest.strip_suffix(".rels"))
    else {
        return false;
    };
    !middle.is_empty()
        && middle
            .chars()
            .all(|character| character.is_ascii_alphanumeric() || "._-".contains(character))
}

/// `sourcePartForRelationships`: the part a `.rels` file belongs to.
pub fn source_part_for_relationships(name: &str) -> Result<String, ParseCode> {
    if name == "_rels/.rels" {
        return Ok(String::new());
    }
    let Some(marker_index) = name.find("/_rels/") else {
        return Err(ParseCode::Invalid);
    };
    if !name.ends_with(".rels") {
        return Err(ParseCode::Invalid);
    }
    Ok(format!(
        "{}/{}",
        &name[..marker_index],
        &name[marker_index + "/_rels/".len()..name.len() - ".rels".len()]
    ))
}

fn valid_part_name(name: &str) -> bool {
    if name.is_empty() || name.starts_with('/') || name.contains('\\') || name.contains('%') {
        return false;
    }
    name.split('/')
        .all(|segment| !segment.is_empty() && segment != "." && segment != "..")
}

fn scheme_like(target: &str) -> bool {
    let mut characters = target.chars();
    if !characters
        .next()
        .is_some_and(|first| first.is_ascii_alphabetic())
    {
        return false;
    }
    for character in characters {
        if character == ':' {
            return true;
        }
        if !(character.is_ascii_alphanumeric()
            || character == '+'
            || character == '.'
            || character == '-')
        {
            return false;
        }
    }
    false
}

/// `relationshipAttribute`: the first attribute whose local name or qualified name is
/// `name`, whatever its namespace.
fn relationship_attribute<'a>(tag: &'a XmlTag, name: &str) -> Option<&'a str> {
    tag.attributes
        .iter()
        .find(|attribute| attribute.local == name || attribute.name == name)
        .map(|attribute| attribute.value.as_str())
}

/// The reader's `validateRelationshipPart`: every `Relationship` element of a relationships
/// part must point inside the package.
fn validate_relationship_part(
    bytes: &[u8],
    name: &str,
    deadline: Instant,
) -> Result<(), ParseCode> {
    let source = source_part_for_relationships(name)?;
    struct Check<'a> {
        source: SourcePart<'a>,
    }
    impl BoundedXmlHandlers for Check<'_> {
        fn opentag(&mut self, tag: &XmlTag) -> Result<(), ParseCode> {
            if tag.local != "Relationship" && tag.name != "Relationship" {
                return Ok(());
            }
            let target = relationship_attribute(tag, "Target");
            let mode = relationship_attribute(tag, "TargetMode");
            match target {
                Some(target)
                    if validate_internal_part_reference_from(&self.source, target, mode) =>
                {
                    Ok(())
                }
                _ => Err(ParseCode::Unsupported),
            }
        }
    }
    let mut check = Check {
        source: SourcePart::new(&source),
    };
    parse_bounded_xml(crate::xml::XmlInput::Bytes(bytes), &mut check, deadline).map(|_| ())
}

/// The reader's `validateContentTypes`: active content and `bin` defaults are refused before
/// the package-level check sees the part.
fn validate_content_types_part(bytes: &[u8], deadline: Instant) -> Result<(), ParseCode> {
    struct Check;
    impl BoundedXmlHandlers for Check {
        fn opentag(&mut self, tag: &XmlTag) -> Result<(), ParseCode> {
            let content_type =
                relationship_attribute(tag, "ContentType").map(javascript_to_lower_case);
            let extension = relationship_attribute(tag, "Extension").map(javascript_to_lower_case);
            let active = content_type.is_some_and(|value| {
                ["macro", "vba", "activex", "ole", "embedding"]
                    .iter()
                    .any(|word| value.contains(word))
            });
            if active || extension.as_deref() == Some("bin") {
                return Err(ParseCode::Unsupported);
            }
            Ok(())
        }
    }
    parse_bounded_xml(crate::xml::XmlInput::Bytes(bytes), &mut Check, deadline).map(|_| ())
}

/// What `validateInternalPartReference` and `resolveTarget` need from the source part of a
/// relationships part: whether its name is acceptable and which directory it is in. The
/// original scans and splits the name for every relationship; this is done once per part.
#[derive(Clone, Debug)]
pub struct SourcePart<'a> {
    name: &'a str,
    /// The name is not empty and passes `valid_part_name`.
    valid: bool,
    /// The segments of the directory the name is in; none for an empty name.
    directory: Vec<&'a str>,
}

impl<'a> SourcePart<'a> {
    /// The name the part was made from.
    pub fn name(&self) -> &'a str {
        self.name
    }

    /// The segments of the directory the name is in.
    pub fn directory(&self) -> &[&'a str] {
        &self.directory
    }

    pub fn new(name: &'a str) -> Self {
        let valid = !name.is_empty() && valid_part_name(name);
        let mut directory = Vec::new();
        if !name.is_empty() {
            directory = name.split('/').collect();
            directory.pop();
        }
        SourcePart {
            name,
            valid,
            directory,
        }
    }
}

/// `validateInternalPartReference`: may a relationship from `from_part` point at `target`?
pub fn validate_internal_part_reference(
    from_part: &str,
    target: &str,
    target_mode: Option<&str>,
) -> bool {
    validate_internal_part_reference_from(&SourcePart::new(from_part), target, target_mode)
}

/// The same for a source part prepared once with `SourcePart::new`.
pub fn validate_internal_part_reference_from(
    from_part: &SourcePart<'_>,
    target: &str,
    target_mode: Option<&str>,
) -> bool {
    if target_mode.is_some_and(|mode| javascript_to_lower_case(mode) == "external") {
        return false;
    }
    if !from_part.name.is_empty() && !from_part.valid {
        return false;
    }
    if target.is_empty() || target.starts_with('/') || target.contains('\\') || target.contains('%')
    {
        return false;
    }
    if scheme_like(target) || target.contains(':') {
        return false;
    }
    if target.chars().any(|character| {
        (character as u32) < 0x20
            || character as u32 == 0x7f
            || character == '?'
            || character == '#'
    }) {
        return false;
    }
    let mut base = from_part.directory.clone();
    for segment in target.split('/') {
        if segment.is_empty() || segment == "." {
            continue;
        }
        if segment == ".." {
            if base.is_empty() {
                return false;
            }
            base.pop();
        } else {
            base.push(segment);
        }
    }
    valid_part_name(&base.join("/"))
}
