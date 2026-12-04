/** 结果落盘：sha256 键、handle 寻址、按文件反查的多引擎索引与惰性淘汰治理。 */
import { createHash } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { mkdir, readFile, readdir, rename, rm, stat, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join, resolve as resolvePath } from 'node:path'

export const HANDLE_LENGTH = 12
const RECENT_LIMIT = 200
const HANDLE_DIR_PATTERN = /^[0-9a-f]{12}$/

export interface CacheParams {
  pages?: string
  separator: string
}

export interface CacheEntryRef {
  handle: string
  engine: string
  engineVersion: string
  /** 引擎额外指纹（如 hybrid 的 url + backendArgs），用于防止切参数后错命中旧缓存。 */
  engineSignature?: string
  params: CacheParams
  pages: number
  chars: number
  degraded: boolean
  cachedAt: string
}

export interface FileIndex {
  fileSha256: string
  entries: CacheEntryRef[]
}

export interface TocItem {
  page: number
  level: number
  title: string
}

export interface CacheMeta extends CacheEntryRef {
  fileSha256: string
  sourcePath: string
  sourceSize: number
  sourceMtimeMs: number
  /** 正文里实际出现的原始页码（有序）。pdf_read 靠它把页码映射到正文位置。 */
  pageNumbers: number[]
  /** 正文交付尺寸：含页标记的 body.md 字符数。inline 判定必须用它，不能用剥离标记后的 chars。 */
  bodyChars: number
  /** 文档结构大纲（按原文页码与标题层级抽取）。 */
  outline?: TocItem[]
  /** 空页/纯图页的原文页码列表，用于定向按页 OCR 提示。 */
  emptyPageNumbers?: number[]
  stats: Record<string, number>
  issues?: string[]
  score?: number
  verdict?: string
}

export interface CacheEntry {
  dir: string
  body: string
  meta: CacheMeta
}

/** `~` 展开，与宿主一致优先 DSH_HOME。 */
export function expandHome(input: string): string {
  if (!input.startsWith('~')) return resolvePath(input)
  const home = process.env.DSH_HOME ?? homedir()
  return resolvePath(`${home}${input.slice(1)}`)
}

/** 稳定序列化参数：键序固定，避免同样参数算出不同签名。 */
export function paramsSignature(params: CacheParams): string {
  return JSON.stringify({ pages: params.pages ?? '', separator: params.separator })
}

/**
 * 算 handle：内容 + 引擎指纹 + 参数指纹，取前 12 位十六进制。
 * 引擎指纹必须参与：否则换引擎或换后端参数后会命中旧结果。
 */
export function cacheKey(
  fileSha256: string,
  engine: string,
  engineVersion: string,
  params: CacheParams,
  engineSignature = '',
): string {
  return createHash('sha256')
    .update(`${fileSha256}:${engine}:${engineVersion}:${engineSignature}:${paramsSignature(params)}`)
    .digest('hex')
    .slice(0, HANDLE_LENGTH)
}

/** 流式算文件 sha256。 */
export async function sha256File(path: string): Promise<string> {
  const hash = createHash('sha256')
  await new Promise<void>((resolve, reject) => {
    const stream = createReadStream(path)
    stream.on('data', (chunk) => hash.update(chunk))
    stream.on('error', reject)
    stream.on('end', () => resolve())
  })
  return hash.digest('hex')
}

const indexDir = (cacheDir: string): string => join(cacheDir, 'index')
const fileIndexPath = (cacheDir: string, fileSha256: string): string => join(indexDir(cacheDir), `${fileSha256.slice(0, HANDLE_LENGTH)}.json`)
const recentPath = (cacheDir: string): string => join(indexDir(cacheDir), '_recent.json')

async function readJson<T>(path: string): Promise<T | null> {
  try {
    return JSON.parse(await readFile(path, 'utf8')) as T
  } catch {
    return null
  }
}

let tempCounter = 0

/** 同一路径的读改写串行化：并发 pdf_extract 否则会互相覆盖索引。 */
const writeQueues = new Map<string, Promise<unknown>>()

function serialize<T>(key: string, task: () => Promise<T>): Promise<T> {
  const previous = writeQueues.get(key) ?? Promise.resolve()
  const next = previous.then(task, task)
  writeQueues.set(key, next.catch(() => undefined))
  return next
}

async function writeJson(path: string, value: unknown): Promise<void> {
  await mkdir(join(path, '..'), { recursive: true })
  const payload = JSON.stringify(value, null, 2)
  for (let attempt = 0; attempt < 3; attempt += 1) {
    tempCounter += 1
    const tmp = `${path}.${process.pid}.${tempCounter}.tmp`
    try {
      await writeFile(tmp, payload, 'utf8')
      await rename(tmp, path)
      return
    } catch (error) {
      const code = (error as { code?: string }).code
      if (code !== 'ENOENT' && code !== 'EPERM' && code !== 'EBUSY') throw error
    }
  }
  throw new Error(`无法写入 ${path}：重试 3 次仍失败`)
}

/** 写入一次转换结果并更新索引（绝不写入密码等敏感输入）。 */
export async function writeEntry(cacheDir: string, entry: { handle: string; body: string; meta: CacheMeta }): Promise<void> {
  const dir = join(cacheDir, entry.handle)
  await mkdir(dir, { recursive: true })
  await writeFile(join(dir, 'body.md'), entry.body, 'utf8')
  await writeJson(join(dir, 'meta.json'), entry.meta)
  await writeJson(join(dir, 'source.json'), {
    path: entry.meta.sourcePath,
    size: entry.meta.sourceSize,
    mtimeMs: entry.meta.sourceMtimeMs,
    sha256: entry.meta.fileSha256,
    params: entry.meta.params,
  })

  const ref: CacheEntryRef = {
    handle: entry.meta.handle,
    engine: entry.meta.engine,
    engineVersion: entry.meta.engineVersion,
    ...(entry.meta.engineSignature === undefined ? {} : { engineSignature: entry.meta.engineSignature }),
    params: entry.meta.params,
    pages: entry.meta.pages,
    chars: entry.meta.chars,
    degraded: entry.meta.degraded,
    cachedAt: entry.meta.cachedAt,
  }
  const indexPath = fileIndexPath(cacheDir, entry.meta.fileSha256)
  await serialize(indexPath, async () => {
    const index = (await readJson<FileIndex>(indexPath)) ?? { fileSha256: entry.meta.fileSha256, entries: [] }
    index.entries = [...index.entries.filter((item) => item.handle !== ref.handle), ref]
    await writeJson(indexPath, index)
  })

  const recentFile = recentPath(cacheDir)
  await serialize(recentFile, async () => {
    const recent = (await readJson<CacheEntryRef[]>(recentFile)) ?? []
    await writeJson(recentFile, [ref, ...recent.filter((item) => item.handle !== ref.handle)].slice(0, RECENT_LIMIT))
  })
}

/**
 * 按文件内容与参数查缓存：命中返回最新一份，**不触发任何引擎探测**。
 * 显式指定 engine 与 engineSignature 时同时校验指纹，防止切换后端参数（如 --force-ocr）后错命中旧条目。
 */
export async function lookupFile(
  cacheDir: string,
  fileSha256: string,
  params: CacheParams,
  engine?: string,
  engineSignature?: string,
): Promise<CacheEntry | null> {
  const index = await readJson<FileIndex>(fileIndexPath(cacheDir, fileSha256))
  if (index === null) return null
  const signature = paramsSignature(params)
  const matches = index.entries.filter((entry) => paramsSignature(entry.params) === signature
    && (engine === undefined || entry.engine === engine)
    && (engineSignature === undefined || (entry.engineSignature ?? '') === engineSignature))
  if (matches.length === 0) return null
  matches.sort((a, b) => (a.cachedAt < b.cachedAt ? 1 : a.cachedAt > b.cachedAt ? -1 : 0))
  for (const candidate of matches) {
    const entry = await readEntry(cacheDir, candidate.handle)
    if (entry !== null) return entry
  }
  return null
}

/** 按 handle 读缓存。 */
export async function readEntry(cacheDir: string, handle: string): Promise<CacheEntry | null> {
  const dir = join(cacheDir, handle)
  const meta = await readJson<CacheMeta>(join(dir, 'meta.json'))
  if (meta === null) return null
  const body = await readFile(join(dir, 'body.md'), 'utf8').catch(() => null)
  if (body === null) return null
  return { dir, body, meta }
}

/** 最近若干 handle，用于"handle 不存在"时给模型可用选项。 */
export async function recentHandles(cacheDir: string, limit = 5): Promise<string[]> {
  const recent = (await readJson<CacheEntryRef[]>(recentPath(cacheDir))) ?? []
  return recent.slice(0, limit).map((entry) => entry.handle)
}

async function dirSizeBytes(dir: string): Promise<number> {
  let total = 0
  const entries = await readdir(dir, { withFileTypes: true }).catch(() => [])
  for (const entry of entries) {
    const full = join(dir, entry.name)
    if (entry.isDirectory()) {
      total += await dirSizeBytes(full)
    } else {
      const info = await stat(full).catch(() => null)
      total += info?.size ?? 0
    }
  }
  return total
}

/** 缓存目录总条目数与磁盘占用（含渲染出的页面 PNG）。 */
export async function cacheSize(cacheDir: string): Promise<{ entries: number; bytes: number }> {
  const dirs = await readdir(cacheDir, { withFileTypes: true }).catch(() => [])
  let entries = 0
  let bytes = 0
  for (const dir of dirs) {
    if (!dir.isDirectory() || dir.name === 'index') continue
    if (!HANDLE_DIR_PATTERN.test(dir.name) && dir.name !== 'renders') continue
    const full = join(cacheDir, dir.name)
    if (dir.name === 'renders') {
      bytes += await dirSizeBytes(full)
      continue
    }
    const meta = await readJson<CacheMeta>(join(full, 'meta.json'))
    if (meta === null) continue
    entries += 1
    bytes += await dirSizeBytes(full)
  }
  return { entries, bytes }
}

export interface PruneOptions {
  /** 磁盘占用上限（MB），0 表示不限制。 */
  maxCacheMB?: number
  /** 过期天数，0 表示不过期。 */
  cacheTtlDays?: number
  /** 当前刚写入、受保护不被淘汰的 handle。 */
  keepHandle?: string
  /** 当前时间（毫秒，供单测注入）。 */
  nowMs?: number
}

export interface PruneReport {
  removedHandles: string[]
  reclaimedBytes: number
}

/**
 * 惰性缓存治理：先按 TTL 清过期条目，再按 cachedAt 从旧到新清理直到体积回到上限以内。
 */
export async function pruneCache(cacheDir: string, options: PruneOptions): Promise<PruneReport> {
  const maxBytes = options.maxCacheMB !== undefined && options.maxCacheMB > 0
    ? options.maxCacheMB * 1024 * 1024
    : 0
  const ttlMs = options.cacheTtlDays !== undefined && options.cacheTtlDays > 0
    ? options.cacheTtlDays * 24 * 60 * 60 * 1000
    : 0
  if (maxBytes === 0 && ttlMs === 0) return { removedHandles: [], reclaimedBytes: 0 }

  const now = options.nowMs ?? Date.now()
  const dirs = await readdir(cacheDir, { withFileTypes: true }).catch(() => [])
  const items: Array<{ handle: string; dir: string; cachedAtMs: number; bytes: number }> = []

  for (const dir of dirs) {
    if (!dir.isDirectory() || !HANDLE_DIR_PATTERN.test(dir.name)) continue
    const full = join(cacheDir, dir.name)
    const meta = await readJson<CacheMeta>(join(full, 'meta.json'))
    const dirStat = await stat(full).catch(() => null)
    const parsedTime = meta?.cachedAt !== undefined ? Date.parse(meta.cachedAt) : Number.NaN
    const cachedAtMs = Number.isFinite(parsedTime) ? parsedTime : (dirStat?.mtimeMs ?? 0)
    const bytes = await dirSizeBytes(full)
    items.push({ handle: dir.name, dir: full, cachedAtMs, bytes })
  }

  // 最旧的排前面，便于按 LRU/FIFO 淘汰
  items.sort((a, b) => a.cachedAtMs - b.cachedAtMs)

  const removed = new Set<string>()
  let reclaimedBytes = 0
  let totalBytes = items.reduce((sum, item) => sum + item.bytes, 0)

  const removeItem = async (item: { handle: string; dir: string; bytes: number }): Promise<void> => {
    if (item.handle === options.keepHandle || removed.has(item.handle)) return
    await rm(item.dir, { recursive: true, force: true }).catch(() => undefined)
    removed.add(item.handle)
    reclaimedBytes += item.bytes
    totalBytes = Math.max(0, totalBytes - item.bytes)
  }

  if (ttlMs > 0) {
    for (const item of items) {
      if (now - item.cachedAtMs > ttlMs) await removeItem(item)
    }
  }

  if (maxBytes > 0 && totalBytes > maxBytes) {
    for (const item of items) {
      if (totalBytes <= maxBytes) break
      await removeItem(item)
    }
  }

  if (removed.size > 0) {
    const recentFile = recentPath(cacheDir)
    await serialize(recentFile, async () => {
      const recent = await readJson<CacheEntryRef[]>(recentFile)
      if (recent === null) return
      const filtered = recent.filter((entry) => !removed.has(entry.handle))
      if (filtered.length !== recent.length) await writeJson(recentFile, filtered)
    })
  }

  return { removedHandles: [...removed], reclaimedBytes }
}
