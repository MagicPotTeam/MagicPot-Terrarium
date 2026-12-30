//! One request, one answer: the whole life of the program.
//!
//! ```
//! parent -> child  stdin   <request frame, UTF-8>\n
//! child  -> parent stdout  <result frame, UTF-8>\n
//! parent -> child  stdin   ACK\n
//! child                    exit code 0
//! ```
//!
//! Anything else is exit code 2 with nothing written: a request that is not a frame the
//! legacy child accepts, stdin ending before a whole line, bytes in the same read as the end
//! of the request line, input after the request line and before the answer was written, six
//! seconds without exiting, or an internal fault.

#![forbid(unsafe_code)]

use std::io::{Read, Write};
use std::sync::{Arc, Condvar, Mutex, MutexGuard};
use std::thread;
use std::time::{Duration, Instant};

use magicpot_document_text::extract;
use magicpot_document_text::{wire, FailureCode};

/// The legacy child stops with exit code 2 when it has not finished six seconds after start.
const WATCHDOG: Duration = Duration::from_secs(6);
const RECEIPT: &[u8] = b"ACK";
/// Reads of the request line use a buffer larger than std's own stdin buffer (8 KiB), so
/// nothing stays in that buffer for the watcher that comes after: the bytes that follow the
/// line feed are seen by the read that saw the line feed.
const READ_CHUNK: usize = 64 * 1024;
/// The helper threads hold small frames only; the extraction runs on the main thread.
const HELPER_STACK: usize = 256 * 1024;

fn exit(code: i32) -> ! {
    std::process::exit(code)
}

/// Starts a helper thread with a stack of its own, without the environment: `thread::spawn`
/// would ask `RUST_MIN_STACK` first. A thread that cannot be started ends the program.
fn helper(name: &'static str, body: impl FnOnce() + Send + 'static) {
    if thread::Builder::new()
        .name(name.to_string())
        .stack_size(HELPER_STACK)
        .spawn(body)
        .is_err()
    {
        exit(2);
    }
}

fn main() {
    let start = Instant::now();
    // A panic or any other fault ends the program without a word.
    std::panic::set_hook(Box::new(|_| exit(2)));
    if std::env::args_os().nth(1).is_some() {
        exit(2);
    }
    helper("watchdog", move || {
        thread::sleep((start + WATCHDOG).saturating_duration_since(Instant::now()));
        exit(2);
    });

    let line = {
        let stdin = std::io::stdin();
        let mut input = stdin.lock();
        match read_request_line(&mut input, wire::REQUEST_FRAME_BYTES) {
            Ok(line) => line,
            Err(()) => exit(2),
        }
    };
    let request = match wire::parse_request_frame(&line) {
        Ok(request) => request,
        Err(_) => exit(2),
    };

    // From here on stdin may only bring the receipt, and only once the answer is out.
    let shared = Arc::new(Mutex::new(Shared {
        phase: Phase::Extracting,
        closed: false,
    }));
    {
        let shared = Arc::clone(&shared);
        helper("watch-stdin", move || watch_stdin(shared));
    }

    let result = extract::extract(
        &request,
        start + Duration::from_millis(extract::OWN_DEADLINE_MS),
    );
    let frame = match wire::serialize_result_frame(&result, &request.job_id, request.format) {
        Ok(frame) => frame,
        Err(_) => wire::failure_frame(
            &request.job_id,
            request.format,
            FailureCode::ExecutionFailed,
        ),
    };

    // "The answer starts now" and "a byte came first" exclude each other: whichever side
    // takes the lock first decides. If the watcher takes it first, it exits with 2 and
    // nothing written, whether or not it had read its byte before this point.
    {
        let mut state = shared
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        state.phase = Phase::Writing;
    }
    let mut answer = frame;
    answer.push(b'\n');
    let stdout = std::io::stdout();
    let mut output = stdout.lock();
    let written = output.write_all(&answer).and_then(|()| output.flush());
    drop(output);
    if written.is_err() {
        // The answer did not get out (the reader went away): exit code 2, holding the lock
        // so that a watcher waiting with a receipt in hand cannot wake and exit with 0.
        let _held = lock(&shared);
        exit(2);
    }
    // Exit code 0 can only come after the whole answer is out: the watcher waits for this.
    let closed = {
        let mut state = lock(&shared);
        state.phase = Phase::Written;
        let closed = state.closed;
        drop(state);
        WRITTEN.notify_all();
        closed
    };
    // End of stdin seen before the answer was out: exit code 2 at once, not six seconds
    // later. Anything else on stdin is decided by the watcher, which is the only other way
    // this program ends.
    if closed {
        exit(2);
    }
    loop {
        thread::park();
    }
}

/// Read up to the first line feed with the program's own buffer. A line longer than `limit`
/// without one is rejected as soon as the excess byte is seen; end of input before a line
/// feed is rejected too, and so is any byte that comes in the same read after the line feed.
fn read_request_line(input: &mut impl Read, limit: usize) -> Result<Vec<u8>, ()> {
    let mut line = Vec::new();
    let mut chunk = [0u8; READ_CHUNK];
    loop {
        let count = match input.read(&mut chunk) {
            Ok(count) => count,
            Err(_) => return Err(()),
        };
        match chunk[..count].iter().position(|&byte| byte == b'\n') {
            Some(index) => {
                if index + 1 < count {
                    return Err(());
                }
                line.extend_from_slice(&chunk[..index]);
                return Ok(line);
            }
            None => {
                line.extend_from_slice(&chunk[..count]);
                if count == 0 || line.len() > limit {
                    return Err(());
                }
            }
        }
    }
}

/// What the main thread and the watcher share after the request line.
struct Shared {
    phase: Phase,
    /// End of stdin seen before the answer was out.
    closed: bool,
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum Phase {
    Extracting,
    Writing,
    Written,
}

/// Wakes the watcher when the answer is out.
static WRITTEN: Condvar = Condvar::new();

fn lock(shared: &Mutex<Shared>) -> MutexGuard<'_, Shared> {
    shared
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
}

/// Owns stdin after the request line. A byte read before the answer starts being written
/// ends the program with exit code 2 and nothing written (the watcher holds the lock while
/// it exits, so the main thread cannot have started writing). A byte read while the answer is
/// being written, or end of stdin then, is judged only once the whole answer is out: exactly
/// `ACK\n` is exit code 0, anything else exit code 2, end of stdin exit code 2.
fn watch_stdin(shared: Arc<Mutex<Shared>>) -> ! {
    let stdin = std::io::stdin();
    let mut input = stdin.lock();
    let mut buffer = [0u8; 1];
    let mut line: Vec<u8> = Vec::new();
    loop {
        let byte = match input.read(&mut buffer) {
            Ok(0) => None,
            Ok(_) => Some(buffer[0]),
            Err(_) => exit(2),
        };
        let mut state = lock(&shared);
        match state.phase {
            Phase::Extracting => match byte {
                // Still holding the lock: the answer has not started.
                Some(_) => exit(2),
                None => {
                    // Reported through `closed`; the main thread exits with 2 once the
                    // answer is out.
                    state.closed = true;
                    drop(state);
                    loop {
                        thread::park();
                    }
                }
            },
            Phase::Writing => {
                if byte.is_none() {
                    state.closed = true;
                }
                // The byte and the rest of the receipt stay in hand and in the pipe until the
                // answer is out.
                while state.phase == Phase::Writing {
                    state = WRITTEN
                        .wait(state)
                        .unwrap_or_else(|poisoned| poisoned.into_inner());
                }
                if byte.is_none() {
                    drop(state);
                    loop {
                        thread::park();
                    }
                }
                drop(state);
            }
            Phase::Written => drop(state),
        }
        match byte {
            None => exit(2),
            Some(b'\n') => exit(if line == RECEIPT { 0 } else { 2 }),
            Some(byte) => {
                line.push(byte);
                if line.len() > RECEIPT.len() {
                    exit(2);
                }
            }
        }
    }
}
