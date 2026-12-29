# KT 右侧面板第三方清单

针对 **KohakuTerrarium VS Code 扩展 3.0.0**（`kohaku-lab.kohakuterrarium-vscode`）。

- 项目：[KohakuTerrarium](https://github.com/Kohaku-Lab/KohakuTerrarium)，版权 **2024-2026 Shih-Ying Yeh (KohakuBlueLeaf) 及贡献者**，按 **KohakuTerrarium License 1.0** 授权。全文见扩展目录里的 `LICENSE`，应用里另附一份：[LICENSE.KohakuTerrarium](../packages/runtime-assets/resources/licenses/LICENSE.KohakuTerrarium)（文字一致，只有换行符不同）。
- 出处：扩展源码在官方仓库的 [`extensions/vscode`](https://github.com/Kohaku-Lab/KohakuTerrarium/tree/20b3762d91d90ae533dfe9576003e9d6838fd801/extensions/vscode)，页面源码在 `src/kohakuterrarium-frontend`，提交 `20b3762d`。
- 改动：**扩展文件原样使用，一个字节没改。** MagicPot 用自己的程序代替 VS Code 加载它，并在运行时向它的页面加入两段 MagicPot 自己的脚本：一段提供 VS Code 的接口、主题和消息转接，一段把画布内容放进输入框。磁盘上的文件不变。

## 随应用附带的原文

- [`THIRD_PARTY_KT_PANEL.txt`](../packages/runtime-assets/resources/licenses/THIRD_PARTY_KT_PANEL.txt)：每个组件的版本、许可、版权行、地址和原文。
- [`LICENSE.KohakuTerrarium.txt`](../packages/runtime-assets/resources/licenses/LICENSE.KohakuTerrarium.txt)：扩展 `LICENSE` 的文本文件副本。
- 两份都在资源目录里，随安装包走（`config/electron/electron-builder.config.js` 的 `bundledContentExtraFiles`）。关于页各有一个打开它的按钮。
- **换插件版本时重新生成**：`node scripts/build-kt-panel-licenses.mjs <KT 源码文件夹> <插件成品文件夹>`。插件不是从这份源码构建的话，脚本会拒绝生成。生成不联网。
- 只在别的包的预构建文件里、本机又没装的库，原文放在 [`scripts/licenses/kt-panel`](../scripts/licenses/kt-panel/README.md)，按 `名字@版本` 分文件夹；脚本只认同名同版本。

## 需要懂许可的人确认的

- `elkjs` 是 **EPL-2.0**。成品里的三个 `elk` 文件**没有任何版权或许可声明**（npm 包 `elk.bundled.js` 原有的声明在打包时去掉了），而 EPL-2.0 第 3.3 条不允许删除。EPL-2.0 和本项目 AGPL-3.0 的关系也需确认。
- KohakuTerrarium License 和 AGPL-3.0 的关系需确认。
- 成品自带的许可只有 Inter、JetBrains Mono 两份。MIT、BSD、ISC、Apache-2.0 要求分发时附版权声明和许可文字，原文由 MagicPot 另外附带（见下）。
- 下面“没查到”的几项：应用里附的原文对它们是缺的。

## 不是普通宽松许可的

| 名称                                                      | 许可                          | 要求我们做什么                                                                                                                                                                                                                                                                                                                                               |
| --------------------------------------------------------- | ----------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `elkjs` 0.9.3（Mermaid 用）、0.11.1（页面直接用）         | EPL-2.0                       | 分发时要说明其源码按 EPL-2.0 提供，以及怎么取得（npm 包登记的仓库：<https://github.com/kieler/elkjs>）；附许可全文；保留原有版权、专利、商标、署名、免责声明；若用别的条款分发成品，该条款要替其他贡献者排除担保和责任，且不限制对源码的权利；商业分发者要就自己的分发行为为其他贡献者抗辩和赔偿（第 4 条）。修改过的部分须按 EPL-2.0 给出源码；我们没有改。 |
| Inter、JetBrains Mono、KaTeX 字体                         | SIL OFL 1.1                   | 每份副本带版权声明和许可（单独文件、文件头或字体元数据都可以）；不得单独出售字体；改过的字体不得用保留名称，且仍须按 OFL。前两者的许可在成品 `dist/page/licenses`；KaTeX 的版权（Design Science、Khan Academy，含保留名称）和 OFL 写在字体文件自身的元数据里。                                                                                               |
| `dompurify` 3.5.1；`monaco-editor` 内嵌的 DOMPurify 3.1.7 | MPL-2.0 或 Apache-2.0，二选一 | 选 Apache-2.0 即按宽松许可处理：附许可全文和版权声明。                                                                                                                                                                                                                                                                                                       |

## 没查到的

| 项目                                                                     | 查到哪一步                                                                                        |
| ------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------- |
| `codicon.ttf`（图标字体，来自 `monaco-editor` 0.53.0）                   | 字体内部没有版权和许可字段；包的 `LICENSE` 是 MIT，附加声明没提这个字体。它单独的许可没查到。     |
| `fastdom` 1.0.12（内联在 `mermaid` 里）                                  | 源码只有作者名（Wilson Page、Kornel Lesinski），许可没查到。                                      |
| `js-yaml` 4.3.0（内联在 `mermaid` 里）                                   | 源码没有许可声明；本机只有同名的其他版本（4.3.2 为 MIT），4.3.0 本身没查到。                      |
| KT 自带的图片：页面里的角色图、`kt-look-example.zip`、网页图标、扩展图标 | 都来自官方仓库。没有找到单独的作者或许可说明；是否全部适用仓库的 KohakuTerrarium License 没查到。 |

## 成品里有、但成品自带 licenses 没列的

`dist/page/licenses` 只有两份字体许可，下面全部未列。

### 页面直接打包的 npm 包

- **MIT**（62 项）：`@braintree/sanitize-url 7.1.2`、`@ctrl/tinycolor 4.2.0`、`@element-plus/icons-vue 2.3.2`、`@iconify/utils 3.1.0`、`@mermaid-js/parser 2.0.1`、`@sxzz/popperjs-es 2.11.8`、`@tanstack/virtual-core 3.17.7`、`@tanstack/vue-virtual 3.13.35`、`@upsetjs/venn.js 2.0.0`、`@vscode/markdown-it-katex 1.1.2`、`@vue-flow/background 1.3.2`、`@vue-flow/controls 1.1.3`、`@vue-flow/core 1.48.2`、`@vue-flow/minimap 1.5.4`、`@vue/compiler-core 3.5.43`、`@vue/compiler-dom 3.5.43`、`@vue/reactivity 3.5.43`、`@vue/runtime-core 3.5.43`、`@vue/runtime-dom 3.5.43`、`@vue/shared 3.5.43`、`@vueuse/core 10.11.1`、`@vueuse/core 12.0.0`、`@vueuse/shared 10.11.1`、`@vueuse/shared 12.0.0`、`@xterm/addon-fit 0.11.0`、`@xterm/addon-unicode11 0.9.0`、`@xterm/addon-web-links 0.12.0`、`@xterm/xterm 6.0.0`、`cose-base 1.0.3`、`cose-base 2.2.0`、`cytoscape 3.34.4`、`cytoscape-cose-bilkent 4.1.0`、`cytoscape-fcose 2.2.0`、`dagre-d3-es 7.0.14`、`dayjs 1.11.23`、`element-plus 2.13.7`、`es-toolkit 1.54.0`、`get-east-asian-width 1.7.0`、`katex 0.18.10`、`katex 0.19.1`、`khroma 2.1.0`、`layout-base 1.0.2`、`layout-base 2.0.1`、`linkify-it 5.0.2`、`lodash-es 4.18.1`、`markdown-it 14.3.3`、`markdown-it-cjk-friendly 3.0.0`、`marked 16.4.2`、`mdurl 2.0.0`、`mermaid 12.2.0`、`monaco-editor 0.53.0`、`pinia 3.0.4`、`punycode.js 2.3.1`、`roughjs 4.6.6`、`splitpanes 4.0.4`、`stylis 4.4.0`、`ts-dedent 2.3.0`、`uc.micro 2.1.0`、`uuid 14.0.3`、`vditor 3.11.2`、`vue 3.5.43`、`vue-router 4.6.4`
- **ISC**（20 项）：`d3 7.9.0`、`d3-array 3.2.4`、`d3-axis 3.0.0`、`d3-brush 3.0.0`、`d3-color 3.1.0`、`d3-dispatch 3.0.1`、`d3-format 3.1.2`、`d3-hierarchy 3.1.2`、`d3-interpolate 3.0.1`、`d3-path 3.1.0`、`d3-scale 4.0.2`、`d3-scale-chromatic 3.1.0`、`d3-selection 3.0.0`、`d3-shape 3.2.0`、`d3-time 3.1.0`、`d3-time-format 4.1.0`、`d3-timer 3.0.1`、`d3-transition 3.0.1`、`d3-zoom 3.0.0`、`internmap 2.0.3`
- **BSD-3-Clause**（7 项）：`d3-array 2.12.1`、`d3-ease 3.0.1`、`d3-path 1.0.9`、`d3-sankey 0.12.3`、`d3-shape 1.3.7`、`highlight.js 11.11.1`、`normalize-wheel-es 1.2.0`
- **BSD-2-Clause**（1 项）：`entities 4.5.0`
- **Apache-2.0**（5 项）：`@chevrotain/gast 13.2.0`、`@chevrotain/regexp-to-ast 13.2.0`、`@chevrotain/utils 13.2.0`、`chevrotain 13.2.0`、`jsqr 1.4.0`

附带声明：`d3-scale-chromatic` 的配色含 ColorBrewer（Apache-2.0）；`es-toolkit` 有 `NOTICE`（含 Lodash、Underscore 的版权）；`marked` 16.4.2 含 Markdown 的 BSD-3-Clause 声明；`cytoscape`、`@xterm/*` 里还有其他作者的 MIT 代码。`khroma` 2.1.0 的 `package.json` 没写许可，包里的 `license` 文件是 MIT。`elkjs`、`dompurify`、两个字体包见上文。

### 整份 Element Plus（`dist/page/ext-shared/vendor/element-plus.mjs`）内联的库

和 `element-plus` 2.13.7 的 `dist/index.full.min.mjs` 逐字节相同，版本取自它的 source map（是 Element Plus 自己构建时的版本，和 KT 锁文件里的不一定一样）：`lodash-es` 4.17.23、`dayjs` 1.11.19、`@vueuse/core` 12.0.0、`@vueuse/shared` 12.0.0、`@vue/shared` 3.5.25、`@element-plus/icons-vue` 2.3.2、`@floating-ui/core` 1.7.3、`@floating-ui/dom` 1.7.4、`@floating-ui/utils` 0.2.10、`@sxzz/popperjs-es` 2.11.8、`@ctrl/tinycolor` 4.2.0、`async-validator` 4.2.5（带补丁）、`memoize-one` 6.0.0（以上 MIT）、`normalize-wheel-es` 1.2.0（BSD-3-Clause）。版本不同的几个，许可取自本机同名包。

### 别的预构建包里内联的代码

| 在哪个包里           | 内联了什么                                                                                               | 许可依据                                                              |
| -------------------- | -------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------- |
| `@mermaid-js/parser` | `langium` 4.4.0、`chevrotain-allstar` 0.5.0                                                              | MIT（同版本包里的许可文件，TypeFox）                                  |
| `@mermaid-js/parser` | `vscode-jsonrpc` 9.0.3、`vscode-languageserver-protocol` 3.18.4、`-textdocument` 1.0.15、`-types` 3.18.4 | MIT（同版本包里的许可文件，Microsoft）；包里的第三方声明一并附上      |
| `@mermaid-js/parser` | `path-browserify`（版本没查到）                                                                          | MIT 授权文字（源码文件头，Joyent 等）                                 |
| `mermaid`            | `js-yaml` 4.3.0、`fastdom` 1.0.12                                                                        | 见“没查到”                                                            |
| `vditor`             | diff-match-patch                                                                                         | Apache-2.0（源码注释）                                                |
| `monaco-editor`      | Node.js `path`、`marked`、DOMPurify 3.1.7、vscode-swift 语法                                             | 前两项和语法见包里的 `ThirdPartyNotices.txt`（MIT）；DOMPurify 见上文 |
| `cytoscape`          | Gaetan Renaudeau、Ralf S. Engelschall、Koen Bok 的代码片段                                               | MIT（源码注释）                                                       |

`monaco-editor` 的附加声明里还有 TypeScript、W3C HTML、Ionic 文档、js-beautify 等项，它们属于语言服务的后台脚本，成品没有打进去。

### 图标、构建工具带进来的代码、后台

- 图标：页面样式里的图标来自 `@iconify-json/carbon` 1.2.20（Apache-2.0）；另有 `@element-plus/icons-vue`（见上）。
- 构建工具生成的小段运行代码和样式：Vite 8.4.4、Rolldown、`@vitejs/plugin-vue` 6.0.5、UnoCSS 66.6.8（页面），esbuild 0.25.12（后台），均 MIT。
- 后台 `dist/extension.cjs`：第三方库只有 `ws` 8.23.1（MIT）。`dist/bridge.js` 没有第三方库。

## 证据和边界

- 用官方仓库提交 `20b3762d` 的源码和本机依赖在临时目录重建，记录每个输出文件由哪些模块组成：页面 496 个文件里 495 个和成品逐字节相同（`index.html` 只有一段内联脚本的排版不同），`extension.cjs`、`bridge.js` 也逐字节相同。
- 上面的版本和许可字段与扩展、页面两份 `package-lock.json` 一致（内联的库除外，它们不在锁文件里或版本不同）。
- `langium`、`chevrotain-allstar`、`vscode-jsonrpc` 和三个 `vscode-languageserver-*` 的原文，2026-12-26 取自 npm 官网的同版本包：按 `dist.integrity` 核对，只取 `package.json` 和许可、声明文件，没有安装或运行任何东西。六个都是 MIT，`package.json` 和许可文件一致。
- 预构建文件里没有 source map、也没留注释的内联代码无法列出，名单可能不全。
- 本清单只管这个扩展。KT 的 Python 部分和它的依赖（`kt_python`）另有清单；KT 贴纸（CC BY 4.0）不在扩展里，需要另外下载。
