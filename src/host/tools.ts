import type { Disposer, HostContext, HostToolContentBlock, HostToolDefinition, HostToolsService } from './types.ts'
import { onHostDispose } from './lifecycle.ts'

/**
 * 宿主 tool-result-pruner 字符硬顶：超过该值会被裁成「头 4096 + 尾 1024」，中段正文静默丢失。
 * 集中定义在防腐层，未来 DSH 调整该阈值只需改此处。
 */
export const HOST_RESULT_CEILING = 8192

/**
 * 预留头尾状态行余量后的安全单次返回预算（用于 pdf_read / pdf_search 默认上限）。
 */
export const HOST_RESULT_SAFE_BUDGET = 7600

/** 构造宿主认可的纯文本内容块。 */
export function textBlock(text: string): HostToolContentBlock[] {
  return [{ type: 'text', text }]
}

/**
 * 规整为 DSH `snapshotJsonValue`（0.3+ / 0.4 工具执行管线）接受的无损 JSON 值：
 * 剔除对象上的 `undefined` / `function` / `symbol` 键值，数组 `undefined` 转为 `null`，
 * 将 `-0` 归一化为 `0`，非有限数字与循环引用转为 `null`。
 */
export function sanitizeLosslessJson(value: unknown, seen = new WeakSet<object>()): unknown {
  if (value === null || typeof value === 'boolean' || typeof value === 'string') return value
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) return null
    return Object.is(value, -0) ? 0 : value
  }
  if (typeof value !== 'object') return null
  if (seen.has(value)) return null
  seen.add(value)
  try {
    if (Array.isArray(value)) {
      return value.map((item) => (item === undefined ? null : sanitizeLosslessJson(item, seen)))
    }
    const out: Record<string, unknown> = {}
    for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
      if (item === undefined || typeof item === 'function' || typeof item === 'symbol') continue
      out[key] = sanitizeLosslessJson(item, seen)
    }
    return out
  } finally {
    seen.delete(value)
  }
}

/**
 * 从宿主上下文安全读取 `tools` 服务。
 * 同时兼容新版 `ctx.get('tools')` 与旧版/单测直属属性 `ctx.tools`。
 */
export function resolveHostTools(ctx: HostContext | undefined): HostToolsService | undefined {
  if (ctx === undefined) return undefined
  try {
    const viaGet = ctx.get?.('tools') as Partial<HostToolsService> | undefined
    if (viaGet !== null && viaGet !== undefined && typeof viaGet.register === 'function') {
      return viaGet as HostToolsService
    }
  } catch {
    // 忽略 get 抛错，继续尝试直属属性
  }
  const direct = ctx.tools
  if (direct !== null && direct !== undefined && typeof direct.register === 'function') {
    return direct
  }
  return undefined
}

export interface RegisterHostToolOptions {
  label?: string
  track?: (dispose: Disposer | void) => void
  warn?: (message: string) => void
}

/** 向宿主注册单个工具，并统一接管 disposer 与降级告警。 */
export function registerHostTool(
  ctx: HostContext,
  spec: HostToolDefinition,
  options?: RegisterHostToolOptions,
): boolean {
  const warn = options?.warn ?? ((message: string) => console.warn(message))
  const tools = resolveHostTools(ctx)
  if (tools === undefined) {
    warn(`[pdf-reader] 未找到宿主 tools 服务，工具 ${spec.name} 未注册`)
    return false
  }
  try {
    const wrapped: HostToolDefinition = {
      ...spec,
      execute: async (args, exec) => sanitizeLosslessJson(await spec.execute(args, exec)),
    }
    const dispose = tools.register(wrapped)
    if (options?.track !== undefined) {
      options.track(dispose)
    } else if (typeof dispose === 'function') {
      onHostDispose(ctx, `${options?.label ?? 'pdf-reader'}: tool ${spec.name}`, dispose)
    }
    return true
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    warn(`[pdf-reader] 工具 ${spec.name} 注册失败：${message}`)
    return false
  }
}
