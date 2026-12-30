//! The program itself: started with no arguments, fed a request on stdin, judged by its exit
//! code and its stdout. The frames come from the wire layer, which tests/wire_reference.rs
//! has checked against the legacy wire functions.

use std::io::{BufRead, BufReader, Read, Write};
use std::process::{Child, ChildStdin, Command, Output, Stdio};
use std::sync::{Arc, Mutex};

mod common;

use magicpot_document_text::extract;
use magicpot_document_text::wire::{self, PROTOCOL};
use magicpot_document_text::{FailureCode, Format};

const JOB_ID: &str = "0123456789abcdef0123456789abcdef";

/// A running program with its stdin and stdout, driven step by step.
struct Session {
    child: Child,
    stdin: Option<ChildStdin>,
    stdout: Option<BufReader<std::process::ChildStdout>>,
    stderr: Arc<Mutex<Vec<u8>>>,
    /// The thread collecting stderr; its buffer is complete once it is joined.
    collector: std::thread::JoinHandle<()>,
    /// What `read_line` already took off stdout.
    consumed: String,
}

impl Session {
    fn start(args: &[&str]) -> Session {
        let mut child = Command::new(env!("CARGO_BIN_EXE_magicpot-document-text"))
            .args(args)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .expect("spawn");
        let stderr = Arc::new(Mutex::new(Vec::new()));
        let shared_stderr = Arc::clone(&stderr);
        let mut stderr_pipe = child.stderr.take().expect("stderr");
        let collector = std::thread::spawn(move || {
            let mut collected = Vec::new();
            let _ = stderr_pipe.read_to_end(&mut collected);
            *shared_stderr.lock().expect("stderr lock") = collected;
        });
        Session {
            stdin: child.stdin.take(),
            stdout: Some(BufReader::new(child.stdout.take().expect("stdout"))),
            stderr,
            collector,
            consumed: String::new(),
            child,
        }
    }

    fn write(&mut self, bytes: &[u8]) {
        self.stdin
            .as_mut()
            .expect("stdin")
            .write_all(bytes)
            .expect("write");
        self.stdin.as_mut().expect("stdin").flush().expect("flush");
    }

    fn close_stdin(&mut self) {
        self.stdin.take();
    }

    /// The parent's end of stdout goes away: what the program still writes is lost.
    fn close_stdout(&mut self) {
        self.stdout.take();
    }

    /// Blocks until the program has ended: exit code, stdout, stderr.
    fn finish(mut self) -> (i32, String, String) {
        let mut stdout = Vec::new();
        if let Some(reader) = self.stdout.as_mut() {
            reader.read_to_end(&mut stdout).expect("read stdout");
        }
        let status = self.child.wait().expect("wait");
        // The collector writes its buffer only when its own read ends: wait for it, or an
        // empty stderr could just be one that was not collected yet.
        self.collector.join().expect("stderr collector");
        let stderr = self.stderr.lock().expect("stderr lock").clone();
        let mut all = self.consumed;
        all.push_str(&String::from_utf8_lossy(&stdout));
        (
            status.code().expect("exit code"),
            all,
            String::from_utf8_lossy(&stderr).into_owned(),
        )
    }

    /// Reads one byte of stdout straight from the pipe, past the buffered reader: proof that
    /// the program has started to write (it stays in `consumed`, like a read line).
    fn read_one_byte(&mut self) -> u8 {
        let mut byte = [0u8; 1];
        self.stdout
            .as_mut()
            .expect("stdout open")
            .get_mut()
            .read_exact(&mut byte)
            .expect("read one byte");
        self.consumed.push(byte[0] as char);
        byte[0]
    }

    /// Reads one line of stdout (without the line feed); empty at end of stream.
    fn read_line(&mut self) -> String {
        let mut line = String::new();
        self.stdout
            .as_mut()
            .expect("stdout open")
            .read_line(&mut line)
            .expect("read line");
        self.consumed.push_str(&line);
        line.trim_end_matches('\n').to_string()
    }
}

/// What the program answers for `synthetic(format, length)`, computed by the library itself:
/// these tests judge the process, not the extraction (tests/ooxml_reference.rs does that).
fn answer_frame(format: Format, length: usize) -> String {
    let bytes = synthetic(format, length);
    let request = wire::Request {
        job_id: JOB_ID.to_string(),
        format,
        bytes,
    };
    let result = extract::extract(
        &request,
        std::time::Instant::now() + std::time::Duration::from_secs(30),
    );
    let mut frame =
        wire::serialize_result_frame(&result, JOB_ID, format).expect("the result frame is valid");
    frame.push(b'\n');
    String::from_utf8(frame).expect("utf-8")
}

fn failure_frame(format: Format, code: FailureCode) -> String {
    let mut frame = wire::failure_frame(JOB_ID, format, code);
    frame.push(b'\n');
    String::from_utf8(frame).expect("utf-8")
}

fn synthetic(format: Format, length: usize) -> Vec<u8> {
    let mut bytes = vec![0u8; length];
    let magic: &[u8] = match format {
        Format::Pdf => &[0x25, 0x50, 0x44, 0x46, 0x2d],
        _ => &[0x50, 0x4b, 0x03, 0x04],
    };
    bytes[..magic.len()].copy_from_slice(magic);
    for (index, byte) in bytes.iter_mut().enumerate().skip(5) {
        *byte = (index & 0xff) as u8;
    }
    bytes
}

fn request(format: Format, length: usize) -> Vec<u8> {
    let mut frame =
        wire::serialize_request(JOB_ID, format, &synthetic(format, length)).expect("frame");
    frame.push(b'\n');
    frame
}

fn run(args: &[&str], input: &[u8]) -> Output {
    let mut child = Command::new(env!("CARGO_BIN_EXE_magicpot-document-text"))
        .args(args)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .expect("spawn");
    let mut stdin = child.stdin.take().expect("stdin");
    let input = input.to_vec();
    let writer = std::thread::spawn(move || {
        let _ = stdin.write_all(&input);
    });
    let output = child.wait_with_output().expect("wait");
    writer.join().expect("writer");
    output
}

fn assert_exit(output: &Output, status: i32, stdout: &str, what: &str) {
    assert_eq!(
        output.status.code(),
        Some(status),
        "{what}: exit code (stdout {:?})",
        String::from_utf8_lossy(&output.stdout)
    );
    assert_eq!(
        String::from_utf8_lossy(&output.stdout),
        stdout,
        "{what}: stdout"
    );
    assert!(
        output.stderr.is_empty(),
        "{what}: stderr {:?}",
        String::from_utf8_lossy(&output.stderr)
    );
}

fn assert_session(result: (i32, String, String), status: i32, stdout: &str, what: &str) {
    assert_eq!(result.0, status, "{what}: exit code");
    assert_eq!(result.1, stdout, "{what}: stdout");
    assert!(result.2.is_empty(), "{what}: stderr {:?}", result.2);
}

/// The watchdog ends the program six seconds after its start. A program that ended before
/// the watchdog is therefore seen to end less than six seconds after the start, where the
/// start is taken before the program is spawned (the watchdog counts from its own start, so a
/// slower start cannot hide it behind a bound measured from later). A run that took six
/// seconds or more says nothing either way: a busy machine can stall for whole seconds at a
/// time (fourteen seconds were seen once, between two commands), so that run is
/// done again, at most three times; only three unjudgeable runs in a row fail. The exit code,
/// stdout and stderr are judged on every run, before the time, and never relaxed.
fn ended_before_the_watchdog(
    what: &str,
    run: impl Fn(usize) -> (std::time::Instant, (i32, String, String)),
    judge: impl Fn(&str, (i32, String, String)),
) {
    for attempt in 0..3 {
        let (started, outcome) = run(attempt);
        let elapsed = started.elapsed();
        let label = format!(
            "{what}, run {attempt} ({elapsed:?} from before the start, stdout {} bytes)",
            outcome.1.len()
        );
        judge(&label, outcome);
        if elapsed < std::time::Duration::from_secs(6) {
            return;
        }
        eprintln!("{label}: six seconds or more, so this run cannot show that it was not the watchdog; doing it again");
    }
    panic!("{what}: three runs in a row took six seconds or more");
}

#[test]
fn a_well_formed_request_answered_with_ack_exits_zero() {
    for format in Format::ALL {
        let mut session = Session::start(&[]);
        session.write(&request(format, 16));
        assert_eq!(
            session.read_line(),
            answer_frame(format, 16).trim_end_matches('\n')
        );
        session.write(b"ACK\n");
        assert_session(
            session.finish(),
            0,
            &answer_frame(format, 16),
            format.as_str(),
        );
    }
}

#[test]
fn the_maximum_payload_round_trips_through_the_process() {
    let mut session = Session::start(&[]);
    session.write(&request(Format::Xlsx, wire::REQUEST_DECODED_BYTES));
    assert_eq!(
        session.read_line(),
        answer_frame(Format::Xlsx, wire::REQUEST_DECODED_BYTES).trim_end_matches('\n')
    );
    session.write(b"ACK\n");
    assert_session(
        session.finish(),
        0,
        &answer_frame(Format::Xlsx, wire::REQUEST_DECODED_BYTES),
        "8 MiB xlsx",
    );
}

#[test]
fn bad_requests_exit_two_with_nothing_written() {
    let valid = request(Format::Pdf, 16);
    let frame = String::from_utf8(valid[..valid.len() - 1].to_vec()).expect("utf-8");
    let oversized = format!(
        "{{\"protocol\":\"{PROTOCOL}\",\"jobId\":\"{JOB_ID}\",\"format\":\"pdf\",\"bytes\":\"{}\"}}\n",
        "A".repeat(wire::REQUEST_BASE64_CHARS + 4)
    );
    let cases: Vec<(&str, Vec<u8>)> = vec![
        ("empty stdin", vec![]),
        ("empty line", b"\n".to_vec()),
        ("no line feed", valid[..valid.len() - 1].to_vec()),
        ("garbage", b"{\n".to_vec()),
        ("nul bytes", vec![0u8; 100]),
        (
            "trailing space on the line",
            [valid[..valid.len() - 1].to_vec(), b" \n".to_vec()].concat(),
        ),
        (
            "wrong protocol",
            format!("{}\n", frame.replace(PROTOCOL, "other/v1")).into_bytes(),
        ),
        (
            "reordered keys",
            format!("{}\n", frame.replace('{', "{ ")).into_bytes(),
        ),
        (
            "uppercase protocol",
            format!("{}\n", frame.replace(PROTOCOL, "MAGICPOT-DOCUMENT-TEXT/V1")).into_bytes(),
        ),
        ("decoded bytes over the limit", oversized.into_bytes()),
    ];
    for (what, input) in cases {
        let output = run(&[], &input);
        assert_exit(&output, 2, "", what);
    }
    // The over-long line is refused as soon as the excess byte is seen, with nothing written.
    let output = run(&[], &vec![b' '; wire::REQUEST_FRAME_BYTES + 1]);
    assert_exit(&output, 2, "", "over long line");
}

/// Everything but exactly `ACK\n` ends the program with exit code 2 after the whole answer.
/// A receipt without its line feed is not judged until more bytes or the end of stdin come,
/// and `finish` keeps stdin open: that case is the watchdog, six seconds after the start,
/// that ends the program. `the_receipt_without_line_feed_then_end_of_stdin_exits_two_at_once`
/// covers the end of stdin.
#[test]
fn anything_but_the_exact_ack_exits_two() {
    for (what, tail) in [
        ("lowercase ack", "ack\n".to_string()),
        ("wrong word", "OK\n".to_string()),
        ("ack without line feed", "ACK".to_string()),
        ("ack with trailing text on the line", "ACK!\n".to_string()),
        ("empty line before ack", "\n".to_string()),
        ("five letters", "ACKXX\n".to_string()),
        ("carriage return", "ACK\r\n".to_string()),
    ] {
        let mut session = Session::start(&[]);
        session.write(&request(Format::Docx, 16));
        let answer = answer_frame(Format::Docx, 16);
        assert_eq!(session.read_line(), answer.trim_end_matches('\n'), "{what}");
        session.write(tail.as_bytes());
        assert_session(session.finish(), 2, &answer, what);
    }
    let mut session = Session::start(&[]);
    session.write(&request(Format::Docx, 16));
    let answer = answer_frame(Format::Docx, 16);
    assert_eq!(session.read_line(), answer.trim_end_matches('\n'));
    session.close_stdin();
    assert_session(session.finish(), 2, &answer, "no ack, stdin closed");
}

#[test]
fn bytes_right_after_the_request_line_exit_two_whatever_was_written() {
    // A second byte before the receipt ends the program whether or not the answer is out.
    let mut session = Session::start(&[]);
    let mut input = request(Format::Pdf, 16);
    input.push(b'\n');
    session.write(&input);
    let (status, _, stderr) = session.finish();
    assert_eq!(status, 2);
    assert!(stderr.is_empty(), "{stderr:?}");
}

#[test]
fn starting_with_arguments_exits_two() {
    let output = run(&["--help"], &request(Format::Pdf, 16));
    assert_exit(&output, 2, "", "--help");
    let output = run(&["x"], b"");
    assert_exit(&output, 2, "", "x");
}

/// The watchdog counts six seconds from the program's start, so the time is measured from
/// before the start: at least six seconds every time, and less than nine (three seconds of
/// margin for a machine that is busy when the program is spawned or when it ends). A run over
/// nine seconds says nothing about the watchdog's lower bound, so it is done once more; the
/// exit code and the answer are judged on every run.
#[test]
fn the_watchdog_stops_a_silent_parent_after_six_seconds() {
    let answer = failure_frame(Format::Pdf, FailureCode::ExecutionFailed);
    let mut within_nine = false;
    for attempt in 0..2 {
        let started = std::time::Instant::now();
        let mut session = Session::start(&[]);
        session.write(&request(Format::Pdf, 16));
        assert_eq!(
            session.read_line(),
            answer.trim_end_matches('\n'),
            "watchdog, run {attempt}"
        );
        assert_session(session.finish(), 2, &answer, "watchdog");
        let elapsed = started.elapsed();
        assert!(
            elapsed >= std::time::Duration::from_secs(6),
            "watchdog, run {attempt}: {elapsed:?}, before the six seconds"
        );
        if elapsed < std::time::Duration::from_secs(9) {
            within_nine = true;
            break;
        }
        eprintln!(
            "watchdog, run {attempt}: {elapsed:?}, over the nine seconds of margin; once more"
        );
    }
    assert!(
        within_nine,
        "watchdog: two runs in a row took nine seconds or more"
    );
}

/// A docx whose main part takes tens of milliseconds to parse: thirty thousand paragraphs.
fn long_docx() -> Vec<u8> {
    let mut body = String::new();
    for _ in 0..30_000 {
        body.push_str("<w:p><w:r><w:t>p</w:t></w:r></w:p>");
    }
    make_docx(&body)
}

fn make_docx(body: &str) -> Vec<u8> {
    make_docx_with(body, "", false)
}

/// A docx whose extraction takes about half a second through the test build of the program
/// (measured 680 ms here, against 105 ms for `long_docx`): the thirty thousand paragraphs of
/// `long_docx` plus sixty thousand `Override` elements in `[Content_Types].xml`, each one
/// checked against the media type grammar (sixty thousand keep the stored entry under the
/// per-entry limit; it is deflated anyway, like a real package).
fn slow_docx() -> Vec<u8> {
    let mut body = String::new();
    for _ in 0..30_000 {
        body.push_str("<w:p><w:r><w:t>p</w:t></w:r></w:p>");
    }
    let mut more_types = String::new();
    for index in 0..60_000 {
        more_types.push_str(&format!(
            "<Override PartName=\"/p{index}.xml\" ContentType=\"application/xml\"/>"
        ));
    }
    make_docx_with(&body, &more_types, true)
}

/// `make_docx` with more `Override` elements in `[Content_Types].xml`; `deflate` compresses
/// the two large entries.
fn make_docx_with(body: &str, more_types: &str, deflate: bool) -> Vec<u8> {
    let document = format!(
        "<w:document xmlns:w=\"{}\"><w:body>{body}</w:body></w:document>",
        common::WORD
    );
    let content_types = format!(
        "<Types xmlns=\"{}\"><Default Extension=\"rels\" ContentType=\"application/vnd.openxmlformats-package.relationships+xml\"/><Default Extension=\"xml\" ContentType=\"application/xml\"/><Override PartName=\"/word/document.xml\" ContentType=\"application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml\"/>{more_types}</Types>",
        common::TYPES
    );
    let compression = if deflate {
        common::Compression::Deflate
    } else {
        common::Compression::Store
    };
    let mut types_entry = common::Entry::new("[Content_Types].xml", content_types);
    types_entry.compression = compression;
    let mut document_entry = common::Entry::new("word/document.xml", document);
    document_entry.compression = compression;
    common::make_zip(
        &[
            types_entry,
            common::Entry::new(
                "_rels/.rels",
                common::relationships(&common::relation(
                    "main",
                    "officeDocument",
                    "word/document.xml",
                )),
            ),
            document_entry,
        ],
        &[],
    )
}

/// Bytes that arrive after the request line, while the large package is still being read,
/// end the program with exit code 2 and nothing written. Twenty runs, in two ways. In the odd
/// runs the byte follows the request line in its own write after a pause of 100 ms: the
/// request line has been read by then (the extraction of `slow_docx` takes about 680 ms
/// through a debug build), so the byte can only be seen by the watcher during the
/// extraction, which is what this test is about. In the even runs the byte is written at
/// once after the request line, with no pause: the two may land in the same read, and then it
/// is `read_request_line` that refuses the line (same exit code 2, nothing written); which of
/// the two paths was taken cannot be seen from the outcome, so those runs only show that no
/// timing is needed for the result. A run where the byte lost the race (answer written, exit
/// code 0) is not accepted, it fails the test.
#[test]
fn a_byte_right_after_the_request_line_of_a_long_extraction_exits_two() {
    let package = slow_docx();
    let mut frame = wire::serialize_request(JOB_ID, Format::Docx, &package).expect("frame");
    frame.push(b'\n');
    let started = std::time::Instant::now();
    let mut answered_normally = 0;
    for attempt in 0..20 {
        let mut session = Session::start(&[]);
        if attempt % 2 == 1 {
            session.write(&frame);
            std::thread::sleep(std::time::Duration::from_millis(100));
            session.write(b"X");
        } else {
            session.write(&[frame.as_slice(), b"X"].concat());
        }
        let (status, stdout, stderr) = session.finish();
        if status == 0 {
            answered_normally += 1;
            eprintln!(
                "attempt {attempt}: answered normally ({} bytes)",
                stdout.len()
            );
            continue;
        }
        assert_eq!(
            status,
            2,
            "attempt {attempt}: exit code, stdout {} bytes",
            stdout.len()
        );
        assert!(
            stdout.is_empty(),
            "attempt {attempt}: stdout {} bytes: {:?}",
            stdout.len(),
            stdout
        );
        assert!(
            stderr.is_empty(),
            "attempt {attempt}: stderr {} bytes",
            stderr.len()
        );
    }
    eprintln!("twenty runs took {:?}", started.elapsed());
    assert_eq!(
        answered_normally, 0,
        "runs that answered despite the extra byte"
    );
}

/// Bytes written in the same write as the request line — the receipt or anything else —
/// end the program with exit code 2 and nothing written, fifty times in a row.
#[test]
fn the_receipt_written_with_the_request_line_exits_two_fifty_times() {
    for tail in ["ACK\n", "X"] {
        for attempt in 0..50 {
            let mut session = Session::start(&[]);
            session.write(&[request(Format::Docx, 16).as_slice(), tail.as_bytes()].concat());
            let (status, stdout, stderr) = session.finish();
            assert_eq!(
                status, 2,
                "{tail:?} attempt {attempt}: exit code, stdout {stdout:?}"
            );
            assert!(
                stdout.is_empty(),
                "{tail:?} attempt {attempt}: stdout {stdout:?}"
            );
            assert!(
                stderr.is_empty(),
                "{tail:?} attempt {attempt}: stderr {stderr:?}"
            );
        }
    }
}

/// Stdin ends after the request line, before the receipt: the answer is still written, then
/// the program ends with exit code 2 as soon as the answer is out, whether stdin ended before
/// or after that. `ended_before_the_watchdog` shows that it was not the watchdog that ended
/// the program: the time runs from before the start and includes the extraction of the long
/// package.
#[test]
fn stdin_ending_before_the_receipt_exits_two_at_once() {
    let answer_of = |bytes: &[u8]| {
        let request = wire::Request {
            job_id: JOB_ID.to_string(),
            format: Format::Docx,
            bytes: bytes.to_vec(),
        };
        let result = extract::extract(
            &request,
            std::time::Instant::now() + std::time::Duration::from_secs(30),
        );
        let mut frame =
            wire::serialize_result_frame(&result, JOB_ID, Format::Docx).expect("valid frame");
        frame.push(b'\n');
        String::from_utf8(frame).expect("utf-8")
    };
    let delays: &[u64] = &[0, 1, 2, 5];
    for (package, delays) in [
        (synthetic(Format::Docx, 16), delays),
        (long_docx(), &delays[..1]),
    ] {
        let expected = answer_of(&package);
        let line = wire::serialize_request(JOB_ID, Format::Docx, &package).expect("frame");
        for delay in delays {
            for attempt in 0..30 {
                let what = format!("delay {delay} attempt {attempt}");
                // The whole answer is out (the extraction was not interrupted), then
                // exit code 2: end of stdin before the receipt is never exit code 0.
                ended_before_the_watchdog(
                    &what,
                    |_| {
                        let started = std::time::Instant::now();
                        let mut session = Session::start(&[]);
                        session.write(&[line.as_slice(), b"\n"].concat());
                        std::thread::sleep(std::time::Duration::from_millis(*delay));
                        session.close_stdin();
                        (started, session.finish())
                    },
                    |label, (status, stdout, stderr)| {
                        assert_eq!(status, 2, "{label}: exit code");
                        assert!(
                            stdout == expected,
                            "{label}: stdout {} bytes, expected {}",
                            stdout.len(),
                            expected.len()
                        );
                        assert!(stderr.is_empty(), "{label}: stderr {stderr:?}");
                    },
                );
            }
        }
    }
}

/// The answer of a package, computed by the library, with its line feed.
fn answer_line(package: &[u8]) -> String {
    let request = wire::Request {
        job_id: JOB_ID.to_string(),
        format: Format::Docx,
        bytes: package.to_vec(),
    };
    let result = extract::extract(
        &request,
        std::time::Instant::now() + std::time::Duration::from_secs(30),
    );
    let mut frame =
        wire::serialize_result_frame(&result, JOB_ID, Format::Docx).expect("valid frame");
    frame.push(b'\n');
    String::from_utf8(frame).expect("utf-8")
}

/// Either exit code 2 with nothing written (the receipt came before the answer started), or
/// exit code 0 with the complete answer. Nothing else: in particular never exit code 0 with
/// a partial answer.
fn classify(outcome: (i32, String, String), expected: &str, what: &str) {
    let (status, stdout, stderr) = outcome;
    assert!(stderr.is_empty(), "{what}: stderr {stderr:?}");
    assert!(
        (status == 2 && stdout.is_empty()) || (status == 0 && stdout == expected),
        "{what}: exit {status}, stdout {} bytes of {}",
        stdout.len(),
        expected.len()
    );
}

/// One run: the request line, the receipt after `delay`, then stdout to the end.
fn receipt_after(line: &[u8], delay: std::time::Duration) -> (i32, String, String) {
    let mut session = Session::start(&[]);
    session.write(&[line, b"\n"].concat());
    std::thread::sleep(delay);
    session.write(b"ACK\n");
    session.finish()
}

/// The median of five normal exchanges: how long the answer takes, and what it is.
fn normal_exchange(line: &[u8]) -> (String, std::time::Duration) {
    let mut answer = String::new();
    let mut times = Vec::new();
    for _ in 0..5 {
        let (frame, took) = one_exchange(line);
        answer = frame;
        times.push(took);
    }
    times.sort();
    (answer, times[2])
}

fn one_exchange(line: &[u8]) -> (String, std::time::Duration) {
    let mut session = Session::start(&[]);
    session.write(&[line, b"\n"].concat());
    let started = std::time::Instant::now();
    let answer = session.read_line();
    let took = started.elapsed();
    assert!(answer.ends_with('}'), "a whole frame: {answer:.40}");
    session.write(b"ACK\n");
    let (status, stdout, stderr) = session.finish();
    assert_eq!(status, 0, "stderr {stderr:?}");
    assert_eq!(stdout, format!("{answer}\n"));
    (answer, took)
}

/// A docx with one paragraph: its answer takes a few milliseconds.
fn small_docx() -> Vec<u8> {
    make_docx("<w:p><w:r><w:t>p</w:t></w:r></w:p>")
}

/// The receipt arrives at every moment around the time the answer is written: forty delays
/// spread evenly from the same instant as the request line to a little after the answer,
/// each a fixed number of times whatever the machine's speed. The outcome is always one of
/// the two allowed ones; exit code 0 never comes with a partial answer, and exit code 2
/// never comes after anything was written.
#[test]
fn the_receipt_swept_across_the_answer() {
    const DELAYS: u32 = 40;
    for (name, package, repeats) in [("small", small_docx(), 3), ("long", long_docx(), 2)] {
        let expected = answer_line(&package);
        let line = wire::serialize_request(JOB_ID, Format::Docx, &package).expect("frame");
        let (_, took) = normal_exchange(&line);
        let span = took + std::time::Duration::from_millis(4);
        for step in 0..DELAYS {
            let delay = span * step / DELAYS;
            for _ in 0..repeats {
                classify(
                    receipt_after(&line, delay),
                    &expected,
                    &format!("{name} docx, receipt after {delay:?}"),
                );
            }
        }
    }
}

/// Whether a pipe between this test and the program is too small for `answer_len` bytes: the
/// premise of the two tests that need the program to be still writing while the parent has
/// read nothing. Windows anonymous pipes take 4096 bytes. macOS gives a pipe 65536 bytes
/// whatever the page size (sixteen 4 KiB pages on Apple silicon too). Linux gives a pipe
/// sixteen pages: 65536 bytes with 4 KiB pages, but 262144 or 1048576 with 16 KiB or 64 KiB
/// pages (some ARM64 machines), more than any answer frame (131072 bytes at most), so the
/// premise cannot hold there and those two tests do not judge; the page size comes from
/// `getconf PAGESIZE`, and if it cannot be had the test fails rather than skip, since a skip
/// would then be a silent loss of the two tests. A margin of 16 KiB stays between the
/// capacity and the answer.
fn pipe_holds_less_than(answer_len: usize) -> Result<bool, String> {
    const MARGIN: usize = 16 * 1024;
    let capacity: usize = if cfg!(windows) {
        4096
    } else if cfg!(target_os = "macos") {
        65536
    } else if cfg!(target_os = "linux") {
        let output = Command::new("getconf")
            .arg("PAGESIZE")
            .output()
            .map_err(|error| format!("getconf PAGESIZE: {error}"))?;
        if !output.status.success() {
            return Err(format!(
                "getconf PAGESIZE exited with {:?}",
                output.status.code()
            ));
        }
        let page: usize = String::from_utf8_lossy(&output.stdout)
            .trim()
            .parse()
            .map_err(|error| format!("getconf PAGESIZE said {:?}: {error}", output.stdout))?;
        16 * page
    } else {
        return Err("the pipe capacity of this platform is not known".to_string());
    };
    Ok(answer_len > capacity + MARGIN)
}

/// What the two tests do with `pipe_holds_less_than`: judge when the premise holds, skip
/// with a line when the pipe really holds the whole answer, fail when the capacity is unknown.
fn pipe_premise(answer_len: usize) -> bool {
    match pipe_holds_less_than(answer_len) {
        Ok(true) => true,
        Ok(false) => {
            eprintln!(
                "skipped: the pipe can hold the whole answer ({} bytes)",
                answer_len
            );
            false
        }
        Err(why) => panic!(
            "the pipe capacity is unknown ({} byte answer): {why}; \
             the two tests that need it cannot judge here, and a skip would hide that",
            answer_len
        ),
    }
}

/// An answer larger than the pipe buffer, a parent that does not read until it has sent the
/// receipt: the program is still writing when the receipt arrives, and must finish the answer
/// before it takes the receipt.
#[test]
fn the_receipt_during_a_long_write_still_gets_the_whole_answer() {
    let package = long_docx();
    let expected = answer_line(&package);
    // Premise: the answer is larger than the pipe buffer by at least 16 KiB (65536 on a
    // 4 KiB-page Linux), so the write of this answer cannot complete while the parent reads
    // nothing and "one byte is out" really means "the program is still writing". If someone
    // shrinks the sample, this says so instead of the test quietly becoming a different one.
    assert!(
        expected.len() > 65536 + 16 * 1024,
        "larger than the pipe buffer plus a margin: {}",
        expected.len()
    );
    if !pipe_premise(expected.len()) {
        return;
    }
    let line = wire::serialize_request(JOB_ID, Format::Docx, &package).expect("frame");
    for attempt in 0..20 {
        let mut session = Session::start(&[]);
        session.write(&[line.as_slice(), b"\n"].concat());
        // The program is writing: one byte is out, and with the pipe full and nothing read
        // the write cannot have finished. No clock is involved.
        assert_eq!(
            session.read_one_byte(),
            b'{',
            "attempt {attempt}: the answer"
        );
        session.write(b"ACK\n");
        let (status, stdout, stderr) = session.finish();
        assert!(stderr.is_empty(), "attempt {attempt}: stderr {stderr:?}");
        assert_eq!(status, 0, "attempt {attempt}: exit code");
        assert_eq!(stdout, expected, "attempt {attempt}: the whole answer");
    }
}

/// The reader of stdout goes away while the answer is still being written (the answer is
/// larger than the pipe buffer and the parent has read nothing), after the receipt has
/// arrived: exit code 2 every time, before the watchdog.
///
/// What this catches reliably is a write failure that does not end the program with 2 at
/// once: a program that neither exits nor lets the watcher go is ended by the watchdog after
/// six seconds with exit code 2 as well, so a run that took six seconds or more from the
/// start is not accepted as proof (`ended_before_the_watchdog`). It does not prove that exit
/// code 0 is impossible here: in an earlier version of the program, which woke the watcher before
/// exiting, that happened once in two hundred runs, and twenty runs would rarely see it.
/// That is a property of the code (the main thread exits with 2 while holding the lock, so
/// the watcher never gets to judge its receipt), not of this test.
#[test]
fn the_answer_reader_going_away_exits_two() {
    let package = long_docx();
    // Premise as in the test above: the answer (94294 bytes) exceeds the pipe buffer by more
    // than 16 KiB, so the write is still pending when the reader goes away.
    let expected = answer_line(&package);
    assert!(
        expected.len() > 65536 + 16 * 1024,
        "larger than the pipe buffer plus a margin: {}",
        expected.len()
    );
    if !pipe_premise(expected.len()) {
        return;
    }
    let line = wire::serialize_request(JOB_ID, Format::Docx, &package).expect("frame");
    for attempt in 0..20 {
        let what = format!("attempt {attempt}");
        ended_before_the_watchdog(
            &what,
            |_| {
                let started = std::time::Instant::now();
                let mut session = Session::start(&[]);
                session.write(&[line.as_slice(), b"\n"].concat());
                // The program is writing: one byte is out, and the write cannot have
                // finished.
                assert_eq!(session.read_one_byte(), b'{', "{what}: the answer");
                session.write(b"ACK\n");
                session.close_stdout();
                (started, session.finish())
            },
            |label, (status, stdout, stderr)| {
                assert!(stderr.is_empty(), "{label}: stderr {stderr:?}");
                assert_eq!(
                    status,
                    2,
                    "{label}: exit code, stdout {} bytes",
                    stdout.len()
                );
            },
        );
    }
}

/// The receipt without its line feed, then the end of stdin: not `ACK\n`, so exit code 2
/// right after the whole answer, not six seconds later by the watchdog
/// (`ended_before_the_watchdog`).
#[test]
fn the_receipt_without_line_feed_then_end_of_stdin_exits_two_at_once() {
    let package = small_docx();
    let expected = answer_line(&package);
    let line = wire::serialize_request(JOB_ID, Format::Docx, &package).expect("frame");
    for attempt in 0..10 {
        let what = format!("attempt {attempt}");
        ended_before_the_watchdog(
            &what,
            |_| {
                let started = std::time::Instant::now();
                let mut session = Session::start(&[]);
                session.write(&[line.as_slice(), b"\n"].concat());
                assert_eq!(
                    session.read_line(),
                    expected.trim_end_matches('\n'),
                    "{what}"
                );
                session.write(b"ACK");
                session.close_stdin();
                (started, session.finish())
            },
            |label, (status, stdout, stderr)| {
                assert!(stderr.is_empty(), "{label}: stderr {stderr:?}");
                assert_eq!(status, 2, "{label}: exit code");
                assert_eq!(
                    stdout,
                    expected,
                    "{label}: the whole answer, stdout {} bytes",
                    stdout.len()
                );
            },
        );
    }
}
