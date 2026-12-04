/**
 * 跨子组件共享通道（防腐层）。
 *
 * 借鉴 dsh-comfyui-workbench/src/shared/host/adapter.ts 的 cordis 根上下文双版本兼容：
 * - cordis 4.2+（如 DSH 0.2.3-alpha.2）使用 `Symbol.for('cordis.root')`，直接读 `ctx.root` 会抛错；
 * - cordis 4.0.x（如 DSH 0.2.2-rc.1~rc.5）使用普通属性 `ctx.root`；
 * - 非 cordis / 单测环境退回 `ctx` 自身。
 *
 * 共享服务同时走 `ctx.provide/get` 与基于根上下文的 WeakMap 双通道：
 * 即使未来 DSH 调整 cordis 兄弟 entry 的 provide 可见性，引擎组件仍能稳定找到主入口注册表。
 */
import type { Disposer, HostContext } from './types.ts'
import { onHostDispose } from './lifecycle.ts'
import { resolveLogger } from './logger.ts'

export const HOST_ROOT_SYMBOL: symbol = Symbol.for('cordis.root')

const rootRegistry = new WeakMap<object, Map<string, unknown>>()
let rootFallbackWarned = false

/**
 * 解析所有 entry 共享的 cordis 根上下文。
 * 兼容 Symbol.for('cordis.root') 与普通属性 ctx.root；都不可用时回退到 ctx 自身并告警一次。
 */
export function resolveHostRoot(ctx: HostContext, warn?: (message: string) => void): object {
  const candidate = ctx as unknown as Record<symbol, unknown> & { root?: unknown }

  try {
    const viaSymbol = candidate[HOST_ROOT_SYMBOL]
    if (viaSymbol !== undefined && viaSymbol !== null && typeof viaSymbol === 'object') return viaSymbol
  } catch {
    // 个别宿主对 symbol 读取做校验：忽略，走下方兼容路径
  }

  try {
    const viaProperty = candidate.root
    if (viaProperty !== undefined && viaProperty !== null && typeof viaProperty === 'object') return viaProperty
  } catch {
    // 新版 cordis 直接读 ctx.root 会抛错：已由上方 symbol 兜住
  }

  if (!rootFallbackWarned && (typeof ctx.provide === 'function' || typeof ctx.get === 'function')) {
    rootFallbackWarned = true
    const message = '[pdf-reader] 取不到 cordis 根上下文（symbol 与 ctx.root 均不可用），跨组件共享将依赖 ctx.provide/get'
    if (warn !== undefined) warn(message)
  }
  return ctx
}

/** 仅测试用：重置根上下文兜底警告标记。 */
export function resetRootFallbackWarning(): void {
  rootFallbackWarned = false
}

function getRootSlot(root: object): Map<string, unknown> {
  let slot = rootRegistry.get(root)
  if (slot === undefined) {
    slot = new Map<string, unknown>()
    rootRegistry.set(root, slot)
  }
  return slot
}

/**
 * 在宿主中发布一个跨子组件共享对象。
 * 同时写入 `ctx.provide` 与基于根上下文的 WeakMap；返回卸载清理函数。
 */
export function provideShared<T>(ctx: HostContext, key: string, value: T): Disposer {
  let disposeProvide: Disposer | undefined
  if (typeof ctx.provide === 'function') {
    const result = ctx.provide(key, value)
    if (typeof result === 'function') disposeProvide = result
  }
  const root = resolveHostRoot(ctx)
  const slot = getRootSlot(root)
  slot.set(key, value)

  return () => {
    if (slot.get(key) === value) slot.delete(key)
    try {
      disposeProvide?.()
    } catch {
      // 忽略宿主清理异常
    }
  }
}

/** 从宿主或根上下文读取共享对象。 */
export function getShared<T>(ctx: HostContext, key: string, guard?: (candidate: unknown) => candidate is T): T | undefined {
  try {
    const viaGet = ctx.get?.(key)
    if (viaGet !== undefined && viaGet !== null && (guard === undefined || guard(viaGet))) {
      return viaGet as T
    }
  } catch {
    // 忽略 get 异常，回退到根上下文 WeakMap
  }

  const root = resolveHostRoot(ctx)
  const viaRoot = rootRegistry.get(root)?.get(key)
  if (viaRoot !== undefined && viaRoot !== null && (guard === undefined || guard(viaRoot))) {
    return viaRoot as T
  }
  return undefined
}

export interface AttachSharedOptions {
  label?: string
  scope?: string
  missingWarning?: string
  pollIntervalMs?: number
  maxAttempts?: number
}

/**
 * 订阅跨子组件共享对象：立即命中则同步绑定，否则按短轮询等待其就绪。
 * 轮询定时器与绑定返回的 disposer 均自动托管给 `onHostDispose`。
 */
export function attachShared<T>(
  ctx: HostContext,
  key: string,
  guard: (candidate: unknown) => candidate is T,
  bind: (service: T) => Disposer | void,
  options: AttachSharedOptions = {},
): void {
  const label = options.label ?? `pdf-reader: attach ${key}`
  const pollIntervalMs = options.pollIntervalMs ?? 100
  const maxAttempts = options.maxAttempts ?? 20
  let disposeBound: Disposer | null = null
  let timer: ReturnType<typeof setInterval> | null = null

  const applyBind = (service: T): void => {
    const result = bind(service)
    disposeBound = typeof result === 'function' ? result : null
  }

  const immediate = getShared(ctx, key, guard)
  if (immediate !== undefined) {
    applyBind(immediate)
    onHostDispose(ctx, label, () => {
      disposeBound?.()
      disposeBound = null
    })
    return
  }

  let attempts = 0
  timer = setInterval(() => {
    attempts += 1
    const late = getShared(ctx, key, guard)
    if (late !== undefined) {
      if (timer !== null) clearInterval(timer)
      timer = null
      applyBind(late)
      return
    }
    if (attempts >= maxAttempts) {
      if (timer !== null) clearInterval(timer)
      timer = null
      if (options.missingWarning !== undefined) {
        const logger = resolveLogger(ctx, options.scope ?? 'pdf-reader')
        logger?.warn(options.missingWarning)
      }
    }
  }, pollIntervalMs)
  timer.unref?.()

  onHostDispose(ctx, label, () => {
    if (timer !== null) clearInterval(timer)
    timer = null
    disposeBound?.()
    disposeBound = null
  })
}
