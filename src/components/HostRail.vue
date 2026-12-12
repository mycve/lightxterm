<script setup lang="ts">
import { Plus, ArrowDownToLine, ChevronDown, ChevronRight, Star } from '@lucide/vue'
import SnippetList from './SnippetList.vue'
import { computed, ref } from 'vue'
import { useI18n } from 'vue-i18n'
import { Message, Modal } from '@arco-design/web-vue'
import { useAppStore, type ConnectionConfig } from '@/stores/app'
import { pendingConnections, requestConnection } from '@/utils/connectionRequest'

const { t } = useI18n()
const store = useAppStore()

const search = ref('')
const collapsed = ref(new Set<string>())
const contextMenu = ref({
  visible: false,
  x: 0,
  y: 0,
  record: null as ConnectionConfig | null,
})

const filteredHosts = computed(() => {
  const q = search.value.trim().toLowerCase()
  let source = store.connections
  if (store.railMode === 'favorites') source = source.filter(host => host.favorite)
  if (store.railMode === 'recent') source = source.filter(host => host.lastUsed).sort((a, b) => b.lastUsed! - a.lastUsed!)
  if (!q) return source
  const terms = q.split(/\s+/)
  return source.filter((conn) => {
    const haystack = `${conn.name} ${conn.host} ${conn.user} ${conn.port} ${conn.note ?? ''} ${conn.group ?? ''}`.toLowerCase()
    return terms.every((term) => haystack.includes(term))
  })
})

let moving: { id: string; startY: number; pointerId: number } | null = null
const dropTarget = ref<string>()
let suppressClick = false

function startMove(event: PointerEvent, conn: ConnectionConfig) {
  suppressClick = false
  if (event.button !== 0 || store.railMode !== 'hosts') return
  moving = { id: conn.id, startY: event.clientY, pointerId: event.pointerId }
  const row = event.currentTarget as HTMLElement
  row.setPointerCapture(event.pointerId)
}

function trackMove(event: PointerEvent) {
  if (!moving || moving.pointerId !== event.pointerId) return
  if (!suppressClick && Math.abs(event.clientY - moving.startY) < 5) return
  suppressClick = true
  const row = document.elementFromPoint(event.clientX, event.clientY)?.closest<HTMLElement>('[data-host]')
  dropTarget.value = row?.dataset.host
}

function cancelMove() {
  moving = null
  dropTarget.value = undefined
  suppressClick = false
}

function finishMove(event: PointerEvent) {
  if (!moving || moving.pointerId !== event.pointerId) return
  const source = store.connections.find(item => item.id === moving?.id)
  const target = store.connections.find(item => item.id === dropTarget.value)
  moving = null
  dropTarget.value = undefined
  if (!target) return
  if (!source || source === target) return
  source.group = target.group
  store.connections.splice(store.connections.indexOf(source), 1)
  store.connections.splice(store.connections.indexOf(target), 0, source)
  store.saveToStorage()
}

function startResize(event: PointerEvent) {
  const handle = event.currentTarget as HTMLElement
  handle.setPointerCapture(event.pointerId)
}

function resize(event: PointerEvent) {
  const handle = event.currentTarget as HTMLElement
  if (!handle.hasPointerCapture(event.pointerId)) return
  const left = handle.parentElement!.getBoundingClientRect().left
  store.railWidth = Math.min(360, Math.max(184, event.clientX - left))
}

function toggleFavorite() {
  const host = contextMenu.value.record
  if (host) host.favorite = !host.favorite
  store.saveToStorage()
  hideContextMenu()
}

function cloneHost() {
  const connectionId = contextMenu.value.record?.id
  hideContextMenu()
  window.dispatchEvent(new CustomEvent('open-connection-modal', { detail: { connectionId, duplicate: true } }))
}

const hasGroups = computed(() => store.railMode === 'hosts' && store.connections.some(item => item.group))
const hostGroups = computed(() => {
  const groups = new Map<string, ConnectionConfig[]>()
  for (const host of filteredHosts.value) {
    const parts = hasGroups.value ? host.group?.split('/').filter(Boolean) ?? [] : []
    let path = ''
    for (const part of parts) {
      path = path ? path + '/' + part : part
      if (!groups.has(path)) groups.set(path, [])
    }
    if (!groups.has(path)) groups.set(path, [])
    groups.get(path)!.push(host)
  }
  return [...groups.keys()].sort((a, b) => a.localeCompare(b)).flatMap(group => {
    const parts = group.split('/')
    if (parts.some((_, index) => index && !isExpanded(parts.slice(0, index).join('/')))) return []
    return [{ group, hosts: groups.get(group)!, title: parts[parts.length - 1], depth: parts.length - 1 }]
  })
})

function isExpanded(group: string) {
  return !!search.value.trim() || !collapsed.value.has(group)
}

function toggleGroup(group: string) {
  if (isExpanded(group)) collapsed.value.add(group)
  else collapsed.value.delete(group)
}

// 每个主机当前打开的会话数
function sessionCount(configId: string): number {
  return store.sessions.filter((s) => s.configId === configId).length
}

function connect(conn: ConnectionConfig) {
  if (!suppressClick) void requestConnection(conn)
  suppressClick = false
}

function edit(conn: ConnectionConfig) {
  window.dispatchEvent(
    new CustomEvent('open-connection-modal', {
      detail: { tab: 'config', connectionId: conn.id },
    }),
  )
}

function addConnection() {
  window.dispatchEvent(new CustomEvent('open-connection-modal', { detail: { tab: 'config' } }))
}

function confirmDelete(conn: ConnectionConfig) {
  Modal.confirm({
    title: t('common.confirm'),
    content: t('connection.confirmDelete', { name: conn.name || conn.host }),
    okText: t('common.delete'),
    cancelText: t('common.cancel'),
    onOk: () => {
      store.deleteConnection(conn.id)
      Message.success(t('message.configDeleted'))
    },
  })
}

function openContextMenu(conn: ConnectionConfig, event: MouseEvent) {
  event.preventDefault()
  event.stopPropagation()
  contextMenu.value = { visible: true, x: event.clientX, y: event.clientY, record: conn }
}

function hideContextMenu() {
  contextMenu.value.visible = false
}

function handleContextConnect() {
  const conn = contextMenu.value.record
  hideContextMenu()
  if (conn) connect(conn)
}

function handleContextEdit() {
  const conn = contextMenu.value.record
  hideContextMenu()
  if (conn) edit(conn)
}

function handleContextDelete() {
  const conn = contextMenu.value.record
  hideContextMenu()
  if (conn) confirmDelete(conn)
}
</script>

<template>
  <aside class="host-rail" :style="{width: store.railWidth + 'px'}" @click="hideContextMenu">
    <div class="rail-header">
      <span class="rail-title">{{ t('workbench.' + store.railMode) }}</span>
      <div v-if="store.railMode !== 'snippets'" class="rail-header-actions">
        <button
          class="rail-add"
          type="button"
          :title="t('sshImport.title')"
          @click="store.showSshImport = true"
        >
          <ArrowDownToLine :size="15" />
        </button>
        <button class="rail-add" type="button" :title="t('hostRail.new')" @click="addConnection"><Plus :size="16" /></button>
      </div>
    </div>

    <div class="rail-resizer" @pointerdown="startResize" @pointermove="resize" @lostpointercapture="store.saveToStorage()"></div>
    <SnippetList v-if="store.railMode === 'snippets'" />
    <template v-else>
    <div class="rail-search">
      <input
        v-model="search"
        class="rail-search-input"
        type="text"
        spellcheck="false"
        :placeholder="t('hostRail.search')"
      />
    </div>

    <div class="rail-list">
      <template v-for="{group, hosts, depth, title} in hostGroups" :key="group">
        <button
          v-if="hasGroups"
          type="button"
          class="rail-group"
          :style="{paddingLeft: 6 + depth * 12 + 'px'}"
          :aria-expanded="isExpanded(group)"
          :disabled="!!search.trim()"
          @click="toggleGroup(group)"
        >
          <component :is="isExpanded(group) ? ChevronDown : ChevronRight" :size="13" />
          <span class="rail-group-name">{{ title || t('hostRail.ungrouped') }}</span>
          <span class="rail-group-count">{{ hosts.length }}</span>
        </button>
        <template v-if="isExpanded(group)">
      <button
        v-for="conn in hosts"
        :key="conn.id"
        type="button"
        class="rail-host"
        :data-host="conn.id"
        @pointerdown="startMove($event, conn)"
        @pointermove="trackMove"
        @pointerup="finishMove"
        @pointercancel="cancelMove"
        :class="{ 'drop-target': dropTarget === conn.id, 'is-open': store.activeSession?.configId === conn.id, 'is-connecting': pendingConnections.has(conn.id) }"
        :aria-busy="pendingConnections.has(conn.id)"
        :disabled="pendingConnections.has(conn.id)"
        :title="`${conn.user}@${conn.host}:${conn.port}`"
        @click="connect(conn)"
        @contextmenu="openContextMenu(conn, $event)"
      >
        <span class="rail-host-name">
          <span class="rail-status" :class="{ 'is-open': sessionCount(conn.id) > 0 }"></span>
          <Star v-if="conn.favorite" :size="12" fill="currentColor" class="favorite" />
          <span class="rail-host-label">{{ conn.name || conn.host }}</span>
        </span>
        <span class="rail-host-meta">
          <span class="rail-host-addr">
            {{ pendingConnections.has(conn.id) ? t('terminal.connecting') : `${conn.user}@${conn.host}` }}
          </span>
          <span v-if="sessionCount(conn.id) > 1" class="rail-host-count">{{ sessionCount(conn.id) }}</span>
        </span>
      </button>
        </template>
      </template>

      <div v-if="filteredHosts.length === 0" class="rail-empty">
        {{ store.connections.length === 0 ? t('hostRail.empty') : t('hostRail.noMatch') }}
      </div>
    </div>

    </template>
    <div v-if="contextMenu.visible" class="rail-context" :style="{ left: `${contextMenu.x}px`, top: `${contextMenu.y}px` }" @click.stop>
      <button type="button" @click="handleContextConnect">{{ t('common.connect') }}</button>
      <button type="button" @click="toggleFavorite">{{ t(contextMenu.record?.favorite ? 'workbench.unstar' : 'workbench.star') }}</button>
      <button type="button" @click="cloneHost">{{ t('workbench.clone') }}</button>
      <button type="button" @click="handleContextEdit">{{ t('common.edit') }}</button>
      <div class="rail-context-sep"></div>
      <button type="button" class="danger" @click="handleContextDelete">{{ t('common.delete') }}</button>
    </div>
  </aside>
</template>

<style scoped>
.rail-group {
  width: 100%;
  display: flex;
  align-items: center;
  gap: 7px;
  padding: 7px 9px;
  border: 0;
  background: transparent;
  color: var(--color-text-2);
  text-align: left;
  cursor: pointer;
  font-size: 12px;
}

.rail-group:disabled { cursor: default; }
.rail-group-name { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.rail-group-count { color: var(--color-text-3); font-size: 11px; }

.host-rail {
  position: relative;
  flex-shrink: 0;
  display: flex;
  flex-direction: column;
  min-height: 0;
  background: var(--panel-bg);
  border-right: 1px solid var(--app-border);
}

.rail-resizer { position: absolute; right: -3px; inset-block: 0; width: 6px; cursor: col-resize; z-index: 2; }
.rail-resizer:hover { background: rgba(var(--primary-6), .24); }
.favorite { color: #dc9b22; }
.rail-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  min-height: var(--workspace-header);
  padding-inline: var(--sidebar-inset);
  flex-shrink: 0;
}

.rail-title {
  font-size: 13px;
  font-weight: 600;
  color: var(--color-text-2);
}

.rail-header-actions {
  display: flex;
  align-items: center;
  gap: 2px;
}

.rail-add {
  width: 22px;
  height: 22px;
  display: flex;
  align-items: center;
  justify-content: center;
  border: none;
  border-radius: 6px;
  background: transparent;
  color: var(--color-text-2);
  font-size: 15px;
  cursor: pointer;
}

.rail-add:hover {
  background: var(--color-fill-2);
  color: var(--color-text-1);
}

.rail-search {
  padding: 0 var(--sidebar-inset) 8px;
  flex-shrink: 0;
}

.rail-search-input {
  width: 100%;
  padding: 5px 9px;
  border-radius: 7px;
  border: 1px solid var(--color-border-2);
  background: var(--color-fill-2);
  color: var(--color-text-1);
  font-size: 12px;
  font-family: inherit;
  outline: none;
}

.rail-search-input:focus {
  border-color: rgb(var(--primary-6));
}

.rail-search-input::placeholder {
  color: var(--color-text-3);
}

.rail-list {
  flex: 1;
  min-height: 0;
  overflow-y: auto;
  padding: 0 var(--sidebar-inset) var(--sidebar-inset);
}

.rail-host {
  width: 100%;
  display: flex;
  flex-direction: column;
  gap: 2px;
  line-height: 1.4;
  padding: calc(var(--density-pad-y) + 2px) 8px;
  margin-bottom: 2px;
  border: none;
  border-radius: 7px;
  background: transparent;
  cursor: pointer;
  text-align: left;
  font-family: inherit;
  color: var(--color-text-1);
}

.rail-host.drop-target { box-shadow: inset 0 2px rgb(var(--primary-6)); }
.rail-host:hover:not(:disabled) {
  background: var(--color-fill-2);
}

.rail-host.is-open {
  background: var(--sftp-row-selected);
}

.rail-host-name,
.rail-host-meta {
  width: 100%;
}

.rail-host-name {
  display: flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
}

.rail-status {
  width: 6px;
  height: 6px;
  border-radius: 50%;
  flex-shrink: 0;
  background: var(--color-text-3);
  opacity: 0.5;
}

.rail-status.is-open {
  background: #4ade80;
  opacity: 1;
  box-shadow: 0 0 5px rgba(74, 222, 128, 0.6);
}

.rail-host.is-connecting {
  cursor: progress;
}

.rail-host.is-connecting .rail-status {
  background: rgb(var(--warning-6));
  opacity: 1;
  box-shadow: none;
}

.rail-host-label {
  font-size: 13px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.rail-host-meta {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
  padding-left: 12px;
  min-width: 0;
}

.rail-host-addr {
  font-size: 11px;
  color: var(--color-text-3);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.rail-host-count {
  flex-shrink: 0;
  font-size: 10px;
  padding: 0 5px;
  border-radius: 8px;
  background: rgb(var(--primary-6));
  color: #fff;
}

.rail-empty {
  padding: 24px 12px;
  text-align: center;
  font-size: 12px;
  line-height: 1.6;
  color: var(--color-text-3);
}

.rail-context {
  position: fixed;
  z-index: 3000;
  min-width: 132px;
  padding: 4px;
  background: var(--card-bg);
  border: 1px solid var(--color-border-2);
  border-radius: 8px;
  box-shadow: 0 8px 24px rgba(0, 0, 0, 0.12);
}

.rail-context button {
  width: 100%;
  border: 0;
  background: transparent;
  border-radius: 6px;
  padding: 7px 10px;
  text-align: left;
  font-size: 13px;
  font-family: inherit;
  color: var(--color-text-1);
  cursor: pointer;
}

.rail-context button:hover {
  background: var(--color-fill-2);
}

.rail-context button.danger {
  color: rgb(var(--danger-6));
}

.rail-context-sep {
  height: 1px;
  margin: 4px 2px;
  background: var(--color-border-2);
}
</style>
