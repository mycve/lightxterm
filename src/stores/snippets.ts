import { defineStore } from 'pinia'
import { ref } from 'vue'
import { credential } from '@/api/tauri'

export interface Snippet {
  id: string
  name: string
  text: string
  persistent: boolean
}

const indexKey = 'lightxterm_snippet_ids'

export const useSnippets = defineStore('snippets', () => {
  const items = ref<Snippet[]>([])
  const pending = ref(false)
  const unavailable = ref(false)
  let ids: string[] = []
  let loaded = false

  async function restore() {
    if (loaded || pending.value) return
    pending.value = true
    try {
      const stored: unknown = JSON.parse(localStorage.getItem(indexKey) ?? '[]')
      if (!Array.isArray(stored) || !stored.every(id => typeof id === 'string' && /^snippet-[a-f0-9-]{36}$/.test(id))) {
        throw new Error('Invalid snippet index')
      }
      ids = [...new Set<string>(stored)]
      let failed = false
      for (const id of ids) {
        if (items.value.some(item => item.id === id)) continue
        try {
          const value = JSON.parse(await credential(id, 'read') ?? 'null')
          if (typeof value?.name !== 'string' || typeof value.text !== 'string') throw new Error('Invalid snippet')
          items.value.push({ id, name: value.name, text: value.text, persistent: true })
        } catch {
          // Keep inaccessible entries in the index for a later retry.
          failed = true
        }
      }
      loaded = !failed
      unavailable.value = failed
    } catch {
      unavailable.value = true
    } finally {
      pending.value = false
    }
  }

  function updateIndex(next: string[]) {
    localStorage.setItem(indexKey, JSON.stringify(next))
    ids = next
  }

  async function removeStored(id: string) {
    const original = ids
    updateIndex(ids.filter(key => key !== id))
    try {
      await credential(id, 'delete')
    } catch (error) {
      updateIndex(original)
      throw error
    }
  }

  async function save(name: string, text: string, persistent: boolean, existing?: Snippet) {
    if (pending.value || (persistent && !loaded)) return false
    const id = existing?.id ?? 'snippet-' + crypto.randomUUID()
    pending.value = true
    try {
      if (persistent) {
        await credential(id, 'write', JSON.stringify({ name, text }))
        if (!existing?.persistent) {
          try {
            updateIndex([...ids, id])
          } catch (error) {
            await credential(id, 'delete')
            throw error
          }
        }
      } else if (existing?.persistent) {
        await removeStored(id)
      }
      if (existing) Object.assign(existing, { name, text, persistent })
      else items.value.push({ id, name, text, persistent })
      return true
    } finally {
      pending.value = false
    }
  }

  async function remove(item: Snippet) {
    if (pending.value) return
    pending.value = true
    try {
      if (item.persistent) await removeStored(item.id)
      items.value = items.value.filter(other => other.id !== item.id)
    } finally {
      pending.value = false
    }
  }

  return { items, pending, unavailable, restore, save, remove }
})
