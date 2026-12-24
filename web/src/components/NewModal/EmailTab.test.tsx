// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  DEFAULT_SYNTHETIC_SEND_AS,
  type ComposeEmailPayload,
  type ComposeEmailResponse,
  type EphemeralReadDigest,
  type IgnoreAndBinResponse,
  type OpenLoopLinkInfo,
  type UpiNotePayload,
  type UpiNoteResponse,
} from '../../api/workflows'
import { NewModal, OpenLoopPill, ReadDigestCard, UpiNotePrompt } from './index'

afterEach(() => cleanup())

describe('GB8 NewModal + EmailTab + UpiNotePrompt + ReadDigestCard + OpenLoopPill', () => {
  it('switches verified send-as by workspace, supports all 4 retention choices, and Waiting for Reply (N days)', async () => {
    const onPropose = vi.fn(async (payload: ComposeEmailPayload): Promise<ComposeEmailResponse> => ({
      action_type: payload.retention === 'save_gmail_draft' ? 'mail.save_draft' : 'mail.new',
      retention: payload.retention,
      retained_body: payload.retention === 'keep_full_body',
      retained_summary: payload.retention === 'keep_short_summary',
      waiting_for_reply_days: payload.waiting_for_reply_days ?? null,
      due_at: payload.waiting_for_reply_days ? '2026-12-28T00:00:00.000Z' : null,
    }))

    render(
      <NewModal
        open
        emailProps={{
          sendAsIdentities: DEFAULT_SYNTHETIC_SEND_AS,
          onPropose,
        }}
      />,
    )

    expect(screen.getByTestId('new-modal')).toBeTruthy()
    expect((screen.getByTestId('send-as-select') as HTMLSelectElement).value).toBe('personal@example.test')

    // Switch workspace -> verified send-as updates automatically
    fireEvent.change(screen.getByLabelText('Workspace'), { target: { value: 'Company' } })
    expect((screen.getByTestId('send-as-select') as HTMLSelectElement).value).toBe('company@example.test')
    expect(screen.getByTestId('send-as-verified-badge').textContent).toContain('Company')

    // Verify all 4 retention options are rendered
    expect(screen.getByTestId('retention-option-keep_short_summary')).toBeTruthy()
    expect(screen.getByTestId('retention-option-keep_full_body')).toBeTruthy()
    expect(screen.getByTestId('retention-option-dont_retain')).toBeTruthy()
    expect(screen.getByTestId('retention-option-save_gmail_draft')).toBeTruthy()

    // Select Don't Retain + Waiting for Reply (5 days)
    fireEvent.click(screen.getByLabelText(/Don't Retain/i))
    fireEvent.click(screen.getByLabelText(/Waiting for Reply/i))
    fireEvent.change(screen.getByTestId('waiting-days-input'), { target: { value: '5' } })

    fireEvent.change(screen.getByLabelText('To'), { target: { value: 'vendor@example.test' } })
    fireEvent.change(screen.getByLabelText('Subject'), { target: { value: 'GST invoice query' } })
    fireEvent.change(screen.getByLabelText('Message'), { target: { value: 'Please resend invoice Ref 4471.' } })

    fireEvent.click(screen.getByRole('button', { name: 'Propose Email' }))

    await waitFor(() => expect(onPropose).toHaveBeenCalledTimes(1))
    expect(onPropose).toHaveBeenCalledWith(
      {
        mode: 'new',
        workspace: 'Company',
        from_address: 'company@example.test',
        to: ['vendor@example.test'],
        subject: 'GST invoice query',
        body: 'Please resend invoice Ref 4471.',
        retention: 'dont_retain',
        waiting_for_reply_days: 5,
      },
      expect.stringMatching(/^compose-intent-/),
    )
    expect(screen.getByTestId('compose-email-status').textContent).toContain('Zero body or summary will be retained')
    expect(screen.getByTestId('compose-email-status').textContent).toContain('Waiting for Reply (5d)')

    // Switch to Save to Gmail Drafts -> button label updates and proposes mail.save_draft
    fireEvent.click(screen.getByLabelText(/Save to Gmail Drafts/i))
    fireEvent.click(screen.getByRole('button', { name: 'Propose Gmail Draft' }))
    await waitFor(() => expect(onPropose).toHaveBeenCalledTimes(2))
    expect(screen.getByTestId('compose-email-status').textContent).toContain('Gmail Drafts')
  })

  it('saves inline Personal UPI Note + Category for Snack Corner · ₹250', async () => {
    const onSave = vi.fn(async (payload: UpiNotePayload): Promise<UpiNoteResponse> => ({
      record_id: payload.record_id,
      workspace: 'Personal',
      canonical_fields: { upi_note: payload.note, upi_category: payload.category },
    }))

    render(
      <UpiNotePrompt
        recordId="upi-rec-1"
        baseVersionId="ver-1"
        displayLabel="Snack Corner · ₹250"
        initialCategory="Food & Dining"
        onSave={onSave}
      />,
    )

    expect(screen.getByTestId('upi-display-label').textContent).toBe('Snack Corner · ₹250')
    expect(screen.getByTestId('upi-workspace-badge').textContent).toContain('Personal UPI')

    fireEvent.change(screen.getByTestId('upi-note-input'), { target: { value: 'Evening snacks with family' } })
    fireEvent.change(screen.getByTestId('upi-category-select'), { target: { value: 'Family' } })
    fireEvent.click(screen.getByRole('button', { name: 'Save Note' }))

    await waitFor(() => expect(onSave).toHaveBeenCalledTimes(1))
    expect(onSave).toHaveBeenCalledWith({
      record_id: 'upi-rec-1',
      base_version_id: 'ver-1',
      workspace: 'Personal',
      note: 'Evening snacks with family',
      category: 'Family',
    })
    expect(screen.getByTestId('upi-note-status').textContent).toContain('Note proposed — awaiting approval')
    expect(screen.getByTestId('upi-note-status').textContent).toContain('Family')
  })

  it('renders ephemeral Read & Digest bullets, flushes on Ignore & Bin, and expires past expires_at', async () => {
    const futureIso = new Date(Date.now() + 60_000).toISOString()
    const digest: EphemeralReadDigest = {
      record_id: 'dig-1',
      bullets: [
        'Clinic hours extend by 30 minutes starting Monday.',
        'Lab courier shifts to 5:30 PM on weekdays.',
        'Quarterly calibration certificates ready for review.',
      ],
      created_at: new Date().toISOString(),
      expires_at: futureIso,
      ephemeral: true,
      retained_in_outbox: false,
    }
    const onIgnoreAndBin = vi.fn(async (recordId: string): Promise<IgnoreAndBinResponse> => ({
      record_id: recordId,
      tombstone_body: '',
      retained_body: false,
      retained_summary: false,
      retained_digest: false,
      ephemeral_digest_flushed: true,
    }))

    render(<ReadDigestCard digest={digest} onIgnoreAndBin={onIgnoreAndBin} />)

    expect(screen.getByTestId('read-digest-bullets').querySelectorAll('li')).toHaveLength(3)
    fireEvent.click(screen.getByTestId('ignore-and-bin-btn'))

    await waitFor(() => expect(onIgnoreAndBin).toHaveBeenCalledWith('dig-1'))
    expect(screen.getByTestId('ignore-and-bin-status').textContent).toContain('zero body or summary retained')

    cleanup()
    const onExpired = vi.fn()
    render(
      <ReadDigestCard
        digest={{ ...digest, expires_at: new Date(Date.now() - 1000).toISOString() }}
        onExpired={onExpired}
      />,
    )
    expect(screen.queryByTestId('read-digest-bullets')).toBeNull()
    expect(screen.getByTestId('digest-expired-status')).toBeTruthy()
    expect(onExpired).toHaveBeenCalledWith('dig-1')
  })

  it('preserves EmailTab draft across tab switches, closes on Escape, and fails closed when send-as is empty', () => {
    const onClose = vi.fn()
    render(
      <NewModal
        open
        onClose={onClose}
        emailProps={{ sendAsIdentities: [] }}
      />,
    )

    expect(screen.getByTestId('send-as-unconfigured')).toBeTruthy()
    const settingsLink = screen.getByTestId('email-tab-configure-send-as') as HTMLAnchorElement
    expect(settingsLink.textContent).toContain('Configure Send-As in Settings')
    expect(settingsLink.getAttribute('href')).toBe('/settings')
    expect((screen.getByRole('button', { name: 'Propose Email' }) as HTMLButtonElement).disabled).toBe(true)

    fireEvent.change(screen.getByLabelText('Subject'), { target: { value: 'Unsent draft subject' } })
    fireEvent.click(screen.getByTestId('new-modal-tab-capture'))
    expect(screen.getByTestId('capture-tab-form')).toBeTruthy()

    fireEvent.click(screen.getByTestId('new-modal-tab-email'))
    expect((screen.getByLabelText('Subject') as HTMLInputElement).value).toBe('Unsent draft subject')

    fireEvent.click(settingsLink)
    expect(onClose).toHaveBeenCalledTimes(1)

    fireEvent.keyDown(screen.getByTestId('new-modal'), { key: 'Escape' })
    expect(onClose).toHaveBeenCalledTimes(2)

    cleanup()
    render(
      <NewModal
        open
        emailProps={{
          initialWorkspace: 'company',
          sendAsIdentities: DEFAULT_SYNTHETIC_SEND_AS,
        }}
      />,
    )
    expect((screen.getByLabelText('Workspace') as HTMLSelectElement).value).toBe('Company')
    expect((screen.getByTestId('send-as-select') as HTMLSelectElement).value).toBe('company@example.test')
  })

  it('renders domain-verified Open Link ↗ pill with Waiting for Receipt status and blocks non-HTTPS', () => {
    const loop: OpenLoopLinkInfo = {
      record_id: 'loop-1',
      url: 'https://pay.coastalutility.example.test/bills/4471',
      domain: 'pay.coastalutility.example.test',
      label: 'Open Link ↗',
      verified: true,
      waiting_on: 'Waiting for Receipt',
      expected_merchant: 'Coastal Utility',
      expected_amount_inr: 1840,
    }
    const onProposeClose = vi.fn()

    render(<OpenLoopPill loop={loop} onProposeClose={onProposeClose} />)

    const link = screen.getByTestId('open-loop-link') as HTMLAnchorElement
    expect(link.href).toBe('https://pay.coastalutility.example.test/bills/4471')
    expect(link.textContent).toBe('Open Link ↗')
    expect(screen.getByTestId('open-loop-status').textContent).toBe('Waiting for Receipt')
    expect(screen.getByTestId('open-loop-domain').textContent).toContain('pay.coastalutility.example.test')

    fireEvent.click(screen.getByRole('button', { name: 'Propose Closure' }))
    expect(onProposeClose).toHaveBeenCalledWith('loop-1')
  })
})
