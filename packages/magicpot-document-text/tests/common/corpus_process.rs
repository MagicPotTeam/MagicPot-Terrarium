//! Runs the program once for a corpus case: the request line, then — once the answer is out —
//! the receipt.

use std::io::{Read, Write};
use std::process::{Command, Stdio};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

/// Exit code and stdout (UTF-8, lossy). A run that does not end within `timeout` is killed
/// and reported with code `-1`.
pub fn run(binary: &str, request: &[u8], timeout: Duration) -> (i32, String) {
    let mut child = Command::new(binary)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .expect("spawn");
    let mut stderr = child.stderr.take().expect("stderr");
    std::thread::spawn(move || {
        let mut sink = Vec::new();
        let _ = stderr.read_to_end(&mut sink);
    });
    let mut stdout = child.stdout.take().expect("stdout");
    // What has been answered so far; the receipt waits for the answer's line feed.
    let collected = Arc::new(Mutex::new(Vec::new()));
    let collector = Arc::clone(&collected);
    std::thread::spawn(move || {
        let mut chunk = [0u8; 4096];
        loop {
            match stdout.read(&mut chunk) {
                Ok(0) => break,
                Ok(count) => collector
                    .lock()
                    .expect("stdout lock")
                    .extend_from_slice(&chunk[..count]),
                Err(_) => break,
            }
        }
    });
    let mut stdin = child.stdin.take().expect("stdin");
    let _ = stdin.write_all(request);
    let _ = stdin.write_all(b"\n");
    let _ = stdin.flush();
    let deadline = Instant::now() + timeout;
    let mut receipt_sent = false;
    let status = loop {
        match child.try_wait() {
            Ok(Some(status)) => break status.code().unwrap_or(-1),
            Ok(None) if Instant::now() > deadline => {
                let _ = child.kill();
                let _ = child.wait();
                break -1;
            }
            Ok(None) => {}
            Err(_) => break -1,
        }
        if !receipt_sent && collector_has_line(&collected) {
            let _ = stdin.write_all(b"ACK\n");
            let _ = stdin.flush();
            receipt_sent = true;
        }
        std::thread::sleep(Duration::from_millis(1));
    };
    drop(stdin);
    let bytes = collected.lock().expect("stdout lock").clone();
    (status, String::from_utf8_lossy(&bytes).into_owned())
}

fn collector_has_line(collected: &Mutex<Vec<u8>>) -> bool {
    collected.lock().expect("stdout lock").contains(&b'\n')
}
