/** 引擎组件通过防腐层共享通道向工具层注册能力。 */
import { attachShared, type HostContext } from '../host/index.ts'
import type { EngineRegistry, PdfEngine } from '../engines.ts'

function isEngineRegistry(candidate: unknown): candidate is EngineRegistry {
  return candidate !== null
    && typeof candidate === 'object'
    && typeof (candidate as EngineRegistry).register === 'function'
}

/**
 * 将引擎注册进主入口发布的 `pdfEngines` 注册表。
 * 底层共享通道、cordis 根上下文兼容、短轮询与生命周期卸载全由 `src/host/shared.ts` 托管。
 */
export function attachEngine(ctx: HostContext, make: () => PdfEngine): void {
  attachShared(
    ctx,
    'pdfEngines',
    isEngineRegistry,
    (registry) => registry.register(make()),
    {
      label: 'pdf-reader: attach engine',
      scope: 'pdf-reader',
      missingWarning: '未找到 pdfEngines 注册表：工具层组件没有装载，本引擎不生效',
    },
  )
}
