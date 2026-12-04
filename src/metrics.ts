/**
 * 质量指标与结构大纲：全部从 Markdown 计算，不读上游 JSON（JSON 带 bbox，几十 MB）。
 * Markdown 自带结构标记：`#` 标题、`|` 表格、`- `/`1. ` 列表、页分隔符分页。
 */
import type { TocItem } from './cache.ts'
import { PAGE_MARK_PATTERN as PAGE_SEPARATOR, splitPages, splitPagesWithNumbers } from './pages.ts'

const CJK = /[\u3400-\u4DBF\u4E00-\u9FFF\uF900-\uFAFF\u3040-\u30FF\uAC00-\uD7AF]/
const CJK_ALL = /[\u3400-\u4DBF\u4E00-\u9FFF\uF900-\uFAFF\u3040-\u30FF\uAC00-\uD7AF]/g

export interface Metrics {
  /** 字符总数（不含页分隔符）。 */
  chars: number
  /** 非空白字符数：只有空白等于"没提取到任何内容"。 */
  nonspace_chars: number
  /** 页数（按分隔符切分）。 */
  pages: number
  /** 首部 2000 字符的 CJK 占比：用来区分"本该是中文却提取成乱码"与"本来就是英文文档"。 */
  head_cjk_ratio: number
  replacement_ratio: number
  control_ratio: number
  private_use_ratio: number
  cjk_ratio: number
  question_run_max: number
  avg_chars_per_line: number
  single_char_line_ratio: number
  line_end_punct_ratio: number
  page_char_variance: number
  empty_pages: number
  empty_page_ratio: number
  /** 第一个空页的原文页码；没有则为 0。 */
  first_empty_page: number
  /** 所有空页/纯图页的原文页码列表，用于定向按页 OCR/看图提示。 */
  empty_page_numbers: number[]
  last_page_ratio: number
  tables: number
  headings: number
  image_only_hint: boolean
}

function ratio(part: number, whole: number): number {
  return whole === 0 ? 0 : part / whole
}

function median(values: number[]): number {
  if (values.length === 0) return 0
  const sorted = [...values].sort((a, b) => a - b)
  const mid = Math.floor(sorted.length / 2)
  return sorted.length % 2 === 0 ? ((sorted[mid - 1] as number) + (sorted[mid] as number)) / 2 : (sorted[mid] as number)
}

function countCjk(text: string): number {
  return (text.match(CJK_ALL) ?? []).length
}

/**
 * 从 Markdown 正文抽取按原文页码标注的结构大纲（TOC）。
 * 过滤过长或纯符号的伪标题，控制单条长度，供大文件落盘判定块直接展示导航。
 */
export function extractOutline(markdown: string, maxItems = 40): TocItem[] {
  const items: TocItem[] = []
  const slices = splitPagesWithNumbers(markdown)
  for (const slice of slices) {
    for (const line of slice.text.split(/\r?\n/)) {
      const match = /^\s*(#{1,6})\s+(.+?)\s*$/.exec(line)
      if (match === null) continue
      const level = (match[1] as string).length
      const title = (match[2] as string).replace(/\s+#+\s*$/, '').replace(/\s+/g, ' ').trim()
      if (title === '' || title.length > 120) continue
      items.push({ page: slice.page, level, title })
      if (items.length >= maxItems) return items
    }
  }
  return items
}

/**
 * 将连续页码压缩成简短的 `--pages` 语法（如 `[3, 4, 5, 9]` → `"3-5,9"`）。
 */
export function formatPageRanges(pages: readonly number[], maxRanges = 8): string {
  if (pages.length === 0) return ''
  const sorted = [...new Set(pages)].sort((a, b) => a - b)
  const ranges: string[] = []
  let start = sorted[0] as number
  let prev = start
  for (let i = 1; i < sorted.length; i += 1) {
    const current = sorted[i] as number
    if (current === prev + 1) {
      prev = current
    } else {
      ranges.push(start === prev ? `${start}` : `${start}-${prev}`)
      start = current
      prev = current
    }
  }
  ranges.push(start === prev ? `${start}` : `${start}-${prev}`)
  if (ranges.length <= maxRanges) return ranges.join(',')
  return `${ranges.slice(0, maxRanges).join(',')}…（共${sorted.length}页）`
}

/**
 * 计算全部指标。
 * @param markdown - 含页分隔符的 Markdown。
 * @returns 指标对象；`tables`/`headings` 是正则计数。
 */
export function computeMetrics(markdown: string): Metrics {
  const text = markdown.replace(PAGE_SEPARATOR, '')
  const chars = text.length
  const pageSlices = splitPagesWithNumbers(markdown)
  const pageLengths = pageSlices.map((slice) => slice.text.trim().length)

  const lines = text.split(/\r?\n/).filter((line) => line.trim() !== '')
  const nonSpace = text.replace(/\s/g, '')

  const replacementChars = (text.match(/\uFFFD/g) ?? []).length
  let controlChars = 0
  for (const char of text) {
    const code = char.codePointAt(0) as number
    const isControl = (code < 0x20 && char !== '\n' && char !== '\t' && char !== '\r') || (code >= 0x7F && code <= 0x9F)
    if (isControl) controlChars += 1
  }
  const privateUse = (text.match(/[\uE000-\uF8FF]/g) ?? []).length

  const questionRun = Math.max(0, ...(text.match(/\?+/g) ?? []).map((run) => run.length))

  const avgCharsPerLine = lines.length === 0 ? 0 : lines.reduce((sum, line) => sum + line.length, 0) / lines.length
  const singleCharLines = lines.filter((line) => line.trim().length <= 1).length
  const punctLines = lines.filter((line) => /[。．.！!？?；;:：]$/.test(line.trim())).length

  const mean = pageLengths.length === 0 ? 0 : pageLengths.reduce((a, b) => a + b, 0) / pageLengths.length
  const variance = pageLengths.length === 0
    ? 0
    : pageLengths.reduce((sum, value) => sum + (value - mean) ** 2, 0) / pageLengths.length
  const cv = mean === 0 ? 0 : Math.sqrt(variance) / mean

  const emptyPageNumbers = pageSlices
    .filter((slice) => slice.text.trim().length < 20)
    .map((slice) => slice.page)
  const emptyPages = emptyPageNumbers.length
  const emptyPageRatio = ratio(emptyPages, pageLengths.length)
  const nonEmptyLengths = pageLengths.filter((length) => length >= 20)
  const pageMedian = median(nonEmptyLengths.length > 0 ? nonEmptyLengths : pageLengths)
  const lastPageRatio = pageMedian === 0 ? 0 : (pageLengths.at(-1) ?? 0) / pageMedian

  const tableLines = text.split(/\r?\n/).filter((line) => /^\s*\|/.test(line)).length
  const tables = tableLines > 0 ? text.split(/\r?\n/).reduce((count, line, index, all) => {
    const isRow = /^\s*\|/.test(line)
    const prevRow = index > 0 && /^\s*\|/.test(all[index - 1] as string)
    return isRow && !prevRow ? count + 1 : count
  }, 0) : 0
  const headings = (text.match(/^\s*#{1,6}\s+\S/gm) ?? []).length

  return {
    chars,
    nonspace_chars: nonSpace.length,
    pages: pageSlices.length,
    head_cjk_ratio: ratio(countCjk(text.slice(0, 2000).replace(/\s/g, '')), text.slice(0, 2000).replace(/\s/g, '').length),
    replacement_ratio: ratio(replacementChars, chars),
    control_ratio: ratio(controlChars, chars),
    private_use_ratio: ratio(privateUse, chars),
    cjk_ratio: ratio(countCjk(nonSpace), nonSpace.length),
    question_run_max: questionRun,
    avg_chars_per_line: avgCharsPerLine,
    single_char_line_ratio: ratio(singleCharLines, lines.length),
    line_end_punct_ratio: ratio(punctLines, lines.length),
    page_char_variance: cv,
    empty_pages: emptyPages,
    empty_page_ratio: emptyPageRatio,
    first_empty_page: emptyPageNumbers[0] ?? 0,
    empty_page_numbers: emptyPageNumbers,
    last_page_ratio: lastPageRatio,
    tables,
    headings,
    image_only_hint: emptyPageRatio > 0.2 || (pageSlices.length > 0 && chars / pageSlices.length < 100),
  }
}

/**
 * 粗略 token 估算：CJK 约 0.6 token/字符，其余约 0.25（≈4 字符/token，与宿主一致）。
 * 只用于判定块展示，不参与判定。
 */
export function estimateTokens(text: string): number {
  const cjk = (text.match(CJK_ALL) ?? []).length
  const rest = Math.max(0, text.length - cjk)
  return Math.round(cjk * 0.6 + rest * 0.25)
}

export { CJK }
export { splitPages, splitPagesWithNumbers }
export type { PageSlice } from './pages.ts'
export type { TocItem } from './cache.ts'
