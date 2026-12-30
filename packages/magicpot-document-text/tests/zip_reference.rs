//! The ZIP reader against the legacy reader: every package of `tests/data/zip-reference.json`
//! (tools/gen-zip-reference.mjs) is opened by the Rust reader with the same format, the same
//! parts are read, and the outcome must be what the legacy TypeScript reader produced.

mod common;

use std::time::{Duration, Instant};

use common::unbase64;
use magicpot_document_text::json::{self, Value};
use magicpot_document_text::zip::{ZipFormat, ZipReader};

fn far_deadline() -> Instant {
    Instant::now() + Duration::from_secs(60)
}

fn strings(value: &Value) -> Vec<&str> {
    value
        .as_array()
        .expect("array")
        .iter()
        .map(|item| item.as_str().expect("string"))
        .collect()
}

fn replay(case: &Value) {
    let name = case.get("name").and_then(Value::as_str).expect("name");
    let zip = unbase64(case.get("zip").and_then(Value::as_str).expect("zip"));
    let format = case
        .get("format")
        .and_then(Value::as_str)
        .expect("format")
        .parse::<ZipFormat>()
        .expect("format");
    let reads = case
        .get("read")
        .map(|reads| strings(reads))
        .unwrap_or_default();
    let expect = case.get("expect").expect("expect");

    let mut reader = match ZipReader::new(zip, format, far_deadline()) {
        Err(code) => {
            assert_eq!(
                expect.get("error").and_then(Value::as_str),
                Some(code.as_str()),
                "{name}: constructor"
            );
            return;
        }
        Ok(reader) => reader,
    };
    assert!(
        expect.get("error").is_none(),
        "{name}: constructor should not throw"
    );
    let entries: Vec<&str> = reader
        .entries()
        .iter()
        .map(|entry| entry.name.as_str())
        .collect();
    assert_eq!(
        entries,
        strings(expect.get("entries").expect("entries")),
        "{name}: entries"
    );
    let expected_reads = expect.get("reads").expect("reads");
    for part in &reads {
        let actual = match reader.read_allowed_part(part) {
            Ok(bytes) => {
                let mut hasher = crc32fast::Hasher::new();
                hasher.update(&bytes);
                format!("ok:{}:{}", bytes.len(), hasher.finalize())
            }
            Err(code) => code.as_str().to_string(),
        };
        assert_eq!(
            Some(actual.as_str()),
            expected_reads.get(part).and_then(Value::as_str),
            "{name}: read {part}"
        );
    }
    if name == "read-two-parts-then-close" {
        reader.close();
        let after_close = reader
            .read_allowed_part("[Content_Types].xml")
            .map(|_| ())
            .unwrap_err();
        assert_eq!(
            Some(after_close.as_str()),
            expected_reads.get("afterClose").and_then(Value::as_str),
            "{name}: after close"
        );
    }
}

#[test]
fn every_package_behaves_like_the_legacy_reader() {
    let data = include_str!("data/zip-reference.json");
    let cases = json::parse(data).expect("json");
    let cases = cases.as_array().expect("array of cases");
    assert_eq!(cases.len(), 161);
    for case in cases {
        replay(case);
    }
}
