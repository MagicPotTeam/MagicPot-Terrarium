//! The process: hello, ping, the four ways of ending, and the order of answers.

mod common;

use std::thread;
use std::time::{Duration, Instant};

use common::{error_parts, Host, TempDir};
use serde_json::{json, Value};

fn many_files(count: usize, size: usize) -> Value {
    let text = "x".repeat(size);
    (0..count).map(|index| json!({ "category": "c", "skillName": format!("skill{index}"), "id": format!("id{index}"), "text": text })).collect()
}

/// A request that writes `count` skill files into the category `c`.
fn batch(dir: &TempDir, count: usize) -> Value {
    json!({ "dir": dir.path, "legacyDirs": [], "skills": many_files(count, 16), "categories": [], "categoriesText": "[]" })
}

/// How many of the files of `batch` are on disk.
fn written(dir: &TempDir) -> usize {
    std::fs::read_dir(format!("{}\\c", dir.path))
        .map(|entries| entries.count())
        .unwrap_or(0)
}

/// Waits until `condition` holds; the test fails if it does not within `limit`.
fn wait_until(limit: Duration, what: &str, condition: impl Fn() -> bool) {
    let deadline = Instant::now() + limit;
    while !condition() {
        assert!(Instant::now() < deadline, "{what} did not happen in time");
        thread::sleep(Duration::from_millis(2));
    }
}

#[test]
fn hello_is_first_and_the_program_stays_until_input_ends() {
    let mut host = Host::start();
    host.expect_hello();
    assert!(
        host.next(Duration::from_millis(300)).is_none(),
        "nothing else comes unasked"
    );
    assert!(host.is_running());
    host.close_stdin();
    assert_eq!(host.end(), 0);
}

#[test]
fn arguments_end_the_program_with_2() {
    let mut host = Host::start_with(&["--anything"]);
    assert_eq!(host.end(), 2);
    let mut host = Host::start_with(&["a", "b"]);
    assert_eq!(host.end(), 2);
}

#[test]
fn ping_is_answered_with_the_same_id() {
    let mut host = Host::start();
    host.expect_hello();
    // From 1 up to the largest number the protocol has.
    host.ping(1);
    host.ping(9_007_199_254_740_991);
    let (first, _) = host.take(Duration::from_secs(5), "pong");
    let (second, _) = host.take(Duration::from_secs(5), "pong");
    assert_eq!((first, second), (1, 9_007_199_254_740_991));
    host.close_stdin();
    assert_eq!(host.end(), 0);
}

#[test]
fn ping_is_answered_while_a_service_is_busy() {
    let dir = TempDir::new("busy");
    let mut host = Host::start();
    host.expect_hello();
    host.request(1, "customSkill.batchSave", json!({ "dir": dir.path, "legacyDirs": [], "skills": many_files(3000, 64), "categories": [], "categoriesText": "[]" }));
    let started = Instant::now();
    host.ping(2);
    let (pong_at, pong) = (Instant::now(), host.take(Duration::from_secs(10), "pong"));
    let (done_id, done) = host.take(Duration::from_secs(60), "done");
    let finished = Instant::now();
    assert_eq!(pong.0, 2);
    assert_eq!((done_id, done), (1, json!({})));
    assert!(pong_at < finished, "the pong came before the work was done");
    assert!(
        finished.duration_since(started) > Duration::from_millis(50),
        "the work took a while, so the pong really overtook it"
    );
    assert!(dir.exists("c/skill2999.skill.json"));
    host.close_stdin();
    assert_eq!(host.end(), 0);
}

#[test]
fn end_of_input_lets_taken_requests_finish() {
    let dir = TempDir::new("drain");
    let mut host = Host::start();
    host.expect_hello();
    // The request is in the pipe ahead of the end of the input, so it is taken
    // in; the write must be over well within the five seconds the program gives
    // itself, even on a busy machine.
    host.request(1, "customSkill.batchSave", batch(&dir, 400));
    host.close_stdin();
    let (id, value) = host.take(Duration::from_secs(60), "done");
    assert_eq!((id, value), (1, json!({})));
    assert_eq!(host.end(), 0);
    assert_eq!(written(&dir), 400);
}

#[test]
fn end_of_input_inside_a_frame_is_2() {
    let mut host = Host::start();
    host.expect_hello();
    host.send_raw(&[7, 0]);
    host.close_stdin();
    assert_eq!(host.end(), 2);

    let mut host = Host::start();
    host.expect_hello();
    host.send_raw(&4u32.to_le_bytes());
    host.send_raw(b"{}");
    host.close_stdin();
    assert_eq!(host.end(), 2);
}

#[test]
fn bad_frames_end_the_program_with_2() {
    let bad_frames: Vec<Vec<u8>> = vec![
        // A length of 0, and one over the limit.
        0u32.to_le_bytes().to_vec(),
        u32::MAX.to_le_bytes().to_vec(),
        (magicpot_host::frame::FRAME_MAX as u32 + 1)
            .to_le_bytes()
            .to_vec(),
        // Not JSON, not an object, not UTF-8, a lone surrogate escape.
        b"nonsense".to_vec(),
        b"[1,2]".to_vec(),
        vec![0xff, 0xfe],
        b"{\"t\":\"ping\",\"id\":1,\"x\":\"\\ud800\"}".to_vec(),
        // No type, an unknown type, no id, ids out of range or not integers.
        br#"{"id":1}"#.to_vec(),
        br#"{"t":"pong","id":1}"#.to_vec(),
        br#"{"t":"ping"}"#.to_vec(),
        br#"{"t":"ping","id":0}"#.to_vec(),
        br#"{"t":"ping","id":-1}"#.to_vec(),
        br#"{"t":"ping","id":9007199254740992}"#.to_vec(),
        br#"{"t":"ping","id":1.0}"#.to_vec(),
        br#"{"t":"ping","id":"1"}"#.to_vec(),
        br#"{"t":"ping","id":null}"#.to_vec(),
        // A request without a method or without params is bad, with a bad one is not.
        br#"{"t":"req","id":1}"#.to_vec(),
        br#"{"t":"req","id":1,"method":"x"}"#.to_vec(),
        // Trailing bytes after the JSON.
        b"{}{}".to_vec(),
    ];
    for (index, body) in bad_frames.iter().enumerate() {
        let mut host = Host::start();
        host.expect_hello();
        let mut wire = (body.len() as u32).to_le_bytes().to_vec();
        wire.extend_from_slice(body);
        host.send_raw(&wire);
        let code = host
            .wait(Duration::from_secs(10))
            .unwrap_or_else(|| panic!("bad frame #{index} did not end the program"));
        assert_eq!(
            code,
            2,
            "bad frame #{index}: {:?}",
            String::from_utf8_lossy(body)
        );
        assert!(host.stderr_is_empty());
    }
}

/// The application numbers its frames as it writes them: one sent again, or one
/// out of order, is a frame it did not mean to send.
#[test]
fn an_id_not_past_the_last_one_is_a_bad_frame() {
    for (first, second, third) in [
        (1, 2, 2),
        (1, 2, 1),
        (5, 9, 3),
        (
            9_007_199_254_740_990,
            9_007_199_254_740_991,
            9_007_199_254_740_991,
        ),
    ] {
        let mut host = Host::start();
        host.expect_hello();
        host.ping(first);
        host.ping(second);
        let (_, _) = host.take(Duration::from_secs(5), "pong");
        let (_, _) = host.take(Duration::from_secs(5), "pong");
        host.ping(third);
        assert_eq!(host.end(), 2, "after {first}, {second} came {third}");
    }
}

/// The process stays as long as the application runs, so nothing may pile up per
/// frame: after a million pings its working set is as it was, within a few MB.
#[test]
fn a_million_pings_do_not_grow_the_process() {
    let mut host = Host::start();
    host.expect_hello();
    // Let the allocator and the buffers settle before measuring.
    let next = host.ping_many(1, 10_000, Duration::from_secs(60));
    let before = host.working_set();
    let started = Instant::now();
    host.ping_many(next, 1_000_000, Duration::from_secs(60));
    let after = host.working_set();
    let grew = after.abs_diff(before);
    eprintln!(
        "working set {before} -> {after} bytes in {:?}, grew {grew}",
        started.elapsed()
    );
    const A_FEW_MB: u64 = 4 * 1024 * 1024;
    assert!(
        after <= before + A_FEW_MB,
        "the working set grew by {grew} bytes"
    );
    host.close_stdin();
    assert_eq!(host.end(), 0);
}

#[test]
fn a_bad_frame_still_lets_taken_requests_finish() {
    let dir = TempDir::new("bad-after-work");
    let mut host = Host::start();
    host.expect_hello();
    host.request(1, "customSkill.batchSave", batch(&dir, 400));
    host.send_raw(b"garbage");
    let (id, value) = host.take(Duration::from_secs(60), "done");
    assert_eq!((id, value), (1, json!({})));
    assert_eq!(host.end(), 2);
    assert!(dir.exists("c/skill399.skill.json"));
}

/// The application's side of the output goes away while a write is still going
/// on: the write is finished all the same, and with nothing left to do the
/// program ends with 0, though the end of its input never comes.
#[test]
fn closed_output_still_finishes_the_write_in_progress() {
    // Over in a fifth of a second on a quiet machine: far inside the five
    // seconds the program gives itself once its output is gone.
    const COUNT: usize = 400;
    let dir = TempDir::new("closed-output");
    let (mut host, output) = Host::start_handing_out_stdout();
    host.request(1, "customSkill.batchSave", batch(&dir, COUNT));
    wait_until(Duration::from_secs(60), "the write began", || {
        written(&dir) > 0
    });
    // The only reader of the output is gone; the program sees it at its next
    // write, which is the answer to the ping — while the request still runs.
    drop(output);
    assert!(host.is_running());
    host.ping(2);
    assert!(
        COUNT - written(&dir) >= COUNT / 2,
        "the write was still going on when the output went away"
    );
    assert_eq!(host.end_within(Duration::from_secs(60)), 0);
    assert_eq!(written(&dir), COUNT);
}

#[test]
fn requests_of_one_service_run_in_order_and_others_do_not_wait() {
    let dir = TempDir::new("order");
    dir.file("a.target.json", "{\"id\":\"a\"}");
    dir.file("b.target-history.json", "{}");
    let mut host = Host::start();
    host.expect_hello();
    // A slow write, then a read of the same service behind it, then a read of another service.
    host.request(1, "customSkill.batchSave", json!({ "dir": dir.sub("skills"), "legacyDirs": [], "skills": many_files(2000, 32), "categories": [], "categoriesText": "[]" }));
    host.request(
        2,
        "customSkill.list",
        json!({ "dir": format!("{}\\skills", dir.path), "legacyDirs": [] }),
    );
    host.request(
        3,
        "targetScheme.list",
        json!({ "dir": dir.path, "legacyDirs": [], "stage": ".magicpot-1-1-1" }),
    );
    let (third_parts, third_kind, _) = host.take_parts(Duration::from_secs(10), 3);
    assert_eq!(
        third_kind, "done",
        "targetScheme does not wait for customSkill"
    );
    assert_eq!(third_parts.len(), 1);
    let (first, _) = host.take(Duration::from_secs(60), "done");
    assert_eq!(first, 1);
    // customSkill.list comes after the batch, which wrote all its files: the list sees them.
    let (parts, kind, value) = host.take_parts(Duration::from_secs(60), 2);
    assert_eq!(kind, "done");
    assert_eq!(parts.len(), 2000);
    assert_eq!(value["categories"], "[]");
    host.close_stdin();
    assert_eq!(host.end(), 0);
}

#[test]
fn bad_requests_are_answered_and_the_program_goes_on() {
    let mut host = Host::start();
    host.expect_hello();
    let bad = [
        json!({ "t": "req", "id": 1, "method": "nope", "params": {} }),
        json!({ "t": "req", "id": 2, "method": 5, "params": {} }),
        json!({ "t": "req", "id": 3, "method": "qapp.get", "params": [] }),
        json!({ "t": "req", "id": 4, "method": "qapp.get", "params": { "storage": {} } }),
        json!({ "t": "req", "id": 5, "method": "targetScheme.list", "params": { "dir": "relative", "legacyDirs": [] } }),
        json!({ "t": "req", "id": 6, "method": "targetScheme.list", "params": { "dir": "C:\\a", "legacyDirs": [{ "path": "C:\\b", "removeSource": 1 }] } }),
        json!({ "t": "req", "id": 7, "method": "qapp.get", "params": { "storage": { "builtinDir": "C:\\a", "writableDir": "C:\\b" }, "stage": ".magicpot-1-1-1", "key": "../x" } }),
    ];
    for frame in &bad {
        host.send(frame);
    }
    let mut messages = Vec::new();
    for id in 1..=7u64 {
        let (got, error) = host.take(Duration::from_secs(5), "error");
        assert_eq!(got, id);
        assert_eq!(error_parts(&error).0, "bad-request");
        messages.push(error_parts(&error).4);
    }
    assert!(messages[0].contains("Unknown method"), "{messages:?}");
    assert!(messages[1].contains("method"), "{messages:?}");
    assert!(messages[2].contains("params"), "{messages:?}");
    assert!(messages[3].contains("builtinDir"), "{messages:?}");
    assert!(messages[4].contains("absolute"), "{messages:?}");
    assert!(messages[5].contains("removeSource"), "{messages:?}");
    assert!(messages[6].contains("key"), "{messages:?}");
    host.ping(8);
    let (_, _) = host.take(Duration::from_secs(5), "pong");
    host.close_stdin();
    assert_eq!(host.end(), 0);
}

#[test]
fn a_part_too_large_ends_only_the_request() {
    let dir = TempDir::new("too-large");
    let big = "y".repeat(magicpot_host::frame::FRAME_MAX + 1);
    std::fs::write(format!("{}\\big.target.json", dir.path), &big).unwrap();
    std::fs::write(format!("{}\\small.target.json", dir.path), "{}").unwrap();
    let mut host = Host::start();
    host.expect_hello();
    host.request(
        1,
        "targetScheme.list",
        json!({ "dir": dir.path, "legacyDirs": [], "stage": ".magicpot-1-1-1" }),
    );
    let (id, error) = host.take(Duration::from_secs(60), "error");
    assert_eq!(id, 1);
    assert_eq!(error, json!({ "kind": "too-large" }));
    // The request is over; the program is not.
    host.ping(2);
    let (_, _) = host.take(Duration::from_secs(5), "pong");
    host.close_stdin();
    assert_eq!(host.end(), 0);
}

#[test]
fn a_request_too_large_to_answer_ends_with_too_large_and_the_disk_unchanged() {
    // The done value of a write is small; only read methods can be too large. A
    // request whose own frame is over the limit is a bad frame.
    let mut host = Host::start();
    host.expect_hello();
    let huge = "z".repeat(magicpot_host::frame::FRAME_MAX + 10);
    let body = serde_json::to_vec(&json!({ "t": "req", "id": 1, "method": "targetHistory.save", "params": { "dir": "C:\\nowhere", "id": "x", "text": huge } })).unwrap();
    assert!(body.len() > magicpot_host::frame::FRAME_MAX);
    host.send_raw_best_effort(&u32::try_from(body.len()).unwrap().to_le_bytes());
    host.send_raw_best_effort(&body);
    assert_eq!(host.end(), 2);
}

/// How many skill files make a batch that outlasts the drain on this machine: a
/// small batch is timed, and the answer is half a minute of the same work, six
/// times the drain.
fn skills_outlasting_the_drain() -> usize {
    const PROBE: usize = 5_000;
    let dir = TempDir::new("drain-probe");
    let mut host = Host::start();
    host.expect_hello();
    let started = Instant::now();
    host.send(&json!({ "t": "req", "id": 1, "method": "customSkill.batchSave", "params": { "dir": dir.path, "legacyDirs": [], "skills": many_files(PROBE, 2), "categories": ["c"], "categoriesText": "[\"c\"]" } }));
    let (_, _) = host.take(Duration::from_secs(300), "done");
    let per_skill = (started.elapsed().as_nanos() / PROBE as u128).max(1);
    host.close_stdin();
    assert_eq!(host.end(), 0);
    (30_000_000_000 / per_skill).clamp(20_000, 400_000) as usize
}

/// Five seconds after the input ends, work still going on is left as it is and
/// the process exits with 4.
#[test]
fn work_still_running_five_seconds_after_the_input_ends_ends_with_4() {
    let count = skills_outlasting_the_drain();
    let dir = TempDir::new("drain-timeout");
    let mut host = Host::start();
    host.expect_hello();
    host.send(&json!({ "t": "req", "id": 1, "method": "customSkill.batchSave", "params": { "dir": dir.path, "legacyDirs": [], "skills": many_files(count, 2), "categories": ["c"], "categoriesText": "[\"c\"]" } }));
    host.close_stdin();
    let started = Instant::now();
    assert_eq!(host.end(), 4);
    let taken = started.elapsed();
    assert!(taken >= Duration::from_secs(5), "ended after {taken:?}");
    assert!(taken < Duration::from_secs(20), "ended after {taken:?}");
    // Cut short: the batch was far from over.
    assert!(std::fs::read_dir(dir.sub("c"))
        .map(|entries| entries.count() < count)
        .unwrap_or(true));
}
