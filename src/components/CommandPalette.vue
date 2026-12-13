<script setup lang="ts">
import { computed, nextTick, onMounted, onUnmounted, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { THEMES } from '@/utils/themes'
import { useAppStore, type AppDensity } from '@/stores/app'
import { useTerminal } from '@/composables/useTerminal'
import { setShellEncoding } from '@/api/tauri'
import { isPaletteShortcut } from '@/utils/platform'
import { useWorkspaceRestore } from '@/composables/useWorkspaceRestore'
import { pendingConnections, requestConnection } from '@/utils/connectionRequest'
import { Message } from '@arco-design/web-vue'

const { t, locale } = useI18n({ useScope: 'global' })
const store = useAppStore()
const { openLocalTerminal, disconnect, reconnect, reconnectingSessions, getSessionConfig } = useTerminal()

const { restorable, running: restoring, restoreRun, restoreWorkspace } = useWorkspaceRestore()

interface Command {
  id: string
  label: string
  group: string
  icon: string
  hint?: string
  keywords?: string
  run: () => void | Promise<void>
}

const query = ref('')
const activeIndex = ref(0)
const inputRef = ref<HTMLInputElement | null>(null)
const listRef = ref<HTMLElement | null>(null)

const DENSITY_VALUES: AppDensity[] = ['comfortable', 'compact', 'dense']
const DENSITY_ICONS = ['▤', '▥', '▦']
const ENCODINGS = ['utf-8', 'gbk', 'big5', 'shift-jis']
const LOCALES = [
  { label: '简体中文', value: 'zh-CN' },
  { label: 'English', value: 'en-US' },
]

function openConnectionModal(tab: 'list' | 'config') {
  window.dispatchEvent(new CustomEvent('open-connection-modal', { detail: { tab } }))
}

async function switchEncoding(encoding: string) {
  store.encoding = encoding
  store.saveToStorage()
  if (store.activeSession?.status === 'connected') {
    try {
      await setShellEncoding(store.activeSession.sessionId, encoding)
    } catch (err) {
      console.warn('[CommandPalette] setShellEncoding failed', err)
    }
  }
}

function switchLocale(value: string) {
  locale.value = value as 'zh-CN' | 'en-US'
  localStorage.setItem('lightxterm_locale', value)
  document.documentElement.lang = value
}

const commands = computed<Command[]>(() => {
  const list: Command[] = []

  // —— 会话 ——
  const active = store.activeSession
  if (active) {
    const sessionId = active.sessionId
    if (store.sessions.length > 1) {
      for (const direction of store.splitDirections) {
        list.push({
          id: 'split.' + direction,
          label: t(store.split === direction ? 'workbench.single' : 'workbench.' + direction),
          group: t('command.groupSession'),
          icon: { columns: '◫', rows: '⊟', grid: '⊞' }[direction],
          keywords: 'split ' + direction,
          run: () => store.toggleSplit(direction),
        })
      }
    }
    list.push({
      id: 'session.disconnect',
      label: t('command.disconnect'),
      group: t('command.groupSession'),
      icon: '⏻',
      hint: active.label,
      keywords: 'disconnect close session',
      run: () => disconnect(sessionId),
    })

    if (active.status !== 'connecting' && !reconnectingSessions.has(sessionId) && getSessionConfig(sessionId)) {
      list.push({
        id: 'session.reconnect',
        label: t('command.reconnect'),
        group: t('command.groupSession'),
        icon: '↻',
        hint: active.label,
        keywords: 'reconnect session',
        run: () => reconnect(sessionId),
      })
    }
  }

  // —— 连接 ——
  list.push({
    id: 'connection.local',
    label: t('terminal.local'),
    group: t('command.groupConnect'),
    icon: '›_',
    keywords: 'local terminal powershell shell',
    run: openLocalTerminal,
  }, {
    id: 'connection.new',
    label: t('command.newConnection'),
    group: t('command.groupConnect'),
    icon: '＋',
    keywords: 'new host connection add',
    run: () => openConnectionModal('config'),
  })

  list.push({
    id: 'connection.importSsh',
    label: t('command.importSshConfig'),
    group: t('command.groupConnect'),
    icon: '⇩',
    keywords: 'import ssh config hosts onboarding',
    run: () => {
      store.showSshImport = true
    },
  })

  for (const conn of store.connections) {
    if (pendingConnections.has(conn.id)) continue
    list.push({
      id: `connect.${conn.id}`,
      label: t('command.connectTo', { name: conn.name || conn.host }),
      group: t('command.groupConnect'),
      icon: '›_',
      hint: `${conn.user}@${conn.host}:${conn.port}`,
      keywords: `${conn.name} ${conn.host} ${conn.user} ${conn.port} ${conn.note ?? ''}`,
      run: async () => { await requestConnection(conn) },
    })
  }

  // —— 面板 ——
  list.push(
    {
      id: 'dock.sftp',
      label: t('command.openSftp'),
      group: t('command.groupPanel'),
      icon: '▱',
      keywords: 'sftp files panel',
      run: () => store.openContextDock('sftp'),
    },
    {
      id: 'dock.forward',
      label: t('command.openForward'),
      group: t('command.groupPanel'),
      icon: '⇄',
      keywords: 'forward tunnel port panel',
      run: () => store.openContextDock('forward'),
    },
    {
      id: 'dock.mcp',
      label: t('command.openMcp'),
      group: t('command.groupPanel'),
      icon: '↔',
      keywords: 'mcp tools activity panel',
      run: () => store.openContextDock('mcp'),
    },
    {
      id: 'dock.toggle',
      label: t('command.toggleDock'),
      group: t('command.groupPanel'),
      icon: '▥',
      keywords: 'dock panel toggle',
      run: () => store.toggleContextDock(),
    },
    {
      id: 'rail.toggle',
      label: t('command.toggleRail'),
      group: t('command.groupPanel'),
      icon: '▤',
      keywords: 'host rail sidebar toggle',
      run: () => store.toggleHostRail(),
    },
    {
      id: 'settings.open',
      label: t('command.openSettings'),
      group: t('command.groupPanel'),
      icon: '⚙',
      keywords: 'settings preferences',
      run: () => {
        store.showSettings = true
      },
    },
    {
      id: 'sftp.followCwd',
      label: t('command.toggleFollowCwd'),
      group: t('command.groupPanel'),
      icon: '◎',
      keywords: 'sftp cwd follow directory sync terminal',
      run: () => store.toggleFollowTerminalCwd(),
    },
  )

  if (!restoring.value && restorable.value.length) {
    list.push({
      id: 'workspace.restore',
      label: restoreRun.value ? t('workspace.retry') : t('command.restoreWorkspace'),
      group: t('command.groupSession'),
      icon: '⟲',
      hint: t(restoreRun.value ? 'workspace.remaining' : 'workspace.restoreHint', { count: restorable.value.length }),
      keywords: 'restore workspace sessions reopen last',
      run: restoreWorkspace,
    })
  }

  // —— 外观 ——
  for (const theme of THEMES) {
    list.push({
      id: `theme.${theme.value}`,
      label: t('command.switchTheme', { name: theme.label }),
      group: t('command.groupAppearance'),
      icon: theme.icon,
      keywords: `theme appearance ${theme.value} ${theme.label}`,
      run: () => store.setTheme(theme.value),
    })
  }

  DENSITY_VALUES.forEach((value, index) => {
    list.push({
      id: `density.${value}`,
      label: t('command.switchDensity', { name: t(`density.${value}`) }),
      group: t('command.groupAppearance'),
      icon: DENSITY_ICONS[index],
      keywords: `density layout ${value}`,
      run: () => store.setDensity(value),
    })
  })

  // —— 编码 ——
  for (const encoding of ENCODINGS) {
    list.push({
      id: `encoding.${encoding}`,
      label: t('command.switchEncoding', { name: encoding.toUpperCase() }),
      group: t('command.groupEncoding'),
      icon: '⌨',
      keywords: `encoding charset ${encoding}`,
      run: () => switchEncoding(encoding),
    })
  }

  // —— 语言 ——
  for (const item of LOCALES) {
    list.push({
      id: `locale.${item.value}`,
      label: t('command.switchLanguage', { name: item.label }),
      group: t('command.groupLanguage'),
      icon: '🌐',
      keywords: `language locale ${item.value}`,
      run: () => switchLocale(item.value),
    })
  }

  return active?.local ? list.filter(item => !item.id.startsWith('dock.') && !item.id.startsWith('encoding.')) : list
})

const filtered = computed(() => {
  const q = query.value.trim().toLowerCase()
  if (!q) return commands.value
  const terms = q.split(/\s+/)
  return commands.value.filter((cmd) => {
    const haystack = `${cmd.label} ${cmd.group} ${cmd.hint ?? ''} ${cmd.keywords ?? ''}`.toLowerCase()
    return terms.every((term) => haystack.includes(term))
  })
})

watch(filtered, () => {
  activeIndex.value = 0
})

watch(
  () => store.showCommandPalette,
  async (open) => {
    if (!open) return
    query.value = ''
    activeIndex.value = 0
    await nextTick()
    inputRef.value?.focus()
  },
)

watch(activeIndex, async () => {
  await nextTick()
  const el = listRef.value?.querySelector<HTMLElement>('.palette-item.is-active')
  el?.scrollIntoView({ block: 'nearest' })
})

async function runCommand(cmd: Command | undefined) {
  if (!cmd) return
  store.showCommandPalette = false
  try {
    await cmd.run()
  } catch (err: any) {
    Message.error(err?.message || t('common.error'))
  }
}

function move(delta: number) {
  const total = filtered.value.length
  if (total === 0) return
  activeIndex.value = (activeIndex.value + delta + total) % total
}

function handleKeydown(event: KeyboardEvent) {
  if (event.key === 'ArrowDown') {
    event.preventDefault()
    move(1)
  } else if (event.key === 'ArrowUp') {
    event.preventDefault()
    move(-1)
  } else if (event.key === 'Enter') {
    event.preventDefault()
    runCommand(filtered.value[activeIndex.value])
  } else if (event.key === 'Escape') {
    event.preventDefault()
    store.showCommandPalette = false
  }
}

// 全局快捷键：macOS 用 ⌘K，其他平台用 Ctrl+Shift+P（避开 shell 的 Ctrl+K）
function onGlobalKeydown(event: KeyboardEvent) {
  if (isPaletteShortcut(event)) {
    event.preventDefault()
    store.showCommandPalette = !store.showCommandPalette
  }
}

onMounted(() => {
  window.addEventListener('keydown', onGlobalKeydown)
})

onUnmounted(() => {
  window.removeEventListener('keydown', onGlobalKeydown)
})
</script>

<template>
  <Transition name="palette-fade">
    <div v-if="store.showCommandPalette" class="palette-overlay" @click.self="store.showCommandPalette = false">
      <div class="palette" role="dialog" aria-modal="true">
        <div class="palette-search">
          <svg class="palette-search-icon" viewBox="0 0 16 16" width="14" height="14" aria-hidden="true">
            <path
              d="M7 1a6 6 0 1 0 3.7 10.7l3.3 3.3 1-1-3.3-3.3A6 6 0 0 0 7 1Zm0 1.5a4.5 4.5 0 1 1 0 9 4.5 4.5 0 0 1 0-9Z"
              fill="currentColor"
            />
          </svg>
          <input
            ref="inputRef"
            v-model="query"
            class="palette-input"
            type="text"
            :placeholder="t('command.placeholder')"
            spellcheck="false"
            @keydown="handleKeydown"
          />
          <kbd class="palette-esc">ESC</kbd>
        </div>

        <div ref="listRef" class="palette-list">
          <button
            v-for="(cmd, index) in filtered"
            :key="cmd.id"
            type="button"
            class="palette-item"
            :class="{ 'is-active': index === activeIndex }"
            @mouseenter="activeIndex = index"
            @click="runCommand(cmd)"
          >
            <span class="palette-item-icon">{{ cmd.icon }}</span>
            <span class="palette-item-body">
              <span class="palette-item-label">{{ cmd.label }}</span>
              <span v-if="cmd.hint" class="palette-item-hint">{{ cmd.hint }}</span>
            </span>
            <span class="palette-item-group">{{ cmd.group }}</span>
          </button>

          <div v-if="filtered.length === 0" class="palette-empty">
            {{ t('command.empty') }}
          </div>
        </div>
      </div>
    </div>
  </Transition>
</template>

<style scoped>
.palette-overlay {
  position: fixed;
  inset: 0;
  z-index: 4000;
  display: flex;
  justify-content: center;
  align-items: flex-start;
  padding-top: 12vh;
  background: rgba(15, 23, 42, 0.28);
  backdrop-filter: blur(3px);
}

.palette {
  width: min(620px, calc(100vw - 48px));
  max-height: 62vh;
  display: flex;
  flex-direction: column;
  background: var(--card-bg);
  border: 1px solid var(--color-border-2);
  border-radius: 12px;
  box-shadow: 0 24px 64px rgba(0, 0, 0, 0.28);
  overflow: hidden;
}

.palette-search {
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 10px 14px;
  border-bottom: 1px solid var(--color-border-2);
  flex-shrink: 0;
}

.palette-search-icon {
  font-size: 14px;
  color: var(--color-text-3);
}

.palette-input {
  flex: 1;
  min-width: 0;
  border: none;
  outline: none;
  background: transparent;
  font-size: 15px;
  color: var(--color-text-1);
  font-family: inherit;
}

.palette-input::placeholder {
  color: var(--color-text-3);
}

.palette-esc {
  font-size: 10px;
  padding: 2px 5px;
  border-radius: 4px;
  border: 1px solid var(--color-border-2);
  color: var(--color-text-3);
  font-family: inherit;
}

.palette-list {
  flex: 1;
  min-height: 0;
  overflow-y: auto;
  padding: 6px;
}

.palette-item {
  width: 100%;
  display: flex;
  align-items: center;
  gap: 10px;
  padding: var(--density-pad-y) 10px;
  border: none;
  background: transparent;
  border-radius: 8px;
  cursor: pointer;
  text-align: left;
  color: var(--color-text-1);
  font-size: 13px;
  font-family: inherit;
}

.palette-item.is-active {
  background: var(--color-fill-2);
}

.palette-item-icon {
  width: 18px;
  text-align: center;
  flex-shrink: 0;
  font-size: 14px;
}

.palette-item-body {
  flex: 1;
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 1px;
}

.palette-item-label {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.palette-item-hint {
  font-size: 11px;
  color: var(--color-text-3);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.palette-item-group {
  flex-shrink: 0;
  font-size: 11px;
  color: var(--color-text-3);
}

.palette-empty {
  padding: 28px;
  text-align: center;
  font-size: 13px;
  color: var(--color-text-3);
}

.palette-fade-enter-active,
.palette-fade-leave-active {
  transition: opacity 0.12s ease;
}

.palette-fade-enter-from,
.palette-fade-leave-to {
  opacity: 0;
}
</style>
