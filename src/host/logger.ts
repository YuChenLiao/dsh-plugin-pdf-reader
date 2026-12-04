import type { HostContext, LoggerLike } from './types.ts'

/**
 * 解析宿主 logger（三路兜底，借鉴 dsh-comfyui-workbench）。
 *
 * 1. cordis 常见形态：`ctx.logger(scope)` 属性函数；
 * 2. 直接挂在 `ctx.logger` 上的 logger 对象；
 * 3. `ctx.get('logger')` 服务查找。
 * 都不可用时返回 undefined，由调用方按需降级。
 */
export function resolveLogger(ctx: HostContext | undefined, scope: string): LoggerLike | undefined {
  if (ctx === undefined) return undefined
  const direct = ctx.logger
  if (typeof direct === 'function') {
    try {
      const scoped = (direct as (name: string) => unknown)(scope)
      if (isLoggerLike(scoped)) return scoped
    } catch {
      // 个别宿主实现可能抛错，走下方兜底
    }
  }
  if (isLoggerLike(direct)) return direct
  try {
    const viaGet = ctx.get?.('logger')
    if (isLoggerLike(viaGet)) return viaGet
  } catch {
    // 忽略读取异常
  }
  return undefined
}

/** 解析 logger，不可用时降级到带作用域前缀的 console。 */
export function resolveLoggerOrConsole(ctx: HostContext | undefined, scope: string): LoggerLike {
  const hostLogger = resolveLogger(ctx, scope)
  if (hostLogger !== undefined) return hostLogger
  const prefix = `[${scope}]`
  return {
    info: (...args: unknown[]) => console.info(prefix, ...args),
    warn: (...args: unknown[]) => console.warn(prefix, ...args),
    error: (...args: unknown[]) => console.error(prefix, ...args),
  }
}

function isLoggerLike(value: unknown): value is LoggerLike {
  return value !== null
    && typeof value === 'object'
    && typeof (value as LoggerLike).info === 'function'
    && typeof (value as LoggerLike).warn === 'function'
    && typeof (value as LoggerLike).error === 'function'
}
