<script setup lang="ts">
import { computed } from 'vue'
import { useI18n } from 'vue-i18n'
import { pickFile } from '@/api/tauri'
import { Modal, Button, Switch } from '@arco-design/web-vue'
import { THEMES } from '@/utils/themes'
import { useAppStore, type AppDensity } from '@/stores/app'

const { t, locale } = useI18n({ useScope: 'global' })
const store = useAppStore()

const DENSITY_VALUES: AppDensity[] = ['comfortable', 'compact', 'dense']

const LOCALES = [
  { label: '简体中文', value: 'zh-CN' },
  { label: 'English', value: 'en-US' },
]

const ENCODINGS = ['utf-8', 'gbk', 'big5', 'shift-jis']

const visible = computed({
  get: () => store.showSettings,
  set: (value: boolean) => {
    store.showSettings = value
  },
})

async function addKey() {
  const path = await pickFile(false, t('workbench.addKey'))
  if (typeof path !== 'string' || store.keyFiles.includes(path)) return
  store.keyFiles.push(path)
  store.saveToStorage()
}

function switchLocale(value: string) {
  locale.value = value as 'zh-CN' | 'en-US'
  localStorage.setItem('lightxterm_locale', value)
  document.documentElement.lang = value
}

function selectEncoding(value: string) {
  store.encoding = value
  store.saveToStorage()
}
</script>

<template>
  <Modal v-model:visible="visible" :title="t('settings.title')" :footer="false" :width="460">
    <div class="settings">
      <section class="settings-group">
        <div class="settings-label">{{ t('settings.theme') }}</div>
        <div class="settings-chips">
          <button
            v-for="theme in THEMES"
            :key="theme.value"
            type="button"
            class="chip"
            :class="{ 'is-active': store.theme === theme.value }"
            @click="store.setTheme(theme.value)"
          >
            <span>{{ theme.icon }}</span>
            <span>{{ theme.label }}</span>
          </button>
        </div>
      </section>

      <section class="settings-group">
        <div class="settings-label">{{ t('settings.density') }}</div>
        <div class="settings-chips">
          <button
            v-for="value in DENSITY_VALUES"
            :key="value"
            type="button"
            class="chip"
            :class="{ 'is-active': store.density === value }"
            @click="store.setDensity(value)"
          >
            {{ t(`density.${value}`) }}
          </button>
        </div>
      </section>

      <section class="settings-group">
        <div class="settings-label">{{ t('settings.language') }}</div>
        <div class="settings-chips">
          <button
            v-for="item in LOCALES"
            :key="item.value"
            type="button"
            class="chip"
            :class="{ 'is-active': locale === item.value }"
            @click="switchLocale(item.value)"
          >
            {{ item.label }}
          </button>
        </div>
      </section>

      <section class="settings-group">
        <div class="settings-label">{{ t('settings.encoding') }}</div>
        <div class="settings-chips">
          <button
            v-for="value in ENCODINGS"
            :key="value"
            type="button"
            class="chip"
            :class="{ 'is-active': store.encoding === value }"
            @click="selectEncoding(value)"
          >
            {{ value.toUpperCase() }}
          </button>
        </div>
      </section>
      <section class="settings-group">
        <label class="setting-row">{{ t('workbench.copySelection') }}
          <Switch size="small" v-model="store.copySelection" @change="store.saveToStorage()" />
        </label>
        <label class="setting-row">{{ t('workbench.pasteRight') }}
          <Switch size="small" v-model="store.pasteRight" @change="store.saveToStorage()" />
        </label>
      </section>
      <section class="settings-group">
        <div class="setting-row">{{ t('workbench.keys') }}
          <Button size="small" @click="addKey">{{ t('workbench.addKey') }}</Button>
        </div>
        <div v-for="(path, index) in store.keyFiles" :key="path" class="setting-row">
          <span>{{ path }}</span>
          <Button size="mini" @click="store.keyFiles.splice(index, 1); store.saveToStorage()">{{ t('workbench.removeKey') }}</Button>
        </div>
      </section>
    </div>
  </Modal>
</template>

<style scoped>
.setting-row { display: flex; align-items: center; gap: 10px; justify-content: space-between; font-size: 13px; overflow-wrap: anywhere; }

.settings {
  display: flex;
  flex-direction: column;
  gap: 16px;
}

.settings-group {
  display: flex;
  flex-direction: column;
  gap: 8px;
}

.settings-label {
  font-size: 12px;
  font-weight: 600;
  color: var(--color-text-2);
}

.settings-chips {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
}

.chip {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  padding: 5px 11px;
  border-radius: 7px;
  border: 1px solid var(--color-border-2);
  background: transparent;
  color: var(--color-text-2);
  font-size: 12px;
  font-family: inherit;
  cursor: pointer;
}

.chip:hover {
  border-color: rgb(var(--primary-6));
  color: var(--color-text-1);
}

.chip.is-active {
  background: rgb(var(--primary-6));
  border-color: rgb(var(--primary-6));
  color: #fff;
}
</style>
