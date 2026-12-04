/** fast 引擎：OpenDataLoader（JVM）+ `--to-stdout` → Markdown。 */
import { detectJava } from '../probe/java.ts'
import { createProcessRunner, type HostContext, type ProcessRunner, type RunResult, type RunSpec } from '../host/index.ts'
import { buildConvertArgv, classifyFailure, resolveJarPath, UPSTREAM_VERSION } from '../upstream.ts'
import { PAGE_SEPARATOR, parsePageRange } from '../pages.ts'
import { ENGINE_PRIORITY, type Availability, type ConvertRequest, type ConvertResult, type PdfEngine } from '../engines.ts'
import { attachEngine } from './attach.ts'
import { javaCliConvert } from './java-cli.ts'

export { buildConvertArgv, classifyFailure, PAGE_SEPARATOR, parsePageRange, resolveJarPath, UPSTREAM_VERSION }

export const name = 'dsh-plugin-pdf-reader/fast'

export interface FastConfig {
  enabled: boolean
  javaBinary: string
  timeoutMs: number
}

export function resolveFastConfig(raw: unknown): FastConfig {
  const input = (raw !== null && typeof raw === 'object' ? raw : {}) as Record<string, unknown>
  const javaBinary = typeof input.javaBinary === 'string' && input.javaBinary.trim() !== '' ? input.javaBinary : 'java'
  const timeoutMs = typeof input.timeoutMs === 'number' && Number.isFinite(input.timeoutMs) && input.timeoutMs > 0 ? input.timeoutMs : 120_000
  return { enabled: input.enabled !== false, javaBinary, timeoutMs }
}

/** 测试注入点：jar 定位与子进程执行。 */
export interface FastDeps {
  jarOf?: () => string | null
  run?: (spec: RunSpec) => Promise<RunResult>
}

export function createFastEngine(runner: ProcessRunner | undefined, cfg: FastConfig, deps: FastDeps = {}): PdfEngine {
  const jarOf = deps.jarOf ?? resolveJarPath
  const activeRunner = runner ?? createProcessRunner()
  const run = deps.run ?? ((spec: RunSpec) => activeRunner.run(spec))

  return {
    name: 'fast',
    priority: ENGINE_PRIORITY.fast,
    version: UPSTREAM_VERSION,
    async available(signal): Promise<Availability> {
      if (!cfg.enabled) return { ok: false, reason: '组件已关闭（enabled: false）' }
      if (jarOf() === null) return { ok: false, reason: `未安装 @opendataloader/pdf@${UPSTREAM_VERSION}` }
      const java = await detectJava(activeRunner, cfg.javaBinary, signal)
      if (!java.ok) return { ok: false, reason: java.reason ?? 'Java 不可用' }
      return { ok: true }
    },
    convert(request: ConvertRequest): Promise<ConvertResult> {
      return javaCliConvert({
        engine: 'fast',
        javaBinary: cfg.javaBinary,
        jarPath: jarOf(),
        timeoutMs: cfg.timeoutMs,
        graceMs: 5000,
        request,
        run,
      })
    },
  }
}

export function apply(ctx: HostContext, config: unknown): void {
  const cfg = resolveFastConfig(config)
  const runner = createProcessRunner(ctx)
  attachEngine(ctx, () => createFastEngine(runner, cfg))
}
