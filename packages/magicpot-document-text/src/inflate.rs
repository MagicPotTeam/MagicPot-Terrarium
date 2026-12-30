//! Raw DEFLATE (RFC 1951) for one ZIP entry, decoded exactly as the legacy reader decodes it.
//!
//! The decoding rules are a port of zlib's `inflate.c` and `inftrees.c` (zlib license): the
//! same state machine, the same Huffman tables with the same rules for incomplete codes, the
//! same errors, and input pulled one byte at a time only when a bit is needed, so the number
//! of bytes consumed (`bytesWritten`) is zlib's. The way the decoder is driven copies Node's
//! `lib/zlib.js` as the legacy reader's `readRecord` drives `createInflateRaw()`: the stream
//! is written in 64 KiB chunks, every call fills a 16 KiB output buffer that is handed to the
//! `data` handler once per call and counted against the declared size (`LIMIT` as soon as one
//! call's output runs over it), and the output of a call that fails is never handed over, so
//! an error is `INVALID` even when that output would have been a `LIMIT`. The last of two or
//! more chunks and the final `_flush` call run with `Z_FINISH`, which turns "out of input
//! before the end of the stream" into an error; that error drops the output of its call like
//! any other, so a stream cut inside its last chunk is `INVALID`, not `LIMIT`, even when that
//! output would have crossed the declared size.
//!
//! Nothing here can panic on input: every index or length derived from the stream is either
//! bounded by a check that precedes it or read through `get()`.

//!
//! This file is an altered version, not the original software: a port to Rust of parts of
//! zlib 1.3.1's inflate.c and inftrees.c (Copyright (C) 1995-2024 Mark Adler).
//!
//! The license of zlib, under which those parts are used:
//!
//! Copyright notice:
//!
//!  (C) 1995-2022 Jean-loup Gailly and Mark Adler
//!
//!   This software is provided 'as-is', without any express or implied
//!   warranty.  In no event will the authors be held liable for any damages
//!   arising from the use of this software.
//!
//!   Permission is granted to anyone to use this software for any purpose,
//!   including commercial applications, and to alter it and redistribute it
//!   freely, subject to the following restrictions:
//!
//!   1. The origin of this software must not be misrepresented; you must not
//!      claim that you wrote the original software. If you use this software
//!      in a product, an acknowledgment in the product documentation would be
//!      appreciated but is not required.
//!   2. Altered source versions must be plainly marked as such, and must not be
//!      misrepresented as being the original software.
//!   3. This notice may not be removed or altered from any source distribution.
//!
//!   Jean-loup Gailly        Mark Adler
//!   jloup@gzip.org          madler@alumni.caltech.edu

use std::sync::OnceLock;
use std::time::Instant;

use crate::limits::ZIP_ENTRY_BYTES;
use crate::{check_deadline, ParseCode};

/// Size of the input chunks the legacy reader writes into the inflater (`MAX_XML_CHUNK`).
const INPUT_CHUNK: usize = 64 * 1024;
/// Size of the output buffer Node's zlib streams keep refilling (`Z_DEFAULT_CHUNK`).
const OUTPUT_CHUNK: usize = 16 * 1024;
/// Size of the sliding window of a raw stream with fifteen window bits.
const WINDOW: usize = 32 * 1024;

#[derive(Debug)]
pub struct Inflated {
    pub data: Vec<u8>,
    /// Input bytes the inflater consumed, zlib's `bytesWritten`.
    pub consumed: usize,
}

/// Inflate a raw DEFLATE stream that is declared to expand to exactly `expected_size` bytes.
///
/// `Limit` is returned as soon as the legacy reader's `data` handler would see more output
/// than declared, `Invalid` wherever zlib would emit `error`; the length, CRC and consumed
/// checks of the legacy reader's `end` handler belong to the caller.
pub fn inflate_raw(
    input: &[u8],
    expected_size: usize,
    deadline: Instant,
) -> Result<Inflated, ParseCode> {
    if expected_size > ZIP_ENTRY_BYTES {
        return Err(ParseCode::Limit);
    }
    drive(input, Some(expected_size), deadline)
}

/// Decodes the stream under the legacy reader's calls; `limit` is the declared size, whose
/// absence (only for timing, see the tests) leaves the `data` handler uncapped.
fn drive(input: &[u8], limit: Option<usize>, deadline: Instant) -> Result<Inflated, ParseCode> {
    let mut decoder = Decoder::new(input);
    let mut output = Vec::with_capacity(limit.unwrap_or(0) + OUTPUT_CHUNK);
    // Bytes the `data` handler has accepted so far, and Node's `_outOffset`.
    let mut pushed = 0usize;
    let mut out_offset = 0usize;
    // Chunk `index` is `input[index * INPUT_CHUNK..]` up to 64 KiB; the index equal to the
    // chunk count is the empty write of `_flush`.
    let chunks = input.len().div_ceil(INPUT_CHUNK);
    for index in 0..=chunks {
        // `writableEnded` holds for every chunk but a single one, which is transformed
        // synchronously inside its `write()`.
        let finish = index == chunks || (chunks >= 2 && index == chunks - 1);
        let in_end = input.len().min((index + 1) * INPUT_CHUNK);
        let mut space = OUTPUT_CHUNK - out_offset;
        loop {
            check_deadline(deadline)?;
            let before = output.len();
            let step = decoder.run(&mut output, before + space, in_end);
            if step == Step::DataError {
                return Err(ParseCode::Invalid);
            }
            let have = output.len() - before;
            // `GetErrorInfo`: a `Z_FINISH` call that stopped short of the end of the stream
            // with room left in the output buffer is "unexpected end of file".
            if finish && step != Step::StreamEnd && have < space {
                return Err(ParseCode::Invalid);
            }
            // The `data` handler: one chunk per call that produced output.
            if have > 0 {
                if limit.is_some_and(|size| pushed.saturating_add(have) > size) {
                    return Err(ParseCode::Limit);
                }
                pushed += have;
                out_offset += have;
            }
            // A full buffer is replaced and the remaining input is processed again.
            let full = have == space;
            if full || out_offset >= OUTPUT_CHUNK {
                out_offset = 0;
                space = OUTPUT_CHUNK;
            }
            if !full {
                break;
            }
        }
    }
    debug_assert_eq!(pushed, output.len());
    Ok(Inflated {
        data: output,
        consumed: decoder.pos,
    })
}

/// How one `inflate()` call ended: waiting for input or output space (`Z_OK` or, without
/// progress or under `Z_FINISH`, `Z_BUF_ERROR`, which Node treats the same), at the end of the
/// stream, or with `Z_DATA_ERROR`.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Step {
    Suspended,
    StreamEnd,
    DataError,
}

/// One decoding table entry, zlib's `code`.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
struct Code {
    /// Operation: 0 literal, low four bits extra bits or a sub-table's index bits, 32 end of
    /// block, 64 invalid code.
    op: u8,
    /// Bits of this code, or of this part of it, to drop.
    bits: u8,
    /// Literal, base length or distance, or the offset of a sub-table from its root table.
    val: u16,
}

const INVALID: Code = Code {
    op: 64,
    bits: 1,
    val: 0,
};

/// Where a decoding table starts in the code array and how many index bits its root has.
#[derive(Clone, Copy)]
struct TableRef {
    start: usize,
    mask: u64,
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum TableSet {
    Fixed,
    Dynamic,
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum Mode {
    Type,
    Typedo,
    Stored,
    Copy,
    Table,
    Lenlens,
    Codelens,
    Len,
    Lenext,
    Dist,
    Distext,
    Match,
    Lit,
    Check,
    Length,
    Done,
    Bad,
}

/// `inflate()`'s state between calls. The bit buffer and the input position carry over; the
/// rest is the state machine's `mode` and what the modes keep.
struct Decoder<'a> {
    input: &'a [u8],
    /// Next input byte to pull (`next_in`); at the end of the stream this is `bytesWritten`.
    pos: usize,
    hold: u64,
    bits: u32,
    mode: Mode,
    last: bool,
    // Dynamic block header.
    nlen: usize,
    ndist: usize,
    ncode: usize,
    have: usize,
    lens: [u16; 320],
    tables: TableSet,
    codes: Box<[Code; ENOUGH]>,
    len_table: TableRef,
    dist_table: TableRef,
    // The code being decoded.
    length: usize,
    offset: usize,
    extra: u32,
    // The call in progress.
    in_end: usize,
    out_limit: usize,
    call_out_start: usize,
    window_have: usize,
}

impl<'a> Decoder<'a> {
    fn new(input: &'a [u8]) -> Decoder<'a> {
        Decoder {
            input,
            pos: 0,
            hold: 0,
            bits: 0,
            mode: Mode::Type,
            last: false,
            nlen: 0,
            ndist: 0,
            ncode: 0,
            have: 0,
            lens: [0; 320],
            tables: TableSet::Fixed,
            codes: Box::new([INVALID; ENOUGH]),
            len_table: TableRef { start: 0, mask: 0 },
            dist_table: TableRef { start: 0, mask: 0 },
            length: 0,
            offset: 0,
            extra: 0,
            in_end: 0,
            out_limit: 0,
            call_out_start: 0,
            window_have: 0,
        }
    }

    /// One `inflate()` call: decode until the input of this call is used up, the output space
    /// of this call is full, the stream ends or the data is bad.
    fn run(&mut self, out: &mut Vec<u8>, out_limit: usize, in_end: usize) -> Step {
        self.in_end = in_end;
        self.out_limit = out_limit;
        self.call_out_start = out.len();
        // The sliding window holds the last 32 KiB of everything written before this call.
        self.window_have = WINDOW.min(out.len());
        loop {
            match self.mode {
                Mode::Type => self.mode = Mode::Typedo,
                Mode::Typedo => {
                    if self.last {
                        self.byte_bits();
                        self.mode = Mode::Check;
                        continue;
                    }
                    if !self.needbits(3) {
                        return Step::Suspended;
                    }
                    self.last = self.bits_of(1) == 1;
                    self.drop_bits(1);
                    match self.bits_of(2) {
                        0 => self.mode = Mode::Stored,
                        1 => {
                            let fixed = fixed_tables();
                            self.tables = TableSet::Fixed;
                            self.len_table = fixed.len_table;
                            self.dist_table = fixed.dist_table;
                            self.mode = Mode::Len;
                        }
                        2 => self.mode = Mode::Table,
                        _ => self.mode = Mode::Bad, // invalid block type
                    }
                    self.drop_bits(2);
                }
                Mode::Stored => {
                    self.byte_bits();
                    if !self.needbits(32) {
                        return Step::Suspended;
                    }
                    let lengths = self.hold & 0xffff_ffff;
                    if lengths & 0xffff != (lengths >> 16) ^ 0xffff {
                        self.mode = Mode::Bad; // invalid stored block lengths
                        continue;
                    }
                    self.length = (lengths & 0xffff) as usize;
                    self.init_bits();
                    self.mode = Mode::Copy;
                }
                Mode::Copy => {
                    if self.length == 0 {
                        self.mode = Mode::Type;
                        continue;
                    }
                    let copy = self
                        .length
                        .min(self.in_end - self.pos)
                        .min(self.out_limit - out.len());
                    if copy == 0 {
                        return Step::Suspended;
                    }
                    // `pos + copy <= in_end <= input.len()`.
                    let Some(bytes) = self.input.get(self.pos..self.pos + copy) else {
                        return Step::DataError;
                    };
                    out.extend_from_slice(bytes);
                    self.pos += copy;
                    self.length -= copy;
                }
                Mode::Table => {
                    if !self.needbits(14) {
                        return Step::Suspended;
                    }
                    self.nlen = self.bits_of(5) as usize + 257;
                    self.drop_bits(5);
                    self.ndist = self.bits_of(5) as usize + 1;
                    self.drop_bits(5);
                    self.ncode = self.bits_of(4) as usize + 4;
                    self.drop_bits(4);
                    if self.nlen > 286 || self.ndist > 30 {
                        self.mode = Mode::Bad; // too many length or distance symbols
                        continue;
                    }
                    self.have = 0;
                    self.mode = Mode::Lenlens;
                }
                Mode::Lenlens => {
                    while self.have < self.ncode {
                        if !self.needbits(3) {
                            return Step::Suspended;
                        }
                        self.lens[ORDER[self.have]] = self.bits_of(3) as u16;
                        self.drop_bits(3);
                        self.have += 1;
                    }
                    while self.have < 19 {
                        self.lens[ORDER[self.have]] = 0;
                        self.have += 1;
                    }
                    match inflate_table(
                        CodeType::Codes,
                        &self.lens[..19],
                        7,
                        &mut self.codes[..],
                        0,
                    ) {
                        Ok((root, _)) => {
                            self.len_table = table_ref(0, root);
                            self.tables = TableSet::Dynamic;
                        }
                        Err(()) => {
                            self.mode = Mode::Bad; // invalid code lengths set
                            continue;
                        }
                    }
                    self.have = 0;
                    self.mode = Mode::Codelens;
                }
                Mode::Codelens => {
                    if let Some(step) = self.code_lengths() {
                        return step;
                    }
                }
                Mode::Len => {
                    let here = match self.decode(self.len_table) {
                        Ok(here) => here,
                        Err(step) => return step,
                    };
                    self.length = here.val as usize;
                    if here.op == 0 {
                        self.mode = Mode::Lit;
                        continue;
                    }
                    if here.op & 32 != 0 {
                        self.mode = Mode::Type;
                        continue;
                    }
                    if here.op & 64 != 0 {
                        self.mode = Mode::Bad; // invalid literal/length code
                        continue;
                    }
                    self.extra = u32::from(here.op & 15);
                    self.mode = Mode::Lenext;
                }
                Mode::Lenext => {
                    if self.extra != 0 {
                        if !self.needbits(self.extra) {
                            return Step::Suspended;
                        }
                        self.length += self.bits_of(self.extra) as usize;
                        self.drop_bits(self.extra);
                    }
                    self.mode = Mode::Dist;
                }
                Mode::Dist => {
                    let here = match self.decode(self.dist_table) {
                        Ok(here) => here,
                        Err(step) => return step,
                    };
                    if here.op & 64 != 0 {
                        self.mode = Mode::Bad; // invalid distance code
                        continue;
                    }
                    self.offset = here.val as usize;
                    self.extra = u32::from(here.op & 15);
                    self.mode = Mode::Distext;
                }
                Mode::Distext => {
                    if self.extra != 0 {
                        if !self.needbits(self.extra) {
                            return Step::Suspended;
                        }
                        self.offset += self.bits_of(self.extra) as usize;
                        self.drop_bits(self.extra);
                    }
                    self.mode = Mode::Match;
                }
                Mode::Match => {
                    if out.len() == self.out_limit {
                        return Step::Suspended;
                    }
                    // The window check comes after the space check: `offset` may reach back at
                    // most `window_have` bytes behind what this call has written.
                    let produced = out.len() - self.call_out_start;
                    if self.offset > produced + self.window_have {
                        self.mode = Mode::Bad; // invalid distance too far back
                        continue;
                    }
                    let Some(mut from) = out.len().checked_sub(self.offset) else {
                        return Step::DataError;
                    };
                    let copy = self.length.min(self.out_limit - out.len());
                    if from + copy <= out.len() {
                        out.extend_from_within(from..from + copy);
                    } else {
                        for _ in 0..copy {
                            let byte = out[from];
                            out.push(byte);
                            from += 1;
                        }
                    }
                    self.length -= copy;
                    if self.length == 0 {
                        self.mode = Mode::Len;
                    }
                }
                Mode::Lit => {
                    if out.len() == self.out_limit {
                        return Step::Suspended;
                    }
                    out.push(self.length as u8);
                    self.mode = Mode::Len;
                }
                // A raw stream has no check value and no length: straight to the end.
                Mode::Check => self.mode = Mode::Length,
                Mode::Length => self.mode = Mode::Done,
                Mode::Done => return Step::StreamEnd,
                Mode::Bad => return Step::DataError,
            }
        }
    }

    /// The `CODELENS` loop: reads `nlen + ndist` code lengths through the code lengths code,
    /// then checks for the end-of-block code and builds the two tables. Returns a step when
    /// the call has to end, `None` when the loop and the table building are done.
    fn code_lengths(&mut self) -> Option<Step> {
        let total = self.nlen + self.ndist;
        while self.have < total {
            let table = self.len_table;
            let mut here = self.entry(table.start + (self.hold & table.mask) as usize);
            while u32::from(here.bits) > self.bits {
                if !self.pull() {
                    return Some(Step::Suspended);
                }
                here = self.entry(table.start + (self.hold & table.mask) as usize);
            }
            // Only `val` is looked at here: an invalid entry of an all-zero table has
            // `val` 0 and one bit, so it reads as a zero length.
            if here.val < 16 {
                self.drop_bits(u32::from(here.bits));
                self.lens[self.have] = here.val;
                self.have += 1;
                continue;
            }
            let (value, count) = if here.val == 16 {
                if !self.needbits(u32::from(here.bits) + 2) {
                    return Some(Step::Suspended);
                }
                self.drop_bits(u32::from(here.bits));
                if self.have == 0 {
                    self.mode = Mode::Bad; // invalid bit length repeat
                    return None;
                }
                let value = self.lens[self.have - 1];
                let count = 3 + self.bits_of(2) as usize;
                self.drop_bits(2);
                (value, count)
            } else if here.val == 17 {
                if !self.needbits(u32::from(here.bits) + 3) {
                    return Some(Step::Suspended);
                }
                self.drop_bits(u32::from(here.bits));
                let count = 3 + self.bits_of(3) as usize;
                self.drop_bits(3);
                (0, count)
            } else {
                if !self.needbits(u32::from(here.bits) + 7) {
                    return Some(Step::Suspended);
                }
                self.drop_bits(u32::from(here.bits));
                let count = 11 + self.bits_of(7) as usize;
                self.drop_bits(7);
                (0, count)
            };
            if self.have + count > total {
                self.mode = Mode::Bad; // invalid bit length repeat
                return None;
            }
            for _ in 0..count {
                self.lens[self.have] = value;
                self.have += 1;
            }
        }
        if self.lens[256] == 0 {
            self.mode = Mode::Bad; // invalid code -- missing end-of-block
            return None;
        }
        let lengths = &self.lens[..self.nlen];
        let (len_root, used) =
            match inflate_table(CodeType::Lens, lengths, 9, &mut self.codes[..], 0) {
                Ok(built) => built,
                Err(()) => {
                    self.mode = Mode::Bad; // invalid literal/lengths set
                    return None;
                }
            };
        let distances = &self.lens[self.nlen..total];
        let (dist_root, _) =
            match inflate_table(CodeType::Dists, distances, 6, &mut self.codes[..], used) {
                Ok(built) => built,
                Err(()) => {
                    self.mode = Mode::Bad; // invalid distances set
                    return None;
                }
            };
        self.len_table = table_ref(0, len_root);
        self.dist_table = table_ref(used, dist_root);
        self.mode = Mode::Len;
        None
    }

    /// Decode one code of `table`, following a sub-table link; drops the code's bits.
    fn decode(&mut self, table: TableRef) -> Result<Code, Step> {
        let mut here = self.entry(table.start + (self.hold & table.mask) as usize);
        while u32::from(here.bits) > self.bits {
            if !self.pull() {
                return Err(Step::Suspended);
            }
            here = self.entry(table.start + (self.hold & table.mask) as usize);
        }
        if here.op != 0 && here.op & 0xf0 == 0 {
            // A link: `op` index bits of the sub-table at `val` select the second part.
            let last = here;
            let sub_mask = (1u64 << (u32::from(last.bits) + u32::from(last.op))) - 1;
            let sub = |hold: u64| {
                table.start + last.val as usize + ((hold & sub_mask) >> last.bits) as usize
            };
            here = self.entry(sub(self.hold));
            while u32::from(last.bits) + u32::from(here.bits) > self.bits {
                if !self.pull() {
                    return Err(Step::Suspended);
                }
                here = self.entry(sub(self.hold));
            }
            self.drop_bits(u32::from(last.bits));
        }
        self.drop_bits(u32::from(here.bits));
        Ok(here)
    }

    #[inline]
    fn entry(&self, index: usize) -> Code {
        let codes = match self.tables {
            TableSet::Fixed => &fixed_tables().codes,
            TableSet::Dynamic => &self.codes,
        };
        codes.get(index).copied().unwrap_or(INVALID)
    }

    /// `NEEDBITS(n)`: pull bytes until `n` bits are in the buffer; false when this call's
    /// input is used up first.
    fn needbits(&mut self, n: u32) -> bool {
        while self.bits < n {
            if !self.pull() {
                return false;
            }
        }
        true
    }

    /// `PULLBYTE`: one more byte into the bit buffer; false when this call's input is used up.
    #[inline]
    fn pull(&mut self) -> bool {
        if self.pos >= self.in_end {
            return false;
        }
        let Some(&byte) = self.input.get(self.pos) else {
            return false;
        };
        self.hold |= u64::from(byte) << self.bits;
        self.bits += 8;
        self.pos += 1;
        true
    }

    /// `BITS(n)` for `n <= 32`.
    #[inline]
    fn bits_of(&self, n: u32) -> u64 {
        self.hold & ((1u64 << n) - 1)
    }

    #[inline]
    fn drop_bits(&mut self, n: u32) {
        self.hold >>= n;
        self.bits -= n;
    }

    /// `BYTEBITS`: drop the bits up to the next byte boundary.
    fn byte_bits(&mut self) {
        let n = self.bits & 7;
        self.hold >>= n;
        self.bits -= n;
    }

    fn init_bits(&mut self) {
        self.hold = 0;
        self.bits = 0;
    }
}

fn table_ref(start: usize, root: u32) -> TableRef {
    TableRef {
        start,
        mask: (1u64 << root) - 1,
    }
}

/// Order in which the code lengths of the code lengths code are stored.
const ORDER: [usize; 19] = [
    16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15,
];

const MAXBITS: usize = 15;
/// Maximum number of entries the two tables of a block can take (`ENOUGH_LENS`, `ENOUGH_DISTS`).
const ENOUGH_LENS: usize = 852;
const ENOUGH_DISTS: usize = 592;
const ENOUGH: usize = ENOUGH_LENS + ENOUGH_DISTS;

#[derive(Clone, Copy, PartialEq, Eq)]
enum CodeType {
    /// The code lengths code.
    Codes,
    /// The literal/length code.
    Lens,
    /// The distance code.
    Dists,
}

/// Length codes 257..285: base lengths and extra bits (plus 16, the "length" marker).
const LBASE: [u16; 31] = [
    3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131,
    163, 195, 227, 258, 0, 0,
];
const LEXT: [u8; 31] = [
    16, 16, 16, 16, 16, 16, 16, 16, 17, 17, 17, 17, 18, 18, 18, 18, 19, 19, 19, 19, 20, 20, 20, 20,
    21, 21, 21, 21, 16, 203, 77,
];
/// Distance codes 0..29: base distances and extra bits (64 marks an invalid code).
const DBASE: [u16; 32] = [
    1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025, 1537,
    2049, 3073, 4097, 6145, 8193, 12289, 16385, 24577, 0, 0,
];
const DEXT: [u8; 32] = [
    16, 16, 16, 16, 17, 17, 18, 18, 19, 19, 20, 20, 21, 21, 22, 22, 23, 23, 24, 24, 25, 25, 26, 26,
    27, 27, 28, 28, 29, 29, 64, 64,
];

/// `inflate_table()`: build the decoding table for the canonical code with the given code
/// lengths at `table[start..]`. Returns the root's index bits and the number of entries used,
/// or `Err` for an over-subscribed set, an incomplete set that is not a single one-bit code,
/// or (never, given the lengths) a table that would not fit.
fn inflate_table(
    kind: CodeType,
    lens: &[u16],
    root_hint: u32,
    table: &mut [Code],
    start: usize,
) -> Result<(u32, usize), ()> {
    let mut count = [0u32; MAXBITS + 1];
    for &length in lens {
        *count.get_mut(usize::from(length)).ok_or(())? += 1;
    }
    let mut max = MAXBITS;
    while max >= 1 && count[max] == 0 {
        max -= 1;
    }
    let mut root = (root_hint as usize).min(max);
    if max == 0 {
        // No symbols at all: two one-bit entries that report an invalid code when used.
        let slot = table.get_mut(start..start + 2).ok_or(())?;
        slot.fill(INVALID);
        return Ok((1, 2));
    }
    let mut min = 1;
    while min < max && count[min] == 0 {
        min += 1;
    }
    root = root.max(min);

    // Kraft sum: negative is over-subscribed; a positive rest is incomplete, which only a
    // single one-bit code (or the code lengths code, which is never checked here) may be.
    let mut left: i32 = 1;
    for &codes in &count[1..=MAXBITS] {
        left = (left << 1) - codes as i32;
        if left < 0 {
            return Err(());
        }
    }
    if left > 0 && (kind == CodeType::Codes || max != 1) {
        return Err(());
    }

    // Sort the symbols by length, then by symbol.
    let mut offs = [0u32; MAXBITS + 1];
    for length in 1..MAXBITS {
        offs[length + 1] = offs[length] + count[length];
    }
    let mut work = [0u16; 288];
    for (symbol, &length) in lens.iter().enumerate() {
        if length != 0 {
            let slot = *offs.get(usize::from(length)).ok_or(())? as usize;
            *work.get_mut(slot).ok_or(())? = symbol as u16;
            offs[usize::from(length)] += 1;
        }
    }

    let (base, extra, first_coded): (&[u16], &[u8], usize) = match kind {
        CodeType::Codes => (&[], &[], 20),
        CodeType::Lens => (&LBASE, &LEXT, 257),
        CodeType::Dists => (&DBASE, &DEXT, 0),
    };
    let mut huff = 0usize;
    let mut symbol = 0usize;
    let mut length = min;
    let mut next = start;
    let mut curr = root;
    let mut drop = 0usize;
    let mut low = usize::MAX;
    let mut used = 1usize << root;
    let mask = used - 1;

    loop {
        let coded = usize::from(*work.get(symbol).ok_or(())?);
        let mut here = Code {
            op: 0,
            bits: (length - drop) as u8,
            val: 0,
        };
        if coded + 1 < first_coded {
            here.val = coded as u16;
        } else if coded >= first_coded {
            let index = coded - first_coded;
            here.op = *extra.get(index).ok_or(())?;
            here.val = *base.get(index).ok_or(())?;
        } else {
            here.op = 32 + 64; // end of block
        }

        // Replicate the entry for every index whose low bits of the code are `huff`.
        let incr = 1usize << (length - drop);
        let mut fill = 1usize << curr;
        loop {
            fill -= incr;
            *table.get_mut(next + (huff >> drop) + fill).ok_or(())? = here;
            if fill == 0 {
                break;
            }
        }

        // Increment the code backwards.
        let mut carry = 1usize << (length - 1);
        while huff & carry != 0 {
            carry >>= 1;
        }
        if carry != 0 {
            huff = (huff & (carry - 1)) + carry;
        } else {
            huff = 0;
        }

        symbol += 1;
        count[length] -= 1;
        if count[length] == 0 {
            if length == max {
                break;
            }
            length = usize::from(
                *lens
                    .get(usize::from(*work.get(symbol).ok_or(())?))
                    .ok_or(())?,
            );
        }

        // Codes longer than the root's index bits go into sub-tables.
        if length > root && huff & mask != low {
            if drop == 0 {
                drop = root;
            }
            next += 1usize << curr;
            curr = length - drop;
            let mut room: i32 = 1 << curr;
            while curr + drop < max {
                room -= count[curr + drop] as i32;
                if room <= 0 {
                    break;
                }
                curr += 1;
                room <<= 1;
            }
            used += 1usize << curr;
            if (kind == CodeType::Lens && used > ENOUGH_LENS)
                || (kind == CodeType::Dists && used > ENOUGH_DISTS)
            {
                return Err(());
            }
            low = huff & mask;
            *table.get_mut(start + low).ok_or(())? = Code {
                op: curr as u8,
                bits: root as u8,
                val: (next - start) as u16,
            };
        }
    }

    // An incomplete code leaves one entry that reports an invalid code when used.
    if huff != 0 {
        *table.get_mut(next + huff).ok_or(())? = Code {
            op: 64,
            bits: (length - drop) as u8,
            val: 0,
        };
    }
    Ok((root as u32, used))
}

struct FixedTables {
    codes: Box<[Code; ENOUGH]>,
    len_table: TableRef,
    dist_table: TableRef,
}

/// The tables of a fixed block: 288 literal/length codes and 32 distance codes.
fn fixed_tables() -> &'static FixedTables {
    static TABLES: OnceLock<FixedTables> = OnceLock::new();
    TABLES.get_or_init(|| {
        let mut lens = [0u16; 288];
        lens[..144].fill(8);
        lens[144..256].fill(9);
        lens[256..280].fill(7);
        lens[280..288].fill(8);
        let mut codes = Box::new([INVALID; ENOUGH]);
        let (len_root, used) = inflate_table(CodeType::Lens, &lens, 9, &mut codes[..], 0)
            .expect("the fixed literal/length code is complete");
        let (dist_root, _) = inflate_table(CodeType::Dists, &[5u16; 32], 5, &mut codes[..], used)
            .expect("the fixed distance code is complete");
        FixedTables {
            codes,
            len_table: table_ref(0, len_root),
            dist_table: table_ref(used, dist_root),
        }
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Times the decoder on a stream no entry may hold (larger than `ZIP_ENTRY_BYTES`), so
    /// uncapped: `INFLATE_BENCH_FILE` holds the raw stream, `INFLATE_BENCH_SIZE` its output
    /// size and `INFLATE_BENCH_RUNS` the number of runs (default 5). Prints the best time.
    #[test]
    fn bench_uncapped() {
        let Ok(file) = std::env::var("INFLATE_BENCH_FILE") else {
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
        let mut best = std::time::Duration::MAX;
        for _ in 0..runs {
            let start = Instant::now();
            let inflated = drive(&input, None, start + std::time::Duration::from_secs(60))
                .expect("bench stream inflates");
            let elapsed = start.elapsed();
            assert_eq!(inflated.data.len(), size);
            best = best.min(elapsed);
        }
        eprintln!(
            "uncapped decoder: {} bytes in, {size} bytes out, best of {runs}: {} ms",
            input.len(),
            best.as_millis()
        );
    }
}
