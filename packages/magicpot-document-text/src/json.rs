//! Minimal JSON for the wire layer.
//!
//! `parse` accepts exactly the grammar `JSON.parse` accepts. `write_value` emits exactly the
//! bytes `JSON.stringify` emits for the same value: objects keep insertion order, there is no
//! whitespace, and strings are escaped the JavaScript way (only the quote, the backslash and
//! the controls below U+0020; U+007F and the line separators stay raw).
//!
//! Every string here is valid UTF-8, so the lone-surrogate escapes of `JSON.stringify` have no
//! counterpart: the wire layer rejects such input before it reaches a Rust string.

#[derive(Clone, Debug, PartialEq)]
pub enum Value {
    Null,
    Bool(bool),
    Number(f64),
    String(String),
    Array(Vec<Value>),
    Object(Vec<(String, Value)>),
}

impl Value {
    /// First entry with this key, as a property read would find it.
    pub fn get(&self, key: &str) -> Option<&Value> {
        match self {
            Value::Object(fields) => fields
                .iter()
                .find(|(name, _)| name == key)
                .map(|(_, value)| value),
            _ => None,
        }
    }

    pub fn as_str(&self) -> Option<&str> {
        match self {
            Value::String(value) => Some(value),
            _ => None,
        }
    }

    pub fn as_bool(&self) -> Option<bool> {
        match self {
            Value::Bool(value) => Some(*value),
            _ => None,
        }
    }

    pub fn as_array(&self) -> Option<&[Value]> {
        match self {
            Value::Array(items) => Some(items),
            _ => None,
        }
    }

    pub fn as_object(&self) -> Option<&[(String, Value)]> {
        match self {
            Value::Object(fields) => Some(fields),
            _ => None,
        }
    }
}

/// Number of UTF-16 code units JavaScript would count for this string (`.length`).
pub fn utf16_len(value: &str) -> usize {
    value.encode_utf16().count()
}

/// Number of UTF-16 code units of a string whose bytes may not be valid UTF-8: every byte that
/// is not a continuation byte starts one unit, and a 4-byte sequence starts two.
pub fn utf16_len_of_bytes(bytes: &[u8]) -> usize {
    bytes.iter().filter(|&&byte| byte & 0xC0 != 0x80).count()
        + bytes.iter().filter(|&&byte| byte >= 0xF0).count()
}

const MAX_DEPTH: usize = 256;

/// The text is not one JSON value (`JSON.parse` would throw).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct ParseError;

/// `JSON.parse`: leading and trailing whitespace is allowed, nothing else around the value.
///
/// Only the four JSON whitespace characters are trimmed. JavaScript also trims U+00A0 and
/// U+FEFF around the value; such a frame fails the canonical re-serialization check anyway, so
/// the outcome (rejected) is the same.
pub fn parse(text: &str) -> Result<Value, ParseError> {
    let mut parser = Parser { text, pos: 0 };
    parser.skip_whitespace();
    let value = parser.value(0).map_err(|()| ParseError)?;
    parser.skip_whitespace();
    if parser.pos != text.len() {
        return Err(ParseError);
    }
    Ok(value)
}

struct Parser<'a> {
    text: &'a str,
    pos: usize,
}

impl<'a> Parser<'a> {
    fn peek(&self) -> Option<u8> {
        self.text.as_bytes().get(self.pos).copied()
    }

    fn skip_whitespace(&mut self) {
        while matches!(self.peek(), Some(b'\t' | b'\n' | b'\r' | b' ')) {
            self.pos += 1;
        }
    }

    fn expect(&mut self, literal: &str) -> Result<(), ()> {
        if self.text[self.pos..].starts_with(literal) {
            self.pos += literal.len();
            Ok(())
        } else {
            Err(())
        }
    }

    fn value(&mut self, depth: usize) -> Result<Value, ()> {
        match self.peek() {
            Some(b'{') => self.object(depth),
            Some(b'[') => self.array(depth),
            Some(b'"') => self.string().map(Value::String),
            Some(b't') => self.expect("true").map(|_| Value::Bool(true)),
            Some(b'f') => self.expect("false").map(|_| Value::Bool(false)),
            Some(b'n') => self.expect("null").map(|_| Value::Null),
            Some(b'-') | Some(b'0'..=b'9') => self.number(),
            _ => Err(()),
        }
    }

    fn object(&mut self, depth: usize) -> Result<Value, ()> {
        self.enter(depth)?;
        self.pos += 1;
        let mut fields = Vec::new();
        self.skip_whitespace();
        if self.peek() == Some(b'}') {
            self.pos += 1;
            return Ok(Value::Object(fields));
        }
        loop {
            self.skip_whitespace();
            let name = self.string()?;
            self.skip_whitespace();
            if self.peek() != Some(b':') {
                return Err(());
            }
            self.pos += 1;
            self.skip_whitespace();
            let value = self.value(depth + 1)?;
            fields.push((name, value));
            self.skip_whitespace();
            match self.peek() {
                Some(b',') => self.pos += 1,
                Some(b'}') => {
                    self.pos += 1;
                    return Ok(Value::Object(fields));
                }
                _ => return Err(()),
            }
        }
    }

    fn array(&mut self, depth: usize) -> Result<Value, ()> {
        self.enter(depth)?;
        self.pos += 1;
        let mut items = Vec::new();
        self.skip_whitespace();
        if self.peek() == Some(b']') {
            self.pos += 1;
            return Ok(Value::Array(items));
        }
        loop {
            self.skip_whitespace();
            items.push(self.value(depth + 1)?);
            self.skip_whitespace();
            match self.peek() {
                Some(b',') => self.pos += 1,
                Some(b']') => {
                    self.pos += 1;
                    return Ok(Value::Array(items));
                }
                _ => return Err(()),
            }
        }
    }

    fn enter(&self, depth: usize) -> Result<(), ()> {
        // `JSON.parse` has no depth limit, but nothing nested this deeply can pass the wire
        // checks; rejecting it here keeps the parser off the stack limit.
        if depth >= MAX_DEPTH {
            Err(())
        } else {
            Ok(())
        }
    }

    fn number(&mut self) -> Result<Value, ()> {
        let start = self.pos;
        if self.peek() == Some(b'-') {
            self.pos += 1;
        }
        match self.peek() {
            Some(b'0') => self.pos += 1,
            Some(b'1'..=b'9') => {
                while matches!(self.peek(), Some(b'0'..=b'9')) {
                    self.pos += 1;
                }
            }
            _ => return Err(()),
        }
        if self.peek() == Some(b'.') {
            self.pos += 1;
            if !matches!(self.peek(), Some(b'0'..=b'9')) {
                return Err(());
            }
            while matches!(self.peek(), Some(b'0'..=b'9')) {
                self.pos += 1;
            }
        }
        if matches!(self.peek(), Some(b'e') | Some(b'E')) {
            self.pos += 1;
            if matches!(self.peek(), Some(b'+') | Some(b'-')) {
                self.pos += 1;
            }
            if !matches!(self.peek(), Some(b'0'..=b'9')) {
                return Err(());
            }
            while matches!(self.peek(), Some(b'0'..=b'9')) {
                self.pos += 1;
            }
        }
        self.text[start..self.pos]
            .parse::<f64>()
            .map(Value::Number)
            .map_err(|_| ())
    }

    fn next_byte(&mut self) -> Result<u8, ()> {
        let byte = self.peek().ok_or(())?;
        self.pos += 1;
        Ok(byte)
    }

    fn hex4(&mut self) -> Result<u16, ()> {
        let mut unit = 0u16;
        for _ in 0..4 {
            let digit = match self.next_byte()? {
                byte @ b'0'..=b'9' => byte - b'0',
                byte @ b'a'..=b'f' => byte - b'a' + 10,
                byte @ b'A'..=b'F' => byte - b'A' + 10,
                _ => return Err(()),
            };
            unit = unit << 4 | u16::from(digit);
        }
        Ok(unit)
    }

    fn string(&mut self) -> Result<String, ()> {
        if self.next_byte()? != b'"' {
            return Err(());
        }
        let mut out = String::new();
        loop {
            let byte = self.peek().ok_or(())?;
            match byte {
                b'"' => {
                    self.pos += 1;
                    return Ok(out);
                }
                b'\\' => {
                    self.pos += 1;
                    match self.next_byte()? {
                        b'"' => out.push('"'),
                        b'\\' => out.push('\\'),
                        b'/' => out.push('/'),
                        b'b' => out.push('\u{0008}'),
                        b'f' => out.push('\u{000C}'),
                        b'n' => out.push('\n'),
                        b'r' => out.push('\r'),
                        b't' => out.push('\t'),
                        b'u' => {
                            let unit = self.hex4()?;
                            // A lone surrogate escape is refused: the wire rejects such strings
                            // before anything else looks at them.
                            if (0xD800..=0xDBFF).contains(&unit) {
                                if self.next_byte()? != b'\\' || self.next_byte()? != b'u' {
                                    return Err(());
                                }
                                let low = self.hex4()?;
                                if !(0xDC00..=0xDFFF).contains(&low) {
                                    return Err(());
                                }
                                let code = 0x10000
                                    + ((u32::from(unit) - 0xD800) << 10)
                                    + (u32::from(low) - 0xDC00);
                                out.push(char::from_u32(code).ok_or(())?);
                            } else if (0xDC00..=0xDFFF).contains(&unit) {
                                return Err(());
                            } else {
                                out.push(char::from_u32(u32::from(unit)).ok_or(())?);
                            }
                        }
                        _ => return Err(()),
                    }
                }
                0x00..=0x1F => return Err(()),
                _ => {
                    // The input is valid UTF-8, so a non-ASCII lead byte starts a whole char.
                    let ch = self.text[self.pos..].chars().next().ok_or(())?;
                    out.push(ch);
                    self.pos += ch.len_utf8();
                }
            }
        }
    }
}

/// `JSON.stringify` for a value.
pub fn write_value(out: &mut Vec<u8>, value: &Value) {
    match value {
        Value::Null => out.extend_from_slice(b"null"),
        Value::Bool(true) => out.extend_from_slice(b"true"),
        Value::Bool(false) => out.extend_from_slice(b"false"),
        Value::Number(number) => write_number(out, *number),
        Value::String(text) => write_string(out, text),
        Value::Array(items) => {
            out.push(b'[');
            for (index, item) in items.iter().enumerate() {
                if index > 0 {
                    out.push(b',');
                }
                write_value(out, item);
            }
            out.push(b']');
        }
        Value::Object(fields) => {
            out.push(b'{');
            for (index, (name, item)) in fields.iter().enumerate() {
                if index > 0 {
                    out.push(b',');
                }
                write_string(out, name);
                out.push(b':');
                write_value(out, item);
            }
            out.push(b'}');
        }
    }
}

/// `JSON.stringify` of a string, quotes included.
pub fn write_string(out: &mut Vec<u8>, value: &str) {
    out.push(b'"');
    for ch in value.chars() {
        match ch {
            '"' => out.extend_from_slice(b"\\\""),
            '\\' => out.extend_from_slice(b"\\\\"),
            '\u{0008}' => out.extend_from_slice(b"\\b"),
            '\u{0009}' => out.extend_from_slice(b"\\t"),
            '\u{000A}' => out.extend_from_slice(b"\\n"),
            '\u{000C}' => out.extend_from_slice(b"\\f"),
            '\u{000D}' => out.extend_from_slice(b"\\r"),
            control if (control as u32) < 0x20 => {
                const HEX: &[u8; 16] = b"0123456789abcdef";
                out.extend_from_slice(b"\\u00");
                let code = control as u32;
                out.push(HEX[(code >> 4) as usize]);
                out.push(HEX[(code & 0xF) as usize]);
            }
            other => {
                let mut buffer = [0u8; 4];
                out.extend_from_slice(other.encode_utf8(&mut buffer).as_bytes());
            }
        }
    }
    out.push(b'"');
}

/// `JSON.stringify` of a number. Every number this program writes is a non-negative integer
/// well below 1e21; that case is exact. Other finite values are written with Rust's shortest
/// round-trip digits, which need not match JavaScript's exponent notation.
pub fn write_number(out: &mut Vec<u8>, number: f64) {
    let digits = if number.is_finite() && number.fract() == 0.0 && number.abs() < 1e21 {
        format!("{}", number as i128)
    } else {
        format!("{number}")
    };
    out.extend_from_slice(digits.as_bytes());
}
