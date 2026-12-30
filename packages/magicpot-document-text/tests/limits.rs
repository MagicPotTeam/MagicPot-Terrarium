//! The limits at their exact edges, judged by the legacy wire (`tests/data/limits-reference.json`,
//! from `tools/gen-limits-reference.mjs`): a request frame or a result frame one byte longer
//! than the legacy accepts must be refused, one shorter accepted. The frames are megabytes
//! and are built here, not stored.

use std::str::FromStr;

use magicpot_document_text::json::{self, Value};
use magicpot_document_text::wire::{self, ValidationCode};
use magicpot_document_text::Format;

const JOB_ID: &str = "0123456789abcdef0123456789abcdef";
const PDF_MAGIC: &[u8] = b"%PDF-";

mod common;

use common::{field, number};

fn requests() -> Value {
    let source = std::fs::read_to_string(concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/tests/data/limits-reference.json"
    ))
    .expect("the data file is there");
    json::parse(&source).expect("valid JSON")
}

fn request_frame(length: usize, extra: usize, spaces: usize) -> Vec<u8> {
    let mut bytes = vec![0u8; length];
    bytes[..PDF_MAGIC.len()].copy_from_slice(PDF_MAGIC);
    let base64 = common::base64(&bytes);
    let mut frame = String::new();
    frame.push('{');
    frame.push_str(&" ".repeat(spaces));
    frame.push_str(&format!(
        "\"protocol\":\"{}\",\"jobId\":\"{JOB_ID}\",\"format\":\"pdf\",\"bytes\":\"{base64}{}\"}}",
        wire::PROTOCOL,
        "A".repeat(extra)
    ));
    frame.into_bytes()
}

#[test]
fn request_frames_at_the_legacy_limits() {
    let data = requests();
    for case in field(&data, "requests")
        .and_then(Value::as_array)
        .expect("requests")
    {
        let name = field(case, "name").and_then(Value::as_str).unwrap_or("?");
        let length = number(field(case, "length").expect("length")).expect("number") as usize;
        let extra = number(field(case, "extra").expect("extra")).expect("number") as usize;
        let spaces = number(field(case, "spaces").expect("spaces")).expect("number") as usize;
        let frame_bytes =
            number(field(case, "frameBytes").expect("frameBytes")).expect("number") as usize;
        let expected = field(case, "expect")
            .and_then(Value::as_str)
            .expect("expect");
        let frame = request_frame(length, extra, spaces);
        assert_eq!(
            frame.len(),
            frame_bytes,
            "{name}: the frame is built as the legacy saw it"
        );
        let actual = match wire::parse_request_frame(&frame) {
            Ok(_) => "ok".to_string(),
            Err(ValidationCode::Limit) => "LIMIT".to_string(),
            Err(ValidationCode::Invalid) => "INVALID".to_string(),
        };
        assert_eq!(actual, expected, "{name}");
    }
}

#[test]
fn result_frames_at_the_legacy_limit() {
    let data = requests();
    for case in field(&data, "results")
        .and_then(Value::as_array)
        .expect("results")
    {
        let name = field(case, "name").and_then(Value::as_str).unwrap_or("?");
        let segments = number(field(case, "segments").expect("segments")).expect("number") as usize;
        let last_length =
            number(field(case, "lastLength").expect("lastLength")).expect("number") as usize;
        let expected = field(case, "expect")
            .and_then(Value::as_str)
            .expect("expect");
        let frame_bytes = field(case, "frameBytes")
            .and_then(number)
            .map(|bytes| bytes as usize);
        let mut list = Vec::with_capacity(segments);
        for index in 0..segments {
            let text = if index + 1 == segments {
                "a".repeat(last_length)
            } else {
                "a".to_string()
            };
            list.push(Value::Object(vec![
                ("text".to_string(), Value::String(text)),
                (
                    "locator".to_string(),
                    Value::Object(vec![
                        (
                            "kind".to_string(),
                            Value::String("docx-paragraph".to_string()),
                        ),
                        (
                            "part".to_string(),
                            Value::String("word/document.xml".to_string()),
                        ),
                        ("paragraph".to_string(), Value::Number(index as f64)),
                    ]),
                ),
            ]));
        }
        let result = Value::Object(vec![
            (
                "protocol".to_string(),
                Value::String(wire::PROTOCOL.to_string()),
            ),
            ("jobId".to_string(), Value::String(JOB_ID.to_string())),
            ("format".to_string(), Value::String("docx".to_string())),
            ("ok".to_string(), Value::Bool(true)),
            ("segments".to_string(), Value::Array(list)),
            ("truncated".to_string(), Value::Bool(false)),
            ("warnings".to_string(), Value::Array(Vec::new())),
        ]);
        let format = Format::from_str("docx").expect("format");
        let actual = match wire::serialize_result_frame(&result, JOB_ID, format) {
            Ok(frame) => {
                assert_eq!(Some(frame.len()), frame_bytes, "{name}: frame length");
                "ok".to_string()
            }
            Err(ValidationCode::Limit) => "LIMIT".to_string(),
            Err(ValidationCode::Invalid) => "INVALID".to_string(),
        };
        assert_eq!(actual, expected, "{name}");
    }
}
