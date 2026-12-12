<script setup lang="ts">
import { ref, computed, nextTick, watch, onMounted, onUnmounted } from 'vue'
import { useI18n } from 'vue-i18n'
import { getCurrentWebview, type DragDropEvent } from '@tauri-apps/api/webview'
import { 
  Button, Message, Modal, Table, Space, Breadcrumb, BreadcrumbItem,
  Tooltip, Input, Popover
} from '@arco-design/web-vue'
import { useAppStore } from '@/stores/app'
import { useSftp, type RemoteTransferItem } from '@/composables/useSftp'
import SftpLocalPanel from '@/components/SftpLocalPanel.vue'
import SftpSyncPreview from '@/components/SftpSyncPreview.vue'
import { getTransferError, useSftpTransfers, type TransferTask } from '@/composables/useSftpTransfers'
import { normalizePath, onCwdChange } from '@/utils/cwd'
import { formatFullTime as formatFullTimeUtil } from '@/utils/time'
import { formatBytes } from '@/utils/formatBytes'
import { copyText } from '@/utils/clipboard'
import { sftpPathInfo, sftpSetPermissions, type LocalUpload, type SyncRoots } from '@/api/tauri'

const { t } = useI18n()
const store = useAppStore()
const { 
  loading, 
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
} = useSftp()
const {
  transferTasks, transferCount, hasFinished, cancelTransfer, canRetryTransfer, retryTransfer, clearFinishedTransfers,
  pauseTransfer, resumeTransfer,
} = useSftpTransfers()

const selectedKeys = ref<string[]>([])
const folderFilter = ref('')
const showHidden = computed(() => store.showSftpDotfiles)
const filterInput = ref<InstanceType<typeof Input>>()
const pathInput = ref<InstanceType<typeof Input>>()
const editingPath = ref(false)
const pathInputValue = ref('')
const contextMenu = ref({
  visible: false,
  x: 0,
  y: 0,
  record: null as any,
})
const contextMenuElement = ref<HTMLElement>()
const createItemVisible = ref(false)
const createItemType = ref<'file' | 'folder'>('folder')
const createItemName = ref('')
const createItemTarget = ref<{ sessionId: string; path: string }>()
// 内联重命名：正在编辑的行 key
const renamingKey = ref<string | null>(null)
const renameDraft = ref('')
const propertiesVisible = ref(false)
const propertiesFile = ref<{ fullPath: string; name: string; isDir: boolean; size: string; rawMtime?: number; mode?: number }>()
const propertiesError = ref('')
const permissionsDraft = ref('')
const permissionsLoading = ref(false)
const permissionsSaving = ref(false)
const validPermissions = computed(() => /^[0-7]{3,4}$/.test(permissionsDraft.value))
let propertiesRequest: symbol | undefined
const breadcrumbRef = ref<HTMLElement | null>(null)

// 当前路径
const currentPath = computed(() => store.activeSession?.sftpPath || '/home')
const connectedId = computed(() => store.activeSession?.status === 'connected' ? store.activeSession.sessionId : null)
const panelVisible = computed(() => store.showContextDock && store.contextDockTab === 'sftp')
const bookmarkHost = computed(() => store.connections.find(item => item.id === store.activeSession?.configId))
const bookmarkPaths = computed(() => bookmarkHost.value?.sftpBookmarks ?? [])
const currentBookmarked = computed(() => bookmarkPaths.value.includes(normalizePath(currentPath.value)))
const bookmarksOpen = ref(false)

function toggleBookmark(path: string) {
  if (bookmarkHost.value) store.toggleSftpBookmark(bookmarkHost.value.id, normalizePath(path))
}

function openBookmark(path: string) {
  bookmarksOpen.value = false
  void navigateTo(path)
}
const dropArea = ref<HTMLElement>()
const dropActive = ref(false)
const localDropArea = ref<HTMLElement>()
const localPane = ref<InstanceType<typeof SftpLocalPanel>>()
const localReadyPath = ref<string>()
const syncRoots = ref<SyncRoots>()
const paneHover = ref<{ side: 'local' | 'remote'; path: string }>()
type PaneSource = { side: 'local'; files: LocalUpload[] } | { side: 'remote'; files: RemoteTransferItem[] }
let paneDrag: { pointer: number; x: number; y: number; sessionId: string; source: PaneSource; moving: boolean } | undefined

function saveLocalDirectory(path?: string) {
  localReadyPath.value = path
  if (!path || store.sftpLocalPath === path) return
  store.sftpLocalPath = path
  store.saveToStorage()
}

function openSyncPreview() {
  if (connectedId.value && localReadyPath.value && store.activeSession?.sftpLoaded) {
    syncRoots.value = { id: connectedId.value, localPath: localReadyPath.value, remotePath: currentPath.value }
  }
}

function beginPaneDrag(event: PointerEvent, source: PaneSource) {
  const sessionId = connectedId.value
  if (event.button !== 0 || !event.isPrimary || !store.sftpDualPane || !sessionId || !source.files.length) return
  paneDrag = { pointer: event.pointerId, x: event.clientX, y: event.clientY, sessionId, source, moving: false }
}

function startLocalDrag(event: PointerEvent, files: LocalUpload[]) {
  beginPaneDrag(event, { side: 'local', files })
}

function startRemoteDrag(event: PointerEvent, item: RemoteTransferItem & { key: string }) {
  const files = selectedKeys.value.includes(item.key) ? selectedFiles.value : [item]
  beginPaneDrag(event, { side: 'remote', files })
}

function updatePaneDrag(event: PointerEvent) {
  const drag = paneDrag
  if (!drag || drag.pointer !== event.pointerId) return
  if (!drag.moving && Math.hypot(drag.x - event.clientX, drag.y - event.clientY) < 7) return
  drag.moving = true
  if (event.cancelable) event.preventDefault()
  const point = document.elementFromPoint(event.clientX, event.clientY)
  const side = drag.source.side === 'local' ? 'remote' : 'local'
  const target = side === 'remote' ? dropArea.value : localDropArea.value
  const directory = side === 'remote' ? currentPath.value : localReadyPath.value
  if (!point || !target?.contains(point) || !directory || (side === 'remote' && loading.value)) {
    paneHover.value = undefined
    return
  }
  const row = point.closest<HTMLElement>('[data-drop-directory]')
  paneHover.value = { side, path: (row && target.contains(row) && row.dataset.dropDirectory) || directory }
}

function cancelPaneDrag() {
  paneDrag = undefined
  paneHover.value = undefined
}

function finishPaneDrag(event: PointerEvent) {
  if (paneDrag?.pointer !== event.pointerId) return
  if (paneDrag.moving) updatePaneDrag(event)
  const { sessionId, source } = paneDrag
  const target = paneHover.value
  cancelPaneDrag()
  if (!target || sessionId !== connectedId.value) return
  if (source.side === 'local') void sendUploads(sessionId, target.path, source.files)
  else void sendDownloads(sessionId, source.files, target.path)
}

async function sendUploads(id: string, path: string, files: LocalUpload[]) {
  await refreshUploadedFolders(await uploadPaths(id, path, files))
}

async function sendDownloads(id: string, files: RemoteTransferItem[], path?: string) {
  const results = path ? await downloadTo(id, files, path) : await downloadMultiple(id, files)
  if (results?.some(task => task.status === 'completed')) localPane.value?.refresh()
}
let unlistenDrop: (() => void) | undefined
let dropListenerMounted = false

function handleFileDrag(event: DragDropEvent) {
  const sessionId = connectedId.value
  if (event.type === 'leave' || !panelVisible.value || !sessionId) {
    dropActive.value = false
    return
  }
  const scale = window.devicePixelRatio || 1
  const point = document.elementFromPoint(event.position.x / scale, event.position.y / scale)
  const inside = !!point && !!dropArea.value?.contains(point)
  dropActive.value = inside && event.type !== 'drop'
  if (inside && event.type === 'drop' && event.paths.length) {
    const path = currentPath.value
    void uploadDroppedPaths(sessionId, path, event.paths).then(refreshUploadedFolders)
  }
}

// 面包屑路径：超过阈值时折叠中间层级，避免超长路径撑破布局
const MAX_VISIBLE_SEGMENTS = 4

const breadcrumbItems = computed(() => {
  const path = currentPath.value
  const parts = path.split('/').filter(Boolean)

  const items: Array<{ name: string; path: string; ellipsis?: boolean; title?: string }> = [
    { name: '/', path: '/' },
  ]

  let currentFullPath = ''
  const segments = parts.map((part) => {
    currentFullPath += '/' + part
    return { name: part, path: currentFullPath }
  })

  if (segments.length <= MAX_VISIBLE_SEGMENTS) {
    items.push(...segments)
    return items
  }

  // 折叠中间层级：保留首层与末两层，中间以省略号代替
  const head = segments.slice(0, 1)
  const tail = segments.slice(-2)
  const hidden = segments.slice(head.length, segments.length - tail.length)
  const hiddenLabel = hidden.map((segment) => segment.name).join('/')

  items.push(...head)
  items.push({
    name: '…',
    path: hidden[0].path,
    ellipsis: true,
    title: hiddenLabel,
  })
  items.push(...tail)

  return items
})

// 文件列表（带图标）
const tableData = computed(() => {
  const items = store.activeSession?.sftpItems || []
  return items
    .map(item => ({
      ...item,
      key: item.name,
      icon: getFileIcon(item.name, item.isDir),
      fullPath: joinPath(currentPath.value, item.name),
    }))
    .sort((a, b) => {
      if (a.isDir !== b.isDir) return a.isDir ? -1 : 1
      return a.name.localeCompare(b.name)
    })
})

const visibleFiles = computed(() => {
  const filter = folderFilter.value.trim().toLocaleLowerCase()
  return tableData.value.filter(item =>
    (showHidden.value || !item.name.startsWith('.')) && item.name.toLocaleLowerCase().includes(filter),
  )
})

// 表格列定义 - 使用 sorter 函数实现前端排序
const columns = computed(() => [
  {
    title: t('sftp.name'),
    dataIndex: 'name',
    slotName: 'name',
    ellipsis: true,
    tooltip: true,
    sortable: {
      sortDirections: ['ascend', 'descend'] as const,
      // 文件夹优先，然后按名称排序
      sorter: (a: any, b: any) => {
        // 文件夹始终排在前面
        if (a.isDir !== b.isDir) {
          return a.isDir ? -1 : 1
        }
        return a.name.localeCompare(b.name)
      },
    },
  },
  {
    title: t('sftp.size'),
    dataIndex: 'size',
    // 内容最宽约 "999.9GB"，收窄后把宽度让给名称列
    width: 72,
    align: 'right' as const,
    sortable: {
      sortDirections: ['ascend', 'descend'] as const,
      // 按原始字节数排序
      sorter: (a: any, b: any) => {
        return (a.rawSize || 0) - (b.rawSize || 0)
      },
    },
  },
  {
    title: t('sftp.modified'),
    dataIndex: 'updated',
    // 列表用紧凑定宽时间（YYYY-MM-DD HH:mm），收窄后把宽度让给名称列
    width: 136,
    sortable: {
      sortDirections: ['ascend', 'descend'] as const,
      // 按原始时间戳排序
      sorter: (a: any, b: any) => {
        return (a.rawMtime || 0) - (b.rawMtime || 0)
      },
    },
  },
])

// 选中的文件列表
const selectedFiles = computed(() => {
  return selectedKeys.value
    .map(key => visibleFiles.value.find(item => item.key === key))
    .filter(Boolean) as Array<{ key: string; name: string; isDir: boolean; fullPath: string }>
})

// 选中的第一个文件（用于编辑等单文件操作）
const selectedFile = computed(() => selectedFiles.value.length === 1 ? selectedFiles.value[0] : null)

// 获取文件图标
function getFileIcon(name: string, isDir: boolean): string {
  if (isDir) return '📁'
  const ext = name.split('.').pop()?.toLowerCase() || ''
  const iconMap: Record<string, string> = {
    js: '📜', ts: '📜', py: '🐍', rs: '🦀', go: '🔷', java: '☕',
    html: '🌐', css: '🎨', json: '📋', xml: '📋', yaml: '📋', yml: '📋',
    md: '📝', txt: '📝', pdf: '📕',
    jpg: '🖼️', jpeg: '🖼️', png: '🖼️', gif: '🖼️', svg: '🖼️',
    zip: '📦', tar: '📦', gz: '📦',
    mp3: '🎵', mp4: '🎬',
    sh: '⚙️', conf: '⚙️', env: '⚙️',
  }
  return iconMap[ext] || '📄'
}

// 双击行
function handleRowDblClick(record: (typeof tableData.value)[number]) {
  const sessionId = connectedId.value
  if (!sessionId) return
  if (record.isDir) {
    navigateTo(record.fullPath)
  } else {
    void sendDownloads(sessionId, [record], localReadyPath.value)
  }
}

// 让面包屑在超长路径时对齐到末端，保证当前目录可见
function scrollBreadcrumbToEnd() {
  requestAnimationFrame(() => {
    const el = breadcrumbRef.value
    if (el) el.scrollLeft = el.scrollWidth
  })
}

// 导航到路径
async function navigateTo(path: string) {
  const sessionId = connectedId.value
  if (!sessionId) return false
  clearFollowTimer()
  const ok = await refresh(sessionId, path)
  if (ok && connectedId.value === sessionId) {
    selectedKeys.value = []
    scrollBreadcrumbToEnd()
  }
  return ok
}

// 面包屑点击
function handleBreadcrumbClick(path: string) {
  navigateTo(path)
}

// 上级目录
function goParent() {
  const path = currentPath.value
  if (path === '/') return
  const parts = path.split('/').filter(Boolean)
  parts.pop()
  navigateTo('/' + parts.join('/') || '/')
}

// 开始编辑路径
function startEditPath() {
  if (!connectedId.value) return
  pathInputValue.value = currentPath.value
  editingPath.value = true
  void nextTick(() => pathInput.value?.focus())
}

function startEditPathFromBar(event?: MouseEvent) {
  event?.stopPropagation()
  startEditPath()
}

// 确认路径编辑
function confirmPathEdit() {
  if (!editingPath.value) return
  const path = pathInputValue.value.trim()
  if (!path.startsWith('/')) {
    Message.warning(t('sftp.absolutePath'))
    return
  }
  editingPath.value = false
  void navigateTo(path)
}

// 取消路径编辑
function cancelPathEdit() {
  editingPath.value = false
}

// 路径输入回车
function handlePathKeydown(e: KeyboardEvent) {
  if (e.key === 'Enter') {
    confirmPathEdit()
  } else if (e.key === 'Escape') {
    cancelPathEdit()
  }
}

// 刷新
async function handleRefresh() {
  return navigateTo(currentPath.value)
}

async function refreshIfCurrent(sessionId: string, path: string) {
  if (connectedId.value === sessionId && currentPath.value === path) await handleRefresh()
}

async function refreshUploadedFolders(results?: TransferTask[]) {
  const target = results?.find(task => task.sessionId === connectedId.value && task.remoteDirectory === currentPath.value)
  if (target?.remoteDirectory) await refreshIfCurrent(target.sessionId, target.remoteDirectory)
}

// 上传
async function handleUpload() {
  const sessionId = connectedId.value
  if (!sessionId) return
  const path = currentPath.value
  await refreshUploadedFolders(await upload(sessionId, path))
}

// 上传整个文件夹（递归）
async function handleUploadFolder() {
  const sessionId = connectedId.value
  if (!sessionId) return
  const path = currentPath.value
  await refreshUploadedFolders(await uploadDirectory(sessionId, path))
}

async function handleRetryTransfer(task: TransferTask) {
  const retried = await retryTransfer(task.id)
  if (retried?.operation === 'upload') await refreshUploadedFolders([retried])
  if (retried?.operation === 'download' && retried.status === 'completed') localPane.value?.refresh()
}

// 下载（支持多选）
async function handleDownload() {
  const sessionId = connectedId.value
  if (!sessionId) return
  if (selectedFiles.value.length === 0) {
    Message.warning(t('sftp.selectFile'))
    return
  }
  await sendDownloads(sessionId, selectedFiles.value, localReadyPath.value)
}

// 编辑
async function handleEdit() {
  const sessionId = connectedId.value
  if (!sessionId) return
  if (!selectedFile.value || selectedFile.value.isDir) {
    Message.warning(t('sftp.selectFile'))
    return
  }
  await openEditor(sessionId, selectedFile.value)
}

// 删除
async function handleDelete() {
  const session = store.activeSession
  if (session?.status !== 'connected') return
  const sessionId = session.sessionId
  const path = currentPath.value
  if (selectedFiles.value.length === 0) {
    Message.warning(t('sftp.selectFile'))
    return
  }
  
  const files = selectedFiles.value
  const confirmMsg = files.length > 1
    ? t('sftp.confirmDeleteMultiple', { count: files.length })
    : files[0].isDir
      ? t('sftp.confirmDeleteDir', { name: files[0].name })
      : t('sftp.confirmDelete', { name: files[0].name })
  
  Modal.confirm({
    title: t('sftp.deleteOnHost', { host: session.label }),
    content: confirmMsg,
    okText: t('common.delete'),
    cancelText: t('common.cancel'),
    onOk: async () => {
      if (session.sessionId !== sessionId || session.status !== 'connected' || !store.sessions.includes(session)) {
        Message.warning(t('message.noConnection'))
        return
      }
      await deleteFiles(sessionId, files.map(file => file.fullPath))
      await refreshIfCurrent(sessionId, path)
    }
  })
}

function openCreateItemModal(type: 'file' | 'folder' = 'folder') {
  const sessionId = connectedId.value
  if (!sessionId) return
  hideContextMenu()
  createItemTarget.value = { sessionId, path: currentPath.value }
  createItemType.value = type
  createItemName.value = type === 'file' ? 'new-file.txt' : 'new-folder'
  createItemVisible.value = true
}

async function handleCreateItem() {
  const target = createItemTarget.value
  if (!target || target.sessionId !== connectedId.value || !createItemVisible.value || loading.value) return false
  const name = createItemName.value.trim()
  if (!name || name.includes('/') || name.includes('\\')) {
    Message.warning(t(createItemType.value === 'file' ? 'sftp.invalidFileName' : 'sftp.invalidFolderName'))
    return false
  }

  const { sessionId, path } = target
  const remotePath = joinPath(path, name)
  try {
    if (createItemType.value === 'file') await createFile(sessionId, remotePath)
    else await createDirectory(sessionId, remotePath)
  } catch {
    return false
  }
  if (createItemTarget.value === target) createItemVisible.value = false
  await refreshIfCurrent(sessionId, path)
  return true
}

// 在文件列表中就地重命名（无弹窗）
function startInlineRename(item?: { key?: string; name: string } | null) {
  if (!connectedId.value) return
  hideContextMenu()
  const target = (item || selectedFile.value) as { key?: string; name: string } | null
  if (!target || !target.key) {
    Message.warning(t('sftp.selectFile'))
    return
  }
  renameDraft.value = target.name
  renamingKey.value = target.key
}

// 输入框挂载时聚焦并全选文件名主干（保留扩展名更省事，这里全选更直观）
function focusRenameInput(el: unknown) {
  const input = el as HTMLInputElement | null
  if (!input || typeof input.focus !== 'function') return
  input.focus()
  input.select()
}

function cancelInlineRename() {
  renamingKey.value = null
}

async function commitInlineRename() {
  const key = renamingKey.value
  if (!key) return
  // 先关闭编辑态，避免 blur 与 Enter 重复提交
  renamingKey.value = null

  const target = tableData.value.find((item) => item.key === key)
  const sessionId = connectedId.value
  if (!target || !sessionId) return

  const path = currentPath.value
  const ok = await rename(sessionId, target, renameDraft.value)
  if (ok) await refreshIfCurrent(sessionId, path)
}

// F2 触发重命名；在终端或输入框里按下时让行
function handleGlobalRenameKey(event: KeyboardEvent) {
  if (event.key !== 'F2' || !panelVisible.value) return
  const active = document.activeElement as HTMLElement | null
  if (active) {
    const tag = active.tagName
    if (tag === 'INPUT' || tag === 'TEXTAREA' || active.isContentEditable) return
    // 焦点在终端里时不抢 F2
    if (active.closest('.xterm')) return
  }
  if (!connectedId.value || selectedFiles.value.length === 0) return
  event.preventDefault()
  startInlineRename()
}

function handleRowContextMenu(record: any, event: MouseEvent) {
  if (!connectedId.value) return
  event.preventDefault()
  event.stopPropagation()

  if (!selectedKeys.value.includes(record.key)) {
    selectedKeys.value = [record.key]
  }

  contextMenu.value = {
    visible: true,
    x: event.clientX,
    y: event.clientY,
    record,
  }
  void adjustContextMenuPosition()
}

function handlePanelContextMenu(event: MouseEvent) {
  if (!connectedId.value) return
  event.preventDefault()
  selectedKeys.value = []
  contextMenu.value = {
    visible: true,
    x: event.clientX,
    y: event.clientY,
    record: null,
  }
  void adjustContextMenuPosition()
}

async function adjustContextMenuPosition() {
  await nextTick()
  const element = contextMenuElement.value
  if (!element) return
  contextMenu.value.x = Math.max(0, Math.min(contextMenu.value.x, window.innerWidth - element.offsetWidth - 8))
  contextMenu.value.y = Math.max(0, Math.min(contextMenu.value.y, window.innerHeight - element.offsetHeight - 8))
}

function hideContextMenu() {
  contextMenu.value.visible = false
}

async function handleContextDownload() {
  hideContextMenu()
  await handleDownload()
}

async function handleContextEdit() {
  hideContextMenu()
  await handleEdit()
}

function handleContextRename() {
  const target = contextMenu.value.record
  hideContextMenu()
  startInlineRename(target)
}

async function handleContextDelete() {
  hideContextMenu()
  await handleDelete()
}

async function handleContextRefresh() {
  hideContextMenu()
  await handleRefresh()
}

async function handleContextUpload() {
  hideContextMenu()
  await handleUpload()
}

async function handleContextUploadFolder() {
  hideContextMenu()
  await handleUploadFolder()
}

async function handleCopyPath() {
  hideContextMenu()
  const path = selectedFiles.value.map(file => file.fullPath).join('\n') || currentPath.value
  try {
    await copyText(path)
    Message.success(t('message.copySuccess'))
  } catch {
    Message.error(t('common.error'))
  }
}

async function handleShowProperties() {
  const sessionId = connectedId.value
  if (!sessionId) return
  const path = selectedFile.value?.fullPath ?? currentPath.value
  const request = Symbol()
  propertiesRequest = request
  propertiesFile.value = undefined
  propertiesError.value = ''
  permissionsDraft.value = ''
  permissionsLoading.value = true
  permissionsSaving.value = false
  propertiesVisible.value = true
  hideContextMenu()
  try {
    const info = await sftpPathInfo(sessionId, path)
    if (propertiesRequest !== request || !propertiesVisible.value) return
    propertiesFile.value = {
      name: info.name, fullPath: path, isDir: info.is_dir, size: formatBytes(info.size),
      rawMtime: info.mtime, mode: info.mode,
    }
    if (info.mode !== undefined) permissionsDraft.value = permissionOctal(info.mode)
  } catch (error) {
    if (propertiesRequest === request) propertiesError.value = getTransferError(error, t('common.error'))
  } finally {
    if (propertiesRequest === request) permissionsLoading.value = false
  }
}

function permissionOctal(mode: number) {
  return (mode & 0o7777).toString(8).padStart(3, '0')
}

async function savePermissions() {
  const sessionId = connectedId.value
  const info = propertiesFile.value
  if (!sessionId || !info || !validPermissions.value || permissionsSaving.value) return
  const request = propertiesRequest
  const mode = Number.parseInt(permissionsDraft.value, 8)
  const directory = currentPath.value
  permissionsSaving.value = true
  propertiesError.value = ''
  try {
    await sftpSetPermissions(sessionId, info.fullPath, mode)
    if (propertiesRequest !== request || !propertiesVisible.value) return
    info.mode = ((info.mode ?? 0) & ~0o7777) | mode
    permissionsDraft.value = permissionOctal(mode)
    void refreshIfCurrent(sessionId, directory)
  } catch (error) {
    if (propertiesRequest !== request) return
    const detail = getTransferError(error, t('common.error'))
    propertiesError.value = detail === 'sftp_permissions_unsupported' ? t('sftp.permissionsUnsupported') : detail
  } finally {
    if (propertiesRequest === request) permissionsSaving.value = false
  }
}

// 属性面板用完整时间（不丢精度）
const formatFullTime = formatFullTimeUtil

function formatPermissions(mode?: number, isDir?: boolean): string {
  if (mode === undefined) return '--'

  const permissionBits = mode & 0o777
  const octal = permissionOctal(mode)
  const typeChar = isDir ? 'd' : '-'
  const groups = [6, 3, 0].map((shift) => {
    const value = (permissionBits >> shift) & 0o7
    return `${value & 0o4 ? 'r' : '-'}${value & 0o2 ? 'w' : '-'}${value & 0o1 ? 'x' : '-'}`
  })

  return `${typeChar}${groups.join('')} (${octal})`
}

// 拼接路径
function joinPath(base: string, name: string): string {
  const root = base.replace(/\/+$/, '') || '/'
  if (root === '/') return `/${name}`
  return `${root}/${name}`
}

// 选择变化
function handleSelectionChange(keys: string[]) {
  selectedKeys.value = keys
}

function handlePanelShortcut(event: KeyboardEvent) {
  if (!(event.ctrlKey || event.metaKey) || !connectedId.value) return
  if (event.key.toLowerCase() === 'f') {
    event.preventDefault()
    filterInput.value?.focus()
  } else if (event.key.toLowerCase() === 'l') {
    event.preventDefault()
    startEditPath()
  }
}

watch([folderFilter, showHidden], () => {
  cancelInlineRename()
  const visibleKeys = new Set(visibleFiles.value.map(item => item.key))
  selectedKeys.value = selectedKeys.value.filter(key => visibleKeys.has(key))
}, { flush: 'sync' })

watch(currentPath, () => { folderFilter.value = '' })

// 监听会话变化。
//
// 必须在切换时清空面板上的临时 UI 状态：这些状态是按「文件名」索引的
// （行的 key 就是 item.name），而不同服务器上同名文件极常见
// （.bashrc / nginx.conf / index.html ...）。不清空的话，在会话 A 选中的文件
// 会在会话 B 里"看起来仍然选中"，随后删除/下载/重命名就会作用到
// **另一台服务器上的同名文件** —— 这是数据安全问题，不只是体验问题。
watch([() => store.activeSessionId, connectedId], () => {
  selectedKeys.value = []
  folderFilter.value = ''
  editingPath.value = false
  createItemVisible.value = false
  createItemTarget.value = undefined
  propertiesVisible.value = false
  propertiesRequest = undefined
  bookmarksOpen.value = false
  cancelInlineRename()
  hideContextMenu()
  clearFollowTimer()
}, { flush: 'sync' })

let offCwdChange: (() => void) | null = null
let followTimer: ReturnType<typeof setTimeout> | null = null

watch([connectedId, panelVisible], ([sessionId, visible]) => {
  cancelPaneDrag()
  dropActive.value = false
  clearFollowTimer()
  if (!sessionId || !visible) return
  const session = store.activeSession
  const tracked = store.followTerminalCwd ? store.terminalCwd[sessionId] : undefined
  if (tracked && normalizePath(currentPath.value) !== tracked) {
    scheduleFollow(sessionId, tracked)
  } else if (session && !session.sftpLoaded && !session.sftpItems.length) {
    void handleRefresh()
  }
}, { immediate: true })
watch(() => store.sftpDualPane, (expanded) => {
  if (!expanded) localReadyPath.value = undefined
  cancelPaneDrag()
})

function handleCwdChange(sessionId: string, path: string) {
  if (sessionId === connectedId.value && panelVisible.value) scheduleFollow(sessionId, path)
}

function clearFollowTimer() {
  if (followTimer) clearTimeout(followTimer)
  followTimer = null
}

/** 防抖后导航到目标目录 */
function scheduleFollow(sessionId: string, path: string) {
  clearFollowTimer()
  if (normalizePath(currentPath.value) === path) return
  followTimer = setTimeout(() => {
    followTimer = null
    if (store.followTerminalCwd && panelVisible.value && connectedId.value === sessionId) void navigateTo(path)
  }, 250)
}

// 当前会话是否已经收到过 OSC 7 上报
const hasTrackedCwd = computed(() =>
  store.activeSessionId ? !!store.terminalCwd[store.activeSessionId] : false,
)

// 跟随已开启、但 shell 尚未上报 —— 说明需要用户配置远端 shell
const needsShellSetup = computed(() => store.followTerminalCwd && !hasTrackedCwd.value)

const helpVisible = ref(false)

/** 打开跟随时若尚未收到上报，直接给出配置指引（在「意图时刻」提示，而不是常驻报警） */
function handleToggleFollow() {
  const turningOn = !store.followTerminalCwd
  store.toggleFollowTerminalCwd()
  if (turningOn && !hasTrackedCwd.value) {
    helpVisible.value = true
  } else if (turningOn && connectedId.value) {
    scheduleFollow(connectedId.value, store.terminalCwd[connectedId.value])
  }
}

function copySnippet(text: string) {
  navigator.clipboard
    .writeText(text)
    .then(() => Message.success(t('message.copySuccess')))
    .catch(() => Message.error(t('common.error')))
}

const BASH_SNIPPET = `PROMPT_COMMAND='printf "\\033]7;file://%s%s\\033\\\\" "$HOSTNAME" "$PWD"'`
const ZSH_SNIPPET = `precmd() { printf '\\033]7;file://%s%s\\033\\\\' "$HOST" "$PWD" }`

onMounted(() => {
  window.addEventListener('keydown', handleGlobalRenameKey)
  window.addEventListener('pointermove', updatePaneDrag)
  window.addEventListener('pointerup', finishPaneDrag)
  window.addEventListener('pointercancel', cancelPaneDrag)
  window.addEventListener('blur', cancelPaneDrag)
  offCwdChange = onCwdChange(handleCwdChange)
  if (!('__TAURI_INTERNALS__' in window)) return
  dropListenerMounted = true
  void getCurrentWebview().onDragDropEvent(({ payload }) => handleFileDrag(payload)).then(unlisten => {
    if (dropListenerMounted) unlistenDrop = unlisten
    else unlisten()
  }).catch(error => console.warn('[SFTP] Failed to listen for file drops', error))
})

onUnmounted(() => {
  dropListenerMounted = false
  unlistenDrop?.()
  window.removeEventListener('keydown', handleGlobalRenameKey)
  window.removeEventListener('pointermove', updatePaneDrag)
  window.removeEventListener('pointerup', finishPaneDrag)
  window.removeEventListener('pointercancel', cancelPaneDrag)
  window.removeEventListener('blur', cancelPaneDrag)
  if (offCwdChange) {
    offCwdChange()
    offCwdChange = null
  }
  clearFollowTimer()
})
</script>

<template>
  <div class="sftp-panel" @click="hideContextMenu">
   <div class="sftp-panes" :class="{ 'sftp-panes-expanded': store.sftpDualPane }">
    <div v-if="store.sftpDualPane" ref="localDropArea" class="sftp-local-drop">
      <SftpLocalPanel
        ref="localPane"
        :can-upload="!!connectedId && !loading"
        @directory="saveLocalDirectory"
        @drag-start="startLocalDrag"
        @upload="files => connectedId && sendUploads(connectedId, currentPath, files)"
      />
      <div v-if="paneHover?.side === 'local'" class="sftp-drop-target" role="status">
        {{ t('sftp.dropToDownload', { path: paneHover.path }) }}
      </div>
    </div>
    <div ref="dropArea" class="sftp-card" @contextmenu="handlePanelContextMenu" @keydown="handlePanelShortcut">
    <div v-if="dropActive || paneHover?.side === 'remote'" class="sftp-drop-target" role="status">
      {{ t('sftp.dropToUpload', { path: paneHover?.side === 'remote' ? paneHover.path : currentPath }) }}
    </div>
    <div v-if="store.sftpDualPane" class="remote-label">
      <span>{{ t('sftp.remoteFiles') }}</span>
      <Button
        size="mini"
        class="sync-preview-open"
        :disabled="!connectedId || !localReadyPath || !store.activeSession?.sftpLoaded"
        @click="openSyncPreview"
      >{{ t('sftp.syncPreview') }}</Button>
    </div>
    <!-- 工具栏 -->
    <div v-if="connectedId" class="sftp-toolbar">
      <Space>
        <Tooltip :content="t('sftp.parentDir')">
          <Button size="small" :aria-label="t('sftp.parentDir')" :disabled="currentPath === '/'" @click="goParent">⬆</Button>
        </Tooltip>
        <Tooltip :content="t('sftp.refresh')">
          <Button size="small" :aria-label="t('sftp.refresh')" :loading="loading" @click="handleRefresh">↻</Button>
        </Tooltip>
        <Tooltip :content="t('sftp.upload')">
          <Button size="small" :aria-label="t('sftp.upload')" @click="handleUpload">↑</Button>
        </Tooltip>
        <Tooltip :content="t('sftp.uploadFolder')">
          <Button size="small" :aria-label="t('sftp.uploadFolder')" @click="handleUploadFolder">📂</Button>
        </Tooltip>
        <Tooltip :content="t('sftp.newFolder')">
          <Button size="small" :aria-label="t('sftp.newFolder')" @click="openCreateItemModal('folder')">＋</Button>
        </Tooltip>
        <Tooltip :content="t('sftp.download')">
          <Button size="small" :aria-label="t('sftp.download')" :disabled="!selectedFiles.length" @click="handleDownload">↓</Button>
        </Tooltip>
        <Tooltip :content="t('sftp.edit')">
          <Button size="small" :aria-label="t('sftp.edit')" :disabled="!selectedFile || selectedFile.isDir" @click="handleEdit">✎</Button>
        </Tooltip>
        <Tooltip :content="t('sftp.rename')">
          <Button size="small" :aria-label="t('sftp.rename')" :disabled="!selectedFile" @click="startInlineRename()">⇄</Button>
        </Tooltip>
        <Tooltip :content="t('sftp.followCwd')">
          <Button
            size="small"
            :aria-label="t('sftp.followCwd')"
            :aria-pressed="store.followTerminalCwd"
            :type="store.followTerminalCwd ? 'primary' : 'secondary'"
            @click="handleToggleFollow"
          >
            ◎
          </Button>
        </Tooltip>
        <!-- 已开启跟随但 shell 还没上报：留一个弱化的可重查入口 -->
        <Tooltip v-if="needsShellSetup" :content="t('sftp.followCwdNotDetected')">
          <Button size="small" type="secondary" @click="helpVisible = true">?</Button>
        </Tooltip>
        <Tooltip :content="t('common.delete')">
          <Button size="small" status="danger" :aria-label="t('common.delete')" :disabled="!selectedFiles.length" @click="handleDelete">✕</Button>
        </Tooltip>
      </Space>
    </div>

    <!-- 路径导航 -->
    <div v-if="connectedId" class="sftp-path-bar" @click="startEditPathFromBar">
      <!-- 编辑模式：输入框 -->
      <template v-if="editingPath">
        <Input
          ref="pathInput"
          v-model="pathInputValue"
          size="small"
          :placeholder="t('sftp.path')"
          :aria-label="t('sftp.path')"
          @keydown="handlePathKeydown"
          @blur="cancelPathEdit"
        />
      </template>
      
      <!-- 显示模式：面包屑（超长路径自动折叠中间层级） -->
      <template v-else>
        <div
          ref="breadcrumbRef"
          class="sftp-breadcrumb-scroll"
          :title="currentPath"
        >
          <Breadcrumb class="sftp-breadcrumb" @click.stop>
            <BreadcrumbItem
              v-for="item in breadcrumbItems"
              :key="item.path + item.name"
              @click="handleBreadcrumbClick(item.path)"
            >
              <span
                class="breadcrumb-link"
                :class="{ 'breadcrumb-ellipsis': item.ellipsis }"
                :title="item.title || item.name"
              >
                {{ item.path === '/' ? '⌂' : item.name }}
              </span>
            </BreadcrumbItem>
          </Breadcrumb>
        </div>
        <Popover v-if="bookmarkHost" v-model:popup-visible="bookmarksOpen" trigger="click" position="br">
          <Button
            size="mini"
            class="sftp-bookmarks-trigger"
            :aria-label="t('sftp.bookmarks')"
            :title="t('sftp.bookmarks')"
            @click.stop
          >{{ currentBookmarked ? '★' : '☆' }}</Button>
          <template #content>
            <div class="sftp-bookmarks" @click.stop>
              <Button class="bookmark-current" size="mini" @click="toggleBookmark(currentPath)">
                {{ currentBookmarked ? t('sftp.removeBookmark') : t('sftp.bookmarkCurrent') }}
              </Button>
              <div v-for="path in bookmarkPaths" :key="path" class="sftp-bookmark-row">
                <button type="button" class="bookmark-path" :title="path" @click="openBookmark(path)">{{ path }}</button>
                <button type="button" class="bookmark-remove" :aria-label="t('sftp.removeBookmarkNamed', { path })" @click="toggleBookmark(path)">×</button>
              </div>
            </div>
          </template>
        </Popover>
      </template>
    </div>

    <div v-if="connectedId" class="sftp-filter">
      <Input
        ref="filterInput"
        v-model="folderFilter"
        size="small"
        allow-clear
        :placeholder="t('sftp.filterFiles')"
        :aria-label="t('sftp.filterFiles')"
        @keydown.esc.stop="folderFilter = ''"
      />
      <Button size="mini" :aria-pressed="showHidden" @click="store.toggleSftpDotfiles()">
        {{ showHidden ? t('sftp.hideHidden') : t('sftp.showHidden') }}
      </Button>
    </div>
    <div v-if="connectedId && store.activeSession?.sftpLoaded" class="sftp-item-count">
      <span>{{ t('sftp.itemCount', { count: visibleFiles.length }) }}</span>
      <span v-if="selectedFiles.length">{{ t('sftp.selectedCount', { count: selectedFiles.length }) }}</span>
    </div>
    
    <!-- 文件表格 -->
    <div class="sftp-table-wrapper">
      <div v-if="!connectedId" class="sftp-empty" role="status">
        {{ store.activeSession?.status === 'connecting' ? t('terminal.connecting') : t('sftp.connectToBrowse') }}
      </div>
      <Table
        v-else
        :columns="columns"
        :data="visibleFiles"
        :loading="loading"
        :pagination="false"
        :bordered="false"
        :row-selection="{ type: 'checkbox', showCheckedAll: true }"
        :selected-keys="selectedKeys"
        row-key="key"
        size="small"
        :scroll="{ y: '100%' }"
        @selection-change="handleSelectionChange"
        @row-dblclick="handleRowDblClick"
        @row-contextmenu="handleRowContextMenu"
      >
        <template #name="{ record }">
          <span class="sftp-name" @contextmenu="handleRowContextMenu(record, $event)">
            <span class="sftp-icon">{{ record.icon }}</span>
            <input
              v-if="renamingKey === record.key"
              :ref="focusRenameInput"
              v-model="renameDraft"
              class="sftp-rename-input"
              type="text"
              spellcheck="false"
              @keydown.enter.prevent="commitInlineRename"
              @keydown.esc.prevent="cancelInlineRename"
              @blur="commitInlineRename"
              @click.stop
              @dblclick.stop
            />
            <span
              v-else
              class="sftp-name-text"
              :class="{ 'file-draggable': store.sftpDualPane }"
              :data-drop-directory="record.isDir ? record.fullPath : undefined"
              @pointerdown="startRemoteDrag($event, record)"
            >{{ record.isDir ? record.name + '/' : record.name }}</span>
          </span>
        </template>
        
        <template #empty>
          <div class="sftp-empty">
            {{ loading ? '' : tableData.length ? t('sftp.noMatchingFiles')
              : store.activeSession?.sftpLoaded ? t('sftp.emptyDir') : t('sftp.directoryUnavailable') }}
          </div>
        </template>
      </Table>
    </div>
    </div>
   </div>

    <div class="sftp-status-bar" :class="{ 'is-idle': transferTasks.length === 0 }">
      <div class="status-header">
        <span>{{ t('transfer.tasks') }}</span>
        <span v-if="transferCount" class="status-current">{{ t('transfer.activeCount', { count: transferCount }) }}</span>
        <span v-else-if="transferTasks.length === 0" class="status-current">{{ t('transfer.idle') }}</span>
        <select v-if="connectedId" v-model="store.sftpConflict" class="transfer-conflict" :aria-label="t('transfer.conflict')" @change="store.saveToStorage()">
          <option value="skip">{{ t('transfer.conflictSkip') }}</option>
          <option value="keep_both">{{ t('transfer.conflictKeepBoth') }}</option>
        </select>
        <Button v-if="hasFinished" size="mini" @click="clearFinishedTransfers">{{ t('transfer.clearFinished') }}</Button>
      </div>

      <div v-if="transferTasks.length" class="transfer-task-list">
        <div v-for="task in transferTasks" :key="task.id" class="transfer-task" :data-task-id="task.id" :data-status="task.status">
          <div class="task-main">
            <span class="task-name" :title="task.destination">{{ task.name }}</span>
            <span class="task-status">{{ t(`transfer.status.${task.status}`) }}</span>
          </div>
          <progress
            v-if="['running', 'cancelling', 'pausing', 'paused', 'resuming', 'resume_pending'].includes(task.status)"
            :value="task.totalBytes || task.status === 'paused' || task.status === 'resume_pending' ? task.percent : undefined"
            :aria-label="task.name"
            max="100"
          />
          <div class="task-meta">
            <span class="task-host" :title="task.destination">{{ task.sessionLabel }} · {{ t(`transfer.${task.operation}`) }}</span>
            <span v-if="task.operation === 'delete'">{{ t('transfer.deletedItems', { count: task.transferred }) }}</span>
            <span v-else-if="task.totalBytes">{{ formatBytes(task.transferred) }} / {{ formatBytes(task.totalBytes) }}</span>
            <span v-else-if="task.transferred">{{ formatBytes(task.transferred) }}</span>
            <span v-if="task.skipped">{{ t('transfer.filesSkipped', { count: task.skipped }) }}</span>
            <Button v-if="task.operation !== 'delete' && task.status === 'running'" class="transfer-pause" size="mini" @click.stop="pauseTransfer(task.id)">
              {{ t('transfer.pause') }}
            </Button>
            <Button v-else-if="task.status === 'paused'" class="transfer-resume" size="mini" @click.stop="resumeTransfer(task.id)">
              {{ t('transfer.resume') }}
            </Button>
            <Button
              v-if="['running', 'pending', 'pausing', 'paused', 'resume_pending'].includes(task.status)"
              size="mini"
              status="danger"
              @click.stop="cancelTransfer(task.id)"
            >
              {{ t('common.cancel') }}
            </Button>
            <Button v-else-if="canRetryTransfer(task)" size="mini" @click="handleRetryTransfer(task)">
              {{ t('transfer.retry') }}
            </Button>
          </div>
          <p v-if="task.error" class="task-error">{{ task.error }}</p>
        </div>
      </div>
    </div>

    <div
      v-if="contextMenu.visible"
      ref="contextMenuElement"
      class="sftp-context-menu"
      :style="{ left: `${contextMenu.x}px`, top: `${contextMenu.y}px` }"
      @click.stop
    >
      <button type="button" @click="handleContextRefresh">{{ t('sftp.refresh') }}</button>
      <button type="button" @click="handleContextUpload">{{ t('sftp.upload') }}</button>
      <button type="button" @click="handleContextUploadFolder">{{ t('sftp.uploadFolder') }}</button>
      <button type="button" @click="openCreateItemModal('file')">{{ t('sftp.newFile') }}</button>
      <button type="button" @click="openCreateItemModal('folder')">{{ t('sftp.newFolder') }}</button>
      <button type="button" @click="handleCopyPath">{{ t('sftp.copyPath') }}</button>
      <button type="button" @click="handleShowProperties">{{ t('sftp.properties') }}</button>
      <div class="context-menu-separator"></div>
      <button type="button" :disabled="!selectedFiles.length" @click="handleContextDownload">{{ t('sftp.download') }}</button>
      <button type="button" :disabled="!selectedFile || selectedFile.isDir" @click="handleContextEdit">{{ t('sftp.edit') }}</button>
      <button type="button" :disabled="!selectedFile" @click="handleContextRename">{{ t('sftp.rename') }}</button>
      <button type="button" class="danger" :disabled="selectedFiles.length === 0" @click="handleContextDelete">{{ t('common.delete') }}</button>
    </div>

    <SftpSyncPreview v-if="syncRoots" :roots="syncRoots" @close="syncRoots = undefined" />

    <Modal
      v-model:visible="createItemVisible"
      :title="t(createItemType === 'file' ? 'sftp.newFile' : 'sftp.newFolder')"
      :ok-text="t('common.confirm')"
      :cancel-text="t('common.cancel')"
      :on-before-ok="handleCreateItem"
    >
      <Input
        v-model="createItemName"
        :placeholder="t(createItemType === 'file' ? 'sftp.fileNamePlaceholder' : 'sftp.folderNamePlaceholder')"
        @keydown.enter.prevent="handleCreateItem"
      />
    </Modal>

    <Modal
      v-model:visible="helpVisible"
      :title="t('sftp.followCwdHelpTitle')"
      :footer="false"
      :width="520"
    >
      <div class="follow-help">
        <p class="follow-help-lead">{{ t('sftp.followCwdHelpLead') }}</p>

        <div class="follow-help-section">
          <div class="follow-help-label">bash <span class="follow-help-where">~/.bashrc</span></div>
          <div class="follow-help-code">
            <code>{{ BASH_SNIPPET }}</code>
            <Button size="mini" @click="copySnippet(BASH_SNIPPET)">{{ t('common.copy') }}</Button>
          </div>
        </div>

        <div class="follow-help-section">
          <div class="follow-help-label">zsh <span class="follow-help-where">~/.zshrc</span></div>
          <div class="follow-help-code">
            <code>{{ ZSH_SNIPPET }}</code>
            <Button size="mini" @click="copySnippet(ZSH_SNIPPET)">{{ t('common.copy') }}</Button>
          </div>
        </div>

        <p class="follow-help-note">{{ t('sftp.followCwdHelpNote') }}</p>
      </div>
    </Modal>

    <Modal
      v-model:visible="propertiesVisible"
      :title="t('sftp.properties')"
      :footer="false"
    >
      <p v-if="permissionsLoading" role="status">{{ t('common.loading') }}</p>
      <div v-if="propertiesFile" class="properties-list">
        <div><span>{{ t('sftp.name') }}</span><strong>{{ propertiesFile.name }}</strong></div>
        <div><span>{{ t('sftp.path') }}</span><strong>{{ propertiesFile.fullPath }}</strong></div>
        <div><span>{{ t('sftp.type') }}</span><strong>{{ propertiesFile.isDir ? t('sftp.folder') : t('sftp.file') }}</strong></div>
        <div><span>{{ t('sftp.size') }}</span><strong>{{ propertiesFile.size }}</strong></div>
        <div><span>{{ t('sftp.permissions') }}</span><strong>{{ formatPermissions(propertiesFile.mode, propertiesFile.isDir) }}</strong></div>
        <div><span>{{ t('sftp.modified') }}</span><strong>{{ formatFullTime(propertiesFile.rawMtime) }}</strong></div>
      </div>
      <form v-if="propertiesFile?.mode !== undefined" class="sftp-permissions-form" @submit.prevent="savePermissions">
        <Input
          v-model="permissionsDraft"
          size="small"
          maxlength="4"
          inputmode="numeric"
          :aria-label="t('sftp.permissionsOctal')"
          placeholder="644"
        />
        <Button
          size="small"
          type="primary"
          html-type="submit"
          :loading="permissionsSaving"
          :disabled="!validPermissions || Number.parseInt(permissionsDraft, 8) === (propertiesFile.mode & 0o7777)"
        >{{ t('sftp.applyPermissions') }}</Button>
      </form>
      <p v-if="propertiesError" class="sftp-properties-error" role="alert">{{ propertiesError }}</p>
    </Modal>
  </div>
</template>

<style scoped>
.sftp-bookmarks-trigger { flex-shrink: 0; }
.sftp-bookmarks { display: grid; gap: 4px; width: min(280px, 60vw); max-height: 240px; overflow: auto; }
.sftp-bookmark-row { display: flex; min-width: 0; }
.bookmark-path,
.bookmark-remove {
  border: 0;
  background: transparent;
  color: var(--color-text-1);
  cursor: pointer;
  padding: 4px 6px;
}
.bookmark-path { flex: 1; min-width: 0; text-align: left; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.bookmark-path:hover, .bookmark-remove:hover { background: var(--color-fill-2); }
.transfer-conflict {
  margin-left: auto;
  max-width: 50%;
  border: 1px solid var(--color-border-2);
  border-radius: 4px;
  background: var(--color-bg-2);
  color: var(--color-text-2);
  font-size: 11px;
}
.sftp-permissions-form { display: flex; gap: 8px; margin-top: 12px; }
.sftp-permissions-form :deep(.arco-input-wrapper) { width: 104px; }
.sftp-properties-error { color: rgb(var(--danger-6)); margin-top: 8px; }

.sftp-panel {
  display: flex;
  flex-direction: column;
  height: 100%;
  gap: 0;
  padding: 0;
  box-sizing: border-box;
}

.sftp-panes {
  flex: 1;
  min-height: 0;
  display: grid;
  grid-template-columns: minmax(0, 1fr);
}
.sftp-panes-expanded { grid-template-columns: minmax(0, 1fr) minmax(0, 1.1fr); gap: 6px; }
.sftp-local-drop {
  min-width: 0;
  min-height: 0;
  position: relative;
  background: var(--card-bg);
  border: 1px solid var(--color-border-2);
  border-radius: 8px;
}
.remote-label { display: flex; align-items: center; justify-content: space-between; gap: 6px; padding: 5px 8px 0; font-size: 12px; font-weight: 600; color: var(--color-text-2); }
.file-draggable { cursor: grab; user-select: none; }

/* 单一卡片容器：各功能区用分隔线区分，避免多层卡片阴影侵占空间 */
.sftp-card {
  position: relative;
  flex: 1;
  min-width: 0;
  min-height: 0;
  display: flex;
  flex-direction: column;
  background: var(--card-bg);
  border-radius: 10px;
  box-shadow: 0 2px 8px rgba(0, 0, 0, 0.04);
  overflow: hidden;
}

.sftp-drop-target {
  position: absolute;
  z-index: 5;
  inset: 4px;
  display: grid;
  place-items: center;
  padding: 12px;
  border: 2px dashed rgb(var(--primary-6));
  border-radius: 8px;
  background: var(--panel-bg);
  color: var(--color-text-1);
  text-align: center;
  overflow-wrap: anywhere;
  pointer-events: none;
}

.sftp-toolbar {
  flex-shrink: 0;
  padding: 3px var(--density-pad-x);
  border-bottom: 1px solid var(--color-border-2);
}

/* 工具栏有 9 个按钮，用更小的方形按钮降低视觉重量、也给路径留出宽度 */
.sftp-toolbar :deep(.arco-btn) {
  border-radius: 5px;
  height: 22px;
  min-width: 24px;
  padding: 0 4px;
  font-size: 12px;
  line-height: 1;
}

.sftp-toolbar :deep(.arco-space) {
  gap: 2px;
}

.sftp-toolbar :deep(.arco-space-item) {
  margin-right: 2px !important;
}

.sftp-toolbar :deep(.arco-btn svg) {
  width: 12px;
  height: 12px;
}

.sftp-path-bar {
  display: flex;
  align-items: center;
  gap: 6px;
  padding: var(--density-pad-y) var(--density-pad-x);
  border-bottom: 1px solid var(--color-border-2);
  flex-shrink: 0;
  cursor: text;
  min-width: 0;
}

.sftp-path-bar :deep(.arco-input-wrapper) {
  flex: 1;
  min-width: 0;
}

/* 面包屑滚动容器：路径过长时可横向滚动，滚动条隐藏以保持整洁 */
.sftp-breadcrumb-scroll {
  flex: 1;
  min-width: 0;
  overflow-x: auto;
  overflow-y: hidden;
  white-space: nowrap;
  scrollbar-width: none;
  -ms-overflow-style: none;
}

.sftp-breadcrumb-scroll::-webkit-scrollbar {
  display: none;
}

.sftp-breadcrumb {
  display: inline-flex;
  flex-wrap: nowrap;
  align-items: center;
}

.sftp-breadcrumb :deep(.arco-breadcrumb-item) {
  font-size: 13px;
  flex: 0 0 auto;
  min-width: 0;
}

/* 单个层级名过长时省略，避免撑破路径栏 */
.breadcrumb-link {
  display: inline-block;
  max-width: 100px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  vertical-align: bottom;
  cursor: pointer;
  color: var(--color-text-2);
  transition: color 0.2s;
}

.breadcrumb-link:hover {
  color: rgb(var(--primary-6));
}

/* 被折叠的中间层级 */
.breadcrumb-ellipsis {
  color: var(--color-text-3);
  font-weight: 500;
}

.sftp-status-bar {
  flex-shrink: 0;
  padding: var(--density-pad-y) var(--density-pad-x);
  border-top: 1px solid var(--color-border-2);
  display: flex;
  flex-direction: column;
  gap: var(--density-gap);
}

/* 空闲时只占一行，把高度还给文件列表 */
.sftp-status-bar.is-idle {
  padding: calc(var(--density-pad-y) - 1px) var(--density-pad-x);
}

.sftp-filter {
  display: flex;
  padding: 4px var(--density-pad-x);
  gap: 6px;
  align-items: center;
}

.sftp-filter :deep(.arco-input-wrapper) {
  flex: 1;
  min-width: 0;
}

.sftp-item-count {
  display: flex;
  gap: 8px;
  padding: 2px var(--density-pad-x) 4px;
  color: var(--color-text-3);
  font-size: 11px;
}

.status-header {
  font-size: 12px;
  color: var(--color-text-2);
  display: flex;
  align-items: center;
  gap: 8px;
  font-weight: 600;
}

.status-current {
  color: var(--color-text-3);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-weight: 400;
  margin-inline-start: auto;
}

.transfer-task-list {
  max-height: 132px;
  overflow-y: auto;
  display: flex;
  flex-direction: column;
  gap: var(--density-gap);
}

.transfer-task {
  padding: var(--density-pad-y) var(--density-pad-x);
  border: 1px solid var(--color-border-2);
  border-radius: 8px;
}

.task-main,
.task-meta {
  display: flex;
  justify-content: space-between;
  gap: 12px;
  font-size: 12px;
}

.task-name {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  color: var(--color-text-1);
}

.task-status,
.task-meta {
  color: var(--color-text-3);
}

.task-meta {
  margin-top: 4px;
  align-items: center;
  gap: 6px;
}

.task-host {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.task-status {
  white-space: nowrap;
}

.transfer-task progress {
  display: block;
  width: 100%;
  height: 6px;
  margin-top: 4px;
  accent-color: rgb(var(--primary-6));
}

.transfer-task[data-status='failed'] .task-status,
.task-error {
  color: rgb(var(--danger-6));
}

.task-error {
  font-size: 11px;
  margin-top: 4px;
  overflow-wrap: anywhere;
}

.sftp-table-wrapper {
  flex: 1;
  min-height: 0;
  overflow: hidden;
}

.sftp-context-menu {
  position: fixed;
  z-index: 3000;
  min-width: 132px;
  padding: 4px;
  background: var(--card-bg);
  border: 1px solid var(--color-border-2);
  border-radius: 8px;
  box-shadow: 0 8px 24px rgba(0, 0, 0, 0.12);
}

.sftp-context-menu button {
  width: 100%;
  border: 0;
  background: transparent;
  border-radius: 6px;
  padding: calc(var(--density-pad-y) + 2px) var(--density-pad-x);
  text-align: left;
  font-size: 13px;
  color: var(--color-text-1);
  cursor: pointer;
}

.sftp-context-menu button:hover:not(:disabled) {
  background: var(--color-fill-2);
}

.sftp-context-menu button:disabled {
  color: var(--color-text-4);
  cursor: not-allowed;
}

.sftp-context-menu button.danger {
  color: rgb(var(--danger-6));
}

.context-menu-separator {
  height: 1px;
  margin: 4px 2px;
  background: var(--color-border-2);
}

/* 目录跟随使用指引 */
.follow-help {
  display: flex;
  flex-direction: column;
  gap: 12px;
}

.follow-help-lead {
  margin: 0;
  font-size: 13px;
  line-height: 1.6;
  color: var(--color-text-2);
}

.follow-help-section {
  display: flex;
  flex-direction: column;
  gap: 5px;
}

.follow-help-label {
  font-size: 12px;
  font-weight: 600;
  color: var(--color-text-1);
}

.follow-help-where {
  font-weight: 400;
  color: var(--color-text-3);
}

.follow-help-code {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 8px 10px;
  border-radius: 8px;
  background: var(--color-fill-2);
  border: 1px solid var(--color-border-2);
}

.follow-help-code code {
  flex: 1;
  min-width: 0;
  font-family: 'JetBrains Mono', 'Fira Code', monospace;
  font-size: 11px;
  line-height: 1.5;
  color: var(--color-text-1);
  overflow-wrap: anywhere;
}

.follow-help-note {
  margin: 0;
  font-size: 11px;
  line-height: 1.6;
  color: var(--color-text-3);
}

.properties-list {
  display: flex;
  flex-direction: column;
  gap: 10px;
}
.properties-list div {
  display: grid;
  grid-template-columns: 96px minmax(0, 1fr);
  gap: 12px;
  font-size: 13px;
}

.properties-list span {
  color: var(--color-text-3);
}

.properties-list strong {
  min-width: 0;
  overflow-wrap: anywhere;
  font-weight: 500;
  color: var(--color-text-1);
}

.sftp-table-wrapper :deep(.arco-table) {
  height: 100%;
  border-radius: 10px;
}

.sftp-table-wrapper :deep(.arco-table-container) {
  height: 100%;
}

.sftp-table-wrapper :deep(.arco-table-body) {
  overflow-y: auto;
}

/* 确保表头列名不换行 */
.sftp-table-wrapper :deep(.arco-table-th) {
  white-space: nowrap;
  font-weight: 600;
  font-size: 12px;
  color: var(--color-text-2);
  background: var(--drawer-body-bg);
  line-height: 1.4;
}

.sftp-table-wrapper :deep(.arco-table-td) {
  font-size: 13px;
  white-space: nowrap;
  line-height: 1.45;
}

/* 压缩行内边距，一屏显示更多条目（跟随密度档位） */
.sftp-table-wrapper :deep(.arco-table-size-small .arco-table-cell) {
  padding: var(--density-row-y) var(--density-pad-x);
}

/* 表格行 hover 效果 */
.sftp-table-wrapper :deep(.arco-table-tr:hover .arco-table-td) {
  background: var(--sftp-row-hover);
}

/* 选中行样式 */
.sftp-table-wrapper :deep(.arco-table-tr-checked .arco-table-td) {
  background: var(--sftp-row-selected);
}

.sftp-name {
  display: flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
}

.sftp-name-text {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

/* 内联重命名输入框 */
.sftp-rename-input {
  flex: 1;
  min-width: 60px;
  padding: 1px 5px;
  font-size: 13px;
  font-family: inherit;
  color: var(--color-text-1);
  background: var(--card-bg);
  border: 1px solid rgb(var(--primary-6));
  border-radius: 4px;
  outline: none;
}

.sftp-icon {
  font-size: 15px;
  flex-shrink: 0;
}

.sftp-empty {
  padding: 24px;
  text-align: center;
  color: var(--color-text-3);
}

/* 美化滚动条 */
.sftp-table-wrapper :deep(.arco-table-body)::-webkit-scrollbar {
  width: 6px;
}

.sftp-table-wrapper :deep(.arco-table-body)::-webkit-scrollbar-track {
  background: transparent;
}

.sftp-table-wrapper :deep(.arco-table-body)::-webkit-scrollbar-thumb {
  background: rgba(0, 0, 0, 0.15);
  border-radius: 3px;
}

.sftp-table-wrapper :deep(.arco-table-body)::-webkit-scrollbar-thumb:hover {
  background: rgba(0, 0, 0, 0.25);
}
</style>
