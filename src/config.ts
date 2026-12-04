/** 工具层配置定义与装载期校验（从 plugin.ts 独立，消除 tool ↔ entry 循环类型依赖）。 */
import { HOST_RESULT_CEILING } from './host/tools.ts'

export interface PluginConfig {
  enabled: boolean
  /** 入上下文字符上限；硬顶由防腐层 HOST_RESULT_CEILING（8192）决定。 */
  inlineLimit: number
  cacheDir: string
  judgeEnabled: boolean
  /** 仅 pdf_ping 探测 Java 版本用；/fast 引擎有独立的 javaBinary。 */
  javaBinary: string
  /** 缓存磁盘上限（MB），0 表示不限制。默认 200 MB。 */
  maxCacheMB: number
  /** 缓存过期天数，0 表示不过期。默认 30 天。 */
  cacheTtlDays: number
}

export const CONFIG_DEFAULTS: PluginConfig = {
  enabled: true,
  inlineLimit: 6000,
  cacheDir: '~/.dsh/pdf-cache',
  judgeEnabled: true,
  javaBinary: 'java',
  maxCacheMB: 200,
  cacheTtlDays: 30,
}

export class ConfigError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'ConfigError'
  }
}

function asBoolean(value: unknown, key: string, fallback: boolean): boolean {
  if (value === undefined) return fallback
  if (typeof value !== 'boolean') throw new ConfigError(`config.${key} 必须是布尔值`)
  return value
}

function asString(value: unknown, key: string, fallback: string): string {
  if (value === undefined) return fallback
  if (typeof value !== 'string' || value.trim() === '') throw new ConfigError(`config.${key} 必须是非空字符串`)
  return value
}

function asNonNegativeNumber(value: unknown, key: string, fallback: number): number {
  if (value === undefined) return fallback
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
    throw new ConfigError(`config.${key} 必须是非负数字`)
  }
  return value
}

/**
 * 校验并补全配置。非法形状在装载期抛错，不静默兜底。
 */
export function resolveConfig(raw: unknown, warn: (message: string) => void = (msg) => console.warn(msg)): PluginConfig {
  if (raw === undefined || raw === null) return { ...CONFIG_DEFAULTS }
  if (typeof raw !== 'object' || Array.isArray(raw)) throw new ConfigError('config 必须是对象')
  const input = raw as Record<string, unknown>

  const inlineLimit = asNonNegativeNumber(input.inlineLimit, 'inlineLimit', CONFIG_DEFAULTS.inlineLimit)
  if (inlineLimit > HOST_RESULT_CEILING) {
    throw new ConfigError(`config.inlineLimit 上限是 ${HOST_RESULT_CEILING} 字符：超过它会被 dsh 的 tool-result-pruner 截成"头+尾"并静默丢正文`)
  }

  const known = ['enabled', 'inlineLimit', 'cacheDir', 'judgeEnabled', 'javaBinary', 'maxCacheMB', 'cacheTtlDays']
  const unknown = Object.keys(input).filter((key) => !known.includes(key))
  if (unknown.length > 0) {
    warn(`[pdf-reader] 忽略未知配置项：${unknown.join(', ')}（可用：${known.join(', ')}）`)
  }

  return {
    enabled: asBoolean(input.enabled, 'enabled', CONFIG_DEFAULTS.enabled),
    inlineLimit,
    cacheDir: asString(input.cacheDir, 'cacheDir', CONFIG_DEFAULTS.cacheDir),
    judgeEnabled: asBoolean(input.judgeEnabled, 'judgeEnabled', CONFIG_DEFAULTS.judgeEnabled),
    javaBinary: asString(input.javaBinary, 'javaBinary', CONFIG_DEFAULTS.javaBinary),
    maxCacheMB: asNonNegativeNumber(input.maxCacheMB, 'maxCacheMB', CONFIG_DEFAULTS.maxCacheMB),
    cacheTtlDays: asNonNegativeNumber(input.cacheTtlDays, 'cacheTtlDays', CONFIG_DEFAULTS.cacheTtlDays),
  }
}
