/**
 * JVM CLI 公共转换执行链：fast 与 hybrid 共享。
 *
 * 统一处理：jar 存在性校验、输入路径绝对化（防 cwd 二次拼接）、子进程执行、
 * 取消/超时/退出码分类、stdoutLossy 拒绝与空输出保护。
 */
import { dirname, isAbsolute, resolve as resolvePath } from 'node:path'
import { EngineError, type ConvertRequest, type ConvertResult, type EngineName } from '../engines.ts'
import type { ProcessRunner, RunResult, RunSpec } from '../host/subprocess.ts'
import { buildConvertArgv, classifyFailure, UPSTREAM_VERSION } from '../upstream.ts'

export interface JavaCliConvertOptions {
  engine: Exclude<EngineName, 'fallback'>
  javaBinary: string
  jarPath: string | null
  timeoutMs: number
  graceMs: number
  request: ConvertRequest
  run: (spec: RunSpec) => Promise<RunResult>
  extraArgs?: Record<string, unknown>
}

export async function javaCliConvert(options: JavaCliConvertOptions): Promise<ConvertResult> {
  if (options.jarPath === null) {
    throw new EngineError('unavailable', `未安装 @opendataloader/pdf@${UPSTREAM_VERSION}`)
  }

  // 相对路径必须先绝对化：cwd 会被设成文件所在目录，直接传相对路径会被二次拼接
  const input = isAbsolute(options.request.absPath)
    ? options.request.absPath
    : resolvePath(options.request.absPath)

  const argv = buildConvertArgv(options.javaBinary, options.jarPath, {
    input,
    ...(options.request.pages === undefined ? {} : { pages: options.request.pages }),
    ...(options.request.password === undefined ? {} : { password: options.request.password }),
    ...(options.extraArgs === undefined ? {} : { extra: options.extraArgs }),
  })

  const result = await options.run({
    argv,
    cwd: dirname(input),
    timeoutMs: options.timeoutMs,
    signal: options.request.signal,
    graceMs: options.graceMs,
  })

  if (result.aborted) throw new EngineError('aborted', '转换被取消')
  if (result.timedOut) throw new EngineError('timeout', `${options.engine} 引擎转换超时（${options.timeoutMs}ms）`)
  if (result.code !== 0) {
    const failure = classifyFailure(result)
    throw new EngineError(failure.kind, failure.message)
  }
  // 采集窗口溢出会丢掉 stdout 开头：正文缺页、页码错位，绝不能当成功结果交付
  if (result.stdoutLossy === true) {
    throw new EngineError('engine-error', `${options.engine} 引擎输出超过采集上限，开头已丢失；请用 pages 分段提取`)
  }
  if (result.stdout.trim() === '') {
    throw new EngineError('engine-error', '转换成功但没有任何输出（疑似扫描件或空文档）')
  }

  return {
    markdown: result.stdout,
    engine: options.engine,
    engineVersion: UPSTREAM_VERSION,
    degraded: false,
  }
}

export type { ProcessRunner }
