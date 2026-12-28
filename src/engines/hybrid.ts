/**
 * hybrid 引擎：OpenDataLoader 的 docling 后端。
 *
 * 转换仍由 Java CLI 完成（`--hybrid docling-fast --hybrid-url …`），后端只是加分项：
 * - 后端由用户 `pip install "opendataloader-pdf[hybrid]"` 提供，插件不代装；
 * - 首次启动会下载数百 MB 模型，因此**启动在后台进行**，期间 `available()` 报"初始化中"，
 *   选择链落回 fast，用户不会为一次调用等几分钟；
 * - 后端仅接受显式调用（`explicitOnly: true`），不进入自动链。
 */
import { connect } from 'node:net'
import { readFile, rename, writeFile, mkdir } from 'node:fs/promises'
import { dirname as pathDirname, join } from 'node:path'
import { detectJava } from '../probe/java.ts'
import { createProcessRunner, type HostContext, type ProcessRunner, type RunResult, type RunSpec } from '../host/index.ts'
import { resolveJarPath, UPSTREAM_VERSION } from '../upstream.ts'
import { ENGINE_PRIORITY, EngineError, type Availability, type ConvertRequest, type ConvertResult, type PdfEngine } from '../engines.ts'
import { expandHome } from '../args.ts'
import { attachEngine } from './attach.ts'
import { javaCliConvert } from './java-cli.ts'

export const name = 'dsh-plugin-pdf-reader/hybrid'

/** 后端可执行文件（由 Python 包装提供）。 */
const BACKEND_BINARY = 'opendataloader-pdf-hybrid'

export interface HybridConfig {
  enabled: boolean
  acceptModelDownload: boolean
  port: number
  autoStart: boolean
  hybridUrl?: string
  timeoutMs: number
  /** 启动后端后等待端口就绪的上限（首次含模型下载）。 */
  startTimeoutMs: number
  /** 单次健康检查的 TCP 连接超时。 */
  healthTimeoutMs: number
  /** 转换用的 java 可执行文件。 */
  javaBinary: string
  /** 状态文件所在目录（与工具层 cacheDir 保持一致即可）。 */
  cacheDir: string
  /** docling 后端可执行文件；可为绝对路径（venv 安装时用）。 */
  backendBinary: string
  /** 额外传给后端的参数，如 ['--force-ocr', '--ocr-lang', 'ch_sim,en']。 */
  backendArgs: string[]
}

class ConfigError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'ConfigError'
  }
}

/**
 * 校验 hybrid 配置。开启但未同意模型下载时在装载期报错 —— 报错文案就是"取得同意"的入口。
 * @param raw - 原始配置。
 * @returns 完整配置。
 */
export function resolveHybridConfig(raw: unknown): HybridConfig {
  const input = (raw !== null && typeof raw === 'object' ? raw : {}) as Record<string, unknown>
  const enabled = input.enabled === true
  const acceptModelDownload = input.acceptModelDownload === true
  if (enabled && !acceptModelDownload) {
    throw new ConfigError(
      'hybrid 引擎需要本机具备 docling 后端：先执行 pip install "opendataloader-pdf[hybrid]"（会连带装 docling 与依赖），'
      + '首次转换下载数百 MB 模型，并常驻一个后端进程（默认端口 5002）。'
      + '同意这些之后，把本组件 config.acceptModelDownload 设为 true 并重启。'
      + '若已有自建后端，填 hybridUrl 即可跳过自动启动。',
    )
  }
  const port = typeof input.port === 'number' && Number.isInteger(input.port) && input.port > 0 && input.port < 65_536 ? input.port : 5002
  const timeoutMs = typeof input.timeoutMs === 'number' && Number.isFinite(input.timeoutMs) && input.timeoutMs > 0 ? input.timeoutMs : 600_000
  const startTimeoutMs = typeof input.startTimeoutMs === 'number' && Number.isFinite(input.startTimeoutMs) && input.startTimeoutMs > 0 ? input.startTimeoutMs : 300_000
  const healthTimeoutMs = typeof input.healthTimeoutMs === 'number' && Number.isFinite(input.healthTimeoutMs) && input.healthTimeoutMs > 0 ? input.healthTimeoutMs : 1_500
  return {
    enabled,
    acceptModelDownload,
    port,
    autoStart: input.autoStart !== false,
    ...(typeof input.hybridUrl === 'string' && input.hybridUrl.trim() !== '' ? { hybridUrl: input.hybridUrl.trim() } : {}),
    timeoutMs,
    startTimeoutMs,
    healthTimeoutMs,
    javaBinary: typeof input.javaBinary === 'string' && input.javaBinary.trim() !== '' ? input.javaBinary : 'java',
    cacheDir: typeof input.cacheDir === 'string' && input.cacheDir.trim() !== '' ? input.cacheDir : '~/.dsh/pdf-cache',
    backendBinary: typeof input.backendBinary === 'string' && input.backendBinary.trim() !== '' ? input.backendBinary : BACKEND_BINARY,
    backendArgs: Array.isArray(input.backendArgs)
      ? input.backendArgs.filter((item): item is string => typeof item === 'string' && item.trim() !== '')
      : [],
  }
}

/** 默认后端地址。 */
export function backendUrlOf(cfg: HybridConfig): string {
  return cfg.hybridUrl ?? `http://127.0.0.1:${cfg.port}`
}

/**
 * TCP 探活：不依赖后端暴露的具体健康检查端点，端口通就算就绪。
 */
export function probePort(host: string, port: number, timeoutMs: number): Promise<boolean> {
  return new Promise<boolean>((resolve) => {
    const socket = connect({ host, port })
    let settled = false
    const finish = (ok: boolean): void => {
      if (settled) return
      settled = true
      socket.destroy()
      resolve(ok)
    }
    socket.setTimeout(timeoutMs, () => finish(false))
    socket.once('connect', () => finish(true))
    socket.once('error', () => finish(false))
  })
}

export interface HybridState {
  status: 'starting' | 'ready' | 'failed'
  port: number
  startedAt: string
  detail?: string
}

export interface HybridDeps {
  jarOf?: () => string | null
  run?: (spec: RunSpec) => Promise<RunResult>
  probe?: (host: string, port: number, timeoutMs: number) => Promise<boolean>
  /** 启动后端；返回句柄用于停止。测试里注入假实现。 */
  startBackend?: (cfg: HybridConfig) => { stop(): void }
  stateFile?: string
  /** 供测试跳过真实等待。 */
  sleep?: (ms: number) => Promise<void>
}

const defaultSleep = (ms: number): Promise<void> => new Promise((resolve) => { setTimeout(resolve, ms) })

export function createHybridEngine(runner: ProcessRunner | undefined, cfg: HybridConfig, deps: HybridDeps = {}): PdfEngine {
  const activeRunner = runner ?? createProcessRunner()
  const jarOf = deps.jarOf ?? resolveJarPath
  const run = deps.run ?? ((spec: RunSpec) => activeRunner.run(spec))
  const probe = deps.probe ?? probePort
  const sleep = deps.sleep ?? defaultSleep
  const stateFile = deps.stateFile ?? join(expandHome(cfg.cacheDir), '.hybrid-state.json')
  const startBackend = deps.startBackend ?? ((config: HybridConfig) => activeRunner.spawnDetached({
    argv: backendArgv(config),
    cwd: process.cwd(),
    graceMs: 10_000,
  }))

  let backend: { stop(): void } | null = null
  let starting: Promise<boolean> | null = null

  const target = (): { host: string; port: number } => {
    const url = backendUrlOf(cfg)
    try {
      const parsed = new URL(url)
      return { host: parsed.hostname, port: Number(parsed.port === '' ? (parsed.protocol === 'https:' ? 443 : 80) : parsed.port) }
    } catch {
      return { host: '127.0.0.1', port: cfg.port }
    }
  }

  const isRemote = (): boolean => cfg.hybridUrl !== undefined

  let stateSeq = 0
  const writeState = async (state: HybridState): Promise<void> => {
    const dir = pathDirname(stateFile)
    const payload = JSON.stringify(state, null, 2)
    await mkdir(dir, { recursive: true }).catch(() => undefined)
    stateSeq += 1
    const tmp = `${stateFile}.${process.pid}.${stateSeq}.tmp`
    try {
      await writeFile(tmp, payload, 'utf8')
      await rename(tmp, stateFile)
    } catch {
      await writeFile(stateFile, payload, 'utf8').catch(() => undefined)
    }
  }

  /** 后台启动后端并轮询端口；并发调用共享同一个 promise。 */
  const ensureBackend = (): Promise<boolean> => {
    starting ??= (async () => {
      const { host, port } = target()
      if (await probe(host, port, cfg.healthTimeoutMs)) return true
      if (isRemote() || !cfg.autoStart) {
        await writeState({ status: 'failed', port, startedAt: new Date().toISOString(), detail: isRemote() ? '远程后端不可达' : 'autoStart 已关闭' })
        return false
      }
      await writeState({ status: 'starting', port, startedAt: new Date().toISOString() })
      try {
        backend = startBackend(cfg)
      } catch (error) {
        await writeState({ status: 'failed', port, startedAt: new Date().toISOString(), detail: error instanceof Error ? error.message : String(error) })
        return false
      }
      const deadline = Date.now() + cfg.startTimeoutMs
      while (Date.now() < deadline) {
        await sleep(1_000)
        if (await probe(host, port, cfg.healthTimeoutMs)) {
          await writeState({ status: 'ready', port, startedAt: new Date().toISOString() })
          return true
        }
      }
      await writeState({ status: 'failed', port, startedAt: new Date().toISOString(), detail: `后端在 ${cfg.startTimeoutMs}ms 内未就绪` })
      return false
    })().then((ok) => {
      // 失败不缓存：否则一次网络抖动会让本进程再也不重试启动
      if (!ok) starting = null
      return ok
    })
    return starting
  }

  return {
    name: 'hybrid',
    priority: ENGINE_PRIORITY.hybrid,
    // 实测 8–10s/页（扫描件 + OCR 约 25s/页）：只接受显式调用，不进自动链
    explicitOnly: true,
    version: UPSTREAM_VERSION,
    // 换了后端参数（例如开 --force-ocr）就该是另一份缓存
    cacheSignature: JSON.stringify({ url: backendUrlOf(cfg), args: cfg.backendArgs }),
    async available(signal, allowStart = true): Promise<Availability> {
      if (!cfg.enabled) return { ok: false, reason: '组件已关闭（默认关闭）' }
      if (!cfg.acceptModelDownload) return { ok: false, reason: '未同意模型下载' }
      if (jarOf() === null) return { ok: false, reason: `未安装 @opendataloader/pdf@${UPSTREAM_VERSION}` }
      const java = await detectJava(activeRunner, cfg.javaBinary, signal)
      if (!java.ok) return { ok: false, reason: java.reason ?? 'Java 不可用' }

      const { host, port } = target()
      if (await probe(host, port, cfg.healthTimeoutMs)) return { ok: true }
      if (!allowStart) {
        return { ok: false, reason: 'docling 后端未启动' }
      }
      void ensureBackend().catch(() => false)
      return { ok: false, reason: 'docling 后端未就绪（已在后台启动，首次需下载模型；状态见 ~/.dsh/pdf-cache/.hybrid-state.json）' }
    },
    async convert(request: ConvertRequest): Promise<ConvertResult> {
      const jar = jarOf()
      if (jar === null) throw new EngineError('unavailable', `未安装 @opendataloader/pdf@${UPSTREAM_VERSION}`)
      const { host, port } = target()
      if (!(await probe(host, port, cfg.healthTimeoutMs))) {
        void ensureBackend().catch(() => false)
        throw new EngineError('initializing', 'docling 后端还在初始化（首次需下载模型）。稍后重试，或先让 fast 引擎处理。')
      }

      return javaCliConvert({
        engine: 'hybrid',
        javaBinary: cfg.javaBinary,
        jarPath: jar,
        timeoutMs: cfg.timeoutMs,
        graceMs: 10_000,
        request,
        run,
        extraArgs: {
          hybrid: 'docling-fast',
          hybridUrl: backendUrlOf(cfg),
          hybridTimeout: String(cfg.timeoutMs),
        },
      })
    },
    dispose() {
      backend?.stop()
      backend = null
      starting = null
    },
  }
}

/** 后端的启动 argv。 */
export function backendArgv(cfg: HybridConfig): string[] {
  return [cfg.backendBinary, '--port', String(cfg.port), ...cfg.backendArgs]
}

/** 读后端状态文件（pdf_ping 与排查用）。 */
export async function readHybridState(path?: string): Promise<HybridState | null> {
  const file = path ?? join(expandHome('~/.dsh/pdf-cache'), '.hybrid-state.json')
  try {
    return JSON.parse(await readFile(file, 'utf8')) as HybridState
  } catch {
    return null
  }
}

export function apply(ctx: HostContext, config: unknown): void {
  const cfg = resolveHybridConfig(config)
  const runner = createProcessRunner(ctx)
  attachEngine(ctx, () => createHybridEngine(runner, cfg))
}

export { resolveJarPath }
