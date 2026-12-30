//! The wire layer against the legacy wire functions: every frame and result of
//! `tests/data/wire-reference.json` (tools/gen-wire-reference.mjs) goes through the Rust
//! parser and serializer and must come out as it did in the legacy TypeScript.

use magicpot_document_text::json::{self, Value};
use magicpot_document_text::wire::{self, ValidationCode};
use magicpot_document_text::Format;

mod common;

use common::decode_tree;

fn string<'a>(value: &'a Value, key: &str) -> &'a str {
    value
        .get(key)
        .and_then(Value::as_str)
        .expect("string field")
}

fn code(value: &Value, key: &str) -> ValidationCode {
    match string(value, key) {
        "INVALID" => ValidationCode::Invalid,
        "LIMIT" => ValidationCode::Limit,
        other => panic!("unknown code {other}"),
    }
}

#[test]
fn every_request_frame_parses_like_the_legacy_parser() {
    let data = include_str!("data/wire-reference.json");
    let reference = decode_tree(&json::parse(data).expect("json"));
    let requests = reference
        .get("requests")
        .and_then(Value::as_array)
        .expect("requests");
    assert_eq!(requests.len(), 122);
    for item in requests {
        let frame = string(item, "frame");
        let expect = item.get("expect").expect("expect");
        let actual = match wire::parse_request_frame(frame.as_bytes()) {
            Ok(request) => format!(
                "ok:{}:{}:{}",
                request.job_id,
                request.format.as_str(),
                request.bytes.len()
            ),
            Err(ValidationCode::Invalid) => "INVALID".to_string(),
            Err(ValidationCode::Limit) => "LIMIT".to_string(),
        };
        let expected = if expect.get("ok") == Some(&Value::Bool(true)) {
            format!(
                "ok:{}:{}:{}",
                string(expect, "jobId"),
                string(expect, "format"),
                match expect.get("bytesLength") {
                    Some(Value::Number(number)) => *number as usize,
                    _ => panic!("bytesLength"),
                }
            )
        } else {
            string(expect, "code").to_string()
        };
        assert_eq!(actual, expected, "{frame:.120}");
    }
}

/// The parent's `parseDocumentTextResultFrame`: any validation failure is INVALID there.
fn parse_like_parent(frame: &str, job_id: &str, format: Format) -> Result<(), ValidationCode> {
    // parseRawJsonFrame measures the frame first.
    if json::utf16_len(frame) > wire::RESULT_FRAME_BYTES || frame.len() > wire::RESULT_FRAME_BYTES {
        return Err(ValidationCode::Limit);
    }
    let value = json::parse(frame).map_err(|_| ValidationCode::Invalid)?;
    if wire::check_result(&value, job_id, format).is_err() {
        return Err(ValidationCode::Invalid);
    }
    match wire::serialize_result_frame(&value, job_id, format) {
        Ok(canonical) if canonical == frame.as_bytes() => Ok(()),
        _ => Err(ValidationCode::Invalid),
    }
}

#[test]
fn every_result_serializes_and_parses_like_the_legacy_wire() {
    let data = include_str!("data/wire-reference.json");
    let reference = decode_tree(&json::parse(data).expect("json"));
    let results = reference
        .get("results")
        .and_then(Value::as_array)
        .expect("results");
    assert_eq!(results.len(), 117);
    for item in results {
        let text = string(item, "value");
        let job_id = string(item, "jobId");
        let format = string(item, "format").parse::<Format>().expect("format");
        let value = json::parse(text).expect("value is JSON");

        let serialize = item.get("serialize").expect("serialize");
        match wire::serialize_result_frame(&value, job_id, format) {
            Ok(frame) => {
                assert_eq!(serialize.get("ok"), Some(&Value::Bool(true)), "{text:.120}");
                assert_eq!(
                    String::from_utf8(frame).expect("utf-8"),
                    string(serialize, "frame"),
                    "{text:.120}"
                );
            }
            Err(actual) => {
                assert_eq!(
                    serialize.get("ok"),
                    Some(&Value::Bool(false)),
                    "{text:.120}"
                );
                assert_eq!(actual, code(serialize, "code"), "{text:.120}");
            }
        }

        let parse = item.get("parse").expect("parse");
        let actual = match parse_like_parent(text, job_id, format) {
            Ok(()) => "ok".to_string(),
            Err(ValidationCode::Invalid) => "INVALID".to_string(),
            Err(ValidationCode::Limit) => "LIMIT".to_string(),
        };
        let expected = if parse.get("ok") == Some(&Value::Bool(true)) {
            "ok".to_string()
        } else {
            string(parse, "code").to_string()
        };
        assert_eq!(actual, expected, "{text:.120}");
    }
}
