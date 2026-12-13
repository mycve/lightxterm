import { nextTick, reactive, ref } from 'vue'
import { useI18n } from 'vue-i18n'
import { Terminal } from '@xterm/xterm'
import { FitAddon } from '@xterm/addon-fit'
import { SearchAddon } from '@xterm/addon-search'
import '@xterm/xterm/css/xterm.css'
import { useAppStore, type ConnectionConfig } from '@/stores/app'
import { createTerminalView } from './terminalWindow'
import { copyText } from '@/utils/clipboard'
import { emitCwdChange, extractCwd } from '@/utils/cwd'
import { describeSshError, getJumpHost, sshErrorDetail, trustedHostKey, withKeyPassphrase } from '@/utils/sshCredentials'
import { restoreForwards } from '@/utils/sshForwards'
import {
  INITIAL_TERMINAL_SIZE,
  isValidTerminalSize,
  type TerminalSize,
} from '@/utils/terminalSize'
import { Message } from '@arco-design/web-vue'
import {
  connectSsh,
  disconnectSsh,
  rebindSshMcp,
  openShell,
  openLocalShell,
  closeLocalShell,
  sendShellInput,
  setShellSize,
  onShellOutput,
  onShellDisconnected,
  type ShellOutputEvent,
  type ShellDisconnectedEvent,
  type SshEndpoint,
} from '@/api/tauri'

interface TerminalSession {
  id: string
  terminal: Terminal
  fitAddon: FitAddon
  searchAddon?: SearchAddon
  container: HTMLElement
  view?: ReturnType<typeof createTerminalView>
}

interface JumpOptions {
  credentials: ConnectionConfig
  probeFingerprint: boolean
}

const MIN_FONT_SIZE = 9
const MAX_FONT_SIZE = 28
let terminalFontSize = Number(localStorage.getItem('lightxterm_terminal_font_size') || 13)

// 终端会话映射
const terminalSessions = new Map<string, TerminalSession>()
const sessionConfigs = new Map<string, ConnectionConfig>()
const reconnectingSessions = reactive(new Set<string>())
const pendingShells = new Map<string, { output: string; disconnect?: ShellDisconnectedEvent }>()
const recoveryJobs = new Map<string, AbortController>()
const RECOVERY_DELAYS = [1000, 2000, 4000, 8000, 15000, 30000]

function waitForRecovery(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.resolve()
  return new Promise(resolve => {
    const finish = () => {
      clearTimeout(timer)
      signal.removeEventListener('abort', finish)
      resolve()
    }
    const timer = setTimeout(finish, ms)
    signal.addEventListener('abort', finish, { once: true })
  })
}

// OSC 7 工作目录跟踪：按会话保存上一块的尾巴（转义序列可能跨数据块）
const cwdTailBySession = new Map<string, string>()
const lastCwdBySession = new Map<string, string>()
const OSC7_TAIL_LENGTH = 160

/**
 * 最近一次在「可见」终端上量到的真实尺寸。
 * 隐藏的终端量不出尺寸，此时必须复用它，而不是回退到 80x24。
 */
let lastGoodSize: TerminalSize = { ...INITIAL_TERMINAL_SIZE }

// Shell 输出监听器
let shellUnlisten: (() => void) | null = null
let disconnectUnlisten: (() => void) | null = null
let shellListenersReady: Promise<void> | null = null
let themeChangeHandler: (() => void) | null = null
// 尺寸监听（用于销毁时清理）
let resizeObserver: ResizeObserver | null = null
let resizeHandler: (() => void) | null = null
let resizeObservedElement: HTMLElement | null = null

export function useTerminal() {
  const terminalRef = ref<HTMLElement>()
  const store = useAppStore()
  const { t } = useI18n()

  // 初始化终端
  function initTerminal() {
    shellListenersReady = initShellListener()
    void shellListenersReady.catch(err => console.warn('[Terminal] Failed to listen for SSH events:', err))
    initResizeObserver()
    initThemeListener()
  }

  function canSendToShell(sessionId: string) {
    return store.sessions.some(session => session.sessionId === sessionId && session.status === 'connected')
  }

  function findInTerminal(sessionId: string, term: string, mode: 'next' | 'previous' | 'incremental', options: { caseSensitive: boolean; regex: boolean }) {
    const session = terminalSessions.get(sessionId)
    if (!session || !term) return false
    if (!session.searchAddon) {
      session.searchAddon = new SearchAddon()
      session.terminal.loadAddon(session.searchAddon)
    }
    const settings = {
      ...options,
      incremental: mode === 'incremental',
      decorations: {
        matchBackground: '#695027',
        activeMatchBackground: '#81651e',
        matchOverviewRuler: '#b78b38',
        activeMatchColorOverviewRuler: '#edc168',
      },
    }
    return mode === 'previous'
      ? session.searchAddon.findPrevious(term, settings)
      : session.searchAddon.findNext(term, settings)
  }

  function clearTerminalSearch(id: string) {
    terminalSessions.get(id)?.searchAddon?.clearDecorations()
  }

  function focusTerminal(id: string) {
    terminalSessions.get(id)?.terminal.focus()
  }

  function getTerminalTheme() {
    const styles = getComputedStyle(document.documentElement)
    return {
      background: styles.getPropertyValue('--terminal-bg').trim() || '#0a0f18',
      foreground: styles.getPropertyValue('--terminal-fg').trim() || '#c9d7ff',
      cursor: styles.getPropertyValue('--terminal-cursor').trim() || '#c9d7ff',
      selectionBackground: 'rgba(90, 150, 255, 0.3)',
    }
  }

  function applyTerminalTheme() {
    const theme = getTerminalTheme()
    terminalSessions.forEach((session) => {
      session.terminal.options.theme = theme
    })
  }

  function initThemeListener() {
    if (themeChangeHandler) return
    themeChangeHandler = () => {
      requestAnimationFrame(applyTerminalTheme)
    }
    window.addEventListener('lightxterm-theme-change', themeChangeHandler)
    window.matchMedia?.('(prefers-color-scheme: dark)').addEventListener?.('change', themeChangeHandler)
  }

  function setTerminalFontSize(size: number, targetSessionId?: string) {
    terminalFontSize = Math.min(MAX_FONT_SIZE, Math.max(MIN_FONT_SIZE, size))
    localStorage.setItem('lightxterm_terminal_font_size', String(terminalFontSize))

    terminalSessions.forEach((session, id) => {
      if (targetSessionId && id !== targetSessionId) return
      session.terminal.options.fontSize = terminalFontSize
      if (id === store.activeSessionId) void syncSize(id)
    })
  }

  function adjustTerminalFontSize(delta: number, sessionId?: string) {
    setTerminalFontSize(terminalFontSize + delta, sessionId)
  }

  function getLocalizedDisconnectReason(reason: string) {
    const lowerReason = reason.toLowerCase()

    if (
      reason.includes('用户') ||
      reason.includes('主动') ||
      reason.includes('关闭') ||
      lowerReason.includes('user') ||
      lowerReason.includes('closed') ||
      lowerReason.includes('eof')
    ) {
      return t('terminal.disconnectReasons.closed')
    }

    if (
      reason.includes('网络') ||
      reason.includes('连接') ||
      reason.includes('断开') ||
      reason.includes('会话') ||
      reason.includes('服务器') ||
      lowerReason.includes('connection') ||
      lowerReason.includes('network') ||
      lowerReason.includes('reset by peer') ||
      lowerReason.includes('broken pipe') ||
      lowerReason.includes('failed getting banner') ||
      lowerReason.includes('socket') ||
      lowerReason.includes('timed out') ||
      lowerReason.includes('timeout')
    ) {
      return t('terminal.disconnectReasons.network')
    }

    return t('terminal.disconnectReasons.unknown')
  }

  // 初始化 Shell 输出监听
  function writeShellOutput({ id, data }: ShellOutputEvent) {
    if (!store.sessions.some(s => s.sessionId === id)) return
    const target = terminalSessions.get(id)
    target?.terminal.write(data)
    target?.view?.write(data)

    const previousTail = cwdTailBySession.get(id) || ''
    const buffer = previousTail + data
    const cwd = extractCwd(buffer)
    if (cwd && cwd !== lastCwdBySession.get(id)) {
      lastCwdBySession.set(id, cwd)
      store.setTerminalCwd(id, cwd)
      if (store.followTerminalCwd) emitCwdChange(id, cwd)
    }
    cwdTailBySession.set(id, buffer.slice(-OSC7_TAIL_LENGTH))
  }

  async function initShellListener() {
    if (shellUnlisten) return
    
    shellUnlisten = await onShellOutput((event: ShellOutputEvent) => {
      const candidate = pendingShells.get(event.id)
      if (candidate) candidate.output = (candidate.output + event.data).slice(-262_144)
      else writeShellOutput(event)
    })

    // 监听 Shell 断开事件
    disconnectUnlisten = await onShellDisconnected((event: ShellDisconnectedEvent) => {
      const candidate = pendingShells.get(event.id)
      if (candidate) {
        candidate.disconnect = event
        return
      }
      const sessionInfo = store.sessions.find(s => s.sessionId === event.id)
      if (!sessionInfo) return
      if (sessionInfo.local) {
        disposeTerminalSession(event.id)
        store.removeSession(event.id)
        return
      }
      const wasConnected = sessionInfo.status === 'connected'
      const displayReason = event.retryable ? t('terminal.disconnectReasons.network') : getLocalizedDisconnectReason(event.reason)
      store.updateSessionStatus(event.id, 'disconnected')
      const session = terminalSessions.get(event.id)
      if (session) {
        // 在终端显示断开提示（红色），使用国际化
        session.terminal.writeln('')
        session.terminal.writeln('\x1b[31m═══════════════════════════════════════\x1b[0m')
        session.terminal.writeln(`\x1b[31m  ⚠ ${t('terminal.disconnected')}\x1b[0m`)
        session.terminal.writeln(`\x1b[33m  ${t('terminal.disconnectReason')}: ${displayReason}\x1b[0m`)
        session.terminal.writeln('\x1b[31m═══════════════════════════════════════\x1b[0m')
      }

      if (wasConnected && ((sessionInfo.mcpUrl && sessionInfo.mcpReconnect !== false) || (event.retryable && getSessionConfig(event.id)?.autoReconnect))) {
        void recover(event.id)
        return
      }
      Message.warning({
        content: t('message.sessionDisconnected', { label: sessionInfo.label, reason: displayReason }),
        duration: 5000,
      })
    })
  }

  // 隐藏的终端保留自己的网格和 PTY 尺寸，显示后再一起调整。
  function initResizeObserver() {
    if (!terminalRef.value) return
    if (resizeObserver) return // 避免重复初始化

    resizeHandler = () => {
      for (const id of visibleIds()) void syncSize(id)
    }

    resizeObservedElement = terminalRef.value
    resizeObserver = new ResizeObserver(resizeHandler)
    resizeObserver.observe(resizeObservedElement)
    window.addEventListener('resize', resizeHandler)
  }

  /** 只调整已经挂载、可测量的终端。 */
  function fitVisibleSession(session: TerminalSession) {
    if (session.view || !visibleIds().includes(session.id) || !session.container.clientWidth || !session.container.clientHeight) return
    try {
      if (!isValidTerminalSize(session.fitAddon.proposeDimensions())) return
      session.fitAddon.fit()
      lastGoodSize = { cols: session.terminal.cols, rows: session.terminal.rows }
      const tab = store.sessions.find(item => item.sessionId === session.id)
      if (tab) tab.grid = lastGoodSize.cols + ' × ' + lastGoodSize.rows
    } catch (err) {
      console.warn('[Terminal] fit failed:', err)
    }
  }

  // 获取或创建终端会话
  function getOrCreateSession(sessionId: string): TerminalSession {
    if (terminalSessions.has(sessionId)) {
      return terminalSessions.get(sessionId)!
    }

    const terminal = new Terminal({
      ...lastGoodSize,
      allowProposedApi: true,
      cursorBlink: true,
      fontFamily: '"JetBrains Mono", "Fira Code", monospace',
      fontSize: terminalFontSize,
      scrollback: 10000,           // 滚动缓冲区行数
      scrollOnUserInput: true,     // 用户输入时滚动到底部
      smoothScrollDuration: 100,   // 平滑滚动动画时长
      theme: getTerminalTheme(),
    })

    const fitAddon = new FitAddon()
    terminal.loadAddon(fitAddon)

    const container = document.createElement('div')
    container.className = 'terminal-instance'
    container.style.position = 'relative'
    container.style.overflow = 'hidden'

    // 监听输入 - 检查当前 sessionId 是否仍然存在于 terminalSessions
    const session: TerminalSession = { id: sessionId, terminal, fitAddon, container }
    terminal.onResize(({ cols, rows }) => {
      if (!session.view || !canSendToShell(session.id)) return
      const tab = store.sessions.find(item => item.sessionId === session.id)
      if (tab) tab.grid = cols + ' × ' + rows
      void setShellSize(session.id, cols, rows).catch(() => {})
    })
    terminal.onData((data) => {
      if (session.view || store.activeSessionId !== session.id || !canSendToShell(session.id)) return
      sendShellInput(session.id, data).catch(err => console.warn('[Terminal] 发送输入失败:', err))
    })
    container.addEventListener('pointerdown', () => store.switchSession(session.id), true)
    container.addEventListener('focusin', () => store.switchSession(session.id))
    container.addEventListener('mouseup', event => {
      if (!store.copySelection || event.button !== 0 || !terminal.hasSelection()) return
      void copyText(terminal.getSelection()).catch(() => Message.error(t('message.copyFailed')))
    })
    container.addEventListener('contextmenu', async event => {
      if (!store.pasteRight || !canSendToShell(session.id)) return
      event.preventDefault()
      const target = session.id
      try {
        const text = await navigator.clipboard.readText()
        if (session.id === target && store.activeSessionId === target && canSendToShell(target)) terminal.paste(text)
      } catch {
        Message.error(t('common.error'))
      }
    })
    terminalSessions.set(sessionId, session)
    
    return session
  }

  async function toggleWindow(id: string) {
    const session = terminalSessions.get(id)
    const tab = store.sessions.find(item => item.sessionId === id)
    if (!session || !tab) return
    try {
      if (session.view) {
        await session.view.close()
        return
      }
      const view = createTerminalView(session.terminal, () => {
        session.view = undefined
        tab.detached = false
        if (store.activeSessionId === session.id) mountTerminal(session.id)
      }, text => {
        if (canSendToShell(session.id)) void sendShellInput(session.id, text).catch(() => {})
      })
      session.view = view
      tab.detached = true
      await view.opened
    } catch {
      Message.error(t('common.error'))
    }
  }

  function visibleIds() {
    if (store.split) return store.panes
    return store.activeSessionId ? [store.activeSessionId] : []
  }

  function mountTerminal(sessionId: string) {
    const root = terminalRef.value
    if (!root || store.activeSessionId !== sessionId) return
    const visible = visibleIds()
    for (const [id, session] of terminalSessions) {
      if (!visible.includes(id)) session.container.style.display = 'none'
    }
    for (const [index, id] of visible.entries()) {
      const session = getOrCreateSession(id)
      const { container, terminal } = session
      if (!container.parentElement) root.appendChild(container)
      container.style.display = 'block'
      if (store.split === 'grid') {
        const row = Math.floor(index / 2) + 1
        const column = index % 2 + 1
        container.style.gridArea = visible.length === 3 && index === 2 ? '2 / 1 / 3 / 3' : row + ' / ' + column
      } else {
        container.style.gridArea = store.split === 'rows' ? (index + 1) + ' / 1' : '1 / ' + (index + 1)
      }
      container.classList.toggle('focused', id === sessionId)
      if (!terminal.element) terminal.open(container)
      void syncSize(id)
    }
    if (!store.editorVisible) focusTerminal(sessionId)
  }

  async function openLocalTerminal() {
    const id = 'local-' + crypto.randomUUID()
    const base = t('terminal.local')
    let number = 1
    while (store.sessions.some(s => s.label === base + ' #' + number)) number++
    store.addSession({
      sessionId: id, label: base + ' #' + number, local: true, configId: '',
      sftpPath: '', sftpItems: [], status: 'connecting',
    })
    try {
      await shellListenersReady
      await nextTick()
      if (!store.sessions.some(s => s.sessionId === id)) return
      const { terminal } = getOrCreateSession(id)
      await openLocalShell(id, terminal.cols, terminal.rows)
      if (!store.sessions.some(s => s.sessionId === id)) {
        await closeLocalShell(id)
        return
      }
      store.updateSessionStatus(id, 'connected')
      void syncSize(id)
      if (store.activeSessionId === id) terminal.focus()
    } catch {
      disposeTerminalSession(id)
      store.removeSession(id)
      Message.error(t('terminal.localFailed'))
    }
  }

  // 连接 SSH
  // skipFingerprintCheck: 用于已确认指纹后的重新连接
  function escapeRegExp(value: string) {
    return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  }

  function createSessionLabel(config: ConnectionConfig, preferredLabel?: string) {
    if (preferredLabel && !store.sessions.some(session => session.label === preferredLabel)) {
      return preferredLabel
    }

    const base = config.name || config.host
    const pattern = new RegExp(`^${escapeRegExp(base)} #(\\d+)$`)
    const usedNumbers = new Set<number>()
    let maxNumber = 0

    store.sessions
      .filter(session => session.configId === config.id)
      .forEach((session) => {
        const match = session.label.match(pattern)
        if (!match) return
        const number = Number(match[1])
        if (!Number.isFinite(number)) return
        usedNumbers.add(number)
        maxNumber = Math.max(maxNumber, number)
      })

    for (let number = 1; number <= maxNumber + 1; number++) {
      if (!usedNumbers.has(number)) {
        return `${base} #${number}`
      }
    }

    return `${base} #${maxNumber + 1}`
  }

  function createEndpoint(config: ConnectionConfig, trusted: boolean): SshEndpoint {
    const credentials = withKeyPassphrase(config)
    return {
      host: config.host,
      port: config.port,
      user: config.user,
      auth_type: config.authType,
      password: config.authType === 'cert' ? credentials.keyPassphrase : config.password,
      private_key_path: config.privateKeyPath,
      certificate_path: config.certificatePath,
      expected_host_key: trusted ? trustedHostKey(config) : undefined,
    }
  }

  function registerConnection(sessionId: string, config: ConnectionConfig, skipFingerprintCheck: boolean, options?: JumpOptions) {
    const endpoint = createEndpoint(config, skipFingerprintCheck)
    const jump = options?.credentials ?? getJumpHost(config, store.connections)
    return connectSsh({
      ...endpoint,
      id: sessionId,
      jump_host: jump ? createEndpoint(jump, !options?.probeFingerprint) : undefined,
      skip_fingerprint_check: !!endpoint.expected_host_key,
    })
  }

  async function connect(
    config: ConnectionConfig,
    skipFingerprintCheck = false,
    preferredLabel?: string,
    activate = true,
    jump?: JumpOptions,
  ): Promise<{ fingerprint: string; jumpFingerprint: boolean } | { sessionId: string }> {
    await shellListenersReady
    const sessionId = crypto.randomUUID()
    const started = performance.now()
    const result = await registerConnection(sessionId, config, skipFingerprintCheck, jump)

    // 如果有指纹且未跳过检查，返回供确认（首次连接）
    if (result?.fingerprint) {
      return { fingerprint: result.fingerprint, jumpFingerprint: !!result.jump_fingerprint }
    }

    // 计算会话标签
    const label = createSessionLabel(config, preferredLabel)
    
    // 默认 SFTP 路径
    const sftpPath = config.user === 'root' ? '/root' : `/home/${config.user}`

    // 添加会话
    store.addSession({
      sessionId,
      configId: config.id,
      label,
      sftpPath,
      sftpItems: [],
      status: 'connecting',
    }, activate)
    sessionConfigs.set(sessionId, { ...config })

    try {
      // The shell can send its first output before the terminal panel mounts the tab.
      const { terminal } = getOrCreateSession(sessionId)
      await nextTick()
      if (store.activeSessionId === sessionId) mountTerminal(sessionId)
      await openShell({
        id: sessionId,
        encoding: store.encoding,
        cols: terminal.cols,
        rows: terminal.rows,
      })
    } catch (error) {
      store.removeSession(sessionId)
      disposeTerminalSession(sessionId)
      try {
        await disconnectSsh(sessionId)
      } catch {}
      throw error
    }

    const tab = store.sessions.find(session => session.sessionId === sessionId)
    if (tab?.status !== 'connecting') {
      throw new Error(t('terminal.disconnected'))
    }
    tab.connectMs = Math.round(performance.now() - started)
    store.updateSessionStatus(sessionId, 'connected')
    const host = store.connections.find(item => item.id === config.id)
    if (host) {
      host.lastUsed = Date.now()
      store.saveToStorage()
    }
    void restoreForwards(store, sessionId)

    void syncSize(sessionId)
    return { sessionId }
  }

  function getSessionConfig(sessionId: string) {
    const session = store.sessions.find(item => item.sessionId === sessionId)
    if (!session) return
    const original = sessionConfigs.get(sessionId)
    const saved = store.connections.find(item => item.id === session.configId)
    if (!original) return saved
    if (saved && saved.host === original.host && saved.port === original.port && saved.user === original.user) {
      return saved
    }
    return original
  }

  async function replaceShell(sessionId: string, signal?: AbortSignal) {
    const previous = store.sessions.find(item => item.sessionId === sessionId)
    if (!previous || previous.status === 'connecting') return
    const config = getSessionConfig(sessionId)
    if (!config) throw new Error(t('message.selectConnection'))

    const isCurrent = () => !signal?.aborted && store.sessions.includes(previous)
    const nextId = crypto.randomUUID()
    const candidate: { output: string; disconnect?: ShellDisconnectedEvent } = { output: '' }
    const checkCandidate = () => {
      if (candidate.disconnect) throw new Error(candidate.disconnect.reason)
    }
    pendingShells.set(nextId, candidate)
    let committed = false
    let previousClosed = false
    try {
      await shellListenersReady
      if (!isCurrent()) return
      const started = performance.now()
      const result = await registerConnection(nextId, config, true)
      if (result.fingerprint) throw new Error(result.jump_fingerprint ? 'ssh_jump:ssh_host_key_unavailable' : 'ssh_host_key_unavailable')
      if (!isCurrent()) return
      const { cols, rows } = getOrCreateSession(sessionId).terminal
      await openShell({ id: nextId, encoding: store.encoding, cols, rows, recovery: !!signal })
      if (!isCurrent()) return
      checkCandidate()

      await disconnectSsh(sessionId)
      previousClosed = true
      if (!isCurrent()) return
      checkCandidate()
      if (previous.mcpTabId) {
        await rebindSshMcp(nextId, previous.mcpTabId)
        if (!isCurrent()) return
        checkCandidate()
      }

      const terminal = terminalSessions.get(sessionId)
      if (terminal) {
        void terminal.view?.close().catch(() => {})
        terminalSessions.delete(sessionId)
        terminal.id = nextId
        terminalSessions.set(nextId, terminal)
        // Leave the old shell's alternate screen and reset terminal modes without clearing scrollback.
        terminal.terminal.write('\x1b[?1049l\x1b[!p\r\n')
        terminal.terminal.writeln(t('terminal.reconnected'))
      }
      sessionConfigs.delete(sessionId)
      sessionConfigs.set(nextId, { ...config })
      cwdTailBySession.delete(sessionId)
      lastCwdBySession.delete(sessionId)
      previous.connectMs = Math.round(performance.now() - started)
      store.replaceSessionConnection(sessionId, nextId)
      writeShellOutput({ id: nextId, data: candidate.output })
      committed = true
      void restoreForwards(store, nextId)
      void syncSize(nextId)
    } finally {
      pendingShells.delete(nextId)
      if (!committed) {
        if (previousClosed && isCurrent()) store.updateSessionStatus(sessionId, 'disconnected')
        await disconnectSsh(nextId).catch(() => {})
      }
    }
  }

  async function reconnect(sessionId: string) {
    if (reconnectingSessions.has(sessionId)) return
    reconnectingSessions.add(sessionId)
    try {
      await replaceShell(sessionId)
    } catch (error) {
      if (store.sessions.some(item => item.sessionId === sessionId)) Message.error(describeSshError(error, t))
    } finally {
      reconnectingSessions.delete(sessionId)
    }
  }

  async function recover(sessionId: string) {
    if (reconnectingSessions.has(sessionId)) return
    const job = new AbortController()
    recoveryJobs.set(sessionId, job)
    reconnectingSessions.add(sessionId)
    let lastError: unknown
    const mcpEnabled = () => store.sessions.some(item => item.sessionId === sessionId && !!item.mcpUrl && item.mcpReconnect !== false)
    try {
      for (let attempt = 0; ; attempt++) {
        if (attempt >= RECOVERY_DELAYS.length && !mcpEnabled()) break
        const delay = RECOVERY_DELAYS[Math.min(attempt, RECOVERY_DELAYS.length - 1)]
        await waitForRecovery(delay, job.signal)
        if (job.signal.aborted || (!mcpEnabled() && !getSessionConfig(sessionId)?.autoReconnect)) return
        try {
          await replaceShell(sessionId, job.signal)
          return
        } catch (error) {
          lastError = error
          if (!sshErrorDetail(error)?.startsWith('connection_disconnected:')) break
        }
      }
      if (job.signal.aborted) return
      const detail = describeSshError(lastError, t)
      terminalSessions.get(sessionId)?.terminal.writeln(t('terminal.recoveryFailed', { detail }))
    } finally {
      recoveryJobs.delete(sessionId)
      reconnectingSessions.delete(sessionId)
    }
  }

  // 断开连接
  async function disconnect(sessionId: string) {
    const session = store.sessions.find(item => item.sessionId === sessionId)
    if (!session) return
    const draft = store.editors.find(file => file.session === session && (file.modified || file.saving))
    if (draft) {
      store.activateEditor(draft)
      Message.warning(t('workbench.closeDraft'))
      return
    }
    const mcpTabId = session.mcpTabId
    recoveryJobs.get(sessionId)?.abort()
    disposeTerminalSession(sessionId)
    store.removeSession(sessionId)
    try {
      if (session.local) await closeLocalShell(sessionId)
      else await disconnectSsh(sessionId, mcpTabId)
    } catch {}
  }

  function disposeTerminalSession(sessionId: string) {
    const session = terminalSessions.get(sessionId)
    if (session) {
      void session.view?.close().catch(() => {})
      session.container.remove()
      session.terminal.dispose()
      terminalSessions.delete(sessionId)
    }

    cwdTailBySession.delete(sessionId)
    lastCwdBySession.delete(sessionId)
    sessionConfigs.delete(sessionId)
  }

  // 使用该会话自己的网格尺寸，包括建立连接期间刚切到后台的会话。
  async function syncSize(sessionId: string) {
    const session = terminalSessions.get(sessionId)
    if (!session) return

    fitVisibleSession(session)
    if (!canSendToShell(sessionId)) return
    const { cols, rows } = session.terminal
    try {
      await setShellSize(sessionId, cols, rows)
    } catch (e) {
      console.error('Sync size error:', e)
    }
  }

  // 销毁
  function destroyTerminal() {
    recoveryJobs.forEach(job => job.abort())
    terminalSessions.forEach((session) => {
      void session.view?.close().catch(() => {})
      session.terminal.dispose()
    })
    terminalSessions.clear()
    sessionConfigs.clear()

    if (resizeObserver && resizeObservedElement) {
      resizeObserver.unobserve(resizeObservedElement)
      resizeObserver.disconnect()
      resizeObserver = null
      resizeObservedElement = null
    }
    if (resizeHandler) {
      window.removeEventListener('resize', resizeHandler)
      resizeHandler = null
    }

    if (shellUnlisten) {
      shellUnlisten()
      shellUnlisten = null
    }

    if (disconnectUnlisten) {
      disconnectUnlisten()
      disconnectUnlisten = null
    }
    shellListenersReady = null

    if (themeChangeHandler) {
      window.removeEventListener('lightxterm-theme-change', themeChangeHandler)
      window.matchMedia?.('(prefers-color-scheme: dark)').removeEventListener?.('change', themeChangeHandler)
      themeChangeHandler = null
    }
  }

  return {
    toggleWindow,
    openLocalTerminal,
    insertSnippet(text: string) {
      const id = store.activeSessionId
      if (!id || !canSendToShell(id)) return
      store.activeEditorId = null
      const terminal = terminalSessions.get(id)?.terminal
      terminal?.paste(text)
      terminal?.focus()
    },
    terminalRef,
    initTerminal,
    findInTerminal,
    clearTerminalSearch,
    focusTerminal,
    mountTerminal,
    destroyTerminal,
    connect,
    reconnect,
    reconnectingSessions,
    getSessionConfig,
    disconnect,
    adjustTerminalFontSize,
  }
}
