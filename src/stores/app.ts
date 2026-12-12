import { defineStore } from 'pinia'
import { ref, computed, watch } from 'vue'
import { forgetKeyPassphrase, rememberKeyPassphrase } from '@/utils/sshCredentials'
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
  sessionId: string
  configId: string
  label: string
  sftpPath: string
  sftpItems: SftpItem[]
  sftpLoaded?: boolean
  status?: 'connecting' | 'connected' | 'disconnected'
  contextDockOpen?: boolean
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
  connections: 'lightxterm_connections',
  settings: 'lightxterm_settings',
  layout: 'lightxterm_layout',
}

/** 上次工作区里的一个会话（只存可重建的标识，不存凭据） */
export interface WorkspaceEntry {
  configId: string
  label: string
}

/** 右侧上下文面板默认宽度 */
const DEFAULT_CONTEXT_DOCK_WIDTH = 440

export const useAppStore = defineStore('app', () => {
  // 连接配置列表
  const connections = ref<ConnectionConfig[]>([])
  // 当前选中的连接配置 ID
  const selectedConnectionId = ref<string | null>(null)
  // 活动会话列表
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
  const contextDockTab = ref<ContextDockTab>('sftp')
  // 右侧面板宽度（可拖拽）
  const contextDockWidth = ref(DEFAULT_CONTEXT_DOCK_WIDTH)
  // 命令面板
  const showCommandPalette = ref(false)
  // 设置面板
  const showSettings = ref(false)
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
  const sftpDualPane = ref(false)
  const sftpLocalPath = ref<string>()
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
    ? activeSession.value.contextDockOpen === true
    : idleContextDockOpen.value
  )
  const selectedConnection = computed(() =>
    connections.value.find(c => c.id === selectedConnectionId.value) || null
  )

  // 加载本地存储
  function loadFromStorage() {
    try {
      const savedConnections = localStorage.getItem(STORAGE_KEYS.connections)
      const savedSettings = localStorage.getItem(STORAGE_KEYS.settings)
      const savedLayout = localStorage.getItem(STORAGE_KEYS.layout)

      if (savedConnections) {
        connections.value = JSON.parse(savedConnections)
      }
      if (savedSettings) {
        const settings = JSON.parse(savedSettings)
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
        idleContextDockOpen.value = layout.showContextDock === true
        if (['sftp', 'forward', 'mcp'].includes(layout.contextDockTab)) contextDockTab.value = layout.contextDockTab
        if (typeof layout.contextDockWidth === 'number' && layout.contextDockWidth > 0) {
          contextDockWidth.value = layout.contextDockWidth
        }
        if (Array.isArray(layout.lastWorkspace)) lastWorkspace.value = layout.lastWorkspace
      }
      startupWorkspace.value = lastWorkspace.value.slice()
      applyTheme(theme.value)
      applyDensity(density.value)
    } catch (e) {
      console.error('Failed to load from storage:', e)
    }
  }

  // 保存到本地存储
  function saveToStorage() {
    try {
      localStorage.setItem(STORAGE_KEYS.connections, JSON.stringify(connections.value))
      localStorage.setItem(STORAGE_KEYS.settings, JSON.stringify({
        encoding: encoding.value,
        theme: theme.value,
        density: density.value,
        followTerminalCwd: followTerminalCwd.value,
        showSftpDotfiles: showSftpDotfiles.value,
        sftpConflict: sftpConflict.value,
        sftpDualPane: sftpDualPane.value,
        sftpLocalPath: sftpLocalPath.value,
      }))
      localStorage.setItem(STORAGE_KEYS.layout, JSON.stringify({
        showHostRail: showHostRail.value,
        showContextDock: idleContextDockOpen.value,
        contextDockTab: contextDockTab.value,
        contextDockWidth: contextDockWidth.value,
        lastWorkspace: lastWorkspace.value,
      }))
    } catch (e) {
      console.error('Failed to save to storage:', e)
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

  // 添加或更新连接配置
  function saveConnection(config: ConnectionConfig) {
    rememberKeyPassphrase(config)
    const { keyPassphrase: _keyPassphrase, ...saved } = config
    const index = connections.value.findIndex(c => c.id === config.id)
    if (index >= 0) {
      const { forwardRules, sftpBookmarks } = connections.value[index]
      connections.value[index] = { ...saved, forwardRules, sftpBookmarks }
    } else {
      connections.value.unshift(saved)
    }
    selectedConnectionId.value = config.id
    saveToStorage()
  }

  // 删除连接配置
  function deleteConnection(id: string) {
    forgetKeyPassphrase(id)
    connections.value = connections.value.filter(c => c.id !== id)
    if (selectedConnectionId.value === id) {
      selectedConnectionId.value = null
    }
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
    sessions.value.splice(index, 1)
    // 移除关联的转发规则
    removeSessionForwards(sessionId)
    delete terminalCwd.value[sessionId]
    
    if (activeSessionId.value === sessionId) {
      activeSessionId.value = (sessions.value[index] ?? sessions.value[index - 1])?.sessionId ?? null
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

  // 让「上次工作区」始终反映当前打开的会话，便于下次启动一键恢复。
  // 只监听「会话标识」而不是整个 sessions，避免 SFTP 每次列目录都写 localStorage。
  watch(
    () => sessions.value.map((s) => `${s.configId}\u0000${s.label}`).join('\n'),
    () => {
      lastWorkspace.value = sessions.value.map((s) => ({
        configId: s.configId,
        label: s.label,
      }))
      saveToStorage()
    },
  )

  return {
    // State
    connections,
    selectedConnectionId,
    sessions,
    activeSessionId,
    forwards,
    encoding,
    showHostRail,
    showContextDock,
    contextDockTab,
    contextDockWidth,
    showCommandPalette,
    showSettings,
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
