/**
 * 子进程防腐层：对外只暴露纯能力接口 `ProcessRunner`。
 * 优先走宿主的 `ctx.subprocess`（Windows 进程树托管、abort 直连、waitForExit），
 * 宿主未提供或纯 Node 单测环境自动降级为 `node:child_process`。
 */
import { spawn as spawnChild } from 'node:child_process'
import type { HostContext, HostSubprocessHandle, HostSubprocessService } from './types.ts'

export interface RunSpec {
  argv: readonly string[]
  cwd: string
  /** 内部 deadline；到期后终止进程并置 timedOut。 */
  timeoutMs?: number
  /** 调用方取消信号（来自 exec.signal）。 */
  signal?: AbortSignal
  /** 终止宽限期，交给 provider 的终止流程。 */
  graceMs?: number
  /** 每个采集流的内存上限（字节）。 */
  maxBytes?: number
}

export interface RunResult {
  code: number | null
  stdout: string
  stderr: string
  /** 采集窗口溢出了上限：正文可能不完整，调用方必须拒绝交付。 */
  stdoutLossy?: boolean
  timedOut: boolean
  aborted: boolean
}

export interface DetachedSpawnSpec {
  argv: readonly string[]
  cwd: string
  graceMs?: number
}

export interface DetachedProcessHandle {
  stop(): void
}

/** 业务层使用的纯子进程执行能力，完全隔离宿主 Context。 */
export interface ProcessRunner {
  run(spec: RunSpec): Promise<RunResult>
  spawnDetached(spec: DetachedSpawnSpec): DetachedProcessHandle
}

const DEFAULT_MAX_BYTES = 8 * 1024 * 1024
const DEFAULT_GRACE_MS = 2000

/** 从宿主上下文安全解析 subprocess 服务。 */
export function resolveHostSubprocess(ctx: HostContext | undefined): HostSubprocessService | undefined {
  if (ctx === undefined) return undefined
  try {
    const candidate = ctx.get?.('subprocess')
    if (candidate !== null && typeof candidate === 'object'
      && typeof (candidate as HostSubprocessService).spawn === 'function') {
      return candidate as HostSubprocessService
    }
  } catch {
    // 忽略宿主 get 抛错，走 child_process 降级
  }
  return undefined
}

/**
 * 基于宿主上下文创建 `ProcessRunner`。
 * 业务模块只接收该 runner，不再接触原始 `HostContext`。
 */
export function createProcessRunner(ctx?: HostContext): ProcessRunner {
  return {
    run(spec: RunSpec): Promise<RunResult> {
      const service = resolveHostSubprocess(ctx)
      if (service !== undefined) return runViaService(service, spec)
      return runViaChildProcess(spec)
    },
    spawnDetached(spec: DetachedSpawnSpec): DetachedProcessHandle {
      const service = resolveHostSubprocess(ctx)
      if (service === undefined) {
        throw new Error('没有宿主 ctx.subprocess，无法拉起常驻后端进程')
      }
      const handle = service.spawn({
        argv: spec.argv,
        cwd: spec.cwd,
        stdio: { stdin: 'ignore', stdout: 'inherit', stderr: 'inherit' },
        graceMs: spec.graceMs ?? 10_000,
      })
      return { stop: () => handle.terminate() }
    },
  }
}

function isProcessRunner(value: unknown): value is ProcessRunner {
  return value !== null && typeof value === 'object' && typeof (value as ProcessRunner).run === 'function'
}

/**
 * 便捷执行入口：接受 `ProcessRunner` 或 `HostContext`（兼容旧调用点与单测）。
 */
export function runProcess(runnerOrCtx: ProcessRunner | HostContext | undefined, spec: RunSpec): Promise<RunResult> {
  if (isProcessRunner(runnerOrCtx)) return runnerOrCtx.run(spec)
  return createProcessRunner(runnerOrCtx).run(spec)
}

function isAborted(signal?: AbortSignal): boolean {
  return signal?.aborted === true
}

async function runViaService(service: HostSubprocessService, spec: RunSpec): Promise<RunResult> {
  if (isAborted(spec.signal)) {
    return {
      code: null,
      stdout: '',
      stderr: '',
      stdoutLossy: false,
      timedOut: false,
      aborted: true,
    }
  }

  const maxBytes = spec.maxBytes ?? DEFAULT_MAX_BYTES
  const controller = new AbortController()
  const abortOuter = (): void => controller.abort()
  spec.signal?.addEventListener('abort', abortOuter, { once: true })

  let timedOut = false
  const timer = spec.timeoutMs === undefined ? undefined : setTimeout(() => {
    timedOut = true
    controller.abort()
  }, spec.timeoutMs)

  try {
    let handle: HostSubprocessHandle
    try {
      handle = service.spawn({
        argv: spec.argv,
        cwd: spec.cwd,
        stdio: { stdin: 'ignore', stdout: { maxBytes }, stderr: { maxBytes } },
        graceMs: spec.graceMs ?? DEFAULT_GRACE_MS,
        signal: controller.signal,
      })
    } catch (error) {
      if (isAborted(spec.signal) && error instanceof Error && error.name === 'AbortError') {
        return {
          code: null,
          stdout: '',
          stderr: '',
          stdoutLossy: false,
          timedOut: false,
          aborted: true,
        }
      }
      throw error
    }
    let code: number | null = null
    try {
      code = (await handle.done).exitCode
    } catch (error) {
      throw error instanceof Error ? error : new Error(String(error))
    }
    await handle.waitForExit().catch(() => false)
    const outRead = handle.collected.stdout?.readFrom(0)
    const errRead = handle.collected.stderr?.readFrom(0)
    return {
      code,
      stdout: outRead?.text ?? '',
      stderr: errRead?.text ?? '',
      stdoutLossy: outRead?.lossy === true,
      timedOut,
      aborted: isAborted(spec.signal),
    }
  } finally {
    if (timer !== undefined) clearTimeout(timer)
    spec.signal?.removeEventListener('abort', abortOuter)
  }
}

function runViaChildProcess(spec: RunSpec): Promise<RunResult> {
  if (spec.signal?.aborted === true) {
    return Promise.resolve({
      code: null,
      stdout: '',
      stderr: '',
      stdoutLossy: false,
      timedOut: false,
      aborted: true,
    })
  }
  return new Promise<RunResult>((resolve) => {
    const child = spawnChild(spec.argv[0] as string, spec.argv.slice(1), {
      cwd: spec.cwd,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    })
    const maxBytes = spec.maxBytes ?? DEFAULT_MAX_BYTES
    let stdout = ''
    let stderr = ''
    let stdoutBytes = 0
    let stderrBytes = 0
    let stdoutLossy = false
    let timedOut = false

    const append = (target: 'stdout' | 'stderr', chunk: Buffer): void => {
      const used = target === 'stdout' ? stdoutBytes : stderrBytes
      if (used >= maxBytes) {
        if (target === 'stdout') stdoutLossy = true
        return
      }
      const remaining = maxBytes - used
      const slice = chunk.length > remaining ? chunk.subarray(0, remaining) : chunk
      if (target === 'stdout' && chunk.length > remaining) stdoutLossy = true
      const text = slice.toString('utf8')
      if (target === 'stdout') {
        stdout += text
        stdoutBytes += slice.length
      } else {
        stderr += text
        stderrBytes += slice.length
      }
    }
    const appendStdout = (chunk: Buffer): void => append('stdout', chunk)
    const appendStderr = (chunk: Buffer): void => append('stderr', chunk)
    child.stdout?.on('data', appendStdout)
    child.stderr?.on('data', appendStderr)

    const kill = (): void => {
      if (process.platform === 'win32') spawnChild('taskkill', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true })
      else child.kill('SIGKILL')
    }
    const timer = spec.timeoutMs === undefined ? undefined : setTimeout(() => {
      timedOut = true
      kill()
    }, spec.timeoutMs)
    const abortOuter = (): void => { kill() }
    if (spec.signal?.aborted === true) abortOuter()
    else spec.signal?.addEventListener('abort', abortOuter, { once: true })

    child.on('error', (error) => {
      if (timer !== undefined) clearTimeout(timer)
      spec.signal?.removeEventListener('abort', abortOuter)
      resolve({ code: null, stdout, stderr: `${stderr}\n${error.message}`.trim(), stdoutLossy, timedOut, aborted: spec.signal?.aborted === true })
    })
    child.on('close', (code) => {
      if (timer !== undefined) clearTimeout(timer)
      spec.signal?.removeEventListener('abort', abortOuter)
      resolve({ code, stdout, stderr, stdoutLossy, timedOut, aborted: spec.signal?.aborted === true })
    })
  })
}
