# dsh-plugin-pdf-reader

给 [DeepSeek Harness](https://github.com/deepseek-ai) 的 PDF 读取工具：**让模型读 PDF 这件事本身变便宜**。

它不是又一个 PDF 解析器，而是把「模型每次要读 PDF 都得现场写一段脚本、跑一遍、再判断结果能不能用」这件事，收敛成一套专为上下文预算设计的工具链：转换、质量判定、大纲导航、缓存内检索、按页精读、按页转图看扫描件/图表，全部由插件完成，模型只管按需取用。

## 为什么需要它

实测同一份文件，「现场写脚本」与「调用本插件」的差别：

| 场景 | 现场写脚本 | 本插件 |
| --- | --- | --- |
| 小文件（4 页简历，2927 字符） | 576 字符脚本 + 首次运行报错（依赖解析不到）+ 修复重跑，**2–3 轮** | 1 次调用，1 轮；二次读同文件 **5ms** 命中缓存 |
| 大文件（43 页论文，136800 字符） | 输出 ≈ **34000 token**，还会被 `tool-result-pruner` 截成"头 4096 + 尾 1024"，**中间正文静默丢失** | ≈ **40 token** 判定块 + 精简目录 + handle，`pdf_search` 检索定位、`pdf_read` 按页精读 |
| 扫描件 / 图表（8 页无文本层） | 16 字符，模型分不清"文件坏了"还是"本来没字"，容易反复试错 | 一轮给出 `suspect` + 精确空页清单，可直接 `pdf_render` 按页转 PNG 看图，或定向按页跑 `hybrid` OCR |

真正的价值不在省 token（小文件只省约 10%），而在四件事：

1. **不额外消耗模型轮次**——每多一轮都要重发整段上下文；
2. **大文件不会静默丢正文，也不必盲翻**——大文件只返判定块、精简目录与句柄，`pdf_search` 毫秒级直达目标页；
3. **提取失败会被明确判定**——编码损坏、扫描件、截断都能识别出来，模型不会拿着垃圾正文硬猜；
4. **免装 2GB OCR 也能看扫描件与图表**——内置基于 pdfium WASM 的按页转 PNG 兜底。

## 兼容基线

在 DSH 高频演进阶段，本插件每 `0.1`（`0.x.0`）为一个大版本里程碑，`0.x.y` 为修复补丁。所有宿主（DSH / cordis）依赖已收拢至 `src/host/` 防腐层，同时兼容 cordis 4.0（`ctx.root`）与 cordis 4.2+（`Symbol.for('cordis.root')`）。

| 插件版本 | 实测 DSH 基线 | Node.js | 主要变化 |
| --- | --- | --- | --- |
| `v0.2.1` | `0.2.2-rc.1` ～ `0.4.0-rc.1`（Cordis `4.0` ～ `4.3`） | `^22.19.0 \|\| >=24` | 接入会话级 `workingDirectory`、预取消短路、无损 JSON 规整、只读工具并发安全标记、`engines.dsh` 与桌面端安装说明 |
| `v0.2.0` | `0.2.2-rc.1`（并兼容 cordis 4.2 `0.2.3-alpha`） | `^22.19.0 \|\| >=24` | 宿主防腐层、`pdf_search`、大文件 TOC、`pdf_render`、加密 PDF、缓存治理 |
| `v0.1.x` | `0.2.2-rc.1` | `^22.19.0 \|\| >=24` | 纯文本读取基线（`pdf_ping` / `pdf_extract` / `pdf_read`） |

详见 [CHANGELOG.md](CHANGELOG.md)。

## 安装

直接装仓库地址即可，`lib/` 构建产物已随仓库提供，装完不需要再构建：

```sh
dsh plugin --profile <profile> add github:YuChenLiao/dsh-plugin-pdf-reader
dsh --profile <profile> --dump-config | grep pdf-reader   # 确认四条装载行
```

`<profile>` 用你实际运行的非桌面 profile（如 `web`、`tui` 或独立测试 profile `memtest`）。

> **DSH `0.4+` 桌面端说明**：`desktop` profile 已由 Electron 桌面应用独占管理，普通 CLI 执行 `dsh plugin --profile desktop ...` 或 `dsh --profile desktop --dump-config` 会被拒绝。桌面端请优先通过内置**插件管理器 UI**安装（或先完全退出桌面应用，再使用桌面端自带的 `dsh` CLI）。

装完**重启 DSH**。

本地开发时改用目录链接，改完源码记得 `npm run build`：

```sh
git clone https://github.com/YuChenLiao/dsh-plugin-pdf-reader.git
cd dsh-plugin-pdf-reader && npm install && npm run build

dsh plugin --profile <profile> add link:<本地克隆路径>
```

## 工具（共 5 个）

### `pdf_extract`

转换 PDF 并返回正文与质量判定。转换后 ≤ `inlineLimit`（默认 6000 字符）直接给全文；更大的文件只给判定块、精简目录大纲与 handle。

| 参数 | 类型 | 说明 |
| --- | --- | --- |
| `path` | string，必填 | 绝对路径、工作区相对路径，或 `~` 开头 |
| `pages` | string | 页范围，如 `1-10`；页码是**原文页码**，不重编号 |
| `password` | string | 加密 PDF 的打开密码（仅内存透传给转换引擎，**绝不落盘或写日志**） |
| `inlineLimit` | number | 本次调用的字符上限，0 表示总是落盘。同样受 8192 硬顶约束，超过直接报错 |
| `force` | boolean | 忽略缓存重新转换 |
| `engine` | enum | `auto`（默认，fast → fallback）· `fast` · `fallback` · `hybrid` |

返回（大文件，正文不进上下文，附带精简目录）：

```
pdf ok · 43页 · 136800字符 · ~34370 tokens · 17表格 · 46标题 · engine=fast
handle=b27982854e2a
目录大纲：
  P.1 Chain-of-Thought Prompting Elicits Reasoning in Large Language Models
    P.2 2 Chain-of-Thought Prompting
    P.8 5 Symbolic Reasoning
正文未进上下文：用 pdf_search 检索定位，或 pdf_read 按页读取
```

返回（混合扫描件）：自动列出具体空页（如 `pages='3,5'`），引导仅对空页定向 OCR 或转图，而不是整份文档 25s/页硬跑。

### `pdf_search`

在 `pdf_extract` 已缓存的正文中检索关键词或正则表达式（**不重新转换、毫秒级、零 JVM**）。大文件推荐先检索定位页码，再用 `pdf_read` 精读。

| 参数 | 类型 | 说明 |
| --- | --- | --- |
| `handle` | string，必填 | `pdf_extract` 返回的 12 位十六进制句柄 |
| `query` | string，必填 | 检索关键词或正则表达式 |
| `regex` | boolean | 是否作为正则表达式解析，默认 `false` |
| `caseSensitive` | boolean | 是否区分大小写，默认 `false` |
| `maxMatches` | number | 最多返回条数，默认 20，上限 50 |
| `contextChars` | number | 命中前后各保留多少字符上下文，默认 80，上限 200 |

搜索结果自动受安全字符预算约束，不会触发宿主 pruner 截断。

### `pdf_read`

按 handle 读取已转换正文，**不重新转换**。

| 参数 | 类型 | 说明 |
| --- | --- | --- |
| `handle` | string，必填 | `pdf_extract` 返回的句柄（12 位十六进制，格式不对直接拒绝） |
| `page` | number | 单页，**原文页码**（不是数组下标） |
| `pageStart` / `pageEnd` | number | 页区间，含两端，同样是原文页码 |
| `maxChars` | number | 字符上限，默认 `min(inlineLimit, 7600)`；**硬顶 8192**，超过直接报错 |
| `offset` | number | 从所选范围第几个字符开始；截断时尽量对齐换行边界（不劈碎单词和 Markdown 表格）并给出精确 `next_offset` |

**页码来自正文里的页标记**，不是位置序号。`pdf_extract(pages='5-8')` 得到的 handle 只含第 5–8 页，`pdf_read(page=5)` 读第 5 页，`pdf_read(page=1)` 会明确报错并给出可用范围 —— 不会静默夹取到边界页。

### `pdf_render`

基于随包内置的 `@hyzyla/pdfium`（WASM）与零依赖纯 TS PNG 编码器，将 PDF 指定页渲染为 PNG 落盘并返回**本地文件路径**（遵循 DSH 工具输出规范，不塞裸 base64 图片块进会话历史）。适合查看扫描件、架构图、数学公式或复杂排版。

| 参数 | 类型 | 说明 |
| --- | --- | --- |
| `handle` | string | `pdf_extract` 返回的 12 位句柄（与 `path` 二选一） |
| `path` | string | PDF 路径（与 `handle` 二选一） |
| `page` | number | 单页原文页码（1 起）；与 `pages` 均省略时默认第 1 页 |
| `pages` | string | 页范围，如 `"1-3"` 或 `"2,5"`；单次最多渲染 **5 页** |
| `scale` | number | 渲染缩放倍数（1.0 ≈ 72dpi，默认 `1.5`，范围 `0.5–3.0`） |
| `password` | string | 加密 PDF 的打开密码（仅内存透传，绝不落盘） |

同参数第二次渲染直接命中磁盘 PNG 缓存。

### `pdf_ping`

环境与缓存体检：Java 版本、每个**真正注册了**的引擎及其可用性原因、缓存条目数与磁盘占用。

```
pong · java=17 (java)
引擎: fast:ok · fallback:ok
缓存: 12 条 · 1.4 MB / 上限 200 MB
```

## 三个引擎

选择链：`fast(20) → fallback(90)`。`hybrid(10)` **不进自动链**，只能显式 `engine: 'hybrid'` 调用。

| 组件 | 引擎 | 默认 | 实测 |
| --- | --- | --- | --- |
| `dsh-plugin-pdf-reader/fast` | OpenDataLoader（JVM CLI） | 开 | 文本 PDF 约 0.5s/页，含表格/标题层级与正确阅读顺序 |
| `dsh-plugin-pdf-reader/fallback` | pdfium（WebAssembly） | 开 | 无 JVM 时自动接管，同文件 **57ms**；无表格/标题结构，标 `degraded` |
| `dsh-plugin-pdf-reader/hybrid` | docling 后端 | 关 | 中文 6 页 **49.6–58.8s**（8–10s/页）；扫描件 + OCR 约 **25s/页** |

### hybrid 说明

开启前必须同意模型下载（`acceptModelDownload: true`），否则**装载期报错**并说明需要装什么、下多大、占哪个端口。

后端不属于本插件：

```sh
pip install "opendataloader-pdf[hybrid]"     # 106 个包，含 torch / docling，磁盘 1–2 GB
```

后端首次启动下载模型约 52s，常驻内存实测 **1296 MB**。插件负责健康检查与拉起（经由 `src/host/subprocess.ts`），不负责 `pip install`。

**扫描件要读中文必须显式开 OCR**，否则只有乱码：

```yaml
config:
  enabled: true
  acceptModelDownload: true
  backendArgs: ['--force-ocr', '--ocr-engine', 'easyocr', '--ocr-lang', 'ch_sim,en']
```

## 配置

工具层（`dsh-plugin-pdf-reader`）：

| 字段 | 默认 | 说明 |
| --- | --- | --- |
| `enabled` | `true` | 总开关 |
| `inlineLimit` | `6000` | 入上下文字符上限。**硬顶 8192**：超过会被 dsh 的 `tool-result-pruner` 截成"头 4096 + 尾 1024"，中间正文静默消失 |
| `judgeEnabled` | `true` | 关闭后退回"只记录指标、不判定" |
| `cacheDir` | `~/.dsh/pdf-cache` | 转换结果、指标与页面渲染 PNG 的落盘目录 |
| `maxCacheMB` | `200` | 缓存磁盘占用上限（MB），0 表示不限制；写入时惰性按旧到新淘汰 |
| `cacheTtlDays` | `30` | 缓存过期天数，0 表示不过期 |
| `javaBinary` | `java` | **仅 `pdf_ping` 探测 Java 版本用**；`/fast` 引擎有自己独立的 `javaBinary` |

引擎组件：

| 组件 | 字段 | 默认 |
| --- | --- | --- |
| `/fast` | `enabled` / `javaBinary` / `timeoutMs` | `true` / `java` / `120000` |
| `/hybrid` | `enabled` / `acceptModelDownload` / `port` / `autoStart` / `hybridUrl` / `backendBinary` / `backendArgs` / `cacheDir` / `timeoutMs` / `startTimeoutMs` | `false` / `false` / `5002` / `true` / — / `opendataloader-pdf-hybrid` / `[]` / `~/.dsh/pdf-cache` / `600000` / `300000` |
| `/fallback` | `enabled` / `timeoutMs` | `true` / `60000` |

## 缓存与 handle

```
~/.dsh/pdf-cache/
  <handle>/            12 位十六进制 = sha256(内容 + 引擎名 + 引擎版本 + 引擎指纹 + pages + 分隔符) 前 12 位
    body.md            转换后的 Markdown（含页标记）
    meta.json          原始指标 + engine + engineSignature + pageNumbers + bodyChars + outline + emptyPageNumbers
    source.json        源文件路径、大小、mtime、sha256、参数（绝不含密码）
    pages/             通过 handle 调用 pdf_render 生成的页面 PNG
  renders/<sha12>/     直接通过 path 调用 pdf_render 生成的页面 PNG
  index/<sha12>.json   按文件反查的多引擎索引
  index/_recent.json   最近用过的 handle
```

**查缓存在引擎探测之前**：读文件算哈希 → 查索引 → 命中直接返回，不再起 JVM、连 `java -version` 都不跑。显式指定引擎时会同时校验 `engineSignature`，切换 `backendArgs`（如开 `--force-ocr`）绝不会错命中旧条目。

## 质量判定

指标全部从 Markdown 计算（正则与统计，不读上游带 bbox 的 JSON）。阈值来自 25 份真实样本的分布校准（见 `docs/metrics-distribution.md`）：

| 规则 | 阈值 | 权重 |
| --- | --- | --- |
| 替换字符 `replacement_ratio` | `> 0.005` → **failed** | — |
| 控制字符 `control_ratio` | `> 0.02` → **failed** | — |
| 无文本（非空白字符为 0） | → **suspect**「疑似扫描件」 | 90 |
| `cjk_ratio` | `< 0.25`（且首部 CJK ≥ 5%） | −25 |
| `avg_chars_per_line` | `< 5` | −20 |
| `single_char_line_ratio` | `> 0.30` | −15 |
| `empty_page_ratio` | `> 0.20` | −30 |
| `last_page_ratio` | `< 0.05`（仅每页 ≥ 100 字符时计） | −15 |

`fallback` 引擎只判 `failed`，不判 `suspect`；只提取部分页时不判空页与末页。

## 已知限制

| 项 | 说明 |
| --- | --- |
| 中文样本只有 5 份 | 阈值对中文论文、中文扫描件、PPT/发票的覆盖仍偏薄 |
| hybrid 未进自动链 | 实测慢 50–100 倍，且质量不单调更好（同一份中文说明，hybrid 反而把图片数字认成伪表格） |
| 扫描件文字提取依赖 hybrid + OCR | fast/fallback 对无文本层 PDF 只能给 `suspect`；若只想看内容可用 `pdf_render` 转 PNG 直接看图 |
| 单次交付上限 8192 字符 | 由宿主 `tool-result-pruner` 决定；插件把 `inlineLimit`、`pdf_read.maxChars` 与 `pdf_search` 预算都压在这条线下 |
| 超长 stdout 会被拒绝 | 采集上限 8MB，超了报错而不是交付残缺正文 —— 残缺会导致缺页、页码错位 |

## 开发与架构

```sh
npm install
npm run build      # esbuild → lib/{index,fast,hybrid,fallback}.js
npm test           # 先 pretest 构建，再 node --test（133 个用例）
npm run typecheck  # tsc --noEmit
```

核心模块边界（含静态架构守卫测试 `tests/host-boundary.test.mjs`）：

- `src/host/`：**宿主防腐层**（`types` / `logger` / `lifecycle` / `tools` / `subprocess` / `shared`），隔离 DSH / cordis 版本演进，业务层零 `HostContext` 依赖。
- `src/pages.ts`：页身份唯一来源（分隔符、按页切分、页范围解析）。
- `src/args.ts`：模型边界参数强转与路径解析。
- `src/config.ts`：工具层配置校验（与入口解耦）。
- `src/engines.ts` + `src/engines/java-cli.ts`：引擎契约、注册表与 fast/hybrid 共享 CLI 执行链。
- `src/png.ts`：零依赖纯 TypeScript PNG 编码器。

文档：`docs/roadmap-v0.2.md`（v0.2 路线与防腐层设计）、`docs/design.md`（初始设计）、`docs/acceptance.md`（实机数据）、`docs/metrics-distribution.md`（阈值校准）。

## 致谢

这个插件的转换与渲染能力几乎全部来自上游项目，本仓库只做了"给模型用的那一层"：宿主防腐、调用编排、质量判定、大纲检索、缓存治理与按页回读。

### OpenDataLoader PDF

- 仓库：[opendataloader-project/opendataloader-pdf](https://github.com/opendataloader-project/opendataloader-pdf)
- 许可：**Apache-2.0**
- 用途：`fast` 与 `hybrid` 引擎的转换核心。依赖 npm 包 `@opendataloader/pdf`（精确锁 `2.5.20`，内含 `opendataloader-pdf-cli.jar`），复用其 `buildArgs` 参数表、页分隔符、XY-Cut++ 阅读顺序与表格识别。

### pdfium

- npm 包：[`@hyzyla/pdfium`](https://github.com/hyzyla/pdfium)（**MIT**，精确锁 `3.0.0`）
- 底层：[PDFium](https://pdfium.googlesource.com/pdfium/)（**BSD-3-Clause**，Chromium 项目）
- 用途：`fallback` 文本降级引擎与 `pdf_render` 页面转 PNG 兜底引擎。WebAssembly 构建，无 JVM、无外部进程。

### docling

- 仓库：[docling-project/docling](https://github.com/docling-project/docling)（**MIT**，IBM Research 发起）
- 用途：`hybrid` 引擎的后端，通过 docling-serve 兼容接口 `/v1/convert/file` 提供复杂版式、表格与 OCR 能力。

## License

MIT，见 [LICENSE](LICENSE)。上游组件遵循各自许可：`@opendataloader/pdf` 为 Apache-2.0，`@hyzyla/pdfium` 与 docling 为 MIT，PDFium 为 BSD-3-Clause。
