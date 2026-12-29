// Shared clipboard copy helper for Snippets with optional 30-second auto-clear for `sensitive` items.
import { useCallback, useEffect, useRef, useState } from 'react'
import type { SnippetSensitivity } from '../../api/snippets'

export const SENSITIVE_CLIPBOARD_CLEAR_SECONDS = 30

export interface ClipboardCopyState {
  copiedKey: string | null
  copiedLabel: string | null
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
  const [isSensitive, setIsSensitive] = useState(false)
  const [clearCountdownSec, setClearCountdownSec] = useState<number | null>(null)

  const badgeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const countdownIntervalRef = useRef<ReturnType<typeof setInterval> | null>(null)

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

  useEffect(() => {
    return () => stopTimers()
  }, [stopTimers])

  const clearClipboardNow = useCallback(async () => {
    stopTimers()
    await writeToClipboard('')
    setClearCountdownSec(null)
    setCopiedKey(null)
    setCopiedLabel('Clipboard cleared')
    setIsSensitive(false)
    badgeTimerRef.current = setTimeout(() => {
      setCopiedLabel(null)
    }, 2000)
  }, [stopTimers])

  const copyText = useCallback(
    async (text: string, opts: { key: string; label: string; sensitivity: SnippetSensitivity }) => {
      stopTimers()
      const ok = await writeToClipboard(text)
      setCopiedKey(opts.key)
      setCopiedLabel(opts.label)
      setIsSensitive(opts.sensitivity === 'sensitive')

      if (opts.sensitivity === 'sensitive' && autoClearSensitive) {
        let remaining = SENSITIVE_CLIPBOARD_CLEAR_SECONDS
        setClearCountdownSec(remaining)
        countdownIntervalRef.current = setInterval(() => {
          remaining -= 1
          if (remaining <= 0) {
            if (countdownIntervalRef.current !== null) {
              clearInterval(countdownIntervalRef.current)
              countdownIntervalRef.current = null
            }
            void writeToClipboard('')
            setClearCountdownSec(null)
            setCopiedKey(null)
            setCopiedLabel('Sensitive clipboard auto-cleared')
            setIsSensitive(false)
            badgeTimerRef.current = setTimeout(() => {
              setCopiedLabel(null)
            }, 2500)
          } else {
            setClearCountdownSec(remaining)
          }
        }, 1000)
      } else {
        setClearCountdownSec(null)
        badgeTimerRef.current = setTimeout(() => {
          setCopiedKey(null)
          setCopiedLabel(null)
        }, 2200)
      }

      return ok
    },
    [autoClearSensitive, stopTimers],
  )

  return {
    copiedKey,
    copiedLabel,
    isSensitive,
    clearCountdownSec,
    autoClearSensitive,
    setAutoClearSensitive,
    copyText,
    clearClipboardNow,
  }
}
