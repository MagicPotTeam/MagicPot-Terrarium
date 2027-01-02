//! The process as the application sees it: a reader on stdin, the threads of
//! every service answering in the background, and a writer that puts whole frames
//! on stdout in one piece. End of input ends the process once the requests taken
//! in are done; a bad frame ends it at once; whatever happens, no frame is ever
//! half-written.

use std::io::{Read, Write};
use std::sync::mpsc::{channel, Receiver, Sender};
use std::sync::{Arc, Condvar, Mutex, PoisonError};
use std::thread;
use std::time::{Duration, Instant};

use serde::Serialize;
use serde_json::Value;

use crate::frame::{self, BadFrame, Frame, Kind, ReadOutcome};
use crate::{figplugin, fsx, qapp, skill, target, METHODS, PROTOCOL, VERSION};

/// How long requests already taken in may take after the input ended.
pub const DRAIN_TIMEOUT: Duration = Duration::from_secs(5);

pub const EXIT_OK: i32 = 0;
pub const EXIT_BAD_FRAME: i32 = 2;
pub const EXIT_DRAIN_TIMEOUT: i32 = 4;

const READER_STACK: usize = 4 * 1024 * 1024;
const WORKER_STACK: usize = 16 * 1024 * 1024;

/// What went wrong with a request, in the shape the application rebuilds its own
/// errors from. `io` carries Node's fields, `too-large` is the host's own limit.
#[derive(Debug, Clone, Serialize)]
#[serde(tag = "kind", rename_all = "kebab-case")]
pub enum Detail {
    Io {
        code: String,
        syscall: String,
        path: String,
        #[serde(skip_serializing_if = "Option::is_none")]
        dest: Option<String>,
    },
    Message {
        message: String,
    },
    /// The same for an error the legacy code threw with more than a text; the
    /// fields it did not have are not written.
    Thrown {
        message: String,
        #[serde(skip_serializing_if = "Option::is_none")]
        name: Option<String>,
        #[serde(skip_serializing_if = "Option::is_none")]
        code: Option<String>,
        #[serde(skip_serializing_if = "Option::is_none")]
        errno: Option<i32>,
    },
    Unsupported {
        message: String,
    },
    TooLarge,
    BadRequest {
        message: String,
    },
}

impl From<fsx::IoError> for Detail {
    fn from(error: fsx::IoError) -> Detail {
        Detail::Io {
            code: error.code.to_string(),
            syscall: error.syscall.to_string(),
            path: error.path,
            dest: error.dest,
        }
    }
}

/// The services; a request goes to the queue of its own one.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Service {
    TargetScheme,
    TargetHistory,
    CustomSkill,
    Qapp,
    FigpluginRead,
}

/// Every service with the number of its threads. Adding a service is the enum,
/// a line here and the arm in `prepare_job`, nothing else. One thread keeps the
/// requests of a service in order, each finished before the next one starts;
/// several share the queue, so that a slow request does not hold up the ones
/// behind it.
const SERVICES: &[(Service, usize)] = &[
    (Service::TargetScheme, 1),
    (Service::TargetHistory, 1),
    (Service::CustomSkill, 1),
    (Service::Qapp, 1),
    (Service::FigpluginRead, 4),
];

/// A request taken in: which worker it is for, the id its frames carry, and the
/// closure that does the work.
type Body = Box<dyn FnOnce(&mut Sink) -> Result<Value, Detail> + Send>;

pub struct Job {
    service: Service,
    id: u64,
    body: Body,
}

/// An answer channel for one request, owned by its worker. `part` may be called
/// any number of times; `done` once, or `error` instead. A part that would not
/// fit is refused, the request ends with `too-large`, and nothing more is written
/// for that request.
pub struct Sink<'a> {
    writer: &'a Writer,
    id: u64,
    failed: Option<Detail>,
}

impl Sink<'_> {
    /// A middle frame; the id is set by the host.
    pub fn part(&mut self, value: Value) -> Result<(), Detail> {
        self.send(Frame::Part { id: self.id, value })
    }

    /// The end of a successful request; the id is set by the host.
    pub fn done(&mut self, value: Value) -> Result<(), Detail> {
        self.send(Frame::Done { id: self.id, value })
    }

    fn send(&mut self, frame: Frame) -> Result<(), Detail> {
        if let Some(failure) = &self.failed {
            return Err(failure.clone());
        }
        match frame::encode(&frame) {
            Ok(wire) if self.writer.write(&wire) => Ok(()),
            Ok(_) => Err(self.fail(Detail::TooLarge, None)),
            Err(frame::TooLarge) => Err(self.fail(Detail::TooLarge, Some(Detail::TooLarge))),
        }
    }

    /// The end of a failed request. Whether it goes out does not matter to the
    /// caller: the output is gone or it is not.
    pub fn error(&mut self, detail: Detail) {
        if self.failed.is_some() {
            return;
        }
        self.writer.write(
            &frame::encode(&Frame::Error {
                id: self.id,
                error: detail,
            })
            .expect("a small frame"),
        );
    }

    /// Remembers that the request failed, tells the application if asked to, and
    /// hands the failure back for the caller to stop with.
    fn fail(&mut self, failure: Detail, announce: Option<Detail>) -> Detail {
        self.failed = Some(failure.clone());
        if let Some(announce) = announce {
            self.writer.write(
                &frame::encode(&Frame::Error {
                    id: self.id,
                    error: announce,
                })
                .expect("a small frame"),
            );
        }
        failure
    }
}

/// stdout as one writer behind a lock: frames go out whole and in the order the
/// lock is taken. A failed write means the application is gone.
pub struct Writer {
    output: Mutex<Box<dyn Write + Send>>,
    shared: Arc<Shared>,
}

impl Writer {
    pub(crate) fn new(output: Box<dyn Write + Send>, shared: Arc<Shared>) -> Writer {
        Writer {
            output: Mutex::new(output),
            shared,
        }
    }

    pub fn write(&self, wire: &[u8]) -> bool {
        let mut output = match self.output.lock() {
            Ok(output) => output,
            Err(_) => return false,
        };
        let ok = output.write_all(wire).and_then(|_| output.flush()).is_ok();
        if !ok {
            self.shared.close(CloseReason::OutputClosed);
        }
        ok
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum CloseReason {
    Eof,
    BadFrame,
    OutputClosed,
}

impl CloseReason {
    fn exit_code(self) -> i32 {
        match self {
            CloseReason::Eof | CloseReason::OutputClosed => EXIT_OK,
            CloseReason::BadFrame => EXIT_BAD_FRAME,
        }
    }
}

struct State {
    closing: Option<(CloseReason, Instant)>,
    in_flight: usize,
}

/// What the threads share: whether the input ended, how many requests are still
/// running, and the bell they ring when that number changes.
pub(crate) struct Shared {
    state: Mutex<State>,
    wake: Condvar,
}

impl Shared {
    fn new() -> Shared {
        Shared {
            state: Mutex::new(State {
                closing: None,
                in_flight: 0,
            }),
            wake: Condvar::new(),
        }
    }

    fn lock(&self) -> std::sync::MutexGuard<'_, State> {
        self.state.lock().unwrap_or_else(PoisonError::into_inner)
    }

    /// The first reason to arrive is the one that counts.
    fn close(&self, reason: CloseReason) {
        let mut state = self.lock();
        if state.closing.is_none() {
            state.closing = Some((reason, Instant::now()));
        }
        drop(state);
        self.wake.notify_all();
    }

    /// Counts a request in unless the input already ended.
    fn admit(&self) -> bool {
        let mut state = self.lock();
        if state.closing.is_some() {
            return false;
        }
        state.in_flight += 1;
        true
    }

    fn finished(&self) {
        let mut state = self.lock();
        state.in_flight -= 1;
        drop(state);
        self.wake.notify_all();
    }

    /// Blocks until the input ended and every request taken in is answered, up to
    /// [`DRAIN_TIMEOUT`]. The exit code is that of the reason that closed the
    /// input, or 4 when the drain ran out of time.
    fn wait_for_end(&self) -> i32 {
        let mut state = self.lock();
        loop {
            if let Some((reason, since)) = state.closing {
                if state.in_flight == 0 {
                    return reason.exit_code();
                }
                let deadline = since + DRAIN_TIMEOUT;
                let now = Instant::now();
                if now >= deadline {
                    return EXIT_DRAIN_TIMEOUT;
                }
                state = self
                    .wake
                    .wait_timeout(state, deadline - now)
                    .unwrap_or_else(PoisonError::into_inner)
                    .0;
            } else {
                state = self
                    .wake
                    .wait(state)
                    .unwrap_or_else(PoisonError::into_inner);
            }
        }
    }
}

pub fn hello_frame() -> Frame {
    Frame::Hello {
        protocol: PROTOCOL,
        version: VERSION,
        methods: METHODS,
    }
}

/// Runs the process until the input ends. Never returns: it exits with 0, 2 or 4.
pub fn run(input: Box<dyn Read + Send>, output: Box<dyn Write + Send>) -> ! {
    std::process::exit(serve(input, output, SERVICES, Box::new(prepare_job)))
}

/// What turns a request into the job that does the work, or the text of the
/// `bad-request` answer: `prepare_job`, or a fake in the tests.
type Prepare = Box<dyn Fn(Value, Value) -> Result<Job, String> + Send + Sync + 'static>;

/// The process from its hello on: the threads of every service, the reader, and
/// the wait for the end. The exit code is returned; `run` exits with it.
fn serve(
    input: Box<dyn Read + Send + 'static>,
    output: Box<dyn Write + Send>,
    table: &[(Service, usize)],
    prepare: Prepare,
) -> i32 {
    let shared = Arc::new(Shared::new());
    let writer = Arc::new(Writer::new(output, Arc::clone(&shared)));
    // An application already gone shows at the next write or at the end of the
    // input.
    let _ = writer.write(&frame::encode(&hello_frame()).expect("the hello is small"));
    let mut queues = Vec::new();
    for (service, threads) in table {
        let (sender, receiver) = channel::<Job>();
        spawn_workers(*threads, receiver, Arc::clone(&writer), Arc::clone(&shared));
        queues.push((*service, sender));
    }
    let queues = Queues(queues);
    let reader_shared = Arc::clone(&shared);
    thread::Builder::new()
        .stack_size(READER_STACK)
        .spawn(move || read_loop(input, writer, queues, reader_shared, prepare))
        .expect("the reader thread starts");
    shared.wait_for_end()
}

/// One queue per service, found by the service and never by position.
struct Queues(Vec<(Service, Sender<Job>)>);

impl Queues {
    fn sender(&self, service: Service) -> &Sender<Job> {
        let (_, sender) = self
            .0
            .iter()
            .find(|(known, _)| *known == service)
            .expect("every service is in the table");
        sender
    }
}

/// The threads of one service, each taking one job at a time from its queue. The
/// queue is locked to take a job, never while the job runs.
fn spawn_workers(
    threads: usize,
    receiver: Receiver<Job>,
    writer: Arc<Writer>,
    shared: Arc<Shared>,
) {
    let queue = Arc::new(Mutex::new(receiver));
    for _ in 0..threads {
        let queue = Arc::clone(&queue);
        let writer = Arc::clone(&writer);
        let shared = Arc::clone(&shared);
        thread::Builder::new()
            .stack_size(WORKER_STACK)
            .spawn(move || loop {
                let job = {
                    let queue = queue.lock().unwrap_or_else(PoisonError::into_inner);
                    match queue.recv() {
                        Ok(job) => job,
                        Err(_) => return,
                    }
                };
                let mut sink = Sink {
                    writer: &writer,
                    id: job.id,
                    failed: None,
                };
                match (job.body)(&mut sink) {
                    Ok(value) => {
                        sink.done(value).ok();
                    }
                    Err(failure) => sink.error(failure),
                }
                shared.finished();
            })
            .expect("a worker thread can always be started");
    }
}

fn read_loop(
    mut input: Box<dyn Read + Send>,
    writer: Arc<Writer>,
    queues: Queues,
    shared: Arc<Shared>,
    prepare: Prepare,
) {
    // The application numbers its frames as it writes them, requests and pings
    // alike, so the process only keeps the last number: one that is not past it
    // was sent twice or out of order.
    let mut last_id = 0;
    loop {
        let body = match frame::read_frame(input.as_mut()) {
            ReadOutcome::Eof => return shared.close(CloseReason::Eof),
            ReadOutcome::BadFrame => return shared.close(CloseReason::BadFrame),
            ReadOutcome::Frame(body) => body,
        };
        let envelope = match frame::parse_envelope(&body) {
            Ok(envelope) => envelope,
            Err(BadFrame) => return shared.close(CloseReason::BadFrame),
        };
        if envelope.id <= last_id {
            return shared.close(CloseReason::BadFrame);
        }
        last_id = envelope.id;
        match envelope.kind {
            Kind::Ping => {
                writer.write(
                    &frame::encode(&Frame::Pong { id: envelope.id }).expect("a pong is small"),
                );
            }
            Kind::Req { method, params } => match prepare(method, params) {
                Ok(mut job) => {
                    job.id = envelope.id;
                    if shared.admit() {
                        // The workers outlive the reader, so this cannot fail; a
                        // request not counted in is dropped.
                        let _ = queues.sender(job.service).send(job);
                    }
                }
                Err(message) => {
                    let frame = Frame::Error {
                        id: envelope.id,
                        error: Detail::BadRequest { message },
                    };
                    writer.write(&frame::encode(&frame).expect("a small frame"));
                }
            },
        }
    }
}

/// Turns a request into the job that does the work, or the  message.
/// The parameters are judged here, on the reader, so that a worker only ever runs
/// requests that are well formed.
fn job(
    service: Service,
    body: impl FnOnce(&mut Sink) -> Result<Value, Detail> + Send + 'static,
) -> Result<Job, String> {
    Ok(Job {
        service,
        id: 0,
        body: Box::new(body) as Body,
    })
}

fn prepare_job(method: Value, params: Value) -> Result<Job, String> {
    let method = method
        .as_str()
        .ok_or_else(|| "method must be a string".to_string())?;
    let params = params
        .as_object()
        .ok_or_else(|| "params must be an object".to_string())?;
    match method {
        "targetScheme.list" => {
            let p = target::ListParams::parse(params)?;
            job(Service::TargetScheme, move |sink| target::list(&p, sink))
        }
        "targetScheme.save" => {
            let p = target::SaveParams::parse(params)?;
            job(Service::TargetScheme, move |sink| target::save(&p, sink))
        }
        "targetScheme.delete" => {
            let p = target::DeleteParams::parse(params)?;
            job(Service::TargetScheme, move |sink| target::delete(&p, sink))
        }
        "targetHistory.list" => {
            let p = target::HistoryListParams::parse(params)?;
            job(Service::TargetHistory, move |sink| {
                target::history_list(&p, sink)
            })
        }
        "targetHistory.save" => {
            let p = target::HistorySaveParams::parse(params)?;
            job(Service::TargetHistory, move |sink| {
                target::history_save(&p, sink)
            })
        }
        "targetHistory.delete" => {
            let p = target::HistoryDeleteParams::parse(params)?;
            job(Service::TargetHistory, move |sink| {
                target::history_delete(&p, sink)
            })
        }
        "customSkill.list" => {
            let p = skill::ListParams::parse(params)?;
            job(Service::CustomSkill, move |sink| skill::list(&p, sink))
        }
        "customSkill.save" => {
            let p = skill::SaveParams::parse(params)?;
            job(Service::CustomSkill, move |sink| skill::save(&p, sink))
        }
        "customSkill.deleteFile" => {
            let p = skill::DeleteParams::parse(params)?;
            job(Service::CustomSkill, move |sink| {
                skill::delete_file(&p, sink)
            })
        }
        "customSkill.batchSave" => {
            let p = skill::BatchSaveParams::parse(params)?;
            job(Service::CustomSkill, move |sink| {
                skill::batch_save(&p, sink)
            })
        }
        "qapp.list" => {
            let p = qapp::StorageParams::parse(params)?;
            job(Service::Qapp, move |sink| qapp::list(&p, sink))
        }
        "qapp.readManifest" => {
            let p = qapp::KeyParams::parse(params)?;
            job(Service::Qapp, move |sink| qapp::read_manifest(&p, sink))
        }
        "qapp.get" => {
            let p = qapp::KeyParams::parse(params)?;
            job(Service::Qapp, move |sink| qapp::get(&p, sink))
        }
        "qapp.write" => {
            let p = qapp::WriteParams::parse(params)?;
            job(Service::Qapp, move |sink| qapp::write(&p, sink))
        }
        "qapp.writeManifest" => {
            let p = qapp::WriteManifestParams::parse(params)?;
            job(Service::Qapp, move |sink| qapp::write_manifest(&p, sink))
        }
        "figplugin.readRecord" => {
            let p = figplugin::ReadParams::parse(params)?;
            job(Service::FigpluginRead, move |sink| {
                figplugin::read_record(&p, sink)
            })
        }
        "figplugin.scan" => {
            let p = figplugin::ScanParams::parse(params)?;
            job(Service::FigpluginRead, move |sink| {
                figplugin::scan_dir(&p, sink)
            })
        }
        "figplugin.verifyOwned" => {
            let p = figplugin::VerifyParams::parse(params)?;
            job(Service::FigpluginRead, move |sink| {
                figplugin::verify_owned(&p, sink)
            })
        }
        "figplugin.listRecords" => {
            let p = figplugin::ListParams::parse(params)?;
            job(Service::FigpluginRead, move |sink| {
                figplugin::list_records(&p, sink)
            })
        }
        "qapp.delete" => {
            let p = qapp::DeleteParams::parse(params)?;
            job(Service::Qapp, move |sink| qapp::delete(&p, sink))
        }
        "qapp.rename" => {
            let p = qapp::RenameParams::parse(params)?;
            job(Service::Qapp, move |sink| qapp::rename(&p, sink))
        }
        other => Err(format!("Unknown method: {other}")),
    }
}

#[cfg(test)]
mod tests {
    use std::fs::File;
    use std::io::Cursor;
    use std::sync::{mpsc, Barrier, Condvar, Mutex};
    use std::time::{Duration, Instant};

    use serde_json::{json, Value};

    use super::{
        job, serve, Detail, Service, DRAIN_TIMEOUT, EXIT_DRAIN_TIMEOUT, EXIT_OK, SERVICES,
    };
    use crate::scratch::Scratch;

    /// A `thrown` error is written with its kind and only the fields it has.
    #[test]
    fn a_thrown_error_is_written_with_its_kind_and_only_the_fields_it_has() {
        let full = serde_json::to_value(Detail::Thrown {
            message: "bad archive".to_string(),
            name: Some("SafeZipError".to_string()),
            code: Some("EFORMAT".to_string()),
            errno: Some(-3),
        })
        .unwrap();
        assert_eq!(
            full,
            serde_json::json!({ "kind": "thrown", "message": "bad archive", "name": "SafeZipError", "code": "EFORMAT", "errno": -3 })
        );
        let bare = serde_json::to_value(Detail::Thrown {
            message: "bad archive".to_string(),
            name: None,
            code: None,
            errno: None,
        })
        .unwrap();
        assert_eq!(
            bare,
            serde_json::json!({ "kind": "thrown", "message": "bad archive" })
        );
    }

    /// A service is in the table once, with a thread at least.
    #[test]
    fn every_service_is_in_the_table_once_with_a_thread_at_least() {
        for service in [
            Service::TargetScheme,
            Service::TargetHistory,
            Service::CustomSkill,
            Service::Qapp,
            Service::FigpluginRead,
        ] {
            assert_eq!(
                SERVICES
                    .iter()
                    .filter(|(known, _)| *known == service)
                    .count(),
                1,
                "{service:?}"
            );
        }
        assert!(SERVICES.iter().all(|(_, threads)| *threads >= 1));
    }

    /// A frame as the application sends it.
    fn frame(value: &Value) -> Vec<u8> {
        let body = serde_json::to_vec(value).unwrap();
        let mut wire = u32::try_from(body.len()).unwrap().to_le_bytes().to_vec();
        wire.extend_from_slice(&body);
        wire
    }

    /// The frames of a file the host wrote, as JSON.
    fn frames(path: &str) -> Vec<Value> {
        let bytes = std::fs::read(path).unwrap();
        let mut frames = Vec::new();
        let mut at = 0;
        while at < bytes.len() {
            let length = u32::from_le_bytes(bytes[at..at + 4].try_into().unwrap()) as usize;
            frames.push(serde_json::from_slice(&bytes[at + 4..at + 4 + length]).unwrap());
            at += 4 + length;
        }
        frames
    }

    /// The ids of the `done` frames of a file, in the order they were written.
    fn answered(path: &str) -> Vec<u64> {
        frames(path)
            .iter()
            .filter(|frame| frame["t"] == "done")
            .map(|frame| frame["id"].as_u64().unwrap())
            .collect()
    }

    /// A fake service whose requests are what the tests decide: a request named
    /// `slow` waits until the gate opens, any other one is answered at once.
    fn prepare_fake(
        running: mpsc::Sender<()>,
        answered: mpsc::Sender<()>,
        gate: std::sync::Arc<(Mutex<bool>, Condvar)>,
    ) -> super::Prepare {
        Box::new(move |method: Value, _params: Value| {
            let slow = method == "slow";
            let running = running.clone();
            let answered = answered.clone();
            let gate = std::sync::Arc::clone(&gate);
            job(Service::Qapp, move |_sink| {
                if slow {
                    let _ = running.send(());
                    let (shut, open) = &*gate;
                    let mut is_open = shut.lock().unwrap();
                    while !*is_open {
                        is_open = open.wait(is_open).unwrap();
                    }
                } else {
                    let _ = answered.send(());
                }
                Ok(json!({ "slow": slow }))
            })
        })
    }

    /// A service with several threads: a request that takes long does not hold up
    /// the ones behind it, which are answered first.
    #[test]
    fn with_several_threads_a_slow_request_does_not_hold_up_the_ones_behind_it() {
        let scratch = Scratch::new();
        let output = format!("{}\\out", scratch.0);
        let (running, is_running) = mpsc::channel();
        let (quick, has_quick) = mpsc::channel();
        let gate = std::sync::Arc::new((Mutex::new(false), Condvar::new()));
        let input = [
            frame(&json!({ "t": "req", "id": 1, "method": "slow", "params": {} })),
            frame(&json!({ "t": "req", "id": 2, "method": "quick", "params": {} })),
        ]
        .concat();
        let code = {
            let gate = std::sync::Arc::clone(&gate);
            let output = output.clone();
            std::thread::spawn(move || {
                serve(
                    Box::new(Cursor::new(input)),
                    Box::new(File::create(&output).unwrap()),
                    &[(Service::Qapp, 4)],
                    prepare_fake(running, quick, gate),
                )
            })
        };
        is_running
            .recv_timeout(Duration::from_secs(30))
            .expect("the slow request runs");
        has_quick
            .recv_timeout(Duration::from_secs(30))
            .expect("the quick request runs while the slow one still waits");
        *gate.0.lock().unwrap() = true;
        gate.1.notify_all();
        assert_eq!(code.join().unwrap(), EXIT_OK);
        assert_eq!(answered(&output), [2, 1]);
    }

    /// Each thread of a service may hold a taken request when the input ends:
    /// every one of them is finished before the process ends, with 0.
    #[test]
    fn requests_held_by_several_threads_are_all_finished_before_the_end() {
        let scratch = Scratch::new();
        let output = format!("{}\\out", scratch.0);
        // Four requests that go on only once all four run at the same time.
        let barrier = std::sync::Arc::new(Barrier::new(4));
        let held = std::sync::Arc::new(Mutex::new(0usize));
        let input = (1..=4u64)
            .map(|id| frame(&json!({ "t": "req", "id": id, "method": "meet", "params": {} })))
            .collect::<Vec<_>>()
            .concat();
        let (told, is_told) = mpsc::channel();
        {
            let barrier = std::sync::Arc::clone(&barrier);
            let held = std::sync::Arc::clone(&held);
            let output = output.clone();
            std::thread::spawn(move || {
                let code = serve(
                    Box::new(Cursor::new(input)),
                    Box::new(File::create(&output).unwrap()),
                    &[(Service::Qapp, 4)],
                    Box::new(move |_method: Value, _params: Value| {
                        let barrier = std::sync::Arc::clone(&barrier);
                        let held = std::sync::Arc::clone(&held);
                        job(Service::Qapp, move |_sink| {
                            barrier.wait();
                            *held.lock().unwrap() += 1;
                            Ok(json!({}))
                        })
                    }),
                );
                let _ = told.send(code);
            });
        }
        let code = is_told
            .recv_timeout(Duration::from_secs(30))
            .expect("the process ended");
        assert_eq!(code, EXIT_OK);
        assert_eq!(*held.lock().unwrap(), 4);
        let mut ids = answered(&output);
        ids.sort_unstable();
        assert_eq!(ids, [1, 2, 3, 4]);
    }

    /// Work still running when the time after the end of the input is over: the
    /// process ends with 4.
    #[test]
    fn work_still_running_when_the_time_after_the_end_is_over_ends_with_4() {
        let scratch = Scratch::new();
        let output = format!("{}\\out", scratch.0);
        let started = Instant::now();
        let code = serve(
            Box::new(Cursor::new(frame(
                &json!({ "t": "req", "id": 1, "method": "forever", "params": {} }),
            ))),
            Box::new(File::create(&output).unwrap()),
            &[(Service::Qapp, 1)],
            Box::new(|_method: Value, _params: Value| {
                job(Service::Qapp, move |_sink| -> Result<Value, Detail> {
                    loop {
                        std::thread::sleep(Duration::from_secs(60));
                    }
                })
            }),
        );
        assert_eq!(code, EXIT_DRAIN_TIMEOUT);
        assert!(started.elapsed() >= DRAIN_TIMEOUT);
        assert_eq!(frames(&output).len(), 1, "the hello alone was written");
    }
}
