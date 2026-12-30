//! `parseBoundedXml`, ported from `zipXmlReader.ts`: the SAX parser of `saxes.rs` under the
//! legacy budgets, calling `BoundedXmlHandlers` for what is of interest.
//!
//! A parser error is recorded as INVALID and the parse goes on to the end of the current chunk,
//! exactly as the legacy error handler does; a failure raised by a handler stops the parse at
//! once and decides the code, even over an error recorded earlier in the same chunk.

use std::borrow::Cow;
use std::time::Instant;

use crate::check_deadline;
use crate::limits::{
    INPUT_BYTES, XML_DEPTH as MAX_XML_DEPTH, XML_ELEMENTS as MAX_XML_ELEMENTS,
    ZIP_ENTRY_BYTES as MAX_ENTRY_BYTES,
};
use crate::saxes::{SaxListener, Saxes, XmlAttribute, XmlDecl, XmlTag};
use crate::zip::javascript_to_lower_case;
use crate::ParseCode;

const MAX_XML_CHUNK: usize = 64 * 1024;
const XINCLUDE_NAMESPACE: &str = "http://www.w3.org/2001/XInclude";

/// The handlers `parseBoundedXml` may call. Any of them may fail the parse with a code of
/// its own.
pub trait BoundedXmlHandlers {
    fn opentag(&mut self, _tag: &XmlTag) -> Result<(), ParseCode> {
        Ok(())
    }
    fn closetag(&mut self, _tag: &XmlTag) -> Result<(), ParseCode> {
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
    fn xmldecl(&mut self, _decl: &XmlDecl) -> Result<(), ParseCode> {
        Ok(())
    }
    fn opentagstart(&mut self, _tag: &XmlTag) -> Result<(), ParseCode> {
        Ok(())
    }
    fn attribute(&mut self, _attribute: &XmlAttribute) -> Result<(), ParseCode> {
        Ok(())
    }
    fn end(&mut self) -> Result<(), ParseCode> {
        Ok(())
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct BoundedXmlSummary {
    pub bytes: usize,
    pub elements: usize,
    pub max_depth: usize,
}

pub enum XmlInput<'a> {
    Text(&'a str),
    Bytes(&'a [u8]),
}

struct Bounded<'a, H: BoundedXmlHandlers> {
    handlers: &'a mut H,
    deadline: Instant,
    /// Set by the parser's own errors and by a failure of the `end` handler; checked after
    /// every chunk, so that the parse goes on within the chunk.
    parse_failure: Option<ParseCode>,
    depth: usize,
    elements: usize,
    max_depth: usize,
    observed_text_bytes: usize,
    bytes: usize,
}

impl<H: BoundedXmlHandlers> Bounded<'_, H> {
    fn check_operation(&self) -> Result<(), ParseCode> {
        check_deadline(self.deadline)
    }

    fn observe(&mut self, value: &str) -> Result<(), ParseCode> {
        self.observed_text_bytes += value.len();
        if self.observed_text_bytes > self.bytes {
            return Err(ParseCode::Limit);
        }
        Ok(())
    }
}

impl<H: BoundedXmlHandlers> SaxListener for Bounded<'_, H> {
    fn xmldecl(&mut self, decl: &XmlDecl) -> Result<(), ParseCode> {
        self.check_operation()?;
        // `decl.encoding && ...`: an empty encoding is not checked.
        if let Some(encoding) = &decl.encoding {
            if !encoding.is_empty() && javascript_to_lower_case(encoding) != "utf-8" {
                return Err(ParseCode::Unsupported);
            }
        }
        self.handlers.xmldecl(decl)
    }

    fn text(&mut self, value: &str) -> Result<(), ParseCode> {
        self.check_operation()?;
        self.observe(value)?;
        self.handlers.text(value)
    }

    fn cdata(&mut self, value: &str) -> Result<(), ParseCode> {
        self.check_operation()?;
        self.observe(value)?;
        self.handlers.cdata(value)
    }

    fn comment(&mut self, value: &str) -> Result<(), ParseCode> {
        self.check_operation()?;
        self.observe(value)?;
        self.handlers.comment(value)
    }

    fn opentagstart(&mut self, tag: &XmlTag) -> Result<(), ParseCode> {
        self.check_operation()?;
        self.handlers.opentagstart(tag)
    }

    fn attribute(&mut self, attribute: &XmlAttribute) -> Result<(), ParseCode> {
        self.check_operation()?;
        self.handlers.attribute(attribute)
    }

    fn opentag(&mut self, tag: &XmlTag) -> Result<(), ParseCode> {
        self.check_operation()?;
        self.elements += 1;
        self.depth += 1;
        self.max_depth = self.max_depth.max(self.depth);
        if self.elements > MAX_XML_ELEMENTS || self.depth > MAX_XML_DEPTH {
            return Err(ParseCode::Limit);
        }
        if tag.uri.as_ref() == XINCLUDE_NAMESPACE
            || tag
                .ns
                .iter()
                .any(|(_, namespace, _)| namespace.as_ref() == XINCLUDE_NAMESPACE)
            || (tag.prefix == "xi" && tag.local == "include")
        {
            return Err(ParseCode::Unsupported);
        }
        for attribute in &tag.attributes {
            self.observed_text_bytes += attribute.name.len() + attribute.value.len();
            if self.observed_text_bytes > self.bytes {
                return Err(ParseCode::Limit);
            }
            if attribute.uri.as_ref() == XINCLUDE_NAMESPACE {
                return Err(ParseCode::Unsupported);
            }
        }
        self.handlers.opentag(tag)
    }

    fn closetag(&mut self, tag: &XmlTag) -> Result<(), ParseCode> {
        self.check_operation()?;
        if self.depth == 0 {
            return Err(ParseCode::Invalid);
        }
        self.handlers.closetag(tag)?;
        self.depth -= 1;
        Ok(())
    }

    fn end(&mut self) -> Result<(), ParseCode> {
        // A failure of the `end` handler is recorded, not thrown.
        if let Err(code) = self.handlers.end() {
            self.parse_failure = Some(code);
        }
        Ok(())
    }

    fn error(&mut self) {
        if self.parse_failure.is_none() {
            self.parse_failure = Some(ParseCode::Invalid);
        }
    }
}

/// `assertWellFormedString`: every surrogate has its pair.
fn is_well_formed_utf16(value: &str) -> bool {
    let mut units = value.encode_utf16();
    while let Some(unit) = units.next() {
        match unit {
            0xd800..=0xdbff => match units.next() {
                Some(0xdc00..=0xdfff) => {}
                _ => return false,
            },
            0xdc00..=0xdfff => return false,
            _ => {}
        }
    }
    true
}

/// `parseBoundedXml`: parse one document within the budgets of the legacy reader. Returns
/// the element count and depth of a parse that succeeded, or the code of one that did not.
pub fn parse_bounded_xml(
    input: XmlInput<'_>,
    handlers: &mut impl BoundedXmlHandlers,
    deadline: Instant,
) -> Result<BoundedXmlSummary, ParseCode> {
    // The legacy checks the operation before it looks at the input at all.
    check_deadline(deadline)?;
    let text: Cow<'_, str>;
    let bytes: usize;
    match input {
        XmlInput::Text(value) => {
            if !is_well_formed_utf16(value) {
                return Err(ParseCode::Invalid);
            }
            bytes = value.len();
            if bytes > MAX_ENTRY_BYTES {
                return Err(ParseCode::Limit);
            }
            text = Cow::Borrowed(value);
        }
        XmlInput::Bytes(snapshot) => {
            if snapshot.is_empty() {
                return Err(ParseCode::Invalid);
            }
            if snapshot.len() > INPUT_BYTES {
                return Err(ParseCode::Limit);
            }
            if snapshot.len() >= 2
                && ((snapshot[0] == 0xff && snapshot[1] == 0xfe)
                    || (snapshot[0] == 0xfe && snapshot[1] == 0xff))
            {
                return Err(ParseCode::Unsupported);
            }
            let decoded = match std::str::from_utf8(snapshot) {
                Ok(text) => text,
                Err(_) => return Err(ParseCode::Invalid),
            };
            // The WHATWG decoder the legacy uses drops one leading byte order mark.
            text = Cow::Borrowed(decoded.strip_prefix('\u{feff}').unwrap_or(decoded));
            bytes = snapshot.len();
        }
    }

    let mut bounded = Bounded {
        handlers,
        deadline,
        parse_failure: None,
        depth: 0,
        elements: 0,
        max_depth: 0,
        observed_text_bytes: 0,
        bytes,
    };
    let units: Vec<u16> = text.encode_utf16().collect();
    let mut parser = Saxes::new();
    let mut offset = 0;
    while offset < units.len() {
        // Before every chunk, as the legacy does.
        check_deadline(bounded.deadline)?;
        let mut end = units.len().min(offset + MAX_XML_CHUNK);
        if end < units.len() && (0xd800..=0xdbff).contains(&units[end - 1]) {
            end -= 1;
        }
        if end <= offset {
            end += 1;
        }
        parser.write(&mut bounded, &units[offset..end], false)?;
        if let Some(code) = bounded.parse_failure {
            return Err(code);
        }
        offset = end;
    }
    parser.close(&mut bounded)?;
    if let Some(code) = bounded.parse_failure {
        return Err(code);
    }
    check_deadline(bounded.deadline)?;
    Ok(BoundedXmlSummary {
        bytes: bounded.bytes,
        elements: bounded.elements,
        max_depth: bounded.max_depth,
    })
}
