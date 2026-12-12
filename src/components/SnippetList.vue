<script setup lang="ts">
import { onMounted, ref } from 'vue'
import { useI18n } from 'vue-i18n'
import { Button, Input, Message, Textarea } from '@arco-design/web-vue'
import { LockKeyhole, Pencil, Trash2 } from '@lucide/vue'
import { useAppStore } from '@/stores/app'
import { useSnippets, type Snippet } from '@/stores/snippets'
import { useTerminal } from '@/composables/useTerminal'

const store = useAppStore()
const snippets = useSnippets()
const { t } = useI18n()
const { insertSnippet } = useTerminal()
const name = ref('')
const text = ref('')
const persistent = ref(false)
const editing = ref<Snippet>()

onMounted(snippets.restore)

function edit(item?: Snippet) {
  editing.value = item
  name.value = item?.name ?? ''
  text.value = item?.text ?? ''
  persistent.value = item?.persistent ?? false
}

async function save() {
  if (!name.value.trim() || !text.value.trim()) return
  try {
    if (await snippets.save(name.value.trim(), text.value, persistent.value, editing.value)) edit()
  } catch {
    Message.error(t('workbench.snippetError'))
  }
}

async function remove(item: Snippet) {
  if (item.persistent && !window.confirm(t('workbench.deleteSnippet'))) return
  try {
    await snippets.remove(item)
    if (item === editing.value) edit()
  } catch {
    Message.error(t('workbench.credentials'))
  }
}
</script>

<template>
  <section>
    <Input v-model="name" size="small" :disabled="snippets.pending" :placeholder="t('workbench.name')" />
    <Textarea v-model="text" :disabled="snippets.pending" :aria-label="t('workbench.snippets')" spellcheck="false" />
    <label>
      <input type="checkbox" v-model="persistent" :disabled="snippets.pending || snippets.unavailable" />
      {{ t('workbench.persist') }}
    </label>
    <small v-if="snippets.unavailable">{{ t('workbench.credentials') }}</small>
    <small v-else-if="!persistent">{{ t('workbench.temporary') }}</small>
    <div class="actions">
      <Button v-if="snippets.unavailable" size="small" @click="snippets.restore">{{ t('common.refresh') }}</Button>
      <Button size="small" type="primary" :disabled="!name.trim() || !text.trim() || snippets.pending || (persistent && snippets.unavailable)" @click="save">{{ t('common.save') }}</Button>
      <Button v-if="editing" size="small" :disabled="snippets.pending" @click="edit()">{{ t('common.cancel') }}</Button>
    </div>
    <div v-for="item in snippets.items" :key="item.id" class="snippet">
      <button class="insert" :title="t('workbench.insert')" :disabled="store.activeSession?.status !== 'connected' || store.activeSession.detached" @click="insertSnippet(item.text)">
        <LockKeyhole v-if="item.persistent" :size="12" :aria-label="t('workbench.secured')" />
        {{ item.name }}
      </button>
      <button :aria-label="t('common.edit')" :disabled="snippets.pending" @click="edit(item)"><Pencil :size="13" /></button>
      <button :aria-label="t('common.delete')" :disabled="snippets.pending" @click="remove(item)"><Trash2 :size="14" /></button>
    </div>
  </section>
</template>

<style scoped>
section { display: grid; grid-template-columns: minmax(0, 1fr); align-content: start; gap: 8px; padding: 0 var(--sidebar-inset); overflow: auto; }
small { color: var(--color-text-3); }
label, .actions, .snippet { display: flex; align-items: center; gap: 6px; font-size: 12px; }
.actions { flex-wrap: wrap; }
.snippet { border-top: 1px solid var(--app-border); padding-top: 6px; }
.snippet button { text-align: left; border: none; background: transparent; color: var(--color-text-1); padding: 5px; cursor: pointer; overflow-wrap: anywhere; }
.insert { flex: 1; min-width: 0; }
.snippet button:hover { background: var(--color-fill-2); }
.snippet button:disabled { opacity: .5; }
</style>
