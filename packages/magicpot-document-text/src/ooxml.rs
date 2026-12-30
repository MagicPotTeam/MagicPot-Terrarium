//! The legacy `ooxmlTextExtractor`: package validation and text collection for the three
//! Office formats. Every check keeps the legacy order, so that a rejected package fails with
//! the same code at the same step. Nothing here touches files, the environment or the network.

use std::collections::{BTreeMap, BTreeSet};
use std::time::Instant;

use crate::json::Value;
use crate::saxes::{is_js_whitespace, XmlTag};
use crate::wire::{self, ValidationCode};
use crate::xml::{parse_bounded_xml, BoundedXmlHandlers, XmlInput};
use crate::zip::{
    javascript_to_lower_case, validate_internal_part_reference_from, SourcePart, ZipFormat,
    ZipReader,
};
use crate::Format;
use crate::{FailureCode, ParseCode};

const MAX_OUTPUT_BYTES: usize = 48 * 1024;
const MAX_SHARED_STRINGS: usize = 100_000;
const CONTENT_TYPES_NS: &str = "http://schemas.openxmlformats.org/package/2006/content-types";
const OPC_REL_NS: &str = "http://schemas.openxmlformats.org/package/2006/relationships";
const OFFICE_REL_NS: &str = "http://schemas.openxmlformats.org/officeDocument/2006/relationships";
const WORD_NS: &str = "http://schemas.openxmlformats.org/wordprocessingml/2006/main";
const SHEET_NS: &str = "http://schemas.openxmlformats.org/spreadsheetml/2006/main";
const PRESENTATION_NS: &str = "http://schemas.openxmlformats.org/presentationml/2006/main";
const DRAWING_NS: &str = "http://schemas.openxmlformats.org/drawingml/2006/main";
const WORD_DRAWING_NS: &str =
    "http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing";
const PICTURE_NS: &str = "http://schemas.openxmlformats.org/drawingml/2006/picture";
const MAIN_PART: [&str; 3] = [
    "word/document.xml",
    "xl/workbook.xml",
    "ppt/presentation.xml",
];
const MAIN_CONTENT_TYPE: [&str; 3] = [
    "application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml",
    "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml",
    "application/vnd.openxmlformats-officedocument.presentationml.presentation.main+xml",
];
const WORKSHEET_TYPE: &str =
    "application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml";
const SHARED_STRINGS_TYPE: &str =
    "application/vnd.openxmlformats-officedocument.spreadsheetml.sharedStrings+xml";
const SLIDE_TYPE: &str = "application/vnd.openxmlformats-officedocument.presentationml.slide+xml";
const RELATIONSHIPS_TYPE: &str = "application/vnd.openxmlformats-package.relationships+xml";
/// Element names the legacy refuses wherever they appear (`parsePart`).
const FORBIDDEN_LOCALS: [&str; 5] = [
    "altChunk",
    "oleObject",
    "oleObj",
    "control",
    "externalReference",
];
/// Relationship types accepted in `_rels/.rels`.
const ROOT_RELATION_TYPES: [&str; 5] = [
    "http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument",
    "http://schemas.openxmlformats.org/package/2006/relationships/metadata/core-properties",
    "http://schemas.openxmlformats.org/package/2006/relationships/metadata/thumbnail",
    "http://schemas.openxmlformats.org/officeDocument/2006/relationships/extended-properties",
    "http://schemas.openxmlformats.org/officeDocument/2006/relationships/custom-properties",
];
/// Relationship types accepted in a part's `.rels` (`PART_RELATION_TYPES`).
const PART_RELATION_NAMES: [&str; 21] = [
    "worksheet",
    "sharedStrings",
    "styles",
    "numbering",
    "settings",
    "webSettings",
    "fontTable",
    "theme",
    "header",
    "footer",
    "footnotes",
    "endnotes",
    "comments",
    "image",
    "slide",
    "slideMaster",
    "slideLayout",
    "notesMaster",
    "notesSlide",
    "table",
    "calcChain",
];

fn office_rel(name: &str) -> String {
    format!("{OFFICE_REL_NS}/{name}")
}

fn parser_failure(code: ParseCode) -> FailureCode {
    match code {
        ParseCode::Limit => FailureCode::Limit,
        ParseCode::Cancelled => FailureCode::Cancelled,
        ParseCode::Unsupported => FailureCode::Unsupported,
        ParseCode::Invalid => FailureCode::Invalid,
    }
}

/// What the extraction stops with: a parser code or a code `finish` gives directly.
struct Failure(FailureCode);

impl From<ParseCode> for Failure {
    fn from(code: ParseCode) -> Failure {
        Failure(parser_failure(code))
    }
}

impl From<FailureCode> for Failure {
    fn from(code: FailureCode) -> Failure {
        Failure(code)
    }
}

/// One index of the three Office formats: 0 docx, 1 xlsx, 2 pptx.
fn format_index(format: Format) -> usize {
    match format {
        Format::Docx => 0,
        Format::Xlsx => 1,
        _ => 2,
    }
}

/// The text collected so far, with the legacy's byte budget.
#[derive(Default)]
struct Collector {
    segments: Vec<(String, Locator)>,
    truncated: bool,
    output_bytes: usize,
}

#[derive(Clone)]
enum Locator {
    DocxParagraph(u64),
    DocxTableCell {
        table: u64,
        row: u64,
        column: u64,
    },
    XlsxCell {
        sheet: usize,
        cell: String,
    },
    PptxShape {
        slide: usize,
        shape: u64,
        paragraph: u64,
    },
}

/// `appendText`: append by code points until the byte budget is spent; then mark truncated.
fn append_text(collector: &mut Collector, text: &str, locator: Locator) {
    if collector.truncated || text.is_empty() {
        return;
    }
    let remaining = MAX_OUTPUT_BYTES - collector.output_bytes;
    if collector.segments.len() >= crate::limits::SEGMENTS || remaining == 0 {
        collector.truncated = true;
        return;
    }
    let mut bounded = String::new();
    let mut bytes = 0usize;
    for character in text.chars() {
        let character_bytes = character.len_utf8();
        if bytes + character_bytes > remaining {
            break;
        }
        bounded.push(character);
        bytes += character_bytes;
    }
    if bounded.is_empty() {
        collector.truncated = true;
        return;
    }
    collector.segments.push((bounded.clone(), locator));
    collector.output_bytes += bytes;
    if bounded.len() != text.len() {
        collector.truncated = true;
    }
}

fn number(value: u64) -> Value {
    Value::Number(value as f64)
}

fn locator_value(locator: &Locator) -> Value {
    let (kind, inner): (&str, Vec<(&str, Value)>) = match locator {
        Locator::DocxParagraph(paragraph) => (
            "docx-paragraph",
            vec![
                ("part", Value::String("word/document.xml".to_string())),
                ("paragraph", number(*paragraph)),
            ],
        ),
        Locator::DocxTableCell { table, row, column } => (
            "docx-table-cell",
            vec![
                ("part", Value::String("word/document.xml".to_string())),
                ("table", number(*table)),
                ("row", number(*row)),
                ("column", number(*column)),
            ],
        ),
        Locator::XlsxCell { sheet, cell } => (
            "xlsx-cell",
            vec![
                ("sheet", number(*sheet as u64)),
                ("cell", Value::String(cell.clone())),
            ],
        ),
        Locator::PptxShape {
            slide,
            shape,
            paragraph,
        } => (
            "pptx-shape",
            vec![
                ("slide", number(*slide as u64)),
                ("shape", number(*shape)),
                ("paragraph", number(*paragraph)),
            ],
        ),
    };
    let mut fields: Vec<(String, Value)> =
        vec![("kind".to_string(), Value::String(kind.to_string()))];
    fields.extend(
        inner
            .into_iter()
            .map(|(key, value)| (key.to_string(), value)),
    );
    Value::Object(fields)
}

/// `finish`: no segment is `NO_TEXT`; a result the wire layer cannot accept fails with its code.
fn finish(collector: Collector, job_id: &str, format: Format) -> Result<Value, Failure> {
    if collector.segments.is_empty() {
        return Err(Failure(FailureCode::NoText));
    }
    let value = Value::Object(vec![
        (
            "protocol".to_string(),
            Value::String(wire::PROTOCOL.to_string()),
        ),
        ("jobId".to_string(), Value::String(job_id.to_string())),
        ("ok".to_string(), Value::Bool(true)),
        (
            "format".to_string(),
            Value::String(format.as_str().to_string()),
        ),
        (
            "segments".to_string(),
            Value::Array(
                collector
                    .segments
                    .iter()
                    .map(|(text, locator)| {
                        Value::Object(vec![
                            ("text".to_string(), Value::String(text.clone())),
                            ("locator".to_string(), locator_value(locator)),
                        ])
                    })
                    .collect(),
            ),
        ),
        ("truncated".to_string(), Value::Bool(collector.truncated)),
        (
            "warnings".to_string(),
            Value::Array(
                collector
                    .truncated
                    .then(|| Value::String("output-truncated".to_string()))
                    .into_iter()
                    .collect(),
            ),
        ),
    ]);
    match wire::serialize_result_frame(&value, job_id, format) {
        Ok(_) => Ok(value),
        Err(ValidationCode::Limit) => Err(Failure(FailureCode::Limit)),
        Err(ValidationCode::Invalid) => Err(Failure(FailureCode::Invalid)),
    }
}

/// `textAttribute`: the first attribute with that local name in that namespace, whatever
/// its prefix.
fn text_attribute<'a>(tag: &'a XmlTag, name: &str, namespace: &str) -> Option<&'a str> {
    tag.attributes
        .iter()
        .find(|attribute| attribute.local == name && attribute.uri.as_ref() == namespace)
        .map(|attribute| attribute.value.as_str())
}

/// The handlers of one part, as `parsePart` forwards them.
trait PartHandlers {
    fn opentag(&mut self, _tag: &XmlTag) -> Result<(), ParseCode> {
        Ok(())
    }
    fn closetag(&mut self, _tag: &XmlTag) -> Result<(), ParseCode> {
        Ok(())
    }
    fn text(&mut self, _value: &str) -> Result<(), ParseCode> {
        Ok(())
    }
    fn cdata(&mut self, value: &str) -> Result<(), ParseCode> {
        self.text(value)
    }
}

/// `parsePart`: the root must be `root` in `namespaces[0]`, every element must be in one of
/// the namespaces, and the forbidden element names are refused everywhere.
fn parse_part(
    bytes: &[u8],
    root: &str,
    namespaces: &[&str],
    handlers: &mut impl PartHandlers,
    deadline: Instant,
) -> Result<(), ParseCode> {
    struct Part<'a, H: PartHandlers> {
        handlers: &'a mut H,
        root: &'a str,
        namespaces: &'a [&'a str],
        depth: usize,
    }
    impl<H: PartHandlers> BoundedXmlHandlers for Part<'_, H> {
        fn opentag(&mut self, tag: &XmlTag) -> Result<(), ParseCode> {
            if !self.namespaces.contains(&tag.uri.as_ref())
                || (self.depth == 0
                    && (tag.local != self.root || tag.uri.as_ref() != self.namespaces[0]))
            {
                return Err(ParseCode::Unsupported);
            }
            if FORBIDDEN_LOCALS.contains(&tag.local.as_str()) {
                return Err(ParseCode::Unsupported);
            }
            self.depth += 1;
            self.handlers.opentag(tag)
        }
        fn closetag(&mut self, tag: &XmlTag) -> Result<(), ParseCode> {
            self.handlers.closetag(tag)?;
            self.depth -= 1;
            Ok(())
        }
        fn text(&mut self, value: &str) -> Result<(), ParseCode> {
            self.handlers.text(value)
        }
        fn cdata(&mut self, value: &str) -> Result<(), ParseCode> {
            self.handlers.cdata(value)
        }
    }
    let mut part = Part {
        handlers,
        root,
        namespaces,
        depth: 0,
    };
    parse_bounded_xml(XmlInput::Bytes(bytes), &mut part, deadline).map(|_| ())
}

/// `resolveTarget`: normalize `target` relative to the directory of `from_part`, whose name
/// has been looked at once by `SourcePart::new`.
fn resolve_target(
    from_part: &SourcePart<'_>,
    target: &str,
    mode: Option<&str>,
) -> Result<String, ParseCode> {
    if mode.is_some_and(|mode| mode != "Internal")
        || !validate_internal_part_reference_from(from_part, target, mode)
        || target.ends_with('/')
    {
        return Err(ParseCode::Unsupported);
    }
    let mut segments = from_part.directory().to_vec();
    for segment in target.split('/') {
        if segment == ".." {
            segments.pop();
        } else if !segment.is_empty() && segment != "." {
            segments.push(segment);
        }
    }
    Ok(segments.join("/"))
}

struct Relationship {
    rtype: String,
    target: String,
}

/// Relationships by id (a `Map` in the legacy; the order never reaches an answer).
type Relationships = BTreeMap<String, Relationship>;

fn relationship_get<'a>(relationships: &'a Relationships, id: &str) -> Option<&'a Relationship> {
    relationships.get(id)
}

fn is_id(value: &str) -> bool {
    let mut characters = value.chars();
    match characters.next() {
        Some(first) if first.is_ascii_alphabetic() || first == '_' => {}
        _ => return false,
    }
    characters.all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '.' || c == '-')
}

fn parse_relationships(
    bytes: &[u8],
    source: &SourcePart<'_>,
    reader: &ZipReader,
    deadline: Instant,
) -> Result<Relationships, ParseCode> {
    struct State<'a> {
        source: SourcePart<'a>,
        reader: &'a ZipReader,
        relationships: Relationships,
        targets: BTreeSet<String>,
        depth: usize,
    }
    impl PartHandlers for State<'_> {
        fn opentag(&mut self, tag: &XmlTag) -> Result<(), ParseCode> {
            self.depth += 1;
            if self.depth == 1 {
                return Ok(());
            }
            if self.depth != 2 || tag.local != "Relationship" {
                return Err(ParseCode::Invalid);
            }
            let id = text_attribute(tag, "Id", "");
            let rtype = text_attribute(tag, "Type", "");
            let target = text_attribute(tag, "Target", "");
            // `!id || !regex.test(id) || !type || !target || relationships.has(id)`: an empty
            // string is "no value" in the legacy, and every one of these is INVALID.
            let Some((id, rtype, target)) = id
                .filter(|id| !id.is_empty() && is_id(id))
                .zip(rtype.filter(|rtype| !rtype.is_empty()))
                .zip(target.filter(|target| !target.is_empty()))
                .map(|((id, rtype), target)| (id, rtype, target))
            else {
                return Err(ParseCode::Invalid);
            };
            if self.relationships.contains_key(id) {
                return Err(ParseCode::Invalid);
            }
            let allowed = if self.source.name().is_empty() {
                ROOT_RELATION_TYPES.contains(&rtype)
            } else {
                PART_RELATION_NAMES
                    .iter()
                    .any(|name| office_rel(name) == rtype)
            };
            if !allowed {
                return Err(ParseCode::Unsupported);
            }
            let resolved =
                resolve_target(&self.source, target, text_attribute(tag, "TargetMode", ""))?;
            if self.targets.contains(&resolved) || !self.reader.has_entry(&resolved) {
                return Err(ParseCode::Invalid);
            }
            self.targets.insert(resolved.clone());
            self.relationships.insert(
                id.to_string(),
                Relationship {
                    rtype: rtype.to_string(),
                    target: resolved,
                },
            );
            Ok(())
        }
        fn closetag(&mut self, _tag: &XmlTag) -> Result<(), ParseCode> {
            self.depth -= 1;
            Ok(())
        }
    }
    let mut state = State {
        source: source.clone(),
        reader,
        relationships: BTreeMap::new(),
        targets: BTreeSet::new(),
        depth: 0,
    };
    parse_part(bytes, "Relationships", &[OPC_REL_NS], &mut state, deadline)?;
    Ok(state.relationships)
}

#[derive(Default)]
struct ContentTypes {
    overrides: BTreeMap<String, String>,
    defaults: BTreeMap<String, String>,
}

/// `contentTypes.overrides.get(part) ?? defaults.get(extension)`.
fn content_type_of<'a>(content_types: &'a ContentTypes, part: &str) -> Option<&'a str> {
    if let Some(value) = content_types.overrides.get(part) {
        return Some(value.as_str());
    }
    let last = part.split('.').next_back().unwrap_or("");
    content_types
        .defaults
        .get(&javascript_to_lower_case(last))
        .map(String::as_str)
}

fn require_content_type(
    content_types: &ContentTypes,
    part: &str,
    expected: &str,
) -> Result<(), ParseCode> {
    if content_type_of(content_types, part) != Some(expected) {
        return Err(ParseCode::Unsupported);
    }
    Ok(())
}

/// `/^[^\s/]+\/[^\s/]+$/`: exactly one slash, no whitespace on either side of it.
fn is_media_type(value: &str) -> bool {
    let mut parts = value.splitn(2, '/');
    let first = parts.next().unwrap_or("");
    let Some(second) = parts.next() else {
        return false;
    };
    if parts.next().is_some() {
        return false;
    }
    let plain =
        |part: &str| !part.is_empty() && !part.chars().any(is_js_whitespace) && !part.contains('/');
    plain(first) && plain(second)
}

/// `/(macro|vba|activex|oleobject|embedding)/i`: the `i` flag folds ASCII letters only.
fn is_active_media_type(value: &str) -> bool {
    let folded: String = value
        .chars()
        .map(|c| {
            if c.is_ascii_lowercase() {
                c.to_ascii_uppercase()
            } else {
                c
            }
        })
        .collect();
    ["MACRO", "VBA", "ACTIVEX", "OLEOBJECT", "EMBEDDING"]
        .iter()
        .any(|word| folded.contains(word))
}

fn validate_content_types(bytes: &[u8], deadline: Instant) -> Result<ContentTypes, ParseCode> {
    struct State {
        content_types: ContentTypes,
        depth: usize,
    }
    impl PartHandlers for State {
        fn opentag(&mut self, tag: &XmlTag) -> Result<(), ParseCode> {
            self.depth += 1;
            if self.depth == 1 {
                return Ok(());
            }
            if self.depth != 2 || (tag.local != "Override" && tag.local != "Default") {
                return Err(ParseCode::Invalid);
            }
            let Some(content_type) = text_attribute(tag, "ContentType", "") else {
                return Err(ParseCode::Invalid);
            };
            if !is_media_type(content_type) {
                return Err(ParseCode::Invalid);
            }
            if is_active_media_type(content_type) {
                return Err(ParseCode::Unsupported);
            }
            if tag.local == "Override" {
                let part =
                    text_attribute(tag, "PartName", "").and_then(|part| part.strip_prefix('/'));
                let Some(part) = part else {
                    return Err(ParseCode::Invalid);
                };
                if resolve_target(&SourcePart::new(""), part, None)? != part
                    || self.content_types.overrides.contains_key(part)
                {
                    return Err(ParseCode::Invalid);
                }
                self.content_types
                    .overrides
                    .insert(part.to_string(), content_type.to_string());
                Ok(())
            } else {
                let extension = text_attribute(tag, "Extension", "").map(javascript_to_lower_case);
                let Some(extension) = extension else {
                    return Err(ParseCode::Invalid);
                };
                if extension.is_empty()
                    || !extension
                        .chars()
                        .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit())
                    || self.content_types.defaults.contains_key(&extension)
                {
                    return Err(ParseCode::Invalid);
                }
                if extension == "bin" {
                    return Err(ParseCode::Unsupported);
                }
                self.content_types
                    .defaults
                    .insert(extension, content_type.to_string());
                Ok(())
            }
        }
        fn closetag(&mut self, _tag: &XmlTag) -> Result<(), ParseCode> {
            self.depth -= 1;
            Ok(())
        }
    }
    let mut state = State {
        content_types: ContentTypes::default(),
        depth: 0,
    };
    parse_part(bytes, "Types", &[CONTENT_TYPES_NS], &mut state, deadline)?;
    Ok(state.content_types)
}

/// `relationshipPart`: the `.rels` part that belongs to `source`.
fn relationship_part(source: &str) -> String {
    let slash = source.rfind('/').map_or(0, |slash| slash + 1);
    format!("{}_rels/{}.rels", &source[..slash], &source[slash..])
}

fn read_relationships(
    reader: &mut ZipReader,
    source: &str,
    content_types: &ContentTypes,
    deadline: Instant,
) -> Result<Relationships, ParseCode> {
    let part = if source.is_empty() {
        "_rels/.rels".to_string()
    } else {
        relationship_part(source)
    };
    require_content_type(content_types, &part, RELATIONSHIPS_TYPE)?;
    let bytes = reader.read_allowed_part(&part)?;
    parse_relationships(&bytes, &SourcePart::new(source), reader, deadline)
}

fn validate_package(
    reader: &mut ZipReader,
    format: Format,
    deadline: Instant,
) -> Result<ContentTypes, ParseCode> {
    let bytes = reader.read_allowed_part("[Content_Types].xml")?;
    let content_types = validate_content_types(&bytes, deadline)?;
    require_content_type(
        &content_types,
        MAIN_PART[format_index(format)],
        MAIN_CONTENT_TYPE[format_index(format)],
    )?;
    let relationships = read_relationships(reader, "", &content_types, deadline)?;
    let roots: Vec<&Relationship> = relationships
        .values()
        .filter(|value| value.rtype == office_rel("officeDocument"))
        .collect();
    if roots.len() != 1 || roots[0].target != MAIN_PART[format_index(format)] {
        return Err(ParseCode::Unsupported);
    }
    Ok(content_types)
}

/// A digit string the legacy's `Number()` turns into a safe integer: `^[1-9][0-9]*$`.
fn small_number(value: &str, max: u64) -> Option<u64> {
    if value.is_empty() || value.starts_with('0') || !value.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    let number: u64 = value.parse().ok()?;
    (number <= max).then_some(number)
}

/// `^(?:0|[1-9][0-9]*)$`: a shared-string index.
fn index_number(value: &str) -> Option<u64> {
    if value.is_empty()
        || (value.starts_with('0') && value.len() > 1)
        || !value.bytes().all(|b| b.is_ascii_digit())
    {
        return None;
    }
    value.parse().ok()
}

fn ordered_parts(
    bytes: &[u8],
    format: Format,
    relationships: &Relationships,
    content_types: &ContentTypes,
    deadline: Instant,
) -> Result<Vec<String>, ParseCode> {
    let spreadsheet = format == Format::Xlsx;
    let root = if spreadsheet {
        "workbook"
    } else {
        "presentation"
    };
    let container = if spreadsheet { "sheets" } else { "sldIdLst" };
    let item = if spreadsheet { "sheet" } else { "sldId" };
    let relation = if spreadsheet { "worksheet" } else { "slide" };
    let relation_type = office_rel(relation);
    struct State<'a> {
        root: &'a str,
        container: &'a str,
        item: &'a str,
        relation_type: String,
        content_type: &'static str,
        spreadsheet: bool,
        relationships: &'a Relationships,
        content_types: &'a ContentTypes,
        stack: Vec<String>,
        parts: Vec<String>,
        part_set: BTreeSet<String>,
        ids: BTreeSet<String>,
        document_ids: BTreeSet<u64>,
        containers: usize,
    }
    impl PartHandlers for State<'_> {
        fn opentag(&mut self, tag: &XmlTag) -> Result<(), ParseCode> {
            // `stack.at(-1)`: compared, not copied (the parent's name may be large).
            let parent_is = |name: &str| self.stack.last().is_some_and(|parent| parent == name);
            let parent_is_root = parent_is(self.root);
            let parent_is_container = parent_is(self.container);
            self.stack.push(tag.local.clone());
            if tag.local == self.container {
                self.containers += 1;
                if !parent_is_root || self.stack.len() != 2 || self.containers != 1 {
                    return Err(ParseCode::Invalid);
                }
            }
            if tag.local != self.item {
                return Ok(());
            }
            if self.stack.len() != 3 || !parent_is_container {
                return Err(ParseCode::Invalid);
            }
            let id = text_attribute(tag, "id", OFFICE_REL_NS);
            let document_id =
                text_attribute(tag, if self.spreadsheet { "sheetId" } else { "id" }, "")
                    .unwrap_or("");
            let number = small_number(
                document_id,
                if self.spreadsheet {
                    4_294_967_295
                } else {
                    2_147_483_647
                },
            );
            let valid = match (id, number) {
                // `!id`: an empty `r:id` is INVALID in the legacy.
                (Some(id), Some(number)) if !id.is_empty() => {
                    !self.ids.contains(id)
                        && number >= if self.spreadsheet { 1 } else { 256 }
                        && !self.document_ids.contains(&number)
                }
                _ => false,
            };
            if !valid {
                return Err(ParseCode::Invalid);
            }
            if self.spreadsheet
                && !text_attribute(tag, "name", "").is_some_and(|name| !name.is_empty())
            {
                return Err(ParseCode::Invalid);
            }
            let linked = relationship_get(self.relationships, id.unwrap());
            let linked = match linked {
                Some(linked)
                    if linked.rtype == self.relation_type
                        && !self.part_set.contains(&linked.target) =>
                {
                    linked
                }
                _ => return Err(ParseCode::Invalid),
            };
            require_content_type(self.content_types, &linked.target, self.content_type)?;
            self.ids.insert(id.unwrap().to_string());
            self.document_ids.insert(number.unwrap());
            self.part_set.insert(linked.target.clone());
            self.parts.push(linked.target.clone());
            if self.parts.len() > crate::limits::ZIP_ENTRIES {
                return Err(ParseCode::Limit);
            }
            Ok(())
        }
        fn closetag(&mut self, _tag: &XmlTag) -> Result<(), ParseCode> {
            self.stack.pop();
            Ok(())
        }
    }
    let namespace = if spreadsheet {
        SHEET_NS
    } else {
        PRESENTATION_NS
    };
    let mut state = State {
        root,
        container,
        item,
        relation_type,
        content_type: if spreadsheet {
            WORKSHEET_TYPE
        } else {
            SLIDE_TYPE
        },
        spreadsheet,
        relationships,
        content_types,
        stack: Vec::new(),
        parts: Vec::new(),
        part_set: BTreeSet::new(),
        ids: BTreeSet::new(),
        document_ids: BTreeSet::new(),
        containers: 0,
    };
    parse_part(bytes, root, &[namespace], &mut state, deadline)?;
    if state.parts.is_empty() {
        return Err(ParseCode::Unsupported);
    }
    Ok(state.parts)
}

/// `extractDocxPart`: paragraphs and table cells of `word/document.xml`.
fn extract_docx_part(
    bytes: &[u8],
    collector: &mut Collector,
    deadline: Instant,
) -> Result<(), ParseCode> {
    struct Table {
        index: u64,
        row: i64,
        column: i64,
        row_open: bool,
        cell_open: bool,
    }
    struct State<'a> {
        collector: &'a mut Collector,
        paragraph: u64,
        table_index: u64,
        tables: Vec<Table>,
        paragraph_locator: Option<Locator>,
        current: String,
        paragraph_open: bool,
        text_open: bool,
        drawing_depth: usize,
    }
    impl PartHandlers for State<'_> {
        fn opentag(&mut self, tag: &XmlTag) -> Result<(), ParseCode> {
            if self.drawing_depth > 0 {
                self.drawing_depth += 1;
                return Ok(());
            }
            if tag.uri.as_ref() != WORD_NS {
                return Err(ParseCode::Unsupported);
            }
            if tag.local == "drawing" {
                if !self.paragraph_open || self.text_open {
                    return Err(ParseCode::Invalid);
                }
                self.drawing_depth = 1;
                return Ok(());
            }
            let table_open_without_cell = self.tables.last().is_some_and(|table| !table.cell_open);
            match tag.local.as_str() {
                "tbl" => {
                    if self.paragraph_open || table_open_without_cell {
                        return Err(ParseCode::Invalid);
                    }
                    self.table_index += 1;
                    self.tables.push(Table {
                        index: self.table_index - 1,
                        row: -1,
                        column: -1,
                        row_open: false,
                        cell_open: false,
                    });
                }
                "tr" => {
                    let Some(table) = self.tables.last_mut() else {
                        return Err(ParseCode::Invalid);
                    };
                    if table.row_open || self.paragraph_open {
                        return Err(ParseCode::Invalid);
                    }
                    table.row += 1;
                    table.column = -1;
                    table.row_open = true;
                }
                "tc" => {
                    let Some(table) = self.tables.last_mut() else {
                        return Err(ParseCode::Invalid);
                    };
                    if !table.row_open || table.cell_open || self.paragraph_open {
                        return Err(ParseCode::Invalid);
                    }
                    table.column += 1;
                    table.cell_open = true;
                }
                "p" => {
                    if self.paragraph_open {
                        return Err(ParseCode::Unsupported);
                    }
                    if table_open_without_cell {
                        return Err(ParseCode::Invalid);
                    }
                    let paragraph = self.paragraph;
                    self.paragraph += 1;
                    self.paragraph_locator = Some(match self.tables.last() {
                        Some(table) => Locator::DocxTableCell {
                            table: table.index,
                            row: table.row.max(0) as u64,
                            column: table.column.max(0) as u64,
                        },
                        None => Locator::DocxParagraph(paragraph),
                    });
                    self.current.clear();
                    self.paragraph_open = true;
                }
                "t" if self.paragraph_open => self.text_open = true,
                "tab" | "br" | "cr" if self.paragraph_open => {
                    self.current
                        .push(if tag.local == "tab" { '\t' } else { '\n' });
                }
                _ => {}
            }
            Ok(())
        }
        fn text(&mut self, value: &str) -> Result<(), ParseCode> {
            if self.drawing_depth == 0 && self.paragraph_open && self.text_open {
                self.current.push_str(value);
            }
            Ok(())
        }
        fn closetag(&mut self, tag: &XmlTag) -> Result<(), ParseCode> {
            if self.drawing_depth > 0 {
                self.drawing_depth -= 1;
                return Ok(());
            }
            if tag.local == "t" {
                self.text_open = false;
            }
            if tag.local == "p" {
                if !self.current.is_empty() {
                    if let Some(locator) = self.paragraph_locator.clone() {
                        append_text(self.collector, &self.current, locator);
                    }
                }
                self.paragraph_open = false;
                self.text_open = false;
                self.paragraph_locator = None;
            }
            match tag.local.as_str() {
                "tc" => {
                    let Some(table) = self.tables.last_mut() else {
                        return Err(ParseCode::Invalid);
                    };
                    if !table.cell_open || self.paragraph_open {
                        return Err(ParseCode::Invalid);
                    }
                    table.cell_open = false;
                }
                "tr" => {
                    let Some(table) = self.tables.last_mut() else {
                        return Err(ParseCode::Invalid);
                    };
                    if !table.row_open || table.cell_open || self.paragraph_open {
                        return Err(ParseCode::Invalid);
                    }
                    table.row_open = false;
                }
                "tbl" => {
                    let Some(table) = self.tables.last() else {
                        return Err(ParseCode::Invalid);
                    };
                    if table.row_open || table.cell_open || self.paragraph_open {
                        return Err(ParseCode::Invalid);
                    }
                    self.tables.pop();
                }
                _ => {}
            }
            Ok(())
        }
    }
    let mut state = State {
        collector,
        paragraph: 0,
        table_index: 0,
        tables: Vec::new(),
        paragraph_locator: None,
        current: String::new(),
        paragraph_open: false,
        text_open: false,
        drawing_depth: 0,
    };
    parse_part(
        bytes,
        "document",
        &[WORD_NS, WORD_DRAWING_NS, DRAWING_NS, PICTURE_NS],
        &mut state,
        deadline,
    )
}

/// `collectSharedStrings`: the text of every `si` of `xl/sharedStrings.xml`.
fn collect_shared_strings(bytes: &[u8], deadline: Instant) -> Result<Vec<String>, ParseCode> {
    struct State {
        values: Vec<String>,
        current: String,
        item_depth: usize,
        text_depth: usize,
    }
    impl PartHandlers for State {
        fn opentag(&mut self, tag: &XmlTag) -> Result<(), ParseCode> {
            if tag.local == "si" {
                if self.item_depth > 0 {
                    return Err(ParseCode::Invalid);
                }
                if self.values.len() >= MAX_SHARED_STRINGS {
                    return Err(ParseCode::Limit);
                }
                self.current.clear();
                self.item_depth = 1;
            } else if self.item_depth > 0 {
                self.item_depth += 1;
                if tag.local == "t" {
                    self.text_depth += 1;
                }
            }
            Ok(())
        }
        fn text(&mut self, value: &str) -> Result<(), ParseCode> {
            if self.item_depth > 0 && self.text_depth > 0 {
                self.current.push_str(value);
            }
            Ok(())
        }
        fn closetag(&mut self, tag: &XmlTag) -> Result<(), ParseCode> {
            if self.item_depth == 0 {
                return Ok(());
            }
            if tag.local == "t" {
                self.text_depth = self.text_depth.saturating_sub(1);
            }
            self.item_depth -= 1;
            if tag.local == "si" {
                self.values.push(std::mem::take(&mut self.current));
                self.item_depth = 0;
            }
            Ok(())
        }
    }
    let mut state = State {
        values: Vec::new(),
        current: String::new(),
        item_depth: 0,
        text_depth: 0,
    };
    parse_part(bytes, "sst", &[SHEET_NS], &mut state, deadline)?;
    Ok(state.values)
}

/// `validCellReference`: one to three capital letters, then a row number up to 1048576.
fn valid_cell_reference(reference: &str) -> bool {
    let letters_end = reference
        .bytes()
        .take_while(|b| b.is_ascii_uppercase())
        .count();
    if !(1..=3).contains(&letters_end) {
        return false;
    }
    let (letters, digits) = reference.split_at(letters_end);
    if digits.is_empty()
        || digits.starts_with('0')
        || digits.len() > 7
        || !digits.bytes().all(|b| b.is_ascii_digit())
    {
        return false;
    }
    let row: u64 = digits.parse().unwrap_or(u64::MAX);
    if row > 1_048_576 {
        return false;
    }
    let column = letters
        .bytes()
        .fold(0u64, |column, b| column * 26 + u64::from(b - 64));
    column <= 16_384
}

/// `extractXlsxSheet`: every cell's value, inline or through the shared strings.
fn extract_xlsx_sheet(
    bytes: &[u8],
    sheet: usize,
    shared_strings: &[String],
    collector: &mut Collector,
    deadline: Instant,
) -> Result<(), ParseCode> {
    struct Cell {
        reference: String,
        kind: Option<String>,
        value: String,
        value_seen: bool,
    }
    struct State<'a> {
        sheet: usize,
        shared_strings: &'a [String],
        collector: &'a mut Collector,
        cell: Option<Cell>,
        value_open: bool,
        text_open: bool,
        cells: BTreeSet<String>,
        stack: Vec<String>,
    }
    impl PartHandlers for State<'_> {
        fn opentag(&mut self, tag: &XmlTag) -> Result<(), ParseCode> {
            // `stack.at(-1)` and `stack.at(-3)` once the name is pushed: the parent and the
            // grandparent, compared, not copied.
            let parent_is = |name: &str| self.stack.last().is_some_and(|parent| parent == name);
            let parent_is_row = parent_is("row");
            let parent_is_c = parent_is("c");
            let parent_is_is = parent_is("is");
            let parent_is_r = parent_is("r");
            let grandparent_is_sheet_data =
                self.stack.len() >= 3 && self.stack[self.stack.len() - 2] == "sheetData";
            self.stack.push(tag.local.clone());
            if tag.local == "c" {
                let reference = text_attribute(tag, "r", "").unwrap_or("");
                if self.cell.is_some()
                    || !parent_is_row
                    || !grandparent_is_sheet_data
                    || !valid_cell_reference(reference)
                    || self.cells.contains(reference)
                {
                    return Err(ParseCode::Invalid);
                }
                self.cells.insert(reference.to_string());
                self.cell = Some(Cell {
                    reference: reference.to_string(),
                    kind: text_attribute(tag, "t", "").map(str::to_string),
                    value: String::new(),
                    value_seen: false,
                });
            } else if self.cell.is_some() && tag.local == "v" {
                let Some(cell) = self.cell.as_mut() else {
                    unreachable!()
                };
                if !parent_is_c || cell.kind.as_deref() == Some("inlineStr") || cell.value_seen {
                    return Err(ParseCode::Invalid);
                }
                cell.value_seen = true;
                self.value_open = true;
            } else if self.cell.is_some() && tag.local == "t" {
                let Some(cell) = self.cell.as_ref() else {
                    unreachable!()
                };
                if cell.kind.as_deref() != Some("inlineStr") || (!parent_is_is && !parent_is_r) {
                    return Err(ParseCode::Invalid);
                }
                self.text_open = true;
            } else if self.value_open || self.text_open {
                return Err(ParseCode::Invalid);
            }
            Ok(())
        }
        fn text(&mut self, value: &str) -> Result<(), ParseCode> {
            if let Some(cell) = self.cell.as_mut() {
                if self.value_open || self.text_open {
                    cell.value.push_str(value);
                }
            }
            Ok(())
        }
        fn closetag(&mut self, tag: &XmlTag) -> Result<(), ParseCode> {
            self.stack.pop();
            if tag.local == "v" {
                self.value_open = false;
            }
            if tag.local == "t" {
                self.text_open = false;
            }
            if tag.local != "c" {
                return Ok(());
            }
            let Some(finished) = self.cell.take() else {
                return Ok(());
            };
            // The legacy takes a reference into `sharedStrings`; so does this.
            let shared_strings = self.shared_strings;
            let text = finished.value;
            let text: &str = if finished.kind.as_deref() == Some("s") {
                let Some(index) = index_number(&text) else {
                    return Err(ParseCode::Invalid);
                };
                let Some(index) = usize::try_from(index)
                    .ok()
                    .filter(|index| *index < shared_strings.len())
                else {
                    return Err(ParseCode::Invalid);
                };
                &shared_strings[index]
            } else {
                &text
            };
            if !text.is_empty() {
                append_text(
                    self.collector,
                    text,
                    Locator::XlsxCell {
                        sheet: self.sheet,
                        cell: finished.reference,
                    },
                );
            }
            Ok(())
        }
    }
    let mut state = State {
        sheet,
        shared_strings,
        collector,
        cell: None,
        value_open: false,
        text_open: false,
        cells: BTreeSet::new(),
        stack: Vec::new(),
    };
    parse_part(bytes, "worksheet", &[SHEET_NS], &mut state, deadline)
}

/// `extractPptxSlide`: the paragraphs of every shape of one slide.
fn extract_pptx_slide(
    bytes: &[u8],
    slide: usize,
    collector: &mut Collector,
    deadline: Instant,
) -> Result<(), ParseCode> {
    struct State<'a> {
        slide: usize,
        collector: &'a mut Collector,
        shape: u64,
        shape_index: u64,
        paragraph: u64,
        current: String,
        shape_open: bool,
        paragraph_open: bool,
        text_open: bool,
    }
    impl PartHandlers for State<'_> {
        fn opentag(&mut self, tag: &XmlTag) -> Result<(), ParseCode> {
            if tag.local == "sp" && tag.uri.as_ref() == PRESENTATION_NS {
                if self.shape_open {
                    return Err(ParseCode::Invalid);
                }
                self.shape = self.shape_index;
                self.shape_index += 1;
                self.paragraph = 0;
                self.shape_open = true;
            } else if self.shape_open && tag.local == "p" && tag.uri.as_ref() == DRAWING_NS {
                if self.paragraph_open {
                    return Err(ParseCode::Invalid);
                }
                self.paragraph_open = true;
                self.current.clear();
            } else if self.paragraph_open && tag.local == "t" && tag.uri.as_ref() == DRAWING_NS {
                self.text_open = true;
            }
            Ok(())
        }
        fn text(&mut self, value: &str) -> Result<(), ParseCode> {
            if self.paragraph_open && self.text_open {
                self.current.push_str(value);
            }
            Ok(())
        }
        fn closetag(&mut self, tag: &XmlTag) -> Result<(), ParseCode> {
            if tag.local == "t" && tag.uri.as_ref() == DRAWING_NS {
                self.text_open = false;
            }
            if tag.local == "p" && tag.uri.as_ref() == DRAWING_NS && self.paragraph_open {
                if !self.current.is_empty() {
                    append_text(
                        self.collector,
                        &self.current,
                        Locator::PptxShape {
                            slide: self.slide,
                            shape: self.shape,
                            paragraph: self.paragraph,
                        },
                    );
                }
                self.paragraph += 1;
                self.paragraph_open = false;
                self.text_open = false;
            }
            if tag.local == "sp" && tag.uri.as_ref() == PRESENTATION_NS {
                self.shape_open = false;
            }
            Ok(())
        }
    }
    let mut state = State {
        slide,
        collector,
        shape: 0,
        shape_index: 0,
        paragraph: 0,
        current: String::new(),
        shape_open: false,
        paragraph_open: false,
        text_open: false,
    };
    parse_part(
        bytes,
        "sld",
        &[PRESENTATION_NS, DRAWING_NS],
        &mut state,
        deadline,
    )
}

/// `extractOoxmlText` once the request is accepted: the success object, or the failure code.
pub fn extract_ooxml(
    bytes: Vec<u8>,
    job_id: &str,
    format: Format,
    deadline: Instant,
) -> Result<Value, FailureCode> {
    fn run(
        reader: &mut ZipReader,
        job_id: &str,
        format: Format,
        deadline: Instant,
    ) -> Result<Value, Failure> {
        let content_types = validate_package(reader, format, deadline)?;
        let main = MAIN_PART[format_index(format)];
        let main_relationships =
            if format != Format::Docx || reader.has_entry(&relationship_part(main)) {
                read_relationships(reader, main, &content_types, deadline)?
            } else {
                BTreeMap::new()
            };
        let mut collector = Collector::default();
        if format == Format::Docx {
            let bytes = reader.read_allowed_part(main)?;
            extract_docx_part(&bytes, &mut collector, deadline)?;
        } else {
            let bytes = reader.read_allowed_part(main)?;
            let parts = ordered_parts(
                &bytes,
                format,
                &main_relationships,
                &content_types,
                deadline,
            )?;
            let mut shared_strings: Vec<String> = Vec::new();
            if format == Format::Xlsx {
                let shared_type = office_rel("sharedStrings");
                let shared: Vec<&Relationship> = main_relationships
                    .values()
                    .filter(|value| value.rtype == shared_type)
                    .collect();
                if shared.len() > 1 {
                    return Err(ParseCode::Invalid.into());
                }
                if let Some(shared) = shared.first() {
                    require_content_type(&content_types, &shared.target, SHARED_STRINGS_TYPE)?;
                    let bytes = reader.read_allowed_part(&shared.target)?;
                    shared_strings = collect_shared_strings(&bytes, deadline)?;
                }
            }
            // Validate all selected parts' relationship metadata before any sheet/slide payload,
            // even if the eventual text budget stops extraction early.
            for part in &parts {
                if reader.has_entry(&relationship_part(part)) {
                    read_relationships(reader, part, &content_types, deadline)?;
                }
            }
            for (index, part) in parts.iter().enumerate() {
                let bytes = reader.read_allowed_part(part)?;
                if format == Format::Xlsx {
                    extract_xlsx_sheet(
                        &bytes,
                        index + 1,
                        &shared_strings,
                        &mut collector,
                        deadline,
                    )?;
                } else {
                    extract_pptx_slide(&bytes, index + 1, &mut collector, deadline)?;
                }
                if collector.truncated {
                    break;
                }
            }
        }
        finish(collector, job_id, format)
    }
    match ZipReader::new(bytes, ZipFormat::from_format(format), deadline) {
        Ok(mut reader) => {
            let outcome = run(&mut reader, job_id, format, deadline);
            reader.close();
            outcome.map_err(|Failure(code)| code)
        }
        Err(code) => Err(parser_failure(code)),
    }
}
