//! The SAX parser under `parse_bounded_xml`: a port of saxes 6.0.0 (`saxes.js`), configured
//! as `parseBoundedXml` configures it: `xmlns: true`, `fragment: false`, `position: false`,
//! and always with a text handler registered. The character classes (`is_s`, `is_char10`,
//! `is_char11`, the name classes) are those of xmlchars 2.2.0.
//!
//! This file is an altered version, not the original software: a port to Rust of saxes 6.0.0
//! (saxes.js) and of the character classes of xmlchars 2.2.0.
//!
//! The port keeps the shape of the original: a character-at-a-time state machine over UTF-16
//! code units, with the same states and the same recovery after a reported error. A reported
//! error does not stop the machine; what the listener does with it is the listener's business.
//! A listener method that fails stops the parse at once.
//!
//! Names follow saxes (`s_text` is `sText`, `NL_LIKE` is a carriage return or, under XML 1.1, a
//! NEL or line separator that the input turns into a line feed).
//!
//! Where the original keeps a plain object (`tag.attributes`, `tag.ns`), this port keeps a
//! vector in insertion order plus a search tree over the keys: the legacy code only ever looks
//! a key up or walks the values, and the order of `tag.ns` does not reach any answer (a
//! JavaScript object would list integer-like keys such as `xmlns:1` first; nothing in the
//! package reads that order).
//!
//! ---- saxes 6.0.0, LICENSE --------------------------------------------------------------------
//!
//! ```text
//! The ISC License
//!
//! Copyright (c) Contributors
//!
//! Permission to use, copy, modify, and/or distribute this software for any
//! purpose with or without fee is hereby granted, provided that the above
//! copyright notice and this permission notice appear in all copies.
//!
//! THE SOFTWARE IS PROVIDED "AS IS" AND THE AUTHOR DISCLAIMS ALL WARRANTIES
//! WITH REGARD TO THIS SOFTWARE INCLUDING ALL IMPLIED WARRANTIES OF
//! MERCHANTABILITY AND FITNESS. IN NO EVENT SHALL THE AUTHOR BE LIABLE FOR
//! ANY SPECIAL, DIRECT, INDIRECT, OR CONSEQUENTIAL DAMAGES OR ANY DAMAGES
//! WHATSOEVER RESULTING FROM LOSS OF USE, DATA OR PROFITS, WHETHER IN AN
//! ACTION OF CONTRACT, NEGLIGENCE OR OTHER TORTIOUS ACTION, ARISING OUT OF OR
//! IN CONNECTION WITH THE USE OR PERFORMANCE OF THIS SOFTWARE.
//!
//! ====
//!
//! The following license is the one that governed sax, from which saxes
//! was forked. Isaac Schlueter is not *directly* involved with saxes so
//! don't go bugging him for saxes issues.
//!
//! The ISC License
//!
//! Copyright (c) Isaac Z. Schlueter and Contributors
//!
//! Permission to use, copy, modify, and/or distribute this software for any
//! purpose with or without fee is hereby granted, provided that the above
//! copyright notice and this permission notice appear in all copies.
//!
//! THE SOFTWARE IS PROVIDED "AS IS" AND THE AUTHOR DISCLAIMS ALL WARRANTIES
//! WITH REGARD TO THIS SOFTWARE INCLUDING ALL IMPLIED WARRANTIES OF
//! MERCHANTABILITY AND FITNESS. IN NO EVENT SHALL THE AUTHOR BE LIABLE FOR
//! ANY SPECIAL, DIRECT, INDIRECT, OR CONSEQUENTIAL DAMAGES OR ANY DAMAGES
//! WHATSOEVER RESULTING FROM LOSS OF USE, DATA OR PROFITS, WHETHER IN AN
//! ACTION OF CONTRACT, NEGLIGENCE OR OTHER TORTIOUS ACTION, ARISING OUT OF OR
//! IN CONNECTION WITH THE USE OR PERFORMANCE OF THIS SOFTWARE.
//!
//! ====
//!
//! `String.fromCodePoint` by Mathias Bynens is no longer used, but it can
//! still be found in old commits. It was once used according to terms of
//! MIT License, as follows:
//!
//!     Copyright Mathias Bynens <https://mathiasbynens.be/>
//!
//!     Permission is hereby granted, free of charge, to any person obtaining
//!     a copy of this software and associated documentation files (the
//!     "Software"), to deal in the Software without restriction, including
//!     without limitation the rights to use, copy, modify, merge, publish,
//!     distribute, sublicense, and/or sell copies of the Software, and to
//!     permit persons to whom the Software is furnished to do so, subject to
//!     the following conditions:
//!
//!     The above copyright notice and this permission notice shall be
//!     included in all copies or substantial portions of the Software.
//!
//!     THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND,
//!     EXPRESS OR IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF
//!     MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE AND
//!     NONINFRINGEMENT. IN NO EVENT SHALL THE AUTHORS OR COPYRIGHT HOLDERS BE
//!     LIABLE FOR ANY CLAIM, DAMAGES OR OTHER LIABILITY, WHETHER IN AN ACTION
//!     OF CONTRACT, TORT OR OTHERWISE, ARISING FROM, OUT OF OR IN CONNECTION
//!     WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE SOFTWARE.
//! ```
//!
//! ---- xmlchars 2.2.0, LICENSE -----------------------------------------------------------------
//!
//! ```text
//! Copyright Louis-Dominique Dubeau and contributors to xmlchars
//!
//! Permission is hereby granted, free of charge, to any person obtaining a copy of
//! this software and associated documentation files (the "Software"), to deal in
//! the Software without restriction, including without limitation the rights to
//! use, copy, modify, merge, publish, distribute, sublicense, and/or sell copies of
//! the Software, and to permit persons to whom the Software is furnished to do so,
//! subject to the following conditions:
//!
//! The above copyright notice and this permission notice shall be included in all
//! copies or substantial portions of the Software.
//!
//! THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
//! IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY, FITNESS
//! FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE AUTHORS OR
//! COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER LIABILITY, WHETHER
//! IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM, OUT OF OR IN
//! CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE SOFTWARE.
//! ```

use std::collections::{BTreeMap, BTreeSet};
use std::rc::Rc;

use crate::ParseCode;

const XML_NAMESPACE: &str = "http://www.w3.org/XML/1998/namespace";
const XMLNS_NAMESPACE: &str = "http://www.w3.org/2000/xmlns/";

// Code values that are not characters.
const EOC: i32 = -1;
const NL_LIKE: i32 = -2;
const TAB: i32 = 9;
const NL: i32 = 0xa;
const CR: i32 = 0xd;
const SPACE: i32 = 0x20;
const BANG: i32 = 0x21;
const DQUOTE: i32 = 0x22;
const AMP: i32 = 0x26;
const SQUOTE: i32 = 0x27;
const MINUS: i32 = 0x2d;
const FORWARD_SLASH: i32 = 0x2f;
const SEMICOLON: i32 = 0x3b;
const LESS: i32 = 0x3c;
const EQUAL: i32 = 0x3d;
const GREATER: i32 = 0x3e;
const QUESTION: i32 = 0x3f;
const OPEN_BRACKET: i32 = 0x5b;
const CLOSE_BRACKET: i32 = 0x5d;
const NEL: i32 = 0x85;
const LS: i32 = 0x2028;

fn is_quote(c: i32) -> bool {
    c == DQUOTE || c == SQUOTE
}

const DOCTYPE_TERMINATOR: [i32; 5] = [DQUOTE, SQUOTE, OPEN_BRACKET, GREATER, 0];
const DTD_TERMINATOR: [i32; 4] = [DQUOTE, SQUOTE, LESS, CLOSE_BRACKET];
const XML_DECL_NAME_TERMINATOR: [i32; 6] = [EQUAL, QUESTION, SPACE, NL, CR, TAB];
const ATTRIB_VALUE_UNQUOTED_TERMINATOR: [i32; 7] = [SPACE, NL, CR, TAB, GREATER, AMP, LESS];

// --- character classes (xmlchars) -------------------------------------------------------------

/// XML 1.0 fifth edition, the `S` production.
fn is_s(c: i32) -> bool {
    c == SPACE || c == NL || c == CR || c == TAB
}

/// XML 1.0 fifth edition, the `Char` production. `None` is a value that did not parse.
fn is_char10(c: Option<f64>) -> bool {
    match c {
        None => false,
        Some(c) => {
            (c >= 0x20 as f64 && c <= 0xd7ff as f64)
                || c == NL as f64
                || c == CR as f64
                || c == TAB as f64
                || (c >= 0xe000 as f64 && c <= 0xfffd as f64)
                || (c >= 0x10000 as f64 && c <= 0x10ffff as f64)
        }
    }
}

/// XML 1.1 second edition, the `Char` production.
fn is_char11(c: Option<f64>) -> bool {
    match c {
        None => false,
        Some(c) => {
            (c >= 1.0 && c <= 0xd7ff as f64)
                || (c >= 0xe000 as f64 && c <= 0xfffd as f64)
                || (c >= 0x10000 as f64 && c <= 0x10ffff as f64)
        }
    }
}

fn is_name_start_char(c: i32) -> bool {
    (0x41..=0x5a).contains(&c)
        || (0x61..=0x7a).contains(&c)
        || c == 0x3a
        || c == 0x5f
        || c == 0x200c
        || c == 0x200d
        || (0xc0..=0xd6).contains(&c)
        || (0xd8..=0xf6).contains(&c)
        || (0xf8..=0x2ff).contains(&c)
        || (0x370..=0x37d).contains(&c)
        || (0x37f..=0x1fff).contains(&c)
        || (0x2070..=0x218f).contains(&c)
        || (0x2c00..=0x2fef).contains(&c)
        || (0x3001..=0xd7ff).contains(&c)
        || (0xf900..=0xfdcf).contains(&c)
        || (0xfdf0..=0xfffd).contains(&c)
        || (0x10000..=0xeffff).contains(&c)
}

fn is_name_char(c: i32) -> bool {
    is_name_start_char(c)
        || (0x30..=0x39).contains(&c)
        || c == 0x2d
        || c == 0x2e
        || c == 0xb7
        || (0x300..=0x36f).contains(&c)
        || (0x203f..=0x2040).contains(&c)
}

fn is_nc_name_start_char(c: i32) -> bool {
    (0x41..=0x5a).contains(&c)
        || c == 0x5f
        || (0x61..=0x7a).contains(&c)
        || (0xc0..=0xd6).contains(&c)
        || (0xd8..=0xf6).contains(&c)
        || (0xf8..=0x2ff).contains(&c)
        || (0x370..=0x37d).contains(&c)
        || (0x37f..=0x1fff).contains(&c)
        || (0x200c..=0x200d).contains(&c)
        || (0x2070..=0x218f).contains(&c)
        || (0x2c00..=0x2fef).contains(&c)
        || (0x3001..=0xd7ff).contains(&c)
        || (0xf900..=0xfdcf).contains(&c)
        || (0xfdf0..=0xfffd).contains(&c)
        || (0x10000..=0xeffff).contains(&c)
}

fn is_nc_name_char(c: i32) -> bool {
    is_nc_name_start_char(c)
        || c == 0x2d
        || c == 0x2e
        || (0x30..=0x39).contains(&c)
        || c == 0xb7
        || (0x300..=0x36f).contains(&c)
        || (0x203f..=0x2040).contains(&c)
}

// --- values -----------------------------------------------------------------------------------

/// A tag as saxes hands it to the handlers. `attributes` keeps insertion order and is keyed by
/// `name`, as the plain object of the original; `attribute_index` and `ns_index` are the
/// search trees over those keys, so that a lookup does not walk the vector.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct XmlTag {
    pub name: String,
    pub attributes: Vec<XmlAttribute>,
    /// Namespace declarations seen on this tag, as `prefix` → URI pairs in order, each with
    /// the URI's length in UTF-16 units (from the parser's table, see `Saxes::uri_length`).
    pub ns: Vec<(String, Rc<str>, u64)>,
    pub prefix: String,
    pub local: String,
    /// Shared with the declaration it comes from, as the original shares the string: a long
    /// URI declared once is not copied into every tag that uses it.
    pub uri: Rc<str>,
    pub is_self_closing: bool,
    attribute_index: BTreeMap<String, usize>,
    ns_index: BTreeMap<String, usize>,
}

impl XmlTag {
    /// `attributes[name] = attribute`: a repeated name keeps its place and takes the new value.
    fn set_attribute(&mut self, attribute: XmlAttribute) {
        match self.attribute_index.get(&attribute.name) {
            Some(&index) => self.attributes[index] = attribute,
            None => {
                self.attribute_index
                    .insert(attribute.name.clone(), self.attributes.len());
                self.attributes.push(attribute);
            }
        }
    }

    /// `tag.ns[prefix] = uri`: a repeated prefix keeps its place and takes the new URI.
    fn set_ns(&mut self, prefix: &str, uri: Rc<str>, utf16_len: u64) {
        match self.ns_index.get(prefix) {
            Some(&index) => self.ns[index] = (prefix.to_string(), uri, utf16_len),
            None => {
                self.ns_index.insert(prefix.to_string(), self.ns.len());
                self.ns.push((prefix.to_string(), uri, utf16_len));
            }
        }
    }

    /// A handle on the URI and its length, never a copy of the URI.
    fn ns_get(&self, prefix: &str) -> Option<(Rc<str>, u64)> {
        self.ns_index
            .get(prefix)
            .map(|&index| (Rc::clone(&self.ns[index].1), self.ns[index].2))
    }
}

#[derive(Clone, Debug, Default, PartialEq)]
pub struct XmlAttribute {
    pub name: String,
    pub prefix: String,
    pub local: String,
    pub value: String,
    /// Empty until the tag is complete (`opentagstart` and `attribute` see it unresolved).
    /// Shared with the declaration, like `XmlTag::uri`.
    pub uri: Rc<str>,
}

/// The key of the per-tag duplicate check, in place of the original's `{uri}local` string.
/// Two such keys are equal exactly when the strings would be. The length comes first so that
/// a comparison only reads the URI's content when the lengths match. The original adds each
/// key to a `Set`: one content hash for a key of up to 16383 units, a length-only one above;
/// `===` compares content only between equal lengths. Here a URI is read once per declaration.
#[derive(Debug, PartialEq, Eq)]
enum SeenKey {
    Plain(String),
    Prefixed(u64, Rc<str>, String),
}

/// The order of the keys only has to sort equal keys together, so it compares the URI by
/// content only between two different handles: the parser hands out one handle per content
/// (`Saxes::uri_length`), and a tag's own attributes share its declarations' handles, so the
/// usual comparison stops at the length. Equal contents under different handles still compare
/// equal, as `Eq` says.
impl Ord for SeenKey {
    fn cmp(&self, other: &Self) -> std::cmp::Ordering {
        use std::cmp::Ordering;
        match (self, other) {
            (SeenKey::Plain(a), SeenKey::Plain(b)) => a.cmp(b),
            (SeenKey::Plain(_), SeenKey::Prefixed(..)) => Ordering::Less,
            (SeenKey::Prefixed(..), SeenKey::Plain(_)) => Ordering::Greater,
            (
                SeenKey::Prefixed(len_a, uri_a, local_a),
                SeenKey::Prefixed(len_b, uri_b, local_b),
            ) => len_a
                .cmp(len_b)
                .then_with(|| {
                    if Rc::ptr_eq(uri_a, uri_b) {
                        Ordering::Equal
                    } else {
                        uri_a.as_ref().cmp(uri_b.as_ref())
                    }
                })
                .then_with(|| local_a.cmp(local_b)),
        }
    }
}

impl PartialOrd for SeenKey {
    fn partial_cmp(&self, other: &Self) -> Option<std::cmp::Ordering> {
        Some(self.cmp(other))
    }
}

#[derive(Clone, Debug, Default, PartialEq)]
pub struct XmlDecl {
    pub version: Option<String>,
    pub encoding: Option<String>,
    pub standalone: Option<String>,
}

// --- the parser ---------------------------------------------------------------------------------

/// What the parser reports. Every method may stop the parse with a code of its own; `error`
/// is the parser complaining, which the listener may merely note.
pub trait SaxListener {
    fn xmldecl(&mut self, _decl: &XmlDecl) -> Result<(), ParseCode> {
        Ok(())
    }
    fn text(&mut self, _value: &str) -> Result<(), ParseCode> {
        Ok(())
    }
    fn cdata(&mut self, _value: &str) -> Result<(), ParseCode> {
        Ok(())
    }
    fn comment(&mut self, _value: &str) -> Result<(), ParseCode> {
        Ok(())
    }
    fn opentagstart(&mut self, _tag: &XmlTag) -> Result<(), ParseCode> {
        Ok(())
    }
    fn attribute(&mut self, _attribute: &XmlAttribute) -> Result<(), ParseCode> {
        Ok(())
    }
    fn opentag(&mut self, _tag: &XmlTag) -> Result<(), ParseCode> {
        Ok(())
    }
    fn closetag(&mut self, _tag: &XmlTag) -> Result<(), ParseCode> {
        Ok(())
    }
    fn end(&mut self) -> Result<(), ParseCode> {
        Ok(())
    }
    /// The parser found something wrong. It goes on parsing; the listener decides what that
    /// means.
    fn error(&mut self);
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum State {
    Begin,
    BeginWhitespace,
    Doctype,
    DoctypeQuote,
    Dtd,
    DtdQuoted,
    DtdOpenWaka,
    DtdOpenWakaBang,
    DtdComment,
    DtdCommentEnding,
    DtdCommentEnded,
    DtdPi,
    DtdPiEnding,
    Text,
    Entity,
    OpenWaka,
    OpenWakaBang,
    Comment,
    CommentEnding,
    CommentEnded,
    Cdata,
    CdataEnding,
    CdataEnding2,
    PiFirstChar,
    PiRest,
    PiBody,
    PiEnding,
    XmlDeclNameStart,
    XmlDeclName,
    XmlDeclEq,
    XmlDeclValueStart,
    XmlDeclValue,
    XmlDeclSeparator,
    XmlDeclEnding,
    OpenTag,
    OpenTagSlash,
    Attrib,
    AttribName,
    AttribNameSawWhite,
    AttribValue,
    AttribValueQuoted,
    AttribValueClosed,
    AttribValueUnquoted,
    CloseTag,
    CloseTagSawWhite,
}

const FORBIDDEN_START: u8 = 0;
const FORBIDDEN_BRACKET: u8 = 1;
const FORBIDDEN_BRACKET_BRACKET: u8 = 2;

type HandlerResult = Result<(), ParseCode>;

/// The saxes state machine.
#[derive(Debug)]
pub struct Saxes {
    xml11: bool,
    state: State,
    open_waka_bang: String,
    text: String,
    name: String,
    pi_target: String,
    entity: String,
    q: Option<i32>,
    tags: Vec<XmlTag>,
    /// The namespace declarations of the open tags (`tags`), by prefix, innermost last: what
    /// `resolve` looks through in one step, where the original reads `tags[i].ns[prefix]`
    /// once per level. A tag being opened keeps its own declarations in `tag` until it is
    /// pushed, and a self-closing tag is never pushed, so its declarations never get here.
    bindings: BTreeMap<String, Vec<(Rc<str>, u64)>>,
    tag: Option<XmlTag>,
    chunk: Vec<u16>,
    i: usize,
    prev_i: usize,
    carried_from_previous: Option<u16>,
    forbidden_state: u8,
    attrib_list: Vec<XmlAttribute>,
    reported_text_before_root: bool,
    reported_text_after_root: bool,
    closed_root: bool,
    saw_root: bool,
    xml_decl_possible: bool,
    xml_decl_expects: Vec<&'static str>,
    entity_return_state: Option<State>,
    xml_decl: XmlDecl,
    /// URI content → length in UTF-16 units, measured once per declaration.
    uri_lengths: BTreeMap<Rc<str>, u64>,
}

impl Default for Saxes {
    fn default() -> Saxes {
        Saxes::new()
    }
}

impl Saxes {
    pub fn new() -> Saxes {
        Saxes {
            xml11: false,
            state: State::Begin,
            open_waka_bang: String::new(),
            text: String::new(),
            name: String::new(),
            pi_target: String::new(),
            entity: String::new(),
            q: None,
            tags: Vec::new(),
            tag: None,
            chunk: Vec::new(),
            i: 0,
            prev_i: 0,
            carried_from_previous: None,
            forbidden_state: FORBIDDEN_START,
            attrib_list: Vec::new(),
            reported_text_before_root: false,
            reported_text_after_root: false,
            closed_root: false,
            saw_root: false,
            xml_decl_possible: true,
            xml_decl_expects: vec!["version"],
            entity_return_state: None,
            xml_decl: XmlDecl::default(),
            uri_lengths: BTreeMap::new(),
            bindings: BTreeMap::new(),
        }
    }

    /// `write(chunk)`: feed one piece of the document. A trailing carriage return or high
    /// surrogate is held back for the next piece.
    pub fn write<L: SaxListener>(
        &mut self,
        listener: &mut L,
        chunk: &[u16],
        end: bool,
    ) -> HandlerResult {
        let mut chunk: Vec<u16> = chunk.to_vec();
        if let Some(carried) = self.carried_from_previous.take() {
            let mut joined = Vec::with_capacity(chunk.len() + 1);
            joined.push(carried);
            joined.extend_from_slice(&chunk);
            chunk = joined;
        }
        let mut limit = chunk.len();
        if !end
            && matches!(
                chunk.last(),
                Some(&last) if last == CR as u16 || (0xd800..=0xdbff).contains(&last)
            )
        {
            self.carried_from_previous = chunk.pop();
            limit -= 1;
        }
        self.chunk = chunk;
        self.i = 0;
        while self.i < limit {
            self.step(listener)?;
        }
        if end {
            self.end(listener)?;
        }
        Ok(())
    }

    /// `close()`: the end of the document.
    pub fn close<L: SaxListener>(&mut self, listener: &mut L) -> HandlerResult {
        self.write(listener, &[], true)
    }

    fn step<L: SaxListener>(&mut self, listener: &mut L) -> HandlerResult {
        match self.state {
            State::Begin => self.s_begin(listener),
            State::BeginWhitespace => self.s_begin_whitespace(listener),
            State::Doctype => self.s_doctype(listener),
            State::DoctypeQuote => self.s_doctype_quote(listener),
            State::Dtd => self.s_dtd(listener),
            State::DtdQuoted => self.s_dtd_quoted(listener),
            State::DtdOpenWaka => self.s_dtd_open_waka(listener),
            State::DtdOpenWakaBang => self.s_dtd_open_waka_bang(listener),
            State::DtdComment => self.s_dtd_comment(listener),
            State::DtdCommentEnding => self.s_dtd_comment_ending(listener),
            State::DtdCommentEnded => self.s_dtd_comment_ended(listener),
            State::DtdPi => self.s_dtd_pi(listener),
            State::DtdPiEnding => self.s_dtd_pi_ending(listener),
            State::Text => self.s_text(listener),
            State::Entity => self.s_entity(listener),
            State::OpenWaka => self.s_open_waka(listener),
            State::OpenWakaBang => self.s_open_waka_bang(listener),
            State::Comment => self.s_comment(listener),
            State::CommentEnding => self.s_comment_ending(listener),
            State::CommentEnded => self.s_comment_ended(listener),
            State::Cdata => self.s_cdata(listener),
            State::CdataEnding => self.s_cdata_ending(listener),
            State::CdataEnding2 => self.s_cdata_ending2(listener),
            State::PiFirstChar => self.s_pi_first_char(listener),
            State::PiRest => self.s_pi_rest(listener),
            State::PiBody => self.s_pi_body(listener),
            State::PiEnding => self.s_pi_ending(listener),
            State::XmlDeclNameStart => self.s_xml_decl_name_start(listener),
            State::XmlDeclName => self.s_xml_decl_name(listener),
            State::XmlDeclEq => self.s_xml_decl_eq(listener),
            State::XmlDeclValueStart => self.s_xml_decl_value_start(listener),
            State::XmlDeclValue => self.s_xml_decl_value(listener),
            State::XmlDeclSeparator => self.s_xml_decl_separator(listener),
            State::XmlDeclEnding => self.s_xml_decl_ending(listener),
            State::OpenTag => self.s_open_tag(listener),
            State::OpenTagSlash => self.s_open_tag_slash(listener),
            State::Attrib => self.s_attrib(listener),
            State::AttribName => self.s_attrib_name(listener),
            State::AttribNameSawWhite => self.s_attrib_name_saw_white(listener),
            State::AttribValue => self.s_attrib_value(listener),
            State::AttribValueQuoted => self.s_attrib_value_quoted(listener),
            State::AttribValueClosed => self.s_attrib_value_closed(listener),
            State::AttribValueUnquoted => self.s_attrib_value_unquoted(listener),
            State::CloseTag => self.s_close_tag(listener),
            State::CloseTagSawWhite => self.s_close_tag_saw_white(listener),
        }
    }

    /// The parser found something wrong: report it and carry on.
    fn fail<L: SaxListener>(&mut self, listener: &mut L) {
        listener.error();
    }

    fn code_unit(&self, index: usize) -> Option<u16> {
        self.chunk.get(index).copied()
    }

    /// `chunk.slice(from, to)` as a Rust string. The input is well-formed UTF-16 and every
    /// index the parser uses falls on a character boundary, so the conversion is exact.
    fn slice(&self, from: usize, to: usize) -> String {
        let to = to.min(self.chunk.len());
        if from >= to {
            return String::new();
        }
        String::from_utf16_lossy(&self.chunk[from..to])
    }

    /// `this.text += chunk.slice(from, to)`.
    fn text_slice(&mut self, from: usize, to: usize) {
        let piece = self.slice(from, to);
        self.text.push_str(&piece);
    }

    /// `this.text += String.fromCodePoint(c)`.
    fn push_code(&mut self, c: i32) {
        if c >= 0 {
            if let Some(character) = char::from_u32(c as u32) {
                self.text.push(character);
            }
        }
    }

    /// Get one code point, XML 1.0 rules. A carriage return comes back as `NL_LIKE` and a
    /// `\r\n` pair is a single line feed.
    fn get_code10(&mut self, listener: &mut impl SaxListener) -> i32 {
        let i = self.i;
        self.prev_i = i;
        self.i = i + 1;
        let Some(code) = self.code_unit(i) else {
            return EOC;
        };
        let code = i32::from(code);
        if code < 0xd800 {
            if code >= SPACE || code == TAB {
                return code;
            }
            match code {
                NL => NL,
                CR => {
                    if self.code_unit(i + 1) == Some(NL as u16) {
                        self.i = i + 2;
                    }
                    NL_LIKE
                }
                _ => {
                    self.fail(listener);
                    code
                }
            }
        } else if code > 0xdbff {
            if !(0xe000..=0xfffd).contains(&code) {
                self.fail(listener);
            }
            code
        } else {
            let low = i32::from(self.code_unit(i + 1).unwrap_or(0));
            let final_code = 0x10000 + (code - 0xd800) * 0x400 + (low - 0xdc00);
            self.i = i + 2;
            if final_code > 0x10ffff {
                self.fail(listener);
            }
            final_code
        }
    }

    /// Get one code point, XML 1.1 rules: NEL and the line separator are line ends too.
    fn get_code11(&mut self, listener: &mut impl SaxListener) -> i32 {
        let i = self.i;
        self.prev_i = i;
        self.i = i + 1;
        let Some(code) = self.code_unit(i) else {
            return EOC;
        };
        let code = i32::from(code);
        if code < 0xd800 {
            if (code > 0x1f && code < 0x7f) || (code > 0x9f && code != LS) || code == TAB {
                return code;
            }
            match code {
                NL => NL,
                CR => {
                    let next = i32::from(self.code_unit(i + 1).unwrap_or(0));
                    if next == NL || next == NEL {
                        self.i = i + 2;
                    }
                    NL_LIKE
                }
                NEL | LS => NL_LIKE,
                _ => {
                    self.fail(listener);
                    code
                }
            }
        } else if code > 0xdbff {
            if !(0xe000..=0xfffd).contains(&code) {
                self.fail(listener);
            }
            code
        } else {
            let low = i32::from(self.code_unit(i + 1).unwrap_or(0));
            let final_code = 0x10000 + (code - 0xd800) * 0x400 + (low - 0xdc00);
            self.i = i + 2;
            if final_code > 0x10ffff {
                self.fail(listener);
            }
            final_code
        }
    }

    fn get_code(&mut self, listener: &mut impl SaxListener) -> i32 {
        if self.xml11 {
            self.get_code11(listener)
        } else {
            self.get_code10(listener)
        }
    }

    /// Like `get_code`, with `NL_LIKE` normalized to `NL`.
    fn get_code_norm(&mut self, listener: &mut impl SaxListener) -> i32 {
        let c = self.get_code(listener);
        if c == NL_LIKE {
            NL
        } else {
            c
        }
    }

    fn unget(&mut self) {
        self.i = self.prev_i;
    }

    /// Capture characters into `text` until one of `chars`. Returns the character that ended
    /// the capture, or `EOC` at the end of the chunk. A `NL_LIKE` is captured as a line feed.
    fn capture_to(&mut self, listener: &mut impl SaxListener, chars: &[i32]) -> i32 {
        let mut start = self.i;
        loop {
            let c = self.get_code(listener);
            let is_nl_like = c == NL_LIKE;
            let final_code = if is_nl_like { NL } else { c };
            if final_code == EOC || chars.contains(&final_code) {
                let prev = self.prev_i;
                self.text_slice(start, prev);
                return final_code;
            }
            if is_nl_like {
                let prev = self.prev_i;
                self.text_slice(start, prev);
                self.text.push('\n');
                start = self.i;
            }
        }
    }

    /// Capture into `text` until `terminal`. Returns whether the terminal was seen.
    fn capture_to_char(&mut self, listener: &mut impl SaxListener, terminal: i32) -> bool {
        let mut start = self.i;
        loop {
            let c = self.get_code(listener);
            if c == EOC {
                let end = self.chunk.len();
                self.text_slice(start, end);
                return false;
            }
            if c == NL_LIKE {
                let prev = self.prev_i;
                self.text_slice(start, prev);
                self.text.push('\n');
                start = self.i;
            } else if c == terminal {
                let prev = self.prev_i;
                self.text_slice(start, prev);
                return true;
            }
        }
    }

    /// Capture name characters into `name`. Returns the character that failed the test.
    fn capture_name_chars(&mut self, listener: &mut impl SaxListener) -> i32 {
        let start = self.i;
        loop {
            let c = self.get_code(listener);
            if !is_name_char(c) {
                let end = if c == EOC {
                    self.chunk.len()
                } else {
                    self.prev_i
                };
                let piece = self.slice(start, end);
                self.name.push_str(&piece);
                return if c == NL_LIKE { NL } else { c };
            }
        }
    }

    fn skip_spaces(&mut self, listener: &mut impl SaxListener) -> i32 {
        loop {
            let c = self.get_code_norm(listener);
            if c == EOC || !is_s(c) {
                return c;
            }
        }
    }
}

impl Saxes {
    // --- state handlers -----------------------------------------------------------------------

    fn s_begin(&mut self, _listener: &mut impl SaxListener) -> HandlerResult {
        // A byte order mark at the very start is ignored.
        if self.code_unit(0) == Some(0xfeff) {
            self.i += 1;
        }
        self.state = State::BeginWhitespace;
        Ok(())
    }

    fn s_begin_whitespace(&mut self, listener: &mut impl SaxListener) -> HandlerResult {
        let i_before = self.i;
        let c = self.skip_spaces(listener);
        if self.prev_i != i_before {
            self.xml_decl_possible = false;
        }
        match c {
            LESS => self.state = State::OpenWaka,
            EOC => {}
            _ => {
                self.unget();
                self.state = State::Text;
                self.xml_decl_possible = false;
            }
        }
        Ok(())
    }

    fn s_doctype(&mut self, listener: &mut impl SaxListener) -> HandlerResult {
        let c = self.capture_to(listener, &DOCTYPE_TERMINATOR);
        match c {
            GREATER => {
                // saxes reports the doctype here, and parseBoundedXml fails the parse on that
                // report, so the parse ends with UNSUPPORTED right now.
                self.text.clear();
                return Err(ParseCode::Unsupported);
            }
            EOC => {}
            _ => {
                self.push_code(c);
                if c == OPEN_BRACKET {
                    self.state = State::Dtd;
                } else if is_quote(c) {
                    self.state = State::DoctypeQuote;
                    self.q = Some(c);
                }
            }
        }
        Ok(())
    }

    fn s_doctype_quote(&mut self, listener: &mut impl SaxListener) -> HandlerResult {
        let q = self.q.unwrap_or(0);
        if self.capture_to_char(listener, q) {
            self.push_code(q);
            self.q = None;
            self.state = State::Doctype;
        }
        Ok(())
    }

    fn s_dtd(&mut self, listener: &mut impl SaxListener) -> HandlerResult {
        let c = self.capture_to(listener, &DTD_TERMINATOR);
        if c == EOC {
            return Ok(());
        }
        self.push_code(c);
        if c == CLOSE_BRACKET {
            self.state = State::Doctype;
        } else if c == LESS {
            self.state = State::DtdOpenWaka;
        } else if is_quote(c) {
            self.state = State::DtdQuoted;
            self.q = Some(c);
        }
        Ok(())
    }

    fn s_dtd_quoted(&mut self, listener: &mut impl SaxListener) -> HandlerResult {
        let q = self.q.unwrap_or(0);
        if self.capture_to_char(listener, q) {
            self.push_code(q);
            self.state = State::Dtd;
            self.q = None;
        }
        Ok(())
    }

    fn s_dtd_open_waka(&mut self, listener: &mut impl SaxListener) -> HandlerResult {
        let c = self.get_code_norm(listener);
        self.push_code(c);
        match c {
            BANG => {
                self.state = State::DtdOpenWakaBang;
                self.open_waka_bang.clear();
            }
            QUESTION => self.state = State::DtdPi,
            _ => self.state = State::Dtd,
        }
        Ok(())
    }

    fn s_dtd_open_waka_bang(&mut self, listener: &mut impl SaxListener) -> HandlerResult {
        let c = self.get_code_norm(listener);
        if c >= 0 {
            if let Some(character) = char::from_u32(c as u32) {
                self.open_waka_bang.push(character);
                self.text.push(character);
            }
        }
        if self.open_waka_bang != "-" {
            self.state = if self.open_waka_bang == "--" {
                State::DtdComment
            } else {
                State::Dtd
            };
            self.open_waka_bang.clear();
        }
        Ok(())
    }

    fn s_dtd_comment(&mut self, listener: &mut impl SaxListener) -> HandlerResult {
        if self.capture_to_char(listener, MINUS) {
            self.text.push('-');
            self.state = State::DtdCommentEnding;
        }
        Ok(())
    }

    fn s_dtd_comment_ending(&mut self, listener: &mut impl SaxListener) -> HandlerResult {
        let c = self.get_code_norm(listener);
        self.push_code(c);
        self.state = if c == MINUS {
            State::DtdCommentEnded
        } else {
            State::DtdComment
        };
        Ok(())
    }

    fn s_dtd_comment_ended(&mut self, listener: &mut impl SaxListener) -> HandlerResult {
        let c = self.get_code_norm(listener);
        self.push_code(c);
        if c == GREATER {
            self.state = State::Dtd;
        } else {
            self.fail(listener);
            self.state = State::DtdComment;
        }
        Ok(())
    }

    fn s_dtd_pi(&mut self, listener: &mut impl SaxListener) -> HandlerResult {
        if self.capture_to_char(listener, QUESTION) {
            self.text.push('?');
            self.state = State::DtdPiEnding;
        }
        Ok(())
    }

    fn s_dtd_pi_ending(&mut self, listener: &mut impl SaxListener) -> HandlerResult {
        let c = self.get_code_norm(listener);
        self.push_code(c);
        if c == GREATER {
            self.state = State::Dtd;
        }
        Ok(())
    }

    fn s_text(&mut self, listener: &mut impl SaxListener) -> HandlerResult {
        if !self.tags.is_empty() {
            self.handle_text_in_root(listener)
        } else {
            self.handle_text_outside_root(listener)
        }
    }

    fn s_entity(&mut self, listener: &mut impl SaxListener) -> HandlerResult {
        let mut start = self.i;
        loop {
            match self.get_code(listener) {
                NL_LIKE => {
                    let prev = self.prev_i;
                    let piece = self.slice(start, prev);
                    self.entity.push_str(&piece);
                    self.entity.push('\n');
                    start = self.i;
                }
                SEMICOLON => {
                    let return_state = self.entity_return_state;
                    let prev = self.prev_i;
                    let piece = self.slice(start, prev);
                    let entity = format!("{}{}", self.entity, piece);
                    let parsed = if entity.is_empty() {
                        self.fail(listener);
                        "&;".to_string()
                    } else {
                        let parsed = self.parse_entity(listener, &entity);
                        self.entity.clear();
                        parsed
                    };
                    self.state = return_state.unwrap_or(State::Text);
                    // parseBoundedXml always registers a text handler, so the text is kept.
                    self.text.push_str(&parsed);
                    return Ok(());
                }
                EOC => {
                    let end = self.chunk.len();
                    let piece = self.slice(start, end);
                    self.entity.push_str(&piece);
                    return Ok(());
                }
                _ => {}
            }
        }
    }

    fn s_open_waka(&mut self, listener: &mut impl SaxListener) -> HandlerResult {
        let c = self.get_code(listener);
        if is_name_start_char(c) {
            self.state = State::OpenTag;
            self.unget();
            self.xml_decl_possible = false;
        } else {
            match c {
                FORWARD_SLASH => {
                    self.state = State::CloseTag;
                    self.xml_decl_possible = false;
                }
                BANG => {
                    self.state = State::OpenWakaBang;
                    self.open_waka_bang.clear();
                    self.xml_decl_possible = false;
                }
                QUESTION => self.state = State::PiFirstChar,
                _ => {
                    self.fail(listener);
                    self.state = State::Text;
                    self.xml_decl_possible = false;
                }
            }
        }
        Ok(())
    }

    fn text_outside_root_error(&mut self, listener: &mut impl SaxListener) {
        if !self.saw_root && !self.reported_text_before_root {
            self.fail(listener);
            self.reported_text_before_root = true;
        }
        if self.closed_root && !self.reported_text_after_root {
            self.fail(listener);
            self.reported_text_after_root = true;
        }
    }

    fn s_open_waka_bang(&mut self, listener: &mut impl SaxListener) -> HandlerResult {
        let c = self.get_code_norm(listener);
        if c >= 0 {
            if let Some(character) = char::from_u32(c as u32) {
                self.open_waka_bang.push(character);
            }
        }
        match self.open_waka_bang.as_str() {
            "[CDATA[" => {
                self.text_outside_root_error(listener);
                self.state = State::Cdata;
                self.open_waka_bang.clear();
            }
            "--" => {
                self.state = State::Comment;
                self.open_waka_bang.clear();
            }
            "DOCTYPE" => {
                self.state = State::Doctype;
                if self.saw_root {
                    self.fail(listener);
                }
                self.open_waka_bang.clear();
            }
            _ => {
                // 7 is the UTF-16 length of the longest of the strings above.
                if self.open_waka_bang.encode_utf16().take(7).count() >= 7 {
                    self.fail(listener);
                }
            }
        }
        Ok(())
    }

    fn s_comment(&mut self, listener: &mut impl SaxListener) -> HandlerResult {
        if self.capture_to_char(listener, MINUS) {
            self.state = State::CommentEnding;
        }
        Ok(())
    }

    fn s_comment_ending(&mut self, listener: &mut impl SaxListener) -> HandlerResult {
        let c = self.get_code_norm(listener);
        if c == MINUS {
            self.state = State::CommentEnded;
            let text = std::mem::take(&mut self.text);
            listener.comment(&text)?;
            Ok(())
        } else {
            self.text.push('-');
            self.push_code(c);
            self.state = State::Comment;
            Ok(())
        }
    }

    fn s_comment_ended(&mut self, listener: &mut impl SaxListener) -> HandlerResult {
        let c = self.get_code_norm(listener);
        if c != GREATER {
            self.fail(listener);
            self.text.push_str("--");
            self.push_code(c);
            self.state = State::Comment;
        } else {
            self.state = State::Text;
        }
        Ok(())
    }

    fn s_cdata(&mut self, listener: &mut impl SaxListener) -> HandlerResult {
        if self.capture_to_char(listener, CLOSE_BRACKET) {
            self.state = State::CdataEnding;
        }
        Ok(())
    }

    fn s_cdata_ending(&mut self, listener: &mut impl SaxListener) -> HandlerResult {
        let c = self.get_code_norm(listener);
        if c == CLOSE_BRACKET {
            self.state = State::CdataEnding2;
        } else {
            self.text.push(']');
            self.push_code(c);
            self.state = State::Cdata;
        }
        Ok(())
    }

    fn s_cdata_ending2(&mut self, listener: &mut impl SaxListener) -> HandlerResult {
        let c = self.get_code_norm(listener);
        match c {
            GREATER => {
                let text = std::mem::take(&mut self.text);
                listener.cdata(&text)?;
                self.state = State::Text;
            }
            CLOSE_BRACKET => self.text.push(']'),
            _ => {
                self.text.push_str("]]");
                self.push_code(c);
                self.state = State::Cdata;
            }
        }
        Ok(())
    }
}

impl Saxes {
    fn s_pi_first_char(&mut self, listener: &mut impl SaxListener) -> HandlerResult {
        let c = self.get_code_norm(listener);
        if is_nc_name_start_char(c) {
            self.push_to_target(c);
            self.state = State::PiRest;
        } else if c == QUESTION || is_s(c) {
            self.fail(listener);
            self.state = if c == QUESTION {
                State::PiEnding
            } else {
                State::PiBody
            };
        } else {
            self.fail(listener);
            self.push_to_target(c);
            self.state = State::PiRest;
        }
        Ok(())
    }

    fn push_to_target(&mut self, c: i32) {
        if c >= 0 {
            if let Some(character) = char::from_u32(c as u32) {
                self.pi_target.push(character);
            }
        }
    }

    fn s_pi_rest(&mut self, listener: &mut impl SaxListener) -> HandlerResult {
        let start = self.i;
        loop {
            let c = self.get_code_norm(listener);
            if c == EOC {
                let end = self.chunk.len();
                let piece = self.slice(start, end);
                self.pi_target.push_str(&piece);
                return Ok(());
            }
            if !is_nc_name_char(c) {
                let prev = self.prev_i;
                let piece = self.slice(start, prev);
                self.pi_target.push_str(&piece);
                let is_question = c == QUESTION;
                if is_question || is_s(c) {
                    if self.pi_target == "xml" {
                        if !self.xml_decl_possible {
                            self.fail(listener);
                        }
                        self.state = if is_question {
                            State::XmlDeclEnding
                        } else {
                            State::XmlDeclNameStart
                        };
                    } else {
                        self.state = if is_question {
                            State::PiEnding
                        } else {
                            State::PiBody
                        };
                    }
                } else {
                    self.fail(listener);
                    self.push_to_target(c);
                }
                return Ok(());
            }
        }
    }

    fn s_pi_body(&mut self, listener: &mut impl SaxListener) -> HandlerResult {
        if self.text.is_empty() {
            let c = self.get_code_norm(listener);
            if c == QUESTION {
                self.state = State::PiEnding;
            } else if !is_s(c) {
                self.push_code(c);
            }
        } else if self.capture_to_char(listener, QUESTION) {
            self.state = State::PiEnding;
        }
        Ok(())
    }

    fn s_pi_ending(&mut self, listener: &mut impl SaxListener) -> HandlerResult {
        let c = self.get_code_norm(listener);
        if c == GREATER {
            // saxes reports the processing instruction here (after failing a target named
            // like the XML declaration, case-insensitively), and parseBoundedXml fails the
            // parse on that report, so the parse ends with UNSUPPORTED right now.
            if crate::zip::javascript_to_lower_case(&self.pi_target) == "xml" {
                self.fail(listener);
            }
            return Err(ParseCode::Unsupported);
        } else if c == QUESTION {
            self.text.push('?');
        } else {
            self.text.push('?');
            self.push_code(c);
            self.state = State::PiBody;
        }
        self.xml_decl_possible = false;
        Ok(())
    }

    fn s_xml_decl_name_start(&mut self, listener: &mut impl SaxListener) -> HandlerResult {
        let c = self.skip_spaces(listener);
        if c == QUESTION {
            self.state = State::XmlDeclEnding;
            return Ok(());
        }
        if c != EOC {
            self.state = State::XmlDeclName;
            self.name.clear();
            self.push_name(c);
        }
        Ok(())
    }

    fn push_name(&mut self, c: i32) {
        if c >= 0 {
            if let Some(character) = char::from_u32(c as u32) {
                self.name.push(character);
            }
        }
    }

    fn s_xml_decl_name(&mut self, listener: &mut impl SaxListener) -> HandlerResult {
        let c = self.capture_to(listener, &XML_DECL_NAME_TERMINATOR);
        if c == QUESTION {
            self.state = State::XmlDeclEnding;
            let text = std::mem::take(&mut self.text);
            self.name.push_str(&text);
            self.fail(listener);
            return Ok(());
        }
        if !(is_s(c) || c == EQUAL) {
            return Ok(());
        }
        let text = std::mem::take(&mut self.text);
        self.name.push_str(&text);
        if !self.xml_decl_expects.contains(&self.name.as_str()) {
            self.fail(listener);
        }
        self.state = if c == EQUAL {
            State::XmlDeclValueStart
        } else {
            State::XmlDeclEq
        };
        Ok(())
    }

    fn s_xml_decl_eq(&mut self, listener: &mut impl SaxListener) -> HandlerResult {
        let c = self.get_code_norm(listener);
        if c == QUESTION {
            self.state = State::XmlDeclEnding;
            self.fail(listener);
            return Ok(());
        }
        if is_s(c) {
            return Ok(());
        }
        if c != EQUAL {
            self.fail(listener);
        }
        self.state = State::XmlDeclValueStart;
        Ok(())
    }

    fn s_xml_decl_value_start(&mut self, listener: &mut impl SaxListener) -> HandlerResult {
        let c = self.get_code_norm(listener);
        if c == QUESTION {
            self.state = State::XmlDeclEnding;
            self.fail(listener);
            return Ok(());
        }
        if is_s(c) {
            return Ok(());
        }
        if !is_quote(c) {
            self.fail(listener);
            self.q = Some(SPACE);
        } else {
            self.q = Some(c);
        }
        self.state = State::XmlDeclValue;
        Ok(())
    }

    fn s_xml_decl_value(&mut self, listener: &mut impl SaxListener) -> HandlerResult {
        let terminators = [self.q.unwrap_or(0), QUESTION];
        let c = self.capture_to(listener, &terminators);
        if c == QUESTION {
            self.state = State::XmlDeclEnding;
            self.text.clear();
            self.fail(listener);
            return Ok(());
        }
        if c == EOC {
            return Ok(());
        }
        let value = std::mem::take(&mut self.text);
        match self.name.as_str() {
            "version" => {
                self.xml_decl_expects = vec!["encoding", "standalone"];
                if !is_version(&value) {
                    self.fail(listener);
                } else {
                    self.xml11 = value != "1.0";
                }
                self.xml_decl.version = Some(value);
            }
            "encoding" => {
                if !is_encoding(&value) {
                    self.fail(listener);
                }
                self.xml_decl_expects = vec!["standalone"];
                self.xml_decl.encoding = Some(value);
            }
            "standalone" => {
                if value != "yes" && value != "no" {
                    self.fail(listener);
                }
                self.xml_decl_expects.clear();
                self.xml_decl.standalone = Some(value);
            }
            _ => {}
        }
        self.name.clear();
        self.state = State::XmlDeclSeparator;
        Ok(())
    }

    fn s_xml_decl_separator(&mut self, listener: &mut impl SaxListener) -> HandlerResult {
        let c = self.get_code_norm(listener);
        if c == QUESTION {
            self.state = State::XmlDeclEnding;
            return Ok(());
        }
        if !is_s(c) {
            self.fail(listener);
            self.unget();
        }
        self.state = State::XmlDeclNameStart;
        Ok(())
    }

    fn s_xml_decl_ending(&mut self, listener: &mut impl SaxListener) -> HandlerResult {
        let c = self.get_code_norm(listener);
        if c == GREATER {
            if self.pi_target != "xml"
                || (self.name != "version" && self.xml_decl_expects.contains(&"version"))
            {
                self.fail(listener);
            }
            listener.xmldecl(&self.xml_decl)?;
            self.name.clear();
            self.pi_target.clear();
            self.text.clear();
            self.state = State::Text;
        } else {
            self.fail(listener);
        }
        self.xml_decl_possible = false;
        Ok(())
    }

    fn s_open_tag(&mut self, listener: &mut impl SaxListener) -> HandlerResult {
        let c = self.capture_name_chars(listener);
        if c == EOC {
            return Ok(());
        }
        let tag = XmlTag {
            name: std::mem::take(&mut self.name),
            ..XmlTag::default()
        };
        self.tag = Some(tag);
        {
            let tag = self.tag.as_ref().expect("the tag was just created");
            listener.opentagstart(tag)?;
        }
        self.saw_root = true;
        if self.closed_root {
            self.fail(listener);
        }
        match c {
            GREATER => self.open_tag(listener)?,
            FORWARD_SLASH => self.state = State::OpenTagSlash,
            _ => {
                if !is_s(c) {
                    self.fail(listener);
                }
                self.state = State::Attrib;
            }
        }
        Ok(())
    }

    fn s_open_tag_slash(&mut self, listener: &mut impl SaxListener) -> HandlerResult {
        if self.get_code(listener) == GREATER {
            self.open_self_closing_tag(listener)?;
        } else {
            self.fail(listener);
            self.state = State::Attrib;
        }
        Ok(())
    }

    fn s_attrib(&mut self, listener: &mut impl SaxListener) -> HandlerResult {
        let c = self.skip_spaces(listener);
        if c == EOC {
            return Ok(());
        }
        if is_name_start_char(c) {
            self.unget();
            self.state = State::AttribName;
        } else if c == GREATER {
            self.open_tag(listener)?;
        } else if c == FORWARD_SLASH {
            self.state = State::OpenTagSlash;
        } else {
            self.fail(listener);
        }
        Ok(())
    }

    fn s_attrib_name(&mut self, listener: &mut impl SaxListener) -> HandlerResult {
        let c = self.capture_name_chars(listener);
        if c == EQUAL {
            self.state = State::AttribValue;
        } else if is_s(c) {
            self.state = State::AttribNameSawWhite;
        } else if c == GREATER {
            self.fail(listener);
            let name = std::mem::take(&mut self.name);
            self.text.clear();
            let value = name.clone();
            self.push_attrib(listener, name, value)?;
            self.open_tag(listener)?;
        } else if c != EOC {
            self.fail(listener);
        }
        Ok(())
    }

    fn s_attrib_name_saw_white(&mut self, listener: &mut impl SaxListener) -> HandlerResult {
        let c = self.skip_spaces(listener);
        match c {
            EOC => {}
            EQUAL => self.state = State::AttribValue,
            _ => {
                self.fail(listener);
                self.text.clear();
                self.name.clear();
                if c == GREATER {
                    self.open_tag(listener)?;
                } else if is_name_start_char(c) {
                    self.unget();
                    self.state = State::AttribName;
                } else {
                    self.fail(listener);
                    self.state = State::Attrib;
                }
            }
        }
        Ok(())
    }

    fn s_attrib_value(&mut self, listener: &mut impl SaxListener) -> HandlerResult {
        let c = self.get_code_norm(listener);
        if is_quote(c) {
            self.q = Some(c);
            self.state = State::AttribValueQuoted;
        } else if !is_s(c) {
            self.fail(listener);
            self.state = State::AttribValueUnquoted;
            self.unget();
        }
        Ok(())
    }

    fn s_attrib_value_quoted(&mut self, listener: &mut impl SaxListener) -> HandlerResult {
        let q = self.q.unwrap_or(0);
        let mut start = self.i;
        loop {
            match self.get_code(listener) {
                c if c == q => {
                    let prev = self.prev_i;
                    let piece = self.slice(start, prev);
                    // One copy of the value at most: the slice alone when no entity was
                    // resolved into it, else the accumulated text.
                    let value = if self.text.is_empty() {
                        piece
                    } else {
                        self.text.push_str(&piece);
                        std::mem::take(&mut self.text)
                    };
                    let name = std::mem::take(&mut self.name);
                    self.text.clear();
                    self.push_attrib(listener, name, value)?;
                    self.q = None;
                    self.state = State::AttribValueClosed;
                    return Ok(());
                }
                AMP => {
                    let prev = self.prev_i;
                    self.text_slice(start, prev);
                    self.state = State::Entity;
                    self.entity_return_state = Some(State::AttribValueQuoted);
                    return Ok(());
                }
                NL | NL_LIKE | TAB => {
                    let prev = self.prev_i;
                    self.text_slice(start, prev);
                    self.text.push(' ');
                    start = self.i;
                }
                LESS => {
                    let prev = self.prev_i;
                    self.text_slice(start, prev);
                    self.fail(listener);
                    return Ok(());
                }
                EOC => {
                    let end = self.chunk.len();
                    self.text_slice(start, end);
                    return Ok(());
                }
                _ => {}
            }
        }
    }

    fn s_attrib_value_closed(&mut self, listener: &mut impl SaxListener) -> HandlerResult {
        let c = self.get_code_norm(listener);
        if is_s(c) {
            self.state = State::Attrib;
        } else if c == GREATER {
            self.open_tag(listener)?;
        } else if c == FORWARD_SLASH {
            self.state = State::OpenTagSlash;
        } else if is_name_start_char(c) {
            self.fail(listener);
            self.unget();
            self.state = State::AttribName;
        } else {
            self.fail(listener);
        }
        Ok(())
    }

    fn s_attrib_value_unquoted(&mut self, listener: &mut impl SaxListener) -> HandlerResult {
        let c = self.capture_to(listener, &ATTRIB_VALUE_UNQUOTED_TERMINATOR);
        match c {
            AMP => {
                self.state = State::Entity;
                self.entity_return_state = Some(State::AttribValueUnquoted);
            }
            LESS => self.fail(listener),
            EOC => {}
            _ => {
                if self.text.contains("]]>") {
                    self.fail(listener);
                }
                let value = std::mem::take(&mut self.text);
                let name = std::mem::take(&mut self.name);
                self.push_attrib(listener, name, value)?;
                if c == GREATER {
                    self.open_tag(listener)?;
                } else {
                    self.state = State::Attrib;
                }
            }
        }
        Ok(())
    }

    fn s_close_tag(&mut self, listener: &mut impl SaxListener) -> HandlerResult {
        let c = self.capture_name_chars(listener);
        if c == GREATER {
            self.close_tag(listener)?;
        } else if is_s(c) {
            self.state = State::CloseTagSawWhite;
        } else if c != EOC {
            self.fail(listener);
        }
        Ok(())
    }

    fn s_close_tag_saw_white(&mut self, listener: &mut impl SaxListener) -> HandlerResult {
        match self.skip_spaces(listener) {
            GREATER => self.close_tag(listener)?,
            EOC => {}
            _ => self.fail(listener),
        }
        Ok(())
    }
}

impl Saxes {
    // --- text scanning ------------------------------------------------------------------------

    fn handle_text_in_root(&mut self, listener: &mut impl SaxListener) -> HandlerResult {
        let mut start = self.i;
        let mut forbidden = self.forbidden_state;
        loop {
            match self.get_code(listener) {
                LESS => {
                    self.state = State::OpenWaka;
                    let slice = self.slice(start, self.prev_i);
                    if !self.text.is_empty() {
                        let mut all = std::mem::take(&mut self.text);
                        all.push_str(&slice);
                        listener.text(&all)?;
                    } else if !slice.is_empty() {
                        listener.text(&slice)?;
                    }
                    forbidden = FORBIDDEN_START;
                    break;
                }
                AMP => {
                    self.state = State::Entity;
                    self.entity_return_state = Some(State::Text);
                    let prev = self.prev_i;
                    self.text_slice(start, prev);
                    forbidden = FORBIDDEN_START;
                    break;
                }
                CLOSE_BRACKET => {
                    forbidden = match forbidden {
                        FORBIDDEN_START => FORBIDDEN_BRACKET,
                        _ => FORBIDDEN_BRACKET_BRACKET,
                    };
                }
                EOC => {
                    let end = self.chunk.len();
                    self.text_slice(start, end);
                    break;
                }
                NL_LIKE => {
                    let prev = self.prev_i;
                    self.text_slice(start, prev);
                    self.text.push('\n');
                    start = self.i;
                    forbidden = FORBIDDEN_START;
                }
                GREATER => {
                    if forbidden == FORBIDDEN_BRACKET_BRACKET {
                        self.fail(listener);
                    }
                    forbidden = FORBIDDEN_START;
                }
                _ => forbidden = FORBIDDEN_START,
            }
        }
        self.forbidden_state = forbidden;
        Ok(())
    }

    fn handle_text_outside_root(&mut self, listener: &mut impl SaxListener) -> HandlerResult {
        let mut start = self.i;
        let mut non_space = false;
        loop {
            let code = self.get_code(listener);
            match code {
                LESS => {
                    self.state = State::OpenWaka;
                    let slice = self.slice(start, self.prev_i);
                    if !self.text.is_empty() {
                        let mut all = std::mem::take(&mut self.text);
                        all.push_str(&slice);
                        listener.text(&all)?;
                    } else if !slice.is_empty() {
                        listener.text(&slice)?;
                    }
                    break;
                }
                AMP => {
                    self.state = State::Entity;
                    self.entity_return_state = Some(State::Text);
                    let prev = self.prev_i;
                    self.text_slice(start, prev);
                    non_space = true;
                    break;
                }
                NL_LIKE => {
                    let prev = self.prev_i;
                    self.text_slice(start, prev);
                    self.text.push('\n');
                    start = self.i;
                }
                EOC => {
                    let end = self.chunk.len();
                    self.text_slice(start, end);
                    break;
                }
                _ => {
                    if !is_s(code) {
                        non_space = true;
                    }
                }
            }
        }
        if !non_space {
            return Ok(());
        }
        self.text_outside_root_error(listener);
        Ok(())
    }

    // --- tags and attributes -------------------------------------------------------------------

    fn ns_pair_check(&mut self, listener: &mut impl SaxListener, prefix: &str, uri: &str) {
        match prefix {
            "xml" if uri != XML_NAMESPACE => self.fail(listener),
            "xmlns" if uri != XMLNS_NAMESPACE => self.fail(listener),
            _ => {}
        }
        match uri {
            XMLNS_NAMESPACE => self.fail(listener),
            XML_NAMESPACE if prefix != "xml" => self.fail(listener),
            _ => {}
        }
    }

    /// Takes ownership of the name and the value: the attribute is the only copy.
    fn push_attrib(
        &mut self,
        listener: &mut impl SaxListener,
        name: String,
        value: String,
    ) -> HandlerResult {
        let (prefix, local) = self.qname(listener, &name);
        let attribute = XmlAttribute {
            name,
            prefix: prefix.clone(),
            local: local.clone(),
            value,
            uri: Rc::default(),
        };
        let trimmed = if prefix == "xmlns" || attribute.name == "xmlns" {
            Some(js_trim(&attribute.value))
        } else {
            None
        };
        self.attrib_list.push(attribute);
        listener.attribute(self.attrib_list.last().expect("just pushed"))?;
        if prefix == "xmlns" {
            let trimmed = trimmed.expect("computed above");
            if !self.xml11 && trimmed.is_empty() {
                self.fail(listener);
            }
            // The URI's content is read once per declaration, when its length is measured.
            let (uri, utf16_len) = self.uri_length(Rc::from(trimmed.as_str()));
            if let Some(tag) = self.tag.as_mut() {
                tag.set_ns(&local, uri, utf16_len);
            }
            self.ns_pair_check(listener, &local, &trimmed);
        } else if self
            .attrib_list
            .last()
            .is_some_and(|attribute| attribute.name == "xmlns")
        {
            let trimmed = trimmed.expect("computed above");
            let (uri, utf16_len) = self.uri_length(Rc::from(trimmed.as_str()));
            if let Some(tag) = self.tag.as_mut() {
                tag.set_ns("", uri, utf16_len);
            }
            self.ns_pair_check(listener, "", &trimmed);
        }
        Ok(())
    }

    /// End of input: final checks, the pending text and the `end` event.
    fn end(&mut self, listener: &mut impl SaxListener) -> HandlerResult {
        if !self.saw_root {
            self.fail(listener);
        }
        while let Some(tag) = self.tags.pop() {
            self.unbind(&tag);
            self.fail(listener);
        }
        if self.state != State::Begin && self.state != State::Text {
            self.fail(listener);
        }
        if !self.text.is_empty() {
            let text = std::mem::take(&mut self.text);
            listener.text(&text)?;
        }
        listener.end()
    }

    /// `resolve(prefix)`: the tag being opened (its own declarations), then the open tags
    /// from the innermost one, then the predefined prefixes. saxes keeps the current tag's
    /// declarations in `topNS`, which is the same object as the tag's `ns`, and reads one
    /// dictionary entry per open tag; here the open tags' declarations are already stacked
    /// by prefix (`bindings`), so the innermost declaration is the last entry of one lookup,
    /// whatever the depth and whatever each level declares.
    /// A handle on the URI and its length, never a copy of the URI.
    fn resolve(&mut self, prefix: &str) -> Option<(Rc<str>, u64)> {
        if let Some(found) = self.tag.as_ref().and_then(|tag| tag.ns_get(prefix)) {
            return Some(found);
        }
        if let Some(found) = self
            .bindings
            .get(prefix)
            .and_then(|stack| stack.last())
            .map(|(uri, utf16_len)| (Rc::clone(uri), *utf16_len))
        {
            return Some(found);
        }
        match prefix {
            "xml" => Some(self.constant_uri(XML_NAMESPACE)),
            "xmlns" => Some(self.constant_uri(XMLNS_NAMESPACE)),
            _ => None,
        }
    }

    /// A tag joins `tags`: its declarations become the innermost ones.
    fn bind(&mut self, tag: &XmlTag) {
        for (prefix, uri, utf16_len) in &tag.ns {
            self.bindings
                .entry(prefix.clone())
                .or_default()
                .push((Rc::clone(uri), *utf16_len));
        }
    }

    /// A tag leaves `tags`: its declarations go with it and the outer ones show again.
    fn unbind(&mut self, tag: &XmlTag) {
        for (prefix, _, _) in &tag.ns {
            if let Some(stack) = self.bindings.get_mut(prefix) {
                stack.pop();
                if stack.is_empty() {
                    self.bindings.remove(prefix);
                }
            }
        }
    }

    /// The length of a URI in UTF-16 units and the parser's handle on that content:
    /// measured when the content is first declared, and looked up by content afterwards (a
    /// declaration reads its content once). Every later declaration of the same content gets
    /// the handle that is already stored, so equal URIs share one `Rc` and the duplicate
    /// check compares them without reading the content again.
    fn uri_length(&mut self, uri: Rc<str>) -> (Rc<str>, u64) {
        if let Some((handle, utf16_len)) = self.uri_lengths.get_key_value(&uri) {
            return (Rc::clone(handle), *utf16_len);
        }
        let utf16_len = uri.encode_utf16().count() as u64;
        self.uri_lengths.insert(Rc::clone(&uri), utf16_len);
        (uri, utf16_len)
    }

    fn constant_uri(&mut self, uri: &'static str) -> (Rc<str>, u64) {
        self.uri_length(Rc::from(uri))
    }

    /// Split a qualified name at its first colon.
    fn qname(&mut self, listener: &mut impl SaxListener, name: &str) -> (String, String) {
        match name.find(':') {
            None => (String::new(), name.to_string()),
            Some(colon) => {
                let prefix = name[..colon].to_string();
                let local = name[colon + 1..].to_string();
                if prefix.is_empty() || local.is_empty() || local.contains(':') {
                    self.fail(listener);
                }
                (prefix, local)
            }
        }
    }

    fn process_attribs(&mut self, listener: &mut impl SaxListener) {
        // Namespace info of the tag itself. The name is moved out of the tag and back, not
        // copied: a name may be large.
        let mut name = String::new();
        if let Some(tag) = self.tag.as_mut() {
            name = std::mem::take(&mut tag.name);
        }
        let (prefix, local) = self.qname(listener, &name);
        let (uri, _) = self.resolve(&prefix).unwrap_or_default();
        if let Some(tag) = self.tag.as_mut() {
            tag.name = name;
            tag.prefix = prefix.clone();
            tag.local = local;
            tag.uri = Rc::clone(&uri);
        }
        if !prefix.is_empty() {
            if prefix == "xmlns" {
                self.fail(listener);
            }
            if uri.is_empty() {
                self.fail(listener);
                if let Some(tag) = self.tag.as_mut() {
                    tag.uri = Rc::from(prefix.as_str());
                }
            }
        }
        if self.attrib_list.is_empty() {
            return;
        }
        let list = std::mem::take(&mut self.attrib_list);
        // The original keys its set by `{uri}local` (or the name when there is no prefix).
        // Here the key is that string's length, the URI and the local name, compared in that
        // order (see `SeenKey`), so the URI's bytes are read only where the original reads
        // them. Two prefixes bound to the same URI compare equal, as the original's strings
        // do; an unbound prefix is keyed by its own name, as the original uses the prefix in
        // place of the URI then. A name cannot contain `{`, so a plain name never meets a
        // `{uri}local` key in a document that has not already failed.
        let mut seen: BTreeSet<SeenKey> = BTreeSet::new();
        for attribute in list {
            // Moved out and back, not copied.
            let XmlAttribute {
                name,
                prefix,
                local,
                value,
                uri: _,
            } = attribute;
            let (uri, key) = if prefix.is_empty() {
                let uri = if name == "xmlns" {
                    Rc::from(XMLNS_NAMESPACE)
                } else {
                    Rc::default()
                };
                (uri, SeenKey::Plain(name.clone()))
            } else {
                match self.resolve(&prefix) {
                    Some((uri, utf16_len)) => {
                        let key = SeenKey::Prefixed(
                            utf16_len + 2 + local.encode_utf16().count() as u64,
                            Rc::clone(&uri),
                            local.clone(),
                        );
                        (uri, key)
                    }
                    None => {
                        self.fail(listener);
                        let (uri, utf16_len) = self.uri_length(Rc::from(prefix.as_str()));
                        let key = SeenKey::Prefixed(
                            utf16_len + 2 + local.encode_utf16().count() as u64,
                            Rc::clone(&uri),
                            local.clone(),
                        );
                        (uri, key)
                    }
                }
            };
            if !seen.insert(key) {
                self.fail(listener);
            }
            if let Some(tag) = self.tag.as_mut() {
                tag.set_attribute(XmlAttribute {
                    name,
                    prefix,
                    local,
                    value,
                    uri,
                });
            }
        }
    }

    fn open_tag(&mut self, listener: &mut impl SaxListener) -> HandlerResult {
        self.process_attribs(listener);
        let Some(mut tag) = self.tag.take() else {
            return Ok(());
        };
        tag.is_self_closing = false;
        listener.opentag(&tag)?;
        self.bind(&tag);
        self.tags.push(tag);
        self.state = State::Text;
        self.name.clear();
        Ok(())
    }

    fn open_self_closing_tag(&mut self, listener: &mut impl SaxListener) -> HandlerResult {
        self.process_attribs(listener);
        let Some(mut tag) = self.tag.take() else {
            return Ok(());
        };
        tag.is_self_closing = true;
        listener.opentag(&tag)?;
        listener.closetag(&tag)?;
        // The original points `tag` at the parent here; nothing reads it before the next tag
        // starts, so the parent is not copied.
        if self.tags.is_empty() {
            self.closed_root = true;
        }
        self.state = State::Text;
        self.name.clear();
        Ok(())
    }

    fn close_tag(&mut self, listener: &mut impl SaxListener) -> HandlerResult {
        let name = std::mem::take(&mut self.name);
        self.state = State::Text;
        if name.is_empty() {
            self.fail(listener);
            self.text.push_str("</>");
            return Ok(());
        }
        let mut remaining = self.tags.len();
        let mut matched_at = None;
        while remaining > 0 {
            remaining -= 1;
            let Some(tag) = self.tags.pop() else { break };
            self.unbind(&tag);
            listener.closetag(&tag)?;
            if tag.name == name {
                matched_at = Some(remaining);
                break;
            }
            self.fail(listener);
        }
        match matched_at {
            Some(0) => self.closed_root = true,
            Some(_) => {}
            // saxes runs its loop counter past zero when nothing matched.
            None => {
                self.fail(listener);
                self.text.push_str(&format!("</{name}>"));
            }
        }
        Ok(())
    }

    /// Resolve an entity reference (without the `&` and the `;`).
    fn parse_entity(&mut self, listener: &mut impl SaxListener, entity: &str) -> String {
        if !entity.starts_with('#') {
            let defined = match entity {
                "amp" => Some("&"),
                "gt" => Some(">"),
                "lt" => Some("<"),
                "quot" => Some("\""),
                "apos" => Some("'"),
                _ => None,
            };
            if let Some(defined) = defined {
                return defined.to_string();
            }
            self.fail(listener);
            return format!("&{entity};");
        }
        let body = &entity[1..];
        let mut num: Option<f64> = None;
        if body.starts_with('x')
            && body.len() > 1
            && body[1..].bytes().all(|b| b.is_ascii_hexdigit())
        {
            num = Some(js_parse_int(&body[1..], 16));
        } else if !body.is_empty() && body.bytes().all(|b| b.is_ascii_digit()) {
            num = Some(js_parse_int(body, 10));
        }
        let is_char = if self.xml11 {
            is_char11(num)
        } else {
            is_char10(num)
        };
        if !is_char {
            self.fail(listener);
            return format!("&{entity};");
        }
        let code = num.unwrap_or(0.0) as u32;
        char::from_u32(code)
            .map(|character| character.to_string())
            .unwrap_or_else(|| format!("&{entity};"))
    }
}

/// `parseInt(text, radix)` for a string of digits: a whole number that may exceed the exact
/// range, as JS produces a double.
fn js_parse_int(text: &str, radix: u32) -> f64 {
    let mut value = 0.0f64;
    for digit in text.chars() {
        let digit = digit.to_digit(radix).unwrap_or(0) as f64;
        value = value * radix as f64 + digit;
    }
    value
}

/// `/^1\.[0-9]+$/`
fn is_version(value: &str) -> bool {
    let Some(rest) = value.strip_prefix("1.") else {
        return false;
    };
    !rest.is_empty() && rest.bytes().all(|b| b.is_ascii_digit())
}

/// `/^[A-Za-z][A-Za-z0-9._-]*$/`
fn is_encoding(value: &str) -> bool {
    let mut characters = value.chars();
    match characters.next() {
        Some(first) if first.is_ascii_alphabetic() => {}
        _ => return false,
    }
    characters.all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | '-'))
}

/// `String.prototype.trim()`: strips the ECMAScript WhiteSpace and LineTerminator characters
/// from both ends.
pub fn js_trim(value: &str) -> String {
    value.trim_matches(is_js_whitespace).to_string()
}

/// The ECMAScript WhiteSpace and LineTerminator set (what `trim` and `\s` use).
pub fn is_js_whitespace(character: char) -> bool {
    matches!(
        character,
        '\t' | '\n'
            | '\u{b}'
            | '\u{c}'
            | '\r'
            | ' '
            | '\u{a0}'
            | '\u{1680}'
            | '\u{2028}'
            | '\u{2029}'
            | '\u{202f}'
            | '\u{205f}'
            | '\u{3000}'
            | '\u{feff}'
    ) || ('\u{2000}'..='\u{200a}').contains(&character)
}
