import type { ConnectionConfig } from '@/stores/app'

const fingerprintsKey = 'lightxterm_fingerprints'
const passphrases = new Map<string, { path?: string; value: string }>()

function fingerprintRecords(): Record<string, unknown> {
  try {
    const value = JSON.parse(localStorage.getItem(fingerprintsKey) ?? '{}')
    return value && typeof value === 'object' && !Array.isArray(value) ? value : {}
  } catch {
    return {}
  }
}

export function trustedHostKey(config: ConnectionConfig): string | undefined {
  const key = fingerprintRecords()[`${config.host}:${config.port || 22}`]
  return typeof key === 'string' && key ? key : undefined
}

export function trustHostKey(config: ConnectionConfig, key: string) {
  const records = fingerprintRecords()
  records[`${config.host}:${config.port || 22}`] = key
  localStorage.setItem(fingerprintsKey, JSON.stringify(records))
}

export async function displayHostFingerprint(key: string): Promise<string> {
  if (!/^(?:[0-9a-f]{2})+$/i.test(key) || !globalThis.crypto?.subtle) return key
  const bytes = new Uint8Array(key.length / 2)
  for (let i = 0; i < bytes.length; i++) bytes[i] = Number.parseInt(key.slice(i * 2, i * 2 + 2), 16)
  try {
    const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes))
    return `SHA256:${btoa(String.fromCharCode(...hash)).replace(/=+$/, '')}`
  } catch {
    return key
  }
}

export function withKeyPassphrase(config: ConnectionConfig): ConnectionConfig {
  if (config.authType !== 'cert') return config
  const cached = passphrases.get(config.id)
  return {
    ...config,
    keyPassphrase: config.keyPassphrase
      ?? (cached && cached.path === config.privateKeyPath ? cached.value : undefined)
      ?? config.password,
  }
}

export function getJumpHost(config: ConnectionConfig, connections: ConnectionConfig[]): ConnectionConfig | undefined {
  if (!config.jumpHostId) return undefined
  const jump = connections.find(item => item.id === config.jumpHostId)
  if (!jump) throw new Error('ssh_jump_missing')
  if (jump.id === config.id || jump.jumpHostId) throw new Error('ssh_jump_invalid')
  return jump
}

export function rememberKeyPassphrase(config: ConnectionConfig) {
  if (config.authType === 'cert' && config.keyPassphrase) {
    passphrases.set(config.id, { path: config.privateKeyPath, value: config.keyPassphrase })
  } else {
    forgetKeyPassphrase(config.id)
  }
}

export function forgetKeyPassphrase(configId: string) {
  passphrases.delete(configId)
}

export function sshErrorDetail(error: unknown): string | undefined {
  if (typeof error === 'string') return error
  return error instanceof Error ? error.message : undefined
}

export function describeSshError(error: unknown, t: (key: string) => string): string {
  const detail = sshErrorDetail(error)
  if (detail?.startsWith('ssh_jump:')) {
    return `${t('connection.jumpHost')} · ${describeSshError(detail.slice('ssh_jump:'.length), t)}`
  }
  switch (detail?.split(':', 1)[0]) {
    case 'ssh_jump_missing': return t('connection.jumpMissing')
    case 'ssh_jump_invalid': return t('connection.jumpInvalid')
    case 'ssh_key_missing': return t('connection.keyRequired')
    case 'ssh_key_read_failed': return t('connection.keyReadFailed')
    case 'ssh_key_not_private': return t('connection.keyNotPrivate')
    case 'ssh_key_putty_format': return t('connection.keyPuttyFormat')
    case 'ssh_key_certificate_needs_private_key': return t('connection.certificateNeedsKey')
    case 'ssh_certificate_read_failed': return t('connection.certificateReadFailed')
    case 'ssh_certificate_invalid': return t('connection.certificateInvalid')
    case 'ssh_key_passphrase_required': return t('connection.passphraseRequired')
    case 'ssh_key_passphrase_invalid': return t('connection.passphraseInvalid')
    case 'ssh_host_key_changed': return t('connection.hostKeyChanged')
    case 'ssh_host_key_unavailable': return t('connection.hostKeyUnavailable')
    default: return detail || t('message.connectFailed')
  }
}
