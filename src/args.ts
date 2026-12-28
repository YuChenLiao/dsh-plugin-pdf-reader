/** 模型边界上的参数处理：tool 调用里的数字可能是字符串，路径可能是相对/`~` 形式。 */
import { homedir } from 'node:os'
import { isAbsolute, resolve as resolvePath } from 'node:path'

/**
 * 把模型给的数字转成数字。
 *
 * 实测 tool 调用里 `page: 13` 会以字符串 `"13"` 到达；不做转换就会静默退化成
 * "全篇 + 截断"（code review 遗留项）。工具边界上的值一律当不可信输入处理。
 * @param value - 原始参数。
 * @returns 有限数字或 undefined。
 */
export function asNumber(value: unknown): number | undefined {
  if (typeof value === 'number') return Number.isFinite(value) ? value : undefined
  if (typeof value === 'string' && value.trim() !== '') {
    const parsed = Number(value.trim())
    return Number.isFinite(parsed) ? parsed : undefined
  }
  return undefined
}

/**
 * 展开 `~`。
 *
 * `~/.dsh/...` 是「DSH 数据目录」的约定写法，映射到 `DSH_HOME`（宿主已把
 * DSH_HOME 设成 `<用户目录>/.dsh` 时，旧实现会拼出 `<...>/.dsh/.dsh/pdf-cache`
 * 这种叠层路径）。其余 `~/...` 按操作系统用户目录展开。
 * @param input - 可能以 `~` 开头的路径。
 * @returns 绝对路径。
 */
export function expandHome(input: string): string {
  if (!input.startsWith('~')) return resolvePath(input)
  const rest = input.slice(1).replace(/\\/g, '/')
  const dshPrefix = '/.dsh'
  if (rest === dshPrefix || rest.startsWith(`${dshPrefix}/`)) {
    const dshHome = process.env.DSH_HOME
    const base = dshHome !== undefined && dshHome.trim() !== ''
      ? dshHome
      : resolvePath(homedir(), '.dsh')
    const tail = rest.slice(dshPrefix.length)
    return resolvePath(`${base}${tail}`)
  }
  return resolvePath(`${homedir()}${rest}`)
}

/** 输入路径：绝对路径、工作区相对路径（优先按会话 workingDirectory 解析），或 `~` 开头。 */
export function resolveInputPath(input: string, cwd?: string): string {
  if (input.startsWith('~')) return expandHome(input)
  const base = cwd !== undefined && cwd.trim() !== '' ? cwd : process.cwd()
  return isAbsolute(input) ? input : resolvePath(base, input)
}
