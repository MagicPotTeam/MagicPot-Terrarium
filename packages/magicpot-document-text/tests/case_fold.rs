//! Case folding used by the ZIP reader, for every code point, as node does it
//! (tools/gen-case-fold.mjs):
//! - `case_fold_key` must equal `toLocaleLowerCase('en-US')` (duplicate entry names);
//! - `javascript_to_lower_case` must equal `toLowerCase()` (forbidden payload names), which
//!   adds the final-sigma rule.
//!
//! The file lists only code points whose lower case is not themselves; everything else must
//! stay unchanged.

use std::collections::{HashMap, HashSet};

use magicpot_document_text::zip::{case_fold_key, javascript_to_lower_case};

fn units(text: &str) -> Vec<u16> {
    text.split(',')
        .map(|unit| u16::from_str_radix(unit, 16).expect("hex unit"))
        .collect()
}

fn from_units(units: &[u16]) -> String {
    String::from_utf16(units).expect("valid UTF-16")
}

#[test]
fn rust_lowercasing_equals_javascript_for_every_code_point() {
    let data = include_str!("data/case-fold-en-us.txt");
    let mut table: HashMap<u32, (Vec<u16>, Vec<u16>)> = HashMap::new();
    let mut cased_or_ci: HashSet<u32> = HashSet::new();
    let mut contexts = Vec::new();
    let mut not_nfc: HashSet<u32> = HashSet::new();
    let mut nfc_contexts = Vec::new();
    for line in data
        .lines()
        .filter(|line| !line.is_empty() && !line.starts_with('#'))
    {
        if let Some(rest) = line.strip_prefix("ctx:") {
            let mut parts = rest.split(':');
            contexts.push((
                from_units(&units(parts.next().expect("input"))),
                from_units(&units(parts.next().expect("locale"))),
                from_units(&units(parts.next().expect("plain"))),
            ));
            continue;
        }
        if let Some(rest) = line.strip_prefix("cased_or_ci:") {
            cased_or_ci = rest
                .split(',')
                .map(|point| u32::from_str_radix(point, 16).expect("hex"))
                .collect();
            continue;
        }
        if let Some(rest) = line.strip_prefix("nfd:") {
            not_nfc = rest
                .split(',')
                .map(|point| u32::from_str_radix(point, 16).expect("hex"))
                .collect();
            continue;
        }
        if let Some(rest) = line.strip_prefix("nfdctx:") {
            let mut parts = rest.split(':');
            let input = from_units(&units(parts.next().expect("input")));
            nfc_contexts.push((input, parts.next().expect("flag") == "1"));
            continue;
        }
        let mut parts = line.split(':');
        let point = u32::from_str_radix(parts.next().expect("code point"), 16).expect("hex");
        table.insert(
            point,
            (
                units(parts.next().expect("locale")),
                units(parts.next().expect("plain")),
            ),
        );
    }
    assert_eq!(cased_or_ci.len(), 7158);

    let mut mismatches = Vec::new();
    for point in 0..=0x10FFFFu32 {
        if (0xD800..=0xDFFF).contains(&point) {
            continue;
        }
        let character = char::from_u32(point).expect("non-surrogate");
        let text = character.to_string();
        let expected = table
            .get(&point)
            .map(|(locale, _)| from_units(locale))
            .unwrap_or_else(|| text.clone());
        if case_fold_key(&text) != expected || javascript_to_lower_case(&text) != expected {
            mismatches.push(point);
        }

        // The final-sigma rule of `toLowerCase()`: a sigma is final when the next cased
        // character is blocked (or absent) and the previous cased character is not.
        let after = javascript_to_lower_case(&format!("AΣ{character}B"));
        let after_sigma = after.chars().nth(1);
        let before = javascript_to_lower_case(&format!("A{character}Σ"));
        let before_sigma = before.chars().last();
        let ci = cased_or_ci.contains(&point);
        if after_sigma != Some(if ci { 'σ' } else { 'ς' })
            || before_sigma != Some(if ci { 'ς' } else { 'σ' })
        {
            mismatches.push(point);
        }
        if case_fold_key(&format!("AΣ{character}B")) != after
            || case_fold_key(&format!("A{character}Σ")) != before
        {
            mismatches.push(point);
        }
        // The entry-name check `name.normalize('NFC') === name`.
        if unicode_normalization::is_nfc(&text) == not_nfc.contains(&point) {
            mismatches.push(point);
        }
    }
    assert!(
        mismatches.is_empty(),
        "{} code points differ: {mismatches:?}",
        mismatches.len()
    );

    for (input, locale, plain) in contexts {
        assert_eq!(
            case_fold_key(&input),
            locale,
            "toLocaleLowerCase('en-US') of {input:?}"
        );
        assert_eq!(
            javascript_to_lower_case(&input),
            plain,
            "toLowerCase() of {input:?}"
        );
    }
    for (input, is_not_nfc) in nfc_contexts {
        assert_eq!(
            unicode_normalization::is_nfc(&input),
            !is_not_nfc,
            "NFC of {input:?}"
        );
    }
}
