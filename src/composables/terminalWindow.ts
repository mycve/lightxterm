import { Terminal, type ITheme } from '@xterm/xterm'
import { FitAddon } from '@xterm/addon-fit'
import { SerializeAddon } from '@xterm/addon-serialize'
import { terminalWindow } from '@/api/tauri'
import { isValidTerminalSize } from '@/utils/terminalSize'

type ViewMessage =
  | { type: 'ready' }
  | { type: 'init'; snapshot: string; theme?: ITheme; fontSize?: number; cols: number; rows: number }
  | { type: 'input' | 'output'; data: string }
  | { type: 'resize'; cols: number; rows: number }

export function createTerminalView(terminal: Terminal, closed: () => void, send: (text: string) => void) {
  const token = crypto.randomUUID().replaceAll('-', '')
  const channel = new BroadcastChannel(token)
  let ready = false
  let disposed = false
  const cleanup = () => {
    if (disposed) return
    disposed = true
    channel.close()
    closed()
  }
  channel.onmessage = ({ data }: MessageEvent<ViewMessage>) => {
    if (disposed) return
    if (data.type === 'ready') {
      const serializer = new SerializeAddon()
      terminal.loadAddon(serializer)
      const snapshot = serializer.serialize({ scrollback: 1000 })
      serializer.dispose()
      channel.postMessage({ type: 'init', snapshot, theme: terminal.options.theme,
        fontSize: terminal.options.fontSize, cols: terminal.cols, rows: terminal.rows })
      ready = true
    } else if (data.type === 'input') {
      send(data.data)
    } else if (data.type === 'resize' && isValidTerminalSize(data)) {
      terminal.resize(data.cols, data.rows)
    }
  }
  const opened = terminalWindow(token, cleanup)
  return {
    opened: opened.catch(error => { cleanup(); throw error }),
    write(data: string) {
      if (ready && !disposed) channel.postMessage({ type: 'output', data })
    },
    async close() {
      await opened
      if (!disposed) await terminalWindow(token)
    },
  }
}

// The owning tab keeps the SSH connection. Only terminal bytes and grid size
// travel between the two renderers, never the host configuration.
export function mountTerminalView(token: string) {
  const channel = new BroadcastChannel(token)
  const root = document.getElementById('app')!
  root.style.padding = '8px'
  const term = new Terminal({ cursorBlink: true, scrollback: 10000 })
  const fit = new FitAddon()
  term.loadAddon(fit)
  channel.onmessage = ({ data }: MessageEvent<ViewMessage>) => {
    if (data.type === 'init') {
      term.options.theme = data.theme
      term.options.fontSize = data.fontSize
      root.style.background = data.theme?.background ?? '#141619'
      term.resize(data.cols, data.rows)
      term.open(root)
      term.write(data.snapshot)
      term.onData(text => channel.postMessage({ type: 'input', data: text }))
      const observer = new ResizeObserver(() => {
        if (!isValidTerminalSize(fit.proposeDimensions())) return
        fit.fit()
        channel.postMessage({ type: 'resize', cols: term.cols, rows: term.rows })
      })
      observer.observe(root)
      term.focus()
    } else if (data.type === 'output') term.write(data.data)
  }
  channel.postMessage({ type: 'ready' })
}
