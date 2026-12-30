# magicpot-document-text

The Rust child that extracts text from docx, xlsx and pptx packages for the local-file agent:
one request frame on stdin, one result frame on stdout, exit code 0 only for the exact
receipt. It replaces the TypeScript child (`packages/app/src/main/agentLocalFiles/documents`)
byte for byte: for any input the answer frame — including the failure code — is what the
legacy child answers. PDF is not served here: this program is not asked for pdf (the wrapper
hands pdf to the legacy implementation), and the `EXECUTION_FAILED` answer is what makes the
wrapper fall back to it.

## Layout

- `src/wire.rs` — the request and result frames and their validation.
- `src/json.rs` — the JSON they are made of, written exactly as `JSON.stringify` writes.
- `src/zip.rs` — the bounded ZIP container reader (`[Content_Types].xml`, relationships,
  entry names, limits) and the reader-level part checks.
- `src/saxes.rs`, `src/xml.rs` — the bounded XML reader: a port of saxes 6.0.0 with the
  character classes of xmlchars 2.2.0 (both licenses are in the file header), under the
  legacy wrapper's limits and failure codes.
- `src/ooxml.rs` — the package-level extraction for the three formats.
- `src/inflate.rs` — the raw DEFLATE reader.
- `src/extract.rs` — one request, one result object.
- `src/main.rs` — the process: arguments, stdin/stdout protocol, watchdog, exit codes.
- `tools/` — generators that run the legacy TypeScript through node and write the
  reference data under `tests/data/` (`node --import ./tools/ts-loader.mjs tools/<name>.mjs`).
- `corpus/` — the sample corpus (read-only here; `tests/corpus.rs` runs it through the
  built program).

## Checks

```
cargo fmt --check
cargo clippy --all-targets -- -D warnings
cargo test
cargo build --release
```

Every reference test compares whole frames with what the legacy code produced; the
generators are the only place the legacy code is run, and nothing under `src/` reads the
sample corpus or knows any expected answer. `tests/scale.rs` builds packages with tens of
thousands of cells, overrides, attributes or namespace declarations in the test itself and
compares the answers with `tests/data/scale-reference.json` (summaries written by
`tools/gen-scale-reference.mjs`, which prints the legacy's times and stores only the answers,
so that regenerating gives the same bytes); it prints the elapsed time of every case and
asserts the answers under an operation deadline of its own (a case must finish within fifty
times the linear reference case, or three seconds if that is longer, and never gets more than
twenty seconds; a cost that grows with the input answers CANCELLED there and fails the test).
Every case also names the code it guards.
