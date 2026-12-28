# Changelog

版本约定：在 DSH 高频演进阶段，本插件每 `0.1`（`0.x.0`）为一个大版本里程碑，`0.x.y` 为修复补丁。

## [0.2.1] - 2026-12-28

### DSH 0.4.0-rc.1 适配
- 新增 `src/host/working-directory.ts` 防腐层，`pdf_extract` / `pdf_render` 的相对路径优先按会话级 `workingDirectory` 服务解析，缺失时回退 `process.cwd()`。
- 修复 `src/host/subprocess.ts` 在 `spec.signal` 预取消时的语义不一致：调用 `service.spawn` / `node:child_process` 前提前短路返回 `{ aborted: true }`，并兜住 DSH 0.4 `dsh-subprocess-local` 同步抛出 `AbortError` 的竞态。
- `registerHostTool` 统一对工具 `execute()` 返回值执行 `sanitizeLosslessJson` 规整（剔除 `undefined` 键值、`-0 → 0`、非有限数与循环引用转 `null`）；`extract.ts` 的 `round()` 同步防 `-0` 与非有限数。
- 为只读工具 `pdf_ping` / `pdf_read` / `pdf_search` 声明 `isConcurrencySafe: () => true`，适配 DSH 0.4 只读工具并行调度。
- `package.json` 补充 `engines.dsh: ">=0.2.2-rc.1 <0.5.0-0"`；同步更新 `README.md` 与 `cordis.patch.yml` 的 DSH 0.4 兼容基线与 `desktop` profile 安装说明。

## [0.2.0] - 2026-12-04

### 架构与宿主兼容（防腐层）
- 抽离 `src/host/` 宿主防腐层（`types` / `logger` / `lifecycle` / `tools` / `subprocess` / `shared`），借鉴 `dsh-comfyui-workbench` 经验：
  - 兼容 cordis 4.0（`ctx.root`）与 cordis 4.2+（`Symbol.for('cordis.root')`）双版本根上下文；
  - `resolveLogger` 支持属性函数 / 属性对象 / `ctx.get('logger')` 三路兜底；
  - `resolveHostTools` 同时兼容 `ctx.get('tools')` 与直属 `ctx.tools`；
  - 业务层零 `HostContext` 依赖，并新增静态架构守卫单测防止耦合回流。
- 抽取 `src/config.ts` 解除 tool ↔ entry 循环类型依赖；抽取 `src/engines/java-cli.ts` 合并 `fast` 与 `hybrid` 公共 CLI 转换链。

### 新功能
- **新增 `pdf_search` 工具**：基于缓存正文毫秒级关键词/正则检索，返回原文页码与上下文片段（受安全字符预算约束，防触发 pruner）。
- **大文件自动导航**：`pdf_extract` 落盘判定块自动附带精简目录大纲（TOC）；对混合扫描件记录精确 `empty_pages` 并提示定向按页 OCR/看图（如 `pages='3,5'`）。
- **新增 `pdf_render` 工具**：复用 `@hyzyla/pdfium` + 零依赖纯 TS PNG 编码器（`src/png.ts`），将指定 PDF 页渲染为 PNG 落盘并返回本地文件路径（严格遵循 DSH 图片仅走路径交付规范），无需 2GB docling 也能查看扫描件、图表与公式。
- **加密 PDF 支持**：`pdf_extract` 与 `pdf_render` 支持可选 `password` 参数，仅内存透传给转换/渲染引擎，绝不写入缓存元数据或日志。
- **缓存治理**：新增 `maxCacheMB`（默认 200 MB）与 `cacheTtlDays`（默认 30 天）惰性淘汰机制；`pdf_ping` 展示缓存条目数、磁盘占用与配额。
- 新增 GitHub Actions CI（Ubuntu + Windows × Node 22/24，含 `tsc`、单测与 `lib/` 一致性校验）。

### 修复与打磨
- 修复 `~/.dsh/...` 路径在 `DSH_HOME` 已指向 `<用户目录>/.dsh` 时被拼成 `<...>/.dsh/.dsh/...` 的叠层问题：现在 `~/.dsh` 前缀统一映射到 `DSH_HOME`，其余 `~/...` 按系统用户目录展开（并合并了 `args.ts` / `cache.ts` 两处重复实现）。
- 修复 `lookupFile` 漏比对 `engineSignature` 的缓存盲区：hybrid 切换 `backendArgs`（如开启 `--force-ocr`）后不再错命中旧缓存。
- `pdf_read` 补齐 `maxChars` 8192 硬顶校验、安全默认值收紧到 `7600`；`offset` 截断改为尽量对齐换行边界，不再劈碎英文词或 Markdown 表格行。

## [0.1.0 - 0.1.11]

- 首版完整落地：`pdf_ping` / `pdf_extract` / `pdf_read` 三个工具，`fast` / `fallback` / `hybrid` 三个独立引擎组件，25 份样本校准的三档质量判定，sha256 内容缓存与按页续读。
- 完成一轮独立代码审查与全部 Critical / Important 修复（页码标记映射、引擎缓存隔离、交付尺寸判定、句柄正则校验、热重载生命周期清理、并发索引写安全、lossy 拒绝、按脚本占比 token 估算）。
