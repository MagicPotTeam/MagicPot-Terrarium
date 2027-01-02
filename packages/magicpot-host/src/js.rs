//! The pieces of JavaScript the services need: `String.prototype.trim`, the string
//! replacements of the legacy code, `Array.prototype.sort` on strings, and a JSON
//! reader with the reach of `JSON.parse` — it takes lone surrogates and any depth —
//! followed by the one `JSON.stringify` the host writes itself.

/// UTF-16 code units, as JavaScript strings are made of. Lone surrogates survive here.
pub type WStr = Vec<u16>;

/// A JSON value as `JSON.parse` makes it: numbers are only known to be numbers.
#[derive(Debug, Clone, PartialEq)]
pub enum WJson {
    Null,
    Bool(bool),
    Number,
    Str(WStr),
    Array(Vec<WJson>),
    Object(Vec<(WStr, WJson)>),
}

/// Nesting of any depth is accepted, so a value may be deeper than the thread stack:
/// it is taken apart iteratively.
impl Drop for WJson {
    fn drop(&mut self) {
        fn drain(value: &mut WJson, out: &mut Vec<WJson>) {
            match value {
                WJson::Array(items) => out.append(items),
                WJson::Object(fields) => out.extend(fields.drain(..).map(|(_, value)| value)),
                _ => {}
            }
        }
        let mut pending = Vec::new();
        drain(self, &mut pending);
        while let Some(mut value) = pending.pop() {
            drain(&mut value, &mut pending);
        }
    }
}

/// Whether `trim` takes this code unit: ECMAScript WhiteSpace and LineTerminator,
/// which include U+FEFF and leave out U+0085 (Rust's `char::is_whitespace` differs
/// on both).
fn is_js_whitespace(unit: u16) -> bool {
    matches!(unit, 0x09..=0x0D | 0x20 | 0xA0 | 0x1680 | 0x2000..=0x200A | 0x2028 | 0x2029 | 0x202F | 0x205F | 0x3000 | 0xFEFF)
}

/// `String.prototype.trim`.
pub fn trim(text: &str) -> &str {
    text.trim_matches(|c: char| (c as u32) <= 0xFFFF && is_js_whitespace(c as u32 as u16))
}

pub fn trim_wstr(text: &[u16]) -> &[u16] {
    let start = text
        .iter()
        .position(|&unit| !is_js_whitespace(unit))
        .unwrap_or(text.len());
    let end = text
        .iter()
        .rposition(|&unit| !is_js_whitespace(unit))
        .map_or(start, |index| index + 1);
    &text[start..end]
}

/// `text.replace(from, to)` with a string pattern: the first occurrence only, which
/// matters for a name such as `x.check.check.json`.
pub fn replace_first(text: &str, from: &str, to: &str) -> String {
    match text.find(from) {
        Some(index) => format!("{}{}{}", &text[..index], to, &text[index + from.len()..]),
        None => text.to_string(),
    }
}

/// `Array.prototype.sort()` on strings: by UTF-16 code unit.
pub fn sort_utf16(items: &mut [WStr]) {
    items.sort();
}

/// `value ?? ''` turned into a string as `String()` does: `null` to nothing, an array
/// to its elements joined by commas, an object to `[object Object]`. Numbers come
/// out as a stand-in: no number spells a word the callers compare with.
pub fn to_js_string(value: &WJson) -> WStr {
    enum Piece<'a> {
        Value(&'a WJson),
        Separator,
    }
    let mut out = WStr::new();
    let mut pending = vec![Piece::Value(value)];
    while let Some(piece) = pending.pop() {
        match piece {
            Piece::Separator => out.push(b',' as u16),
            Piece::Value(WJson::Null) => {}
            Piece::Value(WJson::Bool(true)) => {
                out.extend_from_slice(&"true".encode_utf16().collect::<Vec<_>>())
            }
            Piece::Value(WJson::Bool(false)) => {
                out.extend_from_slice(&"false".encode_utf16().collect::<Vec<_>>())
            }
            Piece::Value(WJson::Number) => out.push(b'0' as u16),
            Piece::Value(WJson::Str(units)) => out.extend_from_slice(units),
            Piece::Value(WJson::Object(_)) => {
                out.extend_from_slice(&"[object Object]".encode_utf16().collect::<Vec<_>>())
            }
            Piece::Value(WJson::Array(items)) => {
                for (index, item) in items.iter().enumerate().rev() {
                    pending.push(Piece::Value(item));
                    if index > 0 {
                        pending.push(Piece::Separator);
                    }
                }
            }
        }
    }
    out
}

impl WJson {
    /// The last binding of a property of an object, as a later duplicate key wins in
    /// `JSON.parse`. Anything but an object has no properties.
    pub fn property(&self, name: &str) -> Option<&WJson> {
        match self {
            WJson::Object(fields) => fields
                .iter()
                .rev()
                .find(|(key, _)| key.iter().copied().eq(name.encode_utf16()))
                .map(|(_, value)| value),
            _ => None,
        }
    }

    /// `Array.isArray(value)` of this value.
    pub fn is_array(&self) -> bool {
        matches!(self, WJson::Array(_))
    }

    pub fn as_str(&self) -> Option<&[u16]> {
        match self {
            WJson::Str(units) => Some(units),
            _ => None,
        }
    }
}

/// The `keys` of the bundled index as `readBundledQAppMaterializationKeys` keeps
/// them: of the top-level `keys`, when that is an array, the strings, each once,
/// in the order of the file. Anything wrong with the text leaves nothing.
pub fn marker_keys(text: &str) -> Vec<WStr> {
    let mut keys: Vec<WStr> = Vec::new();
    let Some(raw) = json_parse(strip_bom(text)) else {
        return keys;
    };
    if let Some(WJson::Array(items)) = raw.property("keys") {
        for item in items {
            if let WJson::Str(units) = item {
                if !keys.contains(units) {
                    keys.push(units.clone());
                }
            }
        }
    }
    keys
}

/// Whether a manifest that was read and parsed has the normalized `source`
/// `builtin`: `normalizeQAppManifest` keeps the manifest's `source` (the last
/// one) as `String()` shows it, trimmed, when that is not nothing, and falls
/// back on its default — `local` here — for anything else. A file that is
/// missing or does not parse is `builtin` instead; that is the caller's part.
pub fn manifest_source_is_builtin(manifest: &WJson) -> bool {
    let source = match manifest.property("source") {
        None => WStr::new(),
        Some(value) => to_js_string(value),
    };
    trim_wstr(&source) == "builtin".encode_utf16().collect::<Vec<u16>>()
}

/// `JSON.stringify({ keys }, null, 2)` with the keys in the order given.
pub fn stringify_keys_in_order(keys: &[WStr]) -> String {
    let mut out = String::from("{\n  \"keys\": [");
    if keys.is_empty() {
        out.push_str("]\n}");
        return out;
    }
    out.push('\n');
    for key in keys {
        out.push_str("    \"");
        push_quoted(&mut out, key);
        out.push_str("\",\n");
    }
    out.pop();
    out.pop();
    out.push_str("\n  ]\n}");
    out
}

/// The bundled index: the keys sorted as `Array.prototype.sort` sorts strings.
pub fn stringify_keys(keys: &[WStr]) -> String {
    let mut sorted = keys.to_vec();
    sort_utf16(&mut sorted);
    stringify_keys_in_order(&sorted)
}

/// A JSON string literal body the way `JSON.stringify` writes it: only `"` and `\`
/// and the controls below 0x20 are escaped, with lowercase hex for `\u`, and a lone
/// surrogate as `\udXXX` (well-formed `JSON.stringify`).
fn push_quoted(out: &mut String, units: &[u16]) {
    let mut index = 0;
    while index < units.len() {
        let unit = units[index];
        match unit {
            0x22 => out.push_str("\\\""),
            0x5C => out.push_str("\\\\"),
            0x08 => out.push_str("\\b"),
            0x09 => out.push_str("\\t"),
            0x0A => out.push_str("\\n"),
            0x0C => out.push_str("\\f"),
            0x0D => out.push_str("\\r"),
            0x00..=0x1F => out.push_str(&format!("\\u{unit:04x}")),
            0xD800..=0xDBFF => match units.get(index + 1) {
                Some(&low) if (0xDC00..=0xDFFF).contains(&low) => {
                    let scalar = 0x10000 + ((unit as u32 - 0xD800) << 10) + (low as u32 - 0xDC00);
                    out.push(char::from_u32(scalar).unwrap_or('\u{FFFD}'));
                    index += 1;
                }
                _ => out.push_str(&format!("\\u{unit:04x}")),
            },
            0xDC00..=0xDFFF => out.push_str(&format!("\\u{unit:04x}")),
            _ => out.push(char::from_u32(unit as u32).unwrap_or('\u{FFFD}')),
        }
        index += 1;
    }
}

/// `JSON.parse(text)`: `None` where it throws. Whitespace is the four JSON
/// characters only, strings may hold lone surrogates and raw U+2028, numbers are
/// checked for shape but kept as "a number", and nesting of any depth is fine.
pub fn json_parse(text: &str) -> Option<WJson> {
    let bytes = text.as_bytes();
    let mut index = 0usize;
    let mut stack: Vec<Frame> = Vec::new();

    enum Frame {
        Array(Vec<WJson>),
        Object(Vec<(WStr, WJson)>, WStr),
    }

    fn skip_ws(bytes: &[u8], index: &mut usize) {
        while matches!(bytes.get(*index), Some(b' ' | b'\t' | b'\n' | b'\r')) {
            *index += 1;
        }
    }

    fn parse_string(text: &str, index: &mut usize) -> Option<WStr> {
        let bytes = text.as_bytes();
        *index += 1; // the opening quote, checked by the caller
        let mut units = WStr::new();
        loop {
            let byte = *bytes.get(*index)?;
            match byte {
                b'"' => {
                    *index += 1;
                    return Some(units);
                }
                b'\\' => {
                    let escape = *bytes.get(*index + 1)?;
                    *index += 2;
                    match escape {
                        b'"' => units.push(0x22),
                        b'\\' => units.push(0x5C),
                        b'/' => units.push(0x2F),
                        b'b' => units.push(0x08),
                        b'f' => units.push(0x0C),
                        b'n' => units.push(0x0A),
                        b'r' => units.push(0x0D),
                        b't' => units.push(0x09),
                        b'u' => {
                            let mut unit = 0u16;
                            for _ in 0..4 {
                                let digit = (*bytes.get(*index)? as char).to_digit(16)?;
                                unit = unit * 16 + digit as u16;
                                *index += 1;
                            }
                            units.push(unit);
                        }
                        _ => return None,
                    }
                }
                0x00..=0x1F => return None,
                _ => {
                    let rest = text.get(*index..)?;
                    let c = rest.chars().next()?;
                    let mut buffer = [0u16; 2];
                    units.extend_from_slice(c.encode_utf16(&mut buffer));
                    *index += c.len_utf8();
                }
            }
        }
    }

    fn parse_number(bytes: &[u8], index: &mut usize) -> Option<WJson> {
        let start = *index;
        if bytes.get(*index) == Some(&b'-') {
            *index += 1;
        }
        match bytes.get(*index) {
            Some(b'0') => *index += 1,
            Some(b'1'..=b'9') => {
                while matches!(bytes.get(*index), Some(b'0'..=b'9')) {
                    *index += 1;
                }
            }
            _ => return None,
        }
        if bytes.get(*index) == Some(&b'.') {
            *index += 1;
            if !matches!(bytes.get(*index), Some(b'0'..=b'9')) {
                return None;
            }
            while matches!(bytes.get(*index), Some(b'0'..=b'9')) {
                *index += 1;
            }
        }
        if matches!(bytes.get(*index), Some(b'e' | b'E')) {
            *index += 1;
            if matches!(bytes.get(*index), Some(b'+' | b'-')) {
                *index += 1;
            }
            if !matches!(bytes.get(*index), Some(b'0'..=b'9')) {
                return None;
            }
            while matches!(bytes.get(*index), Some(b'0'..=b'9')) {
                *index += 1;
            }
        }
        debug_assert!(*index > start);
        Some(WJson::Number)
    }

    loop {
        skip_ws(bytes, &mut index);
        let mut value = match bytes.get(index) {
            Some(b'{') => {
                index += 1;
                skip_ws(bytes, &mut index);
                if bytes.get(index) == Some(&b'}') {
                    index += 1;
                    WJson::Object(Vec::new())
                } else {
                    if bytes.get(index) != Some(&b'"') {
                        return None;
                    }
                    let key = parse_string(text, &mut index)?;
                    skip_ws(bytes, &mut index);
                    if bytes.get(index) != Some(&b':') {
                        return None;
                    }
                    index += 1;
                    stack.push(Frame::Object(Vec::new(), key));
                    continue;
                }
            }
            Some(b'[') => {
                index += 1;
                skip_ws(bytes, &mut index);
                if bytes.get(index) == Some(&b']') {
                    index += 1;
                    WJson::Array(Vec::new())
                } else {
                    stack.push(Frame::Array(Vec::new()));
                    continue;
                }
            }
            Some(b'"') => WJson::Str(parse_string(text, &mut index)?),
            Some(b't') if bytes[index..].starts_with(b"true") => {
                index += 4;
                WJson::Bool(true)
            }
            Some(b'f') if bytes[index..].starts_with(b"false") => {
                index += 5;
                WJson::Bool(false)
            }
            Some(b'n') if bytes[index..].starts_with(b"null") => {
                index += 4;
                WJson::Null
            }
            Some(b'-' | b'0'..=b'9') => parse_number(bytes, &mut index)?,
            _ => return None,
        };
        loop {
            match stack.pop() {
                None => {
                    skip_ws(bytes, &mut index);
                    return (index == bytes.len()).then_some(value);
                }
                Some(Frame::Array(mut items)) => {
                    items.push(value);
                    skip_ws(bytes, &mut index);
                    match bytes.get(index) {
                        Some(b',') => {
                            index += 1;
                            stack.push(Frame::Array(items));
                            break;
                        }
                        Some(b']') => {
                            index += 1;
                            value = WJson::Array(items);
                        }
                        _ => return None,
                    }
                }
                Some(Frame::Object(mut fields, key)) => {
                    fields.push((key, value));
                    skip_ws(bytes, &mut index);
                    match bytes.get(index) {
                        Some(b',') => {
                            index += 1;
                            skip_ws(bytes, &mut index);
                            if bytes.get(index) != Some(&b'"') {
                                return None;
                            }
                            let key = parse_string(text, &mut index)?;
                            skip_ws(bytes, &mut index);
                            if bytes.get(index) != Some(&b':') {
                                return None;
                            }
                            index += 1;
                            stack.push(Frame::Object(fields, key));
                            break;
                        }
                        Some(b'}') => {
                            index += 1;
                            value = WJson::Object(fields);
                        }
                        _ => return None,
                    }
                }
            }
        }
    }
}

/// `stripBom` of the legacy code: one leading U+FEFF, then leading NUL characters.
pub fn strip_bom(text: &str) -> &str {
    let text = text.strip_prefix('\u{FEFF}').unwrap_or(text);
    text.trim_start_matches('\0')
}

#[cfg(test)]
mod tests {
    use super::*;

    fn w(text: &str) -> WStr {
        text.encode_utf16().collect()
    }

    #[test]
    fn trims_like_javascript() {
        assert_eq!(trim("\u{FEFF} x \u{FEFF}"), "x");
        assert_eq!(trim("\u{85}x\u{85}"), "\u{85}x\u{85}");
        assert_eq!(trim("\u{200B}x"), "\u{200B}x");
        assert_eq!(trim_wstr(&w("\u{3000}a\u{3000}")), &w("a"));
    }

    #[test]
    fn replaces_the_first_occurrence() {
        assert_eq!(
            replace_first("x.check.check.json", ".check.json", ".target.json"),
            "x.check.target.json"
        );
        assert_eq!(
            replace_first("a.json", ".automation.json", ".target.json"),
            "a.json"
        );
    }

    #[test]
    fn parses_what_json_parse_accepts() {
        assert_eq!(json_parse("1e999"), Some(WJson::Number));
        assert_eq!(
            json_parse("\"\\uD800x\""),
            Some(WJson::Str(vec![0xD800, b'x' as u16]))
        );
        assert_eq!(json_parse("01"), None);
        assert_eq!(json_parse("[1,]"), None);
        assert_eq!(
            json_parse("  {\"a\" : [ true, null ]} \n"),
            Some(WJson::Object(vec![(
                w("a"),
                WJson::Array(vec![WJson::Bool(true), WJson::Null])
            )]))
        );
        assert_eq!(json_parse("\"\u{2028}\""), Some(WJson::Str(w("\u{2028}"))));
        assert_eq!(json_parse("\"\t\""), None);
        let deep = "[".repeat(200_000) + &"]".repeat(200_000);
        assert!(json_parse(&deep).is_some());
        assert_eq!(json_parse("{a\":1}"), None);
        assert_eq!(
            json_parse("[[1,2],[3]]"),
            Some(WJson::Array(vec![
                WJson::Array(vec![WJson::Number, WJson::Number]),
                WJson::Array(vec![WJson::Number])
            ]))
        );
        assert_eq!(
            to_js_string(&WJson::Array(vec![
                WJson::Str(w("a")),
                WJson::Array(vec![WJson::Null, WJson::Array(vec![])]),
                WJson::Number
            ])),
            w("a,,,0")
        );
    }

    #[test]
    fn keeps_characters_that_take_two_units_in_keys_and_values() {
        // An emoji and a rare character, each two UTF-16 units, in keys, in string
        // values and between single-unit characters.
        let text = "{\"😀\":\"a😀b\",\"𠀋𠮟\":{\"x\":[\"𠀋c\",\"x😀😀y\",\"\\uD83D\\uDE00\"]},\"after\":1}";
        let parsed = json_parse(text).unwrap();
        assert_eq!(parsed.property("😀"), Some(&WJson::Str(w("a😀b"))));
        assert_eq!(
            parsed.property("𠀋𠮟").unwrap().property("x"),
            Some(&WJson::Array(vec![
                WJson::Str(w("𠀋c")),
                WJson::Str(w("x😀😀y")),
                WJson::Str(w("😀"))
            ]))
        );
        assert_eq!(parsed.property("after"), Some(&WJson::Number));
        match &parsed {
            WJson::Object(fields) => {
                let names: Vec<&[u16]> = fields.iter().map(|(key, _)| key.as_slice()).collect();
                assert_eq!(names, vec![&w("😀")[..], &w("𠀋𠮟")[..], &w("after")[..]]);
            }
            _ => panic!("an object"),
        }
        // The same through the round trip the host writes and the index read back.
        let keys = vec![w("a😀b"), w("𠀋")];
        assert_eq!(
            stringify_keys(&keys),
            "{\n  \"keys\": [\n    \"a😀b\",\n    \"𠀋\"\n  ]\n}"
        );
    }

    /// A manifest that was read and parsed is `builtin` only when its `source`
    /// comes out as that word. Missing or empty is the default `readManifest`
    /// hands to `normalizeQAppManifest` — `local` — not the override `builtin`.
    #[test]
    fn reads_the_source_like_the_legacy_code() {
        let parse = |text: &str| manifest_source_is_builtin(&json_parse(text).unwrap());
        assert!(parse("{\"source\":\"builtin\"}"));
        assert!(parse("{\"source\":\" builtin \"}"));
        // `String()` of an array of one is the element.
        assert!(parse("{\"source\":[\"builtin\"]}"));
        assert!(parse("{\"source\":\"local\",\"source\":\"builtin\"}"));
        assert!(!parse("{\"source\":null}"));
        assert!(!parse("{\"source\":\"\"}"));
        assert!(!parse("{\"source\":\"  \"}"));
        assert!(!parse("{\"other\":1}"));
        assert!(!parse("{}"));
        assert!(!parse("[]"));
        assert!(!parse("null"));
        assert!(!parse("{\"source\":5}"));
        assert!(!parse("{\"source\":[]}"));
        assert!(!parse("{\"source\":[null,null]}"));
        assert!(!parse("{\"source\":\"builtin\",\"source\":\"local\"}"));
    }

    #[test]
    fn sorts_and_stringifies_keys_like_javascript() {
        let mut keys = vec![
            w("b"),
            w("a"),
            w("B"),
            w("\u{E000}"),
            w("\u{10000}"),
            w("\u{1F600}"),
            w("\u{FFFD}"),
        ];
        sort_utf16(&mut keys);
        assert_eq!(
            keys,
            vec![
                w("B"),
                w("a"),
                w("b"),
                w("\u{10000}"),
                w("\u{1F600}"),
                w("\u{E000}"),
                w("\u{FFFD}")
            ]
        );
        assert_eq!(stringify_keys(&[]), "{\n  \"keys\": []\n}");
        assert_eq!(
            stringify_keys(&[w("b"), w("a\"\\x\n\u{1}")]),
            "{\n  \"keys\": [\n    \"a\\\"\\\\x\\n\\u0001\",\n    \"b\"\n  ]\n}"
        );
        assert_eq!(
            stringify_keys(&[vec![0xD800, b'x' as u16]]),
            "{\n  \"keys\": [\n    \"\\ud800x\"\n  ]\n}"
        );
    }

    #[test]
    fn strips_the_bom_like_the_legacy_code() {
        assert_eq!(strip_bom("\u{FEFF}\0\0{}"), "{}");
        assert_eq!(strip_bom("\0\u{FEFF}{}"), "\u{FEFF}{}");
    }
}
