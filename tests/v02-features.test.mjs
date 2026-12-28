import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { mkdtemp, readFile, writeFile } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import {
  cacheKey,
  CONFIG_DEFAULTS,
  createEngineRegistry,
  createExtractTool,
  createPingTool,
  createReadTool,
  createRenderTool,
  createSearchTool,
  expandHome,
  encodeRgbaToPng,
  extractOutline,
  formatPageRanges,
  lookupFile,
  MAX_RENDER_PAGES,
  pruneCache,
  readEntry,
  recentHandles,
  sliceAtLineBoundary,
  writeEntry,
} from '../lib/index.js'

const params = { separator: '<!-- PAGE %page-number% -->' }
const signal = () => ({ signal: new AbortController().signal })
const page = (n, text) => `<!-- PAGE ${n} -->\n\n${text}`

test('lookupFile 比对 engineSignature：hybrid 开 --force-ocr 后不再命中旧的非 OCR 缓存', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'pdfsig-'))
  const file = join(dir, 'doc.pdf')
  await writeFile(file, 'same-pdf-content')

  let sig = JSON.stringify({ url: 'http://127.0.0.1:5002', args: [] })
  let calls = 0
  const registry = createEngineRegistry()
  registry.register({
    name: 'hybrid',
    priority: 10,
    version: '2.5.20',
    explicitOnly: true,
    get cacheSignature() {
      return sig
    },
    async available() { return { ok: true } },
    async convert() {
      calls += 1
      return { markdown: page(1, `run-${calls}`), engine: 'hybrid', engineVersion: '2.5.20', degraded: false }
    },
  })

  const tool = createExtractTool({ registry, config: { ...CONFIG_DEFAULTS, cacheDir: dir } })
  const first = await tool.execute({ path: file, engine: 'hybrid' }, signal())
  assert.equal(calls, 1)
  assert.match(first.content, /run-1/)

  // 同指纹再次调用 → 命中缓存
  const second = await tool.execute({ path: file, engine: 'hybrid' }, signal())
  assert.equal(calls, 1)
  assert.equal(second.handle, first.handle)

  // 切换后端参数加上 --force-ocr → cacheSignature 变化，绝不命中旧缓存
  sig = JSON.stringify({ url: 'http://127.0.0.1:5002', args: ['--force-ocr'] })
  const third = await tool.execute({ path: file, engine: 'hybrid' }, signal())
  assert.equal(calls, 2)
  assert.notEqual(third.handle, first.handle)
  assert.match(third.content, /run-2/)
})

test('pdf_read 超过 8192 的 maxChars 直接报错拒绝', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'pdfread-cap-'))
  const tool = createReadTool({ config: { ...CONFIG_DEFAULTS, cacheDir: dir } })
  await assert.rejects(
    tool.execute({ handle: 'a'.repeat(12), maxChars: 20000 }, signal()),
    /maxChars 上限是 8192/,
  )
})

test('sliceAtLineBoundary 按换行边界截断且续读无缝拼接回原文', () => {
  const lines = Array.from({ length: 10 }, (_, i) => `| col1-${i} | col2-${i} | value-${i} |`)
  const full = lines.join('\n')
  let offset = 0
  let rebuilt = ''
  const chunks = []
  while (offset < full.length) {
    const res = sliceAtLineBoundary(full, offset, 80)
    chunks.push(res.slice)
    rebuilt += res.slice
    if (!res.truncated) break
    assert.ok(res.slice.endsWith('\n'), `应在换行处截断，实际结尾: ${JSON.stringify(res.slice.slice(-10))}`)
    offset = res.nextOffset
  }
  assert.equal(rebuilt, full)
  assert.ok(chunks.length >= 2)
})

test('pruneCache 按 TTL 与 maxCacheMB 淘汰旧条目并保护 keepHandle', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'pdfprune-'))
  const now = Date.UTC(2026, 5, 1)
  const makeEntry = async (seed, ageDays, bodyLen) => {
    const handle = cacheKey(seed.repeat(64), 'fast', '2.5.20', params)
    await writeEntry(dir, {
      handle,
      body: 'x'.repeat(bodyLen),
      meta: {
        handle,
        engine: 'fast',
        engineVersion: '2.5.20',
        degraded: false,
        params,
        pages: 1,
        chars: bodyLen,
        pageNumbers: [1],
        bodyChars: bodyLen,
        cachedAt: new Date(now - ageDays * 86_400_000).toISOString(),
        fileSha256: seed.repeat(64),
        sourcePath: '/tmp/a.pdf',
        sourceSize: 10,
        sourceMtimeMs: 1,
        stats: {},
      },
    })
    return handle
  }

  const oldHandle = await makeEntry('1', 40, 2000)
  const midHandle = await makeEntry('2', 5, 2000)
  const freshHandle = await makeEntry('3', 0, 2000)

  // TTL 30 天清掉 40 天前的 oldHandle
  const r1 = await pruneCache(dir, { cacheTtlDays: 30, nowMs: now })
  assert.deepEqual(r1.removedHandles, [oldHandle])
  assert.equal(await readEntry(dir, oldHandle), null)
  assert.notEqual(await readEntry(dir, midHandle), null)

  // 容量限制极小但保护 freshHandle → 删掉 midHandle，保留 freshHandle
  const r2 = await pruneCache(dir, { maxCacheMB: 0.001, keepHandle: freshHandle, nowMs: now })
  assert.deepEqual(r2.removedHandles, [midHandle])
  assert.equal(await readEntry(dir, midHandle), null)
  assert.notEqual(await readEntry(dir, freshHandle), null)

  const recent = await recentHandles(dir, 10)
  assert.deepEqual(recent, [freshHandle])
})

test('pdf_ping 展示缓存条目数与磁盘占用', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'pdfping-cache-'))
  const handle = cacheKey('9'.repeat(64), 'fast', '2.5.20', params)
  await writeEntry(dir, {
    handle,
    body: page(1, 'hello world'),
    meta: {
      handle,
      engine: 'fast',
      engineVersion: '2.5.20',
      degraded: false,
      params,
      pages: 1,
      chars: 11,
      pageNumbers: [1],
      bodyChars: 28,
      cachedAt: new Date().toISOString(),
      fileSha256: '9'.repeat(64),
      sourcePath: '/tmp/a.pdf',
      sourceSize: 10,
      sourceMtimeMs: 1,
      stats: {},
    },
  })
  const registry = createEngineRegistry()
  const tool = createPingTool({ registry, javaBinary: 'definitely-not-java', cacheDir: dir, maxCacheMB: 200 })
  const value = await tool.execute({}, signal())
  assert.equal(value.cache.entries, 1)
  assert.ok(value.cache.bytes > 0)
  const text = tool.output.render({}, value)[0].text
  assert.match(text, /缓存: 1 条/)
  assert.match(text, /上限 200 MB/)
})

test('大文件落盘自动附带目录大纲，混合空页给出精准页码定向提示', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'pdfoutline-'))
  const file = join(dir, 'big.pdf')
  await writeFile(file, 'big-doc')

  const md = [
    page(1, '# 1 Introduction\n' + '中文内容测试段落，确保中文指标和行长都完全正常。'.repeat(40)),
    page(2, '## 1.1 Background\n' + '中文内容测试段落，确保中文指标和行长都完全正常。'.repeat(40)),
    page(3, ''), // 扫描空页
    page(4, '## 2 Experiments\n' + '中文内容测试段落，确保中文指标和行长都完全正常。'.repeat(40)),
    page(5, ''), // 扫描空页
    page(6, '## 3 Conclusion\n' + '中文内容测试段落，确保中文指标和行长都完全正常。'.repeat(40)),
  ].join('\n')

  assert.equal(formatPageRanges([3, 4, 5, 9]), '3-5,9')
  const outline = extractOutline(md)
  assert.deepEqual(outline.map((o) => [o.page, o.level, o.title]), [
    [1, 1, '1 Introduction'],
    [2, 2, '1.1 Background'],
    [4, 2, '2 Experiments'],
    [6, 2, '3 Conclusion'],
  ])

  const registry = createEngineRegistry()
  registry.register({
    name: 'fast',
    priority: 20,
    version: '2.5.20',
    async available() { return { ok: true } },
    async convert() { return { markdown: md, engine: 'fast', engineVersion: '2.5.20', degraded: false } },
  })
  const tool = createExtractTool({ registry, config: { ...CONFIG_DEFAULTS, cacheDir: dir, inlineLimit: 500 } })
  const value = await tool.execute({ path: file }, signal())
  assert.equal(value.mode, 'spilled')
  assert.equal(value.outline.length, 4)
  assert.deepEqual(value.empty_pages, [3, 5])
  assert.match(value.suggest, /pages='3,5'/)
  const text = tool.output.render({}, value)[0].text
  assert.match(text, /目录大纲/)
  assert.match(text, /P\.4 2 Experiments/)
  assert.match(text, /pdf_search/)
})

test('pdf_search 支持关键词、正则、大小写、原始页码与异常正则报错', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'pdfsearch-'))
  const handle = cacheKey('7'.repeat(64), 'fast', '2.5.20', params)
  const body = [
    page(5, 'Alpha beta gamma. The penalty clause states 30% breach fee.'),
    page(6, 'Nothing interesting here.'),
    page(7, 'See also BREACH notice and Penalty details in section 4.'),
  ].join('\n')
  await writeEntry(dir, {
    handle,
    body,
    meta: {
      handle,
      engine: 'fast',
      engineVersion: '2.5.20',
      degraded: false,
      params: { ...params, pages: '5-7' },
      pages: 3,
      chars: body.length,
      pageNumbers: [5, 6, 7],
      bodyChars: body.length,
      cachedAt: new Date().toISOString(),
      fileSha256: '7'.repeat(64),
      sourcePath: '/tmp/c.pdf',
      sourceSize: 10,
      sourceMtimeMs: 1,
      stats: {},
    },
  })

  const tool = createSearchTool({ config: { ...CONFIG_DEFAULTS, cacheDir: dir } })

  // 忽略大小写关键词
  const r1 = await tool.execute({ handle, query: 'penalty' }, signal())
  assert.equal(r1.total_matches, 2)
  assert.deepEqual(r1.matched_pages, [5, 7])
  assert.match(tool.output.render({}, r1)[0].text, /\[P\.5\]/)
  assert.match(tool.output.render({}, r1)[0].text, /\[P\.7\]/)

  // 区分大小写
  const r2 = await tool.execute({ handle, query: 'BREACH', caseSensitive: true }, signal())
  assert.equal(r2.total_matches, 1)
  assert.deepEqual(r2.matched_pages, [7])

  // 正则检索
  const r3 = await tool.execute({ handle, query: '\\d+%', regex: true }, signal())
  assert.equal(r3.total_matches, 1)
  assert.equal(r3.matches[0].match, '30%')

  // 非法正则清晰报错
  await assert.rejects(tool.execute({ handle, query: '[unclosed', regex: true }, signal()), /正则表达式无效/)
})

test('pdf_extract 透传 password 给引擎，且密码绝不落盘到 meta.json / source.json', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'pdfpwd-'))
  const file = join(dir, 'secret.pdf')
  await writeFile(file, 'encrypted-bytes')

  let receivedPwd = null
  const registry = createEngineRegistry()
  registry.register({
    name: 'fast',
    priority: 20,
    version: '2.5.20',
    async available() { return { ok: true } },
    async convert(req) {
      receivedPwd = req.password ?? null
      return { markdown: page(1, '解密后的正文内容。'), engine: 'fast', engineVersion: '2.5.20', degraded: false }
    },
  })

  const secret = 'SuperSecretPwd!987'
  const tool = createExtractTool({ registry, config: { ...CONFIG_DEFAULTS, cacheDir: dir } })
  const value = await tool.execute({ path: file, password: secret }, signal())
  assert.equal(receivedPwd, secret)

  const metaRaw = await readFile(join(dir, value.handle, 'meta.json'), 'utf8')
  const sourceRaw = await readFile(join(dir, value.handle, 'source.json'), 'utf8')
  assert.ok(!metaRaw.includes(secret), '密码绝不能出现在 meta.json 中')
  assert.ok(!sourceRaw.includes(secret), '密码绝不能出现在 source.json 中')
})

test('encodeRgbaToPng 产出合法 PNG 文件头、IHDR 与 IEND', () => {
  const rgba = new Uint8Array(2 * 3 * 4).fill(255)
  const png = encodeRgbaToPng(2, 3, rgba)
  assert.deepEqual([...png.subarray(0, 8)], [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
  assert.equal(png.subarray(12, 16).toString('ascii'), 'IHDR')
  assert.equal(png.readUInt32BE(16), 2)
  assert.equal(png.readUInt32BE(20), 3)
  assert.equal(png.subarray(png.length - 8, png.length - 4).toString('ascii'), 'IEND')
})

test('pdf_render 支持 path/handle 渲染、缓存复用、页数上限与纯文本交付', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'pdfrender-'))
  const file = join(dir, 'sample.pdf')
  await writeFile(file, 'fake-pdf')

  let renderCalls = 0
  let receivedPwd = null
  const fakeLib = async () => ({
    async loadDocument(_data, pwd) {
      receivedPwd = pwd ?? null
      return {
        getPageCount: () => 8,
        getPage: () => ({
          async render() {
            renderCalls += 1
            return { width: 4, height: 3, data: new Uint8Array(4 * 3 * 4).fill(128) }
          },
          close() {},
        }),
        destroy() {},
      }
    },
  })

  const tool = createRenderTool({ config: { ...CONFIG_DEFAULTS, cacheDir: dir }, libOf: fakeLib })

  // 超过单次上限报错
  await assert.rejects(
    tool.execute({ path: file, pages: `1-${MAX_RENDER_PAGES + 1}` }, signal()),
    /单次最多渲染/,
  )

  // 首次渲染 2 页 + 透传密码
  const r1 = await tool.execute({ path: file, pages: '1-2', scale: 1.5, password: 'p1' }, signal())
  assert.equal(receivedPwd, 'p1')
  assert.equal(renderCalls, 2)
  assert.equal(r1.rendered.length, 2)
  assert.equal(r1.rendered[0].cached, false)
  assert.ok(existsSync(r1.rendered[0].path))

  // 输出必须是纯 text 块（DSH 禁止裸 base64 image 块）
  const blocks = tool.output.render({}, r1)
  assert.equal(blocks.length, 1)
  assert.equal(blocks[0].type, 'text')
  assert.match(blocks[0].text, /P\.1 \(4x3/)

  // 同参数第二次调用命中磁盘 PNG 缓存，不再调用 pdfium render
  const r2 = await tool.execute({ path: file, pages: '1-2', scale: 1.5 }, signal())
  assert.equal(renderCalls, 2)
  assert.equal(r2.rendered[0].cached, true)
  assert.equal(r2.rendered[0].width, 4)
  assert.equal(r2.rendered[0].height, 3)
})

test('pdf_render 真实 @hyzyla/pdfium WASM 集成验证（若样本存在）', async (t) => {
  const sample = join(process.cwd(), 'fixtures', 'samples', 'scan-1p.pdf')
  if (!existsSync(sample)) {
    t.skip('本地扫描件样本不存在（CI 环境跳过）')
    return
  }
  const dir = await mkdtemp(join(tmpdir(), 'pdfrender-real-'))
  const tool = createRenderTool({ config: { ...CONFIG_DEFAULTS, cacheDir: dir } })
  const value = await tool.execute({ path: sample, page: 1, scale: 1.0 }, signal())
  assert.equal(value.totalPages, 1)
  assert.equal(value.rendered.length, 1)
  assert.ok(value.rendered[0].width > 100)
  assert.ok(value.rendered[0].height > 100)
  const buf = await readFile(value.rendered[0].path)
  assert.deepEqual([...buf.subarray(0, 8)], [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
})

test('expandHome 把 ~/.dsh 映射到 DSH_HOME，不产生 .dsh/.dsh 叠层', () => {
  const saved = process.env.DSH_HOME
  try {
    const dshWithDot = resolve(tmpdir(), 'mock-user', '.dsh')
    process.env.DSH_HOME = dshWithDot
    assert.equal(expandHome('~/.dsh/pdf-cache'), join(dshWithDot, 'pdf-cache'))
    assert.equal(expandHome('~/.dsh'), dshWithDot)

    // 自定义 DSH_HOME（不以 .dsh 结尾）时同样映射到它下面
    const customDsh = resolve(tmpdir(), 'dshtest')
    process.env.DSH_HOME = customDsh.replace(/\\/g, '/')
    assert.equal(expandHome('~/.dsh/pdf-cache'), join(customDsh, 'pdf-cache'))

    // 非 .dsh 前缀仍按操作系统用户目录展开
    const homeDir = homedir()
    assert.equal(expandHome('~/documents/a.pdf'), join(homeDir, 'documents', 'a.pdf'))

    // 绝对路径原样解析
    const absPdf = resolve(tmpdir(), 'x', 'y.pdf')
    assert.equal(expandHome(absPdf.replace(/\\/g, '/')), absPdf)

    // 未设置 DSH_HOME 时回落到 <用户目录>/.dsh
    delete process.env.DSH_HOME
    assert.equal(expandHome('~/.dsh/pdf-cache'), join(homeDir, '.dsh', 'pdf-cache'))
  } finally {
    if (saved === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = saved
  }
})

test('pdf_extract 与 pdf_render 对相对路径优先使用会话级 resolveWorkingDir，不影响绝对路径与 ~ 路径', async () => {
  const wsDir = await mkdtemp(join(tmpdir(), 'pdfwd-ws-'))
  const cacheDir = await mkdtemp(join(tmpdir(), 'pdfwd-cache-'))
  const target = join(wsDir, 'sub', 'demo.pdf')
  const { mkdir } = await import('node:fs/promises')
  await mkdir(join(wsDir, 'sub'), { recursive: true })
  await writeFile(target, 'ws-pdf')

  const agent = { session: { id: 'sess-1' } }
  const resolveWorkingDir = (a) => (a === agent ? wsDir : undefined)

  let extractedPath = null
  const registry = createEngineRegistry()
  registry.register({
    name: 'fast',
    priority: 20,
    version: '2.5.20',
    async available() { return { ok: true } },
    async convert(req) {
      extractedPath = req.absPath
      return { markdown: page(1, '来自工作区相对路径。'), engine: 'fast', engineVersion: '2.5.20', degraded: false }
    },
  })

  const extractTool = createExtractTool({ registry, config: { ...CONFIG_DEFAULTS, cacheDir }, resolveWorkingDir })
  await extractTool.execute({ path: 'sub/demo.pdf' }, { signal: new AbortController().signal, agent })
  assert.equal(extractedPath, target)

  // 绝对路径不受 resolveWorkingDir 影响
  await extractTool.execute({ path: target, force: true }, { signal: new AbortController().signal, agent })
  assert.equal(extractedPath, target)

  const fakeLib = async () => ({
    async loadDocument() {
      return {
        getPageCount: () => 1,
        getPage: () => ({
          async render() { return { width: 2, height: 2, data: new Uint8Array(2 * 2 * 4).fill(200) } },
          close() {},
        }),
        destroy() {},
      }
    },
  })
  const renderTool = createRenderTool({ config: { ...CONFIG_DEFAULTS, cacheDir }, resolveWorkingDir, libOf: fakeLib })
  const rendered = await renderTool.execute({ path: 'sub/demo.pdf', page: 1 }, { signal: new AbortController().signal, agent })
  assert.equal(rendered.sourcePath, target)
})
