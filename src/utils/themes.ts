import type { AppTheme } from '@/stores/app'

export const THEMES: Array<{ label: string; value: AppTheme; icon: string }> = [
  { label: 'System', value: 'system', icon: '◐' },
  { label: 'Porcelain', value: 'cloud', icon: '☼' },
  { label: 'Graphite', value: 'slate', icon: '◆' },
  { label: 'Midnight', value: 'night', icon: '◑' },
  { label: 'Warm', value: 'warm', icon: '◇' },
]
