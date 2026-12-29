// Shared clipboard copy helper for Snippets with optional 30-second auto-clear for `sensitive` items.
// Clears sensitive clipboard immediately on unmount, logout, 401, or CF Access re-auth expiry,
// guards against stale/unmounted async copy completions, and reports clipboard write failures honestly.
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

export function useSnippetClipboard(initialAutoClear = true): ClipboardCopyState {
  const [autoClearSensitive, setAutoClearSensitive] = useState(initialAutoClear)
  const [copiedKey, setCopiedKey] = useState<string | null>(null)
  const [copiedLabel, setCopiedLabel] = useState<string | null>(null)
  const [copyFailed, setCopyFailed] = useState(false)
  const [isSensitive, setIsSensitive] = useState(false)
  const [clearCountdownSec, setClearCountdownSec] = useState<number | null>(null)

  const badgeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const countdownIntervalRef = useRef<ReturnType<typeof setInterval> | null>(null)
  const hasSensitiveClipboardRef = useRef<boolean>(false)
  const mountedRef = useRef<boolean>(true)
  const copyGenRef = useRef<number>(0)

  const stopTimers = useCallback(() => {
    if (badgeTimerRef.current !== null) {
      clearTimeout(badgeTimerRef.current)
      badgeTimerRef.current = null
    }
    if (countdownIntervalRef.current !== null) {
      clearInterval(countdownIntervalRef.current)
      countdownIntervalRef.current = null
    }
  }, [])

  const wipeSensitiveClipboardIfNeeded = useCallback(() => {
    stopTimers()
    if (hasSensitiveClipboardRef.current) {
      hasSensitiveClipboardRef.current = false
      void writeToClipboard('')
    }
    if (mountedRef.current) {
      setClearCountdownSec(null)
      setCopiedKey(null)
      setCopiedLabel(null)
      setCopyFailed(false)
      setIsSensitive(false)
    }
  }, [stopTimers])

  useEffect(() => {
    mountedRef.current = true
    const onAuthWipe = () => {
      copyGenRef.current += 1
      wipeSensitiveClipboardIfNeeded()
    }
    window.addEventListener('nambox:unauthorized', onAuthWipe)
    window.addEventListener('nambox:logout', onAuthWipe)
    window.addEventListener(CF_REAUTH_EVENT, onAuthWipe)
    return () => {
      mountedRef.current = false
      copyGenRef.current += 1
      window.removeEventListener('nambox:unauthorized', onAuthWipe)
      window.removeEventListener('nambox:logout', onAuthWipe)
      window.removeEventListener(CF_REAUTH_EVENT, onAuthWipe)
      stopTimers()
      if (hasSensitiveClipboardRef.current) {
        hasSensitiveClipboardRef.current = false
        void writeToClipboard('')
      }
    }
  }, [stopTimers, wipeSensitiveClipboardIfNeeded])

  const clearClipboardNow = useCallback(async () => {
    const gen = ++copyGenRef.current
    stopTimers()
    hasSensitiveClipboardRef.current = false
    await writeToClipboard('')
    if (!mountedRef.current || gen !== copyGenRef.current) return
    setClearCountdownSec(null)
    setCopiedKey(null)
    setCopyFailed(false)
    setCopiedLabel('Clipboard cleared')
    setIsSensitive(false)
    badgeTimerRef.current = setTimeout(() => {
      if (mountedRef.current) setCopiedLabel(null)
    }, 2000)
  }, [stopTimers])

  const copyText = useCallback(
    async (text: string, opts: { key: string; label: string; sensitivity: SnippetSensitivity }) => {
      const gen = ++copyGenRef.current
      stopTimers()
      const ok = await writeToClipboard(text)
      if (!mountedRef.current || gen !== copyGenRef.current) {
        return ok
      }

      if (!ok) {
        setCopiedKey(null)
        setCopyFailed(true)
        setCopiedLabel('Could not copy to clipboard')
        setIsSensitive(false)
        setClearCountdownSec(null)
        badgeTimerRef.current = setTimeout(() => {
          if (mountedRef.current) {
            setCopiedLabel(null)
            setCopyFailed(false)
          }
        }, 2500)
        return false
      }

      setCopyFailed(false)
      setCopiedKey(opts.key)
      setCopiedLabel(opts.label)
      const sensitive = opts.sensitivity === 'sensitive'
      setIsSensitive(sensitive)
      hasSensitiveClipboardRef.current = sensitive

      if (sensitive && autoClearSensitive) {
        let remaining = SENSITIVE_CLIPBOARD_CLEAR_SECONDS
        setClearCountdownSec(remaining)
        countdownIntervalRef.current = setInterval(() => {
          remaining -= 1
          if (remaining <= 0) {
            if (countdownIntervalRef.current !== null) {
              clearInterval(countdownIntervalRef.current)
              countdownIntervalRef.current = null
            }
            hasSensitiveClipboardRef.current = false
            void writeToClipboard('')
            if (!mountedRef.current) return
            setClearCountdownSec(null)
            setCopiedKey(null)
            setCopiedLabel('Sensitive clipboard auto-cleared')
            setIsSensitive(false)
            badgeTimerRef.current = setTimeout(() => {
              if (mountedRef.current) setCopiedLabel(null)
            }, 2500)
          } else if (mountedRef.current) {
            setClearCountdownSec(remaining)
          }
        }, 1000)
      } else {
        setClearCountdownSec(null)
        badgeTimerRef.current = setTimeout(() => {
          if (mountedRef.current) {
            setCopiedKey(null)
            setCopiedLabel(null)
          }
        }, 2200)
      }

      return true
    },
    [autoClearSensitive, stopTimers],
  )

  return {
    copiedKey,
    copiedLabel,
    copyFailed,
    isSensitive,
    clearCountdownSec,
    autoClearSensitive,
    setAutoClearSensitive,
    copyText,
    clearClipboardNow,
  }
}
