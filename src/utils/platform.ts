/**
 * 平台与快捷键显示。
 *
 * 命令面板刻意避开了 Ctrl+K：在 Windows / Linux 的 shell 里
 * Ctrl+K 是 readline 的「删除到行尾」，终端类应用不能抢占它。
 * 因此使用 Cmd+K（macOS，不与 readline 冲突）与
 * Ctrl+Shift+P（全平台，VS Code 惯例）。
 */

export function isMacPlatform(): boolean {
  const source = `${navigator.platform || ''} ${navigator.userAgent || ''}`
  return /mac|iphone|ipad|ipod/i.test(source)
}

/** 命令面板快捷键的展示文案 */
export function paletteShortcutLabel(): string {
  return isMacPlatform() ? '⌘K' : 'Ctrl+Shift+P'
}

/** 事件是否命中命令面板快捷键 */
export function isPaletteShortcut(event: KeyboardEvent): boolean {
  const key = event.key.toLowerCase()
  if (isMacPlatform()) return event.metaKey && key === 'k'
  return event.ctrlKey && event.shiftKey && key === 'p'
}
