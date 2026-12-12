<script setup lang="ts">
import { Server, Star, History, SquareTerminal, Settings, PanelLeftClose, PanelLeftOpen } from '@lucide/vue'
import { useI18n } from 'vue-i18n'
import { useAppStore } from '@/stores/app'

const store = useAppStore()
const { t } = useI18n()
const views = { hosts: Server, favorites: Star, recent: History, snippets: SquareTerminal }

function select(view: keyof typeof views) {
  if (store.railMode === view && store.showHostRail) store.toggleHostRail()
  else {
    store.railMode = view
    if (!store.showHostRail) store.toggleHostRail()
  }
}
</script>

<template>
  <nav class="activity" :aria-label="t('topbar.hostRail')">
    <button v-for="(icon, view) in views" :key="view" :title="t('workbench.' + view)"
      :aria-label="t('workbench.' + view)" :aria-pressed="store.showHostRail && store.railMode === view" @click="select(view)">
      <component :is="icon" :size="18" />
    </button>
    <button class="collapse" :title="t('topbar.hostRail')" :aria-label="t('topbar.hostRail')" @click="store.toggleHostRail()">
      <component :is="store.showHostRail ? PanelLeftClose : PanelLeftOpen" :size="17" />
    </button>
    <button :title="t('topbar.settings')" :aria-label="t('topbar.settings')" @click="store.showSettings = true"><Settings :size="18" /></button>
  </nav>
</template>

<style scoped>
.activity {
  display: flex;
  flex-direction: column;
  align-items: center;
  width: 46px;
  flex: none;
  gap: 6px;
  padding-block: 7px;
  background: var(--topbar-bg);
  border-right: 1px solid var(--app-border);
}
button {
  display: grid;
  place-items: center;
  width: 34px;
  height: 34px;
  border: none;
  border-radius: 7px;
  color: var(--color-text-2);
  background: transparent;
  cursor: pointer;
}
button:hover { background: var(--color-fill-2); }
button[aria-pressed="true"] { background: rgba(var(--primary-6), .11); color: rgb(var(--primary-6)); }
.collapse { margin-top: auto; }
</style>
