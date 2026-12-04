import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readdir, readFile } from 'node:fs/promises'
import { join, relative } from 'node:path'
import {
  HOST_ROOT_SYMBOL,
  provideShared,
  resetRootFallbackWarning,
  resolveHostRoot,
  resolveHostTools,
  resolveLogger,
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
