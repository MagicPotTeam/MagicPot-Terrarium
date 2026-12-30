//! ZIP container reader: the ZIP cases of `zipXmlReader.test.ts`, ported.

mod common;

use std::time::{Duration, Instant};

use common::*;
use magicpot_document_text::zip::{
    allowed_part, validate_internal_part_reference, ZipFormat, ZipReader,
};
use magicpot_document_text::ParseCode;

fn far_deadline() -> Instant {
    Instant::now() + Duration::from_secs(60)
}

fn open(zip: Vec<u8>, format: ZipFormat) -> Result<ZipReader, ParseCode> {
    ZipReader::new(zip, format, far_deadline())
}

fn read(zip: Vec<u8>, name: &str, format: ZipFormat) -> Result<Vec<u8>, ParseCode> {
    open(zip, format)?.read_allowed_part(name)
}

fn names(reader: &ZipReader) -> Vec<&str> {
    reader
        .entries()
        .iter()
        .map(|entry| entry.name.as_str())
        .collect()
}

fn text(bytes: &[u8]) -> String {
    String::from_utf8_lossy(bytes).into_owned()
}

#[test]
fn reads_a_minimal_opc_package_from_detached_bytes() {
    let zip = minimal_opc_zip("docx");
    let mut reader = open(zip, ZipFormat::Docx).expect("package");
    assert_eq!(
        names(&reader),
        ["[Content_Types].xml", "_rels/.rels", "word/document.xml"]
    );
    let first = reader
        .read_allowed_part("word/document.xml")
        .expect("document");
    assert!(text(&first).contains("Hello 世界🙂"));
    assert!(reader.has_entry("word/document.xml"));
    assert!(!reader.has_entry("word/other.xml"));
}

#[test]
fn supports_store_and_deflate_and_reads_cached_parts_again() {
    let zip = make_zip(
        &[
            Entry::new("[Content_Types].xml", "<Types/>"),
            Entry::new("_rels/.rels", "<Relationships/>").compression(Compression::Deflate),
        ],
        &[],
    );
    let mut reader = open(zip, ZipFormat::Auto).expect("package");
    let first = reader
        .read_allowed_part("[Content_Types].xml")
        .expect("content types");
    let second = reader
        .read_allowed_part("[Content_Types].xml")
        .expect("content types again");
    assert_eq!(text(&first), "<Types/>");
    assert_eq!(first, second);
    assert!(reader.read_allowed_part("_rels/.rels").is_ok());
}

#[test]
fn rejects_metadata_before_inflation() {
    let cases: Vec<(Vec<u8>, ParseCode)> =
        vec![
            (
                make_zip(
                    &[Entry::new("[Content_Types].xml", "<Types/>").corrupt_crc()],
                    &[],
                ),
                ParseCode::Invalid,
            ),
            (
                make_zip(
                    &[Entry::new("[Content_Types].xml", "<Types/>").flags(0x1)],
                    &[],
                ),
                ParseCode::Unsupported,
            ),
            (
                make_zip(
                    &[Entry::new("[Content_Types].xml", "<Types/>").extra(&zip64_extra())],
                    &[],
                ),
                ParseCode::Unsupported,
            ),
            (
                make_zip(
                    &[Entry::new("[Content_Types].xml", "<Types/>").version_needed(45)],
                    &[],
                ),
                ParseCode::Unsupported,
            ),
            (
                make_zip(
                    &[Entry::new("[Content_Types].xml", "<Types/>")
                        .local_method(Compression::Deflate)],
                    &[],
                ),
                ParseCode::Invalid,
            ),
        ];
    for (zip, code) in cases {
        assert_eq!(open(zip, ZipFormat::Auto).map(|_| ()).unwrap_err(), code);
    }
    let mut truncated = make_zip(&[Entry::new("[Content_Types].xml", "<Types/>")], &[]);
    truncated.pop();
    assert_eq!(
        read(truncated, "[Content_Types].xml", ZipFormat::Auto).unwrap_err(),
        ParseCode::Invalid
    );
}

#[test]
fn rejects_unsafe_names_aliases_links_macros_ole_and_unknown_parts() {
    let names = [
        "../[Content_Types].xml",
        "a/../[Content_Types].xml",
        "/[Content_Types].xml",
        "C:[Content_Types].xml",
        "a\\b.xml",
        "a%2fb.xml",
        "a\u{1}.xml",
        "MACRO/VBA",
        "word/vbaProject.bin",
        "word/embeddings/oleObject1.bin",
    ];
    for name in names {
        let zip = make_zip(&[Entry::new(name, "<x/>")], &[]);
        assert_eq!(
            open(zip, ZipFormat::Auto).map(|_| ()).unwrap_err(),
            ParseCode::Unsupported,
            "{name}"
        );
    }
    for (left, right) in [
        ("word/document.xml", "WORD/DOCUMENT.XML"),
        ("a.xml", "a.xml"),
    ] {
        let zip = make_zip(&[Entry::new(left, "<x/>"), Entry::new(right, "<x/>")], &[]);
        assert_eq!(
            open(zip, ZipFormat::Auto).map(|_| ()).unwrap_err(),
            ParseCode::Unsupported,
            "{left} vs {right}"
        );
    }
    let link = make_zip(
        &[Entry::new("word/link.xml", "<x/>")
            .version_made_by(0x0314)
            .external_attributes(0xa0000000)],
        &[],
    );
    assert_eq!(
        open(link, ZipFormat::Auto).map(|_| ()).unwrap_err(),
        ParseCode::Unsupported
    );
    let unknown = make_zip(&[Entry::new("word/unknown.xml", "<x/>")], &[]);
    assert_eq!(
        read(unknown, "word/unknown.xml", ZipFormat::Docx).unwrap_err(),
        ParseCode::Unsupported
    );
}

#[test]
fn does_not_inflate_media_and_counts_declared_and_actual_expansion() {
    let media = make_zip(
        &[Entry::new("word/media/image.png", "not xml").compression(Compression::Deflate)],
        &[],
    );
    assert_eq!(
        read(media, "word/media/image.png", ZipFormat::Docx).unwrap_err(),
        ParseCode::Unsupported
    );
    let zeros = vec![0u8; 4 * 1024 * 1024];
    let bomb: Vec<Entry> = (0..5)
        .map(|index| {
            Entry::new(&format!("[Content_Types].xml.part{index}"), zeros.clone())
                .compression(Compression::Deflate)
        })
        .collect();
    assert_eq!(
        open(make_zip(&bomb, &[]), ZipFormat::Auto)
            .map(|_| ())
            .unwrap_err(),
        ParseCode::Limit
    );
}

#[test]
fn bounds_entries_and_entry_bytes() {
    let many: Vec<Entry> = (0..257)
        .map(|index| Entry::new(&format!("x{index}.xml"), "<x/>"))
        .collect();
    assert_eq!(
        open(make_zip(&many, &[]), ZipFormat::Auto)
            .map(|_| ())
            .unwrap_err(),
        ParseCode::Limit
    );
    let exactly = make_zip(&many[..256], &[]);
    assert!(open(exactly, ZipFormat::Auto).is_ok());
    let big = vec![0u8; 4 * 1024 * 1024 + 1];
    assert_eq!(
        open(
            make_zip(&[Entry::new("[Content_Types].xml", big)], &[]),
            ZipFormat::Auto
        )
        .map(|_| ())
        .unwrap_err(),
        ParseCode::Limit
    );
    // The input budget comes before any parsing: eight mebibytes of nothing is a bad package,
    // one byte more is a limit.
    assert_eq!(
        open(vec![0u8; 8 * 1024 * 1024], ZipFormat::Auto)
            .map(|_| ())
            .unwrap_err(),
        ParseCode::Invalid
    );
    assert_eq!(
        open(vec![0u8; 8 * 1024 * 1024 + 1], ZipFormat::Auto)
            .map(|_| ())
            .unwrap_err(),
        ParseCode::Limit
    );
}

#[test]
fn close_or_an_expired_deadline_cancels_reads() {
    let mut reader = open(minimal_opc_zip("docx"), ZipFormat::Docx).expect("package");
    reader.close();
    assert_eq!(
        reader.read_allowed_part("[Content_Types].xml").unwrap_err(),
        ParseCode::Cancelled
    );
    let past = Instant::now() - Duration::from_millis(1);
    assert_eq!(
        ZipReader::new(minimal_opc_zip("docx"), ZipFormat::Docx, past)
            .map(|_| ())
            .unwrap_err(),
        ParseCode::Cancelled
    );
}

#[test]
fn validates_internal_relationship_references() {
    assert!(validate_internal_part_reference(
        "",
        "word/document.xml",
        None
    ));
    assert!(validate_internal_part_reference(
        "word/document.xml",
        "../other.xml",
        None
    ));
    assert!(!validate_internal_part_reference(
        "word/document.xml",
        "../../outside.xml",
        None
    ));
    assert!(!validate_internal_part_reference(
        "word/document.xml",
        "file:///secret",
        None
    ));
    assert!(!validate_internal_part_reference(
        "word/document.xml",
        "a%2fb.xml",
        None
    ));
    assert!(!validate_internal_part_reference(
        "word/document.xml",
        "document.xml",
        Some("External")
    ));
    // The source part's own name is checked too, whatever the target: a name with an empty,
    // `.` or `..` segment is not a part name, whether the bad segment is at the start, in
    // the middle or at the end. A name with a space or a trailing dot is one. These were run
    // through the legacy `validateInternalPartReference` first (zipXmlReader.ts) and say the
    // same. Guarded here only: from the extraction entry point this path is not reached, a
    // relationships part that nothing refers to is never read (six packages with such source
    // names were tried through `extract`), so no reference case can hold the check.
    for source in [
        "xl/.",
        "xl/..",
        "../xl/a.xml",
        "/xl/a.xml",
        "xl//a.xml",
        "xl/../a.xml",
    ] {
        for (target, mode) in [
            ("styles.xml", None),
            ("../styles.xml", None),
            ("./styles.xml", None),
            ("a/../styles.xml", None),
            ("a//b.xml", None),
            ("styles.xml", Some("Internal")),
        ] {
            assert!(
                !validate_internal_part_reference(source, target, mode),
                "{source:?} -> {target:?} is not a reference to accept"
            );
        }
    }
    for source in ["xl/a.", "xl/a b.xml", "xl/workbook.xml"] {
        for (target, mode) in [
            ("styles.xml", None),
            ("../styles.xml", None),
            ("./styles.xml", None),
            ("a/../styles.xml", None),
            ("a//b.xml", None),
        ] {
            assert!(
                validate_internal_part_reference(source, target, mode),
                "{source:?} -> {target:?} is a reference to accept"
            );
        }
        for target in ["", "/styles.xml", "http://x/y", "a:b"] {
            assert!(
                !validate_internal_part_reference(source, target, None),
                "{source:?} -> {target:?} is not a reference to accept"
            );
        }
    }
}

#[test]
fn allowed_part_white_list() {
    let cases = [
        ("[Content_Types].xml", ZipFormat::Docx, true),
        ("_rels/.rels", ZipFormat::Pptx, true),
        ("word/document.xml", ZipFormat::Docx, true),
        ("word/header12.xml", ZipFormat::Docx, true),
        ("word/footnotes.xml", ZipFormat::Docx, false),
        ("word/_rels/document.xml.rels", ZipFormat::Docx, true),
        ("word/_rels/a-b_c.d.rels", ZipFormat::Docx, true),
        ("word/_rels/.rels", ZipFormat::Docx, false),
        ("xl/worksheets/sheet7.xml", ZipFormat::Xlsx, true),
        ("xl/worksheets/sheet0.xml", ZipFormat::Xlsx, false),
        ("xl/worksheets/_rels/sheet7.xml.rels", ZipFormat::Xlsx, true),
        ("xl/worksheets/_rels/sheet.xml.rels", ZipFormat::Xlsx, false),
        ("xl/theme/theme1.xml", ZipFormat::Xlsx, true),
        ("xl/theme/theme2.xml", ZipFormat::Xlsx, false),
        ("ppt/slides/slide3.xml", ZipFormat::Pptx, true),
        ("ppt/slideLayouts/slideLayout3.xml", ZipFormat::Pptx, true),
        ("ppt/theme/theme2.xml", ZipFormat::Pptx, true),
        ("ppt/slides/_rels/slide3.xml.rels", ZipFormat::Pptx, true),
        ("ppt/notesSlides/notesSlide1.xml", ZipFormat::Pptx, false),
        ("word/document.xml", ZipFormat::Xlsx, false),
        ("word/document.xml", ZipFormat::Auto, true),
        ("docProps/core.xml", ZipFormat::Auto, false),
    ];
    for (name, format, expected) in cases {
        assert_eq!(allowed_part(name, format), expected, "{name} {format:?}");
    }
}
