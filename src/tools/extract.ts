/** `pdf_extract`：转换 + 指标 + 三档判定 + 大纲导航；小文件返正文，大文件只返判定块与目录。 */
import { stat } from 'node:fs/promises'
import {
  cacheKey,
  expandHome,
  lookupFile,
  paramsSignature,
  pruneCache,
  sha256File,
  writeEntry,
  type CacheMeta,
  type CacheParams,
  type TocItem,
} from '../cache.ts'
import {
  computeMetrics,
  estimateTokens,
  extractOutline,
  formatPageRanges,
  splitPagesWithNumbers,
  type Metrics,
} from '../metrics.ts'
import { judge } from '../verdict.ts'
import { PAGE_SEPARATOR } from '../pages.ts'
import { asNumber, resolveInputPath } from '../args.ts'
import type { EngineError, EngineName, EngineRegistry } from '../engines.ts'
import type { PluginConfig } from '../config.ts'
import { HOST_RESULT_CEILING, textBlock } from '../host/tools.ts'
import type { HostToolDefinition } from '../host/types.ts'
import type { WorkingDirectoryResolver } from '../host/working-directory.ts'

export interface ExtractDeps {
  registry: EngineRegistry
  config: PluginConfig
  /** 可选：按 exec.agent 解析会话级工作目录，拿不到时回退 process.cwd()。 */
  resolveWorkingDir?: WorkingDirectoryResolver
}

export interface ExtractValue {
  mode: 'inline' | 'spilled'
  engine: string
  degraded: boolean
  handle: string
  verdict: string
  pages: number
  chars: number
  tokens_est?: number
  stats?: Record<string, number>
  outline?: TocItem[]
  empty_pages?: number[]
  issues?: string[]
  suggest?: string
  content?: string
}

const PARAMS_BASE: Omit<CacheParams, 'pages'> = { separator: PAGE_SEPARATOR }

/** 入上下文字符硬顶，来自防腐层 HOST_RESULT_CEILING（8192）。 */
export const INLINE_HARD_CEILING = HOST_RESULT_CEILING

/** spilled 判定块附带目录时的最大条数与总字符预算，防止目录本身把判定块撑大。 */
const RENDER_OUTLINE_MAX_ITEMS = 25
const RENDER_OUTLINE_MAX_CHARS = 1200

const schema = {
  type: 'object',
  properties: {
    mode: { type: 'string' },
    engine: { type: 'string' },
    degraded: { type: 'boolean' },
    handle: { type: 'string' },
    verdict: { type: 'string' },
    pages: { type: 'number' },
    chars: { type: 'number' },
    tokens_est: { type: 'number' },
    stats: { type: 'object' },
    outline: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          page: { type: 'number' },
          level: { type: 'number' },
          title: { type: 'string' },
        },
        required: ['page', 'level', 'title'],
      },
    },
    empty_pages: { type: 'array', items: { type: 'number' } },
    issues: { type: 'array', items: { type: 'string' } },
    suggest: { type: 'string' },
    content: { type: 'string' },
  },
  required: ['mode', 'engine', 'degraded', 'handle', 'verdict', 'pages', 'chars'],
}

/**
 * inline 判定必须用交付尺寸（含页标记的 body 长度），而不是剥离标记后的字符数。
 */
function spillOrInline(bodyChars: number, inlineLimit: number): 'inline' | 'spilled' {
  if (inlineLimit === 0) return 'spilled'
  return bodyChars <= inlineLimit ? 'inline' : 'spilled'
}

function formatOutlineLines(outline: readonly TocItem[]): string[] {
  const lines: string[] = []
  let chars = 0
  for (const item of outline.slice(0, RENDER_OUTLINE_MAX_ITEMS)) {
    const indent = '  '.repeat(Math.max(0, Math.min(3, item.level - 1)))
    const line = `${indent}P.${item.page} ${item.title}`
    if (chars + line.length + 1 > RENDER_OUTLINE_MAX_CHARS) {
      lines.push(`…（共 ${outline.length} 条标题，已省略其余）`)
      break
    }
    lines.push(line)
    chars += line.length + 1
  }
  if (outline.length > RENDER_OUTLINE_MAX_ITEMS && !lines.at(-1)?.startsWith('…')) {
    lines.push(`…（共 ${outline.length} 条标题，仅列前 ${RENDER_OUTLINE_MAX_ITEMS} 条）`)
  }
  return lines
}

function toValue(
  meta: Pick<CacheMeta, 'handle' | 'engine' | 'degraded' | 'verdict' | 'pages' | 'chars' | 'bodyChars' | 'stats' | 'issues' | 'score' | 'sourcePath' | 'outline' | 'emptyPageNumbers'>,
  body: string,
  inlineLimit: number,
  hybridUsable = false,
): ExtractValue {
  const mode = spillOrInline(meta.bodyChars ?? meta.chars, inlineLimit)
  const value: ExtractValue = {
    mode,
    engine: meta.engine,
    degraded: meta.degraded,
    handle: meta.handle,
    verdict: meta.verdict ?? 'unknown',
    pages: meta.pages,
    chars: meta.chars,
  }
  if (mode === 'spilled') {
    value.tokens_est = estimateTokens(body)
    const outline = meta.outline ?? extractOutline(body)
    if (outline.length > 0) value.outline = outline
  }
  if (meta.stats !== undefined) value.stats = meta.stats
  if (meta.emptyPageNumbers !== undefined && meta.emptyPageNumbers.length > 0) {
    value.empty_pages = meta.emptyPageNumbers
  }
  if (meta.issues !== undefined && meta.issues.length > 0) value.issues = meta.issues
  if (value.verdict === 'suspect') {
    const noText = (meta.stats?.nonspace_chars ?? 0) === 0
    const emptyPages = meta.emptyPageNumbers ?? []
    if (noText && hybridUsable === true) {
      value.suggest = `pdf_extract(path='${meta.sourcePath}', engine='hybrid')  # 扫描件：hybrid + OCR 约 25s/页；也可用 pdf_render 按页转图直接看`
    } else if (noText) {
      value.suggest = `pdf_render(path='${meta.sourcePath}', pages='1-3')  # 纯扫描件：按页转图查看`
    } else if (emptyPages.length > 0 && emptyPages.length < meta.pages) {
      const range = formatPageRanges(emptyPages)
      value.suggest = hybridUsable
        ? `仅对空页定向 OCR：pdf_extract(path='${meta.sourcePath}', pages='${range}', engine='hybrid')，或 pdf_render(path='${meta.sourcePath}', pages='${range}')`
        : `第 ${range} 页无文本层，可用 pdf_render(path='${meta.sourcePath}', pages='${range}') 按页转图，其余页用 pdf_read(handle='${meta.handle}')`
    } else {
      const page = (meta.stats?.first_empty_page ?? 0) > 0 ? meta.stats.first_empty_page : 1
      value.suggest = `pdf_read(handle='${meta.handle}', page=${page})`
    }
  }
  // 零文本（扫描件）时正文只有页标记，返回它纯属浪费上下文
  if (mode === 'inline' && (meta.stats?.nonspace_chars ?? 1) > 0) value.content = body
  return value
}

export function createExtractTool(deps: ExtractDeps): HostToolDefinition {
  return {
    name: 'pdf_extract',
    description: '读取 PDF 并返回正文与质量判定。转换后 ≤ inlineLimit（默认 6000 字符）的文件直接返回全文；更大的文件返回摘要、目录大纲与 handle，正文用 pdf_search 检索定位或 pdf_read 按页读取。',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'PDF 绝对路径或工作区相对路径' },
        pages: { type: 'string', description: '页范围，如 1-10；省略为全部。页码是原文页码' },
        password: { type: 'string', description: '加密 PDF 的打开密码（仅内存透传给转换引擎，绝不落盘或记入日志）' },
        engine: {
          type: 'string',
          enum: ['auto', 'fast', 'fallback', 'hybrid'],
          description: '指定引擎。auto（默认）按 fast → fallback 顺序自动选；hybrid 慢（8–10s/页，扫描件 + OCR 约 25s/页）但能读复杂表格与扫描件，需显式指定',
        },
        inlineLimit: { type: 'number', description: `入上下文字符上限，默认用配置值（6000），0 表示总是落盘；硬顶 ${INLINE_HARD_CEILING}` },
        force: { type: 'boolean', description: '忽略缓存重新转换', default: false },
      },
      required: ['path'],
    },
    output: {
      schema,
      render(_args, raw) {
        const value = raw as ExtractValue
        const head = [
          `pdf ${value.verdict}`,
          `${value.pages}页`,
          `${value.chars}字符`,
          value.tokens_est === undefined ? null : `~${value.tokens_est} tokens`,
          value.stats === undefined ? null : `${value.stats.tables ?? 0}表格`,
          value.stats === undefined ? null : `${value.stats.headings ?? 0}标题`,
          `engine=${value.engine}${value.degraded ? '(降级)' : ''}`,
        ].filter((part) => part !== null).join(' · ')
        const lines = [head, `handle=${value.handle}`]
        for (const issue of value.issues ?? []) lines.push(`- ${issue}`)
        if (value.suggest !== undefined) lines.push(`下一步：${value.suggest}`)
        if (value.outline !== undefined && value.outline.length > 0 && value.content === undefined) {
          lines.push('目录大纲：')
          for (const line of formatOutlineLines(value.outline)) lines.push(`  ${line}`)
        }
        if (value.content !== undefined) lines.push('', value.content)
        else if (value.verdict === 'suspect' || value.verdict === 'failed') {
          if ((value.stats?.nonspace_chars ?? 0) === 0) {
            lines.push('本引擎没有提取到文本，pdf_read 也读不到内容')
          } else {
            lines.push('正文未进上下文：用 pdf_search 检索定位，或 pdf_read 按页读取')
          }
        } else {
          lines.push('正文未进上下文：用 pdf_search 检索定位，或 pdf_read 按页读取')
        }
        return textBlock(lines.join('\n'))
      },
    },
    async execute(rawArgs, exec) {
      const args = rawArgs as { path?: unknown; pages?: unknown; password?: unknown; inlineLimit?: unknown; force?: unknown; engine?: unknown }
      if (typeof args.path !== 'string' || args.path.trim() === '') throw new Error('path 必填')
      const absPath = resolveInputPath(args.path, deps.resolveWorkingDir?.(exec.agent))
      const info = await stat(absPath).catch(() => null)
      if (info === null || !info.isFile()) throw new Error(`文件不存在或不是普通文件：${absPath}`)

      const params: CacheParams = {
        ...PARAMS_BASE,
        ...(typeof args.pages === 'string' && args.pages.trim() !== '' ? { pages: args.pages.trim() } : {}),
      }
      const password = typeof args.password === 'string' && args.password !== '' ? args.password : undefined
      const requestedInline = asNumber(args.inlineLimit)
      if (requestedInline !== undefined && requestedInline > INLINE_HARD_CEILING) {
        throw new Error(`inlineLimit 上限是 ${INLINE_HARD_CEILING} 字符：超过它会被 dsh 的 tool-result-pruner 截成"头+尾"并丢正文`)
      }
      const inlineLimit = requestedInline !== undefined && requestedInline >= 0
        ? requestedInline
        : deps.config.inlineLimit
      const cacheDir = expandHome(deps.config.cacheDir)

      const requested = typeof args.engine === 'string' ? args.engine.trim() : 'auto'
      const explicitEngine = requested === '' || requested === 'auto' ? undefined : requested as EngineName

      // 显式指定引擎时取出当前已注册引擎的 cacheSignature（不触发探测），防止修改 backendArgs 后错命中旧缓存
      const expectedSignature = explicitEngine === undefined
        ? undefined
        : deps.registry.list().find((item) => item.name === explicitEngine)?.cacheSignature

      const hybridUsable = async (): Promise<boolean> => {
        const probes = await deps.registry.probe(exec.signal)
        return probes.some((probe) => probe.name === 'hybrid' && probe.ok)
      }

      const fileSha256 = await sha256File(absPath)
      if (args.force !== true) {
        const hit = await lookupFile(cacheDir, fileSha256, params, explicitEngine, expectedSignature)
        if (hit !== null) return toValue(hit.meta, hit.body, inlineLimit, hit.meta.verdict === 'suspect' ? await hybridUsable() : false)
      }

      const engine = explicitEngine === undefined
        ? await deps.registry.select(exec.signal)
        : await deps.registry.selectNamed(explicitEngine, exec.signal)
      const converted = await engine.convert({
        absPath,
        ...(params.pages === undefined ? {} : { pages: params.pages }),
        ...(password === undefined ? {} : { password }),
        signal: exec.signal,
      })
      const metrics: Metrics = computeMetrics(converted.markdown)
      const judgment = judge(metrics, converted.engine, deps.config.judgeEnabled, params.pages !== undefined)
      const pageNumbers = splitPagesWithNumbers(converted.markdown).map((slice) => slice.page)
      const outline = extractOutline(converted.markdown)

      const engineSignature = engine.cacheSignature ?? ''
      const handle = cacheKey(fileSha256, converted.engine, converted.engineVersion, params, engineSignature)
      const meta: CacheMeta = {
        handle,
        engine: converted.engine,
        engineVersion: converted.engineVersion,
        ...(engineSignature === '' ? {} : { engineSignature }),
        degraded: converted.degraded,
        params,
        pages: metrics.pages,
        chars: metrics.chars,
        pageNumbers,
        bodyChars: converted.markdown.length,
        ...(outline.length > 0 ? { outline } : {}),
        ...(metrics.empty_page_numbers.length > 0 ? { emptyPageNumbers: metrics.empty_page_numbers } : {}),
        cachedAt: new Date().toISOString(),
        fileSha256,
        sourcePath: absPath,
        sourceSize: info.size,
        sourceMtimeMs: info.mtimeMs,
        stats: {
          replacement_ratio: round(metrics.replacement_ratio),
          control_ratio: round(metrics.control_ratio),
          private_use_ratio: round(metrics.private_use_ratio),
          cjk_ratio: round(metrics.cjk_ratio),
          question_run_max: metrics.question_run_max,
          avg_chars_per_line: round(metrics.avg_chars_per_line),
          single_char_line_ratio: round(metrics.single_char_line_ratio),
          line_end_punct_ratio: round(metrics.line_end_punct_ratio),
          page_char_variance: round(metrics.page_char_variance),
          empty_pages: metrics.empty_pages,
          empty_page_ratio: round(metrics.empty_page_ratio),
          head_cjk_ratio: round(metrics.head_cjk_ratio),
          nonspace_chars: metrics.nonspace_chars,
          first_empty_page: metrics.first_empty_page,
          image_only_hint: metrics.image_only_hint ? 1 : 0,
          last_page_ratio: round(metrics.last_page_ratio),
          tables: metrics.tables,
          headings: metrics.headings,
        },
        verdict: judgment.verdict,
        ...(judgment.issues.length > 0 ? { issues: judgment.issues } : {}),
        ...(judgment.verdict === 'suspect' ? { score: judgment.score } : {}),
      }
      await writeEntry(cacheDir, { handle, body: converted.markdown, meta })
      // 惰性缓存治理：不阻塞主结果，失败静默忽略
      await pruneCache(cacheDir, {
        maxCacheMB: deps.config.maxCacheMB,
        cacheTtlDays: deps.config.cacheTtlDays,
        keepHandle: handle,
      }).catch(() => undefined)
      const usable = meta.verdict === 'suspect' ? await hybridUsable() : false
      return toValue(meta, converted.markdown, inlineLimit, usable)
    },
  }
}

function round(value: number): number {
  if (!Number.isFinite(value)) return 0
  const rounded = Math.round(value * 10000) / 10000
  return Object.is(rounded, -0) ? 0 : rounded
}

export { paramsSignature }
export type { EngineError }
