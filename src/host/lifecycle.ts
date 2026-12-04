import type { Disposer, HostContext } from './types.ts'

/**
 * 统一封装 `ctx.effect` 存在性检查与卸载钩子注册。
 * 宿主或无容器单测不提供 `effect` 时静默跳过，不抛异常。
 */
export function onHostDispose(ctx: HostContext | undefined, label: string, cleanup: () => void): void {
  if (typeof ctx?.effect === 'function') {
    ctx.effect(() => cleanup, label)
  }
}

/**
 * 清理函数容器：按注册逆序执行，单条释放失败不阻断其余资源回收。
 */
export class DisposerBag {
  private readonly items: Disposer[] = []

  add(dispose: Disposer | void | null | undefined): void {
    if (typeof dispose === 'function') this.items.push(dispose)
  }

  dispose(): void {
    while (this.items.length > 0) {
      const fn = this.items.pop()
      try {
        fn?.()
      } catch {
        // 卸载阶段的失败不该阻断其余清理
      }
    }
  }

  /** 将整个容器挂载到宿主生命周期上。 */
  bindToHost(ctx: HostContext | undefined, label: string): void {
    onHostDispose(ctx, label, () => this.dispose())
  }
}
