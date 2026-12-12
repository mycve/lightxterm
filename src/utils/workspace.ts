/**
 * 工作区恢复。
 *
 * 刻意不自动重连：重启客户端时静默连上一堆（可能是生产的）服务器
 * 是危险且意外的。因此只记住会话标识和布局，由用户显式点一下恢复。
 */
import type { ConnectionConfig, Session, SplitDirection, WorkspaceEntry } from '@/stores/app'

/** 上次工作区里仍能对上现有主机配置的条目 */
export function restorableEntries(
  entries: WorkspaceEntry[],
  connections: ConnectionConfig[],
): WorkspaceEntry[] {
  const known = new Set(connections.map((c) => c.id))
  return entries.filter((entry) => known.has(entry.configId))
}


// 读写共用白名单，避免把会话凭据、目录、MCP 地址或文件内容带入布局。
function tabSettings(tab: WorkspaceEntry): WorkspaceEntry {
  return {
    configId: tab.configId,
    label: tab.label,
    pinned: tab.pinned === true,
    contextDockOpen: tab.contextDockOpen === true,
    dockTab: tab.dockTab === 'sftp' || tab.dockTab === 'forward' || tab.dockTab === 'mcp'
      ? tab.dockTab : undefined,
    dockWidth: typeof tab.dockWidth === 'number' && Number.isFinite(tab.dockWidth)
      ? Math.min(720, Math.max(300, tab.dockWidth)) : undefined,
    dualPane: typeof tab.dualPane === 'boolean' ? tab.dualPane : undefined,
  }
}

export function workspaceEntry(
  session: Session, activeId: string | null, split: SplitDirection | null, panes: string[],
): WorkspaceEntry {
  const pane = panes.indexOf(session.sessionId)
  return {
    ...tabSettings(session),
    active: session.sessionId === activeId,
    ...(split && pane >= 0 ? { split, pane } : {}),
  }
}

export function readWorkspace(data: unknown): WorkspaceEntry[] {
  if (!Array.isArray(data)) return []
  return data.filter(tab => typeof tab?.configId === 'string' && typeof tab.label === 'string')
    .map(tab => {
      const entry = tabSettings(tab)
      entry.active = tab.active === true
      if (['columns', 'rows', 'grid'].includes(tab.split) && Number.isInteger(tab.pane)
        && tab.pane >= 0 && tab.pane < (tab.split === 'grid' ? 4 : 2)) {
        entry.pane = tab.pane
        entry.split = tab.split
      }
      return entry
    })
}

export function restoreTab(session: Session, entry: WorkspaceEntry) {
  session.pinned = entry.pinned
  session.contextDockOpen = entry.contextDockOpen
  session.dockTab = entry.dockTab
  session.dockWidth = entry.dockWidth
  session.dualPane = entry.dualPane
}

export function restoredLayout(tabs: Map<Session, WorkspaceEntry>) {
  const slots = new Map<number, string>()
  let split: SplitDirection | null = null
  let active: string | undefined
  for (const [session, entry] of tabs) {
    if (entry.active) active = session.sessionId
    if (entry.pane === undefined || !entry.split || slots.has(entry.pane)) continue
    split ??= entry.split
    if (split === entry.split) slots.set(entry.pane, session.sessionId)
  }
  const panes = [...slots].sort(([a], [b]) => a - b).map(([, id]) => id)
  if (panes.length < 2) return { split: null, panes: [], active: active ?? panes[0] }
  if (split === 'grid' && panes.length === 2) split = 'columns'
  return { split, panes, active: active && panes.includes(active) ? active : panes[0] }
}
