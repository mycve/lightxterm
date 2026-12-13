import type { McpPermissions } from '@/api/tauri'
import { defineStore } from 'pinia'
import { ref, computed, watch } from 'vue'
import { workspaceEntry, readWorkspace } from '@/utils/workspace'
import { createConnections } from './connections'
import type { SshMcpActivity, TransferConflict } from '@/api/tauri'

// 连接配置接口
export interface ConnectionConfig {
  id: string
  name: string
  host: string
  port: number
  user: string
  authType: 'password' | 'cert'
  password?: string
  credentialId?: string
  favorite?: boolean
  lastUsed?: number
  privateKeyPath?: string
  certificatePath?: string
  keyPassphrase?: string
  autoReconnect?: boolean
  forwardRules?: SavedForward[]
  group?: string
  jumpHostId?: string
  sftpBookmarks?: string[]
  note?: string
}

// 会话接口
export interface Session {
  local?: boolean
  sessionId: string
  configId: string
  label: string
  sftpPath: string
  sftpItems: SftpItem[]
  sftpLoaded?: boolean
  status?: 'connecting' | 'connected' | 'disconnected'
  contextDockOpen?: boolean
  dockTab?: ContextDockTab
  dockWidth?: number
  dualPane?: boolean
  localPath?: string
  pinned?: boolean
  detached?: boolean
  grid?: string
  connectMs?: number
  mcpPermissions?: McpPermissions
  mcpReconnect?: boolean
  mcpUrl?: string
  mcpTabId?: string
  mcpActivity?: SshMcpActivity[]
}

// SFTP 文件项接口
export interface SftpItem {
  name: string
  size: string           // 格式化后的大小 (如 "1.5MB")
  rawSize: number        // 原始字节数 (用于排序)
  updated: string        // 格式化后的时间
  rawMtime: number       // 原始时间戳 (用于排序)
  mode: number
  isDir: boolean
}

export type AppTheme = 'system' | 'cloud' | 'slate' | 'night' | 'warm'

// 信息密度档位
export type AppDensity = 'comfortable' | 'compact' | 'dense'

// 右侧上下文面板分区
export type SplitDirection = 'columns' | 'rows' | 'grid'

export interface EditorTab {
  id: string
  session: Session
  name: string
  path: string
  content: string
  modified: boolean
  saving: boolean
  closeRequested: boolean
}

export type ContextDockTab = 'sftp' | 'forward' | 'mcp'

// 转发规则接口
export interface SavedForward {
  id: string
  localPort: number
  remoteHost: string
  remotePort: number
}

export interface ForwardRule extends SavedForward {
  connectionId: string
  status: 'waiting' | 'starting' | 'enabled' | 'failed'
  error?: string
}

// 存储键
const STORAGE_KEYS = {
  settings: 'lightxterm_settings',
  layout: 'lightxterm_layout',
}

/** 上次工作区里的一个会话（只存可重建的标识，不存凭据） */
export interface WorkspaceEntry extends Pick<Session,
  'configId' | 'label' | 'pinned' | 'contextDockOpen' | 'dockTab' | 'dockWidth' | 'dualPane'> {
  active?: boolean
  pane?: number
  split?: SplitDirection
}

/** 右侧上下文面板默认宽度 */
const DEFAULT_CONTEXT_DOCK_WIDTH = 360

export const useAppStore = defineStore('app', () => {
  // 连接配置列表
  const {
    connections, selectedConnectionId, credentialWarning, restoreConnections,
    saveConnection, deleteConnection, persistConnections,
  } = createConnections()
  const sessions = ref<Session[]>([])
  // 当前活动会话 ID
  const activeSessionId = ref<string | null>(null)
  // 转发规则列表
  const forwards = ref<ForwardRule[]>([])
  // 编码
  const encoding = ref('utf-8')
  // 左侧主机栏（常驻，可折叠）
  const showHostRail = ref(true)
  // 无会话时的右侧面板状态独立保存。
  const idleContextDockOpen = ref(false)
  // 右侧面板当前分区
  const defaultTab = ref<ContextDockTab>('sftp')
  const railMode = ref<'hosts' | 'favorites' | 'recent' | 'snippets'>('hosts')
  const railWidth = ref(220)
  const split = ref<SplitDirection | null>(null)
  const panes = ref<string[]>([])
  const editors = ref<EditorTab[]>([])
  const activeEditorId = ref<string | null>(null)
  const editorVisible = computed(() => activeEditorId.value !== null)
  const splitDirections = computed<SplitDirection[]>(() =>
    sessions.value.length >= 3 ? ['columns', 'rows', 'grid'] : ['columns', 'rows']
  )
  // 右侧面板宽度（可拖拽）
  const defaultWidth = ref(DEFAULT_CONTEXT_DOCK_WIDTH)
  // 命令面板
  const showCommandPalette = ref(false)
  // 设置面板
  const showSettings = ref(false)
  const keyFiles = ref<string[]>([])
  const copySelection = ref(false)
  const pasteRight = ref(false)
  // ~/.ssh/config 导入面板
  const showSshImport = ref(false)
  // 主题
  const theme = ref<AppTheme>('system')
  // 信息密度
  const density = ref<AppDensity>('comfortable')
  // SFTP 面板是否跟随终端工作目录（依赖远端 shell 上报 OSC 7）
  const followTerminalCwd = ref(true)
  const showSftpDotfiles = ref(true)
  const sftpConflict = ref<TransferConflict>('skip')
  const defaultDual = ref(false)
  const defaultLocalPath = ref<string>()
  // 上次工作区中打开的会话（用于一键恢复，不自动连接）
  const lastWorkspace = ref<WorkspaceEntry[]>([])
  const startupWorkspace = ref<WorkspaceEntry[]>()
  // 各会话最近一次通过 OSC 7 上报的工作目录（sessionId -> path）
  const terminalCwd = ref<Record<string, string>>({})

  // 计算属性
  const isConnected = computed(() => sessions.value.length > 0)
  const activeSession = computed(() => 
    sessions.value.find(s => s.sessionId === activeSessionId.value) || null
  )
  const showContextDock = computed(() => activeSession.value
    ? !activeSession.value.local && activeSession.value.contextDockOpen === true
    : idleContextDockOpen.value
  )
  const selectedConnection = computed(() =>
    connections.value.find(c => c.id === selectedConnectionId.value) || null
  )

  // 加载本地存储
  const contextDockTab = computed({
    get: () => activeSession.value?.dockTab ?? defaultTab.value,
    set(value: ContextDockTab) {
      if (activeSession.value) activeSession.value.dockTab = value
      else defaultTab.value = value
    },
  })
  const contextDockWidth = computed({
    get: () => activeSession.value?.dockWidth ?? defaultWidth.value,
    set(value: number) {
      if (activeSession.value) activeSession.value.dockWidth = value
      else defaultWidth.value = value
    },
  })
  const sftpLocalPath = computed({
    get: () => activeSession.value?.localPath ?? defaultLocalPath.value,
    set(value: string | undefined) {
      if (activeSession.value) activeSession.value.localPath = value
      else defaultLocalPath.value = value
    },
  })
  const sftpDualPane = computed({
    get: () => activeSession.value?.dualPane ?? defaultDual.value,
    set(value: boolean) {
      if (activeSession.value) activeSession.value.dualPane = value
      else defaultDual.value = value
    },
  })

  function activateEditor(tab: EditorTab) {
    if (sessions.value.includes(tab.session)) switchSession(tab.session.sessionId)
    activeEditorId.value = tab.id
  }

  function openEditor(session: Session, path: string, name: string, content: string) {
    if (!sessions.value.includes(session)) return
    let tab = editors.value.find(item => item.session === session && item.path === path)
    if (!tab) {
      tab = { id: crypto.randomUUID(), session, path, name, content, modified: false, saving: false, closeRequested: false }
      editors.value.push(tab)
    }
    if (activeSession.value === session) activateEditor(tab)
  }

  function closeEditor(tab: EditorTab) {
    const index = editors.value.indexOf(tab)
    if (index < 0 || tab.saving) return
    editors.value.splice(index, 1)
    if (activeEditorId.value !== tab.id) return
    const next = editors.value[index] ?? editors.value[index - 1]
    if (next) activateEditor(next)
    else activeEditorId.value = null
  }

  function toggleSplit(direction: SplitDirection) {
    activeEditorId.value = null
    if (split.value === direction) {
      split.value = null
      panes.value = []
      return
    }
    const active = activeSessionId.value
    if (!active || sessions.value.length < 2) return
    const count = direction === 'grid' ? 4 : 2
    const ids = sessions.value.map(item => item.sessionId)
    const start = ids.indexOf(active)
    const candidates = [...panes.value, ...ids.slice(start), ...ids.slice(0, start)]
    const visible = [...new Set(candidates)].slice(0, count)
    if (!visible.includes(active)) visible[visible.length - 1] = active
    panes.value = visible
    split.value = direction
  }

  watch(activeSessionId, (id, previous) => {
    const file = editors.value.find(tab => tab.id === activeEditorId.value)
    if (file && file.session !== activeSession.value) activeEditorId.value = null
    if (!id || !split.value || panes.value.includes(id)) return
    if (split.value === 'grid' && panes.value.length < 4) {
      panes.value.push(id)
      return
    }
    const index = panes.value.indexOf(previous ?? '')
    panes.value[index < 0 ? 0 : index] = id
  }, { flush: 'sync' })

  async function loadFromStorage() {
    try {
      const savedSettings = localStorage.getItem(STORAGE_KEYS.settings)
      const savedLayout = localStorage.getItem(STORAGE_KEYS.layout)

      await restoreConnections()
      if (savedSettings) {
        const settings = JSON.parse(savedSettings)
        keyFiles.value = Array.isArray(settings.keyFiles) ? settings.keyFiles.filter((path: unknown) => typeof path === 'string') : []
        copySelection.value = settings.copySelection === true
        pasteRight.value = settings.pasteRight === true
        encoding.value = settings.encoding || 'utf-8'
        theme.value = settings.theme || 'system'
        density.value = settings.density || 'comfortable'
        followTerminalCwd.value = settings.followTerminalCwd !== false
        showSftpDotfiles.value = settings.showSftpDotfiles !== false
        sftpConflict.value = settings.sftpConflict === 'keep_both' ? 'keep_both' : 'skip'
        sftpDualPane.value = settings.sftpDualPane === true
        if (typeof settings.sftpLocalPath === 'string') sftpLocalPath.value = settings.sftpLocalPath
      }
      if (savedLayout) {
        const layout = JSON.parse(savedLayout)
        showHostRail.value = layout.showHostRail !== false
        if (Number.isFinite(layout.railWidth)) railWidth.value = Math.max(184, Math.min(360, layout.railWidth))
        idleContextDockOpen.value = layout.showContextDock === true
        if (['sftp', 'forward', 'mcp'].includes(layout.contextDockTab)) contextDockTab.value = layout.contextDockTab
        if (typeof layout.contextDockWidth === 'number' && layout.contextDockWidth > 0) {
          contextDockWidth.value = layout.contextDockWidth
        }
        lastWorkspace.value = readWorkspace(layout.lastWorkspace)
      }
      startupWorkspace.value = lastWorkspace.value.slice()
      applyTheme(theme.value)
      applyDensity(density.value)
    } catch {
      console.error('Failed to load from storage')
    }
  }

  // 保存到本地存储
  function saveToStorage() {
    try {
      persistConnections()
      localStorage.setItem(STORAGE_KEYS.settings, JSON.stringify({
        encoding: encoding.value,
        keyFiles: keyFiles.value,
        copySelection: copySelection.value,
        pasteRight: pasteRight.value,
        theme: theme.value,
        density: density.value,
        followTerminalCwd: followTerminalCwd.value,
        showSftpDotfiles: showSftpDotfiles.value,
        sftpConflict: sftpConflict.value,
        sftpDualPane: defaultDual.value,
        sftpLocalPath: defaultLocalPath.value,
      }))
      saveLayout()
    } catch {
      console.error('Failed to save to storage')
    }
  }

  function saveLayout() {
    try {
      if (sessions.value.length) {
        lastWorkspace.value = sessions.value.filter(session => !session.local).map(session =>
          workspaceEntry(session, activeSessionId.value, split.value, panes.value))
      }
      localStorage.setItem(STORAGE_KEYS.layout, JSON.stringify({
        showHostRail: showHostRail.value,
        railWidth: railWidth.value,
        showContextDock: idleContextDockOpen.value,
        contextDockTab: defaultTab.value,
        contextDockWidth: defaultWidth.value,
        lastWorkspace: lastWorkspace.value,
      }))
    } catch {
      console.error('Failed to save to storage')
    }
  }

  // 信息密度：写 data-density，由 CSS 变量统一驱动间距
  function applyDensity(value: AppDensity) {
    density.value = value
    document.documentElement.dataset.density = value
  }
  function setDensity(value: AppDensity) {
    applyDensity(value)
    saveToStorage()
  }

  function applyTheme(value: AppTheme) {
    theme.value = value
    document.documentElement.dataset.theme = value
    window.dispatchEvent(new CustomEvent('lightxterm-theme-change', { detail: { theme: value } }))
  }

  function setTheme(value: AppTheme) {
    applyTheme(value)
    saveToStorage()
  }

  function toggleSftpBookmark(configId: string, path: string) {
    const connection = connections.value.find(item => item.id === configId)
    if (!connection || !path.startsWith('/')) return
    const current = connection.sftpBookmarks ?? []
    connection.sftpBookmarks = current.includes(path)
      ? current.filter(item => item !== path)
      : [...current, path]
    saveToStorage()
  }

  // 添加会话
  function addSession(session: Session, activate = true) {
    sessions.value.push(session)
    if (activate || !activeSessionId.value) activeSessionId.value = session.sessionId
  }

  function replaceSessionConnection(previousId: string, sessionId: string) {
    const session = sessions.value.find(item => item.sessionId === previousId)
    if (!session) return
    for (const rule of forwards.value) {
      if (rule.connectionId !== previousId) continue
      rule.connectionId = sessionId
      rule.status = 'waiting'
      rule.error = undefined
    }
    delete terminalCwd.value[previousId]
    panes.value = panes.value.map(id => id === previousId ? sessionId : id)
    session.sessionId = sessionId
    session.sftpItems = []
    session.sftpLoaded = false
    session.status = 'connected'
    interruptMcpActivity(session)
    if (activeSessionId.value === previousId) activeSessionId.value = sessionId
  }

  // 移除会话
  function removeSession(sessionId: string) {
    const index = sessions.value.findIndex(s => s.sessionId === sessionId)
    if (index < 0) return
    if (panes.value.includes(sessionId)) {
      panes.value = panes.value.filter(id => id !== sessionId)
      if (panes.value.length < 2) {
        split.value = null
        panes.value = []
      } else if (panes.value.length === 2) split.value = 'columns'
    }
    const closed = sessions.value[index]
    editors.value = editors.value.filter(file => file.session !== closed || file.modified || file.saving)
    if (!editors.value.some(file => file.id === activeEditorId.value)) activeEditorId.value = null
    sessions.value.splice(index, 1)
    // 移除关联的转发规则
    removeSessionForwards(sessionId)
    delete terminalCwd.value[sessionId]
    
    if (activeSessionId.value === sessionId) {
      activeSessionId.value = panes.value[0] ?? (sessions.value[index] ?? sessions.value[index - 1])?.sessionId ?? null
    }
    saveToStorage()
  }

  // 切换活动会话
  function switchSession(sessionId: string) {
    if (sessions.value.some(s => s.sessionId === sessionId)) {
      activeSessionId.value = sessionId
    }
  }

  /**
   * 按给定 id 顺序重排会话（用于标签拖动）。
   * 顺序会被 lastWorkspace 的 watcher 带走，因此恢复工作区时也能保持一致。
   */
  function setSessionOrder(orderedIds: string[]) {
    if (orderedIds.length === 0) return
    const byId = new Map(sessions.value.map(s => [s.sessionId, s]))
    const next: Session[] = []
    for (const id of orderedIds) {
      const session = byId.get(id)
      if (session) {
        next.push(session)
        byId.delete(id)
      }
    }
    // 兜底：把未被列出的会话追加在后面，避免任何会话被丢掉
    for (const session of sessions.value) {
      if (byId.has(session.sessionId)) next.push(session)
    }
    if (next.length !== sessions.value.length) return
    sessions.value = next
    saveToStorage()
  }

  // 更新会话的 SFTP 数据
  function updateSessionSftp(sessionId: string, path: string, items: SftpItem[]) {
    const session = sessions.value.find(s => s.sessionId === sessionId)
    if (session) {
      session.sftpPath = path
      session.sftpItems = items
      session.sftpLoaded = true
    }
  }

  function updateSessionStatus(sessionId: string, status: Session['status']) {
    const session = sessions.value.find(s => s.sessionId === sessionId)
    if (session) {
      session.status = status
      if (status === 'disconnected') interruptMcpActivity(session)
    }
    if (status === 'disconnected') {
      for (const rule of forwards.value) {
        if (rule.connectionId !== sessionId) continue
        rule.status = 'waiting'
        rule.error = undefined
      }
    }
  }

  function interruptMcpActivity(session: Session) {
    for (const item of session.mcpActivity ?? []) {
      if (item.status === 'running') item.status = 'interrupted'
    }
  }

  function recordMcpActivity(sessionId: string, activity: SshMcpActivity) {
    const session = sessions.value.find(item => (item.mcpTabId ?? item.sessionId) === sessionId)
    if (!session) return
    session.mcpActivity ??= []
    const history = session.mcpActivity
    const index = history.findIndex(item => item.id === activity.id)
    if (index < 0) {
      history.unshift(activity)
      if (history.length > 100) history.length = 100
    } else if (activity.status !== 'running') {
      history[index] = activity
    }
  }

  // 添加转发规则
  function addForward(rule: ForwardRule) {
    if (forwards.value.some(item => item.id === rule.id)
      || !sessions.value.some(s => s.sessionId === rule.connectionId && s.status === 'connected')) {
      return false
    }
    forwards.value.unshift(rule)
    return true
  }

  // 移除转发规则
  function removeForward(id: string) {
    const rule = forwards.value.find(item => item.id === id)
    const session = sessions.value.find(item => item.sessionId === rule?.connectionId)
    const connection = connections.value.find(item => item.id === session?.configId)
    if (connection?.forwardRules?.some(item => item.id === id)) {
      connection.forwardRules = connection.forwardRules.filter(item => item.id !== id)
      saveToStorage()
    }
    forwards.value = forwards.value.filter(f => f.id !== id)
  }

  function rememberForward(rule: ForwardRule) {
    const session = sessions.value.find(item => item.sessionId === rule.connectionId)
    const connection = connections.value.find(item => item.id === session?.configId)
    if (!connection || connection.forwardRules?.some(item => item.id === rule.id)) return
    const { id, localPort, remoteHost, remotePort } = rule
    connection.forwardRules = [...(connection.forwardRules ?? []), { id, localPort, remoteHost, remotePort }]
    saveToStorage()
  }

  function removeSessionForwards(sessionId: string) {
    forwards.value = forwards.value.filter(f => f.connectionId !== sessionId)
  }

  // 左侧主机栏折叠
  function toggleHostRail() {
    showHostRail.value = !showHostRail.value
    saveToStorage()
  }

  function setContextDockOpen(open: boolean) {
    if (activeSession.value) activeSession.value.contextDockOpen = open
    else idleContextDockOpen.value = open
    saveToStorage()
  }

  function toggleContextDock() {
    setContextDockOpen(!showContextDock.value)
  }

  // 打开右侧面板并切到指定分区
  function openContextDock(tab: ContextDockTab) {
    contextDockTab.value = tab
    setContextDockOpen(true)
  }

  // 切换「SFTP 跟随终端目录」
  function toggleFollowTerminalCwd() {
    followTerminalCwd.value = !followTerminalCwd.value
    saveToStorage()
  }

  function toggleSftpDotfiles() {
    showSftpDotfiles.value = !showSftpDotfiles.value
    saveToStorage()
  }

  /** 记录某个会话最近上报的工作目录（不持久化） */
  function setTerminalCwd(sessionId: string, path: string) {
    if (!sessionId || !path) return
    if (terminalCwd.value[sessionId] === path) return
    terminalCwd.value = { ...terminalCwd.value, [sessionId]: path }
  }

  // 拖动侧栏时不持续写盘，宽度在松手时由 ContextDock 保存。
  watch(
    () => [activeSessionId.value, split.value, ...panes.value, ...sessions.value.flatMap(s =>
      [s.configId, s.label, s.pinned, s.contextDockOpen, s.dockTab, s.dualPane])],
    () => {
      if (!sessions.value.length) lastWorkspace.value = []
      saveLayout()
    },
  )

  return {
    // State
    connections,
    selectedConnectionId,
    railMode, railWidth, split, panes, toggleSplit, splitDirections, credentialWarning,
    editors, activeEditorId, editorVisible, activateEditor, openEditor, closeEditor,
    sessions,
    activeSessionId,
    forwards,
    encoding,
    showHostRail,
    showContextDock,
    contextDockTab,
    contextDockWidth,
    showCommandPalette,
    showSettings, keyFiles, copySelection, pasteRight,
    showSshImport,
    theme,
    density,
    followTerminalCwd,
    showSftpDotfiles,
    sftpConflict,
    sftpDualPane,
    sftpLocalPath,
    lastWorkspace,
    startupWorkspace,
    terminalCwd,
    // Computed
    isConnected,
    activeSession,
    selectedConnection,
    // Actions
    loadFromStorage,
    saveToStorage,
    saveConnection,
    deleteConnection,
    toggleSftpBookmark,
    addSession,
    replaceSessionConnection,
    removeSession,
    switchSession,
    setSessionOrder,
    updateSessionSftp,
    updateSessionStatus,
    recordMcpActivity,
    addForward,
    rememberForward,
    removeForward,
    toggleHostRail,
    toggleContextDock,
    openContextDock,
    toggleFollowTerminalCwd,
    toggleSftpDotfiles,
    setTerminalCwd,
    setTheme,
    applyTheme,
    setDensity,
    applyDensity,
  }
})
