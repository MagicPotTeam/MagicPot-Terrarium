//! Text extraction from docx, xlsx and pptx packages for one request.
//!
//! The library holds everything that is not process plumbing: the wire frames (`wire`),
//! the JSON they are made of (`json`), the ZIP container reader (`zip`), the bounded XML
//! reader it uses (`xml`, `saxes`) and the package-level extraction (`ooxml`). `extract` is the
//! entry point the binary calls.

#![forbid(unsafe_code)]

mod engine_unassigned;
pub mod extract;
pub mod inflate;
mod js_case_tables;
pub mod json;
pub mod ooxml;
pub mod saxes;
pub mod wire;
pub mod xml;
pub mod zip;

use std::str::FromStr;
use std::time::Instant;

/// Document formats named on the wire. `pdf` is accepted on the wire but never extracted here.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Format {
    Pdf,
    Docx,
    Xlsx,
    Pptx,
}

impl Format {
    pub const ALL: [Format; 4] = [Format::Pdf, Format::Docx, Format::Xlsx, Format::Pptx];

    pub fn as_str(self) -> &'static str {
        match self {
            Format::Pdf => "pdf",
            Format::Docx => "docx",
            Format::Xlsx => "xlsx",
            Format::Pptx => "pptx",
        }
    }
}

impl FromStr for Format {
    type Err = ();

    fn from_str(value: &str) -> Result<Format, ()> {
        match value {
            "pdf" => Ok(Format::Pdf),
            "docx" => Ok(Format::Docx),
            "xlsx" => Ok(Format::Xlsx),
            "pptx" => Ok(Format::Pptx),
            _ => Err(()),
        }
    }
}

/// The seven failure codes a result frame may carry.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum FailureCode {
    Unsupported,
    NoText,
    Invalid,
    Limit,
    Timeout,
    Cancelled,
    ExecutionFailed,
}

impl FailureCode {
    pub const ALL: [FailureCode; 7] = [
        FailureCode::Unsupported,
        FailureCode::NoText,
        FailureCode::Invalid,
        FailureCode::Limit,
        FailureCode::Timeout,
        FailureCode::Cancelled,
        FailureCode::ExecutionFailed,
    ];

    pub fn as_str(self) -> &'static str {
        match self {
            FailureCode::Unsupported => "UNSUPPORTED",
            FailureCode::NoText => "NO_TEXT",
            FailureCode::Invalid => "INVALID",
            FailureCode::Limit => "LIMIT",
            FailureCode::Timeout => "TIMEOUT",
            FailureCode::Cancelled => "CANCELLED",
            FailureCode::ExecutionFailed => "EXECUTION_FAILED",
        }
    }
}

impl FromStr for FailureCode {
    type Err = ();

    fn from_str(value: &str) -> Result<FailureCode, ()> {
        FailureCode::ALL
            .into_iter()
            .find(|code| code.as_str() == value)
            .ok_or(())
    }
}

/// Failure codes of the package parsers (`DocumentParserError.code` in the legacy reader).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ParseCode {
    Invalid,
    Limit,
    Unsupported,
    Cancelled,
}

impl ParseCode {
    pub fn as_str(self) -> &'static str {
        match self {
            ParseCode::Invalid => "INVALID",
            ParseCode::Limit => "LIMIT",
            ParseCode::Unsupported => "UNSUPPORTED",
            ParseCode::Cancelled => "CANCELLED",
        }
    }
}

/// Shared policy ceilings of the document text protocol.
pub mod limits {
    pub const INPUT_BYTES: usize = 8 * 1024 * 1024;
    pub const ENVELOPE_UNITS: usize = 128 * 1024;
    pub const SEGMENTS: usize = 1024;
    pub const ZIP_ENTRIES: usize = 256;
    pub const ZIP_ENTRY_BYTES: usize = 4 * 1024 * 1024;
    pub const ZIP_EXPANDED_BYTES: usize = 16 * 1024 * 1024;
    pub const XML_DEPTH: usize = 64;
    pub const XML_ELEMENTS: usize = 100_000;
    pub const PDF_PAGES: usize = 200;
    pub const PDF_ITEMS: usize = 100_000;
    pub const DEADLINE_MS: u64 = 5000;
}

/// The legacy reader checks `Date.now() > deadlineAt` (strictly greater) before every step.
pub fn check_deadline(deadline: Instant) -> Result<(), ParseCode> {
    if Instant::now() > deadline {
        Err(ParseCode::Cancelled)
    } else {
        Ok(())
    }
}
