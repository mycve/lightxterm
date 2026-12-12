/**
 * 时间格式化。
 *
 * 列表里用定宽紧凑格式而不是 `toLocaleString()`：
 * 各语言下宽度不再跳动、便于列对齐，且省略秒后「更新」列可以明显收窄。
 */

function pad(value: number): string {
  return String(value).padStart(2, '0')
}

/** 定宽 `YYYY-MM-DD HH:mm`（16 字符），用于文件列表 */
export function formatCompactTime(mtimeSeconds?: number): string {
  if (!mtimeSeconds) return '--'
  const date = new Date(mtimeSeconds * 1000)
  if (Number.isNaN(date.getTime())) return '--'
  return (
    `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}` +
    ` ${pad(date.getHours())}:${pad(date.getMinutes())}`
  )
}

/** 跟随系统区域设置的完整时间，用于属性面板（不丢精度） */
export function formatFullTime(mtimeSeconds?: number): string {
  if (!mtimeSeconds) return '--'
  const date = new Date(mtimeSeconds * 1000)
  return Number.isNaN(date.getTime()) ? '--' : date.toLocaleString()
}
