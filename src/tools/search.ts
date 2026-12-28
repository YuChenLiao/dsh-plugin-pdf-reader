/** `pdf_search`：在已缓存正文中做关键词/正则检索，返回命中页码与上下文片段（毫秒级、零 JVM）。 */
import { readEntry, recentHandles } from '../cache.ts'
import { asNumber, expandHome } from '../args.ts'
import { splitPagesWithNumbers } from '../pages.ts'
import type { PluginConfig } from '../config.ts'
import { HOST_RESULT_SAFE_BUDGET, textBlock } from '../host/tools.ts'
import type { HostToolDefinition } from '../host/types.ts'

export interface SearchDeps {
  config: PluginConfig
}

export interface SearchMatch {
  page: number
  match: string
  snippet: string
}

export interface SearchValue {
  handle: string
  query: string
  regex: boolean
  caseSensitive: boolean
  total_matches: number
  matched_pages: number[]
  truncated: boolean
  matches: SearchMatch[]
}

const HANDLE_PATTERN = /^[0-9a-f]{12}$/
const DEFAULT_MAX_MATCHES = 20
const MAX_MATCHES_CAP = 50
const DEFAULT_CONTEXT_CHARS = 80
const MAX_CONTEXT_CHARS = 200

const schema = {
  type: 'object',
  properties: {
    handle: { type: 'string' },
    query: { type: 'string' },
    regex: { type: 'boolean' },
    caseSensitive: { type: 'boolean' },
    total_matches: { type: 'number' },
    matched_pages: { type: 'array', items: { type: 'number' } },
    truncated: { type: 'boolean' },
    matches: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          page: { type: 'number' },
          match: { type: 'string' },
          snippet: { type: 'string' },
        },
        required: ['page', 'match', 'snippet'],
      },
    },
  },
  required: ['handle', 'query', 'regex', 'caseSensitive', 'total_matches', 'matched_pages', 'truncated', 'matches'],
}

function escapeRegExp(literal: string): string {
  return literal.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

function buildPattern(query: string, regex: boolean, caseSensitive: boolean): RegExp {
  const source = regex ? query : escapeRegExp(query)
  const flags = caseSensitive ? 'g' : 'gi'
  try {
    return new RegExp(source, flags)
  } catch (error) {
    throw new Error(`正则表达式无效 "${query}"：${error instanceof Error ? error.message : String(error)}`)
  }
}

function cleanSnippet(raw: string): string {
  return raw.replace(/\s+/g, ' ').trim()
}

export function createSearchTool(deps: SearchDeps): HostToolDefinition {
  return {
    name: 'pdf_search',
    description: '在 pdf_extract 已缓存的正文中检索关键词或正则表达式，返回命中页码与上下文片段（不重新转换、毫秒级）。大文件先检索定位页码，再用 pdf_read 精读。',
    isConcurrencySafe: () => true,
    parameters: {
      type: 'object',
      properties: {
        handle: { type: 'string', description: 'pdf_extract 返回的 12 位 handle' },
        query: { type: 'string', description: '检索关键词或正则表达式' },
        regex: { type: 'boolean', description: '是否将 query 作为正则表达式解析，默认 false' },
        caseSensitive: { type: 'boolean', description: '是否区分大小写，默认 false' },
        maxMatches: { type: 'number', description: `最多返回几条命中，默认 ${DEFAULT_MAX_MATCHES}，上限 ${MAX_MATCHES_CAP}` },
        contextChars: { type: 'number', description: `命中前后各保留多少字符上下文，默认 ${DEFAULT_CONTEXT_CHARS}，上限 ${MAX_CONTEXT_CHARS}` },
      },
      required: ['handle', 'query'],
    },
    output: {
      schema,
      render(_args, raw) {
        const value = raw as SearchValue
        if (value.total_matches === 0) {
          return textBlock(`${value.handle} · 未找到匹配 "${value.query}" 的内容`)
        }
        const pageList = value.matched_pages.map((p) => `P.${p}`).join(', ')
        const lines = [
          `${value.handle} · 检索 "${value.query}" 命中 ${value.total_matches} 处（页码：${pageList}）`,
        ]
        for (const item of value.matches) {
          lines.push(`- [P.${item.page}] ${item.snippet}`)
        }
        if (value.truncated) {
          lines.push(`[结果已截断：仅展示前 ${value.matches.length}/${value.total_matches} 条，可用更精确的 query 或 pdf_read 按页查看]`)
        }
        return textBlock(lines.join('\n'))
      },
    },
    async execute(rawArgs) {
      const args = rawArgs as {
        handle?: unknown
        query?: unknown
        regex?: unknown
        caseSensitive?: unknown
        maxMatches?: unknown
        contextChars?: unknown
      }
      const handle = typeof args.handle === 'string' ? args.handle.trim() : ''
      if (handle === '') throw new Error('handle 必填')
      if (!HANDLE_PATTERN.test(handle)) throw new Error(`handle "${handle}" 格式不对：应为 12 位十六进制（pdf_extract 返回的值）`)

      const query = typeof args.query === 'string' ? args.query : ''
      if (query.trim() === '') throw new Error('query 必填且不能为空白')

      const regex = args.regex === true
      const caseSensitive = args.caseSensitive === true
      const reqMax = asNumber(args.maxMatches)
      const maxMatches = reqMax !== undefined && reqMax > 0
        ? Math.min(MAX_MATCHES_CAP, Math.trunc(reqMax))
        : DEFAULT_MAX_MATCHES
      const reqCtx = asNumber(args.contextChars)
      const contextChars = reqCtx !== undefined && reqCtx >= 0
        ? Math.min(MAX_CONTEXT_CHARS, Math.trunc(reqCtx))
        : DEFAULT_CONTEXT_CHARS

      const pattern = buildPattern(query, regex, caseSensitive)

      const cacheDir = expandHome(deps.config.cacheDir)
      const entry = await readEntry(cacheDir, handle)
      if (entry === null) {
        const recent = await recentHandles(cacheDir, 5)
        const hint = recent.length > 0 ? `最近可用的 handle：${recent.join(', ')}` : '缓存目录里还没有任何转换结果，先调用 pdf_extract'
        throw new Error(`handle "${handle}" 不存在。${hint}`)
      }

      const slices = splitPagesWithNumbers(entry.body)
      const known = entry.meta.pageNumbers
      const numbered = known !== undefined && known.length === slices.length
        ? slices.map((slice, index) => ({ page: known[index] as number, text: slice.text }))
        : slices

      const matches: SearchMatch[] = []
      const matchedPages = new Set<number>()
      let totalMatches = 0
      let budgetUsed = 200 // 为头部与页码列表预留
      let truncated = false

      for (const slice of numbered) {
        const text = slice.text
        pattern.lastIndex = 0
        for (let hit = pattern.exec(text); hit !== null; hit = pattern.exec(text)) {
          totalMatches += 1
          matchedPages.add(slice.page)
          if (matches.length < maxMatches && !truncated) {
            const start = Math.max(0, hit.index - contextChars)
            const end = Math.min(text.length, hit.index + hit[0].length + contextChars)
            const prefix = start > 0 ? '…' : ''
            const suffix = end < text.length ? '…' : ''
            const snippet = `${prefix}${cleanSnippet(text.slice(start, end))}${suffix}`
            const lineCost = snippet.length + 16
            if (budgetUsed + lineCost > HOST_RESULT_SAFE_BUDGET) {
              truncated = true
            } else {
              matches.push({ page: slice.page, match: hit[0], snippet })
              budgetUsed += lineCost
            }
          } else {
            truncated = true
          }
          // 防零宽正则死循环
          if (hit[0].length === 0) pattern.lastIndex += 1
        }
      }

      return {
        handle,
        query,
        regex,
        caseSensitive,
        total_matches: totalMatches,
        matched_pages: [...matchedPages].sort((a, b) => a - b),
        truncated,
        matches,
      } satisfies SearchValue
    },
  }
}
