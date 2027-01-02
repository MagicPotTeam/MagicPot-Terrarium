# 常驻的 Rust 子进程 magicpot-host（磁盘读写服务）

MagicPot 主进程里有一批只做磁盘读写的服务（目标方案、自定义技能、快应用配置等，全部见下面的表），原来都是 TypeScript 写的。现在它们多了一份用 Rust 写的常驻子进程 `magicpot-host`（`packages/magicpot-host`），和原来的并存，**默认仍用原来的**，用开关选。原来的实现一行不改；选了 Rust，Rust 做不了的时候就用原来的做。它只有 Windows 版，别的系统上一律是原来的实现，连找都不找。

## 怎么选

每个服务一个开关，每次调用现读。顺序：环境变量 `MAGICPOT_RUST_HOST_ENGINE`（一次管所有服务；两头的空白和大小写不计）优先，其次是配置里的 `rust_host_config.<服务>`（键见下面的表，值要写小写），都没有就是 `ts`。能取的值只有 `ts`、`shadow`、`rust`，别的值当没设。打包后的应用里 `shadow` 按 `ts` 算，不跑 Rust。非 Windows 上一律 `ts`。

- `ts`：原来的 TypeScript 实现（默认）。
- `rust`：用 Rust 程序，它做不了就改用原来的（见下一节）。
- `shadow`：**只对读**两个都跑，返回原来的结果，再跑一遍 Rust 并记一行比较日志（见下一节）。写只跑原来的：两边都写会写坏用户的东西。

开关只是在这两份固定实现里选，不能指定别的程序路径。程序的位置是固定的：应用可执行文件所在目录下的 `bin/magicpot-host/magicpot-host.exe`；开发时还看仓库里的 `packages/runtime-assets/resources/bin/magicpot-host/`。每次**启动**之前都核对：它必须是普通文件，并且和旁边的 `.sha256`（64 位十六进制加一个换行）一致，不然当没装。

## 坏了会怎样

选 `rust` 时，一次调用里 Rust 这一趟的结果分四类（`rustHost/engine.ts` 的 `runRustHostService`）：

- **没发出去**（找不到、校验没过、起不来、2 秒内没有 hello、已停用、正在退出、请求超过帧上限）→ `RustHostUnavailableError`，**原来的实现做整个动作**，什么都没发生。
- **明确拒绝**：Rust 回了 `unsupported`（磁盘一点没动）、`too-large`、`bad-request` → 原来的实现做整个动作。
- **发出去了，进程没了** → `RustHostLostError`，等到子进程真的结束才报（不会两边一起写）。这时活可能没做、做了一半、或做完了：调用的 `afterLoss` 来收拾并接着做，没给 `afterLoss` 就用原来的实现重做整个动作。一个写动作里有几个请求、前一个已经被答了 `done` 之后的那个又没发出去，同样走 `afterLoss`，不从头重做（盘可能已经动了）。带了 `stage` 的请求，临时文件的名字里都有这一次的 `stage`，收拾时只认自己的（`rustHost/staging.ts`）。停电、或应用自己也没了时留下的不去动它，和原来的实现一样。
- **Rust 回了错**：`io`、`message`、`thrown` 三种就是答案，按 Node 的样子造出错误抛出（`errors.ts` 的 `nodeErrorFromDetail`：`io` 带 `code`、`syscall`、`path`、`dest`、`errno`，文字用 Node 自己的系统错误表），不重跑。

进程的一生（`rustHost/rustHost.ts`、`hostProcess.ts`）：

- **启动**：没有请求要它做事时根本不启动；第一个请求来时启动。从 spawn 起 **2 秒**（`RUST_HOST_START_WAIT_MS`）内没有正确的 hello，这个请求答 `starting`、由原来的实现做，不算故障；进程接着起，hello 来了之后就服务后面的请求。**30 秒**（`RUST_HOST_HELLO_TIMEOUT_MS`）还没有正确的 hello：杀掉，算一次故障。程序不在、校验没过，也算一次故障。
- **停用**：连续 **3 次**（`RUST_HOST_FAILURES_BEFORE_DISABLED`）没起来或没了，这次运行之后都不再用它；任何一个正常回答（`done` 或 `error`）把计数清零。请求太大、正在退出、非 Windows 都不计。
- **没了之后**：下一次请求再重新启动。没了的三种原因：`exit`（自己退了：崩溃、panic、被别人杀）、`protocol`（写出来的不是合格的帧序列，被杀）、`unresponsive`（见下，被杀）。
- **活着**：单个请求没有时限（用户的数据可能在很慢的网络盘上），只查进程在不在：有请求没答完时每 **10 秒** ping 一次（`RUST_HOST_PING_INTERVAL_MS`），**30 秒**内一帧都没收到（`RUST_HOST_SILENCE_LIMIT_MS`，按 ping 计，再让一轮事件循环），就杀掉。
- **退出**：应用正常退出和安装更新两条路都调 `closeRustHost()`：关掉它的标准输入，等它自己结束，最多 **7 秒**（`RUST_HOST_CLOSE_GRACE_MS`），再杀；等到它真的没了才返回，所以程序文件不会再被占着。之后每个请求都是 `closing`。

桥的日志只有类别、服务、方法名、次数、退出码、字节数，**不记路径、名字、内容**（唯一的例外：进程没了之后，留下的东西退不回去或删不掉时，警告里有那个文件的名字）：

```
[RustHost] started version=<版本> methods=<方法数>
[RustHost] start failed reason=not-found|not-verified|not-started consecutive=<n>
[RustHost] lost cause=exit|protocol|unresponsive exitCode=<n> signal=<s> pending=<n> stderrBytes=<n> consecutive=<n> [disabled=true]
[RustHost] closed exitCode=<n> signal=<s> pending=<n> stderrBytes=<n>
[RustHost] refused service=<服务> method=<方法> reason=bad-request|unsupported|too-large
[RustHost] shadow compare service=<服务> method=<方法> difference=<差异> legacyMs=<n> rustMs=<n>
```

`not-verified`：程序文件在，但旁边的 `.sha256` 没了、不合格式或对不上（更新到一半的文件夹就是这样）。`refused`：程序在，却说这个请求做不了，改由原来的实现做；每个方法每种原因一次运行只记一行。应用把参数写错时，界面上什么都看不出来，只有这一行。

`shadow` 的差异五种：`identical`、`outcome-differs`（一边成一边败）、`count-differs`（数组条数不同）、`content-differs`、`error-differs`。比的是两边最后给界面的值。

## 协议要点

程序不带参数（带了就退出码 2），不读环境变量（只给 `LANG=C`，有 `SystemRoot`、`WINDIR` 时带上），不联网，不起别的进程，**stderr 不写**，stdout 只写帧。帧是 4 个字节的小端长度 N 加 N 字节的 UTF-8 文本，文本是一个 JSON 对象，1 ≤ N ≤ **64 MiB**（`RUST_HOST_FRAME_BYTES`，两头一样）。字符串里不能有孤立的代理项（应用发出前换成 U+FFFD，`frames.ts` 的 `wellFormedStrings`；Rust 收到就算坏帧）。

| 帧         | 方向          | 形状                                                                          | 说明                                                                        |
| ---------- | ------------- | ----------------------------------------------------------------------------- | --------------------------------------------------------------------------- |
| hello      | 程序→应用     | `{"t":"hello","protocol":"magicpot-host/v1","version":"0.1.0","methods":[…]}` | 启动后第一帧；`methods` 是它会的全部方法名，排好序                          |
| req        | 应用→程序     | `{"t":"req","id":n,"method":"服务.方法","params":{…}}`                        | `id` 从 1 起、每个新的必须比上一个大（ping 共用这个计数）；重复或倒退算坏帧 |
| part       | 程序→应用     | `{"t":"part","id":n,"value":…}`                                               | 一段中间结果，次序就是发出的次序，都在 `done` 之前；应用按次序交给 `onPart` |
| done       | 程序→应用     | `{"t":"done","id":n,"value":…}`                                               | 每个请求正好一次                                                            |
| error      | 程序→应用     | `{"t":"error","id":n,"error":{…}}`                                            | 每个请求正好一次，见下表                                                    |
| ping／pong | 应用→程序／回 | `{"t":"ping","id":n}` → `{"t":"pong","id":n}`                                 | 没回过 ping 的 `id` 来了 `pong` 算不合格                                    |

错误六种（`error` 的 `kind`）：

| `kind`        | 字段                                    | 意思                                                                                                                        |
| ------------- | --------------------------------------- | --------------------------------------------------------------------------------------------------------------------------- |
| `io`          | `code`、`syscall`、`path`，可有 `dest`  | 和 Node 一样的文件系统错。`path` 空串表示 Node 本来就不带路径（打开之后的 `read`／`write` 失败），应用看到空串就不设 `path` |
| `message`     | `message`                               | 旧实现自己抛的错，文字相同                                                                                                  |
| `thrown`      | `message`，可有 `name`、`code`、`errno` | 同 `message`，用在错不只有文字的时候：旧实现自己的错误类，或带着 `code`、`errno` 的错                                       |
| `unsupported` | `message`                               | 磁盘一点没动，请应用用旧实现做                                                                                              |
| `too-large`   | 无                                      | 一份回答超过帧上限；只有只读方法会回                                                                                        |
| `bad-request` | `message`                               | 方法不存在或参数不对；磁盘没动，进程不退                                                                                    |

退出码（`server.rs`、`lib.rs`）：

| 码  | 什么时候                                                                                                                                                               |
| --- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 0   | 标准输入到头（应用关了管道或死了）：不再收新请求，**已经收下的做完**再退。标准输出写不出去（应用不在了）也一样：正在做的那个写操作做完，不要写到一半退                 |
| 2   | 带了参数启动；一帧读到一半到头；收到不合格式的帧（长度 0 或超过 64 MiB、不是 UTF-8、不是 JSON 对象、`t` 不认识、`id` 不合要求）——不再收新请求，已收下的做完，最多 5 秒 |
| 4   | 输入到头之后 **5 秒**（`DRAIN_TIMEOUT`）还没做完，直接退                                                                                                               |
| 101 | 任何 panic：整个进程立刻结束（`main` 第一行装的 panic hook 直接 `exit`，不靠 profile），stderr 也不写                                                                  |

同一个服务里请求排队、按次序做；不同服务互不等。一个方法回 `bad-request` 不会让进程退出。

## 现在有哪些服务和方法

以 `packages/magicpot-host/src/server.rs` 的 `SERVICES` 表为准：变体、线程数（1 = 一条队、一个线程顺序做；大于 1 = 一条队、几个线程同时取）。应用那一侧的开关键就是 `packages/app/src/main/rustHost/types.ts` 的 `RustHostServiceName`。

| 服务                               | `Service`（线程）    | 方法                                                                        | 配置键 `rust_host_config.…` |
| ---------------------------------- | -------------------- | --------------------------------------------------------------------------- | --------------------------- |
| 目标方案 `targetScheme`            | `TargetScheme`（1）  | `list`、`save`、`delete`                                                    | `target_scheme`             |
| 目标方案历史 `targetHistory`       | `TargetHistory`（1） | `list`、`save`、`delete`                                                    | `target_scheme`             |
| 自定义技能 `customSkill`           | `CustomSkill`（1）   | `list`、`save`、`deleteFile`、`batchSave`                                   | `custom_skill`              |
| 快应用配置 `qapp`                  | `Qapp`（1）          | `list`、`readManifest`、`get`、`write`、`writeManifest`、`delete`、`rename` | `qapp`                      |
| Figma 插件的包 `figplugin`（只读） | `FigpluginRead`（4） | `readRecord`、`scan`、`verifyOwned`、`listRecords`                          | `figplugin`                 |

每个方法的参数是 `src/<服务>.rs` 里的 `…Params`，结果和错误写在方法上面的注释里，`tests/` 里有每个方法的例子；半路没了之后怎么收拾，看应用那一侧给的 `afterLoss`。共用的是上面这一节。hello 里的 `methods` 就是 `lib.rs` 的 `METHODS`。

## 构建和测试

```
npm run build:magicpot-host
```

- 跑的是 `cargo build --release --locked --manifest-path packages/magicpot-host/Cargo.toml`，目标目录是仓库的 `.cache/cargo-target/magicpot-host`。
- 产物复制到 `packages/runtime-assets/resources/bin/magicpot-host/magicpot-host.exe`，旁边写 `.sha256`（64 位十六进制加一个换行）。打包时整个 `bin` 目录原样进应用。
- `build:pure`、`build:embedded`、`package:win` 都先跑它；`package:mac`、`package:linux` 不跑。
- 非 Windows 上跳过，退出码 0，提示 `Skipping magicpot-host build on non-Windows host: the services use the TypeScript implementation.`；Windows 上没装 Rust 就构建失败，什么都不发布。
- `npm run verify:packaged-runtime-dependencies` 在 Windows 包里核对 `magicpot-host.exe` 和它的 `.sha256` 在且一致。

Rust 这一侧，在 `packages/magicpot-host` 下：

```
cargo fmt --check
cargo clippy --all-targets -- -D warnings
cargo test
cargo build --release
```

`cargo test` 把每个方法都跑过真正的程序（`env!("CARGO_BIN_EXE_magicpot-host")`，帮手在 `tests/common/mod.rs`），帧、四种退出码、ping 在服务忙时照回、100 万个 ping 内存不涨也都有。应用那一侧是 `packages/app/src/main/rustHost/*.test.ts`（假子进程测桥的每一种不成，真程序测一遍）和各服务旁边的 `*.host.test.ts`（替身）、`*.rust.test.ts`／`*.rustHost.test.ts`（真程序），随 `npm run test:node` 跑；构建脚本的测试是 `scripts/build-magicpot-host.test.mjs`。

真程序的测试要加 `setRustHostOptionsForTest({ waitForStart: true })`：不加的话机器忙时 hello 没在 2 秒内到，请求会被答 `starting`、悄悄走旧实现，测试照样显示通过。

## 怎么加一个服务

1. 新文件 `src/<服务>.rs`（或 `src/<服务>/mod.rs`）：参数用 `params.rs` 里的校验函数解析成 `…Params`（缺键、类型不对、路径不是绝对的就 `bad-request`，磁盘不动）；每个方法 `pub fn <方法>(p: &…Params, sink: &mut Sink) -> Result<Value, Detail>`，中间结果 `sink.part(value)`，最后 `Ok(done 的值)`；错误一律用 `Detail`（上面六种）。磁盘只用 `fsx.rs`（报错和 Node 逐字段一样）、路径只用 `npath.rs`、字符串按 UTF-16 比（`js.rs`）。
2. `src/lib.rs`：`pub mod <服务>;`，方法名加进 `METHODS`（hello 的 `methods` 就是它）。
3. `src/server.rs`：`Service` 枚举加变体，`SERVICES` 表加一行 `(Service::<变体>, <线程数>)`，`prepare_job` 的分派加一条 `"<服务>.<方法>" => {…}`，变体加进测试 `every_service_is_in_the_table_once_with_a_thread_at_least` 的列表。
4. 测试用真程序（`CARGO_BIN_EXE_magicpot-host`），只用临时文件夹；至少一条中文路径（盘符下第一层那种形状）和中英混写的文字。
5. 应用那一侧：`RustHostServiceName` 加键（配置里的 `rust_host_config.<键>`），一个 store 用 `runRustHostService({ service, method, readOnly, legacy, rust, afterLoss })` 接；`Lost`、`Unavailable`、`unsupported`、`too-large`、`bad-request` 不要和“文件坏了”放进同一个 `catch`，否则进程一没列表就悄悄少几条。结果里有现算的时间或耗时的，把那几个键写进 `clockKeys`，不然影子对比每次都报不同。

   写的方法都要想好 `afterLoss`：请求已经发出去、进程没了，分不清做没做。一律先看盘再动手，按这个写属于哪一种：
   - 再做一遍结果也一样的（写同样的内容、拷同一份文件）：先删掉这一次 `stage` 的临时文件，再由原来的实现整个重做。
   - 删除：目标不在了就算做完（分不清是谁删的，也算）；还在，就由原来的实现重新核对一遍再删。
   - 再做一遍会出错的（新建、改名：第二遍会撞上自己刚写的东西）：发请求之前记下盘上的样子，事后对照，做完的直接回结果，没做的重做，做了一半的接着做完或退回去。
   - 盘上既不是之前的样子、也不是做完的样子：别人动过，报错，不覆盖。

6. 一次要读很多文件的（列表、一整个文件夹的记录、一批图片的头），做成**一个请求**，每个文件用一条 `part` 交回；不要每个文件问一次。一个小文件走一趟桥要多花约 1 毫秒，比读它本身还久，一个一个问会比在应用里直接读更慢。大段内容不过桥：几十 MB 的文字一帧要几百毫秒。要算哈希、核对、量尺寸的，在程序里做完只回结果；做不到的，这件事就留在应用里。

## 怎么证明两份实现一样

- 判据：对同样的目录、同样的调用，返回值、报错（`code`、`syscall`、`path`、`dest`、`message`）、做完之后磁盘上的每个文件名和每个字节，都和原来的实现相同。原来的实现的毛病也照抄，发现写进报告，不顺手改。
- 对照数据是真跑旧代码得来的（`packages/magicpot-host/tools/node-fs-probe.mjs` 跑 Node 的 `fs` 和旧类，写 `tests/data/*.json`），不是手写的期望值；`src/` 不读它们。
- 对拍：两份一样的目录、随机的一串动作，旧实现做一份、新的做一份，每一步比返回值和报错、比整棵目录树的名字和字节（`packages/magicpot-host/differential`，用法在它的 README 里）。
- “丢回答”另测：Rust 把活全干完、回答已经到了应用这边，再把进程杀掉并当作没收到；每个方法都要测到，结果必须和旧实现只做一遍相同。
- 读的请求必须是纯读：每条读请求之后整棵树的哈希不变。

## 已知的不同和限制

- 只在 Windows 上有它；别的系统上不构建、不找，所有服务一律 `ts`。
- 和旧实现有意的不同：
  - 快应用的物化索引整个替换，旧实现原地覆盖：断在哪一步，盘上都是完整的旧版或新版。索引是只读文件时两边都报 `EPERM`，只是 `syscall`、`path` 不同。
  - 快应用保存失败、又有文件退不回去时，那个文件的 `.bak` 留着（旧实现照样删掉，那是旧内容仅存的一份）。
  - 自定义技能整个目录的搬家 Rust 不做，回 `unsupported`，由原来的实现做，结果一样。
- 原来的实现不支持的东西它照样不支持。

## 改它的时候要守的

- 结果要和原来的一样，包括拒绝时用哪种错、哪个 `syscall`、哪个 `path`；六种错一个都不能换。
- 读的请求不删东西。写请求先写 `<目标><stage>.tmp` 再改名，任何时刻盘上是完整的旧版或新版；进程没了之后应用能认出这一次留下的东西（`stage` 由应用给）。例外是目标方案和自定义技能的单个文件：和原来的实现一样原地写，写到一半没了，由 `afterLoss` 或原来的实现把同样的内容再写一遍。
- 任何 panic 整个进程立刻结束、退出码 101、stderr 不写；不许留测试专用后门。
- 用户能碰到的字符串、路径不要按下标切、不要 `unwrap`：切到一个中文字中间就是 panic，别的服务正在做的请求一起丢。
- 第三方许可清单是 `packages/runtime-assets/resources/licenses/THIRD_PARTY_MAGICPOT_HOST.txt`，随包发出，列着用到的 Rust 库，以及照着 Node、libuv 写的部分。加库、换版本或移植新代码时一起改；漏了库，`scripts/build-magicpot-host.test.mjs` 会失败。
