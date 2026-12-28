/** `pdf_read`：只读缓存，按页 / 区间取正文，不重新转换。 */
import { readEntry, recentHandles } from '../cache.ts'
import { asNumber, expandHome } from '../args.ts'
import { splitPagesWithNumbers, type PageSlice } from '../pages.ts'
import type { PluginConfig } from '../config.ts'
import { HOST_RESULT_CEILING, HOST_RESULT_SAFE_BUDGET, textBlock } from '../host/tools.ts'
import type { HostToolDefinition } from '../host/types.ts'

export interface ReadDeps {
  config: PluginConfig
}

export interface ReadValue {
  handle: string
  from_page: number
  to_page: number
  pages: number
  chars: number
  truncated: boolean
  /** 截断时，下一次续读应传入的 offset。 */
  next_offset?: number
  remaining_from?: number
  remaining_to?: number
  content: string
}

/** handle 是 12 位十六进制；不做校验就能被 `../../x` 穿越出缓存目录。 */
const HANDLE_PATTERN = /^[0-9a-f]{12}$/

const schema = {
  type: 'object',
  properties: {
    handle: { type: 'string' },
    from_page: { type: 'number' },
    to_page: { type: 'number' },
    pages: { type: 'number' },
    chars: { type: 'number' },
    truncated: { type: 'boolean' },
    next_offset: { type: 'number' },
    remaining_from: { type: 'number' },
    remaining_to: { type: 'number' },
    content: { type: 'string' },
  },
  required: ['handle', 'from_page', 'to_page', 'pages', 'chars', 'truncated', 'content'],
}

/**
 * 按换行边界截断文本：尽量不在英文词或 Markdown 表格行中间硬劈，
 * 同时保证返回的 nextOffset = offset + slice.length 无缝续读。
 */
export function sliceAtLineBoundary(text: string, offset: number, maxChars: number): { slice: string; truncated: boolean; nextOffset?: number } {
  if (offset >= text.length) return { slice: '', truncated: false }
  const hardEnd = Math.min(text.length, offset + maxChars)
  if (hardEnd >= text.length) return { slice: text.slice(offset), truncated: false }

  // 在后半段窗口内找最后一个换行符，尽量保持整行与 Markdown 表格完整；整行超长时才硬切
  const raw = text.slice(offset, hardEnd)
  const minCut = Math.max(1, Math.floor(raw.length * 0.5))
  const lastNewline = raw.lastIndexOf('\n')
  const cutLen = lastNewline >= minCut ? lastNewline + 1 : raw.length
  const slice = raw.slice(0, cutLen)
  return {
    slice,
    truncated: true,
    nextOffset: offset + slice.length,
  }
}

/**
 * 按原始页码挑出要交付的页。
 * 页码来自页标记本身，不是数组下标；范围越界时抛错而不是悄悄夹取。
 */
export function selectPages(slices: PageSlice[], request: { page?: number; pageStart?: number; pageEnd?: number }): {
  picked: PageSlice[]
  from: number
  to: number
  available: number[]
} {
  const available = slices.map((slice) => slice.page)
  const lowest = available[0] ?? 1
  const highest = available.at(-1) ?? 0

  const want = (value: number, label: string): number => {
    const page = Math.trunc(value)
    if (!available.includes(page)) {
      throw new Error(`${label} ${page} 不在已提取的页范围内（可用 ${lowest}–${highest}，共 ${slices.length} 页）；用 pdf_extract 重新提取该页`)
    }
    return page
  }

  let from: number
  let to: number
  if (request.page !== undefined) {
    from = want(request.page, 'page')
    to = from
  } else {
    from = request.pageStart === undefined ? lowest : want(request.pageStart, 'pageStart')
    to = request.pageEnd === undefined ? highest : want(request.pageEnd, 'pageEnd')
    if (to < from) [from, to] = [to, from]
  }

  const picked = slices.filter((slice) => slice.page >= from && slice.page <= to)
  return { picked, from, to, available }
}

export function createReadTool(deps: ReadDeps): HostToolDefinition {
  return {
    name: 'pdf_read',
    description: '按 handle 读取 pdf_extract 已转换正文的指定页或页区间（页码是原文页码）。不重新转换；超出 maxChars 时按行边界截断并给出续读 offset。',
    isConcurrencySafe: () => true,
    parameters: {
      type: 'object',
      properties: {
        handle: { type: 'string', description: 'pdf_extract 返回的 handle' },
        page: { type: 'number', description: '单页页码（原文页码）' },
        pageStart: { type: 'number', description: '区间起始页（原文页码），配合 pageEnd 使用' },
        pageEnd: { type: 'number', description: '区间结束页（含，原文页码）' },
        maxChars: { type: 'number', description: `返回字符上限，默认 ${HOST_RESULT_SAFE_BUDGET}；硬顶 ${HOST_RESULT_CEILING}（超过会被 dsh 的 pruner 裁剪）` },
        offset: { type: 'number', description: '从所选范围的第几个字符开始返回，默认 0；截断后用 next_offset 续读' },
      },
      required: ['handle'],
    },
    output: {
      schema,
      render(_args, raw) {
        const value = raw as ReadValue
        const range = value.from_page === value.to_page ? `第 ${value.from_page} 页` : `第 ${value.from_page}–${value.to_page} 页`
        const head = `${value.handle} · ${range}（共 ${value.pages} 页，${value.chars} 字符）`
        let tail = ''
        if (value.truncated) {
          tail = value.next_offset !== undefined
            ? `\n[已截断：本页还有内容，用 offset=${value.next_offset} 续读]`
            : `\n[已截断：只返回了区间开头，用 offset=${value.chars} 续读同一区间]`
        }
        return textBlock(`${head}\n\n${value.content}${tail}`)
      },
    },
    async execute(rawArgs) {
      const args = rawArgs as {
        handle?: unknown
        page?: unknown
        pageStart?: unknown
        pageEnd?: unknown
        maxChars?: unknown
        offset?: unknown
      }
      const handle = typeof args.handle === 'string' ? args.handle.trim() : ''
      if (handle === '') throw new Error('handle 必填')
      if (!HANDLE_PATTERN.test(handle)) throw new Error(`handle "${handle}" 格式不对：应为 12 位十六进制（pdf_extract 返回的值）`)

      const requestedMax = asNumber(args.maxChars)
      if (requestedMax !== undefined && requestedMax > HOST_RESULT_CEILING) {
        throw new Error(`maxChars 上限是 ${HOST_RESULT_CEILING} 字符：超过它会被 dsh 的 tool-result-pruner 截成"头+尾"并静默跳过中段`)
      }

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

      const maxChars = requestedMax !== undefined && requestedMax > 0
        ? Math.trunc(requestedMax)
        : Math.min(deps.config.inlineLimit > 0 ? deps.config.inlineLimit : HOST_RESULT_SAFE_BUDGET, HOST_RESULT_SAFE_BUDGET)

      const selection = selectPages(numbered, {
        ...(asNumber(args.page) === undefined ? {} : { page: asNumber(args.page) as number }),
        ...(asNumber(args.pageStart) === undefined ? {} : { pageStart: asNumber(args.pageStart) as number }),
        ...(asNumber(args.pageEnd) === undefined ? {} : { pageEnd: asNumber(args.pageEnd) as number }),
      })

      const joined = selection.picked.map((slice) => `<!-- PAGE ${slice.page} -->\n${slice.text.trim()}`).join('\n')
      const offset = Math.max(0, Math.trunc(asNumber(args.offset) ?? 0))
      const { slice, truncated, nextOffset } = sliceAtLineBoundary(joined, offset, maxChars)

      const value: ReadValue = {
        handle,
        from_page: selection.from,
        to_page: selection.to,
        pages: numbered.length,
        chars: slice.length,
        truncated,
        content: slice,
      }
      if (truncated && nextOffset !== undefined) {
        value.next_offset = nextOffset
      }
      return value
    },
  }
}
