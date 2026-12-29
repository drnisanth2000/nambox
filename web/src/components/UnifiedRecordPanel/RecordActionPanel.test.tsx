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

  it('skips api.createRule on untagged email with Learn checked instead of failing 422 (Major #1)', async () => {
    const api = await StandInApi.create({ clock: fixedClock(FIXED_NOW) })
    const prop = await api.createProposal(
      {
        origin: 'rule',
        rationale: 'Seed untagged synthetic mail',
        items: [
          {
            record_id: null,
            kind: 'mail',
            base_version_id: null,
            set: {
              title: 'Untagged Synthetic Notice',
              sender: 'alerts@synthetic-untagged.test',
              workspace_tags: [],
            },
          },
        ],
      },
      'urp-untagged-seed-1',
    )
    const [ver] = await api.approveProposal(prop.id, [prop.items[0]!.content_hash], 'urp-untagged-approve-1')
    const untaggedMail = await api.getRecord(ver!.record_id)

    const createRuleSpy = vi.spyOn(api, 'createRule')
    const createActionSpy = vi.spyOn(api, 'createActionProposal')

    render(
      <ApiProvider api={api}>
        <RecordActionPanel record={untaggedMail} onClose={vi.fn()} />
      </ApiProvider>,
    )

    const panel = await screen.findByTestId('unified-action-panel')
    fireEvent.click(within(panel).getByRole('button', { name: /Do it!/i }))

    await waitFor(() => {
      expect(createActionSpy).toHaveBeenCalledWith(
        'mail.archive',
        { mail_id: untaggedMail.id },
        expect.any(String),
        untaggedMail.id,
        expect.any(String),
      )
    })
    const status = await within(panel).findByTestId('unified-panel-status')
    expect(status.textContent).toContain('Approved and queued in Outbox')
    expect(createRuleSpy).not.toHaveBeenCalled()
  })

  it('notifies onMutated on partial failure and fetches fresh record version on Retry so Step 4 does not 409 (Major #2)', async () => {
    const api = await StandInApi.create({ clock: fixedClock(FIXED_NOW) })
    const prop = await api.createProposal(
      {
        origin: 'rule',
        rationale: 'Seed mail for partial retry test',
        items: [
          {
            record_id: null,
            kind: 'mail',
            base_version_id: null,
            set: {
              title: 'Partial Retry Synthetic Mail',
              sender: 'retry@synthetic.test',
              workspace_tags: [],
            },
          },
        ],
      },
      'urp-retry-seed-1',
    )
    const [ver] = await api.approveProposal(prop.id, [prop.items[0]!.content_hash], 'urp-retry-approve-1')
    const mailV1 = await api.getRecord(ver!.record_id)

    // Fail the first editRecord (Step 4 remark) transiently after tagMail (Step 3A) bumped the record to v2.
    const origEditRecord = api.editRecord.bind(api)
    let failOnce = true
    const editSpy = vi.spyOn(api, 'editRecord').mockImplementation(async (...args) => {
      if (failOnce) {
        failOnce = false
        throw new Error('transient network blip')
      }
      return origEditRecord(...args)
    })
    const getRecordSpy = vi.spyOn(api, 'getRecord')
    const onMutated = vi.fn()

    render(
      <ApiProvider api={api}>
        <RecordActionPanel record={mailV1} onClose={vi.fn()} onMutated={onMutated} />
      </ApiProvider>,
    )

    const panel = await screen.findByTestId('unified-action-panel')
    fireEvent.click(within(panel).getByTestId('categorisation-toggle'))
    // Toggle a workspace tag so Step 3A (tagMail) bumps record from v1 -> v2
    const wsButtons = within(panel).getAllByRole('button')
    const clinicChip = wsButtons.find((b) => b.textContent?.trim() === 'Clinic' || b.textContent?.includes('Clinic'))
    if (clinicChip) fireEvent.click(clinicChip)

    // Add internal remark so Step 4 runs and hits our transient failure
    const remarkInput = within(panel).getByPlaceholderText(/remark|note/i)
    fireEvent.change(remarkInput, { target: { value: 'Follow up after retry' } })

    fireEvent.click(within(panel).getByRole('button', { name: /Do it!/i }))

    // Partial failure triggers onMutated (because tagMail wrote) and renders Retry button
    const retryBtn = await within(panel).findByRole('button', { name: /Retry/i })
    expect(onMutated).toHaveBeenCalledTimes(1)

    // Clicking Retry fetches fresh v2 record via api.getRecord and succeeds without 409
    fireEvent.click(retryBtn)

    await waitFor(() => {
      expect(getRecordSpy).toHaveBeenCalledWith(mailV1.id)
      expect(editSpy).toHaveBeenCalledTimes(2)
    })
    const status = await within(panel).findByTestId('unified-panel-status')
    expect(status.textContent).toContain('Approved and queued in Outbox')
  })

  it('prevents duplicate Outbox proposals when Do it! is double-clicked concurrently (Major #3)', async () => {
    const api = await StandInApi.create({ clock: fixedClock(FIXED_NOW) })
    const mails = (await api.queryRecords({ kinds: ['mail'], limit: 5 })).rows
    const targetMail = mails.find((m) => !m.current.fields.held && m.current.fields.sensitivity !== 'phi')!

    let releaseFirst!: () => void
    const gate = new Promise<void>((resolve) => {
      releaseFirst = resolve
    })
    const origCreate = api.createActionProposal.bind(api)
    const createSpy = vi.spyOn(api, 'createActionProposal').mockImplementation(async (...args) => {
      await gate
      return origCreate(...(args as Parameters<typeof origCreate>))
    })

    render(
      <ApiProvider api={api}>
        <RecordActionPanel record={targetMail} onClose={vi.fn()} />
      </ApiProvider>,
    )

    const panel = await screen.findByTestId('unified-action-panel')
    const commitBtn = within(panel).getByRole('button', { name: /Do it!/i })
    fireEvent.click(commitBtn)
    fireEvent.click(commitBtn)

    releaseFirst()
    await within(panel).findByTestId('unified-panel-status')
    expect(createSpy).toHaveBeenCalledTimes(1)
  })

  it('skips editRecord on no-op non-mail submit and persists clearing workspaces on non-mail records (Major #4)', async () => {
    const api = await StandInApi.create({ clock: fixedClock(FIXED_NOW) })
    const noteRecord = makeRecord({
      id: 'note-synthetic-1',
      kind: 'note',
      fields: {
        title: 'Synthetic Clinic Note',
        workspace_tags: ['Clinic'],
        workspaces: ['Clinic'],
      },
      body: 'Original note body',
    })
    const editSpy = vi.spyOn(api, 'editRecord').mockResolvedValue({
      ...noteRecord.current,
      id: 'note-synthetic-1-v2',
      seq: 2,
    })

    render(
      <ApiProvider api={api}>
        <RecordActionPanel record={noteRecord} onClose={vi.fn()} />
      </ApiProvider>,
    )

    const panel = await screen.findByTestId('unified-action-panel')
    // Switch disposition to Keep (default is Archive, non-mail only bins on bin/ignore) and submit with zero changes
    fireEvent.click(within(panel).getByRole('button', { name: /Do it!/i }))

    const status = await within(panel).findByTestId('unified-panel-status')
    expect(status.textContent).toBe('No changes to apply.')
    expect(editSpy).not.toHaveBeenCalled()

    // Now clear the existing 'Clinic' workspace tag -> editRecord MUST be called with empty arrays
    fireEvent.click(within(panel).getByTestId('categorisation-toggle'))
    const clinicChip = within(panel)
      .getAllByRole('button')
      .find((b) => b.getAttribute('aria-pressed') === 'true' && b.textContent?.includes('Clinic'))
    expect(clinicChip).toBeTruthy()
    fireEvent.click(clinicChip!)
    fireEvent.click(within(panel).getByRole('button', { name: /Do it!/i }))

    await waitFor(() => {
      expect(editSpy).toHaveBeenCalledWith(
        noteRecord.id,
        noteRecord.current.id,
        noteRecord.current.content_hash,
        expect.objectContaining({
          set: expect.objectContaining({
            workspace_tags: [],
            workspaces: [],
          }),
        }),
        expect.any(String),
      )
    })
  })

  it('forwards staged replyAttachments into mail.save_draft proposal from RecordActionPanel (Wave 4 Finding #1)', async () => {
    const api = await StandInApi.create({ clock: fixedClock(FIXED_NOW) })
    const targetMail = makeRecord({
      id: 'mail-urp-att-1',
      kind: 'mail',
      fields: {
        title: 'Synthetic Invoice Request',
        sender: 'accounts@vendor.example',
        workspace_tags: ['Company'],
        workspaces: ['Company'],
        attachments: [],
      },
      body: 'Please reply with the signed receipt.',
    })
    const createActionSpy = vi.spyOn(api, 'createActionProposal')
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = String(input)
      if (url.includes('/api/v1/workflows/send-as')) {
        return new Response(JSON.stringify({
          identities: [{ workspace: 'Company', address: 'owner@company.example', verified: true }],
        }), { status: 200, headers: { 'Content-Type': 'application/json' } })
      }
      if (url.includes('/api/v1/mail/attachments/stage')) {
        return new Response(JSON.stringify({
          attachment_id: '33333333-4444-4555-8666-777777777777',
          filename: 'signed-receipt.pdf',
          mime: 'application/pdf',
          size_bytes: 2048,
          sha256: 'c'.repeat(64),
        }), { status: 201, headers: { 'Content-Type': 'application/json' } })
      }
      return new Response('{}', { status: 404 })
    })
    try {
      render(
        <ApiProvider api={api}>
          <RecordActionPanel record={targetMail} onClose={vi.fn()} />
        </ApiProvider>,
      )

      const panel = await screen.findByTestId('unified-action-panel')
      fireEvent.click(within(panel).getByTestId('followup-reply_all'))
      fireEvent.change(within(panel).getByLabelText('Reply draft'), { target: { value: 'Attached the signed receipt.' } })
      const fileInput = within(panel).getByTestId('reply-attach-file-input') as HTMLInputElement
      const file = new File(['pdf'], 'signed-receipt.pdf', { type: 'application/pdf' })
      fireEvent.change(fileInput, { target: { files: [file] } })

      expect(await within(panel).findByTestId('staged-reply-att-33333333-4444-4555-8666-777777777777')).toBeTruthy()
      fireEvent.click(within(panel).getByTestId('do-it-btn'))

      await waitFor(() => {
        expect(createActionSpy).toHaveBeenCalledWith(
          'mail.save_draft',
          expect.objectContaining({
            mail_id: 'mail-urp-att-1',
            attachments: [
              expect.objectContaining({
                id: '33333333-4444-4555-8666-777777777777',
                filename: 'signed-receipt.pdf',
                sha256: 'c'.repeat(64),
                size_bytes: 2048,
                mime: 'application/pdf',
              }),
            ],
          }),
          expect.any(String),
          'mail-urp-att-1',
          expect.any(String),
        )
      })
      const status = await within(panel).findByTestId('unified-panel-status')
      expect(status.textContent).toBeTruthy()
    } finally {
      fetchSpy.mockRestore()
    }
  })
})

