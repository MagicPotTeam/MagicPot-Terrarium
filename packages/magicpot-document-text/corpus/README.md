# Document text corpus

Byte-exact fixtures for the document text extractor (docx / xlsx / pptx): one request frame and
the frame the old TypeScript implementation answers. The Rust replacement must answer every
request with exactly the stored bytes.

## Layout

- `cases/<id>.request.frame` — one request as the main process writes it on the child's stdin
  (`magicpot-document-text/v1`, one line, UTF-8, no trailing newline). Produced with the old code's
  `serializeDocumentTextRequest`; `jobId` is `sha256(format + 0x00 + bytes)[0..32]` so it is
  reproducible.
- `cases/<id>.response.frame` — the frame the child answered, exact bytes. Missing when the old
  child ends with exit code 2 (broken frame) without answering.
- `manifest.json` — `protocol`, `cases` (`id`, `format`, `origin`, `expect`, `ok`/`code` for
  answers, `requestSha256`, `responseSha256`) and `omitted` (inputs that were fed but not kept,
  with the reason).
- `tools/` — the three steps that build the corpus; `.work/` inside it is scratch output.
- `cases/` is excluded from line-ending conversion in `.gitattributes`.

Ids: `<source>-<format>-<jobId[0..16]>` with source `ooxml` (bytes fed to `extractOoxmlText` by
the old tests), `dispatch` (fed to `extractDocumentText`), `zip` (fed to the ZIP reader, wrapped
once per format), `xml` (fed to the XML parser, wrapped as a docx), `wire` (valid frames the wire
tests fed, re-serialized) and `gen` (files made by `tools/generate/generate_files.py`). Frames the
wire tests fed as broken text are kept verbatim as `wire-<sha256[0..16]>` and expect `exit-2`.

## Verify

`packages/app/src/main/agentLocalFiles/documents/documentTextCorpus.test.ts` runs with the normal
node tests: for every case it pushes the request through `runDocumentWorker` with a fake port and
compares the answer with the stored frame byte for byte (and checks the manifest digests). It
never writes. With `MAGICPOT_DOCUMENT_TEXT_CORPUS=write` it writes the answers and the manifest
back instead — use that only after an intentional change of the old implementation.

## Rebuild / add samples

```
MAGICPOT_CORPUS_PYTHON=<python with python-docx, openpyxl, python-pptx, msoffcrypto-tool> \
  node packages/magicpot-document-text/corpus/tools/build-corpus.mjs
```

1. `tools/capture.mjs` runs the six old test files unchanged under
   `tools/capture/vitest.capture.config.mjs`; its setup file wraps the extractor entry points
   with `vi.mock` and records every format + bytes they are fed (`.work/records.json`).
2. `tools/generate/generate_files.py` writes the real-file samples (`.work/generated/`), with
   fixed author and timestamps. Variants named `*-raw-*` keep the library output as is; the
   others drop the parts the old implementation's whitelist refuses, so that text extraction is
   actually reached.
3. `tools/build-corpus.ts` (bundled with esbuild) dedupes, assigns ids, builds the frames, runs
   the old worker on each and writes `cases/` and `manifest.json`. Requests above 256 KiB are
   listed in `omitted`; `cases/` stays under 6 MB.

To add a generated sample, add an `emit(...)` in `generate_files.py` and rebuild. To add an
exported one, add the input to the relevant old test file first, then rebuild.
