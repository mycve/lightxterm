import { invoke } from '@tauri-apps/api/core'
import { open } from '@tauri-apps/plugin-dialog'
import { getCurrentWindow } from '@tauri-apps/api/window'
import { listen, once } from '@tauri-apps/api/event'

export function onWorkspaceClose(canClose: () => Promise<boolean>) {
  return getCurrentWindow().onCloseRequested(async event => {
    if (!await canClose()) event.preventDefault()
  })
}

export async function terminalWindow(token: string, onClose?: () => void) {
  const unlisten = onClose ? await once('terminal-closed-' + token, onClose) : undefined
  try {
    await invoke<void>('terminal_window', { token, close: !onClose })
  } catch (error) {
    unlisten?.()
    throw error
  }
}

// SSH 连接
export interface SshEndpoint {
  host: string
  port: number
  user: string
  auth_type: string
  password?: string
  private_key_path?: string
  certificate_path?: string
  expected_host_key?: string
}

export interface ConnectRequest extends SshEndpoint {
  id: string
  jump_host?: SshEndpoint
  skip_fingerprint_check?: boolean
}

export interface ConnectResponse {
  id: string
  fingerprint?: string
  jump_fingerprint?: boolean
  message: string
}

export async function connectSsh(payload: ConnectRequest): Promise<ConnectResponse> {
  return invoke('connect_ssh', { payload })
}

export async function disconnectSsh(id: string, mcpTabId?: string): Promise<void> {
  return invoke('disconnect_ssh', { id, mcpTabId })
}

// ~/.ssh/config 导入
export interface SshConfigHost {
  alias: string
  hostName?: string
  user?: string
  port?: number
  identityFile?: string
  certificateFile?: string
}

export interface SshConfigResult {
  path: string
  exists: boolean
  hosts: SshConfigHost[]
  includeCount: number
}

export async function readSshConfig(): Promise<SshConfigResult> {
  return invoke('read_ssh_config')
}

export interface GitHubUpdate {
  version: string
  changelog: string | null
  downloadAvailable: boolean
}

export function checkGithubUpdate(): Promise<GitHubUpdate | null> {
  return invoke('check_github_update')
}

/**
 * 更新包下载结果。
 * `launched === false` 表示包已下载但无法自动安装（例如 zip / 无法识别的类型），
 * 此时应提示用户并引导「打开所在文件夹」。
 */
export interface UpdateInstallResult {
  path: string
  fileName: string
  launched: boolean
  message: string
}

/** 在文件管理器中定位已下载的文件 */
export async function revealPath(path: string): Promise<void> {
  return invoke('reveal_path', { path })
}

// Shell 操作
export interface ShellOpenRequest {
  id: string
  encoding: string
  cols: number
  rows: number
  recovery?: boolean
}

export function openLocalShell(id: string, cols: number, rows: number): Promise<void> {
  return invoke('open_local_shell', { id, cols, rows })
}

export function closeLocalShell(id: string): Promise<void> {
  return invoke('local_shell_event', { id, event: { type: 'close' } })
}

export async function openShell(payload: ShellOpenRequest): Promise<void> {
  return invoke('open_shell', { payload })
}

export interface McpPermissions {
  exec: boolean
  upload: boolean
  download: boolean
}

export function credential(id: string, action: 'read' | 'write' | 'delete', password?: string) {
  return invoke<string | null>('credential', { id, action, password })
}

export async function startSshMcp(id: string, tabId: string, encoding: string, permissions: McpPermissions): Promise<string> {
  return invoke('start_ssh_mcp', { id, tabId, encoding, permissions })
}

export async function rebindSshMcp(id: string, tabId: string): Promise<void> {
  return invoke('rebind_ssh_mcp', { id, tabId })
}

export async function stopSshMcp(id: string): Promise<void> {
  return invoke('stop_ssh_mcp', { id })
}

export interface SshMcpActivity {
  id: number
  tool: string
  started_at: number
  status: 'running' | 'completed' | 'failed' | 'interrupted'
  bytes: number | null
  exit_code: number | null
  error: string | null
}

export function onSshMcpActivity(handler: (sessionId: string, activity: SshMcpActivity) => void) {
  return listen<{ session_id: string; activity: SshMcpActivity }>('ssh_mcp_activity', ({ payload }) => {
    handler(payload.session_id, payload.activity)
  })
}

export async function sendShellInput(id: string, data: string): Promise<void> {
  if (id.startsWith('local-')) return invoke('local_shell_event', { id, event: { type: 'input', data } })
  return invoke('send_shell_input', { payload: { id, data } })
}

export async function setShellEncoding(id: string, encoding: string): Promise<void> {
  return invoke('set_shell_encoding', { payload: { id, encoding } })
}

export async function setShellSize(id: string, cols: number, rows: number): Promise<void> {
  if (id.startsWith('local-')) return invoke('local_shell_event', { id, event: { type: 'resize', cols, rows } })
  return invoke('set_shell_size', { payload: { id, cols, rows } })
}

// SFTP 操作
export interface SftpItem {
  name: string
  size?: number
  mtime?: number
  mode?: number
  is_dir: boolean
}

export async function sftpList(id: string, path: string): Promise<SftpItem[]> {
  return invoke('sftp_list', { payload: { id, path } })
}

export function sftpPathInfo(id: string, path: string): Promise<SftpItem> {
  return invoke('sftp_path_info', { payload: { id, path } })
}

export function sftpSetPermissions(id: string, path: string, mode: number): Promise<void> {
  return invoke('sftp_set_permissions', { payload: { id, path, mode } })
}

export type TransferConflict = 'skip' | 'keep_both'

export interface LocalUpload {
  path: string
  directory: boolean
}

export interface LocalEntry extends LocalUpload {
  name: string
  transferable: boolean
  size?: number
}

export interface LocalDirectory {
  path: string
  parent: string | null
  entries: LocalEntry[]
}

export function sftpListLocal(path?: string): Promise<LocalDirectory> {
  return invoke('sftp_list_local', { path })
}

export interface SyncRoots {
  id: string
  localPath: string
  remotePath: string
}

export interface SyncEntry {
  directory: boolean
  size: number | null
  modified: number | null
}

export type SyncChange = 'local_only' | 'remote_only' | 'type_mismatch' | 'size_mismatch'
  | 'local_newer' | 'remote_newer' | 'metadata_unavailable'

export interface SyncPreview {
  differences: Array<{ path: string; change: SyncChange; local: SyncEntry | null; remote: SyncEntry | null }>
  matching: number
  ignored: number
}

export function sftpSyncPreview(payload: SyncRoots): Promise<SyncPreview> {
  return invoke('sftp_sync_preview', { payload })
}

export function classifyLocalUploads(paths: string[]): Promise<LocalUpload[]> {
  return invoke('classify_local_uploads', { paths })
}

export async function sftpUpload(id: string, localPath: string, remotePath: string, taskId = '', conflict: TransferConflict = 'skip'): Promise<void> {
  return invoke('sftp_upload', { payload: { id, local_path: localPath, remote_path: remotePath, task_id: taskId, conflict } })
}

export async function sftpUploadDir(id: string, localPath: string, remotePath: string, taskId = '', conflict: TransferConflict = 'skip'): Promise<void> {
  return invoke('sftp_upload_dir', { payload: { id, local_path: localPath, remote_path: remotePath, task_id: taskId, conflict } })
}

export async function sftpDownload(id: string, remotePath: string, localPath: string, taskId = '', conflict: TransferConflict = 'skip'): Promise<void> {
  return invoke('sftp_download', { payload: { id, remote_path: remotePath, local_path: localPath, task_id: taskId, conflict } })
}

export async function sftpDownloadDir(id: string, remotePath: string, localPath: string, taskId = '', conflict: TransferConflict = 'skip'): Promise<void> {
  return invoke('sftp_download_dir', { payload: { id, remote_path: remotePath, local_path: localPath, task_id: taskId, conflict } })
}

export async function sftpDelete(id: string, remotePath: string, taskId = ''): Promise<void> {
  return invoke('sftp_delete', { payload: { id, remote_path: remotePath, task_id: taskId } })
}

export async function taskCancel(taskId: string): Promise<void> {
  return invoke('task_cancel', { payload: { task_id: taskId } })
}

export function taskSetPaused(taskId: string, paused: boolean): Promise<void> {
  return invoke('task_set_paused', { payload: { task_id: taskId, paused } })
}

export async function sftpMkdir(id: string, remotePath: string): Promise<void> {
  return invoke('sftp_mkdir', { payload: { id, remote_path: remotePath } })
}

export async function sftpRename(id: string, oldPath: string, newPath: string): Promise<void> {
  return invoke('sftp_rename', { payload: { id, old_path: oldPath, new_path: newPath } })
}

export async function sftpReadFile(id: string, remotePath: string): Promise<string> {
  return invoke('sftp_read_file', { payload: { id, remote_path: remotePath } })
}

export async function sftpWriteFile(id: string, remotePath: string, content: string, createNew = false): Promise<void> {
  return invoke('sftp_write_file', { payload: { id, remote_path: remotePath, content, create_new: createNew } })
}

// 端口转发
export interface StartForwardRequest {
  id: string
  connection_id: string
  local_port: number
  remote_host: string
  remote_port: number
}

export async function startForward(payload: StartForwardRequest): Promise<void> {
  return invoke('start_forward', { payload })
}

export async function stopForward(id: string): Promise<void> {
  return invoke('stop_forward', { payload: { id } })
}

// 文件对话框（标题由调用方传入，便于跟随界面语言）
export async function pickFile(multiple = false, title?: string): Promise<string | string[] | null> {
  return open({
    multiple,
    directory: false,
    title: title || '选择文件',
  })
}

export async function pickDirectory(title?: string): Promise<string | null> {
  const result = await open({
    multiple: false,
    directory: true,
    title: title || '选择目录',
  })
  return Array.isArray(result) ? result[0] : result
}

// 事件监听
export interface ShellOutputEvent {
  id: string
  data: string
}

export interface TaskProgressEvent {
  id: string
  kind: string
  name: string
  transferred: number
  total: number
  percent: number
  message: string
  skipped?: number
}

export interface TaskErrorEvent {
  id: string
  kind: string
  name: string
  error: string
}

// Shell 断开事件
export interface ShellDisconnectedEvent {
  id: string
  reason: string
  retryable: boolean
}

export function onShellOutput(callback: (event: ShellOutputEvent) => void) {
  return listen<ShellOutputEvent>('shell_output', (e) => callback(e.payload))
}

export function onShellDisconnected(callback: (event: ShellDisconnectedEvent) => void) {
  return listen<ShellDisconnectedEvent>('shell_disconnected', (e) => callback(e.payload))
}

export function onTaskProgress(callback: (event: TaskProgressEvent) => void) {
  return listen<TaskProgressEvent>('task-progress', (e) => callback(e.payload))
}

export function onTaskError(callback: (event: TaskErrorEvent) => void) {
  return listen<TaskErrorEvent>('task-error', (e) => callback(e.payload))
}

export function onTaskPaused(callback: (id: string) => void) {
  return listen<string>('task-paused', event => callback(event.payload))
}

export async function downloadUpdatePackage(version: string, taskId: string): Promise<UpdateInstallResult> {
  return invoke('download_update_package', {
    payload: { version, task_id: taskId },
  })
}
