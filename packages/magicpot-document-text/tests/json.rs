//! `JSON.stringify` comparison: every UTF-16 code unit and a sample of supplementary code
//! points, as written by node (tools/gen-json-stringify.mjs), one CRC-32 per group of 256.

use magicpot_document_text::json::{self, write_string, write_value, Value};

/// The inputs in the generator's order: every UTF-16 code unit, then the sample of
/// supplementary code points. A lone surrogate is `None`: it cannot exist in a Rust string,
/// and the wire layer rejects it before anything could stringify it.
fn inputs() -> Vec<Option<char>> {
    let mut inputs: Vec<Option<char>> = (0u32..=0xffff).map(char::from_u32).collect();
    let mut point = 0x10000u32;
    while point <= 0x10ffff {
        inputs.push(char::from_u32(point));
        point += 0x257;
    }
    for special in [0x10ffff, 0x1f600, 0x1d11e, 0xe0001, 0x2f804] {
        inputs.push(char::from_u32(special));
    }
    inputs
}

/// Every group of 256 inputs: the CRC-32 of what the Rust writer produces must be the one
/// node produced; a mismatch names the group and its first input.
#[test]
fn every_utf16_unit_and_a_sample_of_supplementary_points_match_node() {
    let data = include_str!("data/json-stringify-utf16.txt");
    let inputs = inputs();
    let groups: Vec<&str> = data.lines().collect();
    assert_eq!(
        groups.len(),
        inputs.len().div_ceil(256),
        "one line per group"
    );
    let mut skipped = 0;
    for (index, line) in groups.iter().enumerate() {
        let group = &inputs[index * 256..(index * 256 + 256).min(inputs.len())];
        let (count, expected) = line.split_once(':').expect("count:crc");
        assert_eq!(
            count.parse::<usize>().expect("count"),
            group.len(),
            "group {index}"
        );
        let crc = crc32fast::Hasher::new();
        let crc = std::cell::RefCell::new(crc);
        let mut computable = true;
        for input in group {
            match input {
                Some(character) => {
                    let mut out = Vec::new();
                    write_string(&mut out, &character.to_string());
                    crc.borrow_mut().update(&out);
                }
                None => computable = false,
            }
        }
        if !computable {
            // The surrogate block is 0xd800..=0xdfff: whole groups of nothing else.
            assert!(
                group.iter().all(|input| input.is_none()),
                "group {index} mixes surrogates"
            );
            skipped += 1;
            continue;
        }
        assert_eq!(
            format!("{:08x}", crc.into_inner().finalize()),
            expected,
            "group {index} (inputs {}..)",
            index * 256
        );
    }
    assert_eq!(skipped, 8, "the eight surrogate groups");
}

#[test]
fn values_are_written_like_json_stringify() {
    let key = "k\"\\\u{8}\u{c}\n\r\t\u{1f}\u{7f}\u{2028}";
    let value = Value::Object(vec![
        (key.to_string(), Value::Array(vec![])),
        ("n".to_string(), Value::Number(0.0)),
        ("neg".to_string(), Value::Number(-0.0)),
        ("big".to_string(), Value::Number(99999.0)),
        ("t".to_string(), Value::Bool(true)),
        ("z".to_string(), Value::Null),
        (
            "nested".to_string(),
            Value::Array(vec![Value::Object(vec![(
                "a".to_string(),
                Value::String("é".to_string()),
            )])]),
        ),
    ]);
    let mut out = Vec::new();
    write_value(&mut out, &value);
    let expected = "{\"k\\\"\\\\\\b\\f\\n\\r\\t\\u001f\u{7f}\u{2028}\":[],\"n\":0,\"neg\":0,\"big\":99999,\"t\":true,\"z\":null,\"nested\":[{\"a\":\"é\"}]}";
    assert_eq!(String::from_utf8(out).expect("utf-8"), expected);
}

#[test]
fn parser_accepts_the_json_grammar_and_nothing_else() {
    assert_eq!(
        json::parse(" {\"a\" : [ 1, -2.5e+3 , \"x\\u00e9\\ud83d\\ude00\\/\" ] } \n"),
        Ok(Value::Object(vec![(
            "a".to_string(),
            Value::Array(vec![
                Value::Number(1.0),
                Value::Number(-2500.0),
                Value::String("xé😀/".to_string()),
            ])
        )]))
    );
    // Raw line separators are allowed in string literals (JSON.parse follows ES2019 here),
    // raw control characters and a lone surrogate escape are not.
    assert_eq!(
        json::parse("\"\u{2028}\u{2029}\u{7f}\""),
        Ok(Value::String("\u{2028}\u{2029}\u{7f}".to_string()))
    );
    assert_eq!(
        json::parse(r#""\u0000""#),
        Ok(Value::String("\0".to_string()))
    );
    for bad in [
        "",
        "{",
        "[1,]",
        "{'a':1}",
        "{a:1}",
        "01",
        "1.",
        ".5",
        "+1",
        "NaN",
        "Infinity",
        "'x'",
        "\"\n\"",
        "\"\u{1}\"",
        "\"\\x41\"",
        "\"\\ud800\"",
        "\"\\udc00\"",
        "\"\\ud800\\u0041\"",
        "{\"a\":1,}",
        "{\"a\":1,\"a\":2",
        "1 2",
        "tru",
        "nul",
        "[",
        "]",
        "}",
        // JavaScript trims these around the value; such a frame can never be canonical, so the
        // wire outcome (rejected) is the same.
        "\u{feff}{}",
        "\u{a0}{}",
    ] {
        assert!(json::parse(bad).is_err(), "accepted {bad:?}");
    }
    // JSON.parse keeps the last duplicate; the canonical check rejects such frames later.
    assert_eq!(
        json::parse(r#"{"a":1,"a":2}"#),
        Ok(Value::Object(vec![
            ("a".to_string(), Value::Number(1.0)),
            ("a".to_string(), Value::Number(2.0))
        ]))
    );
    let mut deep = String::new();
    for _ in 0..300 {
        deep.push('[');
    }
    for _ in 0..300 {
        deep.push(']');
    }
    assert!(json::parse(&deep).is_err());
}
