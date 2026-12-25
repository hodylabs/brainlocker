// The key of an encrypted backup: making one, and opening a file with one, all in this browser. The key is never sent for
// a restore. The format is written down in docs/reference.md ("An encrypted backup file"); src/backup/encrypt.ts writes it.

/** The keys entered since this person signed in, by their ID: a backup has many parts. */
const backupKeys = new Map()
const forgetBackupKeys = () => backupKeys.clear()

const bytesToHex = (bytes) => [...new Uint8Array(bytes)].map((byte) => byte.toString(16).padStart(2, '0')).join('')
const newBackupKey = () => bytesToHex(crypto.getRandomValues(new Uint8Array(32)))

/** The 32 bytes, from 64 hex digits or base64, or null. The Worker also refuses bytes that are not random. */
function readBackupKey(typed) {
  const text = typed.replace(/\s/g, '')
  if (/^[0-9a-f]{64}$/i.test(text)) return Uint8Array.from(text.match(/../g), (byte) => parseInt(byte, 16))
  if (!/^[A-Za-z0-9+/_-]{43}=?$/.test(text)) return null
  return Uint8Array.from(atob(text.replace('=', '').replace(/-/g, '+').replace(/_/g, '/')), (c) => c.charCodeAt(0))
}

/** { id, aes }: what the key's ID is, and the key that opens files. Neither gives the key back. */
async function backupFileKey(bytes) {
  const root = await crypto.subtle.importKey('raw', bytes, 'HKDF', false, ['deriveKey', 'deriveBits'])
  const from = (info) => ({ name: 'HKDF', hash: 'SHA-256', salt: new Uint8Array(), info: new TextEncoder().encode(info) })
  const aes = await crypto.subtle.deriveKey(from('brainlocker backup v1 files'), root, { name: 'AES-GCM', length: 256 }, false, ['decrypt'])
  return { id: bytesToHex(await crypto.subtle.deriveBits(from('brainlocker backup v1 key id'), root, 64)), aes }
}

/** What the first line of an encrypted file says, { version, key, iv, backup, file, end }, or null for any other file. */
function backupFileHead(bytes) {
  const end = bytes.subarray(0, 1000).indexOf(10)
  if (end < 0) return null
  try {
    const head = JSON.parse(new TextDecoder().decode(bytes.subarray(0, end)))
    if (!head || !head.brainlocker_encrypted_backup) return null
    const version = head.brainlocker_encrypted_backup
    const known = version === 1 && /^[0-9a-f]{16}$/.test(head.key) && /^[0-9a-f]{24}$/.test(head.iv) && [head.backup, head.file].every((name) => typeof name === 'string' && /^[\w.-]{1,60}$/.test(name))
    return { ...head, version: known ? 1 : 0, end: end + 1 }
  } catch {
    return null
  }
}

/** The text in it. Throws when anything in the file, its first line included, is not as it was written. */
async function openBackupFile(bytes, head, aes) {
  const iv = Uint8Array.from(head.iv.match(/../g), (byte) => parseInt(byte, 16))
  const opened = await crypto.subtle.decrypt({ name: 'AES-GCM', iv, additionalData: bytes.subarray(0, head.end) }, aes, bytes.subarray(head.end))
  return new TextDecoder().decode(opened)
}

/** Asks until a key opens the file. Resolves to its text, or null when they cancel. */
function askBackupKey(bytes, head, filename) {
  return new Promise((resolve) => {
    const [extra, field, error] = ['backup-key-extra', 'backup-key', 'backup-key-error'].map((id) => document.getElementById(id))
    const same = orgSamePerson()
    let text = null
    let open = true
    field.value = error.textContent = ''
    openDangerConfirm({
      title: t('backupKey.title'),
      body: t('backupKey.body', { filename, key: head.key }),
      confirmLabel: t('backupKey.open'),
      tone: 'primary',
      onConfirm: async (_checked, done) => {
        const say = (message) => {
          if (!open) return
          error.textContent = message
          document.getElementById('confirm-accept-btn').disabled = false
          field.focus()
        }
        const typed = readBackupKey(field.value)
        if (!typed) return say(t('backupKey.format'))
        const key = await backupFileKey(typed)
        if (key.id !== head.key) return say(t('backupKey.other', { key: head.key, typed: key.id }))
        try {
          text = await openBackupFile(bytes, head, key.aes)
        } catch {
          return say(t('backupKey.damaged'))
        }
        if (!open || !same()) return
        backupKeys.set(key.id, key.aes)
        done()
      },
      onClose: () => {
        open = false
        field.value = error.textContent = ''
        extra.style.display = 'none'
        resolve(same() ? text : null)
      },
    })
    extra.style.display = ''
    field.onkeydown = (event) => {
      if (event.key === 'Enter' && !event.isComposing) return runConfirmAction()
    }
    field.focus()
  })
}

/**
 * The text of a backup file, { text, from }, or { problem } to show, or null when they cancel. `from` says which backup and
 * which file an encrypted one is: the name it has on this device can be anything.
 */
async function readBackupFile(file) {
  const same = orgSamePerson()
  const bytes = new Uint8Array(await file.arrayBuffer())
  if (!same()) return null
  const head = backupFileHead(bytes)
  const filename = file.name
  if (!head) return /\.enc$/i.test(filename) ? { problem: t('backupKey.notEncrypted', { filename }) } : { text: new TextDecoder().decode(bytes) }
  if (!head.version) return { problem: t('backupKey.newer', { filename }) }
  const part = (name) => /part-\d+|manifest/.exec(name)?.[0]
  if (part(filename) && part(filename) !== part(head.file)) return { problem: t('backupKey.swapped', { filename, file: head.file, backup: head.backup }) }
  const from = t('backupKey.from', { file: head.file, backup: head.backup })
  const known = backupKeys.get(head.key)
  if (known) {
    try {
      const text = await openBackupFile(bytes, head, known)
      return same() ? { text, from } : null
    } catch {
      return { problem: t('backupKey.damagedFile', { filename }) }
    }
  }
  const text = await askBackupKey(bytes, head, filename)
  return text === null ? null : { text, from }
}
