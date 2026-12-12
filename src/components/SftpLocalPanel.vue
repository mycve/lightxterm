<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref } from 'vue'
import { useI18n } from 'vue-i18n'
import { Button, Input } from '@arco-design/web-vue'
import { pickDirectory, sftpListLocal, type LocalDirectory, type LocalEntry } from '@/api/tauri'
import { getTransferError } from '@/composables/useSftpTransfers'
import { useAppStore } from '@/stores/app'
import { formatBytes } from '@/utils/formatBytes'

defineProps<{ canUpload: boolean }>()
const emit = defineEmits<{
  upload: [items: LocalEntry[]]
  dragStart: [event: PointerEvent, items: LocalEntry[]]
  directory: [path?: string]
}>()

const { t } = useI18n()
const store = useAppStore()
const directory = ref<LocalDirectory>()
const draft = ref('')
const loading = ref(false)
const error = ref('')
const selection = ref(new Set<string>())
let request = 0

const entries = computed(() => [...(directory.value?.entries ?? [])]
  .filter(item => store.showSftpDotfiles || !item.name.startsWith('.'))
  .sort((a, b) => Number(b.directory) - Number(a.directory) || a.name.localeCompare(b.name)))
const selected = computed(() => entries.value.filter(item => selection.value.has(item.path) && item.transferable))

async function load(path?: string) {
  const id = ++request
  loading.value = true
  error.value = ''
  if (directory.value?.path !== path) emit('directory', undefined)
  try {
    const result = await sftpListLocal(path)
    if (request !== id) return
    if (directory.value?.path !== result.path) selection.value.clear()
    directory.value = result
    draft.value = result.path
    emit('directory', result.path)
  } catch (err) {
    if (request === id) {
      error.value = getTransferError(err, t('sftp.localUnavailable'))
      emit('directory', directory.value?.path)
    }
  } finally {
    if (request === id) loading.value = false
  }
}

async function chooseFolder() {
  try {
    const path = await pickDirectory(t('sftp.localPickFolder'))
    if (path) await load(path)
  } catch (err) {
    error.value = getTransferError(err, t('sftp.localUnavailable'))
  }
}

function select(item: LocalEntry, event: MouseEvent | KeyboardEvent) {
  if (!item.transferable) return
  if (event.ctrlKey || event.metaKey) {
    if (selection.value.has(item.path)) selection.value.delete(item.path)
    else selection.value.add(item.path)
  } else {
    selection.value = new Set([item.path])
  }
}

function dragItem(item: LocalEntry, event: PointerEvent) {
  if (item.transferable) emit('dragStart', event, selection.value.has(item.path) ? selected.value : [item])
}

function refresh() {
  if (!loading.value && directory.value) void load(directory.value.path)
}

onMounted(() => {
  draft.value = store.sftpLocalPath ?? ''
  void load(store.sftpLocalPath)
})
onUnmounted(() => { request++ })
defineExpose({ refresh })
</script>

<template>
  <div class="sftp-local">
    <div class="local-toolbar">
      <strong>{{ t('sftp.localFiles') }}</strong>
      <Button size="mini" :disabled="!directory?.parent || loading" :title="t('sftp.parentDir')" :aria-label="t('sftp.parentDir')" @click="load(directory?.parent ?? undefined)">↑</Button>
      <Button size="mini" @click="chooseFolder">{{ t('sftp.localPickFolder') }}</Button>
      <Button size="mini" :loading="loading" :title="t('sftp.refresh')" :aria-label="t('sftp.refresh')" @click="refresh">↻</Button>
      <Button size="mini" :disabled="!canUpload || !selected.length || loading" @click="emit('upload', selected)">{{ t('sftp.uploadToRemote') }}</Button>
    </div>
    <form class="local-path" @submit.prevent="load(draft || undefined)">
      <Input v-model="draft" size="small" :aria-label="t('sftp.localPath')" spellcheck="false" />
    </form>
    <p v-if="error" class="local-state" role="alert">{{ error }}</p>
    <p v-else-if="loading" class="local-state" role="status">{{ t('common.loading') }}</p>
    <p v-else-if="!entries.length" class="local-state">{{ t('sftp.emptyDir') }}</p>
    <div class="local-files" :aria-busy="loading">
      <button
        v-for="item in entries"
        :key="item.path"
        class="local-file"
        type="button"
        :title="item.name"
        :aria-pressed="selection.has(item.path)"
        :data-drop-directory="item.directory ? item.path : undefined"
        :disabled="!item.transferable || loading"
        @click="select(item, $event)"
        @dblclick="item.directory && load(item.path)"
        @keydown.enter.prevent="item.directory ? load(item.path) : select(item, $event)"
        @pointerdown="dragItem(item, $event)"
      >
        <span class="local-name">{{ item.directory ? item.name + '/' : item.name }}</span>
        <small v-if="item.size !== undefined && item.size !== null">{{ formatBytes(item.size) }}</small>
      </button>
    </div>
  </div>
</template>

<style scoped>
.sftp-local { height: 100%; min-height: 0; min-width: 0; display: flex; flex-direction: column; }
.local-toolbar { display: flex; gap: 4px; align-items: center; flex-wrap: wrap; padding: 5px 6px; }
.local-toolbar strong { margin-right: auto; font-size: 12px; color: var(--color-text-2); }
.local-path { padding: 4px 6px; border-top: 1px solid var(--color-border-2); border-bottom: 1px solid var(--color-border-2); }
.local-state { margin: 6px; color: var(--color-text-2); overflow-wrap: anywhere; }
.local-state[role='alert'] { color: rgb(var(--danger-6)); }
.local-files { overflow: auto; min-height: 0; padding: 4px 0; }
.local-file {
  width: 100%;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 6px 10px;
  border: 0;
  background: transparent;
  color: var(--color-text-1);
  text-align: start;
  cursor: default;
  user-select: none;
}
.local-file:disabled { color: var(--color-text-3); }
.local-file:hover:not(:disabled) { background: var(--color-fill-2); }
.local-file[aria-pressed='true'] { background: var(--color-primary-light-1); }
.local-name { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.local-file small { flex-shrink: 0; color: var(--color-text-3); }
</style>
