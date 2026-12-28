/**
 * `pdf_render`：基于 @hyzyla/pdfium 将指定 PDF 页渲染为 PNG 落盘，返回本地文件路径。
 * 遵循 DSH 工具输出规范：图片仅通过文件路径交付，绝不塞裸 base64 image 块进会话历史。
 */
import { mkdir, readFile, stat, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { HANDLE_LENGTH, readEntry, recentHandles, sha256File } from '../cache.ts'
import { asNumber, expandHome, resolveInputPath } from '../args.ts'
import { parsePageRange } from '../pages.ts'
import { encodeRgbaToPng } from '../png.ts'
import type { PluginConfig } from '../config.ts'
import { textBlock } from '../host/tools.ts'
import type { HostToolDefinition } from '../host/types.ts'
import type { WorkingDirectoryResolver } from '../host/working-directory.ts'

export interface RenderPdfiumPageLike {
  render(options?: { scale?: number; colorSpace?: 'RGBA' | 'Gray' | 'BGRA' }): Promise<{
    width: number
    height: number
    data: Uint8Array
  }>
  close?(): void
}

export interface RenderPdfiumDocumentLike {
  getPageCount(): number
  getPage(index: number): RenderPdfiumPageLike
  destroy(): void
}

export interface RenderPdfiumLibraryLike {
  loadDocument(data: Uint8Array, password?: string): Promise<RenderPdfiumDocumentLike>
}

export interface RenderDeps {
  config: PluginConfig
  /** 可选：按 exec.agent 解析会话级工作目录，拿不到时回退 process.cwd()。 */
  resolveWorkingDir?: WorkingDirectoryResolver
  /** 测试注入点；默认按需懒加载 @hyzyla/pdfium。 */
  libOf?: () => Promise<RenderPdfiumLibraryLike>
}

export interface RenderedPageInfo {
  page: number
  width: number
  height: number
  bytes: number
  path: string
  cached: boolean
}

export interface RenderValue {
  sourcePath: string
  totalPages: number
  scale: number
  rendered: RenderedPageInfo[]
}

const HANDLE_PATTERN = /^[0-9a-f]{12}$/
const DEFAULT_SCALE = 1.5
const MIN_SCALE = 0.5
const MAX_SCALE = 3.0
export const MAX_RENDER_PAGES = 5

let cachedRenderLib: Promise<RenderPdfiumLibraryLike> | null = null

async function defaultRenderLibrary(): Promise<RenderPdfiumLibraryLike> {
  cachedRenderLib ??= (async () => {
    const module = await import('@hyzyla/pdfium')
    const lib = await module.PDFiumLibrary.init()
    return lib as unknown as RenderPdfiumLibraryLike
  })()
  try {
    return await cachedRenderLib
  } catch (error) {
    cachedRenderLib = null
    throw error
  }
}

const schema = {
  type: 'object',
  properties: {
    sourcePath: { type: 'string' },
    totalPages: { type: 'number' },
    scale: { type: 'number' },
    rendered: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          page: { type: 'number' },
          width: { type: 'number' },
          height: { type: 'number' },
          bytes: { type: 'number' },
          path: { type: 'string' },
          cached: { type: 'boolean' },
        },
        required: ['page', 'width', 'height', 'bytes', 'path', 'cached'],
      },
    },
  },
  required: ['sourcePath', 'totalPages', 'scale', 'rendered'],
}

export function createRenderTool(deps: RenderDeps): HostToolDefinition {
  const libOf = deps.libOf ?? defaultRenderLibrary

  return {
    name: 'pdf_render',
    description: `将 PDF 指定页渲染为 PNG 图片落盘并返回文件路径（基于 pdfium WASM，无需 docling/OCR）。适合查看扫描件、图表、公式或复杂排版；单次最多 ${MAX_RENDER_PAGES} 页。`,
    parameters: {
      type: 'object',
      properties: {
        handle: { type: 'string', description: 'pdf_extract 返回的 12 位 handle（与 path 二选一）' },
        path: { type: 'string', description: 'PDF 绝对路径或工作区相对路径（与 handle 二选一）' },
        page: { type: 'number', description: '单页原文页码（1 起）；与 pages 均省略时默认第 1 页' },
        pages: { type: 'string', description: `页范围，如 "1-3" 或 "2,5"；单次最多 ${MAX_RENDER_PAGES} 页` },
        scale: { type: 'number', description: `渲染缩放倍数（1.0≈72dpi，默认 ${DEFAULT_SCALE}，范围 ${MIN_SCALE}–${MAX_SCALE}）` },
        password: { type: 'string', description: '加密 PDF 的打开密码（仅内存透传，绝不落盘或记入日志）' },
      },
      required: [],
    },
    output: {
      schema,
      render(_args, raw) {
        const value = raw as RenderValue
        const lines = [
          `pdf render ok · 共 ${value.totalPages} 页 · 已输出 ${value.rendered.length} 页（scale=${value.scale}）`,
        ]
        for (const item of value.rendered) {
          const kb = (item.bytes / 1024).toFixed(1)
          lines.push(`- P.${item.page} (${item.width}x${item.height}, ${kb} KB${item.cached ? ', 缓存' : ''}): ${item.path}`)
        }
        return textBlock(lines.join('\n'))
      },
    },
    async execute(rawArgs, exec) {
      const args = rawArgs as {
        handle?: unknown
        path?: unknown
        page?: unknown
        pages?: unknown
        scale?: unknown
        password?: unknown
      }

      const cacheDir = expandHome(deps.config.cacheDir)
      const handleInput = typeof args.handle === 'string' ? args.handle.trim() : ''
      const pathInput = typeof args.path === 'string' ? args.path.trim() : ''

      if (handleInput === '' && pathInput === '') {
        throw new Error('handle 与 path 必须至少提供一个')
      }

      let sourcePath: string
      let outputDir: string
      if (handleInput !== '') {
        if (!HANDLE_PATTERN.test(handleInput)) {
          throw new Error(`handle "${handleInput}" 格式不对：应为 12 位十六进制`)
        }
        const entry = await readEntry(cacheDir, handleInput)
        if (entry === null) {
          const recent = await recentHandles(cacheDir, 5)
          const hint = recent.length > 0 ? `最近可用的 handle：${recent.join(', ')}` : '缓存里没有可用条目，请直接传 path'
          throw new Error(`handle "${handleInput}" 不存在。${hint}`)
        }
        sourcePath = entry.meta.sourcePath
        outputDir = join(cacheDir, handleInput, 'pages')
      } else {
        sourcePath = resolveInputPath(pathInput, deps.resolveWorkingDir?.(exec.agent))
        const info = await stat(sourcePath).catch(() => null)
        if (info === null || !info.isFile()) {
          throw new Error(`文件不存在或不是普通文件：${sourcePath}`)
        }
        const sha = await sha256File(sourcePath)
        outputDir = join(cacheDir, 'renders', sha.slice(0, HANDLE_LENGTH))
      }

      const rawScale = asNumber(args.scale)
      const scale = rawScale === undefined
        ? DEFAULT_SCALE
        : Math.round(Math.min(MAX_SCALE, Math.max(MIN_SCALE, rawScale)) * 100) / 100
      const password = typeof args.password === 'string' && args.password !== '' ? args.password : undefined

      const data = await readFile(sourcePath).catch((error: unknown) => {
        throw new Error(`读取 PDF 失败：${error instanceof Error ? error.message : String(error)}`)
      })

      const library = await libOf()
      let document: RenderPdfiumDocumentLike
      try {
        document = await library.loadDocument(data, password)
      } catch (error) {
        const msg = error instanceof Error ? error.message : String(error)
        if (/password|encrypted/i.test(msg)) {
          throw new Error(`PDF 已加密或密码不正确，请传入 password 参数：${msg}`)
        }
        throw new Error(`无法解析为 PDF：${msg}`)
      }

      try {
        const totalPages = document.getPageCount()
        if (totalPages === 0) throw new Error('PDF 里没有任何页面')

        let targetPages: number[]
        const singlePage = asNumber(args.page)
        const pagesStr = typeof args.pages === 'string' ? args.pages.trim() : ''
        if (singlePage !== undefined) {
          const p = Math.trunc(singlePage)
          if (p < 1 || p > totalPages) {
            throw new Error(`page ${p} 超出范围（本文档共 ${totalPages} 页）`)
          }
          targetPages = [p]
        } else if (pagesStr !== '') {
          targetPages = [...parsePageRange(pagesStr, totalPages)].sort((a, b) => a - b)
          if (targetPages.length === 0) {
            throw new Error(`页范围 "${pagesStr}" 没有命中任何页（本文档共 ${totalPages} 页）`)
          }
        } else {
          targetPages = [1]
        }

        if (targetPages.length > MAX_RENDER_PAGES) {
          throw new Error(`单次最多渲染 ${MAX_RENDER_PAGES} 页（当前请求 ${targetPages.length} 页）；请分批指定 pages`)
        }

        await mkdir(outputDir, { recursive: true })
        const scaleTag = String(scale).replace('.', '_')
        const rendered: RenderedPageInfo[] = []

        for (const pageNo of targetPages) {
          if (exec.signal.aborted) throw new Error('渲染被取消')
          const outPath = join(outputDir, `page-${pageNo}-s${scaleTag}.png`)
          const existing = await stat(outPath).catch(() => null)
          if (existing !== null && existing.isFile() && existing.size > 24) {
            // 从 PNG IHDR 读取宽高（偏移 16..24），免去重绘
            const header = await readFile(outPath).then((buf) => buf.subarray(0, 24)).catch(() => null)
            const width = header !== null && header.length >= 24 ? header.readUInt32BE(16) : 0
            const height = header !== null && header.length >= 24 ? header.readUInt32BE(20) : 0
            rendered.push({ page: pageNo, width, height, bytes: existing.size, path: outPath, cached: true })
            continue
          }

          const pageHandle = document.getPage(pageNo - 1)
          try {
            const bitmap = await pageHandle.render({ scale, colorSpace: 'RGBA' })
            const png = encodeRgbaToPng(bitmap.width, bitmap.height, bitmap.data)
            await writeFile(outPath, png)
            rendered.push({
              page: pageNo,
              width: bitmap.width,
              height: bitmap.height,
              bytes: png.length,
              path: outPath,
              cached: false,
            })
          } finally {
            pageHandle.close?.()
          }
        }

        return {
          sourcePath,
          totalPages,
          scale,
          rendered,
        } satisfies RenderValue
      } finally {
        document.destroy()
      }
    },
  }
}
