# v0.2.0 路线与架构设计

> 版本节奏约定：在 DSH 高频演进阶段，本插件采用 **`0.x.0` 为大版本里程碑、`0.x.y` 为修复补丁** 的策略。
> `v0.1.x` 完成了“让模型安全、低成本读纯文本 PDF”的基线闭环；`v0.2.0` 将导航检索、视觉兜底、加密支持、缓存治理与宿主防腐层整体合并为一个完整的大版本。

## 一、核心目标

1. **宿主防腐层（Anti-Corruption Layer）**：借鉴 `dsh-comfyui-workbench/src/shared/host`，将所有 DSH / cordis 宿主依赖彻底收拢在 `src/host/`，业务层（工具、引擎、缓存、判定、探测）**零 `HostContext` 依赖**，应对 DSH 频繁升级。
2. **大文件导航层**：让模型从“按页盲翻”升级为“看目录 + 关键词检索 + 精准跳页”。
3. **视觉与边界兜底**：复用已有 `@hyzyla/pdfium` + 零依赖 PNG 编码，按页渲染 PNG 落盘交付路径（遵循 DSH 图片仅走文件路径交付的约定），免装 2GB docling 也能看图表/公式/扫描件；同步支持加密 PDF（密码仅内存透传，零落盘）。
4. **底座修补与缓存治理**：修复 `lookupFile` 的 `engineSignature` 比对盲区、`pdf_read.maxChars` 硬顶与换行边界截断，引入 `maxCacheMB` / `cacheTtlDays` 惰性清理，并在 `pdf_ping` 展示缓存统计。
5. **工程减债与质量守卫**：抽取 `javaCliConvert` 合并 fast/hybrid 公共流程，增加架构守卫单测与 GitHub Actions CI，完善兼容基线文档与 `CHANGELOG.md`。

## 二、工具面收口（5 个工具）

保持工具数量克制，避免每轮 tool schema token 膨胀：

| 工具 | 职责 | v0.2.0 变化 |
| --- | --- | --- |
| `pdf_extract` | 提取 + 质量判定 + 落盘 | 支持可选 `password`（零落盘）；大文件判定块附带精简 TOC 与精确 `emptyPageNumbers` 定向 OCR 提示；修复 `engineSignature` 缓存命中 |
| `pdf_read` | 按页精读文本 | 统一对接防腐层交付硬顶（`maxChars` 硬顶 + `7600` 安全默认）；`offset` 按换行边界截断 |
| `pdf_search` *(新)* | 缓存内检索 | 读缓存 `body.md` 按关键词/正则检索，返回命中页码与上下文片段（受总字符预算约束） |
| `pdf_render` *(新)* | 按页渲染 PNG | 基于 `@hyzyla/pdfium` 渲染指定页为 PNG 落盘至缓存目录并返回路径，支持 `dpi` / `scale` / `password` 与单次页数上限 |
| `pdf_ping` | 环境与缓存体检 | 新增缓存条目数、磁盘占用与配额展示 |

## 三、`src/host/` 防腐层设计

```text
src/host/
  types.ts        # 宿主最小结构面（HostContext / Disposer / LoggerLike / HostSubprocess / HostToolSpec）
  logger.ts       # resolveLogger(ctx, scope)：属性函数 → 属性对象 → ctx.get('logger') → console 降级
  lifecycle.ts    # onHostDispose(ctx, label, cleanup) + DisposerBag（统一 ctx.effect 与反向清理）
  tools.ts        # resolveHostTools（兼容 ctx.get('tools') 与 ctx.tools）+ registerHostTool + HOST_RESULT_CEILING(8192) + textBlock
  subprocess.ts   # ProcessRunner 纯接口 + createProcessRunner(ctx)（优先 ctx.subprocess，降级 node:child_process）
  shared.ts       # 跨组件共享通道：优先 ctx.provide/get，兼容 cordis 4.0 ctx.root 与 4.2 Symbol.for('cordis.root')
  index.ts        # 统一导出与 createHostRuntime(ctx)
```

**防腐铁律**（由单测静态扫描守卫）：
- 只有 `src/host/*` 与四个入口文件（`src/plugin.ts`、`src/engines/{fast,hybrid,fallback}.ts`）的 `apply()` 允许接触 `HostContext`。
- 所有业务模块（`src/tools/*`、`src/probe/*`、`src/cache.ts`、`src/metrics.ts`、`src/verdict.ts`、引擎工厂函数）只接收纯能力接口（`ProcessRunner`、`LoggerLike` 等），不 import `HostContext`。

## 四、分阶段实施清单

- **阶段 0**：抽离 `src/host/` 防腐层 + 抽取 `javaCliConvert` + 架构守卫单测
- **阶段 1**：修复 `engineSignature` 缓存比对 + `pdf_read` 硬顶与换行截断 + 缓存治理（`maxCacheMB` / `cacheTtlDays`）+ `pdf_ping` 缓存统计
- **阶段 2**：大文件 TOC 提取 + `emptyPageNumbers` 定向提示 + `pdf_search` 工具
- **阶段 3**：纯 TS PNG 编码 + `pdf_render` 工具 + `password` 全链路透传（零落盘）
- **阶段 4**：GitHub Actions CI + `CHANGELOG.md` + `README.md` 与 `cordis.patch.yml` 同步 + 兼容基线表 + 全量测试与验证
