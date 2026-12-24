// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { NewModal } from './index'
import type { CapturePayload, CaptureReceipt } from '../../api/capture'

describe('GB10 CaptureTab inside NewModal', () => {
  afterEach(() => {
    cleanup()
    vi.restoreAllMocks()
  })

  it('submits a 2-second zero-field capture, preserves draft across tab switches, and reuses per-intent idempotency key on retry', async () => {
    const keys: string[] = []
    let failFirst = true
    const onCapture = vi.fn(async (payload: CapturePayload, key?: string): Promise<CaptureReceipt> => {
      if (key) keys.push(key)
      if (failFirst) {
        failFirst = false
        throw new Error('Temporary network hiccup')
      }
      return {
        record_id: '01950000-0000-7000-8000-000000000501',
        version_id: '01950000-0000-7000-8000-000000000502',
        event_id: '01950000-0000-7000-8000-000000000503',
        content_hash: 'b'.repeat(64),
        title: payload.title ?? payload.text.slice(0, 40),
        kind: 'note',
        record_kind: 'capture',
        source_channel: 'web_modal',
        inbox_state: 'triage',
        created_at: '2026-12-23T18:00:00.000Z',
      }
    })

    render(
      <NewModal
        open
        initialTab="capture"
        emailProps={{ sendAsIdentities: [] }}
        captureProps={{ onCapture }}
      />,
    )

    // Zero-field default: optional fields hidden until expanded
    expect(screen.queryByTestId('capture-options-panel')).toBeNull()
    const submitBtn = screen.getByTestId('capture-submit-btn') as HTMLButtonElement
    expect(submitBtn.disabled).toBe(true)

    // Type draft, switch to Email tab and back -> draft is preserved!
    const textarea = screen.getByTestId('capture-textarea') as HTMLTextAreaElement
    fireEvent.change(textarea, { target: { value: 'Call Apex Diagnostics about Ref 4471' } })
    fireEvent.click(screen.getByTestId('new-modal-tab-email'))
    fireEvent.click(screen.getByTestId('new-modal-tab-capture'))
    expect((screen.getByTestId('capture-textarea') as HTMLTextAreaElement).value).toBe(
      'Call Apex Diagnostics about Ref 4471',
    )

    // First attempt fails -> honest error shown, draft preserved
    fireEvent.click(submitBtn)
    await waitFor(() => expect(screen.getByTestId('capture-error').textContent).toContain('Temporary network hiccup'))
    expect((screen.getByTestId('capture-textarea') as HTMLTextAreaElement).value).toBe(
      'Call Apex Diagnostics about Ref 4471',
    )

    // Retry without changing inputs -> same Idempotency-Key reused, succeeds and clears draft
    fireEvent.click(submitBtn)
    await waitFor(() => expect(screen.getByTestId('capture-status').textContent).toContain('Call Apex Diagnostics'))
    expect(keys).toHaveLength(2)
    expect(keys[0]).toBe(keys[1])
    expect((screen.getByTestId('capture-textarea') as HTMLTextAreaElement).value).toBe('')
  })

  it('dispatches nambox:unauthorized on 401 when posting to /api/v1/capture', async () => {
    const unauthorizedListener = vi.fn()
    window.addEventListener('nambox:unauthorized', unauthorizedListener)

    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        new Response(JSON.stringify({ code: 'unauthenticated', message: 'Session expired' }), {
          status: 401,
          headers: { 'Content-Type': 'application/json' },
        }),
      ),
    )

    render(
      <NewModal
        open
        initialTab="capture"
        emailProps={{ sendAsIdentities: [] }}
      />,
    )

    fireEvent.change(screen.getByTestId('capture-textarea'), {
      target: { value: 'Note that triggers 401' },
    })
    fireEvent.click(screen.getByTestId('capture-submit-btn'))

    await waitFor(() => expect(screen.getByTestId('capture-error').textContent).toContain('Session expired'))
    expect(unauthorizedListener).toHaveBeenCalledTimes(1)

    window.removeEventListener('nambox:unauthorized', unauthorizedListener)
  })

  it('uses plain user copy with a Settings link for iPhone Shortcut and closes modal on click (#11, Major #4)', () => {
    const onClose = vi.fn()
    render(
      <NewModal
        open
        initialTab="capture"
        onClose={onClose}
        emailProps={{ sendAsIdentities: [] }}
      />,
    )

    const form = screen.getByTestId('capture-tab-form')
    expect(form.textContent).toContain('Capture a quick note, link, or follow-up straight to your Inbox.')
    expect(form.textContent).not.toMatch(/\/api\/v1\/capture/i)
    expect(form.textContent).not.toMatch(/Bearer token/i)
    expect(form.textContent).not.toMatch(/Zero-field default/i)

    const settingsLink = screen.getByTestId('capture-shortcut-settings-link') as HTMLAnchorElement
    expect(settingsLink.textContent).toContain('Set up iPhone Shortcut in Settings')
    expect(settingsLink.getAttribute('href')).toBe('/settings')
    fireEvent.click(settingsLink, { ctrlKey: true })
    expect(onClose).toHaveBeenCalledTimes(0)
    fireEvent.click(settingsLink)
    expect(onClose).toHaveBeenCalledTimes(1)
  })
})
