//! ZIP builders for the tests, mirroring `__fixtures__/documentFixtures.ts` and
//! `__fixtures__/officeFixtures.ts` field for field.

#![allow(dead_code)]

pub mod corpus_process;

use miniz_oxide::deflate::compress_to_vec;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Compression {
    Store,
    Deflate,
}

impl Compression {
    fn method(self) -> u16 {
        match self {
            Compression::Store => 0,
            Compression::Deflate => 8,
        }
    }
}

/// One entry of a package; the setters reproduce the knobs of the TypeScript `FixtureEntry`.
#[derive(Clone)]
pub struct Entry {
    pub name: String,
    pub data: Vec<u8>,
    pub compression: Compression,
    pub flags: Option<u16>,
    pub extra: Vec<u8>,
    pub comment: Vec<u8>,
    pub corrupt_crc: bool,
    pub descriptor: bool,
    pub local_name: Option<String>,
    pub local_method: Option<Compression>,
    pub local_flags: Option<u16>,
    pub local_crc: Option<u32>,
    pub local_compressed_size: Option<u32>,
    pub local_uncompressed_size: Option<u32>,
    pub version_needed: Option<u16>,
    pub version_made_by: Option<u16>,
    pub external_attributes: Option<u32>,
}

impl Entry {
    pub fn new(name: &str, data: impl Into<Vec<u8>>) -> Entry {
        Entry {
            name: name.to_string(),
            data: data.into(),
            compression: Compression::Store,
            flags: None,
            extra: Vec::new(),
            comment: Vec::new(),
            corrupt_crc: false,
            descriptor: false,
            local_name: None,
            local_method: None,
            local_flags: None,
            local_crc: None,
            local_compressed_size: None,
            local_uncompressed_size: None,
            version_needed: None,
            version_made_by: None,
            external_attributes: None,
        }
    }

    pub fn compression(mut self, compression: Compression) -> Entry {
        self.compression = compression;
        self
    }

    pub fn flags(mut self, flags: u16) -> Entry {
        self.flags = Some(flags);
        self
    }

    pub fn extra(mut self, extra: &[u8]) -> Entry {
        self.extra = extra.to_vec();
        self
    }

    pub fn corrupt_crc(mut self) -> Entry {
        self.corrupt_crc = true;
        self
    }

    pub fn descriptor(mut self) -> Entry {
        self.descriptor = true;
        self
    }

    pub fn local_name(mut self, name: &str) -> Entry {
        self.local_name = Some(name.to_string());
        self
    }

    pub fn local_method(mut self, method: Compression) -> Entry {
        self.local_method = Some(method);
        self
    }

    pub fn local_flags(mut self, flags: u16) -> Entry {
        self.local_flags = Some(flags);
        self
    }

    pub fn local_crc(mut self, crc: u32) -> Entry {
        self.local_crc = Some(crc);
        self
    }

    pub fn version_needed(mut self, version: u16) -> Entry {
        self.version_needed = Some(version);
        self
    }

    pub fn version_made_by(mut self, version: u16) -> Entry {
        self.version_made_by = Some(version);
        self
    }

    pub fn external_attributes(mut self, attributes: u32) -> Entry {
        self.external_attributes = Some(attributes);
        self
    }
}

/// Standard base64 (with padding), as node's `Buffer.toString('base64')` writes it.
pub fn unbase64(text: &str) -> Vec<u8> {
    const ALPHABET: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut out = Vec::with_capacity(text.len() * 3 / 4);
    let mut triple = 0u32;
    let mut bits = 0u32;
    for byte in text.bytes() {
        if byte == b'=' {
            break;
        }
        let sextet = ALPHABET
            .iter()
            .position(|&candidate| candidate == byte)
            .expect("base64");
        triple = triple << 6 | sextet as u32;
        bits += 6;
        if bits >= 8 {
            bits -= 8;
            out.push((triple >> bits) as u8);
        }
    }
    out
}

pub fn put16(target: &mut [u8], offset: usize, value: u16) {
    target[offset] = (value & 0xff) as u8;
    target[offset + 1] = (value >> 8) as u8;
}

pub fn put32(target: &mut [u8], offset: usize, value: u32) {
    target[offset..offset + 4].copy_from_slice(&value.to_le_bytes());
}

fn ascii(value: &str) -> Vec<u8> {
    value
        .chars()
        .map(|character| character as u32 as u8)
        .collect()
}

fn crc32(bytes: &[u8]) -> u32 {
    let mut hasher = crc32fast::Hasher::new();
    hasher.update(bytes);
    hasher.finalize()
}

/// `makeZip`: local records in order, then the central directory, then the end record.
pub fn make_zip(entries: &[Entry], comment: &[u8]) -> Vec<u8> {
    let mut local: Vec<u8> = Vec::new();
    let mut central: Vec<u8> = Vec::new();
    let mut local_offset = 0usize;

    for entry in entries {
        let raw_name = ascii(entry.local_name.as_deref().unwrap_or(&entry.name));
        let name = ascii(&entry.name);
        let input = &entry.data;
        let method = entry.compression.method();
        let local_method = match entry.local_method {
            Some(Compression::Deflate) => 8,
            Some(Compression::Store) => 0,
            None => method,
        };
        let compressed = match entry.compression {
            Compression::Deflate => compress_to_vec(input, 6),
            Compression::Store => input.clone(),
        };
        let actual_crc = crc32(input);
        let central_crc = actual_crc ^ if entry.corrupt_crc { 0x0100_0000 } else { 0 };
        let flags = entry.flags.unwrap_or(0) | if entry.descriptor { 0x8 } else { 0 };
        let local_flags = entry.local_flags.unwrap_or(flags);
        let local_crc = entry
            .local_crc
            .unwrap_or(if entry.descriptor { 0 } else { actual_crc });
        let local_compressed_size = entry.local_compressed_size.unwrap_or(if entry.descriptor {
            0
        } else {
            compressed.len() as u32
        });
        let local_uncompressed_size =
            entry
                .local_uncompressed_size
                .unwrap_or(if entry.descriptor {
                    0
                } else {
                    input.len() as u32
                });
        let extra = &entry.extra;

        let mut local_header = vec![0u8; 30 + raw_name.len() + extra.len()];
        put32(&mut local_header, 0, 0x04034b50);
        put16(&mut local_header, 4, entry.version_needed.unwrap_or(20));
        put16(&mut local_header, 6, local_flags);
        put16(&mut local_header, 8, local_method);
        put16(&mut local_header, 10, 0);
        put16(&mut local_header, 12, 0);
        put32(&mut local_header, 14, local_crc);
        put32(&mut local_header, 18, local_compressed_size);
        put32(&mut local_header, 22, local_uncompressed_size);
        put16(&mut local_header, 26, raw_name.len() as u16);
        put16(&mut local_header, 28, extra.len() as u16);
        local_header[30..30 + raw_name.len()].copy_from_slice(&raw_name);
        local_header[30 + raw_name.len()..].copy_from_slice(extra);

        let descriptor = if entry.descriptor {
            let mut data = vec![0u8; 16];
            put32(&mut data, 0, 0x08074b50);
            put32(&mut data, 4, central_crc);
            put32(&mut data, 8, compressed.len() as u32);
            put32(&mut data, 12, input.len() as u32);
            data
        } else {
            Vec::new()
        };
        local_offset += local_header.len() + compressed.len() + descriptor.len();
        local.extend_from_slice(&local_header);
        local.extend_from_slice(&compressed);
        local.extend_from_slice(&descriptor);

        let file_comment = &entry.comment;
        let mut central_header = vec![0u8; 46 + name.len() + extra.len() + file_comment.len()];
        put32(&mut central_header, 0, 0x02014b50);
        put16(&mut central_header, 4, entry.version_made_by.unwrap_or(20));
        put16(&mut central_header, 6, entry.version_needed.unwrap_or(20));
        put16(&mut central_header, 8, flags);
        put16(&mut central_header, 10, method);
        put16(&mut central_header, 12, 0);
        put16(&mut central_header, 14, 0);
        put32(&mut central_header, 16, central_crc);
        put32(&mut central_header, 20, compressed.len() as u32);
        put32(&mut central_header, 24, input.len() as u32);
        put16(&mut central_header, 28, name.len() as u16);
        put16(&mut central_header, 30, extra.len() as u16);
        put16(&mut central_header, 32, file_comment.len() as u16);
        put16(&mut central_header, 34, 0);
        put16(&mut central_header, 36, 0);
        put32(
            &mut central_header,
            38,
            entry.external_attributes.unwrap_or(0),
        );
        put32(
            &mut central_header,
            42,
            (local_offset - local_header.len() - compressed.len() - descriptor.len()) as u32,
        );
        central_header[46..46 + name.len()].copy_from_slice(&name);
        central_header[46 + name.len()..46 + name.len() + extra.len()].copy_from_slice(extra);
        central_header[46 + name.len() + extra.len()..].copy_from_slice(file_comment);
        central.extend_from_slice(&central_header);
    }

    let mut end = vec![0u8; 22 + comment.len()];
    put32(&mut end, 0, 0x06054b50);
    put16(&mut end, 4, 0);
    put16(&mut end, 6, 0);
    put16(&mut end, 8, entries.len() as u16);
    put16(&mut end, 10, entries.len() as u16);
    put32(&mut end, 12, central.len() as u32);
    put32(&mut end, 16, local.len() as u32);
    put16(&mut end, 20, comment.len() as u16);
    end[22..].copy_from_slice(comment);

    let mut zip = local;
    zip.extend_from_slice(&central);
    zip.extend_from_slice(&end);
    zip
}

pub const TYPES: &str = "http://schemas.openxmlformats.org/package/2006/content-types";
const OPC: &str = "http://schemas.openxmlformats.org/package/2006/relationships";
const REL: &str = "http://schemas.openxmlformats.org/officeDocument/2006/relationships";
pub const WORD: &str = "http://schemas.openxmlformats.org/wordprocessingml/2006/main";
const SHEET: &str = "http://schemas.openxmlformats.org/spreadsheetml/2006/main";
const PRESENTATION: &str = "http://schemas.openxmlformats.org/presentationml/2006/main";
const DRAWING: &str = "http://schemas.openxmlformats.org/drawingml/2006/main";

pub fn relationships(content: &str) -> String {
    format!("<Relationships xmlns=\"{OPC}\">{content}</Relationships>")
}

pub fn relation(id: &str, kind: &str, target: &str) -> String {
    format!("<Relationship Id=\"{id}\" Type=\"{REL}/{kind}\" Target=\"{target}\"/>")
}

/// `minimalOpcZip`: three parts, deflate, store, deflate.
pub fn minimal_opc_zip(format: &str) -> Vec<u8> {
    let content_types = format!("<?xml version=\"1.0\" encoding=\"UTF-8\"?><Types xmlns=\"{TYPES}\"><Default Extension=\"xml\" ContentType=\"application/xml\"/></Types>");
    let part = match format {
        "docx" => "word/document.xml",
        "xlsx" => "xl/workbook.xml",
        _ => "ppt/presentation.xml",
    };
    let root_rels = format!("<?xml version=\"1.0\" encoding=\"UTF-8\"?><Relationships xmlns=\"{OPC}\"><Relationship Id=\"rId1\" Type=\"urn:internal\" Target=\"{part}\"/></Relationships>");
    let content = match format {
        "docx" => format!("<w:document xmlns:w=\"{WORD}\"><w:body><w:p><w:r><w:t>Hello 世界🙂</w:t></w:r></w:p></w:body></w:document>"),
        "xlsx" => format!("<workbook xmlns=\"{SHEET}\"><sheet name=\"Sheet1\" sheetId=\"1\"/></workbook>"),
        _ => format!("<p:presentation xmlns:p=\"{PRESENTATION}\"/>"),
    };
    make_zip(
        &[
            Entry::new("[Content_Types].xml", content_types).compression(Compression::Deflate),
            Entry::new("_rels/.rels", root_rels),
            Entry::new(part, content).compression(Compression::Deflate),
        ],
        &[],
    )
}

pub fn zip64_extra() -> Vec<u8> {
    vec![0x01, 0x00, 0x08, 0x00, 0, 0, 0, 0, 0, 0, 0, 0]
}

struct Extra {
    name: String,
    data: String,
    mime: Option<String>,
}

/// `officeFixtures`: one docx, one xlsx and one pptx, every part deflated.
pub fn office_fixtures() -> Vec<(&'static str, Vec<u8>)> {
    let package_zip = |main: &str, main_mime: &str, content: &str, extra: Vec<Extra>| -> Vec<u8> {
        let mut entries = vec![
            Entry::new(
                "[Content_Types].xml",
                format!(
                    "<Types xmlns=\"{TYPES}\"><Default Extension=\"rels\" ContentType=\"application/vnd.openxmlformats-package.relationships+xml\"/><Default Extension=\"xml\" ContentType=\"application/xml\"/><Override PartName=\"/{main}\" ContentType=\"{main_mime}\"/>{}</Types>",
                    extra.iter().filter(|part| part.mime.is_some()).map(|part| format!("<Override PartName=\"/{}\" ContentType=\"{}\"/>", part.name, part.mime.clone().unwrap())).collect::<String>()
                ),
            ),
            Entry::new("_rels/.rels", relationships(&relation("main", "officeDocument", main))),
            Entry::new(main, content),
        ];
        entries.extend(
            extra
                .into_iter()
                .map(|part| Entry::new(&part.name, part.data)),
        );
        for entry in &mut entries {
            entry.compression = Compression::Deflate;
        }
        make_zip(&entries, &[])
    };
    let paragraph = |text: &str| format!("<w:p><w:r><w:t>{text}</w:t></w:r></w:p>");
    let docx = package_zip(
        "word/document.xml",
        "application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml",
        &format!("<w:document xmlns:w=\"{WORD}\"><w:body>{}<w:tbl><w:tr><w:tc>{}</w:tc><w:tc>{}</w:tc></w:tr></w:tbl></w:body></w:document>", paragraph("MAGICPOT-DOCX-UNIQUE-PARAGRAPH"), paragraph(""), paragraph("MAGICPOT-DOCX-UNIQUE-TABLE-CELL")),
        Vec::new(),
    );
    let worksheet = |text: &str, cell: &str| {
        format!("<worksheet xmlns=\"{SHEET}\"><sheetData><row r=\"3\"><c r=\"{cell}\" t=\"inlineStr\"><is><t>{text}</t></is></c></row></sheetData></worksheet>")
    };
    let sheet_mime = "application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml";
    let xlsx = package_zip(
        "xl/workbook.xml",
        "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml",
        &format!("<workbook xmlns=\"{SHEET}\" xmlns:r=\"{REL}\"><sheets><sheet name=\"Owned first\" sheetId=\"8\" r:id=\"first\"/><sheet name=\"Owned second\" sheetId=\"23\" r:id=\"second\"/></sheets></workbook>"),
        vec![
            Extra { name: "xl/_rels/workbook.xml.rels".into(), data: relationships(&(relation("first", "worksheet", "worksheets/sheet1.xml") + &relation("second", "worksheet", "worksheets/sheet2.xml"))), mime: None },
            Extra { name: "xl/worksheets/sheet1.xml".into(), data: worksheet("MAGICPOT-XLSX-UNIQUE-SHEET-ONE", "B3"), mime: Some(sheet_mime.into()) },
            Extra { name: "xl/worksheets/sheet2.xml".into(), data: worksheet("MAGICPOT-XLSX-UNIQUE-SHEET-TWO", "C3"), mime: Some(sheet_mime.into()) },
        ],
    );
    let slide = |text: &str| {
        format!("<p:sld xmlns:p=\"{PRESENTATION}\" xmlns:a=\"{DRAWING}\"><p:cSld><p:spTree><p:sp><p:txBody><a:p><a:r><a:t>{text}</a:t></a:r></a:p></p:txBody></p:sp></p:spTree></p:cSld></p:sld>")
    };
    let slide_mime = "application/vnd.openxmlformats-officedocument.presentationml.slide+xml";
    let pptx = package_zip(
        "ppt/presentation.xml",
        "application/vnd.openxmlformats-officedocument.presentationml.presentation.main+xml",
        &format!("<p:presentation xmlns:p=\"{PRESENTATION}\" xmlns:r=\"{REL}\"><p:sldIdLst><p:sldId id=\"258\" r:id=\"first\"/><p:sldId id=\"271\" r:id=\"second\"/></p:sldIdLst></p:presentation>"),
        vec![
            Extra { name: "ppt/_rels/presentation.xml.rels".into(), data: relationships(&(relation("first", "slide", "slides/slide1.xml") + &relation("second", "slide", "slides/slide2.xml"))), mime: None },
            Extra { name: "ppt/slides/slide1.xml".into(), data: slide("MAGICPOT-PPTX-UNIQUE-SLIDE-ONE"), mime: Some(slide_mime.into()) },
            Extra { name: "ppt/slides/slide2.xml".into(), data: slide("MAGICPOT-PPTX-UNIQUE-SLIDE-TWO"), mime: Some(slide_mime.into()) },
        ],
    );
    vec![("docx", docx), ("xlsx", xlsx), ("pptx", pptx)]
}

use magicpot_document_text::json::Value;

pub fn field<'a>(value: &'a Value, key: &str) -> Option<&'a Value> {
    value
        .as_object()?
        .iter()
        .find(|(name, _)| name == key)
        .map(|(_, value)| value)
}

/// Undoes the generators' packing (`tools/compress.mjs`): `{ parts }` is a compressed
/// array, `{ sparts }` a compressed string (every part a value or `{ unit, count }`),
/// `{ zs }` a deflated string and `{ zb }` a deflated byte array.
pub fn decode_compressed(value: &Value) -> Value {
    if let Some(parts) = field(value, "parts") {
        return Value::Array(expand_compressed_parts(parts));
    }
    if let Some(parts) = field(value, "sparts") {
        let mut out = String::new();
        for item in expand_compressed_parts(parts) {
            if let Value::String(part) = item {
                out.push_str(&part);
            }
        }
        return Value::String(out);
    }
    if let Some(deflated) = field(value, "zs").and_then(Value::as_str) {
        let bytes = inflate_zlib(&unbase64(deflated));
        return Value::String(String::from_utf8(bytes).expect("UTF-8"));
    }
    value.clone()
}

/// A deflated zlib stream, as the generators store long values.
pub fn inflate_zlib(bytes: &[u8]) -> Vec<u8> {
    miniz_oxide::inflate::decompress_to_vec_zlib(bytes).expect("a zlib stream")
}

/// Every packed string of a structure of arrays and objects, unpacked.
pub fn decode_tree(value: &Value) -> Value {
    match decode_compressed(value) {
        Value::Array(items) => Value::Array(items.iter().map(decode_tree).collect()),
        Value::Object(fields) => Value::Object(
            fields
                .iter()
                .map(|(name, value)| (name.clone(), decode_tree(value)))
                .collect(),
        ),
        other => other,
    }
}

fn expand_compressed_parts(parts: &Value) -> Vec<Value> {
    let mut out = Vec::new();
    for item in parts.as_array().unwrap_or(&[]) {
        let count = match field(item, "count").and_then(number) {
            Some(count) => count as usize,
            None => {
                out.push(decode_compressed(item));
                continue;
            }
        };
        let unit = field(item, "unit").expect("a repeated part has a unit");
        for _ in 0..count {
            out.push(decode_compressed(unit));
        }
    }
    out
}

/// A packed byte array: base64, deflated, or run-length compressed.
pub fn expand_compressed_bytes(value: &Value) -> Vec<u8> {
    if let Some(deflated) = field(value, "zb").and_then(Value::as_str) {
        return inflate_zlib(&unbase64(deflated));
    }
    let mut out = Vec::new();
    match decode_compressed(value) {
        Value::String(part) => out.extend(unbase64(&part)),
        Value::Array(parts) => {
            for part in parts {
                if let Value::String(part) = part {
                    out.extend(unbase64(&part));
                }
            }
        }
        _ => {}
    }
    out
}

pub fn number(value: &Value) -> Option<f64> {
    match value {
        Value::Number(number) => Some(*number),
        _ => None,
    }
}

/// Standard base64 (with padding), as node's `Buffer.toString('base64')` writes it.
pub fn base64(bytes: &[u8]) -> String {
    const ALPHABET: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut out = String::with_capacity(bytes.len().div_ceil(3) * 4);
    for chunk in bytes.chunks(3) {
        let b = [
            chunk[0],
            *chunk.get(1).unwrap_or(&0),
            *chunk.get(2).unwrap_or(&0),
        ];
        let triple = u32::from(b[0]) << 16 | u32::from(b[1]) << 8 | u32::from(b[2]);
        for index in 0..4 {
            if index < (chunk.len() * 8).div_ceil(6) {
                out.push(ALPHABET[(triple >> (18 - 6 * index)) as usize & 63] as char);
            } else {
                out.push('=');
            }
        }
    }
    out
}
