/**
 * 宿主防腐层统一出口。
 *
 * 业务层只能从这里获取纯能力接口（ProcessRunner / LoggerLike / 交付常量 / textBlock），
 * 只有四个入口的 `apply(ctx, config)` 与 `src/host/*` 可以接触原始 `HostContext`。
 */
export type {
  Disposer,
  HostContext,
  HostSubprocessHandle,
  HostSubprocessOutcome,
  HostSubprocessOutputRead,
  HostSubprocessOutputReader,
  HostSubprocessService,
  HostSubprocessSpawnSpec,
  HostToolContentBlock,
  HostToolDefinition,
  HostToolExec,
  HostToolOutput,
  HostToolsService,
  LoggerLike,
  StdioDisposition,
} from './types.ts'
export { resolveLogger, resolveLoggerOrConsole } from './logger.ts'
export { DisposerBag, onHostDispose } from './lifecycle.ts'
export {
  HOST_RESULT_CEILING,
  HOST_RESULT_SAFE_BUDGET,
  registerHostTool,
  resolveHostTools,
  sanitizeLosslessJson,
  textBlock,
  type RegisterHostToolOptions,
} from './tools.ts'
export {
  createWorkingDirectoryResolver,
  type WorkingDirectoryResolver,
} from './working-directory.ts'
export {
  createProcessRunner,
  resolveHostSubprocess,
  runProcess,
  type DetachedProcessHandle,
  type DetachedSpawnSpec,
  type ProcessRunner,
  type RunResult,
  type RunSpec,
} from './subprocess.ts'
export {
  attachShared,
  getShared,
  HOST_ROOT_SYMBOL,
  provideShared,
  resetRootFallbackWarning,
  resolveHostRoot,
  type AttachSharedOptions,
} from './shared.ts'
