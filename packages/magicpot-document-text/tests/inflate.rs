//! The raw DEFLATE stream against the legacy reader. `tests/data/inflate-vectors.txt` and
//! `tests/data/inflate-random.txt` (tools/gen-inflate-vectors.mjs) hold hand-built and seeded
//! random streams with the outcome the legacy TypeScript reader produced for each; every one
//! is wrapped in a package with a single DEFLATE entry, read by the Rust reader, and must come
//! out as it came out of the legacy reader (`ok:<length>:<crc32>`, `INVALID` or `LIMIT`).
//!
//! With `INFLATE_FUZZ_DIR` set, the corpus written by tools/fuzz-inflate.mjs (every
//! `*.txt` in the directory, same line format) is replayed the same way; with
//! `INFLATE_BENCH_FILE` set, that
//! raw stream is timed. Neither runs otherwise.

use std::time::{Duration, Instant};

use crc32fast::Hasher;
use magicpot_document_text::inflate::inflate_raw;
use magicpot_document_text::zip::{ZipFormat, ZipReader};
use magicpot_document_text::{Format, ParseCode};

const PART: &str = "word/document.xml";

fn deadline() -> Instant {
    Instant::now() + Duration::from_secs(600)
}

// -------------------------------------------------------------------------------------------------
// Stream parts, joined by `~`: `A<n>` (stored blocks of at most 65535 bytes of 'A', none final),
// `A<n>-<k>` (the same without the last k bytes), `Z<n>` (n empty stored blocks), `L<n>` (a
// fixed block that is not final with n literals 'A' and five literals 0x90, ending on a byte
// boundary so the next part continues it), `x<hex>`, `b<base64>`. Mirrors `recipeBytes` in
// tools/inflate-streams.mjs.
// -------------------------------------------------------------------------------------------------

/// Stored blocks of at most 65535 bytes of 'A', none final.
fn stored_bytes(total: usize) -> Vec<u8> {
    let mut out = Vec::with_capacity(total + 5 * (total / 65535 + 1));
    let mut left = total;
    while left > 0 {
        let size = left.min(65535);
        out.extend_from_slice(&[
            0,
            size as u8,
            (size >> 8) as u8,
            !(size as u8),
            !((size >> 8) as u8),
        ]);
        out.resize(out.len() + size, 0x41);
        left -= size;
    }
    out
}

fn unhex(hex: &str) -> Vec<u8> {
    assert!(hex.len().is_multiple_of(2), "odd hex length");
    hex.as_bytes()
        .chunks(2)
        .map(|pair| {
            let digit = |byte: u8| match byte {
                b'0'..=b'9' => byte - b'0',
                b'a'..=b'f' => byte - b'a' + 10,
                _ => panic!("bad hex digit"),
            };
            (digit(pair[0]) << 4) | digit(pair[1])
        })
        .collect()
}

fn unbase64(text: &str) -> Vec<u8> {
    const ALPHABET: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let value =
        |byte: u8| -> Option<u32> { ALPHABET.iter().position(|&c| c == byte).map(|v| v as u32) };
    let mut out = Vec::with_capacity(text.len() * 3 / 4);
    let mut acc = 0u32;
    let mut bits = 0u32;
    for &byte in text.as_bytes() {
        if byte == b'=' {
            break;
        }
        let Some(digit) = value(byte) else { continue };
        acc = (acc << 6) | digit;
        bits += 6;
        if bits >= 8 {
            bits -= 8;
            out.push((acc >> bits) as u8);
        }
    }
    out
}

/// `Z<n>`: n empty stored blocks, five bytes each and no output.
fn empty_blocks(count: usize) -> Vec<u8> {
    let mut out = Vec::with_capacity(count * 5);
    for _ in 0..count {
        out.extend_from_slice(&[0, 0, 0, 0xff, 0xff]);
    }
    out
}

/// A bit writer for the `L` recipe, packing bits as DEFLATE does: fields least significant
/// bit first, Huffman codes most significant bit first.
#[derive(Default)]
struct Bits {
    bytes: Vec<u8>,
    len: usize,
}

impl Bits {
    fn push(&mut self, bit: u32) {
        if self.len.is_multiple_of(8) {
            self.bytes.push(0);
        }
        let last = self.bytes.last_mut().expect("a byte was just pushed");
        *last |= (bit as u8) << (self.len % 8);
        self.len += 1;
    }

    fn write(&mut self, value: u32, bits: u32) {
        for index in 0..bits {
            self.push((value >> index) & 1);
        }
    }

    fn write_code(&mut self, value: u32, bits: u32) {
        for index in (0..bits).rev() {
            self.push((value >> index) & 1);
        }
    }
}

/// `L<n>`: a fixed block that is not final, with n literals 'A' (code 0x71, eight bits) and
/// then five literals 0x90 (code 0x190, nine bits); its 3 + 8n + 45 bits are whole bytes, so
/// the part that follows continues the block at a byte boundary.
fn literal_block(count: usize) -> Vec<u8> {
    let mut bits = Bits::default();
    bits.write(0, 1); // BFINAL
    bits.write(1, 2); // BTYPE 01: fixed codes
    for _ in 0..count {
        bits.write_code(0x71, 8);
    }
    for _ in 0..5 {
        bits.write_code(0x190, 9);
    }
    assert!(bits.len.is_multiple_of(8));
    bits.bytes
}

fn expand(parts: &str) -> Vec<u8> {
    let mut out = Vec::new();
    for part in parts.split('~') {
        if let Some(rest) = part.strip_prefix('A') {
            let (total, cut) = rest.split_once('-').unwrap_or((rest, "0"));
            let bytes = stored_bytes(total.parse().expect("A<n>"));
            let cut: usize = cut.parse().expect("A<n>-<k>");
            out.extend_from_slice(&bytes[..bytes.len() - cut]);
        } else if let Some(rest) = part.strip_prefix('Z') {
            out.extend_from_slice(&empty_blocks(rest.parse().expect("Z<n>")));
        } else if let Some(rest) = part.strip_prefix('L') {
            out.extend_from_slice(&literal_block(rest.parse().expect("L<n>")));
        } else if let Some(hex) = part.strip_prefix('x') {
            if !hex.is_empty() {
                out.extend_from_slice(&unhex(hex));
            }
        } else if let Some(text) = part.strip_prefix('b') {
            out.extend_from_slice(&unbase64(text));
        } else {
            panic!("unknown stream part {part}");
        }
    }
    out
}

// -------------------------------------------------------------------------------------------------
// A package with one DEFLATE entry, laid out like tools/zip-builder.mjs lays it out.
// -------------------------------------------------------------------------------------------------

fn put16(out: &mut Vec<u8>, value: u16) {
    out.extend_from_slice(&value.to_le_bytes());
}

fn put32(out: &mut Vec<u8>, value: u32) {
    out.extend_from_slice(&value.to_le_bytes());
}

fn package(raw: &[u8], declared: usize, crc: u32) -> Vec<u8> {
    let name = PART.as_bytes();
    let mut zip = Vec::with_capacity(raw.len() + 30 + name.len() + 46 + name.len() + 22);
    put32(&mut zip, 0x0403_4b50);
    put16(&mut zip, 20);
    put16(&mut zip, 0);
    put16(&mut zip, 8);
    put16(&mut zip, 0);
    put16(&mut zip, 0);
    put32(&mut zip, crc);
    put32(&mut zip, raw.len() as u32);
    put32(&mut zip, declared as u32);
    put16(&mut zip, name.len() as u16);
    put16(&mut zip, 0);
    zip.extend_from_slice(name);
    zip.extend_from_slice(raw);
    let local_length = zip.len() as u32;
    put32(&mut zip, 0x0201_4b50);
    put16(&mut zip, 20);
    put16(&mut zip, 20);
    put16(&mut zip, 0);
    put16(&mut zip, 8);
    put16(&mut zip, 0);
    put16(&mut zip, 0);
    put32(&mut zip, crc);
    put32(&mut zip, raw.len() as u32);
    put32(&mut zip, declared as u32);
    put16(&mut zip, name.len() as u16);
    put16(&mut zip, 0);
    put16(&mut zip, 0);
    put16(&mut zip, 0);
    put16(&mut zip, 0);
    put32(&mut zip, 0);
    put32(&mut zip, 0);
    zip.extend_from_slice(name);
    let central_length = zip.len() as u32 - local_length;
    put32(&mut zip, 0x0605_4b50);
    put16(&mut zip, 0);
    put16(&mut zip, 0);
    put16(&mut zip, 1);
    put16(&mut zip, 1);
    put32(&mut zip, central_length);
    put32(&mut zip, local_length);
    put16(&mut zip, 0);
    zip
}

fn crc32(bytes: &[u8]) -> u32 {
    let mut hasher = Hasher::new();
    hasher.update(bytes);
    hasher.finalize()
}

/// What the Rust reader makes of the package, in the legacy reader's terms.
fn rust_outcome(zip: Vec<u8>) -> String {
    let mut reader = match ZipReader::new(zip, ZipFormat::from_format(Format::Docx), deadline()) {
        Ok(reader) => reader,
        Err(code) => return format!("constructor:{}", code.as_str()),
    };
    match reader.read_allowed_part(PART) {
        Ok(bytes) => format!("ok:{}:{}", bytes.len(), crc32(&bytes)),
        Err(code) => code.as_str().to_string(),
    }
}

struct Vector<'a> {
    name: &'a str,
    declared: usize,
    expected: &'a str,
    stream: &'a str,
}

fn parse(text: &str) -> Vec<Vector<'_>> {
    text.lines()
        .filter(|line| !line.is_empty() && !line.starts_with('#'))
        .map(|line| {
            let mut fields = line.split('|');
            let name = fields.next().expect("name");
            let declared = fields
                .next()
                .expect("declared")
                .parse()
                .expect("declared size");
            let expected = fields.next().expect("expected");
            let stream = fields.next().expect("stream");
            Vector {
                name,
                declared,
                expected,
                stream,
            }
        })
        .collect()
}

/// Replays every vector through the Rust reader; returns the number checked and how many of
/// the legacy outcomes were ok, INVALID and LIMIT.
fn replay(vectors: &[Vector<'_>], source: &str, reported: usize) -> (usize, [usize; 3]) {
    let mut mismatches = Vec::new();
    let mut tally = [0usize; 3];
    for vector in vectors {
        let raw = expand(vector.stream);
        let crc = if vector.expected.starts_with("ok:") {
            vector
                .expected
                .rsplit(':')
                .next()
                .unwrap()
                .parse()
                .expect("crc")
        } else {
            0
        };
        let actual = rust_outcome(package(&raw, vector.declared, crc));
        let index = match vector.expected.split(':').next() {
            Some("ok") => 0,
            Some("INVALID") => 1,
            _ => 2,
        };
        tally[index] += 1;
        if actual != vector.expected && mismatches.len() < reported {
            mismatches.push(format!(
                "{}: declared {} stream {} bytes: legacy {}, rust {}",
                vector.name,
                vector.declared,
                raw.len(),
                vector.expected,
                actual
            ));
        }
    }
    eprintln!(
        "{source}: {} vectors, legacy outcomes ok {} INVALID {} LIMIT {}",
        vectors.len(),
        tally[0],
        tally[1],
        tally[2]
    );
    assert!(
        mismatches.is_empty(),
        "{} mismatches, first ones:\n{}",
        source,
        mismatches.join("\n")
    );
    (vectors.len(), tally)
}

#[test]
fn every_vector_reads_like_the_legacy_reader() {
    replay(
        &parse(include_str!("data/inflate-vectors.txt")),
        "inflate-vectors.txt",
        usize::MAX,
    );
    replay(
        &parse(include_str!("data/inflate-random.txt")),
        "inflate-random.txt",
        usize::MAX,
    );
}

#[test]
fn vectors_name_the_hand_written_cases() {
    let names: Vec<&str> = parse(include_str!("data/inflate-vectors.txt"))
        .iter()
        .map(|vector| vector.name)
        .collect();
    for name in [
        "ab-then-reserved-block-declared-0",
        "ab-then-reserved-block-declared-1",
        "a20000-then-reserved-block-declared-16384",
        "a20000-then-reserved-block-declared-16385",
        "a20000-then-reserved-block-declared-19999",
        "a70000-then-reserved-block-declared-69999",
        "a70000-truncated-declared-69999",
        "a200000-then-reserved-block-declared-199999",
        "a200000-truncated-declared-199999",
        "lone-end-of-block-length-2-declared-0",
        "ab-then-lone-end-of-block-declared-2",
    ] {
        assert!(names.contains(&name), "missing {name}");
    }
}

#[test]
fn the_vector_files_stay_under_400_kilobytes() {
    let total = include_bytes!("data/inflate-vectors.txt").len()
        + include_bytes!("data/inflate-random.txt").len();
    assert!(total <= 400 * 1024, "{total} bytes");
}

// -------------------------------------------------------------------------------------------------
// Direct calls.
// -------------------------------------------------------------------------------------------------

#[test]
fn inflate_raw_directly() {
    let now = deadline();
    let empty = inflate_raw(b"", 0, now).unwrap_err();
    assert_eq!(empty, ParseCode::Invalid);
    let stored = inflate_raw(b"\x01\x02\x00\xfd\xffAB", 2, now).unwrap();
    assert_eq!(stored.data, b"AB");
    assert_eq!(stored.consumed, 7);
    let over = inflate_raw(b"\x01\x02\x00\xfd\xffAB", 1, now).unwrap_err();
    assert_eq!(over, ParseCode::Limit);
    let too_big = inflate_raw(b"", 4 * 1024 * 1024 + 1, now).unwrap_err();
    assert_eq!(too_big, ParseCode::Limit);
}

// -------------------------------------------------------------------------------------------------
// The corpus of tools/fuzz-inflate.mjs: text files in the format of the vectors, read from
// the directory named by INFLATE_FUZZ_DIR.
// -------------------------------------------------------------------------------------------------

#[test]
fn fuzz_corpus_reads_like_the_legacy_reader() {
    let Some(dir) = std::env::var_os("INFLATE_FUZZ_DIR") else {
        eprintln!("INFLATE_FUZZ_DIR not set, corpus not replayed");
        return;
    };
    let mut files: Vec<_> = std::fs::read_dir(&dir)
        .expect("corpus directory")
        .map(|entry| entry.expect("entry").path())
        .filter(|path| path.extension().is_some_and(|ext| ext == "txt"))
        .filter(|path| {
            // Only the files the tool wrote, not whatever else lies there.
            std::fs::read(path)
                .map(|bytes| bytes.starts_with(b"# fuzz corpus:"))
                .unwrap_or(false)
        })
        .collect();
    files.sort();
    assert!(!files.is_empty(), "no corpus files in {}", dir.display());
    let started = Instant::now();
    let mut total = 0;
    let mut tally = [0usize; 3];
    for file in &files {
        let text = std::fs::read_to_string(file).expect("corpus file");
        let (checked, counts) = replay(&parse(&text), &file.display().to_string(), 5);
        total += checked;
        for slot in tally.iter_mut().zip(counts) {
            *slot.0 += slot.1;
        }
    }
    eprintln!(
        "corpus: {total} records in {} files, ok {} INVALID {} LIMIT {}, {} ms",
        files.len(),
        tally[0],
        tally[1],
        tally[2],
        started.elapsed().as_millis()
    );
}

/// Times `inflate_raw` on a raw stream file: `INFLATE_BENCH_FILE` holds the stream,
/// `INFLATE_BENCH_SIZE` the output size, `INFLATE_BENCH_RUNS` the number of runs (default 5).
#[test]
fn bench_inflate_raw() {
    let Ok(file) = std::env::var("INFLATE_BENCH_FILE") else {
        eprintln!("INFLATE_BENCH_FILE not set, no timing");
        return;
    };
    let input = std::fs::read(&file).expect("bench stream");
    let size: usize = std::env::var("INFLATE_BENCH_SIZE")
        .expect("INFLATE_BENCH_SIZE")
        .parse()
        .expect("bench size");
    let runs: usize = std::env::var("INFLATE_BENCH_RUNS")
        .map(|value| value.parse().expect("bench runs"))
        .unwrap_or(5);
    let mut best = Duration::MAX;
    let mut latest = None;
    for _ in 0..runs {
        let start = Instant::now();
        let inflated = inflate_raw(&input, size, start + Duration::from_secs(60))
            .expect("bench stream inflates");
        let elapsed = start.elapsed();
        assert_eq!(inflated.data.len(), size);
        latest = Some(inflated);
        best = best.min(elapsed);
    }
    let inflated = latest.unwrap();
    eprintln!(
        "inflate_raw: {} bytes in, {} bytes out, consumed {}, best of {runs}: {} ms",
        input.len(),
        inflated.data.len(),
        inflated.consumed,
        best.as_millis()
    );
}
