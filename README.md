# MagicPot

MagicPot 是一个基于 Electron 的 AI 工作台。它把 AI 对话、ComfyUI 工作流、快应用、参考画布、模型文件管理、MCP/LLM 配置和运行日志放在同一个桌面客户端中，面向本地 AI 创作与自动化工作流开发。

当前仓库使用 `electron-vite` 构建，主工程语言为 TypeScript。

## 功能概览

- **AI Chat**：面向多模型/多技能的对话入口，支持流式响应、附件与工具调用链路。
- **Quick App**：在项目左侧的快应用面板中运行、添加和设计快应用；在 + 菜单中选择 ComfyUI 工作流（.json 或带工作流的图片）即可新建，模型浏览也在这里。
- **AI Video Generation Quick App**：通过 Kling 或 Volcengine/BytePlus Seedance 配置提交异步视频生成任务；Provider 配置、参数、限制和排障见 [`docs/ai-video-generation.md`](docs/ai-video-generation.md)。
- **Project Canvas**：参考画布，承载图片、视频、3D/图层等创作素材的导入、选择、拖拽、裁切与恢复能力；工具栏可切换到内嵌的 ComfyUI 网页，历史记录面板可跳回任一步。
- **ComfyUI 集成**：管理 ComfyUI 启动、HTTP/WS 通信、队列、输出结果和文件访问。
- **Model Browser**：在配置了 ComfyUI 目录后浏览模型和相关文件。
- **Settings**：配置 Python、ComfyUI、LLM、MCP、插件、主题和应用行为。
- **Logs / Terminal**：查看应用日志、ComfyUI 运行状态和诊断信息。
- **KohakuTerrarium 面板（试用）**：右侧 Agent 面板改用 KohakuTerrarium 的界面，可以用终端、多个智能体、MCP 服务器和定时任务。装了 KohakuTerrarium 且没开远程模型时默认开启；这两个条件哪个不成立了，下次启动就自动回到原来的面板，恢复后又自动打开；没装的人不受影响。在设置里动过开关以后，一直照你选的来。使用前请先看[能做什么、会先问什么和有哪些限制](docs/kt-panel.md)。

## 技术栈

- Electron 39
- electron-vite 4
- React 19
- TypeScript 5
- MUI 7
- Redux Toolkit
- Three.js / React Three Fiber
- Konva / PixiJS
- Vitest / Testing Library
- electron-builder

## 环境要求

建议使用：

- Node.js 24.18+
- npm 11.x 或随 Node.js 附带的 npm
- Git
- Windows 10/11 作为主要开发和 embedded 打包环境

`pure` 模式需要用户自行准备可运行的 Python 与 ComfyUI。`embedded` 模式会把 Python 与 ComfyUI 一并打包，但目前 Windows embedded Python 的准备脚本只支持 Windows。

KohakuTerrarium 不在任何一个安装包里。每次发布另外提供一个 `magicpot-<版本>-<时间>-kohakuterrarium.7z`，里面是 `vendor/kohakuterrarium` 子仓的 `src` 和它专用的 Python 运行时（`scripts/prepare-embedded-kt.mjs` 下载并安装依赖到 `kt_python`）。要用 KT 的人，把它解压到 MagicPot 所在的文件夹（有 `magicpot.exe` 的那个）。应用内更新不会更新 KT；换新版本时，先关掉 MagicPot，删掉原来的 `kohakuterrarium` 和 `kt_python` 两个文件夹，再解压新的。安装包里只带 KT 许可全文。KT 源码里如果有已经构建好的 `extensions/vscode`，也会一起带上作为新面板（脚本不下载、不构建它），没有就用旧面板；带上时它的版本要和随应用带的许可原文一致，否则脚本停下，需要先重跑 `scripts/build-kt-panel-licenses.mjs`。脚本还会在 `kt_python` 里写 `installed-by.json` 和 `pip.ini`，让较新版本的 KT 把扩展包的 Python 库装进它的数据目录，而不是装进运行 KT 的这份 Python。本机用 `npm run package:kt:win` 打这个包，输出在 `dist/kt/`。KT 的依赖清单见 `scripts/kt-python/requirements.lock`。

## 初始化

```bash
npm ci
```

`npm ci` 会严格按照 `package-lock.json` 安装依赖，适合新机器和 CI。需要临时重新解析依赖时再使用：

```bash
npm install
```

如果 npm 下载 Electron 或依赖过慢，可先切换 registry：

```bash
npm config set registry https://registry.npmmirror.com/
```

公开源码 candidate 默认不包含 `.gitmodules`、ComfyUI 子模块、本地运行数据或 `vendor/windows/VC_redist.x64.exe`。公开源码仓的默认可验证路径是 `pure` 模式：用户自行在设置页配置 Python 与 ComfyUI 路径。

私仓维护者或需要自行准备 embedded runtime 的构建者，才需要在具备子模块的完整工作区中初始化 ComfyUI 子模块：

```bash
git submodule update --init --recursive
```

## Launcher 更新密钥

Launcher 的生成配置将两类 Ed25519 公钥分开管理：`publicKeys` 仅验证 channel manifest，`bootstrapPublicKeys` 仅验证 bootstrap descriptor。两组密钥不得复用私钥；私钥、seed、token 或 secret 不得写入配置或生成源码。轮换时先发布同时包含旧、新公钥的 Launcher，待新签名覆盖并完成升级窗口后，再移除旧公钥。生成器会递归拒绝疑似私密字段，并要求两组公钥均为非空、规范 Base64 编码的 32 字节值。

维护者 CI 的完整可复用工作流输入、secret 名称、签名命令和最终产物见 [`UPDATER_PROTOCOL.md`](UPDATER_PROTOCOL.md)。启用后的最终同目录 bootstrap bundle 恰好包含 `MagicPot.Bootstrap.exe`、`MagicPot.Launcher.exe`、`MagicPot.Uninstall.exe`、`MagicPot.Bootstrap.json` 与 `MagicPot.Bootstrap.sig`；app/runtime ZIP、channel manifests 与 release index 作为同一 Release 的独立资产上传。未显式启用并完整配置时，编译配置保持 `Disabled`，现有 NSIS 发布流程不受影响。

## 本地运行

默认开发模式为 `pure`：

```bash
npm run dev
```

显式指定模式：

```bash
npm run dev:pure
npm run dev:embedded
```

预览已经构建好的产物：

```bash
npm run start:pure
npm run start:embedded
```

## 构建与打包

只构建源码：

```bash
npm run build:pure
npm run build:embedded
```

按平台打包。未设置 `PACKAGE_MODE` 时，默认按 `pure` 处理：

```bash
npm run package:win
npm run package:mac
npm run package:linux
```

推荐使用带模式的发布命令：

```bash
npm run release:pure
npm run release:embedded
```

公开源码 candidate 不随仓库分发 embedded ComfyUI runtime、ComfyUI 子模块或 Microsoft VC Redistributable 安装器。`release:embedded` 仅适用于维护者工作区，或已经自行准备 `vendor/comfyui/ComfyUI`、`vendor/comfyui/comfyui_data/custom_nodes`、Windows embedded Python 和 VC Redistributable 的本地环境。

Windows embedded 单平台打包：

```bash
npm run release:embedded:win
```

GitHub release workflows are maintainer-only automation. They expect repository secrets and variables for signing, upload, Aliyun OSS publishing, and Discord notifications. Forks or public source checkouts can still build locally, but should not expect release workflows to publish without maintainer-provided credentials.

## Release assets and update policy

Every release in the configured private repository (`MagicPotTeam/MagicPot-Terrarium` by default) has exactly three Windows assets. The in-app updater looks at the first two only:

| Asset                                                         | Purpose                                                                                                      |
| ------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------ |
| `magicpot-<semver>-<UTC yyyyMMddTHHmmssZ>-setup.exe`          | Signed NSIS app-body installer. Used by the in-app updater.                                                  |
| `magicpot-<semver>-<UTC yyyyMMddTHHmmssZ>-win.7z`             | Full embedded Windows package. Used for first-time delivery/manual replacement, not self-updated by the app. |
| `magicpot-<semver>-<UTC yyyyMMddTHHmmssZ>-kohakuterrarium.7z` | Optional KohakuTerrarium runtime, extracted into the MagicPot folder of the same version.                    |

Downloads are streamed into a unique private `.part` directory, written with backpressure and partial-write handling, then checked against GitHub’s size and SHA-256 metadata. The file is rechecked immediately before installation. On Windows the verified NSIS installer receives `/D=<current executable directory>` as one raw, unquoted argument; this preserves paths containing spaces without incorrectly quoting the NSIS suffix. The app quits only after the child reports successful spawn. App-body updates target the current app directory and do not overwrite the embedded `ComfyUI_windows_portable` runtime or user data. The installer does not run the previous version's uninstaller during an update, so nothing else in the directory is removed.

## 运行模式

MagicPot 有两种构建模式。模式由构建参数决定，应用打包完成后用户不能在运行时切换。

| 模式       | 说明                                                         | 适用场景                                  |
| ---------- | ------------------------------------------------------------ | ----------------------------------------- |
| `pure`     | 不随应用打包 Python 和 ComfyUI，用户在设置页自行填写路径     | 体积小，适合开发或已有 ComfyUI 环境的用户 |
| `embedded` | 随应用打包内置 Python 和 ComfyUI，未配置路径时使用内置默认值 | 适合给终端用户交付开箱即用版本            |

模式在两处生效：

- 源码构建阶段：`electron-vite build --mode <pure|embedded>`，应用内读取 `import.meta.env.VITE_BUILD_MODE`。
- 应用打包阶段：通过 `PACKAGE_MODE=<pure|embedded>` 控制 `config/electron/electron-builder.config.js` 的附带文件与输出目录。

## Embedded 打包准备

embedded 包会使用 `.staging/embedded` 作为打包暂存目录。

公开源码 candidate 不包含 embedded 打包所需的 ComfyUI 子模块和本地 runtime 数据。下面的命令适用于私仓维护者工作区，或已经按相同目录结构自行准备 runtime 资源的本地工作区；在未准备 `vendor/comfyui/ComfyUI` 和 `vendor/comfyui/comfyui_data/custom_nodes` 时会失败。

准备 ComfyUI 源码与自定义节点：

```bash
npm run prepare:embedded-staging
```

This command clones clean ComfyUI source from `vendor/comfyui/ComfyUI` and copies custom nodes from `vendor/comfyui/comfyui_data/custom_nodes` into `.staging/embedded/ComfyUI/custom_nodes`. Model checkpoints, custom-node `ckpts`/`checkpoints` folders, and HuggingFace caches are not included in embedded packages; QApp-required node models remain runtime downloads.

准备 Windows embedded Python：

```bash
npm run prepare:embedded-python
```

该命令会下载 Python embeddable zip、安装 pip、安装 ComfyUI 与自定义节点依赖，并运行 ComfyUI quick test。可先查看 dry-run 信息：

```bash
npm run prepare:embedded-python:dry-run
```

完整准备：

```bash
npm run prepare:embedded
```

Windows embedded 默认路径约定：

```text
ComfyUI_windows_portable/python_embeded/python.exe
ComfyUI_windows_portable/ComfyUI
```

macOS embedded 仍约定 Python 目录为：

```text
ComfyUI_windows_portable/python_embedded_macos
```

当前仓库不会自动生成 macOS embedded Python 目录，如需打包 macOS embedded 版本，需要先自行准备。

### Windows VC Redistributable

Windows ComfyUI runtime 需要 Microsoft Visual C++ Redistributable。公开源码 candidate 不分发 `vendor/windows/VC_redist.x64.exe`。用户、安装流程或维护者打包环境应从 Microsoft 官方页面获取：

https://learn.microsoft.com/en-us/cpp/windows/latest-supported-vc-redist

再分发受 Microsoft Software License Terms for Visual Studio / Visual C++ Redistributable 约束。若维护者决定在 release artifact 中随包附带该安装器，需要先确认授权条件；公开源码仓不要直接携带该 Microsoft 二进制文件。

Windows `pure` 版 NSIS 安装器会提供可选勾选项：用户勾选后，安装流程会从 Microsoft 官方下载 `VC_redist.x64.exe` 并执行静默安装。该流程用于帮助需要本地 ComfyUI 的 Windows 用户补齐运行库；未勾选时，用户仍可稍后从 Microsoft 官方页面自行安装。

`embedded` 版运行时会在启动内置 ComfyUI 前检测 VC Redistributable。维护者如果要在非公开 release artifact 中随包附带 `VC_redist.x64.exe`，需要先确认 Microsoft Software License Terms 允许相应再分发。

## 常用质量命令

```bash
npm run check:text-encoding
npm run lint
npm run typecheck
npm run test:node
npm run test:web:light:1
npm run test:web:light:2
npm run test:web:light:3
npm run test:web:light:4
```

本地组合 CI 关键检查（typecheck + Project Canvas benchmark smoke + overlay/QA 校验）：

```bash
npm run verify:ci-local
```

完整测试：

```bash
npm test
```

启动烟测：

```bash
npm run smoke:startup
```

Project Canvas 压测与专项验证：

```bash
npm run test:project-canvas:benchmark-smoke
npm run stress:project-canvas
npm run benchmark:project-canvas:webgl
npm run benchmark:project-canvas:overlay
npm run benchmark:project-canvas:video
```

安全姿态检查：

```bash
npm run qa:security-posture
```

## 目录结构

```text
MagicPot/
|- .github/
|- docs/
|- examples/
|- config/         # Build, lint, format, env, Vitest, Vite, and TypeScript config
|- scripts/        # Build, embedded, QA, benchmark, and smoke helpers
|- packages/
|  |- app/            # Electron main, preload, renderer, and shared app code
|  |- qapps/          # Bundled Quick Apps
|  |- skills/         # Bundled skill resources
|  |- target-schemes/ # Bundled target schemes
|  |- terrarium-core/ # Agent core that runs KohakuTerrarium (internal, not published)
|  `- runtime-assets/ # App runtime resources and electron-builder assets
|- vendor/
|  |- comfyui/     # ComfyUI submodules and local runtime integration
|  `- windows/     # Windows third-party runtime helpers
|- tests/          # Top-level test support files
`- README / LICENSE / package.json / package-lock.json
```

### Main

`packages/app/src/main` 承担应用后端职责：

- `api/`：IPC service 实现与注册。
- `assistantRuntime/`：助手运行时、会话、技能和工具调度。
- `comfy/`：ComfyUI HTTP/WS 封装、状态同步和文件访问。
- `config/`：构建环境、用户配置持久化和配置迁移。
- `llmProxy/`：LLM 代理、聊天服务端能力和 Hunyuan3D 集成。
- `mcp/`：MCP client manager、runtime、bridge 与状态管理。
- `qApp/`：快应用默认项、文件扫描和 watcher。
- `queue/`：Comfy 任务队列、结果映射和错误归类。
- `subprocess/`：子进程启动、日志、清理和强制结束的入口，实现在 `packages/terrarium-core`。
- `testSupport/`、`testUiPolicy.ts`、`startup.smoke.test.ts`：自动化测试窗口策略和启动烟测。

### Preload

`packages/app/src/preload` 只做受控能力暴露：

- `apiIpc.ts` 基于 `shared/api` 动态创建类型安全的 IPC client。
- `winBridge.ts` 暴露窗口最小化、最大化和关闭等控制能力。
- `index.ts` 通过 `contextBridge` 注入 renderer。

### Renderer

`packages/app/src/renderer/src` 是前端应用：

- `pages/ChatPage`：AI 对话。
- `pages/QuickAppPage`：快应用执行、设计与快速新建。
- `pages/ProjectCanvasPage`：参考画布。
- `pages/FileBrowserPage`：模型和文件浏览。
- `pages/SettingsPage`：环境、LLM、MCP、插件和应用设置。
- `pages/ComfyUIAppBuilderPage.tsx`：ComfyUI 应用构建。
- `pages/AppLogPage.tsx`、`pages/TerminalPage.tsx`：日志和 ComfyUI 运行界面。
- `components/`、`hooks/`、`store/`、`utils/`：复用 UI、Hooks、Redux 和工具逻辑。

### Shared API

`packages/app/src/shared/api` 是主进程与渲染进程的服务协议层：

- 普通请求使用 `ipcMain.handle` / `ipcRenderer.invoke`。
- 流式请求使用 `MessagePort`。
- 服务命名统一为 `svcName.methodName`。
- 新增 service 或 method 时，先改 `packages/app/src/shared/api` 的类型和 `apiDef`，再在 `packages/app/src/main/api` 实现。

详细指南见 [`packages/app/src/shared/api/README.md`](packages/app/src/shared/api/README.md)。

## 开发约定

- 新增跨进程能力时，优先通过 `shared/api` 定义接口，不在 renderer 直接接触 Node 能力。
- `renderer` 只负责 UI 和轻量交互编排，系统资源访问放在 `main`。
- `pure` 和 `embedded` 的差异应集中在构建环境、路径默认值和打包资源中，不应散落到业务组件。
- 自动化测试产生的临时文件、截图和 smoke artifact 不应写入仓库根目录。
- 修改文本文件后运行 `npm run check:text-encoding`，避免混入乱码或占位符。

## 常见问题

### 为什么 `npm run dev` 启动后找不到 ComfyUI？

默认 `dev` 是 `pure` 模式。请在设置页填写 Python 路径和 ComfyUI 目录，或使用 `npm run dev:embedded` 并确保本地 embedded 默认路径存在。

### embedded 包会包含模型文件吗？

默认不会。`prepare:embedded-staging` 会保留 `ComfyUI/models`、`input`、`output` 等目录结构，但不会把模型检查点、自定义节点的 `ckpts`/`checkpoints` 目录或 HuggingFace 缓存打进安装包。少量节点自带的小型 `.pt`/`.pth` 数据文件可能保留；QApp 需要的大模型仍按配置在运行时下载。

### Windows embedded 为什么输出 `dir` 和 `7z`？

embedded 包包含大量 Python 文件，NSIS 对大体积和大量文件的安装包不友好。当前配置中 Windows embedded 使用 `dir` 和 `7z` 作为主要输出。

### 如何新增一个 IPC API？

按 `packages/app/src/shared/api/README.md` 的步骤新增接口类型、`ServiceDefSheet`、main 侧实现和 server 注册。UI 侧通过 `window.api.<service>.<method>()` 调用。

## 致谢

感谢 [KohakuTerrarium](https://github.com/Kohaku-Lab/KohakuTerrarium)。本项目包含改写自 KohakuTerrarium 的代码，版权 2024-2026 Shih-Ying Yeh (KohakuBlueLeaf) 及贡献者，按 KohakuTerrarium License 1.0 授权，许可全文见 [LICENSE.KohakuTerrarium](packages/runtime-assets/resources/licenses/LICENSE.KohakuTerrarium)。

试用版右侧对话面板使用 [KohakuTerrarium 官方 VS Code 插件 3.0.0](https://github.com/Kohaku-Lab/KohakuTerrarium/tree/20b3762d91d90ae533dfe9576003e9d6838fd801/extensions/vscode)，版权 2024-2026 Shih-Ying Yeh (KohakuBlueLeaf) 及贡献者，按 KohakuTerrarium License 1.0 授权。插件文件原样使用，一个字节没改；MagicPot 代替 VS Code 加载它，并在运行时向它的页面加入自己的脚本（主题、消息转接、把画布内容放进输入框）。第三方代码、字体和图标清单见 [KT 面板第三方清单](docs/kt-panel-third-party-notices.md)。

## 许可证

本项目使用 AGPL-3.0-only。详见 [`LICENSE`](LICENSE)。

## Launcher 发布制品链

`scripts/launcher-dotnet/examples/` 提供严格匹配 CLI schema 的 identity、descriptor 和 source 配置样例及分步 PowerShell 命令，覆盖 app/runtime 打包、unsigned manifest 构建、离线签名以及 launcher public-key 配置。**这些样例含 `example.invalid`、test ID、占位 URL 和 `C:\ABSOLUTE\...` 绝对路径，不可直接运行；必须复制后逐项替换。** CI 不执行 examples。

使用 `npm run launcher:artifact:pack -- --kind app|runtime --input-dir <绝对目录> --output <绝对ZIP> --identity <绝对JSON>` 生成制品；输出必须不存在。工具通过文件描述符稳定读取 strict JSON identity，并为完整目录树记录目录 inode/元数据及排序后的精确 entry 名称+类型集合；扫描后、每个文件打包前后和发布前都会复验，任何 nested add/delete/rename、symlink、hardlink 或 inode 替换均拒绝。生成根 `manifest.json` 后，归档检查器只从已固定的 fd/snapshot 复验。发布采用 temp inode 硬链接 no-replace，流式复核 size/SHA-256 和 ZIP 内容，解除 temp link 后再次验证最终 output inode、link count 和 hash；流水线仍必须检查命令 exit code，失败绝不报告成功。工具会删除能够通过仍打开的 source fd 证明属于自身且未通过验证的 output；若 output 已被替换或无法证明归属则保留供人工处置，不会误删攻击者替换的路径。

ZIP 使用确定性 ZIP32 store 模式、UTF-8 路径、`createdAt` DOS 时间和固定顺序。每个 entry、压缩/未压缩长度及 offset 必须严格小于 4 GiB (`0xffffffff`)；输入总量不超过 8 GiB，条目不超过 100,000。命令不上传、不签名；之后运行 `launcher:manifest:build` 构建 unsigned manifest，再在离线机器单独运行 `launcher:manifest:sign`。发布 URL 必须匹配 `--release-source-config` 中的 trusted source。验证：`launcher:manifest:build:test` 只测 builder，`launcher:manifest:sign:test` 只测 signer，`launcher:manifest:test` 聚合两者，`launcher:release-tools:test` 聚合 artifact 与 manifest 测试且不重复；另运行 `launcher:tools:typecheck`。
