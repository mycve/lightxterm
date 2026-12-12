import { computed, reactive, ref } from 'vue'
import { Message } from '@arco-design/web-vue'
import { useI18n } from 'vue-i18n'
import { useAppStore } from '@/stores/app'
import { formatCompactTime } from '@/utils/time'
import { formatBytes } from '@/utils/formatBytes'
import { getTransferError, useSftpTransfers } from '@/composables/useSftpTransfers'
import {
  sftpList,
  sftpUpload,
  sftpUploadDir,
  sftpDownload,
  sftpDownloadDir,
  sftpDelete,
  sftpMkdir,
  sftpRename,
  sftpReadFile,
  sftpWriteFile,
  pickFile,
  pickDirectory,
  classifyLocalUploads,
  type LocalUpload,
  type SftpItem,
} from '@/api/tauri'

export interface RemoteTransferItem {
  name: string
  isDir: boolean
  fullPath: string
}

const isWindows = () => /^win/i.test(globalThis.navigator?.platform ?? '')

function localDownloadPath(folder: string, name: string) {
  const windows = isWindows()
  if (!name || name === '.' || name === '..' || /[/\0]/.test(name)
    || (windows && (/[\\<>:"|?*]|[. ]$/.test(name) || /^(con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/i.test(name)))) return
  return folder + (windows ? (/[/\\]$/.test(folder) ? '' : '\\') : (folder.endsWith('/') ? '' : '/')) + name
}

const loading = ref(false)
const directoryRequests = reactive(new Map<string, symbol>())

export function useSftp() {
  const { t } = useI18n()
  const store = useAppStore()
  const busy = computed(() => loading.value || directoryRequests.has(store.activeSessionId ?? ''))
  const { submitTransfers } = useSftpTransfers()

  // 刷新目录
  async function refresh(sessionId: string, path: string): Promise<boolean> {
    const session = store.sessions.find(s => s.sessionId === sessionId)
    if (session?.status !== 'connected') return false

    const token = Symbol()
    directoryRequests.set(sessionId, token)
    const isCurrent = () => directoryRequests.get(sessionId) === token
      && session.sessionId === sessionId && session.status === 'connected' && store.sessions.includes(session)
    try {
      const items = await sftpList(sessionId, path)
      if (!isCurrent()) return false
      
      const formattedItems = items.map((item: SftpItem) => ({
        name: item.name,
        size: formatBytes(item.size),
        rawSize: item.size || 0,           // 保存原始字节数用于排序
        updated: formatCompactTime(item.mtime),
        rawMtime: item.mtime || 0,         // 保存原始时间戳用于排序
        mode: item.mode || 0,
        isDir: item.is_dir,
      }))
      
      store.updateSessionSftp(sessionId, path, formattedItems)
      return true
    } catch (error) {
      if (isCurrent() && store.activeSessionId === sessionId) {
        Message.error(getTransferError(error, t('common.error')))
      }
      return false
    } finally {
      if (directoryRequests.get(sessionId) === token) directoryRequests.delete(sessionId)
    }
  }

  function connectedSession(sessionId: string) {
    return store.sessions.find(session => session.sessionId === sessionId && session.status === 'connected')
  }

  async function upload(sessionId: string, remoteDirPath: string) {
    if (!connectedSession(sessionId)) return

    const paths = await pickFile(true).catch(error => {
      Message.error(getTransferError(error, t('common.error')))
      return null
    })
    if (!paths) return
    return uploadPaths(sessionId, remoteDirPath, (Array.isArray(paths) ? paths : [paths])
      .map(path => ({ path, directory: false })))
  }

  async function uploadDirectory(sessionId: string, remoteDirPath: string) {
    if (!connectedSession(sessionId)) return

    const localDir = await selectDirectory(t('sftp.pickUploadFolder'))
    if (!localDir) return
    return uploadPaths(sessionId, remoteDirPath, [{ path: localDir, directory: true }])
  }

  function uploadPaths(sessionId: string, remoteDirPath: string, entries: LocalUpload[]) {
    const session = connectedSession(sessionId)
    if (!session || !entries.length) return
    const conflict = store.sftpConflict
    return submitTransfers(entries.map(({ path, directory }) => {
      const name = localName(path)
      const destination = remoteChild(remoteDirPath, name)
      const start = directory ? sftpUploadDir : sftpUpload
      return {
        session, operation: 'upload', name, destination, remoteDirectory: remoteDirPath,
        start: (id, taskId) => start(id, path, destination, taskId, conflict),
      }
    }))
  }

  async function uploadDroppedPaths(sessionId: string, remoteDirPath: string, paths: string[]) {
    try {
      const entries = await classifyLocalUploads([...new Set(paths)])
      if (!entries.length) {
        Message.warning(t('sftp.dropNoFiles'))
        return
      }
      return uploadPaths(sessionId, remoteDirPath, entries)
    } catch (error) {
      Message.error(getTransferError(error, t('common.error')))
    }
  }

  async function selectDirectory(title: string) {
    try {
      return await pickDirectory(title)
    } catch (error) {
      Message.error(getTransferError(error, t('common.error')))
      return null
    }
  }

  function localName(path: string) {
    const separator = isWindows() ? /[\\/]/ : /\//
    return path.split(separator).filter(Boolean).pop() || 'file'
  }

  function remoteChild(directory: string, name: string) {
    return `${directory.replace(/\/+$/, '')}/${name}`
  }

  async function downloadMultiple(sessionId: string, files: RemoteTransferItem[]) {
    if (!connectedSession(sessionId) || !files.length) return

    const localDir = await selectDirectory(t('sftp.pickDownloadFolder'))
    if (!localDir) return
    return downloadTo(sessionId, files, localDir)
  }

  function downloadTo(sessionId: string, files: RemoteTransferItem[], localDir: string) {
    const session = connectedSession(sessionId)
    if (!session || !files.length) return
    const conflict = store.sftpConflict
    return submitTransfers(files.map(file => {
      const destination = localDownloadPath(localDir, file.name)
      const start = file.isDir ? sftpDownloadDir : sftpDownload
      return {
        session, operation: 'download', name: file.name, destination: destination ?? localDir, remotePath: file.fullPath,
        start: (id, taskId) => destination
          ? start(id, file.fullPath, destination, taskId, conflict)
          : Promise.reject(new Error(t('sftp.unsupportedLocalName'))),
      }
    }))
  }

  async function deleteFiles(sessionId: string, remotePaths: string[]) {
    const session = connectedSession(sessionId)
    if (!session || !remotePaths.length) return
    return submitTransfers(remotePaths.map(remotePath => ({
      session, operation: 'delete', name: remotePath.split('/').filter(Boolean).pop() || remotePath,
      destination: remotePath,
      start: (id, taskId) => sftpDelete(id, remotePath, taskId),
    })))
  }

  async function createDirectory(sessionId: string, remotePath: string) {
    loading.value = true
    try {
      await sftpMkdir(sessionId, remotePath)
      Message.success(t('message.createFolderSuccess'))
    } catch (error) {
      Message.error(getTransferError(error, t('common.error')))
      throw error
    } finally {
      loading.value = false
    }
  }

  async function createFile(sessionId: string, remotePath: string) {
    loading.value = true
    try {
      await sftpWriteFile(sessionId, remotePath, '', true)
      Message.success(t('message.createFileSuccess'))
    } catch (error) {
      Message.error(getTransferError(error, t('common.error')))
      throw error
    } finally {
      loading.value = false
    }
  }

  // 重命名文件或文件夹
  async function rename(
    sessionId: string,
    item: { name: string; fullPath: string },
    newName: string
  ): Promise<boolean> {
    const trimmed = newName.trim()
    if (!trimmed || trimmed.includes('/') || trimmed.includes('\\')) {
      Message.warning(t('sftp.invalidFileName'))
      return false
    }
    if (trimmed === item.name) return true

    const parent = item.fullPath.replace(/\/+$/, '').split('/').slice(0, -1).join('/')
    const newPath = parent === '' || parent === '/' ? `/${trimmed}` : `${parent}/${trimmed}`

    loading.value = true
    try {
      await sftpRename(sessionId, item.fullPath, newPath)
      Message.success(t('message.renameSuccess'))
      return true
    } catch (error) {
      Message.error(getTransferError(error, t('common.error')))
      return false
    } finally {
      loading.value = false
    }
  }

  // 打开编辑器
  async function openEditor(
    sessionId: string,
    file: { name: string; fullPath: string }
  ) {
    const session = connectedSession(sessionId)
    if (!session) return
    const existing = store.editors.find(tab => tab.session === session && tab.path === file.fullPath)
    if (existing) {
      store.activateEditor(existing)
      return
    }
    loading.value = true
    try {
      const content = await sftpReadFile(sessionId, file.fullPath)
      if (session.sessionId === sessionId) store.openEditor(session, file.fullPath, file.name, content)
    } catch (error) {
      const message = getTransferError(error, t('common.error'))
      Message.error(message === 'sftp_editor_requires_utf8' ? t('editor.requiresUtf8') : message)
    } finally {
      loading.value = false
    }
  }

  return {
    loading: busy,
    refresh,
    upload,
    uploadPaths,
    uploadDirectory,
    uploadDroppedPaths,
    downloadMultiple,
    downloadTo,
    deleteFiles,
    createDirectory,
    createFile,
    rename,
    openEditor,
  }
}
