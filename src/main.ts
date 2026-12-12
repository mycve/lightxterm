import { createApp } from 'vue'
import { createPinia } from 'pinia'
import '@arco-design/web-vue/es/auto-complete/style/css.js'
import '@arco-design/web-vue/es/breadcrumb/style/css.js'
import '@arco-design/web-vue/es/button/style/css.js'
import '@arco-design/web-vue/es/checkbox/style/css.js'
import '@arco-design/web-vue/es/divider/style/css.js'
import '@arco-design/web-vue/es/empty/style/css.js'
import '@arco-design/web-vue/es/form/style/css.js'
import '@arco-design/web-vue/es/input/style/css.js'
import '@arco-design/web-vue/es/input-number/style/css.js'
import '@arco-design/web-vue/es/layout/style/css.js'
import '@arco-design/web-vue/es/list/style/css.js'
import '@arco-design/web-vue/es/message/style/css.js'
import '@arco-design/web-vue/es/modal/style/css.js'
import '@arco-design/web-vue/es/popover/style/css.js'
import '@arco-design/web-vue/es/progress/style/css.js'
import '@arco-design/web-vue/es/select/style/css.js'
import '@arco-design/web-vue/es/space/style/css.js'
import '@arco-design/web-vue/es/switch/style/css.js'
import '@arco-design/web-vue/es/table/style/css.js'
import '@arco-design/web-vue/es/tabs/style/css.js'
import '@arco-design/web-vue/es/tag/style/css.js'
import '@arco-design/web-vue/es/textarea/style/css.js'
import '@arco-design/web-vue/es/tooltip/style/css.js'
import i18n from './i18n'
import { useAppStore } from './stores/app'
import { mountTerminalView } from './composables/terminalWindow'
import App from './App.vue'
import './styles/main.css'

document.documentElement.lang = localStorage.getItem('lightxterm_locale') || 'en-US'

const view = (window as Window & { terminalView?: string }).terminalView
if (view) {
  mountTerminalView(view)
} else {
  const app = createApp(App)
  app.use(createPinia())
  app.use(i18n)
  void useAppStore().loadFromStorage().finally(() => app.mount('#app'))
}
