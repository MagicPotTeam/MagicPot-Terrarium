//! One request, one result object (the legacy `extractDocumentText`).
//!
//! The result is a JSON value in the shape the wire layer validates: a success object or a
//! failure object with one of the seven codes. Nothing here touches files, the environment
//! or the network.

use std::time::Instant;

use crate::json::Value;
use crate::ooxml::extract_ooxml;
use crate::wire::{self, Request};
use crate::FailureCode;

/// The child's own deadline: four seconds from its start, answered with `CANCELLED`.
pub const OWN_DEADLINE_MS: u64 = 4000;

/// Extract the text of a well-formed request. `pdf` is never served here: this program is
/// not asked for pdf (the wrapper hands pdf to the legacy implementation); the
/// `EXECUTION_FAILED` answer is what makes the wrapper fall back to it.
pub fn extract(request: &Request, deadline: Instant) -> Value {
    if request.format == crate::Format::Pdf {
        return wire::failure_value(
            &request.job_id,
            request.format,
            FailureCode::ExecutionFailed,
        );
    }
    match extract_ooxml(
        request.bytes.clone(),
        &request.job_id,
        request.format,
        deadline,
    ) {
        Ok(value) => value,
        Err(code) => wire::failure_value(&request.job_id, request.format, code),
    }
}
