//! Wire frames, ported from `documentWorkerWire.ts` and `documentSchema.ts`.
//!
//! A request frame is one line of JSON; a result frame is one line of JSON. Both are
//! canonical: fixed key order, no whitespace, and the bytes must equal what `JSON.stringify`
//! would emit for the parsed value.

use crate::json::{self, Value};
use crate::limits;
use crate::{FailureCode, Format};

pub const PROTOCOL: &str = "magicpot-document-text/v1";

/// Fixed wire budgets. These are wire budgets, not caller policy.
pub const REQUEST_DECODED_BYTES: usize = limits::INPUT_BYTES;
pub const REQUEST_BASE64_CHARS: usize = REQUEST_DECODED_BYTES.div_ceil(3) * 4;
/// JSON framing adds only a small fixed envelope around the base64 payload.
pub const REQUEST_FRAME_BYTES: usize = REQUEST_BASE64_CHARS + 512;
pub const RESULT_FRAME_BYTES: usize = 128 * 1024;

const REQUEST_WIRE_KEYS: [&str; 4] = ["protocol", "jobId", "format", "bytes"];
const FAILURE_WIRE_KEYS: [&str; 5] = ["protocol", "jobId", "ok", "format", "code"];
const SUCCESS_WIRE_KEYS: [&str; 7] = [
    "protocol",
    "jobId",
    "ok",
    "format",
    "segments",
    "truncated",
    "warnings",
];
const WARNINGS: [&str; 2] = ["output-truncated", "reading-order-unverified"];

/// Rejection of a frame or of a result object (`DocumentTextValidationCode`).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ValidationCode {
    Invalid,
    Limit,
}

const INVALID: ValidationCode = ValidationCode::Invalid;
const LIMIT: ValidationCode = ValidationCode::Limit;

/// A request that passed `parse_request_frame`.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Request {
    pub job_id: String,
    pub format: Format,
    pub bytes: Vec<u8>,
}

pub fn is_job_id(value: &str) -> bool {
    value.len() == 32
        && value
            .bytes()
            .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte))
}

fn is_protocol(value: Option<&Value>) -> bool {
    value == Some(&Value::String(PROTOCOL.to_string()))
}

fn field<'a>(fields: &'a [(String, Value)], name: &str) -> Option<&'a Value> {
    fields
        .iter()
        .find(|(key, _)| key == name)
        .map(|(_, value)| value)
}

/// The object must have exactly these keys (in any order), nothing else.
fn exact_fields<'a>(value: &'a Value, required: &[&str]) -> Option<&'a [(String, Value)]> {
    let fields = value.as_object()?;
    if fields.len() != required.len() {
        return None;
    }
    fields
        .iter()
        .all(|(name, _)| required.contains(&name.as_str()))
        .then_some(fields)
}

/// Every frame the legacy accepts is `JSON.stringify`'s writing of an object of four string
/// values (`parseDocumentTextRequestFrame` compares the frame with that writing), and none
/// of the four values can hold a quote or a backslash. So the byte counts below hold for
/// every accepted frame, and a long array or a deep tree is refused before one is built.
///
/// The frame-length limits are checked before this, as in the legacy: an oversized frame is
/// LIMIT whatever its shape. A frame of the wrong shape within the limits is INVALID here and
/// INVALID there (the legacy refuses it for its keys or for not being the canonical writing),
/// so the code is the same either way; at the process level both are exit code 2.
fn has_frame_shape(text: &[u8]) -> bool {
    let mut braces = [0usize; 2];
    let mut quotes = 0usize;
    let mut colons = 0usize;
    let mut commas = 0usize;
    for &byte in text {
        match byte {
            b'{' => braces[0] += 1,
            b'}' => braces[1] += 1,
            b'"' => quotes += 1,
            b':' => colons += 1,
            b',' => commas += 1,
            b'[' | b']' | b'\\' => return false,
            _ => {}
        }
    }
    braces == [1, 1] && quotes == 16 && colons == 4 && commas == 3
}

/// `parseDocumentTextRequestFrame`: the child's side of the request frame.
pub fn parse_request_frame(line: &[u8]) -> Result<Request, ValidationCode> {
    // parseRawJsonFrame: UTF-16 length, lone surrogates (invalid UTF-8 here), UTF-8 length,
    // then JSON.parse.
    if json::utf16_len_of_bytes(line) > REQUEST_FRAME_BYTES {
        return Err(LIMIT);
    }
    let text = std::str::from_utf8(line).map_err(|_| INVALID)?;
    if text.len() > REQUEST_FRAME_BYTES {
        return Err(LIMIT);
    }
    if !has_frame_shape(text.as_bytes()) {
        return Err(INVALID);
    }
    let parsed = json::parse(text).map_err(|_| INVALID)?;

    let fields = exact_fields(&parsed, &REQUEST_WIRE_KEYS).ok_or(INVALID)?;
    if !is_protocol(field(fields, "protocol")) {
        return Err(INVALID);
    }
    let job_id = field(fields, "jobId")
        .and_then(Value::as_str)
        .ok_or(INVALID)?;
    let format = field(fields, "format")
        .and_then(Value::as_str)
        .and_then(|value| value.parse::<Format>().ok())
        .ok_or(INVALID)?;
    let base64 = field(fields, "bytes")
        .and_then(Value::as_str)
        .ok_or(INVALID)?;

    let bytes = decode_canonical_base64(base64)?;

    // checkDocumentTextRequest
    if !is_job_id(job_id) {
        return Err(INVALID);
    }
    if bytes.len() > limits::INPUT_BYTES {
        return Err(LIMIT);
    }
    if bytes.is_empty() {
        return Err(INVALID);
    }
    let magic: &[u8] = match format {
        Format::Pdf => &[0x25, 0x50, 0x44, 0x46, 0x2d],
        _ => &[0x50, 0x4b, 0x03, 0x04],
    };
    if !bytes.starts_with(magic) {
        return Err(INVALID);
    }

    // The frame must be exactly the canonical serialization of what it parsed to.
    let mut canonical = Vec::with_capacity(line.len());
    write_request_wire(&mut canonical, job_id, format, base64);
    if canonical != line {
        return Err(INVALID);
    }
    Ok(Request {
        job_id: job_id.to_string(),
        format,
        bytes,
    })
}

fn write_request_wire(out: &mut Vec<u8>, job_id: &str, format: Format, base64: &str) {
    out.push(b'{');
    out.extend_from_slice(b"\"protocol\":");
    json::write_string(out, PROTOCOL);
    out.extend_from_slice(b",\"jobId\":");
    json::write_string(out, job_id);
    out.extend_from_slice(b",\"format\":");
    json::write_string(out, format.as_str());
    out.extend_from_slice(b",\"bytes\":");
    json::write_string(out, base64);
    out.push(b'}');
}

/// `serializeDocumentTextRequest`: the parent's side. Tests use it to build frames.
pub fn serialize_request(
    job_id: &str,
    format: Format,
    bytes: &[u8],
) -> Result<Vec<u8>, ValidationCode> {
    if !is_job_id(job_id) {
        return Err(INVALID);
    }
    if bytes.is_empty() {
        return Err(INVALID);
    }
    if bytes.len() > limits::INPUT_BYTES {
        return Err(LIMIT);
    }
    let base64 = encode_base64(bytes);
    let mut frame = Vec::new();
    write_request_wire(&mut frame, job_id, format, &base64);
    limit_frame(frame, REQUEST_FRAME_BYTES)
}

fn limit_frame(frame: Vec<u8>, limit: usize) -> Result<Vec<u8>, ValidationCode> {
    if frame.len() > limit {
        Err(LIMIT)
    } else {
        Ok(frame)
    }
}

fn encode_base64(bytes: &[u8]) -> String {
    const ALPHABET: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut out = String::with_capacity(bytes.len().div_ceil(3) * 4);
    for chunk in bytes.chunks(3) {
        let triple = u32::from(chunk[0]) << 16
            | u32::from(*chunk.get(1).unwrap_or(&0)) << 8
            | u32::from(*chunk.get(2).unwrap_or(&0));
        out.push(ALPHABET[(triple >> 18 & 0x3F) as usize] as char);
        out.push(ALPHABET[(triple >> 12 & 0x3F) as usize] as char);
        let tail = match chunk.len() {
            3 => [
                ALPHABET[(triple >> 6 & 0x3F) as usize],
                ALPHABET[(triple & 0x3F) as usize],
            ],
            2 => [ALPHABET[(triple >> 6 & 0x3F) as usize], b'='],
            _ => *b"==",
        };
        out.push(tail[0] as char);
        out.push(tail[1] as char);
    }
    out
}

/// `decodeCanonicalBase64`.
fn decode_canonical_base64(value: &str) -> Result<Vec<u8>, ValidationCode> {
    if json::utf16_len(value) > REQUEST_BASE64_CHARS {
        return Err(LIMIT);
    }
    let bytes = value.as_bytes();
    let padding = bytes.iter().rev().take_while(|&&byte| byte == b'=').count();
    let body = &bytes[..bytes.len() - padding];
    if bytes.is_empty()
        || !bytes.len().is_multiple_of(4)
        || padding > 2
        || body.is_empty()
        || !body
            .iter()
            .all(|byte| byte.is_ascii_alphanumeric() || *byte == b'+' || *byte == b'/')
    {
        return Err(INVALID);
    }
    let decoded_length = bytes.len() / 4 * 3 - padding;
    if decoded_length > REQUEST_DECODED_BYTES {
        return Err(LIMIT);
    }
    let mut decoded = Vec::with_capacity(decoded_length);
    for chunk in bytes.as_chunks::<4>().0 {
        let mut triple = 0u32;
        for (shift, byte) in [18u32, 12, 6, 0].into_iter().zip(chunk) {
            let sextet = match byte {
                b'A'..=b'Z' => u32::from(byte - b'A'),
                b'a'..=b'z' => u32::from(byte - b'a') + 26,
                b'0'..=b'9' => u32::from(byte - b'0') + 52,
                b'+' => 62,
                b'/' => 63,
                // Padding bytes contribute no bits.
                _ => 0,
            };
            triple |= sextet << shift;
        }
        decoded.push((triple >> 16) as u8);
        if chunk[2] != b'=' {
            decoded.push((triple >> 8) as u8);
        }
        if chunk[3] != b'=' {
            decoded.push(triple as u8);
        }
    }
    if decoded.len() > REQUEST_DECODED_BYTES {
        return Err(LIMIT);
    }
    if encode_base64(&decoded) != value {
        return Err(INVALID);
    }
    Ok(decoded)
}

/// The in-process failure object `{ protocol, jobId, format, ok: false, code }`.
pub fn failure_value(job_id: &str, format: Format, code: FailureCode) -> Value {
    Value::Object(vec![
        ("protocol".to_string(), Value::String(PROTOCOL.to_string())),
        ("jobId".to_string(), Value::String(job_id.to_string())),
        (
            "format".to_string(),
            Value::String(format.as_str().to_string()),
        ),
        ("ok".to_string(), Value::Bool(false)),
        ("code".to_string(), Value::String(code.as_str().to_string())),
    ])
}

/// The canonical failure frame, newline excluded. It always fits the result budget.
pub fn failure_frame(job_id: &str, format: Format, code: FailureCode) -> Vec<u8> {
    let mut out = Vec::new();
    write_failure(&mut out, job_id, format, code);
    out
}

fn write_failure(out: &mut Vec<u8>, job_id: &str, format: Format, code: FailureCode) {
    out.push(b'{');
    out.extend_from_slice(b"\"protocol\":");
    json::write_string(out, PROTOCOL);
    out.extend_from_slice(b",\"jobId\":");
    json::write_string(out, job_id);
    out.extend_from_slice(b",\"ok\":false,\"format\":");
    json::write_string(out, format.as_str());
    out.extend_from_slice(b",\"code\":");
    json::write_string(out, code.as_str());
    out.push(b'}');
}

/// `serializeDocumentTextResult`: validate the result object against the expected
/// correlation, serialize it canonically and enforce the result frame budget. A value that
/// fails validation yields its code; a success over the budget yields `LIMIT`.
pub fn serialize_result_frame(
    value: &Value,
    expected_job_id: &str,
    expected_format: Format,
) -> Result<Vec<u8>, ValidationCode> {
    check_result(value, expected_job_id, expected_format)?;
    let mut frame = Vec::new();
    if value.get("ok") == Some(&Value::Bool(false)) {
        let code = value
            .get("code")
            .and_then(Value::as_str)
            .and_then(|value| value.parse::<FailureCode>().ok())
            .ok_or(INVALID)?;
        write_failure(&mut frame, expected_job_id, expected_format, code);
    } else {
        write_canonical_success(&mut frame, value);
    }
    limit_frame(frame, RESULT_FRAME_BYTES)
}

/// `canonicalSuccess`: the validated success object in wire key order.
fn write_canonical_success(out: &mut Vec<u8>, value: &Value) {
    out.push(b'{');
    out.extend_from_slice(b"\"protocol\":");
    json::write_string(out, PROTOCOL);
    out.extend_from_slice(b",\"jobId\":");
    json::write_string(
        out,
        value
            .get("jobId")
            .and_then(Value::as_str)
            .unwrap_or_default(),
    );
    out.extend_from_slice(b",\"ok\":true,\"format\":");
    json::write_string(
        out,
        value
            .get("format")
            .and_then(Value::as_str)
            .unwrap_or_default(),
    );
    out.extend_from_slice(b",\"segments\":[");
    if let Some(segments) = value.get("segments").and_then(Value::as_array) {
        for (index, segment) in segments.iter().enumerate() {
            if index > 0 {
                out.push(b',');
            }
            out.push(b'{');
            out.extend_from_slice(b"\"text\":");
            json::write_string(
                out,
                segment
                    .get("text")
                    .and_then(Value::as_str)
                    .unwrap_or_default(),
            );
            out.extend_from_slice(b",\"locator\":");
            write_locator(out, segment.get("locator").unwrap_or(&Value::Null));
            out.push(b'}');
        }
    }
    out.extend_from_slice(b"],\"truncated\":");
    out.extend_from_slice(if value.get("truncated") == Some(&Value::Bool(true)) {
        b"true"
    } else {
        b"false"
    });
    out.extend_from_slice(b",\"warnings\":[");
    if let Some(warnings) = value.get("warnings").and_then(Value::as_array) {
        for (index, warning) in warnings.iter().enumerate() {
            if index > 0 {
                out.push(b',');
            }
            json::write_value(out, warning);
        }
    }
    out.extend_from_slice(b"]}");
}

/// `canonicalLocator`: locator keys in the order the wire fixes for each kind.
fn write_locator(out: &mut Vec<u8>, locator: &Value) {
    let kind = locator
        .get("kind")
        .and_then(Value::as_str)
        .unwrap_or_default();
    let keys: [&str; 5] = match kind {
        "pdf-item" => ["kind", "page", "item", "", ""],
        "docx-paragraph" => ["kind", "part", "paragraph", "", ""],
        "docx-table-cell" => ["kind", "part", "table", "row", "column"],
        "xlsx-cell" => ["kind", "sheet", "cell", "", ""],
        _ => ["kind", "slide", "shape", "paragraph", ""],
    };
    out.push(b'{');
    for (index, key) in keys.into_iter().filter(|key| !key.is_empty()).enumerate() {
        if index > 0 {
            out.push(b',');
        }
        json::write_string(out, key);
        out.push(b':');
        json::write_value(out, locator.get(key).unwrap_or(&Value::Null));
    }
    out.push(b'}');
}

/// `checkDocumentTextResult`: `detachResult` budgets, the zod result schema and the
/// parent-owned correlation. A failure object passes too; the caller looks at `ok`.
pub fn check_result(
    value: &Value,
    expected_job_id: &str,
    expected_format: Format,
) -> Result<(), ValidationCode> {
    if !is_job_id(expected_job_id) {
        return Err(INVALID);
    }
    let detached = detach(value)?;
    let fields = detached.as_object().ok_or(INVALID)?;
    match detached.get("ok") {
        Some(Value::Bool(false)) => {
            if exact_fields(&detached, &FAILURE_WIRE_KEYS).is_none()
                || !is_protocol(field(fields, "protocol"))
                || !field(fields, "jobId")
                    .and_then(Value::as_str)
                    .is_some_and(is_job_id)
                || field(fields, "format").and_then(Value::as_str) != Some(expected_format.as_str())
                || field(fields, "code")
                    .and_then(Value::as_str)
                    .and_then(|value| value.parse::<FailureCode>().ok())
                    .is_none()
            {
                return Err(INVALID);
            }
        }
        Some(Value::Bool(true)) => check_success_shape(&detached, expected_format)?,
        _ => return Err(INVALID),
    }
    if detached.get("jobId").and_then(Value::as_str) != Some(expected_job_id) {
        return Err(INVALID);
    }
    Ok(())
}

/// The success half of the zod schema plus its `refine`.
fn check_success_shape(value: &Value, format: Format) -> Result<(), ValidationCode> {
    if exact_fields(value, &SUCCESS_WIRE_KEYS).is_none()
        || !is_protocol(value.get("protocol"))
        || !value
            .get("jobId")
            .and_then(Value::as_str)
            .is_some_and(is_job_id)
        || value.get("format").and_then(Value::as_str) != Some(format.as_str())
        || value.get("truncated").and_then(Value::as_bool).is_none()
    {
        return Err(INVALID);
    }
    let segments = value
        .get("segments")
        .and_then(Value::as_array)
        .filter(|segments| (1..=limits::SEGMENTS).contains(&segments.len()))
        .ok_or(INVALID)?;
    for segment in segments {
        if exact_fields(segment, &["text", "locator"]).is_none() {
            return Err(INVALID);
        }
        let text = segment.get("text").and_then(Value::as_str).ok_or(INVALID)?;
        let text_units = json::utf16_len(text);
        if text_units == 0 || text_units > limits::ENVELOPE_UNITS {
            return Err(INVALID);
        }
        check_locator(segment.get("locator").ok_or(INVALID)?, format)?;
    }
    let warnings = value
        .get("warnings")
        .and_then(Value::as_array)
        .filter(|warnings| warnings.len() <= 2)
        .ok_or(INVALID)?;
    let mut names: Vec<&str> = Vec::new();
    for warning in warnings {
        let name = warning
            .as_str()
            .filter(|name| WARNINGS.contains(name))
            .ok_or(INVALID)?;
        if names.contains(&name) {
            return Err(INVALID);
        }
        names.push(name);
    }
    let truncated = value.get("truncated").and_then(Value::as_bool) == Some(true);
    if truncated != names.contains(&"output-truncated") {
        return Err(INVALID);
    }
    Ok(())
}

/// The `locatorSchema` discriminated union together with the format refinement.
fn check_locator(locator: &Value, format: Format) -> Result<(), ValidationCode> {
    let kind = locator.get("kind").and_then(Value::as_str).ok_or(INVALID)?;
    let max = limits::XML_ELEMENTS - 1;
    match (format, kind) {
        (Format::Pdf, "pdf-item") => {
            exact_fields(locator, &["kind", "page", "item"]).ok_or(INVALID)?;
            check_index(locator, "page", 1, limits::PDF_PAGES)?;
            check_index(locator, "item", 0, limits::PDF_ITEMS - 1)
        }
        (Format::Docx, "docx-paragraph") => {
            exact_fields(locator, &["kind", "part", "paragraph"]).ok_or(INVALID)?;
            check_part(locator)?;
            check_index(locator, "paragraph", 0, max)
        }
        (Format::Docx, "docx-table-cell") => {
            exact_fields(locator, &["kind", "part", "table", "row", "column"]).ok_or(INVALID)?;
            check_part(locator)?;
            check_index(locator, "table", 0, max)?;
            check_index(locator, "row", 0, max)?;
            check_index(locator, "column", 0, max)
        }
        (Format::Xlsx, "xlsx-cell") => {
            exact_fields(locator, &["kind", "sheet", "cell"]).ok_or(INVALID)?;
            check_index(locator, "sheet", 1, limits::ZIP_ENTRIES)?;
            check_cell(locator.get("cell").and_then(Value::as_str).ok_or(INVALID)?)
        }
        (Format::Pptx, "pptx-shape") => {
            exact_fields(locator, &["kind", "slide", "shape", "paragraph"]).ok_or(INVALID)?;
            check_index(locator, "slide", 1, limits::ZIP_ENTRIES)?;
            check_index(locator, "shape", 0, max)?;
            check_index(locator, "paragraph", 0, max)
        }
        _ => Err(INVALID),
    }
}

fn check_part(locator: &Value) -> Result<(), ValidationCode> {
    if locator.get("part").and_then(Value::as_str) != Some("word/document.xml") {
        return Err(INVALID);
    }
    Ok(())
}

/// `z.number().int().min(low).max(high)`, inclusive on both ends.
fn check_index(locator: &Value, key: &str, low: usize, high: usize) -> Result<(), ValidationCode> {
    let Some(Value::Number(number)) = locator.get(key) else {
        return Err(INVALID);
    };
    if !number.is_finite() || number.fract() != 0.0 || *number < low as f64 || *number > high as f64
    {
        return Err(INVALID);
    }
    Ok(())
}

/// The `excelCell` schema: `^[A-Z]{1,3}[1-9][0-9]{0,6}$`, length 2..=10, column <= 16384,
/// row <= 1048576.
fn check_cell(cell: &str) -> Result<(), ValidationCode> {
    let Some(split) = cell.find(|ch: char| ch.is_ascii_digit()) else {
        return Err(INVALID);
    };
    let (column, row) = cell.split_at(split);
    if !(2..=10).contains(&json::utf16_len(cell))
        || column.is_empty()
        || column.len() > 3
        || !column.bytes().all(|byte| byte.is_ascii_uppercase())
        || row.len() > 7
        || row.starts_with('0')
        || !row.bytes().all(|byte| byte.is_ascii_digit())
    {
        return Err(INVALID);
    }
    let column_number = column
        .bytes()
        .fold(0u32, |value, byte| value * 26 + u32::from(byte - 64));
    let row_number: u64 = row.parse().map_err(|_| INVALID)?;
    if column_number > 16384 || row_number > 1_048_576 {
        return Err(INVALID);
    }
    Ok(())
}

const FORBIDDEN_KEYS: [&str; 4] = ["__proto__", "prototype", "constructor", "toJSON"];
const MAX_VISITED_VALUES: usize = 8192;
const MAX_DEPTH: usize = 8;
const MAX_OBJECT_KEYS: usize = 16;

/// `detachResult`: walks the result and copies it while enforcing the envelope budgets.
fn detach(value: &Value) -> Result<Value, ValidationCode> {
    let mut budget = Budget {
        values: 0,
        units: 0,
    };
    let detached = visit(value, 0, &mut budget)?;
    let mut measured = Vec::new();
    json::write_value(&mut measured, &detached);
    if measured.len() > limits::ENVELOPE_UNITS {
        return Err(LIMIT);
    }
    Ok(detached)
}

struct Budget {
    values: usize,
    units: usize,
}

fn visit(item: &Value, depth: usize, budget: &mut Budget) -> Result<Value, ValidationCode> {
    budget.values += 1;
    if budget.values > MAX_VISITED_VALUES || depth > MAX_DEPTH {
        return Err(LIMIT);
    }
    match item {
        Value::String(text) => {
            charge_units(budget, json::utf16_len(text))?;
            Ok(item.clone())
        }
        Value::Null | Value::Bool(_) => Ok(item.clone()),
        Value::Number(number) if number.is_finite() => Ok(item.clone()),
        Value::Array(items) => {
            if items.len() > limits::SEGMENTS {
                return Err(LIMIT);
            }
            let mut copy = Vec::with_capacity(items.len());
            for (index, entry) in items.iter().enumerate() {
                // Array index names count towards the unit budget like object keys do.
                charge_units(budget, index.to_string().len())?;
                copy.push(visit(entry, depth + 1, budget)?);
            }
            Ok(Value::Array(copy))
        }
        Value::Object(fields) => {
            if fields.len() > MAX_OBJECT_KEYS {
                return Err(INVALID);
            }
            let mut copy = Vec::with_capacity(fields.len());
            for (name, entry) in fields {
                if FORBIDDEN_KEYS.contains(&name.as_str()) {
                    return Err(INVALID);
                }
                charge_units(budget, json::utf16_len(name))?;
                copy.push((name.clone(), visit(entry, depth + 1, budget)?));
            }
            Ok(Value::Object(copy))
        }
        Value::Number(_) => Err(INVALID),
    }
}

fn charge_units(budget: &mut Budget, units: usize) -> Result<(), ValidationCode> {
    budget.units += units;
    if budget.units > limits::ENVELOPE_UNITS {
        Err(LIMIT)
    } else {
        Ok(())
    }
}
