<script setup lang="ts">
import { onMounted, onUnmounted } from 'vue'
import { useI18n } from 'vue-i18n'
import RemoteEditor from './RemoteEditor.vue'
import { useAppStore } from '@/stores/app'
import { onWorkspaceClose } from '@/api/tauri'

const store = useAppStore()
const { t } = useI18n()
let disposed = false
let unlisten: (() => void) | undefined
let confirming = false

onMounted(async () => {
  if (!('__TAURI_INTERNALS__' in window)) return
  unlisten = await onWorkspaceClose(async () => {
    if (confirming || store.editors.some(file => file.saving)) return false
    if (!store.editors.some(file => file.modified)) return true
    confirming = true
    try {
      return window.confirm(t('workbench.quitDirty'))
    } finally {
      confirming = false
    }
  })
  if (disposed) unlisten()
})

onUnmounted(() => {
  disposed = true
  unlisten?.()
})
</script>

<template>
  <RemoteEditor v-for="file in store.editors" :key="file.id" :file="file" />
</template>
