//! Spawning the real program and talking to it with frames, for the integration
//! tests. Every test gets its own folder under the system temp directory.
#![allow(dead_code)]

use std::io::{BufReader, Read, Write};
use std::process::{Child, ChildStdin, ChildStdout, Command, Stdio};
use std::sync::mpsc::{self, Receiver};
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::{Duration, Instant};

use serde_json::{json, Value};

pub enum Event {
    Frame(Value),
    /// The program's stdout ended: it exited, or nothing more will come.
    Eof,
}

pub struct Host {
    child: Child,
    stdin: Option<ChildStdin>,
    events: Receiver<Event>,
    stderr: Arc<Mutex<Vec<u8>>>,
}

impl Host {
    pub fn exe() -> &'static str {
        env!("CARGO_BIN_EXE_magicpot-host")
    }

    pub fn start() -> Host {
        Host::start_with(&[])
    }

    pub fn start_with(args: &[&str]) -> Host {
        let child = Command::new(Host::exe())
            .args(args)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .expect("the program starts");
        Host::with_child(child, true)
    }

    /// The program with its stdout pipe left to the caller, who decides where it
    /// leads; no frame is read from it by the wrapper.
    pub fn start_handing_out_stdout() -> (Host, ChildStdout) {
        let mut child = Command::new(Host::exe())
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .expect("the program starts");
        let stdout = child.stdout.take().expect("the pipe");
        (Host::with_child(child, false), stdout)
    }

    fn with_child(mut child: Child, read_frames: bool) -> Host {
        let stdin = child.stdin.take();
        let (tx, rx) = mpsc::channel();
        if let (true, Some(stdout)) = (read_frames, child.stdout.take()) {
            thread::spawn(move || {
                let mut reader = BufReader::new(stdout);
                loop {
                    let mut header = [0u8; 4];
                    let mut got = 0;
                    while got < 4 {
                        match reader.read(&mut header[got..]) {
                            Ok(0) | Err(_) => {
                                let _ = tx.send(Event::Eof);
                                return;
                            }
                            Ok(count) => got += count,
                        }
                    }
                    let length = u32::from_le_bytes(header) as usize;
                    let mut body = vec![0u8; length];
                    if reader.read_exact(&mut body).is_err() {
                        let _ = tx.send(Event::Eof);
                        return;
                    }
                    let frame = serde_json::from_slice(&body).expect("a frame is JSON");
                    if tx.send(Event::Frame(frame)).is_err() {
                        return;
                    }
                }
            });
        }
        let stderr = Arc::new(Mutex::new(Vec::new()));
        if let Some(pipe) = child.stderr.take() {
            let sink = Arc::clone(&stderr);
            thread::spawn(move || {
                let mut pipe = pipe;
                let mut buffer = [0u8; 4096];
                loop {
                    match pipe.read(&mut buffer) {
                        Ok(0) | Err(_) => return,
                        Ok(count) => sink.lock().unwrap().extend_from_slice(&buffer[..count]),
                    }
                }
            });
        }
        Host {
            child,
            stdin,
            events: rx,
            stderr,
        }
    }

    pub fn send(&mut self, frame: &Value) {
        let body = serde_json::to_vec(frame).expect("a frame is JSON");
        self.send_raw(
            &u32::try_from(body.len())
                .expect("a frame under the limit")
                .to_le_bytes(),
        );
        self.send_raw(&body);
    }

    pub fn send_raw(&mut self, bytes: &[u8]) {
        self.stdin
            .as_mut()
            .expect("stdin is open")
            .write_all(bytes)
            .expect("the program reads");
    }

    /// Writes what the program still takes; a program that went away is fine.
    pub fn send_raw_best_effort(&mut self, bytes: &[u8]) {
        if let Some(stdin) = self.stdin.as_mut() {
            let _ = stdin.write_all(bytes);
        }
    }

    pub fn request(&mut self, id: u64, method: &str, params: Value) {
        self.send(&json!({ "t": "req", "id": id, "method": method, "params": params }));
    }

    pub fn ping(&mut self, id: u64) {
        self.send(&json!({ "t": "ping", "id": id }));
    }

    /// Closes the program's stdin: the end of its input.
    pub fn close_stdin(&mut self) {
        self.stdin = None;
    }

    /// The next frame, or `None` when nothing came in time or the output ended.
    pub fn next(&self, timeout: Duration) -> Option<Value> {
        match self.events.recv_timeout(timeout) {
            Ok(Event::Frame(frame)) => Some(frame),
            Ok(Event::Eof) | Err(_) => None,
        }
    }

    /// The next frame, which must be the one kind asked for; its `value` or
    /// `error` is returned with the id.
    pub fn take(&self, timeout: Duration, kind: &str) -> (u64, Value) {
        let frame = self
            .next(timeout)
            .unwrap_or_else(|| panic!("no {kind} frame in time"));
        assert_eq!(frame["t"], kind, "frame: {frame}");
        let id = frame["id"].as_u64().expect("id");
        (
            id,
            frame
                .get("value")
                .or_else(|| frame.get("error"))
                .cloned()
                .unwrap_or(Value::Null),
        )
    }

    /// The parts of a request in order, then its done or error frame. Returns
    /// the parts, the kind of the last frame and its value.
    pub fn take_parts(&self, timeout: Duration, id: u64) -> (Vec<Value>, &'static str, Value) {
        let mut parts = Vec::new();
        loop {
            let frame = self
                .next(timeout)
                .unwrap_or_else(|| panic!("no frame for request {id} in time"));
            assert_eq!(frame["id"].as_u64(), Some(id), "frame: {frame}");
            match frame["t"].as_str().expect("t") {
                "part" => parts.push(frame["value"].clone()),
                kind => {
                    let kind: &'static str = match kind {
                        "done" => "done",
                        "error" => "error",
                        other => panic!("unexpected frame type {other}: {frame}"),
                    };
                    let value = frame
                        .get("value")
                        .or_else(|| frame.get("error"))
                        .cloned()
                        .unwrap_or(Value::Null);
                    return (parts, kind, value);
                }
            }
        }
    }

    /// The hello. The application gives it ten seconds; the tests run on a
    /// machine that may be busy with other work, so they wait a minute.
    pub fn expect_hello(&self) {
        let frame = self.next(Duration::from_secs(60)).expect("the hello");
        assert_eq!(frame["t"], "hello");
        assert_eq!(frame["protocol"], "magicpot-host/v1");
        let methods: Vec<&str> = frame["methods"]
            .as_array()
            .unwrap()
            .iter()
            .map(|m| m.as_str().unwrap())
            .collect();
        assert_eq!(methods, magicpot_host::METHODS);
        assert!(
            methods.windows(2).all(|pair| pair[0] < pair[1]),
            "methods are sorted"
        );
    }

    /// Waits for the program to end, killing it at the end of the wait. The exit
    /// code, or `None` when it had to be killed.
    pub fn wait(&mut self, timeout: Duration) -> Option<i32> {
        let deadline = Instant::now() + timeout;
        loop {
            match self.child.try_wait() {
                Ok(Some(status)) => return status.code(),
                Ok(None) if Instant::now() >= deadline => {
                    let _ = self.child.kill();
                    let _ = self.child.wait();
                    return None;
                }
                Ok(None) => thread::sleep(Duration::from_millis(10)),
                Err(_) => return None,
            }
        }
    }

    /// Waits for the end and returns the exit code; the program must have written
    /// nothing to stderr.
    pub fn end(&mut self) -> i32 {
        self.end_within(Duration::from_secs(30))
    }

    /// The same with a longer limit, for a program still writing thousands of
    /// files on a machine that may be busy with other work.
    pub fn end_within(&mut self, limit: Duration) -> i32 {
        let code = self.wait(limit).expect("the program ended by itself");
        assert!(
            self.stderr.lock().unwrap().is_empty(),
            "stderr: {:?}",
            String::from_utf8_lossy(&self.stderr.lock().unwrap())
        );
        code
    }

    pub fn is_running(&mut self) -> bool {
        matches!(self.child.try_wait(), Ok(None))
    }

    pub fn stderr_is_empty(&self) -> bool {
        self.stderr.lock().unwrap().is_empty()
    }

    /// The working set of the program in bytes, as the system counts it.
    pub fn working_set(&self) -> u64 {
        use std::ffi::c_void;
        use std::os::windows::io::AsRawHandle;
        #[repr(C)]
        struct MemoryCounters {
            cb: u32,
            page_fault_count: u32,
            peak_working_set_size: usize,
            working_set_size: usize,
            quota_peak_paged_pool_usage: usize,
            quota_paged_pool_usage: usize,
            quota_peak_non_paged_pool_usage: usize,
            quota_non_paged_pool_usage: usize,
            pagefile_usage: usize,
            peak_pagefile_usage: usize,
        }
        #[link(name = "kernel32")]
        extern "system" {
            fn K32GetProcessMemoryInfo(
                process: *mut c_void,
                counters: *mut MemoryCounters,
                size: u32,
            ) -> i32;
        }
        let mut counters: MemoryCounters = unsafe { std::mem::zeroed() };
        counters.cb = std::mem::size_of::<MemoryCounters>() as u32;
        let asked = unsafe {
            K32GetProcessMemoryInfo(self.child.as_raw_handle(), &mut counters, counters.cb)
        };
        assert_ne!(asked, 0, "the working set can be read");
        counters.working_set_size as u64
    }

    /// Sends `count` pings numbered from `first` on, a batch written at a time,
    /// and takes as many pongs in order. The number after the last one.
    pub fn ping_many(&mut self, first: u64, count: u64, timeout: Duration) -> u64 {
        const BATCH: u64 = 1_000;
        let mut id = first;
        for _ in 0..count / BATCH {
            let mut bytes = Vec::new();
            for _ in 0..BATCH {
                let body = format!(r#"{{"t":"ping","id":{id}}}"#);
                bytes.extend_from_slice(&u32::try_from(body.len()).unwrap().to_le_bytes());
                bytes.extend_from_slice(body.as_bytes());
                id += 1;
            }
            self.send_raw(&bytes);
            for expected in id - BATCH..id {
                let (pong, _) = self.take(timeout, "pong");
                assert_eq!(pong, expected, "the pongs come back in order");
            }
        }
        id
    }
}

impl Drop for Host {
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

/// Runs a program to its end and returns what it printed. One still running at
/// the limit is killed and the test fails: nothing waits for a program without an
/// end in sight.
pub fn run_bounded(mut command: Command, limit: Duration) -> std::process::Output {
    let program = command.get_program().to_string_lossy().into_owned();
    command
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    let mut child = command
        .spawn()
        .unwrap_or_else(|error| panic!("{program} starts: {error}"));
    let drain = |pipe: Box<dyn Read + Send>| {
        thread::spawn(move || {
            let mut pipe = pipe;
            let mut bytes = Vec::new();
            let _ = pipe.read_to_end(&mut bytes);
            bytes
        })
    };
    let stdout = drain(Box::new(child.stdout.take().expect("the pipe")));
    let stderr = drain(Box::new(child.stderr.take().expect("the pipe")));
    let status = wait_bounded(&mut child, limit, &program);
    std::process::Output {
        status,
        stdout: stdout.join().unwrap(),
        stderr: stderr.join().unwrap(),
    }
}

/// Waits for a program already started; one still running at the limit is killed
/// and the test fails.
pub fn wait_bounded(child: &mut Child, limit: Duration, what: &str) -> std::process::ExitStatus {
    let deadline = Instant::now() + limit;
    loop {
        match child.try_wait() {
            Ok(Some(status)) => return status,
            Ok(None) if Instant::now() >= deadline => {
                let _ = child.kill();
                let _ = child.wait();
                panic!("{what} did not end in {limit:?}");
            }
            Ok(None) => thread::sleep(Duration::from_millis(10)),
            Err(error) => panic!("waiting for {what}: {error}"),
        }
    }
}

/// A fresh, empty folder under the temp directory, removed when dropped.
pub struct TempDir {
    pub path: String,
}

impl TempDir {
    pub fn new(label: &str) -> TempDir {
        static COUNTER: AtomicU64 = AtomicU64::new(0);
        let unique = format!(
            "magicpot-host-test-{}-{}-{}",
            std::process::id(),
            COUNTER.fetch_add(1, Ordering::SeqCst),
            label
        );
        let path = std::env::temp_dir().join(unique);
        assert!(!path.exists());
        std::fs::create_dir_all(&path).expect("the temp folder is made");
        TempDir {
            path: path.to_string_lossy().into_owned(),
        }
    }

    /// A folder under this one, made on demand.
    pub fn sub(&self, name: &str) -> String {
        let path = format!("{}\\{name}", self.path);
        std::fs::create_dir_all(&path).expect("the sub folder is made");
        path
    }

    pub fn file(&self, relative: &str, contents: &str) -> String {
        let path = format!("{}\\{relative}", self.path);
        if let Some(parent) = std::path::Path::new(&path).parent() {
            std::fs::create_dir_all(parent).expect("the folder is made");
        }
        std::fs::write(&path, contents).expect("the file is written");
        path
    }

    pub fn read(&self, relative: &str) -> String {
        std::fs::read_to_string(format!("{}\\{relative}", self.path)).expect("the file is read")
    }

    pub fn exists(&self, relative: &str) -> bool {
        std::path::Path::new(&format!("{}\\{relative}", self.path)).exists()
    }

    /// Every path under the folder, relative, sorted, with each file's bytes.
    pub fn tree(&self) -> Vec<(String, Option<Vec<u8>>)> {
        let mut out = Vec::new();
        fn walk(
            base: &std::path::Path,
            dir: &std::path::Path,
            out: &mut Vec<(String, Option<Vec<u8>>)>,
        ) {
            let mut entries: Vec<_> = std::fs::read_dir(dir)
                .unwrap()
                .map(|e| e.unwrap().path())
                .collect();
            entries.sort();
            for entry in entries {
                let relative = entry
                    .strip_prefix(base)
                    .unwrap()
                    .to_string_lossy()
                    .replace('\\', "/");
                if entry.is_dir() {
                    out.push((relative, None));
                    walk(base, &entry, out);
                } else {
                    out.push((relative, Some(std::fs::read(&entry).unwrap())));
                }
            }
        }
        walk(
            std::path::Path::new(&self.path),
            std::path::Path::new(&self.path),
            &mut out,
        );
        out
    }
}

impl Drop for TempDir {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.path);
    }
}

use std::sync::atomic::{AtomicU64, Ordering};

/// The error of a frame as (kind, code, syscall, path, message) for comparisons.
pub fn error_parts(error: &Value) -> (String, String, String, String, String) {
    (
        error["kind"].as_str().unwrap_or("").to_string(),
        error["code"].as_str().unwrap_or("").to_string(),
        error["syscall"].as_str().unwrap_or("").to_string(),
        error["path"].as_str().unwrap_or("").to_string(),
        error["message"].as_str().unwrap_or("").to_string(),
    )
}
