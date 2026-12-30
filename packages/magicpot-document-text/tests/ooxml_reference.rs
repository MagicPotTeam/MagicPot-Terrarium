//! Every package of `tests/data/ooxml-reference.json` (what the LEGACY child answers, generated
//! by `tools/gen-ooxml-reference.mjs`) goes through the whole port: request frame, extraction,
//! result frame, compared byte for byte. All mismatches are reported, not just the first.

use std::time::{Duration, Instant};

use magicpot_document_text::extract;
use magicpot_document_text::json::{self, Value};
use magicpot_document_text::wire;
use magicpot_document_text::Format;

mod common;

use common::{decode_compressed, expand_compressed_bytes, field};

const JOB_ID: &str = "0123456789abcdef0123456789abcdef";

#[test]
fn every_package_answers_like_the_legacy_child() {
    let source = std::fs::read_to_string(concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/tests/data/ooxml-reference.json"
    ))
    .expect("the data file is there");
    let cases = json::parse(&source).expect("valid JSON");
    let cases = cases.as_array().expect("an array of cases");
    let deadline = Instant::now() + Duration::from_secs(120);
    let mut mismatches = Vec::new();
    let mut tally: Vec<(String, usize)> = Vec::new();
    for case in cases {
        let name = field(case, "name")
            .and_then(Value::as_str)
            .unwrap_or("?")
            .to_string();
        let format: Format = field(case, "format")
            .and_then(Value::as_str)
            .unwrap_or("?")
            .parse()
            .expect("a format");
        let zip = expand_compressed_bytes(field(case, "zip").expect("zip"));
        let expected = match decode_compressed(field(case, "frame").expect("frame")) {
            Value::String(frame) => frame,
            _ => panic!("the frame is a string"),
        };
        assert!(
            !expected.starts_with("THROWS"),
            "{name}: the legacy threw {expected}"
        );
        let request_frame =
            wire::serialize_request(JOB_ID, format, &zip).expect("the request is valid");
        let request = wire::parse_request_frame(&request_frame).expect("the request frame parses");
        let result = extract::extract(&request, deadline);
        let actual = match wire::serialize_result_frame(&result, JOB_ID, format) {
            Ok(frame) => String::from_utf8(frame).expect("UTF-8"),
            Err(code) => format!("SERIALIZATION FAILED: {code:?}"),
        };
        let category = |frame: &str| match json::parse(frame) {
            Ok(value) => match field(&value, "ok").and_then(|ok| ok.as_bool()) {
                Some(false) => field(&value, "code")
                    .and_then(Value::as_str)
                    .unwrap_or("?")
                    .to_string(),
                _ => {
                    let truncated =
                        field(&value, "truncated").and_then(|t| t.as_bool()) == Some(true);
                    let segments = field(&value, "segments")
                        .and_then(Value::as_array)
                        .map(<[Value]>::len)
                        .unwrap_or(0);
                    format!("ok{segments}{}", if truncated { " truncated" } else { "" })
                }
            },
            Err(_) => "unparseable".to_string(),
        };
        let key = format!("{} {}", format.as_str(), category(&expected));
        match tally.iter_mut().find(|(k, _)| *k == key) {
            Some((_, count)) => *count += 1,
            None => tally.push((key, 1)),
        }
        if actual != expected {
            let show = |frame: &str| frame.chars().take(300).collect::<String>();
            mismatches.push(format!(
                "{name}: expected {} {}, got {}\n--- expected ---\n{}\n--- actual ---\n{}",
                category(&expected),
                expected.len(),
                category(&actual),
                show(&expected),
                show(&actual)
            ));
        }
    }
    let mut summary: Vec<String> = tally
        .into_iter()
        .map(|(key, count)| format!("{key}: {count}"))
        .collect();
    summary.sort();
    eprintln!("{}", summary.join(", "));
    if !mismatches.is_empty() {
        panic!(
            "{} packages differ:\n\n{}",
            mismatches.len(),
            mismatches.join("\n\n")
        );
    }
}
