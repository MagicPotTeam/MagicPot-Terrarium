//! `name.normalize('NFC') === name` as the ENGINE judges it, for every code point: the
//! expectations come from node (`tools/gen-engine-unassigned.mjs`), so this test fails when
//! the engine's Unicode tables and the library's drift in the other direction too (a character
//! the engine assigns while the library still treats it as inert).

use magicpot_document_text::zip::is_engine_nfc;

const ACUTE: &char = &'\u{0301}';
const TILDE_OVERLAY: &char = &'\u{0334}';

#[test]
fn every_code_point_judged_like_the_engine() {
    let source = std::fs::read_to_string(concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/tests/data/engine-nfc.txt"
    ))
    .expect("the data file is there");
    let mut checked = 0u32;
    let mut mismatches = Vec::new();
    for line in source.lines() {
        let (range, mask) = line.split_once(' ').expect("range and mask");
        let (from, to) = range.split_once('-').expect("range");
        let from = u32::from_str_radix(from, 16).expect("hex");
        let to = u32::from_str_radix(to, 16).expect("hex");
        let mask: u8 = mask.parse().expect("mask");
        for code in from..=to {
            let Some(character) = char::from_u32(code) else {
                continue;
            };
            let alone = character.to_string();
            let after_acute = format!("{ACUTE}{character}");
            let before_tilde = format!("{character}{TILDE_OVERLAY}");
            let actual = u8::from(is_engine_nfc(&alone))
                | u8::from(is_engine_nfc(&after_acute)) << 1
                | u8::from(is_engine_nfc(&before_tilde)) << 2;
            checked += 1;
            if actual != mask {
                mismatches.push(format!("U+{code:04X}: expected mask {mask}, got {actual}"));
                if mismatches.len() >= 20 {
                    break;
                }
            }
        }
    }
    if !mismatches.is_empty() {
        panic!("{mismatches:?}");
    }
    assert_eq!(checked, 1_112_064, "every scalar value was judged");
}
