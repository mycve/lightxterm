/**
 * 终端工作目录（OSC 7）解析与转发。
 *
 * 支持 OSC 7 的 shell 会在每次提示符处上报当前目录：
 *   ESC ] 7 ; file://HOSTNAME/PATH BEL
 *   ESC ] 7 ; file://HOSTNAME/PATH ESC \
 * 终端客户端据此就能让文件面板跟随 shell 的 cwd。
 *
 * 注意：这依赖远端 shell 主动上报（bash 需配置 PROMPT_COMMAND，
 * zsh 需在 precmd 里 printf）。未配置时本模块静默不产生任何事件。
 */

type CwdListener = (sessionId: string, path: string) => void

const listeners = new Set<CwdListener>()

export function onCwdChange(listener: CwdListener): () => void {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

export function emitCwdChange(sessionId: string, path: string): void {
  for (const listener of listeners) {
    try {
      listener(sessionId, path)
    } catch (err) {
      console.warn('[cwd] listener failed:', err)
    }
  }
}

// ESC ] 7 ; file://<host><path> (BEL 或 ST)
const OSC7_PATTERN = /\u001b\]7;file:\/\/[^/\u0007\u001b]*([^\u0007\u001b]*)(?:\u0007|\u001b\\)/g

/** 统一路径表示：去掉末尾多余斜杠，根目录保留 "/" */
export function normalizePath(path: string): string {
  if (!path.startsWith('/')) return path
  const trimmed = path.replace(/\/+$/, '')
  return trimmed === '' ? '/' : trimmed
}

/**
 * 从一段终端输出中提取最后一个 OSC 7 上报的目录。
 * 一个数据块里可能包含多条（例如屏幕重绘），取最后一条即最新。
 */
export function extractCwd(chunk: string): string | null {
  let result: string | null = null
  OSC7_PATTERN.lastIndex = 0
  let match: RegExpExecArray | null
  while ((match = OSC7_PATTERN.exec(chunk))) {
    const raw = match[1]
    if (!raw || !raw.startsWith('/')) continue
    try {
      result = normalizePath(decodeURIComponent(raw))
    } catch {
      // 非法百分号编码时退回原始串
      result = normalizePath(raw)
    }
  }
  return result
}
