<script setup lang="ts">
import { computed } from 'vue'
import { useI18n } from 'vue-i18n'
import { Modal } from '@arco-design/web-vue'
import { useAppStore, type AppDensity, type AppTheme } from '@/stores/app'

const { t, locale } = useI18n({ useScope: 'global' })
const store = useAppStore()

const THEMES: Array<{ label: string; value: AppTheme; icon: string }> = [
  { label: 'System', value: 'system', icon: '◐' },
  { label: 'Cloud', value: 'cloud', icon: '☼' },
  { label: 'Slate', value: 'slate', icon: '◆' },
  { label: 'Night', value: 'night', icon: '◑' },
  { label: 'Warm', value: 'warm', icon: '◇' },
]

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
    </div>
  </Modal>
</template>

<style scoped>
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
