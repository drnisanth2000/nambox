// Shared clipboard copy helper for Snippets with optional 30-second auto-clear for `sensitive` items.
// Module-level shared ownership ensures Snippets screen and SnippetsQuickPop never clobber each
// other's clipboard copies or countdowns. Preserves sensitive expiration when a replacement copy
// fails, verifies clear results before relinquishing ownership, cleans up late-settling invalidated
// sensitive writes, and avoids erasing a newer external clipboard value when readText is available.
import { useCallback, useEffect, useRef, useState } from 'react'
import { CF_REAUTH_EVENT } from '../../api/http/transport'
import type { SnippetSensitivity } from '../../api/snippets'

export const SENSITIVE_CLIPBOARD_CLEAR_SECONDS = 30

export interface ClipboardCopyState {
  copiedKey: string | null
  copiedLabel: string | null
  copyFailed: boolean
  isSensitive: boolean
  clearCountdownSec: number | null
  autoClearSensitive: boolean
  setAutoClearSensitive: (enabled: boolean) => void
  copyText: (text: string, opts: { key: string; label: string; sensitivity: SnippetSensitivity }) => Promise<boolean>
  clearClipboardNow: () => Promise<void>
}

async function writeToClipboard(text: string): Promise<boolean> {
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

async function readFromClipboard(): Promise<string | null> {
  if (typeof navigator !== 'undefined' && navigator.clipboard && typeof navigator.clipboard.readText === 'function') {
    try {
      return await navigator.clipboard.readText()
    } catch {
      return null
    }
  }
  return null
}

// ---------------------------------------------------------------------------
// Module-level shared clipboard controller (single source of clipboard truth)
// ---------------------------------------------------------------------------
interface SharedClipboardSnapshot {
  copiedKey: string | null
  copiedLabel: string | null
  copyFailed: boolean
  isSensitive: boolean
  clearCountdownSec: number | null
}

let sharedOwnerToken = 0
let sharedIssuedSeq = 0
let sharedLatestCompletedSeq = 0
let sharedAuthEpoch = 0
let sharedActiveOwnerInstanceId: number | null = null
let sharedOwnedSensitive = false
let sharedOwnedAutoClear = false
let sharedOwnedText: string | null = null
let sharedNextInstanceId = 1

let sharedBadgeTimer: ReturnType<typeof setTimeout> | null = null
let sharedCountdownInterval: ReturnType<typeof setInterval> | null = null
let sharedAuthListenersBound = false

let sharedSnapshot: SharedClipboardSnapshot = {
  copiedKey: null,
  copiedLabel: null,
  copyFailed: false,
  isSensitive: false,
  clearCountdownSec: null,
}

const subscribers = new Set<(snap: SharedClipboardSnapshot) => void>()

function emitSnapshot(next: SharedClipboardSnapshot): void {
  sharedSnapshot = next
  for (const fn of subscribers) {
    fn(sharedSnapshot)
  }
}

function stopBadgeTimer(): void {
  if (sharedBadgeTimer !== null) {
    clearTimeout(sharedBadgeTimer)
    sharedBadgeTimer = null
  }
}

function stopCountdownTimer(): void {
  if (sharedCountdownInterval !== null) {
    clearInterval(sharedCountdownInterval)
    sharedCountdownInterval = null
  }
}

/**
 * Attempts to clear the clipboard only if `expectedToken` is still the active owner (or if
 * `expectedToken === null`, clears whatever sensitive content is currently owned).
 * If `navigator.clipboard.readText` is available and confirms the clipboard already contains
 * different text, relinquishes ownership without overwriting the user's newer clipboard value.
 * Returns `true` if cleared or superseded externally; `false` if clearing failed (ownership kept).
 */
async function clearOwnedClipboard(expectedToken: number | null): Promise<boolean> {
  if (expectedToken !== null && expectedToken !== sharedOwnerToken) {
    return true
  }
  if (!sharedOwnedSensitive) {
    return true
  }

  const targetText = sharedOwnedText
  const tokenBeforeRead = sharedOwnerToken
  if (targetText !== null) {
    const currentText = await readFromClipboard()
    if (expectedToken !== null && expectedToken !== sharedOwnerToken) return true
    if (tokenBeforeRead !== sharedOwnerToken) return true
    if (currentText !== null && currentText !== targetText) {
      // User already copied something else externally — do not erase their newer clipboard.
      stopCountdownTimer()
      sharedOwnedSensitive = false
      sharedOwnedAutoClear = false
      sharedOwnedText = null
      sharedActiveOwnerInstanceId = null
      return true
    }
  }

  const tokenBeforeWrite = sharedOwnerToken
  const ok = await writeToClipboard('')
  if (tokenBeforeWrite !== sharedOwnerToken) {
    // A newer copy took ownership while clearing was in flight.
    return true
  }
  if (!ok) {
    // Retain sensitive ownership so subsequent manual/auth/unmount attempts can retry.
    return false
  }

  stopCountdownTimer()
  sharedOwnedSensitive = false
  sharedOwnedAutoClear = false
  sharedOwnedText = null
  sharedActiveOwnerInstanceId = null
  return true
}

function handleSharedAuthWipe(): void {
  sharedAuthEpoch += 1
  stopBadgeTimer()
  stopCountdownTimer()
  const hadSensitive = sharedOwnedSensitive
  const tokenAtEvent = sharedOwnerToken
  if (hadSensitive) {
    void clearOwnedClipboard(tokenAtEvent).then((cleared) => {
      if (!cleared) {
        emitSnapshot({
          copiedKey: null,
          copiedLabel: 'Could not clear clipboard',
          copyFailed: true,
          isSensitive: true,
          clearCountdownSec: null,
        })
      }
    })
  }
  emitSnapshot({
    copiedKey: null,
    copiedLabel: null,
    copyFailed: false,
    isSensitive: false,
    clearCountdownSec: null,
  })
}

function ensureSharedAuthListeners(): void {
  if (sharedAuthListenersBound || typeof window === 'undefined') return
  sharedAuthListenersBound = true
  window.addEventListener('nambox:unauthorized', handleSharedAuthWipe)
  window.addEventListener('nambox:logout', handleSharedAuthWipe)
  window.addEventListener(CF_REAUTH_EVENT, handleSharedAuthWipe)
}

/** Test-only reset helper (not called in production). */
export function _resetSharedSnippetClipboardForTests(): void {
  stopBadgeTimer()
  stopCountdownTimer()
  sharedOwnerToken = 0
  sharedIssuedSeq = 0
  sharedLatestCompletedSeq = 0
  sharedAuthEpoch = 0
  sharedActiveOwnerInstanceId = null
  sharedOwnedSensitive = false
  sharedOwnedAutoClear = false
  sharedOwnedText = null
  sharedSnapshot = {
    copiedKey: null,
    copiedLabel: null,
    copyFailed: false,
    isSensitive: false,
    clearCountdownSec: null,
  }
}

export function useSnippetClipboard(initialAutoClear = true): ClipboardCopyState {
  const [autoClearSensitive, setAutoClearSensitive] = useState(initialAutoClear)
  const [snap, setSnap] = useState<SharedClipboardSnapshot>(() => sharedSnapshot)

  const instanceIdRef = useRef<number>(0)
  if (instanceIdRef.current === 0) {
    instanceIdRef.current = sharedNextInstanceId++
  }
  const mountedRef = useRef<boolean>(true)

  useEffect(() => {
    mountedRef.current = true
    ensureSharedAuthListeners()
    subscribers.add(setSnap)
    setSnap(sharedSnapshot)
    const myId = instanceIdRef.current
    return () => {
      mountedRef.current = false
      subscribers.delete(setSnap)
      // On unmount, only clear if THIS instance still owns a sensitive copy with auto-clear enabled.
      if (sharedActiveOwnerInstanceId === myId && sharedOwnedSensitive && sharedOwnedAutoClear) {
        const tokenAtUnmount = sharedOwnerToken
        stopCountdownTimer()
        if (tokenAtUnmount === sharedOwnerToken) {
          emitSnapshot({
            copiedKey: null,
            copiedLabel: null,
            copyFailed: false,
            isSensitive: false,
            clearCountdownSec: null,
          })
        }
        void clearOwnedClipboard(tokenAtUnmount)
      }
    }
  }, [])

  const clearClipboardNow = useCallback(async () => {
    stopBadgeTimer()
    const tokenAtStart = sharedOwnerToken
    const ok = sharedOwnedSensitive
      ? await clearOwnedClipboard(tokenAtStart)
      : await writeToClipboard('')

    if (tokenAtStart !== sharedOwnerToken) return

    if (!ok) {
      emitSnapshot({
        ...sharedSnapshot,
        copiedKey: null,
        copyFailed: true,
        copiedLabel: 'Could not clear clipboard',
      })
      return
    }

    stopCountdownTimer()
    emitSnapshot({
      copiedKey: null,
      copiedLabel: 'Clipboard cleared',
      copyFailed: false,
      isSensitive: false,
      clearCountdownSec: null,
    })
    sharedBadgeTimer = setTimeout(() => {
      emitSnapshot({ ...sharedSnapshot, copiedLabel: null, copyFailed: false })
    }, 2000)
  }, [])

  const copyText = useCallback(
    async (text: string, opts: { key: string; label: string; sensitivity: SnippetSensitivity }) => {
      const myInstanceId = instanceIdRef.current
      const mySeq = ++sharedIssuedSeq
      const startAuthEpoch = sharedAuthEpoch
      const isSensitiveCopy = opts.sensitivity === 'sensitive'
      const wantsAutoClear = isSensitiveCopy && autoClearSensitive

      // Do NOT stop an existing sensitive countdown before the replacement write succeeds!
      const ok = await writeToClipboard(text)

      // Check if this copy was invalidated while in flight (auth loss, unmount with auto-clear, or a later-issued copy already settled).
      const authChanged = startAuthEpoch !== sharedAuthEpoch
      const supersededByLaterCopy = mySeq < sharedLatestCompletedSeq
      const unmountedSensitiveAutoClear = !mountedRef.current && wantsAutoClear

      if (authChanged || unmountedSensitiveAutoClear) {
        // If our sensitive write actually succeeded and no later-issued copy took ownership, clean it up now!
        if (ok && isSensitiveCopy && !supersededByLaterCopy) {
          sharedLatestCompletedSeq = mySeq
          const cleanupToken = ++sharedOwnerToken
          sharedOwnedSensitive = true
          sharedOwnedAutoClear = wantsAutoClear
          sharedOwnedText = text
          sharedActiveOwnerInstanceId = null
          void clearOwnedClipboard(cleanupToken)
        }
        return ok
      }

      if (supersededByLaterCopy) {
        // A later-issued copy already succeeded; do not clobber its ownership or UI state.
        return ok
      }

      if (!ok) {
        // Replacement copy failed: preserve any existing sensitive countdown & ownership!
        stopBadgeTimer()
        emitSnapshot({
          ...sharedSnapshot,
          copiedKey: null,
          copyFailed: true,
          copiedLabel: 'Could not copy to clipboard',
        })
        sharedBadgeTimer = setTimeout(() => {
          emitSnapshot({
            ...sharedSnapshot,
            copiedLabel: sharedOwnedSensitive && sharedSnapshot.clearCountdownSec !== null
              ? sharedSnapshot.copiedLabel
              : null,
            copyFailed: false,
          })
        }, 2500)
        return false
      }

      // Replacement write succeeded — now safely transfer ownership and replace any old timers.
      sharedLatestCompletedSeq = mySeq
      stopBadgeTimer()
      stopCountdownTimer()
      const myToken = ++sharedOwnerToken
      sharedActiveOwnerInstanceId = myInstanceId
      sharedOwnedSensitive = isSensitiveCopy
      sharedOwnedAutoClear = wantsAutoClear
      sharedOwnedText = isSensitiveCopy ? text : null

      if (wantsAutoClear) {
        let remaining = SENSITIVE_CLIPBOARD_CLEAR_SECONDS
        emitSnapshot({
          copiedKey: opts.key,
          copiedLabel: opts.label,
          copyFailed: false,
          isSensitive: true,
          clearCountdownSec: remaining,
        })
        sharedCountdownInterval = setInterval(() => {
          if (sharedOwnerToken !== myToken) {
            stopCountdownTimer()
            return
          }
          remaining -= 1
          if (remaining <= 0) {
            stopCountdownTimer()
            void clearOwnedClipboard(myToken).then((cleared) => {
              if (sharedOwnerToken !== myToken) return
              if (!cleared) {
                emitSnapshot({
                  copiedKey: null,
                  copiedLabel: 'Could not auto-clear clipboard',
                  copyFailed: true,
                  isSensitive: true,
                  clearCountdownSec: null,
                })
                return
              }
              emitSnapshot({
                copiedKey: null,
                copiedLabel: 'Sensitive clipboard auto-cleared',
                copyFailed: false,
                isSensitive: false,
                clearCountdownSec: null,
              })
              sharedBadgeTimer = setTimeout(() => {
                if (sharedOwnerToken === myToken) {
                  emitSnapshot({ ...sharedSnapshot, copiedLabel: null })
                }
              }, 2500)
            })
          } else {
            emitSnapshot({
              ...sharedSnapshot,
              clearCountdownSec: remaining,
            })
          }
        }, 1000)
      } else {
        emitSnapshot({
          copiedKey: opts.key,
          copiedLabel: opts.label,
          copyFailed: false,
          isSensitive: isSensitiveCopy,
          clearCountdownSec: null,
        })
        sharedBadgeTimer = setTimeout(() => {
          if (sharedOwnerToken === myToken) {
            emitSnapshot({ ...sharedSnapshot, copiedKey: null, copiedLabel: null })
          }
        }, 2200)
      }

      return true
    },
    [autoClearSensitive],
  )

  return {
    copiedKey: snap.copiedKey,
    copiedLabel: snap.copiedLabel,
    copyFailed: snap.copyFailed,
    isSensitive: snap.isSensitive,
    clearCountdownSec: snap.clearCountdownSec,
    autoClearSensitive,
    setAutoClearSensitive,
    copyText,
    clearClipboardNow,
  }
}
