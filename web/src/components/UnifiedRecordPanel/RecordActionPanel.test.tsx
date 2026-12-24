// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { fixedClock } from '../../api/clock'
import type { RecordView } from '../../api/contract'
import { StandInApi } from '../../api/standin/StandInApi'
import { ApiProvider } from '../../app/ApiContext'
import { RecordActionPanel } from './RecordActionPanel'

const FIXED_NOW = '2026-12-24T09:30:00Z'

function makeRecord(overrides: Partial<RecordView> & { fields?: Record<string, unknown>; body?: string } = {}): RecordView {
  const { fields, body, ...rest } = overrides
  return {
    id: rest.id ?? 'rec-synthetic-1',
    kind: rest.kind ?? 'mail',
    current: {
      id: `${rest.id ?? 'rec-synthetic-1'}-v1`,
      record_id: rest.id ?? 'rec-synthetic-1',
      seq: 1,
      parent_version_id: null,
      fields: {
        title: 'Synthetic Clinic Invoice #404',
        sender: 'billing@synthetic-lab.test',
        workspace_tags: ['Clinic'],
        sent_at: FIXED_NOW,
        attachments: [
          {
            name: 'invoice-404.pdf',
            mime: 'application/pdf',
            size_bytes: 24576,
            sha256: 'a'.repeat(64),
          },
        ],
        ...(fields ?? {}),
      },
      body: body ?? 'Please review the synthetic clinic invoice attached.',
      trashed: false,
      content_hash: 'hash-synth-1',
      created_at: FIXED_NOW,
      created_by: 'system',
      source: 'create',
    },
  }
}

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

describe('RecordActionPanel (PR E unified panel)', () => {
  it('renders desktop split-pane with safe preview, attachments, var(--pill-*) badges, local time, and ProposalCommandCenter', async () => {
    const api = await StandInApi.create({ clock: fixedClock(FIXED_NOW) })
    const rec = makeRecord()
    const onClose = vi.fn()

    render(
      <ApiProvider api={api}>
        <RecordActionPanel record={rec} onClose={onClose} />
      </ApiProvider>,
    )

    const panel = await screen.findByTestId('unified-action-panel')
    expect(panel.textContent).toContain('Synthetic Clinic Invoice #404')
    expect(panel.textContent).toContain('billing@synthetic-lab.test')
    expect(panel.textContent).toContain('Please review the synthetic clinic invoice attached.')
    expect(panel.textContent).toMatch(/\b\d{1,2}:\d{2}\s?(?:AM|PM)/i)
    expect(panel.textContent).not.toContain('UTC')

    const attStrip = within(panel).getByTestId('unified-panel-attachments')
    expect(attStrip.textContent).toContain('invoice-404.pdf')

    // Email & workspace pills consume CSS custom properties
    const emailPill = within(panel).getByText('Email')
    expect(emailPill.getAttribute('style') ?? '').toContain('--pill-email-bg')
    const wsPill = within(panel).getAllByText('Clinic')[0]!
    expect(wsPill.getAttribute('style') ?? '').toContain('--pill-ws-clinic-bg')

    // Close button invokes onClose
    fireEvent.click(within(panel).getByRole('button', { name: 'Close action panel' }))
    expect(onClose).toHaveBeenCalledTimes(1)
  })

  it('strictly masks held and un-decrypted sensitivity=phi records without leaking fields, body, or attachments', async () => {
    const api = await StandInApi.create({ clock: fixedClock(FIXED_NOW) })

    const heldRec = makeRecord({
      id: 'held-rec-1',
      fields: {
        title: 'SECRET-HELD-SUBJECT',
        sender: 'secret-patient@example.test',
        held: 'possible_patient',
        attachments: [{ name: 'SECRET-LAB-REPORT.pdf', mime: 'application/pdf', size_bytes: 1024 }],
      },
      body: 'SECRET-HELD-BODY',
    })

    const { rerender } = render(
      <ApiProvider api={api}>
        <RecordActionPanel record={heldRec} onClose={vi.fn()} />
      </ApiProvider>,
    )

    const heldPanel = await screen.findByTestId('unified-action-panel')
    expect(heldPanel.textContent).toContain('Held: possible patient mail')
    expect(heldPanel.textContent).not.toContain('SECRET-HELD-SUBJECT')
    expect(heldPanel.textContent).not.toContain('secret-patient@example.test')
    expect(heldPanel.textContent).not.toContain('SECRET-HELD-BODY')
    expect(heldPanel.textContent).not.toContain('SECRET-LAB-REPORT.pdf')
    expect(within(heldPanel).queryByTestId('unified-panel-attachments')).toBeNull()

    const phiRec = makeRecord({
      id: 'phi-rec-1',
      fields: {
        title: 'SECRET-PHI-SUBJECT',
        sender: 'secret-clinic@example.test',
        sensitivity: 'phi',
        attachments: [{ name: 'SECRET-PHI.pdf', mime: 'application/pdf', size_bytes: 2048 }],
      },
      body: 'SECRET-PHI-BODY',
    })

    rerender(
      <ApiProvider api={api}>
        <RecordActionPanel record={phiRec} onClose={vi.fn()} />
      </ApiProvider>,
    )

    const phiPanel = await screen.findByTestId('unified-action-panel')
    expect(phiPanel.textContent).toContain('Patient / Classified (encrypted)')
    expect(phiPanel.textContent).not.toContain('SECRET-PHI-SUBJECT')
    expect(phiPanel.textContent).not.toContain('secret-clinic@example.test')
    expect(phiPanel.textContent).not.toContain('SECRET-PHI-BODY')
    expect(phiPanel.textContent).not.toContain('SECRET-PHI.pdf')
    expect(within(phiPanel).queryByTestId('unified-panel-attachments')).toBeNull()
  })

  it('commits §11 archive + learned rule via ProposalCommandCenter and calls onMutated only after server resolves', async () => {
    const api = await StandInApi.create({ clock: fixedClock(FIXED_NOW) })
    const mails = (await api.queryRecords({ kinds: ['mail'], limit: 5 })).rows
    const targetMail = mails.find((m) => !m.current.fields.held && m.current.fields.sensitivity !== 'phi')!

    const createActionSpy = vi.spyOn(api, 'createActionProposal')
    const approveActionSpy = vi.spyOn(api, 'approveAction')
    const onMutated = vi.fn()

    render(
      <ApiProvider api={api}>
        <RecordActionPanel record={targetMail} onClose={vi.fn()} onMutated={onMutated} />
      </ApiProvider>,
    )

    const panel = await screen.findByTestId('unified-action-panel')
    const commitBtn = within(panel).getByRole('button', { name: /Do it!/i })
    fireEvent.click(commitBtn)

    await waitFor(() => {
      expect(createActionSpy).toHaveBeenCalledWith(
        'mail.archive',
        { mail_id: targetMail.id },
        expect.any(String),
        targetMail.id,
        expect.any(String),
      )
      expect(approveActionSpy).toHaveBeenCalled()
      expect(onMutated).toHaveBeenCalledTimes(1)
    })

    const status = await within(panel).findByTestId('unified-panel-status')
    expect(status.textContent).toContain('Approved and queued in Outbox')
  })

  it('renders as slide-up mobile bottom-sheet drawer on <=1023px viewport and closes on Escape or Close button', async () => {
    vi.stubGlobal('matchMedia', (query: string) => ({
      matches: query.includes('max-width: 1023px'),
      media: query,
      addEventListener: () => {},
      removeEventListener: () => {},
    }))

    const api = await StandInApi.create({ clock: fixedClock(FIXED_NOW) })
    const rec = makeRecord()
    const onClose = vi.fn()

    render(
      <ApiProvider api={api}>
        <RecordActionPanel record={rec} onClose={onClose} />
      </ApiProvider>,
    )

    const drawer = await screen.findByTestId('unified-action-drawer')
    expect(drawer.getAttribute('role')).toBe('dialog')
    expect(drawer.getAttribute('aria-modal')).toBe('true')
    expect(screen.queryByTestId('unified-action-panel')).toBeNull()

    fireEvent.keyDown(window, { key: 'Escape' })
    expect(onClose).toHaveBeenCalledTimes(1)
  })

  it('closes immediately on nambox:logout event', async () => {
    const api = await StandInApi.create({ clock: fixedClock(FIXED_NOW) })
    const rec = makeRecord()
    const onClose = vi.fn()

    render(
      <ApiProvider api={api}>
        <RecordActionPanel record={rec} onClose={onClose} />
      </ApiProvider>,
    )

    await screen.findByTestId('unified-action-panel')
    window.dispatchEvent(new CustomEvent('nambox:logout'))
    expect(onClose).toHaveBeenCalledTimes(1)
  })
})
