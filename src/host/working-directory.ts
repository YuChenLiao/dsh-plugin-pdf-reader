/**
 * 会话工作目录防腐层：按需探测 `workingDirectory` 服务（DSH 0.3+ / 0.4）。
 * 对外只暴露纯回调类型 `WorkingDirectoryResolver`，业务模块不接触原始 HostContext。
 */
import type { HostContext } from './types.ts'

export type WorkingDirectoryResolver = (agent?: unknown) => string | undefined

interface HostWorkingDirectoryService {
  get?(session: unknown): unknown
}

/**
 * 基于宿主上下文创建会话工作目录解析器。
 * 宿主未挂载 `workingDirectory` 或调用无 session（如独立调用/单测）时返回 undefined。
 */
export function createWorkingDirectoryResolver(ctx?: HostContext): WorkingDirectoryResolver {
  return (agent?: unknown): string | undefined => {
    if (ctx === undefined || agent === null || agent === undefined || typeof agent !== 'object') return undefined
    const session = (agent as { session?: unknown }).session
    if (session === null || session === undefined || typeof session !== 'object') return undefined
    try {
      const wd = ctx.get?.('workingDirectory') as HostWorkingDirectoryService | undefined
      if (wd === null || wd === undefined || typeof wd.get !== 'function') return undefined
      const dir = wd.get(session)
      return typeof dir === 'string' && dir.trim() !== '' ? dir : undefined
    } catch {
      return undefined
    }
  }
}
