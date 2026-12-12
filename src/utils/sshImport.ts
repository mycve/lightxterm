/**
 * ~/.ssh/config 导入的纯逻辑部分（与 UI 解耦，便于直接断言）。
 */
import type { ConnectionConfig } from '@/stores/app'
import type { SshConfigHost } from '@/api/tauri'

/** 用 host + user + port 判断是否已经存在同样的连接，比按名字判断可靠 */
export function isAlreadyImported(
  host: SshConfigHost,
  connections: ConnectionConfig[],
): boolean {
  const targetHost = (host.hostName || host.alias).toLowerCase()
  const targetPort = host.port || 22
  return connections.some(
    (conn) =>
      conn.host.toLowerCase() === targetHost &&
      (conn.port || 22) === targetPort &&
      (!host.user || conn.user === host.user),
  )
}

/**
 * 把一个 ssh_config 主机转成连接配置。
 * 声明了 IdentityFile 或 CertificateFile 的主机使用密钥认证。
 */
export function buildConnectionFromSshHost(
  host: SshConfigHost,
  note: string,
): ConnectionConfig {
  const hasKey = !!(host.identityFile || host.certificateFile)
  return {
    id: crypto.randomUUID(),
    name: host.alias,
    host: host.hostName || host.alias,
    port: host.port || 22,
    user: host.user || '',
    authType: hasKey ? 'cert' : 'password',
    password: hasKey ? undefined : '',
    privateKeyPath: host.identityFile,
    certificatePath: host.certificateFile,
    note,
  }
}
