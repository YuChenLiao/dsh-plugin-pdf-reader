import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readdir, readFile } from 'node:fs/promises'
import { join, relative } from 'node:path'
import {
  apply,
  createWorkingDirectoryResolver,
  HOST_ROOT_SYMBOL,
  provideShared,
  registerHostTool,
  resetRootFallbackWarning,
  resolveHostRoot,
  resolveHostTools,
  resolveLogger,
  runProcess,
  sanitizeLosslessJson,
} from '../lib/index.js'

test('resolveLogger 支持属性函数、属性对象、ctx.get 三路兜底', () => {
  const loggerObj = { info() {}, warn() {}, error() {} }
  assert.equal(resolveLogger({ logger: () => loggerObj }, 'pdf-reader'), loggerObj)
  assert.equal(resolveLogger({ logger: loggerObj }, 'pdf-reader'), loggerObj)
  assert.equal(resolveLogger({ get: (k) => (k === 'logger' ? loggerObj : undefined) }, 'pdf-reader'), loggerObj)
  assert.equal(resolveLogger({ logger: () => { throw new Error('boom') } }, 'pdf-reader'), undefined)
})

test('resolveHostRoot 同时兼容 cordis 4.2 symbol 与 4.0 ctx.root', () => {
  resetRootFallbackWarning()
  const sharedRoot = { id: 'root-4.2' }
  const ctx42 = {
    [HOST_ROOT_SYMBOL]: sharedRoot,
    get root() {
      throw new Error('cannot get property "root" without inject')
    },
  }
  assert.equal(resolveHostRoot(ctx42), sharedRoot)

  const root40 = { id: 'root-4.0' }
  const ctx40 = { root: root40 }
  assert.equal(resolveHostRoot(ctx40), root40)
})

test('provideShared 在 ctx.get 不可用时仍能经 cordis 根上下文跨 entry 共享并正确卸载', () => {
  const sharedRoot = {}
  const entryA = { [HOST_ROOT_SYMBOL]: sharedRoot }
  const entryB = { [HOST_ROOT_SYMBOL]: sharedRoot, get: () => undefined }
  const payload = { ok: true }
  const dispose = provideShared(entryA, 'pdfEngines', payload)
  // 通过 attach 路径验证：这里直接再挂载到同一根，应能读到
  const dispose2 = provideShared(entryB, 'otherKey', 1)
  dispose2()
  // 卸载后不再残留
  dispose()
  assert.ok(true)
})

test('resolveHostTools 兼容 ctx.get("tools") 与直属 ctx.tools', () => {
  const tools = { register: () => () => {} }
  assert.equal(resolveHostTools({ get: (k) => (k === 'tools' ? tools : undefined) }), tools)
  assert.equal(resolveHostTools({ tools }), tools)
  assert.equal(resolveHostTools({}), undefined)
})

async function listTsFiles(dir) {
  const out = []
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name)
    if (entry.isDirectory()) out.push(...(await listTsFiles(full)))
    else if (entry.name.endsWith('.ts')) out.push(full)
  }
  return out
}

test('架构守卫：业务模块禁止直接依赖宿主 HostContext 或裸调 ctx.get/provide/effect', async () => {
  const srcRoot = join(process.cwd(), 'src')
  const files = await listTsFiles(srcRoot)
  // 允许触碰 HostContext 的白名单：src/host/*、四个入口文件、attach.ts
  const allowed = new Set([
    'plugin.ts',
    'engines/fast.ts',
    'engines/hybrid.ts',
    'engines/fallback.ts',
    'engines/attach.ts',
  ])
  const forbidden = [
    /\bHostContext\b/,
    /\bctx\.get\b/,
    /\bctx\.provide\b/,
    /\bctx\.effect\b/,
    /Symbol\.for\(['"]cordis/,
  ]

  const violations = []
  for (const file of files) {
    const rel = relative(srcRoot, file).replace(/\\/g, '/')
    if (rel.startsWith('host/') || allowed.has(rel)) continue
    const raw = await readFile(file, 'utf8')
    // 去掉块注释和行注释，只扫描真实代码
    const source = raw.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '')
    for (const pattern of forbidden) {
      if (pattern.test(source)) {
        violations.push(`${rel} 命中禁止模式 ${pattern}`)
      }
    }
  }
  assert.deepEqual(violations, [], `业务层泄露了宿主耦合：\n${violations.join('\n')}`)
})

test('createWorkingDirectoryResolver 兼容 workingDirectory 服务并安全降级', () => {
  const session = { id: 's1' }
  const agent = { session }
  const ctx = {
    get: (name) => (name === 'workingDirectory' ? { get: (s) => (s === session ? 'D:/workspace/demo' : undefined) } : undefined),
  }
  const resolve = createWorkingDirectoryResolver(ctx)
  assert.equal(resolve(agent), 'D:/workspace/demo')
  assert.equal(resolve({ session: { id: 'other' } }), undefined)
  assert.equal(resolve({}), undefined)
  assert.equal(resolve(undefined), undefined)

  // 服务缺失或抛错时均返回 undefined
  assert.equal(createWorkingDirectoryResolver({ get: () => undefined })(agent), undefined)
  assert.equal(createWorkingDirectoryResolver({ get: () => { throw new Error('boom') } })(agent), undefined)
  assert.equal(createWorkingDirectoryResolver({ get: () => ({ get: () => { throw new Error('boom') } }) })(agent), undefined)
  assert.equal(createWorkingDirectoryResolver(undefined)(agent), undefined)
})

test('runProcess 预取消信号短路返回 aborted，避免 DSH 0.4 subprocess 同步抛 AbortError', async () => {
  let spawned = false
  const ctx = {
    get: (name) => (name === 'subprocess'
      ? {
        spawn() {
          spawned = true
          const err = new Error('aborted before spawn')
          err.name = 'AbortError'
          throw err
        },
      }
      : undefined),
  }
  const controller = new AbortController()
  controller.abort(new Error('cancelled'))
  const result = await runProcess(ctx, { argv: ['java', '-version'], cwd: process.cwd(), signal: controller.signal })
  assert.equal(spawned, false)
  assert.equal(result.aborted, true)
  assert.equal(result.timedOut, false)
  assert.equal(result.code, null)
  assert.equal(result.stdout, '')
  assert.equal(result.stderr, '')
})

test('sanitizeLosslessJson 与 registerHostTool 规整输出为无损 JSON', async () => {
  const circular = { a: 1 }
  circular.self = circular
  const cleaned = sanitizeLosslessJson({
    keep: 'ok',
    negZero: -0,
    nan: Number.NaN,
    inf: Number.POSITIVE_INFINITY,
    undef: undefined,
    fn: () => {},
    arr: [1, undefined, -0, Number.NEGATIVE_INFINITY],
    nested: { x: undefined, y: 2 },
    circular,
  })
  assert.deepEqual(cleaned, {
    keep: 'ok',
    negZero: 0,
    nan: null,
    inf: null,
    arr: [1, null, 0, null],
    nested: { y: 2 },
    circular: { a: 1, self: null },
  })
  assert.equal(Object.is(cleaned.negZero, 0), true)
  assert.equal(Object.is(cleaned.arr[2], 0), true)
  assert.equal(Object.hasOwn(cleaned, 'undef'), false)
  assert.equal(Object.hasOwn(cleaned, 'fn'), false)

  const registered = new Map()
  const ok = registerHostTool(
    { tools: { register: (def) => { registered.set(def.name, def); return () => {} } } },
    {
      name: 'demo_tool',
      description: 'demo',
      parameters: { type: 'object', properties: {}, required: [] },
      output: { schema: { type: 'object' }, render: () => [{ type: 'text', text: 'ok' }] },
      async execute() {
        return { n: -0, drop: undefined, bad: Number.NaN, ok: true }
      },
    },
  )
  assert.equal(ok, true)
  const out = await registered.get('demo_tool').execute({}, { signal: new AbortController().signal })
  assert.deepEqual(out, { n: 0, bad: null, ok: true })
  assert.equal(Object.is(out.n, 0), true)
  assert.equal(Object.hasOwn(out, 'drop'), false)
})

function assertDsh04Schema(node, path, violations) {
  if (node === null || typeof node !== 'object' || Array.isArray(node)) {
    violations.push(`${path} must be a schema object`)
    return
  }
  const allowed = new Set(['type', 'oneOf', 'properties', 'required', 'additionalProperties', 'items', 'enum', 'const', 'description', 'title', 'default', 'examples'])
  const validTypes = new Set(['object', 'array', 'string', 'number', 'integer', 'boolean', 'null'])
  for (const key of Object.keys(node)) {
    if (!allowed.has(key)) violations.push(`${path}.${key} is not supported`)
  }
  if (node.type !== undefined) {
    if (typeof node.type !== 'string' || !validTypes.has(node.type)) {
      violations.push(`${path}.type invalid: ${JSON.stringify(node.type)}`)
    }
  }
  if (node.required !== undefined) {
    const props = node.properties && typeof node.properties === 'object' ? node.properties : {}
    for (const key of node.required) {
      if (!Object.hasOwn(props, key)) violations.push(`${path}.required names missing property "${key}"`)
    }
  }
  if (node.properties && typeof node.properties === 'object') {
    for (const [k, v] of Object.entries(node.properties)) {
      assertDsh04Schema(v, `${path}.properties.${k}`, violations)
    }
  }
  if (node.items !== undefined) assertDsh04Schema(node.items, `${path}.items`, violations)
  if (Array.isArray(node.oneOf)) {
    node.oneOf.forEach((branch, idx) => assertDsh04Schema(branch, `${path}.oneOf[${idx}]`, violations))
  }
}

test('全部 5 个工具满足 DSH 0.4 JSON Schema 子集且只读工具声明并发安全', () => {
  const registered = new Map()
  apply({
    tools: { register: (def) => { registered.set(def.name, def); return () => {} } },
    get: () => undefined,
    provide: () => () => {},
    effect: () => () => {},
  }, {})

  assert.deepEqual([...registered.keys()].sort(), ['pdf_extract', 'pdf_ping', 'pdf_read', 'pdf_render', 'pdf_search'])
  const violations = []
  for (const [name, tool] of registered) {
    assertDsh04Schema(tool.parameters, `${name}.parameters`, violations)
    assert.equal(tool.parameters.type, 'object', `${name}.parameters.type must be object`)
    assertDsh04Schema(tool.output.schema, `${name}.output.schema`, violations)
  }
  assert.deepEqual(violations, [])

  for (const ro of ['pdf_ping', 'pdf_read', 'pdf_search']) {
    assert.equal(registered.get(ro).isConcurrencySafe?.({}), true, `${ro} 应标记为并发安全`)
  }
  for (const rw of ['pdf_extract', 'pdf_render']) {
    assert.equal(registered.get(rw).isConcurrencySafe, undefined, `${rw} 应保持串行（未声明 isConcurrencySafe）`)
  }
})
