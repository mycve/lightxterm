<script setup lang="ts">
import { computed, onMounted, onUnmounted, watch, nextTick, ref } from 'vue'
import { useI18n } from 'vue-i18n'
import { Button, Message, Modal } from '@arco-design/web-vue'
import { useAppStore } from '@/stores/app'
import type { Session } from '@/stores/app'
import { useTerminal } from '@/composables/useTerminal'
import { useWorkspaceRestore } from '@/composables/useWorkspaceRestore'
import { requestConnection } from '@/utils/connectionRequest'
import { useSshMcp } from '@/composables/useSshMcp'

const { t } = useI18n()
const store = useAppStore()
const { 
  terminalRef,
  initTerminal,
  findInTerminal,
  clearTerminalSearch,
  focusTerminal,
  mountTerminal,
  destroyTerminal,
  reconnect,
  reconnectingSessions,
  getSessionConfig,
  disconnect,
  adjustTerminalFontSize,
} = useTerminal()

const tabContextMenu = ref({
  visible: false,
  x: 0,
  y: 0,
  session: null as Session | null,
})
const { mcpPending, toggleMcp, copyMcpUrl } = useSshMcp()

const panelRef = ref<HTMLElement>()
const searchInput = ref<HTMLInputElement>()
const searchVisible = ref(false)
const searchText = ref('')
const searchCase = ref(false)
const searchRegex = ref(false)
const searchResult = ref<'empty' | 'match' | 'missing' | 'invalid'>('empty')

function openSearch() {
  if (!store.activeSessionId) return
  searchVisible.value = true
  void nextTick(() => {
    searchInput.value?.focus()
    searchInput.value?.select()
  })
}

function closeSearch(sessionId = store.activeSessionId, focus = true) {
  searchVisible.value = false
  searchResult.value = 'empty'
  if (!sessionId) return
  clearTerminalSearch(sessionId)
  if (focus) focusTerminal(sessionId)
}

function searchTerminal(mode: 'next' | 'previous' | 'incremental') {
  const id = store.activeSessionId
  if (!id || !searchVisible.value) return
  if (!searchText.value) {
    clearTerminalSearch(id)
    searchResult.value = 'empty'
    return
  }
  if (searchRegex.value) {
    try { new RegExp(searchText.value) }
    catch {
      clearTerminalSearch(id)
      searchResult.value = 'invalid'
      return
    }
  }
  searchResult.value = findInTerminal(id, searchText.value, mode, { caseSensitive: searchCase.value, regex: searchRegex.value })
    ? 'match' : 'missing'
}

function handleFindShortcut(event: KeyboardEvent) {
  if (event.key.toLowerCase() !== 'f' || !(event.ctrlKey || event.metaKey) || event.altKey || event.shiftKey) return
  if (!store.activeSessionId || !panelRef.value?.contains(event.target as Node)) return
  event.preventDefault()
  event.stopPropagation()
  openSearch()
}

watch([searchText, searchCase, searchRegex, searchVisible], (_, __, onCleanup) => {
  if (!searchVisible.value) return
  const timer = setTimeout(() => searchTerminal('incremental'), 120)
  onCleanup(() => clearTimeout(timer))
})

// 当前活动会话 ID
const activeKey = computed({
  get: () => store.activeSessionId || '',
  set: (val) => {
    store.activeSessionId = val
  }
})

// 打开连接弹窗（列表：挑一台主机）
function openConnectionModal() {
  window.dispatchEvent(new CustomEvent('open-connection-modal'))
}

// 直接进入新建连接表单
function openNewConnection() {
  window.dispatchEvent(new CustomEvent('open-connection-modal', { detail: { tab: 'config' } }))
}

// —— 上次工作区恢复 ——
const dismissedWorkspace = ref(false)
const {
  restorable, restoreRun, running: restoring, current: restoringItem, completed: restoredCount,
  processed: restoredProcessed, restoreWorkspace, stopRestore, dismissResult,
} = useWorkspaceRestore()
const unfinishedRestoreItems = computed(() => restoreRun.value?.items.filter(item => item.status !== 'connected') ?? [])

// ===== 会话标签拖动重排 =====
// 用 Pointer Events 而不是 HTML5 拖放：Tauri 的 dragDropEnabled 默认会拦截
// webview 内的 HTML5 DnD（且关掉它就没法做「拖文件上传」），自己实现也更方便
// 与单击切换 / 双击重连 / 右键菜单做位移阈值区分。
const DRAG_THRESHOLD_PX = 5

const tabsListRef = ref<HTMLElement | null>(null)
const draggingId = ref<string | null>(null)
/** 拖动过程中的预览顺序（sessionId）；为空表示未在拖动 */
const dragOrder = ref<string[] | null>(null)

let pendingDragId: string | null = null
let pointerStartX = 0
let pointerStartY = 0
/** 刚发生过拖动：抑制随之而来的 click / dblclick */
let suppressTabClick = false

/** 标签渲染顺序：拖动中先用预览顺序，松手后才提交到 store */
const displaySessions = computed<Session[]>(() => {
  const order = dragOrder.value
  if (!order) return store.sessions
  const byId = new Map(store.sessions.map((s) => [s.sessionId, s]))
  const ordered: Session[] = []
  for (const id of order) {
    const session = byId.get(id)
    if (session) ordered.push(session)
  }
  for (const session of store.sessions) {
    if (!order.includes(session.sessionId)) ordered.push(session)
  }
  return ordered
})

function tabElements(): HTMLElement[] {
  return Array.from(tabsListRef.value?.querySelectorAll<HTMLElement>('.tab-item') ?? [])
}

function onTabPointerDown(session: Session, event: PointerEvent) {
  // 仅左键；右键留给上下文菜单
  if (event.button !== 0) return
  suppressTabClick = false
  pendingDragId = session.sessionId
  pointerStartX = event.clientX
  pointerStartY = event.clientY
  window.addEventListener('pointermove', onTabPointerMove)
  window.addEventListener('pointerup', onTabPointerUp)
  window.addEventListener('pointercancel', onTabPointerUp)
}

function onTabPointerMove(event: PointerEvent) {
  if (!pendingDragId) return

  if (!draggingId.value) {
    const dx = event.clientX - pointerStartX
    const dy = event.clientY - pointerStartY
    if (Math.hypot(dx, dy) < DRAG_THRESHOLD_PX) return
    // 超过阈值才进入拖动，避免误触发（否则会影响单击切换/双击重连）
    draggingId.value = pendingDragId
    dragOrder.value = store.sessions.map((s) => s.sessionId)
  }

  updateDragOrder(event.clientX)
}

/** 命中测试时排除被拖动的标签自身，避免它自己参与比较导致来回抖动 */
function updateDragOrder(clientX: number) {
  const dragging = draggingId.value
  const order = dragOrder.value
  if (!dragging || !order) return

  const others = tabElements().filter(
    (el) => el.dataset.sessionId && el.dataset.sessionId !== dragging,
  )

  let slot = others.length
  for (let i = 0; i < others.length; i++) {
    const rect = others[i].getBoundingClientRect()
    if (clientX < rect.left + rect.width / 2) {
      slot = i
      break
    }
  }

  const ids = others.map((el) => el.dataset.sessionId as string)
  const next = [...ids.slice(0, slot), dragging, ...ids.slice(slot)]
  if (next.join('\u0000') !== order.join('\u0000')) {
    dragOrder.value = next
  }
}

function onTabPointerUp() {
  window.removeEventListener('pointermove', onTabPointerMove)
  window.removeEventListener('pointerup', onTabPointerUp)
  window.removeEventListener('pointercancel', onTabPointerUp)
  pendingDragId = null

  if (draggingId.value && dragOrder.value) {
    // 真的拖动过：提交顺序，并抑制随后的 click / dblclick
    suppressTabClick = true
    store.setSessionOrder(dragOrder.value)
  }

  draggingId.value = null
  dragOrder.value = null
}

onUnmounted(() => {
  window.removeEventListener('pointermove', onTabPointerMove)
  window.removeEventListener('pointerup', onTabPointerUp)
  window.removeEventListener('pointercancel', onTabPointerUp)
})

// 切换会话
function handleTabChange(key: string) {
  // 拖动结束后浏览器仍会补发一次 click，这里丢掉它
  if (suppressTabClick) return
  if (key === store.activeSessionId) return
  store.switchSession(key)
  mountTerminal(key)
}

// 关闭会话
async function handleTabClose(session: Session) {
  await closeSessionWithConfirm(session)
}

function isSessionDisconnected(session: Session) {
  return session.status === 'disconnected'
}

function getSessionConnectionText(session: Session) {
  const config = getSessionConfig(session.sessionId)
  if (!config) return session.label
  return `${config.user}@${config.host}:${config.port || 22}`
}

function getSessionTitle(session: Session) {
  const status = reconnectingSessions.has(session.sessionId)
    ? t('terminal.reconnecting')
    : session.status === 'connecting'
    ? t('terminal.connecting')
    : isSessionDisconnected(session) ? t('terminal.disconnected') : t('terminal.connected')
  return `${session.label}\n${getSessionConnectionText(session)}\n${status}`
}

function confirmCloseSessions(sessions: Session[]) {
  const activeSessions = sessions.filter(session => !isSessionDisconnected(session))
  if (activeSessions.length === 0) return Promise.resolve(true)

  return new Promise<boolean>((resolve) => {
    let settled = false
    const done = (value: boolean) => {
      if (settled) return
      settled = true
      resolve(value)
    }

    Modal.confirm({
      title: t('terminal.closeConfirmTitle'),
      content: t('terminal.closeConfirmContent', {
        count: activeSessions.length,
        label: activeSessions[0]?.label || '',
      }),
      okText: t('common.close'),
      cancelText: t('common.cancel'),
      onOk: () => done(true),
      onCancel: () => done(false),
      onClose: () => done(false),
    })
  })
}

async function closeSessionWithConfirm(session: Session) {
  const confirmed = await confirmCloseSessions([session])
  if (confirmed) {
    await disconnect(session.sessionId)
  }
}

async function handleTabDoubleClick(session: Session) {
  // 拖动后不要顺带触发重连
  if (suppressTabClick || session.status === 'connecting' || reconnectingSessions.has(session.sessionId)) return
  if (isSessionDisconnected(session)) {
    await reconnect(session.sessionId)
    return
  }

  const config = getSessionConfig(session.sessionId)
  if (!config) {
    Message.warning(t('message.selectConnection'))
    return
  }

  await requestConnection(config)
}

function openTabContextMenu(session: Session, event: MouseEvent) {
  event.preventDefault()
  event.stopPropagation()
  tabContextMenu.value = {
    visible: true,
    x: event.clientX,
    y: event.clientY,
    session,
  }
}

function hideTabContextMenu() {
  tabContextMenu.value.visible = false
}

async function reconnectContextSession() {
  const session = tabContextMenu.value.session
  hideTabContextMenu()
  if (session) await reconnect(session.sessionId)
}

async function closeContextSession() {
  const session = tabContextMenu.value.session
  hideTabContextMenu()
  if (session) await closeSessionWithConfirm(session)
}

async function closeOtherSessions() {
  const session = tabContextMenu.value.session
  hideTabContextMenu()
  if (!session) return

  const ids = store.sessions
    .filter(item => item.sessionId !== session.sessionId)
    .map(item => item.sessionId)
  const confirmed = await confirmCloseSessions(store.sessions.filter(item => ids.includes(item.sessionId)))
  if (!confirmed) return

  for (const id of ids) {
    await disconnect(id)
  }
  store.activeSessionId = session.sessionId
  mountTerminal(session.sessionId)
}

async function closeSessionsToRight() {
  const session = tabContextMenu.value.session
  hideTabContextMenu()
  if (!session) return

  const index = store.sessions.findIndex(item => item.sessionId === session.sessionId)
  if (index < 0) return
  const ids = store.sessions.slice(index + 1).map(item => item.sessionId)
  const confirmed = await confirmCloseSessions(store.sessions.filter(item => ids.includes(item.sessionId)))
  if (!confirmed) return

  for (const id of ids) {
    await disconnect(id)
  }
}

async function closeDisconnectedSessions() {
  hideTabContextMenu()
  const ids = store.sessions
    .filter(isSessionDisconnected)
    .map(item => item.sessionId)
  for (const id of ids) {
    await disconnect(id)
  }
}

function handleTerminalWheel(event: WheelEvent) {
  if (event.ctrlKey) {
    event.preventDefault()
    event.stopPropagation()
    if (typeof event.stopImmediatePropagation === 'function') {
      event.stopImmediatePropagation()
    }
    if (!store.activeSessionId) return
    adjustTerminalFontSize(event.deltaY < 0 ? 1 : -1, store.activeSessionId)
  }
}

onMounted(() => {
  initTerminal()
  window.addEventListener('keydown', handleFindShortcut, true)
})

onUnmounted(() => {
  window.removeEventListener('keydown', handleFindShortcut, true)
  destroyTerminal()
})

// 监听活动会话变化
watch(() => store.activeSessionId, (newId, oldId) => {
  if (searchVisible.value) closeSearch(oldId, false)
  if (newId && newId !== oldId) {
    nextTick(() => {
      mountTerminal(newId)
    })
  }
})

const sessionActivity = computed(() => {
  const session = store.activeSession
  if (!session) return
  if (reconnectingSessions.has(session.sessionId)) return 'reconnecting'
  if (session.status === 'connecting' || session.status === 'disconnected') return session.status
})
</script>

<template>
  <div ref="panelRef" class="terminal-panel" @click="hideTabContextMenu">
    <!-- 会话标签页 -->
    <div v-if="store.sessions.length > 0" class="session-tabs">
      <div class="tabs-header">
        <div ref="tabsListRef" class="tabs-list" :class="{ 'is-reordering': !!draggingId }">
          <div
            v-for="session in displaySessions"
            :key="session.sessionId"
            class="tab-item"
            :class="{
              active: session.sessionId === activeKey,
              disconnected: isSessionDisconnected(session),
              connecting: session.status === 'connecting' || reconnectingSessions.has(session.sessionId),
              'is-dragging': session.sessionId === draggingId,
            }"
            :data-session-id="session.sessionId"
            @pointerdown="onTabPointerDown(session, $event)"
            @click="handleTabChange(session.sessionId)"
            @dblclick="handleTabDoubleClick(session)"
            @contextmenu="openTabContextMenu(session, $event)"
            :title="getSessionTitle(session)"
          >
            <span class="tab-indicator"></span>
            <span class="tab-icon">💻</span>
            <span class="tab-title">{{ session.label }}</span>
            <button 
              class="tab-close" 
              @pointerdown.stop
              @click.stop="handleTabClose(session)"
              @dblclick.stop
              :title="t('common.close')"
            >
              ✕
            </button>
          </div>
        </div>
        <button class="tab-add" @click="openConnectionModal" :title="t('connection.addNew')">
          +
        </button>
        <button type="button" class="tab-add" :title="t('terminal.search')" :aria-label="t('terminal.search')" @click="openSearch">⌕</button>
      </div>
    </div>

    <div v-if="restoreRun" class="workspace-result">
      <div class="workspace-result-row">
        <div role="status" class="workspace-result-status">
          <span v-if="restoring">
            {{ t(restoreRun.stopping ? 'workspace.stopping' : 'workspace.progress', {
              done: restoredProcessed,
              total: restoreRun.items.length,
              label: restoringItem?.entry.label || '',
            }) }}
          </span>
          <span v-else>{{ t('workspace.result', { done: restoredCount, total: restoreRun.items.length }) }}</span>
          <progress
            v-if="restoring"
            :aria-label="t('workspace.restoreTitle')"
            :value="restoredProcessed"
            :max="restoreRun.items.length"
          />
        </div>
        <button
          v-if="restoring"
          type="button"
          class="workspace-ghost-btn"
          :disabled="restoreRun.stopping"
          @click="stopRestore"
        >{{ t('workspace.stop') }}</button>
        <template v-else>
          <button v-if="restorable.length" type="button" class="workspace-ghost-btn" @click="restoreWorkspace">
            {{ t('workspace.retry') }}
          </button>
          <button type="button" class="workspace-ghost-btn" @click="dismissResult">{{ t('common.close') }}</button>
        </template>
      </div>
      <details v-if="!restoring && unfinishedRestoreItems.length">
        <summary>{{ t('workspace.remaining', { count: unfinishedRestoreItems.length }) }}</summary>
        <ul>
          <li v-for="item in unfinishedRestoreItems" :key="`${item.entry.configId}:${item.entry.label}`">
            <strong>{{ item.entry.label }}</strong>
            <span>{{ item.error || (item.status === 'busy' ? t('terminal.connecting')
              : item.status === 'cancelled' ? t('connection.fingerprintRejected')
              : item.status === 'failed' ? t('message.connectFailed') : t('workspace.notStarted')) }}</span>
          </li>
        </ul>
      </details>
    </div>

    <div v-if="sessionActivity && store.activeSession" class="session-notice" role="status">
      <span v-if="sessionActivity === 'disconnected'">{{ t('terminal.disconnected') }}</span>
      <span v-else-if="sessionActivity === 'reconnecting'">{{ t('terminal.reconnecting') }}</span>
      <span v-else>{{ t('terminal.connecting') }}</span>
      <button
        v-if="sessionActivity === 'disconnected'"
        type="button"
        class="workspace-ghost-btn"
        @click="reconnect(store.activeSession.sessionId)"
      >{{ t('terminal.reconnect') }}</button>
    </div>
    
    <!-- 终端容器 -->
    <div class="terminal-body">
      <div v-if="store.sessions.length === 0" class="terminal-empty">
        <div class="terminal-empty-inner">
          <svg class="terminal-empty-icon" viewBox="0 0 48 48" width="44" height="44" fill="none" aria-hidden="true">
            <rect x="4.5" y="9" width="39" height="30" rx="5" stroke="currentColor" stroke-width="2" />
            <path
              d="M13.5 19.5 18.5 24.5 13.5 29.5"
              stroke="currentColor"
              stroke-width="2"
              stroke-linecap="round"
              stroke-linejoin="round"
            />
            <path d="M23.5 30h11" stroke="currentColor" stroke-width="2" stroke-linecap="round" />
          </svg>
          <div class="terminal-empty-title">{{ t('terminal.notConnected') }}</div>

          <!-- 上次工作区：显式恢复，绝不自动重连 -->
          <div v-if="!restoreRun && restorable.length > 0 && !dismissedWorkspace" class="workspace-restore">
            <div class="workspace-restore-title">{{ t('workspace.restoreTitle') }}</div>
            <div class="workspace-restore-hint">
              {{ t('workspace.restoreHint', { count: restorable.length }) }}
            </div>
            <ul class="workspace-restore-list">
              <li v-for="entry in restorable" :key="`${entry.configId}:${entry.label}`">{{ entry.label }}</li>
            </ul>
            <div class="workspace-restore-actions">
              <Button type="primary" size="small" @click="restoreWorkspace">
                {{ t('workspace.restore') }}
              </Button>
              <!-- 深色终端上的次要操作：不用 Arco 默认按钮，避免浅色主题下深底深字 -->
              <button
                type="button"
                class="workspace-ghost-btn"
                @click="dismissedWorkspace = true"
              >
                {{ t('workspace.dismiss') }}
              </button>
            </div>
          </div>

          <template v-else>
            <Button v-if="store.connections.length" type="primary" @click="openConnectionModal">
              {{ t('connection.list') }}
            </Button>
            <Button v-else type="primary" @click="openNewConnection">
              {{ t('connection.addNew') }}
            </Button>
          </template>
        </div>
      </div>
      <div
        v-show="store.sessions.length > 0"
        ref="terminalRef"
        class="terminal-output"
        @wheel.capture="handleTerminalWheel"
      ></div>
      <div v-if="searchVisible" class="terminal-find" role="search" @keydown.esc.stop.prevent="closeSearch()">
        <input
          ref="searchInput"
          v-model="searchText"
          type="search"
          :placeholder="t('terminal.search')"
          :aria-label="t('terminal.search')"
          spellcheck="false"
          maxlength="256"
          @keydown.enter.stop.prevent="searchTerminal($event.shiftKey ? 'previous' : 'next')"
        />
        <button type="button" :aria-label="t('terminal.searchCase')" :title="t('terminal.searchCase')" :aria-pressed="searchCase" @click="searchCase = !searchCase">Aa</button>
        <button type="button" :aria-label="t('terminal.searchRegex')" :title="t('terminal.searchRegex')" :aria-pressed="searchRegex" @click="searchRegex = !searchRegex">.*</button>
        <button type="button" :aria-label="t('terminal.searchPrevious')" :title="t('terminal.searchPrevious')" @click="searchTerminal('previous')">↑</button>
        <button type="button" :aria-label="t('terminal.searchNext')" :title="t('terminal.searchNext')" @click="searchTerminal('next')">↓</button>
        <button type="button" :aria-label="t('common.close')" @click="closeSearch()">×</button>
        <span v-if="searchResult === 'missing' || searchResult === 'invalid'" class="terminal-find-status" role="status">
          {{ searchResult === 'missing' ? t('terminal.searchMissing') : t('terminal.searchInvalid') }}
        </span>
      </div>
    </div>

    <div
      v-if="tabContextMenu.visible"
      class="tab-context-menu"
      :style="{ left: `${tabContextMenu.x}px`, top: `${tabContextMenu.y}px` }"
      @click.stop
    >
      <button
        type="button"
        :disabled="!tabContextMenu.session || tabContextMenu.session.status === 'connecting' || reconnectingSessions.has(tabContextMenu.session.sessionId)"
        @click="reconnectContextSession"
      >{{ t('terminal.reconnect') }}</button>
      <button
        type="button"
        :disabled="!tabContextMenu.session || (!tabContextMenu.session.mcpUrl && tabContextMenu.session.status !== 'connected') || mcpPending.has(tabContextMenu.session.mcpTabId ?? tabContextMenu.session.sessionId)"
        @click="hideTabContextMenu(); toggleMcp(tabContextMenu.session)"
      >{{ t(tabContextMenu.session?.mcpUrl ? 'terminal.stopMcp' : 'terminal.startMcp') }}</button>
      <button v-if="tabContextMenu.session?.mcpUrl" type="button" @click="hideTabContextMenu(); copyMcpUrl(tabContextMenu.session)">
        {{ t('terminal.copyMcpUrl') }}
      </button>
      <button type="button" @click="closeContextSession">{{ t('common.close') }}</button>
      <button type="button" @click="closeOtherSessions">{{ t('terminal.closeOthers') }}</button>
      <button type="button" @click="closeSessionsToRight">{{ t('terminal.closeRight') }}</button>
      <button type="button" @click="closeDisconnectedSessions">{{ t('terminal.closeDisconnected') }}</button>
    </div>
  </div>
</template>

<style scoped>
.terminal-find {
  position: absolute;
  z-index: 2;
  inset: 8px 15px auto auto;
  max-width: calc(100% - 30px);
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 4px;
  padding: 5px;
  border: 1px solid var(--app-border);
  border-radius: 6px;
  background: var(--panel-bg);
  color: var(--color-text-1);
}

.terminal-find input {
  width: 175px;
  padding: 4px 6px;
  border: 1px solid var(--app-border);
  border-radius: 4px;
  background: transparent;
  color: inherit;
}

.terminal-find button {
  padding: 4px 6px;
  border: 0;
  border-radius: 4px;
  background: transparent;
  color: inherit;
  cursor: pointer;
}

.terminal-find button:hover,
.terminal-find button[aria-pressed='true'] { background: var(--color-fill-2); }
.terminal-find-status { flex: 0 0 100%; padding: 0 6px 3px; color: var(--color-text-2); font-size: 12px; }

.terminal-panel {
  display: flex;
  flex-direction: column;
  height: 100%;
}

.session-tabs {
  flex-shrink: 0;
  background: var(--terminal-tab-bg);
  border-radius: 8px 8px 0 0;
  padding: var(--density-pad-y) 6px 0;
}

.tabs-header {
  display: flex;
  align-items: center;
  gap: 8px;
}

.tabs-list {
  display: flex;
  gap: 4px;
  flex: 1;
  overflow-x: auto;
  padding-bottom: 5px;
}

.tabs-list::-webkit-scrollbar {
  height: 3px;
}

.tabs-list::-webkit-scrollbar-thumb {
  background: rgba(255, 255, 255, 0.2);
  border-radius: 3px;
}

.tab-item {
  display: flex;
  align-items: center;
  gap: 6px;
  padding: calc(var(--density-pad-y) + 1px) 10px;
  background: rgba(255, 255, 255, 0.05);
  border-radius: 8px 8px 0 0;
  cursor: pointer;
  transition: background 0.15s ease, box-shadow 0.15s ease, opacity 0.15s ease;
  position: relative;
  min-width: 100px;
  max-width: 200px;
  /* 避免拖动时选中标签文字 */
  user-select: none;
}

/* 拖动中：抬起感 */
.tab-item.is-dragging {
  opacity: 0.9;
  background: rgba(255, 255, 255, 0.14);
  box-shadow: 0 6px 18px rgba(0, 0, 0, 0.4);
  z-index: 2;
}

.tabs-list.is-reordering {
  cursor: grabbing;
}

.tab-item:hover {
  background: rgba(255, 255, 255, 0.1);
}

.tab-item.active {
  background: var(--terminal-tab-active);
}

.tab-item.disconnected {
  opacity: 0.72;
}

.tab-item.active::after {
  content: '';
  position: absolute;
  bottom: 0;
  left: 0;
  right: 0;
  height: 2px;
  background: var(--terminal-accent);
  border-radius: 2px 2px 0 0;
}

.tab-indicator {
  width: 8px;
  height: 8px;
  border-radius: 50%;
  background: #4ade80;
  box-shadow: 0 0 6px rgba(74, 222, 128, 0.5);
  flex-shrink: 0;
}

.tab-item.disconnected .tab-indicator {
  background: #f87171;
  box-shadow: 0 0 6px rgba(248, 113, 113, 0.45);
}

.tab-item.connecting .tab-indicator {
  background: #fbbf24;
  box-shadow: 0 0 6px rgba(251, 191, 36, 0.45);
}

.session-notice {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  padding: 6px 12px;
  background: var(--terminal-tab-bg);
  color: var(--terminal-fg);
  font-size: 12px;
}

.tab-icon {
  font-size: 14px;
  flex-shrink: 0;
}

.tab-title {
  color: rgba(255, 255, 255, 0.7);
  font-size: 13px;
  font-weight: 500;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
  flex: 1;
}

.tab-item.active .tab-title {
  color: #fff;
}

.tab-close {
  width: 18px;
  height: 18px;
  border: none;
  background: transparent;
  color: rgba(255, 255, 255, 0.4);
  cursor: pointer;
  border-radius: 4px;
  display: flex;
  align-items: center;
  justify-content: center;
  font-size: 10px;
  flex-shrink: 0;
  opacity: 0;
  transition: all 0.15s ease;
}

.tab-item:hover .tab-close {
  opacity: 1;
}

.tab-close:hover {
  background: rgba(255, 100, 100, 0.3);
  color: #ff6b6b;
}

.tab-add {
  width: 28px;
  height: 28px;
  border: 1px dashed rgba(255, 255, 255, 0.2);
  background: transparent;
  color: rgba(255, 255, 255, 0.5);
  cursor: pointer;
  border-radius: 6px;
  font-size: 16px;
  display: flex;
  align-items: center;
  justify-content: center;
  transition: all 0.2s ease;
  flex-shrink: 0;
  margin-bottom: 8px;
}

.tab-add:hover {
  border-color: rgba(79, 172, 254, 0.5);
  background: rgba(79, 172, 254, 0.1);
  color: var(--terminal-accent);
}

.terminal-body {
  flex: 1;
  min-height: 0;
  position: relative;
  background: var(--terminal-bg);
  border-radius: 0 0 8px 8px;
}

/* 上次工作区恢复卡片 */
.workspace-result {
  flex-shrink: 0;
  padding: 6px 12px;
  background: var(--terminal-tab-bg);
  color: var(--terminal-fg);
  font-size: 12px;
}

.workspace-result-row {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 6px 8px;
}

.workspace-result-status {
  display: flex;
  flex: 1 1 160px;
  align-items: center;
  flex-wrap: wrap;
  gap: 4px 10px;
  overflow-wrap: anywhere;
}

.workspace-result progress {
  width: 80px;
  height: 6px;
  accent-color: var(--terminal-accent);
}

.workspace-result details {
  margin-top: 4px;
}

.workspace-result summary {
  width: fit-content;
  cursor: pointer;
}

.workspace-result ul {
  max-height: 96px;
  overflow-y: auto;
  margin: 4px 0 0;
  padding-left: 20px;
}

.workspace-result li {
  padding: 2px 0;
  overflow-wrap: anywhere;
}

.workspace-result li span {
  margin-inline-start: 8px;
  opacity: 0.75;
}

.workspace-restore {
  width: 100%;
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 6px;
  padding: 14px 16px;
  border-radius: 10px;
  /* 深色终端上给卡片一个可辨识的表面 */
  background: rgba(255, 255, 255, 0.05);
  border: 1px solid rgba(255, 255, 255, 0.1);
}

.workspace-restore-title {
  font-size: 13px;
  font-weight: 600;
  color: var(--terminal-fg);
}

.workspace-restore-hint {
  font-size: 12px;
  color: var(--terminal-fg);
  opacity: 0.6;
}

.workspace-restore-list {
  list-style: none;
  margin: 2px 0 4px;
  padding: 0;
  max-height: 96px;
  overflow-y: auto;
  width: 100%;
  text-align: center;
}

.workspace-restore-list li {
  font-size: 12px;
  color: var(--terminal-fg);
  opacity: 0.85;
  padding: 1px 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.workspace-restore-actions {
  display: flex;
  align-items: center;
  gap: 8px;
  margin-top: 2px;
}

/* 深色面上的次要按钮（显式配色，不跟随主题语义色） */
.workspace-ghost-btn {
  font-family: inherit;
  font-size: 12px;
  padding: 5px 12px;
  border-radius: 6px;
  border: 1px solid rgba(255, 255, 255, 0.18);
  background: transparent;
  color: var(--terminal-fg);
  opacity: 0.8;
  cursor: pointer;
  transition: background 0.15s ease, opacity 0.15s ease;
}

.workspace-ghost-btn:hover:not(:disabled) {
  background: rgba(255, 255, 255, 0.08);
  opacity: 1;
}

.workspace-ghost-btn:disabled {
  opacity: 0.4;
  cursor: not-allowed;
}

.terminal-output {
  position: absolute;
  top: 0;
  left: 0;
  right: 0;
  bottom: 0;
  overflow: hidden; /* 确保滚动条固定在 xterm-viewport 内 */
}

/* xterm.js 滚动条：固定显示 */
.terminal-output :deep(.xterm-viewport) {
  overflow-y: scroll !important;
  overflow-x: hidden;
}

.terminal-output :deep(.xterm-viewport::-webkit-scrollbar) {
  width: 10px;
  background: transparent;
}

.terminal-output :deep(.xterm-viewport::-webkit-scrollbar-track) {
  background: rgba(255, 255, 255, 0.05);
  border-radius: 5px;
  margin: 4px 0;
}

.terminal-output :deep(.xterm-viewport::-webkit-scrollbar-thumb) {
  background: rgba(255, 255, 255, 0.2);
  border-radius: 5px;
  border: 2px solid transparent;
  background-clip: padding-box;
}

.terminal-output :deep(.xterm-viewport::-webkit-scrollbar-thumb:hover) {
  background: rgba(255, 255, 255, 0.35);
  border: 2px solid transparent;
  background-clip: padding-box;
}

.terminal-output :deep(.xterm-viewport::-webkit-scrollbar-thumb:active) {
  background: rgba(255, 255, 255, 0.5);
  border: 2px solid transparent;
  background-clip: padding-box;
}

.terminal-empty {
  display: flex;
  align-items: center;
  justify-content: center;
  height: 100%;
  /* 与终端同底色：终端面永远是深色，不能再叠一层浅色底 */
  background: var(--terminal-bg);
  border-radius: 0 0 8px 8px;
  padding: 24px;
  overflow: auto;
}

/* 空态内容统一由这里居中：不依赖 Arco Empty 的 text-align（它不居中块级子元素） */
.terminal-empty-inner {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 12px;
  width: 100%;
  max-width: 340px;
}

.terminal-empty-icon {
  color: var(--terminal-fg);
  opacity: 0.32;
}

.terminal-empty-title {
  font-size: 13px;
  color: var(--terminal-fg);
  opacity: 0.75;
}

.tab-context-menu {
  position: fixed;
  z-index: 3000;
  min-width: 132px;
  padding: 4px;
  background: var(--card-bg);
  border: 1px solid var(--color-border-2);
  border-radius: 8px;
  box-shadow: 0 8px 24px rgba(0, 0, 0, 0.14);
}

.tab-context-menu button {
  width: 100%;
  border: 0;
  background: transparent;
  border-radius: 6px;
  padding: 7px 10px;
  text-align: left;
  font-size: 13px;
  color: var(--color-text-1);
  cursor: pointer;
}

.tab-context-menu button:hover:not(:disabled) {
  background: var(--color-fill-2);
}

.tab-context-menu button:disabled {
  opacity: 0.45;
  cursor: default;
}
</style>
