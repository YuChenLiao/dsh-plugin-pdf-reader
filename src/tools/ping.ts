/** `pdf_ping`：环境与缓存体检。业务模块，不接触原始 HostContext。 */
import type { EngineRegistry } from '../engines.ts'
import { detectJava } from '../probe/java.ts'
import { cacheSize } from '../cache.ts'
import { expandHome } from '../args.ts'
import type { ProcessRunner } from '../host/subprocess.ts'
import { textBlock } from '../host/tools.ts'
import type { HostToolDefinition } from '../host/types.ts'

export interface PingDeps {
  runner?: ProcessRunner
  registry: EngineRegistry
  javaBinary: string
  cacheDir?: string
  maxCacheMB?: number
}

export interface PingValue {
  pong: true
  java: { ok: boolean; binary: string; version?: number; reason?: string }
  engines: Array<{ name: string; priority: number; version: string; ok: boolean; explicitOnly?: boolean; reason?: string }>
  cache?: { dir: string; entries: number; bytes: number; maxCacheMB?: number }
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
}

export function createPingTool(deps: PingDeps): HostToolDefinition {
  const schema = {
    type: 'object',
    properties: {
      pong: { type: 'boolean' },
      java: {
        type: 'object',
        properties: {
          ok: { type: 'boolean' },
          binary: { type: 'string' },
          version: { type: 'number' },
          reason: { type: 'string' },
        },
        required: ['ok', 'binary'],
      },
      engines: {
        type: 'array',
        items: {
          type: 'object',
          properties: {
            name: { type: 'string' },
            priority: { type: 'number' },
            version: { type: 'string' },
            ok: { type: 'boolean' },
            explicitOnly: { type: 'boolean' },
            reason: { type: 'string' },
          },
          required: ['name', 'priority', 'version', 'ok'],
        },
      },
      cache: {
        type: 'object',
        properties: {
          dir: { type: 'string' },
          entries: { type: 'number' },
          bytes: { type: 'number' },
          maxCacheMB: { type: 'number' },
        },
        required: ['dir', 'entries', 'bytes'],
      },
    },
    required: ['pong', 'java', 'engines'],
  }

  return {
    name: 'pdf_ping',
    description: 'PDF 插件自检：返回本机 Java 探测结果、各引擎可用性与缓存占用。用于排查"为什么没走预期引擎"。',
    parameters: { type: 'object', properties: {}, required: [] },
    isConcurrencySafe: () => true,
    output: {
      schema,
      render(_args, raw) {
        const value = raw as PingValue
        const java = value.java.ok
          ? `java=${value.java.version ?? '?'} (${value.java.binary})`
          : `java=不可用（${value.java.reason ?? '未知原因'}）`
        const engines = value.engines
          .map((engine) => `${engine.name}${engine.explicitOnly === true ? '(按需)' : ''}:${engine.ok ? 'ok' : `关闭（${engine.reason ?? '不可用'}）`}`)
          .join(' · ')
        const lines = [`pong · ${java}`, `引擎: ${engines || '(无)'}`]
        if (value.cache !== undefined) {
          const limit = value.cache.maxCacheMB !== undefined && value.cache.maxCacheMB > 0
            ? ` / 上限 ${value.cache.maxCacheMB} MB`
            : ''
          lines.push(`缓存: ${value.cache.entries} 条 · ${formatBytes(value.cache.bytes)}${limit}`)
        }
        return textBlock(lines.join('\n'))
      },
    },
    async execute(_args, exec) {
      const java = await detectJava(deps.runner, deps.javaBinary, exec.signal)
      const engines = await deps.registry.probe(exec.signal)
      const value: PingValue = {
        pong: true,
        java: {
          ok: java.ok,
          binary: java.binary,
          ...(java.version === undefined ? {} : { version: java.version }),
          ...(java.reason === undefined ? {} : { reason: java.reason }),
        },
        engines: engines.map((engine) => ({
          name: engine.name,
          priority: engine.priority,
          version: engine.version,
          ok: engine.ok,
          ...(engine.explicitOnly ? { explicitOnly: true } : {}),
          ...(engine.reason === undefined ? {} : { reason: engine.reason }),
        })),
      }
      if (deps.cacheDir !== undefined) {
        const dir = expandHome(deps.cacheDir)
        const stats = await cacheSize(dir)
        value.cache = {
          dir,
          entries: stats.entries,
          bytes: stats.bytes,
          ...(deps.maxCacheMB === undefined ? {} : { maxCacheMB: deps.maxCacheMB }),
        }
      }
      return value
    },
  }
}
