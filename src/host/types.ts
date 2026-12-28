/**
 * 宿主能力的最小结构面（防腐层边界）。
 *
 * 刻意不 import `@deepseek-ai/cordis` 或 DSH 内部类型：link 安装时插件物理路径
 * 不在 profile 的 node_modules 下，硬引用宿主类型会随安装方式与版本漂移。
 * 业务模块不应直接依赖本文件中的 HostContext，只通过 src/host/ 暴露的纯能力接口交互。
 */

export type Disposer = () => void

export interface LoggerLike {
  info(...args: unknown[]): void
  warn(...args: unknown[]): void
  error(...args: unknown[]): void
  debug?(...args: unknown[]): void
}

export interface HostSubprocessOutcome {
  exitCode: number | null
  signal?: string | null
}

export interface HostSubprocessOutputRead {
  text: string
  nextOffset: number
  lossy: boolean
  spillPath?: string
}

export interface HostSubprocessOutputReader {
  readFrom(fromByte: number): HostSubprocessOutputRead
}

export interface HostSubprocessHandle {
  readonly collected: {
    stdout?: HostSubprocessOutputReader
    stderr?: HostSubprocessOutputReader
  }
  readonly done: Promise<HostSubprocessOutcome>
  terminate(): void
  waitForExit(signal?: AbortSignal): Promise<boolean>
}

export type StdioDisposition = 'ignore' | 'pipe' | 'inherit' | { maxBytes: number }

export interface HostSubprocessSpawnSpec {
  argv: readonly string[]
  cwd: string
  stdio: {
    stdin?: StdioDisposition
    stdout?: StdioDisposition
    stderr?: StdioDisposition
  }
  graceMs: number
  signal?: AbortSignal
  env?: Record<string, string | undefined>
}

export interface HostSubprocessService {
  resolveExecutable?(command: string, env?: Readonly<Record<string, string>>, signal?: AbortSignal): Promise<string>
  spawn(spec: HostSubprocessSpawnSpec): HostSubprocessHandle
}

/**
 * DSH 工具内容块：仅使用 text 块。
 * 注：DSH 0.4 已支持通过 attachments 服务传递 image 块；本插件默认以纯文本文件路径交付，
 * 以保持跨版本最小依赖与零额外权限面。
 */
export interface HostToolContentBlock {
  type: 'text'
  text: string
}

export interface HostToolExec {
  signal: AbortSignal
  agent?: unknown
}

export interface HostToolOutput {
  schema: Record<string, unknown>
  render(args: unknown, value: unknown): HostToolContentBlock[]
  presentationMeta?(args: unknown, value: unknown): unknown
}

export interface HostToolDefinition {
  name: string
  description: string
  parameters: Record<string, unknown>
  output: HostToolOutput
  execute(args: unknown, exec: HostToolExec): Promise<unknown>
  isConcurrencySafe?(args: unknown): boolean
}

export interface HostToolsService {
  register(definition: HostToolDefinition): Disposer | void
}

export interface HostContext {
  /** cordis 4.0.x 的普通属性根上下文（4.2+ 改为 Symbol.for('cordis.root')）。 */
  root?: unknown
  /** 旧版或部分单测直接挂在 ctx 上的 tools；新版优先走 ctx.get('tools')。 */
  tools?: HostToolsService
  get?(name: string): unknown
  provide?(name: string, value?: unknown): Disposer | void
  logger?: unknown
  effect?(fn: () => void | Disposer, label?: string): Disposer | void
}
