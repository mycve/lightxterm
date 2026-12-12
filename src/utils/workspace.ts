/**
 * 工作区恢复。
 *
 * 刻意不自动重连：重启客户端时静默连上一堆（可能是生产的）服务器
 * 是危险且意外的。因此只记住「上次开了哪些会话」，由用户显式点一下恢复。
 */
import type { ConnectionConfig, WorkspaceEntry } from '@/stores/app'

/** 上次工作区里仍能对上现有主机配置的条目 */
export function restorableEntries(
  entries: WorkspaceEntry[],
  connections: ConnectionConfig[],
): WorkspaceEntry[] {
  const known = new Set(connections.map((c) => c.id))
  return entries.filter((entry) => known.has(entry.configId))
}

