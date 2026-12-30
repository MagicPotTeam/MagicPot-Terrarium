//! Inputs large enough that a lookup which walks a list, or a copy that grows with the input,
//! would not finish within the operation deadline. The packages are built here, not stored;
//! `tests/data/scale-reference.json` holds only what the legacy extractor answered for them
//! (code or segment count, truncated, first and last segment), written by
//! `tools/gen-scale-reference.mjs` from the same constructions.
//!
//! The test prints the elapsed time of every case and what it guards; it asserts the answers
//! under the operation deadline (see `large_inputs_answer_like_the_legacy_child`), not the
//! times.

mod common;

use std::time::{Duration, Instant};

use magicpot_document_text::{extract, json, wire, Format};

const TYPES: &str = "http://schemas.openxmlformats.org/package/2006/content-types";
const OPC: &str = "http://schemas.openxmlformats.org/package/2006/relationships";
const REL: &str = "http://schemas.openxmlformats.org/officeDocument/2006/relationships";
const WORD: &str = "http://schemas.openxmlformats.org/wordprocessingml/2006/main";
const SHEET: &str = "http://schemas.openxmlformats.org/spreadsheetml/2006/main";
const MIME_DOCX: &str =
    "application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml";
const MIME_XLSX: &str =
    "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml";
const MIME_WORKSHEET: &str =
    "application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml";
const MIME_SHARED: &str =
    "application/vnd.openxmlformats-officedocument.spreadsheetml.sharedStrings+xml";
const DEFAULTS: &str = "<Default Extension=\"rels\" ContentType=\"application/vnd.openxmlformats-package.relationships+xml\"/><Default Extension=\"xml\" ContentType=\"application/xml\"/>";
const JOB_ID: &str = "0123456789abcdef0123456789abcdef";

/// A workbook with several sheets, all with the same XML.
fn xlsx_sheets(count: usize, sheet_xml: &str) -> Vec<u8> {
    let names: Vec<String> = (1..=count)
        .map(|index| format!("xl/worksheets/sheet{index}.xml"))
        .collect();
    let overrides: Vec<(&str, &str)> = std::iter::once(("xl/workbook.xml", MIME_XLSX))
        .chain(names.iter().map(|name| (name.as_str(), MIME_WORKSHEET)))
        .collect();
    let mut sheets = String::new();
    let mut relations = String::new();
    for index in 1..=count {
        sheets.push_str(&format!(
            "<sheet name=\"Sheet{index}\" sheetId=\"{index}\" r:id=\"sheet{index}\"/>"
        ));
        relations.push_str(&format!("<Relationship Id=\"sheet{index}\" Type=\"http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet\" Target=\"worksheets/sheet{index}.xml\"/>"));
    }
    let mut all = vec![
        common::Entry::new("[Content_Types].xml", content_types(&overrides, "")),
        common::Entry::new("_rels/.rels", relationships(MAIN_REL_XLSX)),
        common::Entry::new(
            "xl/workbook.xml",
            format!("<workbook xmlns=\"{SHEET}\" xmlns:r=\"{REL}\"><sheets>{sheets}</sheets></workbook>"),
        ),
        common::Entry::new("xl/_rels/workbook.xml.rels", relationships(&relations)),
    ];
    all.extend(names.iter().map(|name| common::Entry::new(name, sheet_xml)));
    zip(all)
}

/// `levels` nested elements, each declaring `declarations` prefixes, then `tags` elements
/// with `attributes` attributes under a prefix declared only on the root.
fn nested_declarations(
    levels: usize,
    declarations: usize,
    tags: usize,
    attributes: usize,
) -> String {
    let mut declared = String::new();
    for index in 0..declarations {
        declared.push_str(&format!(" xmlns:p{index:03}=\"u\""));
    }
    let mut attribute_text = String::new();
    for index in 0..attributes {
        attribute_text.push_str(&format!(
            " q:{}{}=\"\"",
            (b'a' + (index / 26) as u8) as char,
            (b'a' + (index % 26) as u8) as char
        ));
    }
    let mut out = format!("<worksheet xmlns=\"{SHEET}\" xmlns:q=\"u\">");
    for _ in 0..levels {
        out.push_str(&format!("<a{declared}>"));
    }
    for _ in 0..tags {
        out.push_str(&format!("<x{attribute_text}/>"));
    }
    for _ in 0..levels {
        out.push_str("</a>");
    }
    out.push_str("</worksheet>");
    out
}

/// `count` attribute names of three letters under the prefix `x`, all with the same length.
fn three_letter_attributes(count: usize) -> String {
    let mut out = String::new();
    for index in 0..count {
        out.push_str(&format!(
            " x:{}{}{}=\"\"",
            (b'a' + ((index / 676) % 26) as u8) as char,
            (b'a' + ((index / 26) % 26) as u8) as char,
            (b'a' + (index % 26) as u8) as char
        ));
    }
    out
}

/// A sheet whose name is `name_digits` + 12 characters long, with `relationship_count`
/// relationships in its relationships part.
fn long_named_sheet(name_digits: usize, relationship_count: usize) -> Vec<u8> {
    let sheet = format!("sheet1{}.xml", "7".repeat(name_digits));
    let mut relations = String::new();
    for _ in 0..relationship_count {
        relations.push_str("<Relationship Target=\"a\"/>");
    }
    zip(vec![
        common::Entry::new(
            "[Content_Types].xml",
            content_types(
                &[
                    ("xl/workbook.xml", MIME_XLSX),
                    (&format!("xl/worksheets/{sheet}"), MIME_WORKSHEET),
                ],
                "",
            ),
        ),
        common::Entry::new("_rels/.rels", relationships(MAIN_REL_XLSX)),
        common::Entry::new(
            "xl/workbook.xml",
            format!("<workbook xmlns=\"{SHEET}\" xmlns:r=\"{REL}\"><sheets><sheet name=\"Sheet1\" sheetId=\"1\" r:id=\"sheet1\"/></sheets></workbook>"),
        ),
        common::Entry::new(
            "xl/_rels/workbook.xml.rels",
            relationships(&format!("<Relationship Id=\"sheet1\" Type=\"http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet\" Target=\"worksheets/{sheet}\"/>")),
        ),
        common::Entry::new(
            &format!("xl/worksheets/{sheet}"),
            format!("<worksheet xmlns=\"{SHEET}\"><sheetData><row r=\"1\"><c r=\"A1\" t=\"inlineStr\"><is><t>hello</t></is></c></row></sheetData></worksheet>"),
        ),
        common::Entry::new(
            &format!("xl/worksheets/_rels/{sheet}.rels"),
            relationships(&relations),
        ),
    ])
}

fn repeat(count: usize, mut make: impl FnMut(usize) -> String) -> String {
    (0..count).map(&mut make).collect()
}

fn content_types(overrides: &[(&str, &str)], more: &str) -> String {
    let mut out = format!("<Types xmlns=\"{TYPES}\">{DEFAULTS}");
    for (part, kind) in overrides {
        out.push_str(&format!(
            "<Override PartName=\"/{part}\" ContentType=\"{kind}\"/>"
        ));
    }
    out.push_str(more);
    out.push_str("</Types>");
    out
}

fn relationships(content: &str) -> String {
    format!("<Relationships xmlns=\"{OPC}\">{content}</Relationships>")
}

const MAIN_REL_DOCX: &str = "<Relationship Id=\"main\" Type=\"http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument\" Target=\"word/document.xml\"/>";
const MAIN_REL_XLSX: &str = "<Relationship Id=\"main\" Type=\"http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument\" Target=\"xl/workbook.xml\"/>";

fn document(body: &str, root_attributes: &str, body_attributes: &str) -> String {
    format!(
        "<w:document xmlns:w=\"{WORD}\"{root_attributes}><w:body{body_attributes}>{body}</w:body></w:document>"
    )
}

fn p(text: &str, attributes: &str) -> String {
    format!("<w:p{attributes}><w:r><w:t>{text}</w:t></w:r></w:p>")
}

fn zip(entries: Vec<common::Entry>) -> Vec<u8> {
    let entries: Vec<common::Entry> = entries
        .into_iter()
        .map(|entry| entry.compression(common::Compression::Deflate))
        .collect();
    common::make_zip(&entries, b"")
}

fn docx(document: &str, more_types: &str) -> Vec<u8> {
    zip(vec![
        common::Entry::new(
            "[Content_Types].xml",
            content_types(&[("word/document.xml", MIME_DOCX)], more_types),
        ),
        common::Entry::new("_rels/.rels", relationships(MAIN_REL_DOCX)),
        common::Entry::new("word/document.xml", document),
    ])
}

fn xlsx(sheet_xml: &str) -> Vec<u8> {
    zip(vec![
        common::Entry::new(
            "[Content_Types].xml",
            content_types(
                &[("xl/workbook.xml", MIME_XLSX), ("xl/worksheets/sheet1.xml", MIME_WORKSHEET)],
                "",
            ),
        ),
        common::Entry::new("_rels/.rels", relationships(MAIN_REL_XLSX)),
        common::Entry::new(
            "xl/workbook.xml",
            format!(
                "<workbook xmlns=\"{SHEET}\" xmlns:r=\"{REL}\"><sheets><sheet name=\"Sheet1\" sheetId=\"1\" r:id=\"sheet1\"/></sheets></workbook>"
            ),
        ),
        common::Entry::new(
            "xl/_rels/workbook.xml.rels",
            relationships("<Relationship Id=\"sheet1\" Type=\"http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet\" Target=\"worksheets/sheet1.xml\"/>"),
        ),
        common::Entry::new("xl/worksheets/sheet1.xml", sheet_xml),
    ])
}

/// The part of an answer the reference file keeps.
fn summary(name: &str, frame: &[u8]) -> json::Value {
    let value = json::parse(std::str::from_utf8(frame).expect("the frame is UTF-8"))
        .expect("the frame is JSON");
    let mut fields = vec![(("name".to_string()), json::Value::String(name.to_string()))];
    let ok = value.get("ok").and_then(json::Value::as_bool).expect("ok");
    fields.push(("ok".to_string(), json::Value::Bool(ok)));
    if !ok {
        fields.push((
            "code".to_string(),
            value.get("code").cloned().expect("code"),
        ));
    } else {
        let segments = value
            .get("segments")
            .and_then(json::Value::as_array)
            .expect("segments");
        fields.push((
            "segments".to_string(),
            json::Value::Number(segments.len() as f64),
        ));
        fields.push((
            "truncated".to_string(),
            value.get("truncated").cloned().expect("truncated"),
        ));
        fields.push(("first".to_string(), shorten(&segments[0])));
        fields.push(("last".to_string(), shorten(&segments[segments.len() - 1])));
    }
    json::Value::Object(fields)
}

/// A segment as the reference keeps it: a text longer than 64 characters by its length and
/// its ends, so that the reference file stays small.
fn shorten(segment: &json::Value) -> json::Value {
    let mut fields = Vec::new();
    for (key, value) in segment.as_object().expect("a segment object") {
        if key == "text" {
            if let Some(text) = value.as_str() {
                let chars: Vec<char> = text.chars().collect();
                if chars.len() > 64 {
                    fields.push((
                        key.clone(),
                        json::Value::Object(vec![
                            ("chars".to_string(), json::Value::Number(chars.len() as f64)),
                            (
                                "head".to_string(),
                                json::Value::String(chars[..16].iter().collect()),
                            ),
                            (
                                "tail".to_string(),
                                json::Value::String(chars[chars.len() - 8..].iter().collect()),
                            ),
                        ]),
                    ));
                    continue;
                }
            }
        }
        fields.push((key.clone(), value.clone()));
    }
    json::Value::Object(fields)
}

fn compact(value: &json::Value) -> String {
    let mut out = Vec::new();
    json::write_value(&mut out, value);
    String::from_utf8(out).expect("UTF-8")
}

fn reference() -> Vec<(String, json::Value)> {
    let text = include_str!("data/scale-reference.json");
    let value = json::parse(text).expect("the reference file is JSON");
    value
        .as_array()
        .expect("an array of cases")
        .iter()
        .filter_map(|case| {
            let name = case.get("name")?.as_str()?.to_string();
            let ok = case.get("segments").is_some();
            let mut kept = vec![
                ("name".to_string(), json::Value::String(name.clone())),
                ("ok".to_string(), json::Value::Bool(ok)),
            ];
            if case.get("segments").is_some() {
                for key in ["segments", "truncated", "first", "last"] {
                    kept.push((key.to_string(), case.get(key).cloned().expect(key)));
                }
            } else {
                kept.push(("code".to_string(), case.get("code").cloned().expect("code")));
            }
            Some((name, json::Value::Object(kept)))
        })
        .collect()
}

/// A workbook with a shared-strings part; the workbook XML may carry more than the sheets.
fn xlsx_shared(sheet_xml: &str, shared_xml: &str, workbook_extra: &str) -> Vec<u8> {
    zip(vec![
        common::Entry::new(
            "[Content_Types].xml",
            content_types(
                &[
                    ("xl/workbook.xml", MIME_XLSX),
                    ("xl/worksheets/sheet1.xml", MIME_WORKSHEET),
                    ("xl/sharedStrings.xml", MIME_SHARED),
                ],
                "",
            ),
        ),
        common::Entry::new("_rels/.rels", relationships(MAIN_REL_XLSX)),
        common::Entry::new(
            "xl/workbook.xml",
            format!("<workbook xmlns=\"{SHEET}\" xmlns:r=\"{REL}\"><sheets><sheet name=\"Sheet1\" sheetId=\"1\" r:id=\"sheet1\"/></sheets>{workbook_extra}</workbook>"),
        ),
        common::Entry::new(
            "xl/_rels/workbook.xml.rels",
            relationships("<Relationship Id=\"sheet1\" Type=\"http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet\" Target=\"worksheets/sheet1.xml\"/><Relationship Id=\"shared\" Type=\"http://schemas.openxmlformats.org/officeDocument/2006/relationships/sharedStrings\" Target=\"sharedStrings.xml\"/>"),
        ),
        common::Entry::new("xl/sharedStrings.xml", shared_xml),
        common::Entry::new("xl/worksheets/sheet1.xml", sheet_xml),
    ])
}

/// One row per cell, every cell showing the first shared string.
fn shared_cells(count: usize) -> String {
    format!(
        "<worksheet xmlns=\"{SHEET}\"><sheetData>{}</sheetData></worksheet>",
        repeat(count, |row| format!(
            "<row r=\"{}\"><c r=\"A{}\" t=\"s\"><v>0</v></c></row>",
            row + 1,
            row + 1
        ))
    )
}

fn one_shared(length: usize) -> String {
    format!(
        "<sst xmlns=\"{SHEET}\"><si><t>{}</t></si></sst>",
        "s".repeat(length)
    )
}

/// A namespace declaration of `length` characters on the root.
fn huge_uri_attribute(length: usize) -> String {
    format!(" xmlns:x=\"urn:{}\"", "u".repeat(length))
}

/// An element name of `length` characters.
fn heavy_name(length: usize) -> String {
    format!("H{}", "e".repeat(length - 1))
}

/// A case: its name in the reference file, the format, what it guards against (the cost a
/// change could bring back), and the package builder.
type Case = (&'static str, Format, &'static str, Box<dyn Fn() -> Vec<u8>>);

/// The case whose time is the linear reference for every deadline.
const LINEAR_REFERENCE: &str = "docx 20000 paragraphs";

#[test]
fn large_inputs_answer_like_the_legacy_child() {
    let cases: Vec<Case> = vec![
        (
            "xlsx empty cells 99990",
            Format::Xlsx,
            "ooxml.rs `cells` (BTreeSet insert and lookup per cell): a linear scan over the cells seen so far",
            Box::new(|| {
                xlsx(&format!(
                    "<worksheet xmlns=\"{SHEET}\"><sheetData><row r=\"1\">{}<c r=\"B1\" t=\"inlineStr\"><is><t>hello</t></is></c></row></sheetData></worksheet>",
                    repeat(99990, |index| format!("<c r=\"A{}\"/>", index + 1))
                ))
            }),
        ),
        (
            "xlsx value cells 30000",
            Format::Xlsx,
            "ooxml.rs `cells` (BTreeSet insert and lookup per cell): a linear scan over the cells seen so far",
            Box::new(|| {
                xlsx(&format!(
                    "<worksheet xmlns=\"{SHEET}\"><sheetData>{}</sheetData></worksheet>",
                    repeat(30000, |index| format!(
                        "<row r=\"{}\"><c r=\"A{}\"><v>{index}</v></c></row>",
                        index + 1,
                        index + 1
                    ))
                ))
            }),
        ),
        (
            "docx content types 87000 overrides",
            Format::Docx,
            "ooxml.rs `overrides` (BTreeMap insert per Override, lookup per part in `content_type_of`): a linear scan",
            Box::new(|| {
                docx(
                    &document(&p("hello", ""), "", ""),
                    &repeat(87000, |index| {
                        format!("<Override PartName=\"/a{index}\" ContentType=\"a/b\"/>")
                    }),
                )
            }),
        ),
        (
            "docx content types 50000 defaults",
            Format::Docx,
            "ooxml.rs `defaults` (BTreeMap insert per Default, lookup per part): a linear scan",
            Box::new(|| {
                docx(
                    &document(&p("hello", ""), "", ""),
                    &repeat(50000, |index| {
                        format!("<Default Extension=\"e{index}\" ContentType=\"a/b\"/>")
                    }),
                )
            }),
        ),
        (
            "docx 100000 attributes on one tag",
            Format::Docx,
            "saxes.rs `attribute_index` (BTreeMap in `set_attribute`): a linear scan over the tag's attributes",
            Box::new(|| {
                docx(
                    &document(
                        &p("hello", &repeat(100000, |index| format!(" a{index}=\"\""))),
                        "",
                        "",
                    ),
                    "",
                )
            }),
        ),
        (
            "docx 50000 namespace declarations",
            Format::Docx,
            "saxes.rs `ns_index` (`set_ns`/`ns_get`) and `resolve`: a linear scan over the declarations of every open tag",
            Box::new(|| {
                docx(
                    &document(
                        &repeat(2000, |_| p("hello", "")),
                        &repeat(50000, |index| format!(" xmlns:p{index}=\"u\"")),
                        "",
                    ),
                    "",
                )
            }),
        ),
        (
            "docx heavy parent 3 MB attribute 50000 children",
            Format::Docx,
            "saxes.rs `open_self_closing_tag`/`close_tag`: a clone of the open tag (with its attributes) per child",
            Box::new(|| {
                docx(
                    &document(
                        &format!(
                            "{}{}",
                            p("hello", ""),
                            repeat(50000, |_| "<w:p/>".to_string())
                        ),
                        "",
                        &format!(" a=\"{}\"", "x".repeat(3 * 1024 * 1024)),
                    ),
                    "",
                )
            }),
        ),
        (
            "docx 20000 paragraphs",
            Format::Docx,
            "nothing by itself: the linear reference every other case's deadline is measured against",
            Box::new(|| {
                docx(
                    &document(
                        &repeat(20000, |index| p(&format!("paragraph {index}"), "")),
                        "",
                        "",
                    ),
                    "",
                )
            }),
        ),
        // One shared string shown by every cell (the legacy takes a reference
        // into the table), a parent with a huge name and many short children (the legacy
        // looks at `stack.at(-1)` without copying), and a long `<!` run (saxes measures the
        // buffer in UTF-16 units without walking it again for every character).
        (
            "xlsx shared string 2 MB 49998 cells",
            Format::Xlsx,
            "ooxml.rs shared strings (the `t=\"s\"` cell): a clone of the shared string per cell",
            Box::new(|| xlsx_shared(&shared_cells(49998), &one_shared(2 * 1024 * 1024), "")),
        ),
        (
            "xlsx shared string 200 KB 20000 cells",
            Format::Xlsx,
            "ooxml.rs shared strings, the same place on an answer that is not LIMIT (too small to catch the clone by time)",
            Box::new(|| xlsx_shared(&shared_cells(20000), &one_shared(200 * 1024), "")),
        ),
        (
            "xlsx sheet heavy element name 1500 KB 50000 children",
            Format::Xlsx,
            "ooxml.rs worksheet handler (parent and grandparent of a cell): a clone of their names per child",
            Box::new(|| {
                let name = heavy_name(1500 * 1024);
                let sheet = format!(
                    "<worksheet xmlns=\"{SHEET}\"><sheetData><row r=\"1\"><c r=\"A1\" t=\"inlineStr\"><is><t>hello</t></is></c></row></sheetData><{name}>{}</{name}></worksheet>",
                    "<x/>".repeat(50000)
                );
                xlsx_shared(&sheet, &one_shared(4), "")
            }),
        ),
        (
            "xlsx workbook heavy element name 1500 KB 50000 children",
            Format::Xlsx,
            "ooxml.rs `ordered_parts` (parent of a sheet): a clone of its name per child",
            Box::new(|| {
                let name = heavy_name(1500 * 1024);
                let extra = format!("<{name}>{}</{name}>", "<x/>".repeat(50000));
                xlsx_shared(&shared_cells(2), &one_shared(4), &extra)
            }),
        ),
        (
            "docx waka bang 65530 a at start",
            Format::Docx,
            "saxes.rs `open_waka_bang` length (a run just under one chunk; too short to catch a per-character count by time)",
            Box::new(|| docx(&format!("<!{}", "a".repeat(65530)), "")),
        ),
        (
            "docx waka bang 600000 a in body",
            Format::Docx,
            "saxes.rs `open_waka_bang` length: counting the whole buffer per character (not catchable by time: the parse stops after the chunk with the first error, so that costs about 0.7 s here whatever the input)",
            Box::new(|| {
                docx(
                    &document(
                        &format!("{}<!{}", p("hello", ""), "a".repeat(600000)),
                        "",
                        "",
                    ),
                    "",
                )
            }),
        ),
        // The duplicate check of attributes keys by the URI's length first
        // and reads its content only where the original does, and the XML declaration is
        // lent to the listener, not copied per declaration.
        (
            "docx huge namespace URI 1500 KB 50000 prefixed attributes",
            Format::Docx,
            "saxes.rs `SeenKey` (duplicate check of attributes): copying the URI into the key per attribute",
            Box::new(|| {
                let body_text = format!("{}{}", p("hello", ""), "<w:p x:k=\"1\"/>".repeat(50000));
                docx(
                    &document(&body_text, &huge_uri_attribute(1500 * 1024), ""),
                    "",
                )
            }),
        ),
        (
            "docx huge namespace URI 1500 KB 50000 tags two prefixed attributes",
            Format::Docx,
            "saxes.rs `SeenKey`: comparing the URI's content per attribute (its length is compared first)",
            Box::new(|| {
                let body_text = format!(
                    "{}{}",
                    p("hello", ""),
                    "<w:p x:a=\"1\" x:bb=\"1\"/>".repeat(50000)
                );
                docx(
                    &document(&body_text, &huge_uri_attribute(1500 * 1024), ""),
                    "",
                )
            }),
        ),
        (
            "docx xml declaration 3.8 MB version then 9362 declarations",
            Format::Docx,
            "saxes.rs `xml_decl`: a clone of the declaration (its version) per `<?xml ...?>`",
            Box::new(|| {
                docx(
                    &format!(
                        "<?xml version=\"1.{}\"?>{}  ",
                        "0".repeat(59 * 65536 - 20),
                        "<?xml?>".repeat(9362)
                    ),
                    "",
                )
            }),
        ),
        (
            "xlsx nested declarations 62 levels 600 each 11000 tags 40 prefixed attributes two sheets",
            Format::Xlsx,
            "saxes.rs `resolve` (`bindings`): looking through the declarations of every open tag for each prefixed name",
            Box::new(|| xlsx_sheets(2, &nested_declarations(62, 600, 11000, 40))),
        ),
        (
            "docx 12 tags 10000 equal length attributes under a 16370 unit URI",
            Format::Docx,
            "saxes.rs `SeenKey::cmp`: reading the URI's content for every comparison between keys of one length under one handle (not catchable by time: the original is slower than that)",
            Box::new(|| {
                let attributes = three_letter_attributes(10000);
                docx(
                    &document(
                        &format!(
                            "{}{}",
                            p("hello", ""),
                            repeat(12, |_| format!("<w:p{attributes}/>"))
                        ),
                        &format!(" xmlns:x=\"urn:{}\"", "u".repeat(16366)),
                        "",
                    ),
                    "",
                )
            }),
        ),
        (
            "xlsx sheet name 65000 characters 99990 relationships without id",
            Format::Xlsx,
            "zip.rs `validate_relationship_part` and ooxml.rs `parse_relationships` (`SourcePart`): scanning and splitting the source part's name for every relationship (not catchable by time: at most about two seconds here within the entry limits)",
            Box::new(|| long_named_sheet(65000, 99990)),
        ),
    ];
    let reference = reference();
    assert_eq!(
        reference.len(),
        cases.len(),
        "reference and test list the same cases"
    );
    // Every case runs under an operation deadline of its own: fifty times the linear reference
    // case ("docx 20000 paragraphs"), at least 3 seconds and at most 20 seconds. The
    // reference case runs once to warm up (not counted) and then three times, and the
    // smallest time is the baseline; a baseline over two seconds fails right there, since a
    // slower regular path would loosen every other deadline with it. The real program has
    // four seconds, and `ZipReader::new` caps its own deadline at five seconds from its
    // start, so with a deadline over five seconds the reading of parts and the inflating
    // still stop at five; only the handling of the XML gets the rest. The table of what
    // fails when an old cost is brought back was made with a 3 second deadline and a 60 ms
    // baseline, that is at fifty times the baseline, so a slower machine, where the multiple
    // and not the floor decides, judges the same way. A cost that grows with the input
    // misses its deadline and answers CANCELLED, which the reference never says; the
    // deadline stops the run, so a regression fails in minutes, not hours. A case that
    // answers CANCELLED where the reference does not is run once more before it fails (a
    // machine that stalled for a moment is not a regression); the table shows the first
    // time of such a case.
    let baseline = {
        let index = cases
            .iter()
            .position(|case| case.0 == LINEAR_REFERENCE)
            .expect("the linear reference case");
        let run = || {
            let bytes = cases[index].3();
            let started = Instant::now();
            let result = extract::extract(
                &wire::Request {
                    job_id: JOB_ID.to_string(),
                    format: cases[index].1,
                    bytes,
                },
                started + Duration::from_secs(30),
            );
            assert_ne!(
                result.get("code").and_then(json::Value::as_str),
                Some("CANCELLED"),
                "the linear reference case"
            );
            started.elapsed()
        };
        run();
        let mut times = Vec::new();
        for _ in 0..3 {
            times.push(run());
        }
        times.sort();
        times[0]
    };
    assert!(
        baseline <= Duration::from_secs(2),
        "the linear reference case took {baseline:?}: the regular path is slower, and every deadline is a multiple of it"
    );
    let budget = Duration::min(
        Duration::max(Duration::from_secs(3), baseline * 50),
        Duration::from_secs(20),
    );
    let mut report = Vec::new();
    let mut failures = Vec::new();
    for ((name, format, guards, make), (reference_name, expected)) in cases.iter().zip(&reference) {
        assert_eq!(
            name, reference_name,
            "same order in the file and in the test"
        );
        let bytes = make();
        let size = bytes.len();
        let started = Instant::now();
        let mut result = extract::extract(
            &wire::Request {
                job_id: JOB_ID.to_string(),
                format: *format,
                bytes: bytes.clone(),
            },
            started + budget,
        );
        let mut frame =
            wire::serialize_result_frame(&result, JOB_ID, *format).expect("a valid result frame");
        frame.push(b'\n');
        let mut elapsed = started.elapsed();
        let mut actual = summary(name, &frame);
        let expected_code = expected.get("code").and_then(json::Value::as_str);
        let mut first_run = None;
        if result.get("code").and_then(json::Value::as_str) == Some("CANCELLED")
            && expected_code != Some("CANCELLED")
        {
            // Once more: a machine that stalled for a moment is not a regression.
            first_run = Some(elapsed);
            let started = Instant::now();
            result = extract::extract(
                &wire::Request {
                    job_id: JOB_ID.to_string(),
                    format: *format,
                    bytes,
                },
                started + budget,
            );
            let mut frame = wire::serialize_result_frame(&result, JOB_ID, *format)
                .expect("a valid result frame");
            frame.push(b'\n');
            elapsed = started.elapsed();
            actual = summary(name, &frame);
        }
        let same = compact(&actual) == compact(expected);
        // What the program answered (not what was expected), so that a FAIL line says what
        // went wrong by itself.
        let outcome = match actual.get("code").and_then(json::Value::as_str) {
            Some(code) => code.to_string(),
            None => format!(
                "{} segments, truncated {}",
                actual.get("segments").map(compact).unwrap_or_default(),
                actual.get("truncated").map(compact).unwrap_or_default()
            ),
        };
        let again = match first_run {
            None => String::new(),
            Some(first) => format!(" (run again; the first run took {first:?})"),
        };
        report.push(format!(
            "{} {name} ({size} bytes): {outcome} in {elapsed:?}{again} of {budget:?}; guards: {guards}",
            if same { "ok  " } else { "FAIL" }
        ));
        if !same {
            failures.push(format!(
                "{name}\nactual   {}\nexpected {}\nguards   {guards}",
                compact(&actual),
                compact(expected)
            ));
        }
    }
    eprintln!(
        "linear reference {LINEAR_REFERENCE}: {baseline:?} (warm-up, then the smallest of three)\n{}",
        report.join("\n")
    );
    assert!(
        failures.is_empty(),
        "{} case(s) not like the legacy child:\n{}",
        failures.len(),
        failures.join("\n")
    );
}

#[test]
fn twenty_thousand_paragraphs_answer_within_the_operation_deadline() {
    // The same input through the real program: a quadratic lookup would be CANCELLED here,
    // or killed by the watchdog (exit code 2, nothing written).
    let request = wire::serialize_request(
        JOB_ID,
        Format::Docx,
        &docx(
            &document(
                &repeat(20000, |index| p(&format!("paragraph {index}"), "")),
                "",
                "",
            ),
            "",
        ),
    )
    .expect("a valid request");
    let (status, stdout) = common::corpus_process::run(
        env!("CARGO_BIN_EXE_magicpot-document-text"),
        &request,
        Duration::from_secs(20),
    );
    assert_eq!(status, 0, "the program answered and took the receipt");
    let value = json::parse(stdout.trim_end()).expect("a frame");
    assert!(value.get("ok").and_then(json::Value::as_bool) == Some(true));
    assert_eq!(
        value
            .get("segments")
            .and_then(json::Value::as_array)
            .map(<[json::Value]>::len),
        Some(1024)
    );
}
