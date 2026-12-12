export interface TerminalSize {
  cols: number
  rows: number
}

/** 仅用于首次、尚未量到任何真实尺寸之前的占位值 */
export const INITIAL_TERMINAL_SIZE: TerminalSize = { cols: 80, rows: 24 }

export function isValidTerminalSize(size: TerminalSize | null | undefined): boolean {
  if (!size) return false
  return (
    size.cols > 0 &&
    size.rows > 0 &&
    Number.isInteger(size.cols) &&
    Number.isInteger(size.rows)
  )
}
