// V2-28b: Zero-Knowledge AES-256-GCM Encrypted Vault screen (`/vault`).
// All encryption & decryption happens in-browser via WebCrypto (`vaultCrypto.ts`).
// Deterministically wipes derived key bytes (active AND pending), decrypted items, form drafts,
// and sensitive clipboard on Lock, inactivity auto-lock timer, logout, 401, CF_REAUTH_EVENT,
// nambox:device-revoked, or unmount.
import { useCallback, useEffect, useMemo, useRef, useState, type ChangeEvent, type FormEvent } from 'react'
import { CF_REAUTH_EVENT } from '../../api/http/transport'
import {
  createVaultItem,
  deleteVaultItem,
  exportVaultBundle,
  importVaultBundle,
  listAllVaultItems,
  MAX_VAULT_CLIENT_ITEMS,
  updateVaultItem,
  type VaultCategory,
  type VaultItemRecord,
} from '../../api/vault'
import { Icon } from '../../app/icons'
import { formatLocalTime } from '../../ui/formatTime'
import { ScreenHeader } from '../../ui/ScreenHeader'
import {
  createVaultKeySession,
  VAULT_MIN_PASSPHRASE_LEN,
  type VaultKeySession,
  type VaultPlaintextPayload,
} from './vaultCrypto'
import css from './Vault.module.css'

export const VAULT_AUTO_LOCK_MS = 5 * 60 * 1000
export const VAULT_CLIPBOARD_CLEAR_SECONDS = 30
const DECRYPT_CHUNK_SIZE = 6

interface DecryptedVaultItem {
  id: string
  version_id: string
  category: VaultCategory
  payload: VaultPlaintextPayload
  created_at: string
  updated_at: string
}

const CATEGORIES: ReadonlyArray<{ key: 'all' | VaultCategory; label: string }> = [
  { key: 'all', label: 'All' },
  { key: 'note', label: 'Note' },
  { key: 'credential', label: 'Credential' },
  { key: 'recovery', label: 'Recovery' },
  { key: 'document', label: 'Document' },
]

export interface VaultProps {
  fetchImpl?: typeof globalThis.fetch
  autoLockMs?: number
  pbkdf2Iterations?: number
}

function generateCreateIntentKey(): string {
  if (typeof globalThis.crypto?.randomUUID === 'function') {
    return `vault-create-${globalThis.crypto.randomUUID()}`
  }
  return `vault-create-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`
}

async function writeClipboardSafe(text: string): Promise<boolean> {
  if (typeof navigator !== 'undefined' && navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
    try {
      await navigator.clipboard.writeText(text)
      return true
    } catch {
      return false
    }
  }
  return false
}

export function Vault({
  fetchImpl,
  autoLockMs = VAULT_AUTO_LOCK_MS,
  pbkdf2Iterations,
}: VaultProps) {
  const sessionRef = useRef<VaultKeySession | null>(null)
  const pendingSessionRef = useRef<VaultKeySession | null>(null)
  const lockEpochRef = useRef(0)
  const editorIntentRef = useRef(0)
  const mountedRef = useRef(true)
  const createIntentKeyRef = useRef<string | null>(null)
  const autoLockTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const clipboardTimerRef = useRef<ReturnType<typeof setInterval> | null>(null)
  const hasCopiedSecretRef = useRef(false)

  const [unlocked, setUnlocked] = useState(false)
  const [unlockPassphrase, setUnlockPassphrase] = useState('')
  const [confirmingNewPassphrase, setConfirmingNewPassphrase] = useState(false)
  const [confirmPassphrase, setConfirmPassphrase] = useState('')
  const [unlockBusy, setUnlockBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [notice, setNotice] = useState<string | null>(null)

  const [items, setItems] = useState<DecryptedVaultItem[]>([])
  const [unreadableCount, setUnreadableCount] = useState(0)
  const [hasMoreItems, setHasMoreItems] = useState(false)
  const [categoryFilter, setCategoryFilter] = useState<'all' | VaultCategory>('all')
  const [searchQuery, setSearchQuery] = useState('')
  const [revealedIds, setRevealedIds] = useState<Record<string, boolean>>({})

  // Add / Edit form state
  const [editorOpen, setEditorOpen] = useState(false)
  const [editingId, setEditingId] = useState<string | null>(null)
  const [formTitle, setFormTitle] = useState('')
  const [formCategory, setFormCategory] = useState<VaultCategory>('credential')
  const [formUsername, setFormUsername] = useState('')
  const [formSecret, setFormSecret] = useState('')
  const [formUrl, setFormUrl] = useState('')
  const [formNotes, setFormNotes] = useState('')
  const [saving, setSaving] = useState(false)

  // Export / Import panel state
  const [transferMode, setTransferMode] = useState<'none' | 'export' | 'import'>('none')
  const [transferPassphrase, setTransferPassphrase] = useState('')
  const [importJsonText, setImportJsonText] = useState('')
  const [transferBusy, setTransferBusy] = useState(false)

  // Sensitive clipboard auto-clear countdown & failure retry state
  const [clipboardCountdown, setClipboardCountdown] = useState<number | null>(null)
  const [clipboardLabel, setClipboardLabel] = useState<string | null>(null)
  const [clipboardClearFailed, setClipboardClearFailed] = useState(false)
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null)

  const reqOpts = useMemo(
    () => (fetchImpl ? { fetchImpl } : {}),
    [fetchImpl],
  )

  const stopAutoLockTimer = useCallback(() => {
    if (autoLockTimerRef.current !== null) {
      clearTimeout(autoLockTimerRef.current)
      autoLockTimerRef.current = null
    }
  }, [])

  const clearSensitiveClipboard = useCallback(async () => {
    if (clipboardTimerRef.current !== null) {
      clearInterval(clipboardTimerRef.current)
      clipboardTimerRef.current = null
    }
    const hadSecret = hasCopiedSecretRef.current
    hasCopiedSecretRef.current = false
    if (mountedRef.current) {
      setClipboardCountdown(null)
      setClipboardLabel(null)
    }
    if (hadSecret) {
      const cleared = await writeClipboardSafe('')
      if (cleared) {
        if (mountedRef.current) {
          setClipboardClearFailed(false)
        }
      } else {
        // Keep flag set so a later Lock, window focus, or manual click retries clearing.
        hasCopiedSecretRef.current = true
        if (mountedRef.current) {
          setClipboardClearFailed(true)
          setNotice('Could not clear your clipboard automatically — please clear your clipboard manually.')
        }
      }
    }
  }, [])

  const wipeAndLock = useCallback((reason?: string) => {
    lockEpochRef.current += 1
    editorIntentRef.current += 1
    createIntentKeyRef.current = null
    stopAutoLockTimer()
    if (pendingSessionRef.current) {
      pendingSessionRef.current.wipe()
      pendingSessionRef.current = null
    }
    if (sessionRef.current) {
      sessionRef.current.wipe()
      sessionRef.current = null
    }
    void clearSensitiveClipboard()
    if (!mountedRef.current) return
    setUnlocked(false)
    setUnlockBusy(false)
    setSaving(false)
    setTransferBusy(false)
    setUnlockPassphrase('')
    setConfirmingNewPassphrase(false)
    setConfirmPassphrase('')
    setItems([])
    setUnreadableCount(0)
    setHasMoreItems(false)
    setRevealedIds({})
    setConfirmDeleteId(null)
    setSearchQuery('')
    setEditorOpen(false)
    setEditingId(null)
    setFormTitle('')
    setFormUsername('')
    setFormSecret('')
    setFormUrl('')
    setFormNotes('')
    setTransferMode('none')
    setTransferPassphrase('')
    setImportJsonText('')
    setError(null)
    if (reason) {
      setNotice(reason)
    }
  }, [clearSensitiveClipboard, stopAutoLockTimer])

  const resetAutoLockTimer = useCallback(() => {
    stopAutoLockTimer()
    if (!mountedRef.current || !sessionRef.current || sessionRef.current.isWiped) return
    autoLockTimerRef.current = setTimeout(() => {
      wipeAndLock('Vault auto-locked after inactivity.')
    }, autoLockMs)
  }, [autoLockMs, stopAutoLockTimer, wipeAndLock])

  // Deterministic wipe on auth/session/revocation events, clipboard focus retry, and unmount
  useEffect(() => {
    mountedRef.current = true
    const onSecurityEvent = () => {
      wipeAndLock('Vault locked for your security.')
    }
    const onWindowFocus = () => {
      if (hasCopiedSecretRef.current && clipboardTimerRef.current === null) {
        void clearSensitiveClipboard()
      }
    }
    window.addEventListener('nambox:logout', onSecurityEvent)
    window.addEventListener('nambox:unauthorized', onSecurityEvent)
    window.addEventListener(CF_REAUTH_EVENT, onSecurityEvent)
    window.addEventListener('nambox:device-revoked', onSecurityEvent)
    window.addEventListener('focus', onWindowFocus)
    return () => {
      mountedRef.current = false
      window.removeEventListener('nambox:logout', onSecurityEvent)
      window.removeEventListener('nambox:unauthorized', onSecurityEvent)
      window.removeEventListener(CF_REAUTH_EVENT, onSecurityEvent)
      window.removeEventListener('nambox:device-revoked', onSecurityEvent)
      window.removeEventListener('focus', onWindowFocus)
      wipeAndLock()
    }
  }, [clearSensitiveClipboard, wipeAndLock])

  const decryptRecords = useCallback(async (
    records: readonly VaultItemRecord[],
    session: VaultKeySession,
  ): Promise<{ decrypted: DecryptedVaultItem[]; failed: number }> => {
    const decrypted: DecryptedVaultItem[] = []
    let failed = 0
    for (let i = 0; i < records.length; i += DECRYPT_CHUNK_SIZE) {
      if (session.isWiped) break
      const chunk = records.slice(i, i + DECRYPT_CHUNK_SIZE)
      const results = await Promise.all(
        chunk.map(async (rec) => {
          try {
            const payload = await session.decrypt(rec.envelope)
            return {
              ok: true as const,
              item: {
                id: rec.id,
                version_id: rec.version_id,
                category: rec.envelope.category,
                payload,
                created_at: rec.created_at,
                updated_at: rec.updated_at,
              },
            }
          } catch {
            return { ok: false as const }
          }
        }),
      )
      for (const r of results) {
        if (r.ok) decrypted.push(r.item)
        else failed += 1
      }
    }
    return { decrypted, failed }
  }, [])

  const handleUnlock = async (e: FormEvent) => {
    e.preventDefault()
    setError(null)
    setNotice(null)
    if (unlockPassphrase.length < VAULT_MIN_PASSPHRASE_LEN) {
      setError(`Passphrase must be at least ${VAULT_MIN_PASSPHRASE_LEN} characters.`)
      return
    }

    // First-time empty vault confirmation step: verify passphrase matches before initializing
    if (confirmingNewPassphrase) {
      if (confirmPassphrase !== unlockPassphrase) {
        setError('Passphrases do not match. Please re-enter to confirm your new Vault passphrase.')
        return
      }
      const nextSession = createVaultKeySession(unlockPassphrase)
      if (sessionRef.current) {
        sessionRef.current.wipe()
      }
      sessionRef.current = nextSession
      setItems([])
      setUnreadableCount(0)
      setHasMoreItems(false)
      setUnlocked(true)
      setUnlockPassphrase('')
      setConfirmPassphrase('')
      setConfirmingNewPassphrase(false)
      resetAutoLockTimer()
      return
    }

    const epoch = lockEpochRef.current
    setUnlockBusy(true)
    let nextSession: VaultKeySession | null = null
    try {
      nextSession = createVaultKeySession(unlockPassphrase)
      pendingSessionRef.current = nextSession

      const listRes = await listAllVaultItems(reqOpts)
      if (!mountedRef.current || lockEpochRef.current !== epoch) {
        nextSession.wipe()
        if (pendingSessionRef.current === nextSession) pendingSessionRef.current = null
        return
      }

      // Empty vault: require explicit passphrase confirmation so a first-time typo never locks the owner out
      if (listRes.items.length === 0) {
        nextSession.wipe()
        if (pendingSessionRef.current === nextSession) pendingSessionRef.current = null
        setConfirmingNewPassphrase(true)
        setConfirmPassphrase('')
        return
      }

      const { decrypted, failed } = await decryptRecords(listRes.items, nextSession)
      if (!mountedRef.current || lockEpochRef.current !== epoch) {
        nextSession.wipe()
        if (pendingSessionRef.current === nextSession) pendingSessionRef.current = null
        return
      }
      if (decrypted.length === 0) {
        nextSession.wipe()
        if (pendingSessionRef.current === nextSession) pendingSessionRef.current = null
        setError('Incorrect vault passphrase — could not decrypt existing vault items.')
        return
      }
      if (sessionRef.current) {
        sessionRef.current.wipe()
      }
      sessionRef.current = nextSession
      if (pendingSessionRef.current === nextSession) pendingSessionRef.current = null
      setItems(decrypted)
      setUnreadableCount(failed)
      setHasMoreItems(Boolean(listRes.has_more))
      setUnlocked(true)
      setUnlockPassphrase('')
      resetAutoLockTimer()
    } catch (err) {
      nextSession?.wipe()
      if (pendingSessionRef.current === nextSession) pendingSessionRef.current = null
      if (!mountedRef.current || lockEpochRef.current !== epoch) return
      setError(err instanceof Error ? err.message : 'Could not unlock vault.')
    } finally {
      if (mountedRef.current && lockEpochRef.current === epoch) {
        setUnlockBusy(false)
      }
    }
  }

  const handleEditorFieldChange = () => {
    editorIntentRef.current += 1
    resetAutoLockTimer()
    if (!editingId) {
      createIntentKeyRef.current = null
    }
  }

  const closeEditor = () => {
    editorIntentRef.current += 1
    createIntentKeyRef.current = null
    setEditorOpen(false)
    setEditingId(null)
    setFormTitle('')
    setFormUsername('')
    setFormSecret('')
    setFormUrl('')
    setFormNotes('')
  }

  const openAddForm = () => {
    resetAutoLockTimer()
    editorIntentRef.current += 1
    setEditingId(null)
    createIntentKeyRef.current = generateCreateIntentKey()
    setFormTitle('')
    setFormCategory('credential')
    setFormUsername('')
    setFormSecret('')
    setFormUrl('')
    setFormNotes('')
    setTransferMode('none')
    setEditorOpen(true)
    setError(null)
  }

  const openEditForm = (item: DecryptedVaultItem) => {
    resetAutoLockTimer()
    editorIntentRef.current += 1
    setEditingId(item.id)
    createIntentKeyRef.current = null
    setFormTitle(item.payload.title)
    setFormCategory(item.category)
    setFormUsername(item.payload.username ?? '')
    setFormSecret(item.payload.secret)
    setFormUrl(item.payload.url ?? '')
    setFormNotes(item.payload.notes ?? '')
    setTransferMode('none')
    setEditorOpen(true)
    setError(null)
  }

  const handleSaveItem = async (e: FormEvent) => {
    e.preventDefault()
    const session = sessionRef.current
    if (!session || session.isWiped) {
      wipeAndLock('Vault is locked.')
      return
    }
    const title = formTitle.trim()
    const secret = formSecret
    if (!title || !secret) {
      setError('Title and Secret / Value are required.')
      return
    }
    const epoch = lockEpochRef.current
    const editorIntent = editorIntentRef.current
    const targetEditId = editingId
    let createKey: string | null = null
    if (!targetEditId) {
      if (!createIntentKeyRef.current) {
        createIntentKeyRef.current = generateCreateIntentKey()
      }
      createKey = createIntentKeyRef.current
    }
    setSaving(true)
    setError(null)
    setNotice(null)
    try {
      const payload: VaultPlaintextPayload = {
        title,
        secret,
        ...(formUsername.trim() ? { username: formUsername.trim() } : {}),
        ...(formUrl.trim() ? { url: formUrl.trim() } : {}),
        ...(formNotes.trim() ? { notes: formNotes.trim() } : {}),
      }
      const envelope = await session.encrypt(
        payload,
        formCategory,
        pbkdf2Iterations ? { iterations: pbkdf2Iterations } : undefined,
      )
      if (!mountedRef.current || lockEpochRef.current !== epoch) return

      if (targetEditId) {
        const res = await updateVaultItem(targetEditId, envelope, reqOpts)
        if (!mountedRef.current || lockEpochRef.current !== epoch) return
        setItems((prev) =>
          prev.map((it) =>
            it.id === targetEditId
              ? {
                  id: res.item.id,
                  version_id: res.item.version_id,
                  category: res.item.envelope.category,
                  payload,
                  created_at: res.item.created_at,
                  updated_at: res.item.updated_at,
                }
              : it,
          ),
        )
        setNotice('Encrypted item updated.')
      } else {
        const res = await createVaultItem(envelope, {
          ...reqOpts,
          ...(createKey ? { idempotencyKey: createKey } : {}),
        })
        if (!mountedRef.current || lockEpochRef.current !== epoch) return
        if (editorIntentRef.current === editorIntent) {
          createIntentKeyRef.current = null
        }
        setItems((prev) => [
          {
            id: res.item.id,
            version_id: res.item.version_id,
            category: res.item.envelope.category,
            payload,
            created_at: res.item.created_at,
            updated_at: res.item.updated_at,
          },
          ...prev,
        ])
        setNotice('Encrypted item saved to Vault.')
      }
      if (editorIntentRef.current === editorIntent) {
        closeEditor()
      }
      resetAutoLockTimer()
    } catch (err) {
      if (!mountedRef.current || lockEpochRef.current !== epoch) return
      setError(err instanceof Error ? err.message : 'Could not save vault item.')
    } finally {
      if (mountedRef.current && lockEpochRef.current === epoch) {
        setSaving(false)
      }
    }
  }

  const handleDeleteItem = async (id: string) => {
    const epoch = lockEpochRef.current
    resetAutoLockTimer()
    setError(null)
    setNotice(null)
    try {
      await deleteVaultItem(id, reqOpts)
      if (!mountedRef.current || lockEpochRef.current !== epoch) return
      setConfirmDeleteId((prev) => (prev === id ? null : prev))
      setItems((prev) => prev.filter((it) => it.id !== id))
      setRevealedIds((prev) => {
        const next = { ...prev }
        delete next[id]
        return next
      })
      setNotice('Vault item deleted and ciphertext wiped.')
    } catch (err) {
      if (!mountedRef.current || lockEpochRef.current !== epoch) return
      setError(err instanceof Error ? err.message : 'Could not delete vault item.')
    }
  }

  const handleCopySensitive = async (text: string, label: string) => {
    const epoch = lockEpochRef.current
    resetAutoLockTimer()
    const ok = await writeClipboardSafe(text)
    if (!mountedRef.current || lockEpochRef.current !== epoch) {
      if (ok) void writeClipboardSafe('')
      return
    }
    if (!ok) {
      setError('Clipboard permission unavailable in this browser.')
      return
    }
    if (clipboardTimerRef.current !== null) {
      clearInterval(clipboardTimerRef.current)
      clipboardTimerRef.current = null
    }
    hasCopiedSecretRef.current = true
    setClipboardLabel(label)
    let remaining = VAULT_CLIPBOARD_CLEAR_SECONDS
    setClipboardCountdown(remaining)
    clipboardTimerRef.current = setInterval(() => {
      remaining -= 1
      if (remaining <= 0) {
        void clearSensitiveClipboard()
      } else if (mountedRef.current) {
        setClipboardCountdown(remaining)
      }
    }, 1000)
  }

  const handleExport = async (e: FormEvent) => {
    e.preventDefault()
    const epoch = lockEpochRef.current
    resetAutoLockTimer()
    setError(null)
    setNotice(null)
    if (transferPassphrase.length < VAULT_MIN_PASSPHRASE_LEN) {
      setError(`Export passphrase must be at least ${VAULT_MIN_PASSPHRASE_LEN} characters.`)
      return
    }
    setTransferBusy(true)
    try {
      const exported = await exportVaultBundle(transferPassphrase, reqOpts)
      if (!mountedRef.current || lockEpochRef.current !== epoch) return
      const json = JSON.stringify(exported.bundle, null, 2)
      const blob = new Blob([json], { type: 'application/json' })
      const url = URL.createObjectURL(blob)
      const a = document.createElement('a')
      const day = new Date().toISOString().slice(0, 10)
      a.href = url
      a.download = `nambox-vault-${day}.nbvault`
      document.body.appendChild(a)
      a.click()
      a.remove()
      URL.revokeObjectURL(url)
      setTransferPassphrase('')
      setTransferMode('none')
      setNotice(`Exported ${exported.item_count} encrypted item${exported.item_count === 1 ? '' : 's'} to .nbvault.`)
    } catch (err) {
      if (!mountedRef.current || lockEpochRef.current !== epoch) return
      setError(err instanceof Error ? err.message : 'Could not export .nbvault bundle.')
    } finally {
      if (mountedRef.current && lockEpochRef.current === epoch) {
        setTransferBusy(false)
      }
    }
  }

  const handleImportFileChange = (e: ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0]
    if (!file) return
    const epoch = lockEpochRef.current
    const reader = new FileReader()
    reader.onload = () => {
      if (!mountedRef.current || lockEpochRef.current !== epoch) return
      if (typeof reader.result === 'string') {
        setImportJsonText(reader.result)
      }
    }
    reader.readAsText(file)
  }

  const handleImport = async (e: FormEvent) => {
    e.preventDefault()
    const session = sessionRef.current
    if (!session || session.isWiped) {
      wipeAndLock('Vault is locked.')
      return
    }
    const epoch = lockEpochRef.current
    resetAutoLockTimer()
    setError(null)
    setNotice(null)
    if (transferPassphrase.length < VAULT_MIN_PASSPHRASE_LEN) {
      setError(`Bundle passphrase must be at least ${VAULT_MIN_PASSPHRASE_LEN} characters.`)
      return
    }
    let parsedBundle: unknown
    try {
      parsedBundle = JSON.parse(importJsonText.trim())
    } catch {
      setError('Selected .nbvault file is not valid JSON.')
      return
    }
    setTransferBusy(true)
    try {
      const imported = await importVaultBundle(parsedBundle, transferPassphrase, reqOpts)
      if (!mountedRef.current || lockEpochRef.current !== epoch) return
      const refreshed = await listAllVaultItems(reqOpts)
      if (!mountedRef.current || lockEpochRef.current !== epoch) return
      const { decrypted, failed } = await decryptRecords(refreshed.items, session)
      if (!mountedRef.current || lockEpochRef.current !== epoch) return
      setItems(decrypted)
      setUnreadableCount(failed)
      setHasMoreItems(Boolean(refreshed.has_more))
      setTransferPassphrase('')
      setImportJsonText('')
      setTransferMode('none')
      setNotice(
        `Imported ${imported.imported_count} item${imported.imported_count === 1 ? '' : 's'} (${imported.skipped_count} duplicate${imported.skipped_count === 1 ? '' : 's'} skipped).`,
      )
    } catch (err) {
      if (!mountedRef.current || lockEpochRef.current !== epoch) return
      setError(err instanceof Error ? err.message : 'Could not import .nbvault bundle.')
    } finally {
      if (mountedRef.current && lockEpochRef.current === epoch) {
        setTransferBusy(false)
      }
    }
  }

  const visibleItems = useMemo(() => {
    const q = searchQuery.trim().toLowerCase()
    return items.filter((item) => {
      if (categoryFilter !== 'all' && item.category !== categoryFilter) return false
      if (!q) return true
      return (
        item.payload.title.toLowerCase().includes(q)
        || (item.payload.username ?? '').toLowerCase().includes(q)
        || (item.payload.url ?? '').toLowerCase().includes(q)
        || (item.payload.notes ?? '').toLowerCase().includes(q)
      )
    })
  }, [items, categoryFilter, searchQuery])

  return (
    <div className={css.page} data-testid="vault-screen">
      <ScreenHeader eyebrow="ZERO-KNOWLEDGE" title="Encrypted Vault" />

      {error ? (
        <div role="alert" className={css.alertError} data-testid="vault-error">
          {error}
        </div>
      ) : null}

      {notice ? (
        <div role="status" className={css.alertInfo} data-testid="vault-notice">
          {notice}
        </div>
      ) : null}

      {clipboardClearFailed && clipboardCountdown === null ? (
        <div role="alert" className={css.clipboardBanner} data-testid="vault-clipboard-failed-banner">
          <span>
            Clipboard still contains a copied secret — automatic clear failed.
          </span>
          <button
            type="button"
            className={css.btn}
            data-testid="vault-clear-clipboard-btn"
            onClick={() => void clearSensitiveClipboard()}
          >
            Clear clipboard now
          </button>
        </div>
      ) : null}

      {!unlocked ? (
        <form className={`${css.card} ${css.lockCard}`} onSubmit={(e) => void handleUnlock(e)} data-testid="vault-lock-screen">
          <h2 className={css.lockTitle}>
            <Icon name="lock" size={18} />
            <span>{confirmingNewPassphrase ? 'Confirm new Vault passphrase' : 'Vault is locked'}</span>
          </h2>
          <p className={css.muted}>
            {confirmingNewPassphrase
              ? 'Your Vault is empty. Re-enter your passphrase to confirm — there is no password recovery because the server never sees your key.'
              : 'Your Vault is encrypted end-to-end in your browser with AES-256-GCM. The server stores only opaque ciphertext and never sees your passphrase or secrets.'}
          </p>
          <div className={css.field}>
            <label htmlFor="vault-passphrase-input" className={css.label}>
              Vault Passphrase
            </label>
            <input
              id="vault-passphrase-input"
              data-testid="vault-passphrase-input"
              type="password"
              autoComplete="off"
              className={css.input}
              value={unlockPassphrase}
              onChange={(e) => {
                setUnlockPassphrase(e.target.value)
                if (confirmingNewPassphrase) {
                  setConfirmingNewPassphrase(false)
                  setConfirmPassphrase('')
                }
              }}
              placeholder="Enter passphrase (min 8 characters)"
            />
          </div>
          {confirmingNewPassphrase ? (
            <div className={css.field}>
              <label htmlFor="vault-confirm-passphrase-input" className={css.label}>
                Confirm new Vault passphrase
              </label>
              <input
                id="vault-confirm-passphrase-input"
                data-testid="vault-confirm-passphrase-input"
                type="password"
                autoComplete="off"
                className={css.input}
                value={confirmPassphrase}
                onChange={(e) => setConfirmPassphrase(e.target.value)}
                placeholder="Re-enter passphrase to confirm"
              />
            </div>
          ) : null}
          <div className={css.actions}>
            <button
              type="submit"
              data-testid="vault-unlock-btn"
              className={`${css.btn} ${css.btnPrimary}`}
              disabled={unlockBusy}
            >
              <Icon name="lock" size={14} />
              <span>
                {unlockBusy
                  ? 'Unlocking…'
                  : confirmingNewPassphrase
                    ? 'Confirm & Create Vault'
                    : 'Unlock Vault'}
              </span>
            </button>
            {confirmingNewPassphrase ? (
              <button
                type="button"
                data-testid="vault-cancel-confirm-btn"
                className={css.btn}
                onClick={() => {
                  if (pendingSessionRef.current) {
                    pendingSessionRef.current.wipe()
                    pendingSessionRef.current = null
                  }
                  setConfirmingNewPassphrase(false)
                  setConfirmPassphrase('')
                  setError(null)
                }}
              >
                Cancel
              </button>
            ) : null}
          </div>
        </form>
      ) : (
        <>
          <div className={css.banner} data-testid="vault-unlocked-banner">
            <div className={css.bannerLeft}>
              <span className={css.statusPill}>
                <Icon name="shield" size={13} />
                <span>Unlocked · AES-256-GCM</span>
              </span>
              <span className={css.muted}>
                {items.length} item{items.length === 1 ? '' : 's'} in RAM
                {unreadableCount > 0 ? ` (${unreadableCount} encrypted with another passphrase)` : ''}
              </span>
            </div>
            <div className={css.actions}>
              <button
                type="button"
                className={`${css.btn} ${css.btnPrimary}`}
                data-testid="vault-add-btn"
                onClick={openAddForm}
              >
                <Icon name="plus" size={14} />
                <span>Add item</span>
              </button>
              <button
                type="button"
                className={css.btn}
                data-testid="vault-export-btn"
                onClick={() => {
                  resetAutoLockTimer()
                  closeEditor()
                  setTransferMode((m) => (m === 'export' ? 'none' : 'export'))
                  setTransferPassphrase('')
                }}
              >
                <Icon name="download" size={14} />
                <span>Export .nbvault</span>
              </button>
              <button
                type="button"
                className={css.btn}
                data-testid="vault-import-btn"
                onClick={() => {
                  resetAutoLockTimer()
                  closeEditor()
                  setTransferMode((m) => (m === 'import' ? 'none' : 'import'))
                  setTransferPassphrase('')
                }}
              >
                <Icon name="file" size={14} />
                <span>Import .nbvault</span>
              </button>
              <button
                type="button"
                className={`${css.btn} ${css.btnDanger}`}
                data-testid="vault-lock-btn"
                onClick={() => wipeAndLock('Vault locked and cleared from memory.')}
              >
                <Icon name="lock" size={14} />
                <span>Lock now</span>
              </button>
            </div>
          </div>

          {hasMoreItems ? (
            <div role="status" className={css.clipboardBanner} data-testid="vault-truncated-warning">
              <span>
                Showing the most recent {MAX_VAULT_CLIENT_ITEMS} encrypted items. Older items exist beyond the client display cap.
              </span>
            </div>
          ) : null}

          {clipboardCountdown !== null ? (
            <div role="status" className={css.clipboardBanner} data-testid="vault-clipboard-banner">
              <span>
                Copied <strong>{clipboardLabel}</strong> — clipboard auto-clears in {clipboardCountdown}s
              </span>
              <button
                type="button"
                className={css.btn}
                data-testid="vault-clear-clipboard-btn"
                onClick={() => void clearSensitiveClipboard()}
              >
                Clear clipboard now
              </button>
            </div>
          ) : null}

          {editorOpen ? (
            <form className={css.card} onSubmit={(e) => void handleSaveItem(e)} data-testid="vault-editor-form">
              <h3 style={{ margin: 0, fontSize: 15 }}>
                {editingId ? 'Edit encrypted item' : 'New encrypted item'}
              </h3>
              <div className={css.formRow}>
                <div className={css.field}>
                  <label htmlFor="vault-item-title" className={css.label}>Title</label>
                  <input
                    id="vault-item-title"
                    data-testid="vault-item-title"
                    type="text"
                    className={css.input}
                    value={formTitle}
                    disabled={saving}
                    onChange={(e) => {
                      handleEditorFieldChange()
                      setFormTitle(e.target.value)
                    }}
                    placeholder="e.g. Clinic Router Admin"
                    required
                  />
                </div>
                <div className={css.field}>
                  <label htmlFor="vault-item-category" className={css.label}>Category</label>
                  <select
                    id="vault-item-category"
                    data-testid="vault-item-category"
                    className={css.select}
                    value={formCategory}
                    disabled={saving}
                    onChange={(e) => {
                      handleEditorFieldChange()
                      setFormCategory(e.target.value as VaultCategory)
                    }}
                  >
                    <option value="credential">Credential</option>
                    <option value="note">Note</option>
                    <option value="recovery">Recovery</option>
                    <option value="document">Document</option>
                  </select>
                </div>
              </div>
              <div className={css.formRow}>
                <div className={css.field}>
                  <label htmlFor="vault-item-username" className={css.label}>Username / Identifier (optional)</label>
                  <input
                    id="vault-item-username"
                    data-testid="vault-item-username"
                    type="text"
                    autoComplete="off"
                    className={css.input}
                    value={formUsername}
                    disabled={saving}
                    onChange={(e) => {
                      handleEditorFieldChange()
                      setFormUsername(e.target.value)
                    }}
                    placeholder="e.g. admin@example.test"
                  />
                </div>
                <div className={css.field}>
                  <label htmlFor="vault-item-url" className={css.label}>URL (optional)</label>
                  <input
                    id="vault-item-url"
                    type="text"
                    className={css.input}
                    value={formUrl}
                    disabled={saving}
                    onChange={(e) => {
                      handleEditorFieldChange()
                      setFormUrl(e.target.value)
                    }}
                    placeholder="https://..."
                  />
                </div>
              </div>
              <div className={css.field}>
                <label htmlFor="vault-item-secret" className={css.label}>Secret / Encrypted Value</label>
                <input
                  id="vault-item-secret"
                  data-testid="vault-item-secret"
                  type="password"
                  autoComplete="off"
                  className={css.input}
                  value={formSecret}
                  disabled={saving}
                  onChange={(e) => {
                    handleEditorFieldChange()
                    setFormSecret(e.target.value)
                  }}
                  placeholder="Password, recovery phrase, or secret key"
                  required
                />
              </div>
              <div className={css.field}>
                <label htmlFor="vault-item-notes" className={css.label}>Encrypted Notes (optional)</label>
                <textarea
                  id="vault-item-notes"
                  className={css.textarea}
                  value={formNotes}
                  disabled={saving}
                  onChange={(e) => {
                    handleEditorFieldChange()
                    setFormNotes(e.target.value)
                  }}
                  placeholder="Additional private notes (encrypted before leaving your browser)"
                />
              </div>
              <div className={css.actions}>
                <button
                  type="submit"
                  data-testid="vault-save-btn"
                  className={`${css.btn} ${css.btnPrimary}`}
                  disabled={saving}
                >
                  {saving ? 'Encrypting…' : (editingId ? 'Save changes' : 'Encrypt & Save')}
                </button>
                <button
                  type="button"
                  className={css.btn}
                  disabled={saving}
                  onClick={closeEditor}
                >
                  Cancel
                </button>
              </div>
            </form>
          ) : null}

          {transferMode === 'export' ? (
            <form className={css.card} onSubmit={(e) => void handleExport(e)} data-testid="vault-export-form">
              <h3 style={{ margin: 0, fontSize: 15 }}>Export portable .nbvault bundle</h3>
              <p className={css.muted}>
                Wraps your encrypted vault envelopes in an outer AES-256-GCM + scrypt `.nbvault` file for offline backup.
                {' '}<strong>Use a separate transfer passphrase — never reuse your Vault unlock passphrase</strong>, because the server wraps the outer `.nbvault` container.
              </p>
              <div className={css.field}>
                <label htmlFor="vault-export-passphrase" className={css.label}>Separate transfer passphrase</label>
                <input
                  id="vault-export-passphrase"
                  data-testid="vault-export-passphrase"
                  type="password"
                  autoComplete="off"
                  className={css.input}
                  value={transferPassphrase}
                  onChange={(e) => {
                    resetAutoLockTimer()
                    setTransferPassphrase(e.target.value)
                  }}
                  placeholder="Min 8 characters (separate from Vault passphrase)"
                />
              </div>
              <div className={css.actions}>
                <button
                  type="submit"
                  data-testid="vault-export-submit"
                  className={`${css.btn} ${css.btnPrimary}`}
                  disabled={transferBusy}
                >
                  {transferBusy ? 'Exporting…' : 'Download .nbvault'}
                </button>
                <button type="button" className={css.btn} onClick={() => setTransferMode('none')}>
                  Cancel
                </button>
              </div>
            </form>
          ) : null}

          {transferMode === 'import' ? (
            <form className={css.card} onSubmit={(e) => void handleImport(e)} data-testid="vault-import-form">
              <h3 style={{ margin: 0, fontSize: 15 }}>Import .nbvault bundle</h3>
              <p className={css.muted}>
                Select a `.nbvault` backup file (or paste its JSON) and enter the separate transfer passphrase used when exporting.
                {' '}<strong>Never enter your Vault unlock passphrase here</strong> — the server unwraps only the outer `.nbvault` container, and duplicate items are skipped automatically.
              </p>
              <div className={css.field}>
                <label htmlFor="vault-import-file" className={css.label}>.nbvault file</label>
                <input
                  id="vault-import-file"
                  type="file"
                  accept=".nbvault,.json,application/json"
                  onChange={handleImportFileChange}
                />
              </div>
              <div className={css.field}>
                <label htmlFor="vault-import-json" className={css.label}>Or paste .nbvault JSON</label>
                <textarea
                  id="vault-import-json"
                  data-testid="vault-import-json"
                  className={css.textarea}
                  value={importJsonText}
                  onChange={(e) => {
                    resetAutoLockTimer()
                    setImportJsonText(e.target.value)
                  }}
                  placeholder='{"format":"nbvault","version":1,...}'
                />
              </div>
              <div className={css.field}>
                <label htmlFor="vault-import-passphrase" className={css.label}>Separate transfer passphrase</label>
                <input
                  id="vault-import-passphrase"
                  data-testid="vault-import-passphrase"
                  type="password"
                  autoComplete="off"
                  className={css.input}
                  value={transferPassphrase}
                  onChange={(e) => {
                    resetAutoLockTimer()
                    setTransferPassphrase(e.target.value)
                  }}
                  placeholder="Enter the export transfer passphrase"
                />
              </div>
              <div className={css.actions}>
                <button
                  type="submit"
                  data-testid="vault-import-submit"
                  className={`${css.btn} ${css.btnPrimary}`}
                  disabled={transferBusy}
                >
                  {transferBusy ? 'Importing…' : 'Import bundle'}
                </button>
                <button type="button" className={css.btn} onClick={() => setTransferMode('none')}>
                  Cancel
                </button>
              </div>
            </form>
          ) : null}

          <div className={css.toolbar}>
            <div className={css.chips} role="tablist" aria-label="Vault categories">
              {CATEGORIES.map((cat) => (
                <button
                  key={cat.key}
                  type="button"
                  role="tab"
                  aria-selected={categoryFilter === cat.key}
                  className={`${css.chip} ${categoryFilter === cat.key ? css.chipActive : ''}`}
                  onClick={() => {
                    resetAutoLockTimer()
                    setCategoryFilter(cat.key)
                  }}
                >
                  {cat.label}
                </button>
              ))}
            </div>
            <input
              type="search"
              aria-label="Search decrypted vault items"
              data-testid="vault-search-input"
              className={`${css.input} ${css.searchInput}`}
              value={searchQuery}
              onChange={(e) => {
                resetAutoLockTimer()
                setSearchQuery(e.target.value)
              }}
              placeholder="Filter unlocked items locally…"
            />
          </div>

          {visibleItems.length === 0 ? (
            <div className={css.card} data-testid="vault-empty-state">
              <p className={css.muted}>
                {items.length === 0
                  ? 'No encrypted items yet. Click “Add item” to store a password, recovery key, or private note.'
                  : 'No unlocked vault items match your current filter.'}
              </p>
            </div>
          ) : (
            <ul className={css.list} data-testid="vault-item-list">
              {visibleItems.map((item) => {
                const isRevealed = Boolean(revealedIds[item.id])
                return (
                  <li key={item.id} className={css.itemCard} data-testid={`vault-item-${item.id}`}>
                    <div className={css.itemHeader}>
                      <div className={css.itemTitleRow}>
                        <h3 className={css.itemTitle}>{item.payload.title}</h3>
                        <span className={css.catBadge}>{item.category}</span>
                      </div>
                      <div className={css.actions}>
                        <button
                          type="button"
                          className={css.btn}
                          data-testid={`vault-edit-${item.id}`}
                          onClick={() => openEditForm(item)}
                        >
                          <Icon name="edit" size={13} />
                          <span>Edit</span>
                        </button>
                        {confirmDeleteId === item.id ? (
                          <>
                            <button
                              type="button"
                              className={`${css.btn} ${css.btnDanger}`}
                              data-testid={`vault-confirm-delete-${item.id}`}
                              onClick={() => void handleDeleteItem(item.id)}
                            >
                              <Icon name="trash" size={13} />
                              <span>Confirm delete</span>
                            </button>
                            <button
                              type="button"
                              className={css.btn}
                              data-testid={`vault-cancel-delete-${item.id}`}
                              onClick={() => {
                                resetAutoLockTimer()
                                setConfirmDeleteId(null)
                              }}
                            >
                              <span>Cancel</span>
                            </button>
                          </>
                        ) : (
                          <button
                            type="button"
                            className={`${css.btn} ${css.btnDanger}`}
                            data-testid={`vault-delete-${item.id}`}
                            onClick={() => {
                              resetAutoLockTimer()
                              setConfirmDeleteId(item.id)
                            }}
                          >
                            <Icon name="trash" size={13} />
                            <span>Delete</span>
                          </button>
                        )}
                      </div>
                    </div>

                    {item.payload.username ? (
                      <div className={css.metaRow}>
                        <span>Username: <strong>{item.payload.username}</strong></span>
                      </div>
                    ) : null}

                    <div className={css.secretRow}>
                      <span className={css.secretValue} data-testid={`vault-secret-value-${item.id}`}>
                        {isRevealed ? item.payload.secret : '••••••••••••'}
                      </span>
                      <div className={css.actions}>
                        <button
                          type="button"
                          className={css.btn}
                          aria-label={isRevealed ? 'Hide secret' : 'Show secret'}
                          data-testid={`vault-toggle-reveal-${item.id}`}
                          onClick={() => {
                            resetAutoLockTimer()
                            setRevealedIds((prev) => ({ ...prev, [item.id]: !prev[item.id] }))
                          }}
                        >
                          <Icon name={isRevealed ? 'eyeOff' : 'eye'} size={13} />
                          <span>{isRevealed ? 'Hide' : 'Show'}</span>
                        </button>
                        <button
                          type="button"
                          className={css.btn}
                          data-testid={`vault-copy-${item.id}`}
                          onClick={() => void handleCopySensitive(item.payload.secret, item.payload.title)}
                        >
                          <Icon name="copy" size={13} />
                          <span>Copy</span>
                        </button>
                      </div>
                    </div>

                    {item.payload.notes ? (
                      <p className={css.muted} style={{ whiteSpace: 'pre-wrap' }}>
                        {item.payload.notes}
                      </p>
                    ) : null}

                    <div className={css.metaRow}>
                      {item.payload.url ? <span>{item.payload.url}</span> : null}
                      <span>Updated {formatLocalTime(item.updated_at)}</span>
                    </div>
                  </li>
                )
              })}
            </ul>
          )}
        </>
      )}
    </div>
  )
}
