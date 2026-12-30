//! Wire frames: the request-parsing and result-serializing cases of `documentWorkerWire.test.ts`,
//! ported. The JavaScript-only cases (proxies, getters, raw objects) have no counterpart.

use magicpot_document_text::json::{self, Value};
use magicpot_document_text::wire::{
    self, ValidationCode, PROTOCOL, REQUEST_BASE64_CHARS, REQUEST_DECODED_BYTES,
    REQUEST_FRAME_BYTES, RESULT_FRAME_BYTES,
};
use magicpot_document_text::{FailureCode, Format};

const JOB_ID: &str = "0123456789abcdef0123456789abcdef";
const OTHER_JOB_ID: &str = "fedcba9876543210fedcba9876543210";
const INVALID: ValidationCode = ValidationCode::Invalid;
const LIMIT: ValidationCode = ValidationCode::Limit;

fn synthetic_bytes(format: Format, length: usize) -> Vec<u8> {
    let mut bytes = vec![0u8; length];
    let magic: &[u8] = match format {
        Format::Pdf => &[0x25, 0x50, 0x44, 0x46, 0x2d],
        _ => &[0x50, 0x4b, 0x03, 0x04],
    };
    bytes[..magic.len()].copy_from_slice(magic);
    for (index, byte) in bytes.iter_mut().enumerate().skip(5) {
        *byte = (index & 0xff) as u8;
    }
    bytes
}

fn base64(bytes: &[u8]) -> String {
    const ALPHABET: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut out = String::new();
    for chunk in bytes.chunks(3) {
        let triple = u32::from(chunk[0]) << 16
            | u32::from(*chunk.get(1).unwrap_or(&0)) << 8
            | u32::from(*chunk.get(2).unwrap_or(&0));
        out.push(ALPHABET[(triple >> 18 & 0x3F) as usize] as char);
        out.push(ALPHABET[(triple >> 12 & 0x3F) as usize] as char);
        out.push(if chunk.len() > 1 {
            ALPHABET[(triple >> 6 & 0x3F) as usize] as char
        } else {
            '='
        });
        out.push(if chunk.len() > 2 {
            ALPHABET[(triple & 0x3F) as usize] as char
        } else {
            '='
        });
    }
    out
}

fn frame_with(bytes_value: &str) -> String {
    format!(
        "{{\"protocol\":\"{PROTOCOL}\",\"jobId\":\"{JOB_ID}\",\"format\":\"pdf\",\"bytes\":{bytes_value}}}"
    )
}

fn parse(text: &str) -> Result<wire::Request, ValidationCode> {
    wire::parse_request_frame(text.as_bytes())
}

fn success(text: &str, format: Format) -> Value {
    let locator = match format {
        Format::Pdf => Value::Object(vec![
            ("kind".into(), Value::String("pdf-item".into())),
            ("page".into(), Value::Number(1.0)),
            ("item".into(), Value::Number(0.0)),
        ]),
        Format::Docx => Value::Object(vec![
            ("kind".into(), Value::String("docx-paragraph".into())),
            ("part".into(), Value::String("word/document.xml".into())),
            ("paragraph".into(), Value::Number(0.0)),
        ]),
        Format::Xlsx => Value::Object(vec![
            ("kind".into(), Value::String("xlsx-cell".into())),
            ("sheet".into(), Value::Number(1.0)),
            ("cell".into(), Value::String("A1".into())),
        ]),
        Format::Pptx => Value::Object(vec![
            ("kind".into(), Value::String("pptx-shape".into())),
            ("slide".into(), Value::Number(1.0)),
            ("shape".into(), Value::Number(0.0)),
            ("paragraph".into(), Value::Number(0.0)),
        ]),
    };
    Value::Object(vec![
        ("protocol".into(), Value::String(PROTOCOL.into())),
        ("jobId".into(), Value::String(JOB_ID.into())),
        ("ok".into(), Value::Bool(true)),
        ("format".into(), Value::String(format.as_str().into())),
        (
            "segments".into(),
            Value::Array(vec![Value::Object(vec![
                ("text".into(), Value::String(text.into())),
                ("locator".into(), locator),
            ])]),
        ),
        ("truncated".into(), Value::Bool(false)),
        ("warnings".into(), Value::Array(vec![])),
    ])
}

fn failure(job_id: &str, format: Format, code: FailureCode) -> Value {
    wire::failure_value(job_id, format, code)
}

fn serialize(value: &Value, job_id: &str, format: Format) -> Result<String, ValidationCode> {
    wire::serialize_result_frame(value, job_id, format)
        .map(|frame| String::from_utf8(frame).expect("utf-8"))
}

/// The parent's `parseDocumentTextResultFrame`: parse, validate, and require the frame to be
/// the canonical serialization of what it parsed to.
fn parse_result(frame: &str, job_id: &str, format: Format) -> Result<(), ValidationCode> {
    let value = json::parse(frame).map_err(|_| INVALID)?;
    wire::check_result(&value, job_id, format)?;
    let canonical = wire::serialize_result_frame(&value, job_id, format)?;
    if canonical != frame.as_bytes() {
        return Err(INVALID);
    }
    Ok(())
}

#[test]
fn round_trips_all_four_formats_with_synthetic_magic_bytes() {
    for format in Format::ALL {
        let bytes = synthetic_bytes(format, 16);
        let frame = wire::serialize_request(JOB_ID, format, &bytes).expect("frame");
        let parsed = parse(std::str::from_utf8(&frame).expect("utf-8")).expect("parse");
        assert_eq!((parsed.job_id.as_str(), parsed.format), (JOB_ID, format));
        assert_eq!(parsed.bytes, bytes);
    }
}

#[test]
fn accepts_the_maximum_payload_and_enforces_decoded_and_frame_budgets() {
    let bytes = synthetic_bytes(Format::Pdf, REQUEST_DECODED_BYTES);
    let frame = wire::serialize_request(JOB_ID, Format::Pdf, &bytes).expect("frame");
    assert!(frame.len() <= REQUEST_FRAME_BYTES);
    assert!(frame.ends_with(b"\"}"));
    let parsed = parse(std::str::from_utf8(&frame).expect("utf-8")).expect("parse");
    assert_eq!(parsed.bytes.len(), REQUEST_DECODED_BYTES);

    let too_large = synthetic_bytes(Format::Pdf, REQUEST_DECODED_BYTES + 1);
    assert_eq!(
        wire::serialize_request(JOB_ID, Format::Pdf, &too_large)
            .map(|_| ())
            .unwrap_err(),
        LIMIT
    );
    let mut oversized = String::from("{\"protocol\":\"");
    oversized.push_str(PROTOCOL);
    oversized.push_str("\",\"jobId\":\"");
    oversized.push_str(JOB_ID);
    oversized.push_str("\",\"format\":\"pdf\",\"bytes\":\"");
    // ceil((8 MiB + 1) / 3) * 4 base64 characters of the all-'A' kind: only the length matters.
    oversized.push_str(&"A".repeat(REQUEST_BASE64_CHARS + 4));
    oversized.push_str("\"}");
    assert_eq!(parse(&oversized).map(|_| ()).unwrap_err(), LIMIT);

    assert_eq!(REQUEST_BASE64_CHARS, REQUEST_DECODED_BYTES.div_ceil(3) * 4);
}

#[test]
fn rejects_noncanonical_alphabet_padding_nul_newline_and_trailing_base64() {
    let valid = base64(&synthetic_bytes(Format::Pdf, 16));
    assert_eq!(valid, "JVBERi0FBgcICQoLDA0ODw==");
    for bad in [
        valid[..valid.len() - 1].to_string(),
        format!("{}$", &valid[..valid.len() - 1]),
        format!("{valid}\u{0}"),
        format!("{valid}\n"),
        format!("{valid}A"),
        "JVBERi0zNDU2Nzg-".to_string(),   // url-safe alphabet
        "JVBERi0zNDU2Nzg===".to_string(), // three padding characters
        "JVBERi0zNDU2Nzg==A".to_string(), // padding in the middle
        format!("{}x==", &valid[..valid.len() - 3]), // decodes to the same bytes, not their canonical encoding
    ] {
        assert_eq!(
            parse(&frame_with(&format!("\"{bad}\"")))
                .map(|_| ())
                .unwrap_err(),
            INVALID,
            "{bad:?}"
        );
    }
}

#[test]
fn rejects_duplicate_keys_whitespace_reordered_keys_escaped_keys_and_trailing_input() {
    let frame = String::from_utf8(
        wire::serialize_request(JOB_ID, Format::Pdf, &synthetic_bytes(Format::Pdf, 16))
            .expect("frame"),
    )
    .expect("utf-8");
    assert_eq!(
        parse(&format!("{frame}\n")).map(|_| ()).unwrap_err(),
        INVALID
    );
    assert_eq!(
        parse(&frame.replace('{', "{ ")).map(|_| ()).unwrap_err(),
        INVALID
    );
    let reordered = format!(
        "{{\"jobId\":\"{JOB_ID}\",\"protocol\":\"{PROTOCOL}\",\"format\":\"pdf\",\"bytes\":\"{}\"}}",
        base64(&synthetic_bytes(Format::Pdf, 16))
    );
    assert_eq!(parse(&reordered).map(|_| ()).unwrap_err(), INVALID);
    assert_eq!(
        parse(&frame.replace("\"protocol\"", "\\u0070rotocol"))
            .map(|_| ())
            .unwrap_err(),
        INVALID
    );
    let duplicate = frame.replace("\"bytes\":", "\"bytes\":\"JVBERi0zNDU2Nzg5\",\"bytes\":");
    assert_eq!(parse(&duplicate).map(|_| ()).unwrap_err(), INVALID);
    assert_eq!(parse("{}").map(|_| ()).unwrap_err(), INVALID);
    assert_eq!(parse("null").map(|_| ()).unwrap_err(), INVALID);
    assert_eq!(parse("[]").map(|_| ()).unwrap_err(), INVALID);
    assert_eq!(parse("").map(|_| ()).unwrap_err(), INVALID);
}

#[test]
fn rejects_unsupported_authority_like_keys_protocol_values_and_newline_bearing_job_ids() {
    let bytes = base64(&synthetic_bytes(Format::Pdf, 16));
    for key in ["path", "args", "password", "grantPolicy", "filename"] {
        let frame = format!(
            "{{\"protocol\":\"{PROTOCOL}\",\"jobId\":\"{JOB_ID}\",\"format\":\"pdf\",\"bytes\":\"{bytes}\",\"{key}\":\"secret\"}}"
        );
        assert_eq!(parse(&frame).map(|_| ()).unwrap_err(), INVALID, "{key}");
    }
    let other_protocol = frame_with(&format!("\"{bytes}\"")).replace(PROTOCOL, "other/v1");
    assert_eq!(parse(&other_protocol).map(|_| ()).unwrap_err(), INVALID);
    let newline_job =
        frame_with(&format!("\"{bytes}\"")).replace(JOB_ID, &format!("{}\\n", &JOB_ID[..31]));
    assert_eq!(parse(&newline_job).map(|_| ()).unwrap_err(), INVALID);
    let lone_surrogate =
        frame_with(&format!("\"{bytes}\"")).replace(JOB_ID, &format!("{}\\ud800", &JOB_ID[..30]));
    assert_eq!(parse(&lone_surrogate).map(|_| ()).unwrap_err(), INVALID);
    let raw_lone_surrogate =
        frame_with(&format!("\"{bytes}\"")).replace(JOB_ID, &format!("{}\u{FFFD}", &JOB_ID[..31]));
    assert_eq!(parse(&raw_lone_surrogate).map(|_| ()).unwrap_err(), INVALID);
}

#[test]
fn rejects_invalid_bytes_and_overlong_frames_with_the_right_code() {
    let frame = wire::serialize_request(JOB_ID, Format::Pdf, &synthetic_bytes(Format::Pdf, 16))
        .expect("frame");
    let mut invalid_utf8 = frame.clone();
    invalid_utf8.extend_from_slice(&[0xff]);
    invalid_utf8.push(b'\n');
    assert_eq!(
        wire::parse_request_frame(&invalid_utf8[..invalid_utf8.len() - 1])
            .map(|_| ())
            .unwrap_err(),
        INVALID
    );
    let long = vec![b' '; REQUEST_FRAME_BYTES + 1];
    assert_eq!(
        wire::parse_request_frame(&long).map(|_| ()).unwrap_err(),
        LIMIT
    );
    let at_limit = vec![b' '; REQUEST_FRAME_BYTES];
    assert_eq!(
        wire::parse_request_frame(&at_limit)
            .map(|_| ())
            .unwrap_err(),
        INVALID
    );
}

#[test]
fn serializes_a_canonical_success_result_with_exact_correlation() {
    let expected = format!(
        "{{\"protocol\":\"{PROTOCOL}\",\"jobId\":\"{JOB_ID}\",\"ok\":true,\"format\":\"pdf\",\"segments\":[{{\"text\":\"worker text\",\"locator\":{{\"kind\":\"pdf-item\",\"page\":1,\"item\":0}}}}],\"truncated\":false,\"warnings\":[]}}"
    );
    let frame =
        serialize(&success("worker text", Format::Pdf), JOB_ID, Format::Pdf).expect("frame");
    assert_eq!(frame, expected);
    parse_result(&frame, JOB_ID, Format::Pdf).expect("parent accepts");
    assert_eq!(
        parse_result(&frame, OTHER_JOB_ID, Format::Pdf)
            .map(|_| ())
            .unwrap_err(),
        INVALID
    );
    assert_eq!(
        parse_result(&frame, JOB_ID, Format::Docx)
            .map(|_| ())
            .unwrap_err(),
        INVALID
    );
    for format in Format::ALL {
        let frame = serialize(&success("t", format), JOB_ID, format).expect("frame");
        parse_result(&frame, JOB_ID, format).expect("parent accepts");
    }
}

#[test]
fn measures_generated_escaped_json_at_the_exact_frame_boundary() {
    let escaped_prefix = "\"\\\n";
    let prefix_frame =
        serialize(&success(escaped_prefix, Format::Pdf), JOB_ID, Format::Pdf).expect("frame");
    let remaining = RESULT_FRAME_BYTES - prefix_frame.len();
    assert!(remaining > 0);
    let text = format!("{escaped_prefix}{}", "a".repeat(remaining));
    let frame = serialize(&success(&text, Format::Pdf), JOB_ID, Format::Pdf).expect("frame");
    assert_eq!(frame.len(), RESULT_FRAME_BYTES);
    parse_result(&frame, JOB_ID, Format::Pdf).expect("parent accepts");
    let over = format!("{text}a");
    assert_eq!(
        serialize(&success(&over, Format::Pdf), JOB_ID, Format::Pdf)
            .map(|_| ())
            .unwrap_err(),
        LIMIT
    );
    assert_eq!(
        parse_result(&format!("{frame}a"), JOB_ID, Format::Pdf)
            .map(|_| ())
            .unwrap_err(),
        INVALID
    );
}

#[test]
fn requires_format_on_every_failure_and_binds_failure_format_to_expected_correlation() {
    let frame = serialize(
        &failure(JOB_ID, Format::Pdf, FailureCode::Limit),
        JOB_ID,
        Format::Pdf,
    )
    .expect("frame");
    assert_eq!(frame, format!("{{\"protocol\":\"{PROTOCOL}\",\"jobId\":\"{JOB_ID}\",\"ok\":false,\"format\":\"pdf\",\"code\":\"LIMIT\"}}"));
    parse_result(&frame, JOB_ID, Format::Pdf).expect("parent accepts");
    assert_eq!(
        serialize(
            &failure(JOB_ID, Format::Pdf, FailureCode::Limit),
            JOB_ID,
            Format::Docx
        )
        .map(|_| ())
        .unwrap_err(),
        INVALID
    );
    assert_eq!(
        parse_result(&frame, JOB_ID, Format::Docx)
            .map(|_| ())
            .unwrap_err(),
        INVALID
    );
    let other_format = frame.replace("\"format\":\"pdf\"", "\"format\":\"docx\"");
    assert_eq!(
        parse_result(&other_format, JOB_ID, Format::Pdf)
            .map(|_| ())
            .unwrap_err(),
        INVALID
    );
    for code in FailureCode::ALL {
        let frame = wire::failure_frame(JOB_ID, Format::Pptx, code);
        parse_result(
            std::str::from_utf8(&frame).expect("utf-8"),
            JOB_ID,
            Format::Pptx,
        )
        .expect("parent accepts");
    }
}

#[test]
fn rejects_partial_extra_secret_bearing_and_unknown_failure_fields() {
    let partial = format!(
        "{{\"protocol\":\"{PROTOCOL}\",\"jobId\":\"{JOB_ID}\",\"ok\":false,\"code\":\"INVALID\"}}"
    );
    assert_eq!(
        parse_result(&partial, JOB_ID, Format::Pdf)
            .map(|_| ())
            .unwrap_err(),
        INVALID
    );
    let malicious = format!(
        "{{\"protocol\":\"{PROTOCOL}\",\"jobId\":\"{JOB_ID}\",\"ok\":false,\"format\":\"pdf\",\"code\":\"EXECUTION_FAILED\",\"stack\":\"raw-secret-stack\",\"filename\":\"private.docx\"}}"
    );
    assert_eq!(
        parse_result(&malicious, JOB_ID, Format::Pdf)
            .map(|_| ())
            .unwrap_err(),
        INVALID
    );
    let value = json::parse(&malicious).expect("json");
    assert_eq!(
        serialize(&value, JOB_ID, Format::Pdf)
            .map(|_| ())
            .unwrap_err(),
        INVALID
    );
    let bad_code = format!(
        "{{\"protocol\":\"{PROTOCOL}\",\"jobId\":\"{JOB_ID}\",\"ok\":false,\"format\":\"pdf\",\"code\":\"WHATEVER\"}}"
    );
    assert_eq!(
        parse_result(&bad_code, JOB_ID, Format::Pdf)
            .map(|_| ())
            .unwrap_err(),
        INVALID
    );
}

#[test]
fn rejects_result_duplicate_keys_noncanonical_whitespace_order_malformed_json_and_unknown_keys() {
    let frame =
        serialize(&success("worker text", Format::Pdf), JOB_ID, Format::Pdf).expect("frame");
    assert_eq!(
        parse_result(&format!("{frame} "), JOB_ID, Format::Pdf)
            .map(|_| ())
            .unwrap_err(),
        INVALID
    );
    assert_eq!(
        parse_result(&frame.replace('{', "{ "), JOB_ID, Format::Pdf)
            .map(|_| ())
            .unwrap_err(),
        INVALID
    );
    let reordered = format!(
        "{{\"jobId\":\"{JOB_ID}\",\"protocol\":\"{PROTOCOL}\",\"ok\":true,\"format\":\"pdf\",\"segments\":[],\"truncated\":false,\"warnings\":[]}}"
    );
    assert_eq!(
        parse_result(&reordered, JOB_ID, Format::Pdf)
            .map(|_| ())
            .unwrap_err(),
        INVALID
    );
    assert_eq!(
        parse_result(
            &frame.replace("\"ok\":true", "\"ok\":true,\"ok\":true"),
            JOB_ID,
            Format::Pdf
        )
        .map(|_| ())
        .unwrap_err(),
        INVALID
    );
    assert_eq!(
        parse_result(
            &format!("{},\"stack\":\"secret\"}}", &frame[..frame.len() - 1]),
            JOB_ID,
            Format::Pdf
        )
        .map(|_| ())
        .unwrap_err(),
        INVALID
    );
    assert_eq!(
        parse_result("{\"secret\":\"do not report", JOB_ID, Format::Pdf)
            .map(|_| ())
            .unwrap_err(),
        INVALID
    );
}

#[test]
fn never_grants_a_mismatched_job_including_failure_results() {
    let success_frame =
        serialize(&success("worker text", Format::Pdf), JOB_ID, Format::Pdf).expect("frame");
    let failure_frame = serialize(
        &failure(JOB_ID, Format::Pdf, FailureCode::Cancelled),
        JOB_ID,
        Format::Pdf,
    )
    .expect("frame");
    assert_eq!(
        parse_result(&success_frame, OTHER_JOB_ID, Format::Pdf)
            .map(|_| ())
            .unwrap_err(),
        INVALID
    );
    assert_eq!(
        parse_result(&failure_frame, OTHER_JOB_ID, Format::Pdf)
            .map(|_| ())
            .unwrap_err(),
        INVALID
    );
    assert_eq!(
        serialize(
            &failure(JOB_ID, Format::Pdf, FailureCode::Cancelled),
            OTHER_JOB_ID,
            Format::Pdf
        )
        .map(|_| ())
        .unwrap_err(),
        INVALID
    );
}

#[test]
fn schema_and_budgets_reject_shapes_the_wire_never_carries() {
    // Locator kinds are bound to the format, numbers are bounded, cells are validated.
    for (label, value) in [
        ("wrong kind", format!("{{\"protocol\":\"{PROTOCOL}\",\"jobId\":\"{JOB_ID}\",\"ok\":true,\"format\":\"docx\",\"segments\":[{{\"text\":\"a\",\"locator\":{{\"kind\":\"pdf-item\",\"page\":1,\"item\":0}}}}],\"truncated\":false,\"warnings\":[]}}")),
        ("page zero", format!("{{\"protocol\":\"{PROTOCOL}\",\"jobId\":\"{JOB_ID}\",\"ok\":true,\"format\":\"pdf\",\"segments\":[{{\"text\":\"a\",\"locator\":{{\"kind\":\"pdf-item\",\"page\":0,\"item\":0}}}}],\"truncated\":false,\"warnings\":[]}}")),
        ("item 100000", format!("{{\"protocol\":\"{PROTOCOL}\",\"jobId\":\"{JOB_ID}\",\"ok\":true,\"format\":\"pdf\",\"segments\":[{{\"text\":\"a\",\"locator\":{{\"kind\":\"pdf-item\",\"page\":1,\"item\":100000}}}}],\"truncated\":false,\"warnings\":[]}}")),
        ("fractional", format!("{{\"protocol\":\"{PROTOCOL}\",\"jobId\":\"{JOB_ID}\",\"ok\":true,\"format\":\"pdf\",\"segments\":[{{\"text\":\"a\",\"locator\":{{\"kind\":\"pdf-item\",\"page\":1.5,\"item\":0}}}}],\"truncated\":false,\"warnings\":[]}}")),
        ("cell", format!("{{\"protocol\":\"{PROTOCOL}\",\"jobId\":\"{JOB_ID}\",\"ok\":true,\"format\":\"xlsx\",\"segments\":[{{\"text\":\"a\",\"locator\":{{\"kind\":\"xlsx-cell\",\"sheet\":1,\"cell\":\"XFE1\"}}}}],\"truncated\":false,\"warnings\":[]}}")),
        ("cell row", format!("{{\"protocol\":\"{PROTOCOL}\",\"jobId\":\"{JOB_ID}\",\"ok\":true,\"format\":\"xlsx\",\"segments\":[{{\"text\":\"a\",\"locator\":{{\"kind\":\"xlsx-cell\",\"sheet\":1,\"cell\":\"A1048577\"}}}}],\"truncated\":false,\"warnings\":[]}}")),
        ("cell ok", format!("{{\"protocol\":\"{PROTOCOL}\",\"jobId\":\"{JOB_ID}\",\"ok\":true,\"format\":\"xlsx\",\"segments\":[{{\"text\":\"a\",\"locator\":{{\"kind\":\"xlsx-cell\",\"sheet\":1,\"cell\":\"XFD1048576\"}}}}],\"truncated\":false,\"warnings\":[]}}")),
        ("no segments", format!("{{\"protocol\":\"{PROTOCOL}\",\"jobId\":\"{JOB_ID}\",\"ok\":true,\"format\":\"pdf\",\"segments\":[],\"truncated\":false,\"warnings\":[]}}")),
        ("truncated without warning", format!("{{\"protocol\":\"{PROTOCOL}\",\"jobId\":\"{JOB_ID}\",\"ok\":true,\"format\":\"pdf\",\"segments\":[{{\"text\":\"a\",\"locator\":{{\"kind\":\"pdf-item\",\"page\":1,\"item\":0}}}}],\"truncated\":true,\"warnings\":[]}}")),
        ("warning without truncated", format!("{{\"protocol\":\"{PROTOCOL}\",\"jobId\":\"{JOB_ID}\",\"ok\":true,\"format\":\"pdf\",\"segments\":[{{\"text\":\"a\",\"locator\":{{\"kind\":\"pdf-item\",\"page\":1,\"item\":0}}}}],\"truncated\":false,\"warnings\":[\"output-truncated\"]}}")),
        ("duplicate warning", format!("{{\"protocol\":\"{PROTOCOL}\",\"jobId\":\"{JOB_ID}\",\"ok\":true,\"format\":\"pdf\",\"segments\":[{{\"text\":\"a\",\"locator\":{{\"kind\":\"pdf-item\",\"page\":1,\"item\":0}}}}],\"truncated\":false,\"warnings\":[\"reading-order-unverified\",\"reading-order-unverified\"]}}")),
        ("segments ok", format!("{{\"protocol\":\"{PROTOCOL}\",\"jobId\":\"{JOB_ID}\",\"ok\":true,\"format\":\"pdf\",\"segments\":[{{\"text\":\"a\",\"locator\":{{\"kind\":\"pdf-item\",\"page\":1,\"item\":0}}}}],\"truncated\":true,\"warnings\":[\"output-truncated\",\"reading-order-unverified\"]}}")),
    ] {
        let value = json::parse(&value).expect("json");
        let format = value.get("format").and_then(Value::as_str).and_then(|value| value.parse::<Format>().ok()).expect("format");
        let result = wire::check_result(&value, JOB_ID, format);
        let expected: Result<(), ValidationCode> = if label.ends_with(" ok") { Ok(()) } else { Err(INVALID) };
        assert_eq!(result, expected, "{label}");
    }
}

#[test]
fn detach_budgets_apply_before_the_schema() {
    let mut deep = String::from("[");
    for _ in 0..10 {
        deep.push('[');
    }
    deep.push_str(&"]".repeat(11));
    let nested = format!(
        "{{\"protocol\":\"{PROTOCOL}\",\"jobId\":\"{JOB_ID}\",\"ok\":true,\"format\":\"pdf\",\"segments\":{deep},\"truncated\":false,\"warnings\":[]}}"
    );
    let value = json::parse(&nested).expect("json");
    assert_eq!(
        wire::check_result(&value, JOB_ID, Format::Pdf)
            .map(|_| ())
            .unwrap_err(),
        LIMIT
    );
    let mut huge = String::from("{\"protocol\":\"");
    huge.push_str(PROTOCOL);
    huge.push_str("\",\"jobId\":\"");
    huge.push_str(JOB_ID);
    huge.push_str("\",\"ok\":true,\"format\":\"pdf\",\"segments\":[],\"truncated\":false,\"warnings\":[],\"extra\":\"");
    huge.push_str(&"a".repeat(wire::RESULT_FRAME_BYTES + 1));
    huge.push_str("\"}");
    let value = json::parse(&huge).expect("json");
    assert_eq!(
        wire::check_result(&value, JOB_ID, Format::Pdf)
            .map(|_| ())
            .unwrap_err(),
        LIMIT
    );
    let forbidden = format!(
        "{{\"protocol\":\"{PROTOCOL}\",\"jobId\":\"{JOB_ID}\",\"ok\":true,\"format\":\"pdf\",\"segments\":[],\"truncated\":false,\"warnings\":[],\"toJSON\":1}}"
    );
    let value = json::parse(&forbidden).expect("json");
    assert_eq!(
        wire::check_result(&value, JOB_ID, Format::Pdf)
            .map(|_| ())
            .unwrap_err(),
        INVALID
    );
}
