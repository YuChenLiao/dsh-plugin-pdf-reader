/**
 * 工具层入口：注册 5 个 pdf_* 工具并对外发布引擎注册表。
 * 所有宿主（DSH / cordis）交互均经过 src/host/ 防腐层，业务层零 HostContext 依赖。
 */
import { createEngineRegistry, type EngineRegistry } from './engines.ts'
import { createPingTool } from './tools/ping.ts'
import { createExtractTool } from './tools/extract.ts'
import { createReadTool } from './tools/read.ts'
import { createSearchTool } from './tools/search.ts'
import { createRenderTool } from './tools/render.ts'
import { CONFIG_DEFAULTS, resolveConfig, type PluginConfig } from './config.ts'
import {
  createProcessRunner,
  createWorkingDirectoryResolver,
  DisposerBag,
  provideShared,
  registerHostTool,
  resolveLogger,
  type HostContext,
} from './host/index.ts'

// 保留最小公共与测试导出面（不拖入任何具体引擎实现）
export { CONFIG_DEFAULTS, resolveConfig, type PluginConfig } from './config.ts'
export { createEngineRegistry, EngineError, ENGINE_PRIORITY } from './engines.ts'
export type { EngineName, EngineRegistry, PdfEngine, ConvertRequest, ConvertResult } from './engines.ts'
export { createPingTool, type PingValue } from './tools/ping.ts'
export { createExtractTool, INLINE_HARD_CEILING, type ExtractValue } from './tools/extract.ts'
export { createReadTool, sliceAtLineBoundary, type ReadValue } from './tools/read.ts'
export { createSearchTool, type SearchMatch, type SearchValue } from './tools/search.ts'
export { createRenderTool, MAX_RENDER_PAGES, type RenderValue, type RenderedPageInfo } from './tools/render.ts'
export { encodeRgbaToPng } from './png.ts'
export { pageMarker, parsePageRange, splitPages, splitPagesWithNumbers, type PageSlice } from './pages.ts'
export { parseJavaVersion, detectJava } from './probe/java.ts'
export {
  createProcessRunner,
  createWorkingDirectoryResolver,
  HOST_RESULT_CEILING,
  HOST_RESULT_SAFE_BUDGET,
  HOST_ROOT_SYMBOL,
  onHostDispose,
  provideShared,
  registerHostTool,
  resetRootFallbackWarning,
  resolveHostRoot,
  resolveHostTools,
  resolveLogger,
  runProcess,
  sanitizeLosslessJson,
} from './host/index.ts'
export {
  cacheKey,
  cacheSize,
  expandHome,
  lookupFile,
  paramsSignature,
  pruneCache,
  readEntry,
  recentHandles,
  sha256File,
  writeEntry,
  type TocItem,
} from './cache.ts'
export { computeMetrics, estimateTokens, extractOutline, formatPageRanges } from './metrics.ts'
export { judge, thresholdsOf, SUSPECT_WEIGHTS, FAST_THRESHOLDS, FALLBACK_THRESHOLDS, HYBRID_THRESHOLDS } from './verdict.ts'

export const name = 'dsh-plugin-pdf-reader'
export const inject = ['tools']

/**
 * 装载工具层。
 * @param ctx - 宿主上下文；入口内立刻经防腐层翻译为纯能力对象。
 * @param config - 原始配置。
 */
export function apply(ctx: HostContext, config: unknown): void {
  const logger = resolveLogger(ctx, 'pdf-reader')
  const warn = (message: string): void => {
    if (logger !== undefined) logger.warn(message)
    else console.warn(message)
  }

  const cfg = resolveConfig(config, warn)
  if (!cfg.enabled) return

  const registry: EngineRegistry = createEngineRegistry()
  const runner = createProcessRunner(ctx)
  const resolveWorkingDir = createWorkingDirectoryResolver(ctx)
  const bag = new DisposerBag()

  bag.add(provideShared(ctx, 'pdfEngines', registry))

  const tools = [
    createPingTool({
      runner,
      registry,
      javaBinary: cfg.javaBinary,
      cacheDir: cfg.cacheDir,
      maxCacheMB: cfg.maxCacheMB,
    }),
    createExtractTool({ registry, config: cfg, resolveWorkingDir }),
    createReadTool({ config: cfg }),
    createSearchTool({ config: cfg }),
    createRenderTool({ config: cfg, resolveWorkingDir }),
  ]

  for (const tool of tools) {
    registerHostTool(ctx, tool, {
      label: 'pdf-reader',
      track: (dispose) => bag.add(dispose),
      warn,
    })
  }

  bag.bindToHost(ctx, 'pdf-reader: runtime')
  logger?.info(`工具层已装载（5 工具；inlineLimit=${cfg.inlineLimit}, maxCacheMB=${cfg.maxCacheMB}, cacheTtlDays=${cfg.cacheTtlDays}）`)
}
