# magicpot-host

The resident Rust process of MagicPot that does the disk work of the target scheme, custom
skill and quick application services, and the reads of the Figma plugin center, exactly as
the legacy TypeScript did it, behind a frame
protocol on stdin and stdout: same return values, same errors (`code`, `syscall`, `path`,
`dest`, `message`), same file names and bytes afterwards. The protocol, the switch that
selects it and the table of services are described for the whole repository in
`docs/rust-host.md`; the application side is `packages/app/src/main/rustHost/`.

## Layout

- `src/main.rs`, `src/lib.rs` — the process and its one rule: a panic ends the whole process
  at once (exit code 101, nothing on stderr).
- `src/frame.rs` — the wire format and what makes a frame bad.
- `src/server.rs` — the threads, the order of answers, the errors, and how the process ends.
- `src/fsx.rs` — file operations with Node's behavior and error names (libuv's table).
- `src/npath.rs`, `src/js.rs`, `src/params.rs` — the path, text and parameter rules of the
  legacy code.
- `src/target.rs`, `src/skill.rs`, `src/qapp.rs`, `src/figplugin.rs` — the methods, one module
  per service; `figplugin` only reads (a budget or a deadline that the legacy code raised an
  error class for comes back as a value, `{"budget": true}` or `{"timeout": true}`).
- `tests/` — every method, frame and exit through the real program (`tests/common`); the
  unit tests sit with the code. `tests/parity.rs` replays what Node 24 and the legacy code
  answered, kept in `tests/data/`.
- `tools/` — the Node probes that write `tests/data/`: what Node's `fs` and `path.win32` do on
  this machine, and what the legacy code answers (its own functions, run through
  `tools/ts-loader.mjs`).

## Build and test

```
cargo fmt --check
cargo clippy --locked --all-targets -- -D warnings
cargo test --locked
cargo build --release --locked
```

The first build fetches the crates named in `Cargo.toml`; after that `--locked` (and `--offline`)
is enough. The program is Windows only and takes no arguments.

The probes run inside the whole repository, since they run functions of `packages/app`; the
everyday tests only read `tests/data`:

```
node --disable-warning=MODULE_TYPELESS_PACKAGE_JSON --disable-warning=ExperimentalWarning --import ./tools/ts-loader.mjs tools/node-fs-probe.mjs
node tools/node-path-probe.mjs
```

Exit codes: 0 the input ended and every request taken in is done, or the output went away
and the work in hand is done; 2 a bad frame, the input ended inside a frame, or arguments were
given; 4 five seconds after the input ended work was still running; 101 a panic. stderr is
never written.

## Adding a service

Four places, and nothing in the thread machinery:

1. `src/<service>.rs` — the methods. A method takes its parsed parameters and a `&mut Sink`,
   sends its parts with `sink.part(..)` and returns the done value, or a `Detail`
   (`server.rs`). `fsx` has the file operations, `params` the parameter checks, `npath` and
   `js` the path and text behavior to match.
2. `lib.rs` — `pub mod <service>;` and the method names in `METHODS`, in alphabetical order:
   the hello names them, and a method that is not there is answered with `bad-request`.
3. `server.rs`:
   - a variant of `Service`;
   - one line in `SERVICES`: the service and how many threads take from its queue. One thread
     keeps the requests of the service in order, each finished before the next one starts,
     which is what every write needs. Several threads share the queue, so that a slow request
     does not hold up the ones behind it: for reads only, in a module that keeps nothing
     between requests;
   - one arm per method in `prepare_job`: parse the parameters, then
     `job(Service::X, move |sink| <service>::method(&p, sink))`. The arm decides the queue,
     not the method name: the reads of one prefix can go to a service of several threads and
     its writes to one of a single thread;
   - the variant in the list of `every_service_is_in_the_table_once_with_a_thread_at_least`.
4. `tests/<service>.rs` — the methods through the real program, with `tests/common`.

What every method gets from the host, and must not do itself: the frames, the `id`, parts
before `done` or `error`, `too-large`, the answers to pings while a service is busy, the
exits. The parameters are judged on the reader thread, before the request reaches a worker:
parse only there, touch no disk, and answer a wrong parameter with `bad-request`. A method
never writes to stdout, never reads stdin, never starts a process, never reads an environment
variable. What it writes is staged next to its final name and renamed
(`fsx::copy_file_staged`, `qapp::replace_atomically`), so that no moment leaves half a file;
target schemes and the single files of custom skills are written in place, as the legacy code
does.
