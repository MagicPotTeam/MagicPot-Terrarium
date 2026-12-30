# 读 docx、xlsx、pptx 文字的 Rust 子进程（magicpot-document-text）

MagicPot 读 docx、xlsx、pptx 里的文字，原来靠一个 TypeScript 写的后台子进程（`packages/app/src/main/agentLocalFiles/documents`）。现在多了一份用 Rust 写的 `magicpot-document-text`，和它并存，用开关选，默认仍用原来的：配置 `document_text_config.engine` 的默认值是 `ts`。PDF 不归它管，开关怎么设都走原来的实现。

## 怎么选

顺序：环境变量 `MAGICPOT_DOCUMENT_TEXT_ENGINE`（两头的空白和大小写不计）优先，其次是配置里的 `document_text_config.engine`（要写小写），都没有就是 `ts`。能取的值只有 `ts`、`shadow`、`rust`，别的值当没设。设置页里没有这个开关；应用只在启动时读配置文件，所以先退出应用再改，下次启动生效。

- `ts`：原来的 TypeScript 子进程。
- `rust`：用 Rust 程序，它坏了改用原来的（见下一节）。
- `shadow`：两个都跑，返回原来的结果，再跑一遍 Rust 并记一行比较日志（见下一节）。打包后的应用里 `shadow` 按 `ts` 算，不跑 Rust。

开关只是在这两份固定实现里选，不能指定别的程序路径。Rust 程序的位置是固定的：应用可执行文件所在目录下的 `bin/magicpot-document-text/magicpot-document-text`（Windows 带 `.exe`）；开发时还看仓库里的 `packages/runtime-assets/resources/bin/magicpot-document-text/`。每次启动前核对它是普通文件，并且旁边的 `.sha256`（64 位十六进制）和文件算出来的一致，不一致就不启动。没有环境变量、输入文件或渲染进程能换一个程序来跑。原来的 TypeScript 子进程也照旧校验它自己的程序文件。

## 坏了会怎样

选 `rust` 时，Rust 这一趟的结果分三类：

- **正式答案，不重跑**：成功，或 `UNSUPPORTED`、`INVALID`、`LIMIT`、`NO_TEXT`。调用方没取消的话，连续故障的计数清零。
- **故障，自动改用原来的实现重跑**：`EXECUTION_FAILED`、`TIMEOUT`，以及调用方没取消却答了 `CANCELLED`（Rust 自己的 4 秒期限到了）。
- **调用方取消了**：Rust 答什么就是什么，不重跑，不计也不清计数。

每回退一次写一行 `console.warn`：

```
[DocumentText] rust engine fell back to the TypeScript engine category=<类别> consecutive=<连续次数>
```

类别四种：`not-started`（程序不在、校验没过或起不来）、`failed`（启动了，但崩了、答的帧不合格，或自己答了 `EXECUTION_FAILED`）、`timeout`（主进程 5 秒期限到了）、`cancelled`（Rust 自己 4 秒到期）。连续 3 次故障后，这次运行剩下的文件都直接用原来的实现，不再启动 Rust，这一行末尾多 ` disabled=true`；重启应用后才恢复。`shadow` 不受这个停用影响。

最长要多久：Rust 这一趟最多 5 秒（主进程的期限，到了杀进程、等它真的退出），重跑原来的实现再最多 5 秒，合计 10 秒左右。程序没装时立刻回退。`shadow` 也是原来的最多 5 秒加 Rust 最多 5 秒。

选 `shadow` 时先跑原来的，调用方这时已取消就不跑 Rust、不比较；否则再跑 Rust，用 `console.info` 记一行：

```
[DocumentText] shadow compare format=<格式> size=<大小档> legacy=<ok 或失败码> rust=<ok 或失败码> difference=<差异种类> legacyTextLength=<n> rustTextLength=<n> legacyMs=<n> rustMs=<n>
```

差异种类：`identical`、`outcome-differs`、`code-differs`、`text-differs`、`truncation-differs`、`segments-differ`。大小档：`<=64KiB`、`<=1MiB`、`<=4MiB`、`<=8MiB`。只记格式、大小档、结果类别、长度和用时，不记文字、路径、名字或哈希。

## 协议要点

程序只服务一个请求就退出，不收参数（带了就退出码 2），不读文件、不联网、不写 stderr。

```
主进程 -> 程序  stdin   <请求帧，UTF-8>\n
程序  -> 主进程 stdout  <结果帧，UTF-8>\n
主进程 -> 程序  stdin   ACK\n
程序                  退出码 0
```

| 项                          | 值                                                                                                                                                             | 说明                                                                         |
| --------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------- |
| 协议名                      | `magicpot-document-text/v1`                                                                                                                                    | 帧是一行 JSON，字节必须和原来的实现写的一样                                  |
| 格式                        | `docx`、`xlsx`、`pptx`                                                                                                                                         | 合法的 `pdf` 请求答 `EXECUTION_FAILED`；主进程其实不发给它                   |
| 退出码 2，stdout 什么都不写 | 请求不是合法的帧；stdin 在整行到齐前结束；请求行超过 11185324 字节还没换行；请求行之后、答案写出之前 stdin 来了任何字节；启动 6 秒还没结束（看门狗）；内部故障 |                                                                              |
| 答案写出之后                | stdin 正好是 `ACK\n`：退出码 0；别的内容或 stdin 结束：退出码 2                                                                                                |                                                                              |
| 程序自己的期限              | 启动起 4 秒                                                                                                                                                    | 没做完答 `CANCELLED`                                                         |
| 主进程的期限                | 5 秒（`DOCUMENT_PROCESS_DEADLINE_MS`）                                                                                                                         | 到了答 `TIMEOUT` 并杀进程                                                    |
| 输入                        | 最多 8 MiB（8388608 字节）                                                                                                                                     | 主进程发出前就查，超了不启动程序、直接答 `LIMIT`；这种帧真到了程序是退出码 2 |
| 请求帧                      | 最多 11185324 字节                                                                                                                                             | 同上                                                                         |
| 结果帧                      | 最多 128 KiB                                                                                                                                                   | 结果一侧的上限不满足时，程序答 `EXECUTION_FAILED`                            |
| 整个结果                    | 最多 128 KiB                                                                                                                                                   | 原来的 `detachResult` 预算                                                   |
| 段数                        | 最多 1024                                                                                                                                                      |                                                                              |
| ZIP                         | 最多 256 个条目，单个 4 MiB，解压后合计 16 MiB                                                                                                                 |                                                                              |
| XML                         | 深度 64，元素 100000 个                                                                                                                                        |                                                                              |
| 正文                        | 最多 48 KiB（49152 字节）                                                                                                                                      | 超出截断，带 `output-truncated` 警告                                         |
| 失败码                      | `UNSUPPORTED`、`NO_TEXT`、`INVALID`、`LIMIT`、`TIMEOUT`、`CANCELLED`、`EXECUTION_FAILED`                                                                       | 共七个                                                                       |

给程序的环境只有 `LANG=C`，主进程有 `SystemRoot`、`WINDIR` 时带上；stdin、stdout 是管道，stderr 不要。

## 构建和测试

```
npm run build:magicpot-document-text
```

- 跑的是 `cargo build --release --locked --manifest-path packages/magicpot-document-text/Cargo.toml`，目标目录是仓库的 `.cache/cargo-target/magicpot-document-text`。
- 产物复制到 `packages/runtime-assets/resources/bin/magicpot-document-text/magicpot-document-text[.exe]`，旁边写 `.sha256`（64 位十六进制加一个换行）。打包时整个 `bin` 目录原样进应用。
- `build:pure`、`build:embedded`、`package:win` 都先跑它；`package:mac`、`package:linux` 不跑。
- 没装 Rust：Windows 上构建失败，退出码 1，报 `Failed to run cargo`，什么都不发布。别的系统上跳过，退出码 0，提示 `Skipping the document text helper: cargo was not found. The application uses the TypeScript implementation.`，应用照常能跑，选 `rust` 时按 `not-started` 回退。设了 `MAGICPOT_REPRODUCIBLE_NATIVE=1` 时，哪个系统上都不跳过，按失败算。
- `npm run verify:packaged-runtime-dependencies` 在 Windows 包里核对 `bin/magicpot-document-text/magicpot-document-text.exe` 和它的 `.sha256` 在且一致，缺了或不对就报错。

Rust 这一侧，在 `packages/magicpot-document-text` 下：

```
cargo fmt --check
cargo clippy --all-targets -- -D warnings
cargo test
cargo build --release
```

`cargo test` 把样本库每一例跑过真正的程序。应用那一侧的测试是 `documentExtractorSelector.test.ts`、`documentRustProcess.test.ts`、`documentTextCorpus.test.ts`，随 `npm run test:node` 跑；构建脚本的测试是 `scripts/build-magicpot-document-text.test.mjs`，在 `npm run test:build-scripts` 里。

## 怎么证明两份实现一样

- **样本库**（`packages/magicpot-document-text/corpus`）：302 例，每例一份请求帧和原来的实现答的结果帧。284 例有答案，18 例是原来就拒绝、退出码 2 的帧。来源两种：221 例是原测试文件喂过的字节，81 例是 `tools/generate/generate_files.py` 用 python-docx、openpyxl、python-pptx 生成的文件。超过 256 KiB 的请求没留，原因列在 `manifest.json` 的 `omitted` 里。
- **对照数据**是原来的 TypeScript 实现答出来的：`tests/data/*-reference.json` 由 `tools/gen-*-reference.mjs` 跑原来的代码写出。`src/` 不读样本库，不存任何期望答案。
- **两头都在查**：`tests/corpus.rs` 让 Rust 程序逐例答，字节要一样；`documentTextCorpus.test.ts` 让原来的实现逐例答，也要和存的一样，所以原来的实现一改就会被发现。`MAGICPOT_DOCUMENT_TEXT_CORPUS=write` 会把答案写回去，只在有意改原来的实现时用。
- **乱改对拍**（`corpus/tools/differential`）：把样本库乱改成大量输入，两边各答一遍，逐字节比。

```
node packages/magicpot-document-text/corpus/tools/differential/run.mjs \
  --program packages/runtime-assets/resources/bin/magicpot-document-text/magicpot-document-text \
  --count <N> --seed <整数> --out <目录> [--jobs 4] [--only docx|xlsx|pptx] [--max-skipped 0]
```

同一个 `--seed` 和 `--count` 生成同一串输入。退出码：**0** 全部一样且干净；**1** 至少一处不同（卡死算不同）；**2** 跑不起来（参数错、程序起不来）；**3** 没有不同但不干净：跳过的输入超过 `--max-skipped`，或原来的实现自己有异常。任一边答 `TIMEOUT` 或 `CANCELLED` 的输入算跳过，既不算同也不算不同。`mismatches.jsonl` 里的 `index` 是它在这串输入里的位置。整台电脑卡住时会有几个输入一起记成 `hang`：把存下的请求帧单独重放，答案一样就不是程序的毛病。

- **替身**：`reference-helper.mjs` 是原来的实现套上这个协议，拿它当 `--program` 必须 0 处不同；`broken-helper.mjs --fault <名字>` 故意带一种毛病，用来看每种不同都抓得住。

## 已知的不同和限制

- 允许的不同只有一种：同一个文件，原来的实现自己超时的时候，Rust 可能答得出。
- 打包后的 Mac 应用用不到这个程序：打包时它放在 `Contents/bin`，应用却在 `Contents/MacOS/bin` 下找。选 `rust` 会按 `not-started` 自动用原来的。
- 到现在只在 Windows 上测过。
- 原来的实现不支持的 Office 文件，它照样不支持：python-docx、openpyxl、python-pptx 直接存出来的文件、带外部超链接的 docx／pptx、带图表的 pptx，都答 `UNSUPPORTED`。带批注的 xlsx 卡在批注附带的 VML 部件上；去掉 VML、只剩批注部件的能读。
- 没有用真的 Office 或 WPS 存出来的文件测过。

## 改它的时候要守的

- 答案要逐字节和原来的一样，包括拒绝时用哪个失败码；七个失败码一个都不能换。
- 新增行为先加对照用例：生成的样本在 `generate_files.py` 里加 `emit(...)`，导出的样本先加进原来的测试文件，然后重建：

```
MAGICPOT_CORPUS_PYTHON=<带 python-docx、openpyxl、python-pptx、msoffcrypto-tool 的 python> \
  node packages/magicpot-document-text/corpus/tools/build-corpus.mjs
```

- 改了 `src/` 就拿新编的程序再对拍一遍，换一个 `--seed`；改了对拍工具，就用 `reference-helper.mjs` 当 `--program` 跑，必须 0 处不同。
- 第三方许可清单是 `packages/runtime-assets/resources/licenses/THIRD_PARTY_DOCUMENT_TEXT.txt`，随包发出，列着 zlib、saxes、xmlchars 和用到的 Rust 库。加库、换版本或移植新代码时一起改；`src/saxes.rs` 文件头里另有它移植来的那几份许可。
