<script setup lang="ts">
import { ref, onMounted, onUnmounted } from 'vue'
import { useI18n } from 'vue-i18n'
import { getVersion } from '@tauri-apps/api/app'
import { Search, Plus, PanelRight, SquareTerminal } from '@lucide/vue'
import { Button, Space, Tag, Tooltip, Modal, Message, Progress } from '@arco-design/web-vue'
import { useTerminal } from '@/composables/useTerminal'
import { useAppStore } from '@/stores/app'
import { paletteShortcutLabel } from '@/utils/platform'
import appMark from '@/assets/lightxterm-mark.png'
import { checkGithubUpdate, downloadUpdatePackage, type GitHubUpdate, onTaskProgress, revealPath, type TaskProgressEvent, type UpdateInstallResult } from '@/api/tauri'

// 使用全局作用域获取 locale
const { t } = useI18n({ useScope: 'global' })
const store = useAppStore()
const { openLocalTerminal } = useTerminal()

const currentVersion = ref(__APP_VERSION__)
const showUpdateModal = ref(false)
const updateInfo = ref<GitHubUpdate | null>(null)
const checkingUpdate = ref(false)
const downloadingUpdate = ref(false)
const updateDownloadProgress = ref({
  percent: 0,
  downloaded: 0,
  total: 0,
  path: '',
})
/** 最近一次下载结果：用于判断能否自动安装 */
const downloadedPackage = ref<UpdateInstallResult | null>(null)
let updateProgressUnlisten: (() => void) | null = null
let currentUpdateTaskId = ''

// 语言/主题/密度设置已统一移入设置面板与命令面板（⌘K）

function openConnectionModal() {
  window.dispatchEvent(new CustomEvent('open-connection-modal', { detail: { tab: 'config' } }))
}

function openCommandPalette() {
  store.showCommandPalette = true
}


const paletteKeys = paletteShortcutLabel()

async function loadAppVersion() {
  try {
    currentVersion.value = await getVersion()
  } catch (err) {
    console.warn('[LightXTerm] Failed to read Tauri app version, using package version.', err)
  }
}

async function checkUpdateManually() {
  await checkUpdate(true)
}

async function checkUpdate(manual = false) {
  if (checkingUpdate.value || downloadingUpdate.value) return
  checkingUpdate.value = true
  try {
    const release = await checkGithubUpdate()
    if (!release) {
      if (manual) Message.success(t('update.upToDate'))
      return
    }
    if (!manual && localStorage.getItem('lightxterm_skip_version') === release.version) return
    if (downloadedPackage.value && release.version !== updateInfo.value?.version) {
      downloadedPackage.value = null
      updateDownloadProgress.value = { percent: 0, downloaded: 0, total: 0, path: '' }
    }
    updateInfo.value = release
    showUpdateModal.value = true
  } catch (error) {
    if (manual) Message.error(t('update.notAvailable'))
    console.warn('[LightXTerm] GitHub update check failed:', error)
  } finally {
    checkingUpdate.value = false
  }
}

// 下载更新
function formatUpdateBytes(bytes: number) {
  if (!bytes) return '--'
  const units = ['B', 'KB', 'MB', 'GB', 'TB']
  let size = bytes
  let unit = 0
  while (size >= 1024 && unit < units.length - 1) {
    size /= 1024
    unit++
  }
  return `${size.toFixed(1)}${units[unit]}`
}

async function downloadUpdate() {
  const release = updateInfo.value
  if (!release?.downloadAvailable || downloadingUpdate.value) return

  downloadingUpdate.value = true
  updateDownloadProgress.value = {
    percent: 0,
    downloaded: 0,
    total: 0,
    path: '',
  }

  try {
    currentUpdateTaskId = `update-${release.version}-${Date.now()}`
    const result = await downloadUpdatePackage(release.version, currentUpdateTaskId)
    updateDownloadProgress.value.path = result.path
    downloadedPackage.value = result

    if (result.launched) {
      Message.success(t('update.downloaded'))
    } else {
      // 包下好了但没法自动装（例如 zip / 未识别类型）——如实告知，别假装已开始安装。
      // 弹窗里还有一块常驻说明 + 「打开所在文件夹」，不依赖这条会消失的提示。
      Message.warning(t('update.downloadedNotInstaller', { name: result.fileName }))
    }
  } catch (error: any) {
    const message = typeof error === 'string' ? error : error?.message
    Message.error(message || t('update.downloadFailed'))
  } finally {
    downloadingUpdate.value = false
  }
}

/** 打开已下载更新包所在文件夹 */
async function openPackageFolder() {
  const path = downloadedPackage.value?.path || updateDownloadProgress.value.path
  if (!path) return
  try {
    await revealPath(path)
  } catch (error: any) {
    Message.error(error?.message || t('common.error'))
  }
}

// 跳过此版本
function skipUpdate() {
  if (updateInfo.value?.version) {
    localStorage.setItem('lightxterm_skip_version', updateInfo.value.version)
  }
  showUpdateModal.value = false
}

let updateTimer: ReturnType<typeof setTimeout> | undefined

onMounted(async () => {
  updateProgressUnlisten = await onTaskProgress((event: TaskProgressEvent) => {
    if (event.kind !== 'update' || event.id !== currentUpdateTaskId) return
    updateDownloadProgress.value = {
      percent: Math.floor(Math.min(100, Math.max(0, event.percent || 0))),
      downloaded: event.transferred || 0,
      total: event.total || 0,
      path: updateDownloadProgress.value.path,
    }
  })
  await loadAppVersion()
  // 启动后延迟检查 GitHub Releases
  updateTimer = setTimeout(() => void checkUpdate(), 2000)
})

onUnmounted(() => {
  clearTimeout(updateTimer)
  if (updateProgressUnlisten) {
    updateProgressUnlisten()
    updateProgressUnlisten = null
  }
})
</script>

<template>
  <header class="topbar">
    <div class="brand">
      <img class="app-mark" :src="appMark" width="24" height="24" alt="" />
      <span class="app-title">{{ t('app.title') }}</span>
      <Tooltip :content="t('topbar.checkUpdate')">
        <button type="button" class="version-text" @click="checkUpdateManually">
          {{ checkingUpdate ? t('update.checking') : `v${currentVersion}` }}
        </button>
      </Tooltip>
    </div>
    
    <Button size="small" type="secondary" class="command-trigger" @click="openCommandPalette">
      <Search :size="14" />
      <span class="command-trigger-label">{{ t('workbench.search') }}</span>
      <kbd class="command-trigger-key">{{ paletteKeys }}</kbd>
    </Button>
    <Space :size="10">
      <Button v-if="!store.activeSession?.local" size="small" class="layout-toggle" :aria-pressed="store.showContextDock"
        :aria-label="t('topbar.contextDock')" :title="t('topbar.contextDock')" @click="store.toggleContextDock()">
        <PanelRight :size="16" />
      </Button>
      <Button size="small" :aria-label="t('terminal.local')" @click="openLocalTerminal">
        <template #icon><SquareTerminal :size="16" /></template>{{ t('terminal.local') }}
      </Button>
      <Button type="primary" size="small" @click="openConnectionModal">
        <template #icon><Plus :size="14" /></template>{{ t('workbench.new') }}
      </Button>
    </Space>
  </header>
  
  <!-- 更新弹窗 -->
  <Modal
    v-model:visible="showUpdateModal"
    :title="t('update.title')"
    :footer="false"
    :width="400"
    :closable="!downloadingUpdate"
    :mask-closable="!downloadingUpdate"
  >
    <div class="update-content" v-if="updateInfo">
      <div class="update-versions">
        <div class="version-item">
          <span class="label">{{ t('update.current') }}</span>
          <Tag>v{{ currentVersion }}</Tag>
        </div>
        <div class="version-item">
          <span class="label">{{ t('update.new') }}</span>
          <Tag color="green">v{{ updateInfo.version }}</Tag>
        </div>
      </div>
      
      <div v-if="updateInfo.changelog" class="update-changelog">
        <pre>{{ updateInfo.changelog }}</pre>
      </div>

      <div v-if="downloadingUpdate || updateDownloadProgress.percent > 0" class="update-download-progress">
        <Progress :percent="updateDownloadProgress.percent / 100" size="small" />
        <div class="update-download-meta">
          <span>{{ updateDownloadProgress.percent }}%</span>
          <span>
            {{ formatUpdateBytes(updateDownloadProgress.downloaded) }} /
            {{ formatUpdateBytes(updateDownloadProgress.total) }}
          </span>
        </div>
      </div>

      <!-- 包已下好但无法自动安装：给出明确说明和出口 -->
      <div v-if="downloadedPackage && !downloadedPackage.launched" class="update-manual">
        <div class="update-manual-title">
          {{ t('update.downloadedNotInstaller', { name: downloadedPackage.fileName }) }}
        </div>
        <div class="update-manual-path">
          <code>{{ downloadedPackage.path }}</code>
          <Button size="mini" @click="openPackageFolder">{{ t('update.revealFolder') }}</Button>
        </div>
      </div>

      <p v-if="!updateInfo.downloadAvailable">{{ t('update.noInstaller') }}</p>
      <div class="update-actions">
        <Button v-if="updateInfo.downloadAvailable" type="primary" :loading="downloadingUpdate" @click="downloadUpdate">
          {{ downloadingUpdate ? t('update.downloading') : t('update.download') }}
        </Button>
        <Button
          v-if="downloadedPackage && !downloadedPackage.launched"
          :disabled="downloadingUpdate"
          @click="openPackageFolder"
        >
          {{ t('update.revealFolder') }}
        </Button>
        <Button :disabled="downloadingUpdate" @click="skipUpdate">
          {{ t('update.skip') }}
        </Button>
      </div>
    </div>
  </Modal>
</template>

<style scoped>
.layout-toggle.arco-btn {
  padding-inline: 8px;
  color: var(--color-text-2);
  background: transparent;
}

.layout-toggle[aria-pressed="true"] {
  background: rgba(var(--primary-6), 0.1);
  color: rgb(var(--primary-6));
}

.layout-toggle.arco-btn:hover {
  background: var(--color-fill-2);
}

.topbar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  position: relative;
  padding: 8px 14px;
  background: var(--topbar-bg);
  backdrop-filter: blur(20px);
  border-bottom: 1px solid var(--app-border);
}

.brand {
  display: flex;
  align-items: center;
  gap: 8px;
  min-width: 0;
}

.app-mark {
  display: block;
  flex-shrink: 0;
}

.app-title {
  font-weight: 600;
  font-size: 15px;
  letter-spacing: -0.01em;
  color: var(--color-text-1);
  white-space: nowrap;
}

/* 版本号是次要元信息：弱化处理，不再用高饱和 Tag 抢主操作焦点 */
.version-text {
  border: none;
  background: transparent;
  padding: 2px 6px;
  border-radius: 5px;
  font-family: inherit;
  font-size: 11px;
  font-variant-numeric: tabular-nums;
  color: var(--color-text-3);
  cursor: pointer;
  white-space: nowrap;
  transition: background 0.15s ease, color 0.15s ease;
}

.version-text:hover {
  background: var(--color-fill-2);
  color: var(--color-text-2);
}

.update-content {
  display: flex;
  flex-direction: column;
  gap: 16px;
}

.update-versions {
  display: flex;
  gap: 24px;
}

.version-item {
  display: flex;
  align-items: center;
  gap: 8px;
}

.version-item .label {
  color: var(--color-text-2);
}

.update-changelog {
  max-height: 200px;
  overflow-y: auto;
  padding: 12px;
  background: rgba(0, 0, 0, 0.02);
  border-radius: 8px;
}

.update-changelog pre {
  margin: 0;
  font-size: 13px;
  white-space: pre-wrap;
}

.update-download-progress {
  display: flex;
  flex-direction: column;
  gap: 6px;
}

.update-download-meta {
  display: flex;
  justify-content: space-between;
  gap: 12px;
  font-size: 12px;
  color: var(--color-text-3);
}

.update-actions {
  display: flex;
  gap: 12px;
  justify-content: flex-end;
}

/* 无法自动安装时的说明块 */
.update-manual {
  display: flex;
  flex-direction: column;
  gap: 6px;
  padding: 10px 12px;
  border-radius: 8px;
  background: rgba(var(--warning-1), 0.5);
  border: 1px solid rgba(var(--warning-6), 0.3);
}

.update-manual-title {
  font-size: 12px;
  line-height: 1.5;
  color: var(--color-text-1);
}

.update-manual-path {
  display: flex;
  align-items: center;
  gap: 8px;
}

.update-manual-path code {
  flex: 1;
  min-width: 0;
  font-family: 'JetBrains Mono', 'Fira Code', monospace;
  font-size: 11px;
  color: var(--color-text-3);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.version-tag {
  cursor: pointer;
  user-select: none;
}/* 命令面板入口：把快捷键做成可发现的按钮 */
.command-trigger {
  position: absolute;
  left: 50%;
  transform: translateX(-50%);
  width: min(36vw, 460px);
  justify-content: flex-start;
  padding-inline: 10px;
  border: 1px solid var(--app-border);
  color: var(--color-text-2);
  display: inline-flex;
  align-items: center;
  gap: 6px;
}

.command-trigger-label {
  font-size: 12px;
}

.command-trigger-key {
  margin-left: auto;
  font-size: 10px;
  line-height: 1;
  padding: 2px 5px;
  border-radius: 4px;
  border: 1px solid var(--color-border-2);
  color: var(--color-text-3);
  font-family: inherit;
  white-space: nowrap;
}

@media (max-width: 1180px) {
  .command-trigger {
    position: static;
    transform: none;
    flex: 1;
    min-width: 0;
    max-width: 300px;
    margin-inline: 16px;
  }
}

@media (max-width: 1040px) {
  .command-trigger-label {
    display: none;
  }
}

.theme-menu-item {
  display: inline-flex;
  align-items: center;
  gap: 8px;
}
</style>
