// @vitest-environment jsdom
// GB4 (V2-36): Unit tests for the 5-Step Proposal Command Center pipeline.
import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import type { FacetOption, RecordView } from '../../api/contract'
import { ProposalCommandCenter } from './ProposalCommandCenter'

afterEach(cleanup)

const TAG_OPTIONS: FacetOption[] = [
  { key: 'Personal', label: 'Personal', position: 0 },
  { key: 'Company', label: 'Company', position: 1 },
  { key: 'Clinic', label: 'Clinic', position: 2 },
]

function makeSyntheticMail(overrides: Partial<RecordView['current']['fields']> = {}): RecordView {
  return {
    id: 'mail-gb4-1',
    kind: 'mail',
    current: {
      id: 'ver-gb4-1',
      record_id: 'mail-gb4-1',
      seq: 1,
      parent_version_id: null,
      fields: {
        title: 'CoastalBank Statement & Attachment',
        sender: 'billing@example.test',
        workspace_tags: ['Company'],
        attachments: [
          { name: '2026-11-01 CoastalBank Statement.pdf', mime: 'application/pdf', size_bytes: 48200, password_protected: true },
          { name: 'payroll_macro.xlsm', mime: 'application/vnd.ms-excel.sheet.macroEnabled.12', size_bytes: 18400 },
          { name: 'installer.exe', mime: 'application/x-msdownload', size_bytes: 92000 },
          { name: 'sig-logo.png', mime: 'image/png', size_bytes: 4200, inline: true },
        ],
        ...overrides,
      },
      body: 'Synthetic monthly bank statement attached.',
      trashed: false,
      content_hash: 'hash-gb4-1',
      created_at: '2026-12-23T09:00:00Z',
      created_by: 'owner',
      source: 'create',
    },
  }
}

describe('ProposalCommandCenter (V2-36)', () => {
  it('renders 1->5 dashed pipeline, quarantines .exe/.xlsm, uses "Don\'t save" (never "delete attachment"), and collapses Steps 2-4 on Ignore', () => {
    const onIgnoreAndBin = vi.fn()
    const onCommit = vi.fn()
    const onDeleteForever = vi.fn()

    render(
      <ProposalCommandCenter
        mail={makeSyntheticMail()}
        tagOptions={TAG_OPTIONS}
        trustedSender
        onIgnoreAndBin={onIgnoreAndBin}
        onCommit={onCommit}
        onDeleteForever={onDeleteForever}
      />,
    )

    // 4 clean floating cards visible by default (redundant standalone Step 4 Triage removed)
    expect(screen.getByTestId('pipeline-step-1')).toBeTruthy()
    expect(screen.getByTestId('pipeline-step-2')).toBeTruthy()
    expect(screen.getByTestId('pipeline-step-3')).toBeTruthy()
    expect(screen.queryByTestId('pipeline-step-4')).toBeNull()
    expect(screen.getByTestId('pipeline-step-5')).toBeTruthy()

    // Quarantine lock badges on .xlsm and .exe; Save/Digest disabled on quarantined files
    expect(screen.getByTestId('att-quarantine-payroll_macro.xlsm')).toBeTruthy()
    expect(screen.getByTestId('att-quarantine-installer.exe')).toBeTruthy()
    const exeGroup = screen.getByRole('group', { name: 'Action for installer.exe' })
    expect((within(exeGroup).getByRole('button', { name: 'Save' }) as HTMLButtonElement).disabled).toBe(true)
    expect((within(exeGroup).getByRole('button', { name: 'Digest' }) as HTMLButtonElement).disabled).toBe(true)

    // Zero "delete attachment" text anywhere; "Don't save" is present
    expect(screen.queryByText(/delete attachment/i)).toBeNull()
    expect(within(exeGroup).getByRole('button', { name: "Don't save" })).toBeTruthy()

    // Filing editor starts collapsed until [Edit path] is clicked; password PDF box visible when password_protected
    const filingBox = screen.getByTestId('filing-target-box')
    expect(filingBox.hidden).toBe(true)
    fireEvent.click(screen.getByTestId('edit-filing-path-btn'))
    expect(filingBox.hidden).toBe(false)
    expect(screen.getByTestId('pdf-password-box')).toBeTruthy()

    // Categorisation starts compact 1-line summary and expands cleanly on + Edit to show separated NamBox vs Gmail zones
    expect(screen.getByTestId('categorisation-compact-summary')).toBeTruthy()
    fireEvent.click(screen.getByTestId('categorisation-toggle'))
    expect(screen.getByTestId('step-3-nambox')).toBeTruthy()
    expect(screen.getByTestId('step-3-gmail')).toBeTruthy()

    // Step 1 Ignore auto-collapses Attachment & Categorisation
    fireEvent.click(screen.getByRole('radio', { name: 'Ignore' }))
    expect(screen.getByTestId('steps-2-4-collapsed')).toBeTruthy()
    expect(screen.queryByTestId('pipeline-step-2')).toBeNull()
    expect(screen.queryByTestId('pipeline-step-3')).toBeNull()
    // Trusted-sender warning appears when Ignore switches disposition to Bin
    expect(screen.getByTestId('trusted-sender-warning')).toBeTruthy()
  })

  it('AI Instruction returns revised draft only (never auto-executes) and Hazel preview updates live', async () => {
    const onCommit = vi.fn()
    render(
      <ProposalCommandCenter
        mail={makeSyntheticMail()}
        tagOptions={TAG_OPTIONS}
        onIgnoreAndBin={vi.fn()}
        onCommit={onCommit}
        onDeleteForever={vi.fn()}
      />,
    )

    expect(screen.getByTestId('hazel-rule-preview').textContent).toContain('Next time mail from billing@example.test arrives')

    // Expand inline Ask AI to revise inside Suggested Plan & expand Categorisation to observe priority
    fireEvent.click(screen.getByTestId('ask-ai-revise-btn'))
    fireEvent.click(screen.getByTestId('categorisation-toggle'))
    fireEvent.change(screen.getByLabelText('AI Instruction'), { target: { value: 'Mark urgent and keep in inbox' } })
    fireEvent.click(screen.getByRole('button', { name: 'Revise draft' }))

    expect(await screen.findByTestId('ai-draft-notice')).toBeTruthy()
    expect(onCommit).not.toHaveBeenCalled()
    expect(screen.getByRole('radio', { name: 'Urgent' }).getAttribute('aria-checked')).toBe('true')
    expect(screen.getByRole('radio', { name: 'Keep' }).getAttribute('aria-checked')).toBe('true')
  })

  it('requires explicit single-item confirmation modal for Delete forever… under split button menu', () => {
    const onDeleteForever = vi.fn()
    render(
      <ProposalCommandCenter
        mail={makeSyntheticMail()}
        tagOptions={TAG_OPTIONS}
        onIgnoreAndBin={vi.fn()}
        onCommit={vi.fn()}
        onDeleteForever={onDeleteForever}
      />,
    )

    // Delete forever is never a top-level 1-click button
    expect(screen.queryByTestId('delete-forever-modal')).toBeNull()

    fireEvent.click(screen.getByTestId('do-it-menu-btn'))
    fireEvent.click(screen.getByTestId('delete-forever-menu-item'))
    expect(screen.getByTestId('delete-forever-modal')).toBeTruthy()
    expect(onDeleteForever).not.toHaveBeenCalled()

    fireEvent.click(screen.getByTestId('confirm-delete-forever-btn'))
    expect(onDeleteForever).toHaveBeenCalledTimes(1)
  })

  it('does not auto-commit on mount when commitTrigger > 0, and commits once when incremented (Critical #4)', () => {
    const onCommit = vi.fn()
    const mail = makeSyntheticMail()
    const { rerender } = render(
      <ProposalCommandCenter
        mail={mail}
        tagOptions={TAG_OPTIONS}
        commitTrigger={1}
        onIgnoreAndBin={vi.fn()}
        onCommit={onCommit}
        onDeleteForever={vi.fn()}
      />,
    )
    expect(onCommit).not.toHaveBeenCalled()

    rerender(
      <ProposalCommandCenter
        mail={mail}
        tagOptions={TAG_OPTIONS}
        commitTrigger={2}
        onIgnoreAndBin={vi.fn()}
        onCommit={onCommit}
        onDeleteForever={vi.fn()}
      />,
    )
    expect(onCommit).toHaveBeenCalledTimes(1)
  })

  it('disables Rename on quarantined files and normalizes Unicode/trailing-dot quarantine filenames (Minor #8)', () => {
    const mail = makeSyntheticMail({
      attachments: [
        { name: 'tricky\u200b.EXE...', mime: 'application/octet-stream', size_bytes: 1024 },
      ],
    })
    render(
      <ProposalCommandCenter
        mail={mail}
        tagOptions={TAG_OPTIONS}
        onIgnoreAndBin={vi.fn()}
        onCommit={vi.fn()}
        onDeleteForever={vi.fn()}
      />,
    )
    const group = screen.getByRole('group', { name: /Action for tricky/i })
    expect((within(group).getByRole('button', { name: 'Save' }) as HTMLButtonElement).disabled).toBe(true)
    expect((within(group).getByRole('button', { name: 'Digest' }) as HTMLButtonElement).disabled).toBe(true)
    expect((within(group).getByRole('button', { name: 'Rename' }) as HTMLButtonElement).disabled).toBe(true)
    expect((within(group).getByRole('button', { name: "Don't save" }) as HTMLButtonElement).disabled).toBe(false)
  })

  it('resets revisingAi on mail switch and ignores stale AI revision from previous mail (Major #3)', async () => {
    const deferred: { resolve?: (patch: { priority: 'urgent' }) => void } = {}
    const onRevise = vi.fn(
      () => new Promise<{ priority: 'urgent' }>((resolve) => {
        deferred.resolve = resolve
      }),
    )

    const mailA = makeSyntheticMail()
    const mailB: RecordView = {
      ...makeSyntheticMail({ title: 'Second Synthetic Mail' }),
      id: 'mail-gb4-2',
    }

    const { rerender } = render(
      <ProposalCommandCenter
        mail={mailA}
        tagOptions={TAG_OPTIONS}
        onIgnoreAndBin={vi.fn()}
        onCommit={vi.fn()}
        onDeleteForever={vi.fn()}
        onReviseDraftWithAi={onRevise}
      />,
    )

    fireEvent.click(screen.getByTestId('ask-ai-revise-btn'))
    fireEvent.change(screen.getByLabelText('AI Instruction'), { target: { value: 'Make urgent' } })
    fireEvent.click(screen.getByRole('button', { name: 'Revise draft' }))
    expect(screen.getByRole('button', { name: 'Revising…' })).toBeTruthy()

    // Switch to Mail B while Mail A's AI request is still pending
    rerender(
      <ProposalCommandCenter
        mail={mailB}
        tagOptions={TAG_OPTIONS}
        onIgnoreAndBin={vi.fn()}
        onCommit={vi.fn()}
        onDeleteForever={vi.fn()}
        onReviseDraftWithAi={onRevise}
      />,
    )

    // Button is no longer stuck on "Revising…" and enables once Mail B has instruction text
    expect(screen.queryByRole('button', { name: 'Revising…' })).toBeNull()
    fireEvent.click(screen.getByTestId('ask-ai-revise-btn'))
    fireEvent.click(screen.getByTestId('categorisation-toggle'))
    fireEvent.change(screen.getByLabelText('AI Instruction'), { target: { value: 'Keep normal' } })
    const reviseBtnB = screen.getByRole('button', { name: 'Revise draft' }) as HTMLButtonElement
    expect(reviseBtnB.disabled).toBe(false)

    // Late resolution from Mail A must NOT overwrite Mail B's priority
    deferred.resolve?.({ priority: 'urgent' })
    await Promise.resolve()
    await Promise.resolve()
    expect(screen.getByRole('radio', { name: 'Normal' }).getAttribute('aria-checked')).toBe('true')
    expect(screen.getByRole('radio', { name: 'Urgent' }).getAttribute('aria-checked')).toBe('false')
  })

  it('rejects negated local instructions such as "don\'t mark urgent", "do not set urgent", and "not urgent" (Minor #4)', async () => {
    render(
      <ProposalCommandCenter
        mail={makeSyntheticMail()}
        tagOptions={TAG_OPTIONS}
        onIgnoreAndBin={vi.fn()}
        onCommit={vi.fn()}
        onDeleteForever={vi.fn()}
      />,
    )

    fireEvent.click(screen.getByTestId('ask-ai-revise-btn'))
    fireEvent.click(screen.getByTestId('categorisation-toggle'))
    for (const phrase of ["don't mark urgent", 'do not set urgent', 'not urgent', 'combine these']) {
      fireEvent.change(screen.getByLabelText('AI Instruction'), { target: { value: phrase } })
      fireEvent.click(screen.getByRole('button', { name: 'Revise draft' }))
      expect((await screen.findByTestId('ai-draft-notice')).textContent).toContain('No draft changes matched')
      expect(screen.getByRole('radio', { name: 'Urgent' }).getAttribute('aria-checked')).toBe('false')
      expect(screen.getByRole('radio', { name: 'Bin' }).getAttribute('aria-checked')).toBe('false')
    }
  })

  it('locks Step 5A disposition to Bin (disabling Keep and Archive) when retention is Ignore (CWE-212)', () => {
    render(
      <ProposalCommandCenter
        mail={makeSyntheticMail()}
        tagOptions={TAG_OPTIONS}
        onIgnoreAndBin={vi.fn()}
        onCommit={vi.fn()}
        onDeleteForever={vi.fn()}
      />,
    )

    fireEvent.click(screen.getByRole('radio', { name: 'Ignore' }))
    const keepBtn = screen.getByRole('radio', { name: 'Keep' }) as HTMLButtonElement
    const archiveBtn = screen.getByRole('radio', { name: 'Archive' }) as HTMLButtonElement
    const binBtn = screen.getByRole('radio', { name: 'Bin' }) as HTMLButtonElement
    expect(keepBtn.disabled).toBe(true)
    expect(archiveBtn.disabled).toBe(true)
    expect(binBtn.disabled).toBe(false)
    expect(binBtn.getAttribute('aria-checked')).toBe('true')
  })

  it('disables Reply/All and Draft follow-ups and hides reply micro-form on Patient / Classified mail (CWE-312)', () => {
    render(
      <ProposalCommandCenter
        mail={makeSyntheticMail()}
        tagOptions={TAG_OPTIONS}
        isPatientClassified={true}
        onIgnoreAndBin={vi.fn()}
        onCommit={vi.fn()}
        onDeleteForever={vi.fn()}
      />,
    )

    const replyBtn = screen.getByTestId('followup-reply_all') as HTMLButtonElement
    const draftBtn = screen.getByTestId('followup-draft') as HTMLButtonElement
    expect(replyBtn.disabled).toBe(true)
    expect(draftBtn.disabled).toBe(true)
    expect(screen.queryByTestId('microform-reply')).toBeNull()
  })

  it('embeds unified FilingPicker in Step 2, reads record.current.attachments and fields.attachments (PDF/DOCX/XLSX), and shows password-protected PDF badge (#8)', () => {
    const base = makeSyntheticMail({
      attachments: [
        { name: '2026-11-01 CoastalBank Statement.pdf', mime: 'application/pdf', size_bytes: 48200, password_protected: true },
      ],
    })
    const withTopLevel = {
      ...base,
      current: {
        ...base.current,
        attachments: [
          { name: 'Q3-Report.docx', mime: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', size_bytes: 21500 },
          { name: 'GST-Ledger.xlsx', mime: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', size_bytes: 16400 },
        ],
      },
    } as unknown as RecordView

    render(
      <ProposalCommandCenter
        mail={withTopLevel}
        tagOptions={TAG_OPTIONS}
        onIgnoreAndBin={vi.fn()}
        onCommit={vi.fn()}
        onDeleteForever={vi.fn()}
      />,
    )

    expect(screen.getByTestId('pipeline-att-Q3-Report.docx')).toBeTruthy()
    expect(screen.getByTestId('pipeline-att-GST-Ledger.xlsx')).toBeTruthy()
    expect(screen.getByTestId('pdf-password-box')).toBeTruthy()

    fireEvent.click(screen.getByTestId('edit-filing-path-btn'))
    const filingBox = screen.getByTestId('filing-target-box')
    expect(within(filingBox).getByRole('button', { name: 'Google Drive' })).toBeTruthy()
    expect(within(filingBox).getByRole('button', { name: 'Local Drive' })).toBeTruthy()
    expect(within(filingBox).getByRole('button', { name: 'Both' })).toBeTruthy()
    expect(within(filingBox).getByTestId('filing-fy-badge').textContent).toBe('FY2026-27')
    expect(within(filingBox).getByTestId('filing-path-preview').textContent).toContain('FY2026-27')
  })

  it('surfaces all 3 engines (Generative AI, Decision Model / Local ML, Plain Code / Rules) and populates draft on click without auto-executing (#9)', () => {
    const onCommit = vi.fn()
    render(
      <ProposalCommandCenter
        mail={makeSyntheticMail()}
        tagOptions={TAG_OPTIONS}
        engineProposals={[
          {
            engine: 'ai',
            label: 'Generative AI',
            status: 'ready',
            workspaces: ['Clinic'],
            tags: ['Invoices'],
            disposition: 'keep',
          },
          {
            engine: 'ml',
            label: 'Decision Model / Local ML',
            status: 'not_run',
            workspaces: [],
            tags: [],
            disposition: null,
          },
          {
            engine: 'rules',
            label: 'Plain Code / Rules',
            status: 'ready',
            workspaces: ['Company'],
            tags: ['Receipts'],
            disposition: 'archive',
          },
        ]}
        onIgnoreAndBin={vi.fn()}
        onCommit={onCommit}
        onDeleteForever={vi.fn()}
      />,
    )

    const strip = screen.getByTestId('three-engine-selector')
    const aiCard = within(strip).getByTestId('engine-proposal-ai') as HTMLButtonElement
    const mlCard = within(strip).getByTestId('engine-proposal-ml') as HTMLButtonElement
    const rulesCard = within(strip).getByTestId('engine-proposal-rules') as HTMLButtonElement

    expect(mlCard.disabled).toBe(true)
    expect(mlCard.title).toContain('Not run yet')
    expect(aiCard.disabled).toBe(false)
    expect(rulesCard.disabled).toBe(false)

    fireEvent.click(aiCard)
    expect(onCommit).not.toHaveBeenCalled()
    expect(aiCard.getAttribute('aria-pressed')).toBe('true')
    expect(screen.getByTestId('engine-applied-notice').textContent).toContain('AI')
    expect(screen.getByRole('radio', { name: 'Keep' }).getAttribute('aria-checked')).toBe('true')
    fireEvent.click(screen.getByTestId('categorisation-toggle'))
    const namboxZone = screen.getByTestId('step-3-nambox')
    expect(within(namboxZone).getByRole('button', { name: 'Clinic' }).getAttribute('aria-pressed')).toBe('true')
  })

  it('shows a direct Configure Send-As in Settings link inside the Send-As error banner (#3)', () => {
    const mail = makeSyntheticMail()
    render(
      <ProposalCommandCenter
        mail={mail}
        tagOptions={TAG_OPTIONS}
        failedStep={{
          mailId: mail.id,
          stepKey: 'reply-draft',
          label: 'Save Reply Draft',
          error: 'No verified send-as address is configured for this workspace.',
          idempotencyKey: 'key-1',
          draft: {} as never,
          retryableWithSameKey: false,
        }}
        onIgnoreAndBin={vi.fn()}
        onCommit={vi.fn()}
        onDeleteForever={vi.fn()}
      />,
    )

    const banner = screen.getByTestId('partial-failure-retry')
    const link = within(banner).getByTestId('configure-send-as-link') as HTMLAnchorElement
    expect(link.textContent).toContain('Configure Send-As in Settings')
    expect(link.getAttribute('href')).toBe('/settings')
  })

  it('suppresses attachments, FilingPicker, and raw title/sender when masked=true (Critical #1)', () => {
    render(
      <ProposalCommandCenter
        mail={makeSyntheticMail({ title: 'Secret Patient Chart', sender: 'clinic-lab@example.test' })}
        tagOptions={TAG_OPTIONS}
        isPatientClassified
        masked
        onIgnoreAndBin={vi.fn()}
        onCommit={vi.fn()}
        onDeleteForever={vi.fn()}
      />,
    )

    expect(screen.getByTestId('masked-attachments-notice')).toBeTruthy()
    expect(screen.queryByTestId('filing-target-box')).toBeNull()
    expect(screen.queryByTestId('pipeline-att-2026-11-01 CoastalBank Statement.pdf')).toBeNull()
    expect(screen.getByTestId('hazel-rule-preview').textContent).not.toContain('clinic-lab@example.test')
    expect(document.body.textContent).not.toContain('Secret Patient Chart')
  })

  it('replaces engine tags cleanly when switching engines and preserves Ignore mode Bin lock (Major #5)', () => {
    render(
      <ProposalCommandCenter
        mail={makeSyntheticMail()}
        tagOptions={TAG_OPTIONS}
        engineProposals={[
          {
            engine: 'ai',
            label: 'Generative AI',
            status: 'ready',
            workspaces: ['Clinic'],
            tags: ['Invoices'],
            disposition: 'keep',
          },
          {
            engine: 'rules',
            label: 'Plain Code / Rules',
            status: 'ready',
            workspaces: ['Company'],
            tags: ['Receipts'],
            disposition: 'archive',
          },
        ]}
        onIgnoreAndBin={vi.fn()}
        onCommit={vi.fn()}
        onDeleteForever={vi.fn()}
      />,
    )

    const strip = screen.getByTestId('three-engine-selector')
    fireEvent.click(screen.getByTestId('categorisation-toggle'))
    const nbTagsZone = screen.getByTestId('categorisation-nb-tags')

    // Select AI -> Invoices added
    fireEvent.click(within(strip).getByTestId('engine-proposal-ai'))
    expect(nbTagsZone.textContent).toContain('Invoices')
    expect(nbTagsZone.textContent).not.toContain('Receipts ×')

    // Switch to Plain Code -> Invoices cleared, Receipts added (no accumulation)
    fireEvent.click(within(strip).getByTestId('engine-proposal-rules'))
    expect(nbTagsZone.textContent).toContain('Receipts')
    expect(within(nbTagsZone).queryByRole('button', { name: 'Remove Invoices' })).toBeNull()

    // Enable Ignore mode -> locks disposition to Bin even when clicking AI engine (disposition: keep)
    fireEvent.click(screen.getByRole('radio', { name: 'Ignore' }))
    fireEvent.click(within(strip).getByTestId('engine-proposal-ai'))
    expect(screen.getByRole('radio', { name: 'Bin' }).getAttribute('aria-checked')).toBe('true')
    expect(screen.getByRole('radio', { name: 'Keep' }).getAttribute('aria-checked')).toBe('false')
  })

  it('defaults non-PDF attachments to Don\'t save, deduplicates distinct attachments by sha256, and does not mutate draft.workspaces from FilingPicker (Qodo #2, #6, #11)', () => {
    const mail = makeSyntheticMail({
      workspace_tags: [],
      attachments: [
        { name: 'report.docx', mime: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', size_bytes: 12000 },
        { name: 'receipt.pdf', mime: 'application/pdf', size_bytes: 20480, sha256: 'a'.repeat(64) },
        { name: 'receipt.pdf', mime: 'application/pdf', size_bytes: 20480, sha256: 'b'.repeat(64) },
      ],
    })
    render(
      <ProposalCommandCenter
        mail={mail}
        tagOptions={TAG_OPTIONS}
        onIgnoreAndBin={vi.fn()}
        onCommit={vi.fn()}
        onDeleteForever={vi.fn()}
      />,
    )

    // Qodo #2: DOCX defaults to Don't save and disables Save/Rename
    const docxGroup = screen.getByRole('group', { name: 'Action for report.docx' })
    expect((within(docxGroup).getByRole('button', { name: 'Save' }) as HTMLButtonElement).disabled).toBe(true)
    expect((within(docxGroup).getByRole('button', { name: 'Rename' }) as HTMLButtonElement).disabled).toBe(true)
    expect(within(docxGroup).getByRole('button', { name: "Don't save" }).getAttribute('aria-pressed')).toBe('true')

    // Qodo #6: Both receipt.pdf files with distinct sha256 hashes are preserved
    expect(screen.getAllByTestId('pipeline-att-receipt.pdf')).toHaveLength(2)

    // Qodo #11: FilingPicker workspace does NOT silently press Personal in Categorisation NamBox chips
    fireEvent.click(screen.getByTestId('categorisation-toggle'))
    const namboxZone = screen.getByTestId('step-3-nambox')
    expect(within(namboxZone).getByRole('button', { name: 'Personal' }).getAttribute('aria-pressed')).toBe('false')
  })

  it('disables Do it! when FilingPicker preview becomes invalid and preserves manual tags across engine switches (CodeRabbit Major #1, Minor #5)', () => {
    const onCommit = vi.fn()
    render(
      <ProposalCommandCenter
        mail={makeSyntheticMail({
          attachments: [
            { name: 'invoice.pdf', mime: 'application/pdf', size_bytes: 24000, sha256: 'a'.repeat(64) },
          ],
        })}
        tagOptions={TAG_OPTIONS}
        engineProposals={[
          {
            engine: 'ai',
            label: 'Generative AI',
            status: 'ready',
            workspaces: ['Clinic'],
            tags: ['Invoices'],
            disposition: 'keep',
          },
          {
            engine: 'rules',
            label: 'Plain Code / Rules',
            status: 'ready',
            workspaces: ['Company'],
            tags: ['Receipts'],
            disposition: 'archive',
          },
        ]}
        onIgnoreAndBin={vi.fn()}
        onCommit={onCommit}
        onDeleteForever={vi.fn()}
      />,
    )

    // CodeRabbit Minor #5: User manually adds 'Invoices' BEFORE clicking AI engine (which also proposes 'Invoices')
    fireEvent.click(screen.getByTestId('categorisation-toggle'))
    const nbTagsZone = screen.getByTestId('categorisation-nb-tags')
    const tagsInput = within(nbTagsZone).getByLabelText('NB Tags')
    fireEvent.change(tagsInput, { target: { value: 'Invoices' } })
    fireEvent.keyDown(tagsInput, { key: 'Enter' })
    expect(within(nbTagsZone).getByRole('button', { name: 'Remove Invoices' })).toBeTruthy()

    const strip = screen.getByTestId('three-engine-selector')
    fireEvent.click(within(strip).getByTestId('engine-proposal-ai'))
    fireEvent.click(within(strip).getByTestId('engine-proposal-rules'))
    // Manually selected 'Invoices' must NOT be stripped when switching engines
    expect(within(nbTagsZone).getByRole('button', { name: 'Remove Invoices' })).toBeTruthy()
    expect(within(nbTagsZone).getByRole('button', { name: 'Remove Receipts' })).toBeTruthy()

    // CodeRabbit Major #1: Clearing Document date in Edit path makes FilingPicker invalid -> disables Approve!
    fireEvent.click(screen.getByTestId('edit-filing-path-btn'))
    const filingBox = screen.getByTestId('filing-target-box')
    expect((within(filingBox).getByLabelText('Document type') as HTMLInputElement).value).toBe('Invoice')
    fireEvent.change(within(filingBox).getByLabelText('Document date'), { target: { value: '' } })
    const doItBtn = screen.getByTestId('do-it-btn') as HTMLButtonElement
    expect(doItBtn.disabled).toBe(true)
    expect(screen.getByTestId('filing-invalid-notice')).toBeTruthy()
    fireEvent.click(doItBtn)
    expect(onCommit).not.toHaveBeenCalled()
  })

  it('R15-R21: renders pastel Prime Actions with Snooze/Calendar popovers, Suggested Plan spotlight, Highlight-to-Codebook, Attachments sub-tab, auto-expanded Reply, and sticky footer', async () => {
    const onAddTerm = vi.fn()
    const onCommit = vi.fn()
    const mailWithDraftAndDup = makeSyntheticMail({
      is_duplicate: true,
      draft_reply: 'Thanks for sending the November invoice.',
    })

    render(
      <ProposalCommandCenter
        mail={mailWithDraftAndDup}
        tagOptions={TAG_OPTIONS}
        sendAsAddresses={['clinic@example.test']}
        similarMails={[{ id: 'mail-2', versionId: 'v2', contentHash: 'b'.repeat(64), workspace: 'Company', title: 'Oct invoice' }]}
        onAddCustomCodebookTerm={onAddTerm}
        onIgnoreAndBin={vi.fn()}
        onCommit={onCommit}
        onApplySimilar={vi.fn()}
        onDeleteForever={vi.fn()}
      />,
    )

    // R15: 5 Prime Actions + Snooze & Calendar popovers
    expect(screen.getByTestId('prime-actions-bar')).toBeTruthy()
    fireEvent.click(screen.getByTestId('prime-action-snooze'))
    expect(screen.getByTestId('prime-snooze-popover')).toBeTruthy()
    fireEvent.click(screen.getByTestId('prime-action-calendar'))
    expect(screen.getByTestId('prime-calendar-popover')).toBeTruthy()

    // R17: Spotlight Suggested Plan + conditional Duplicate banner
    expect(screen.getByTestId('suggested-plan-card')).toBeTruthy()
    expect(screen.getByTestId('duplicate-mail-banner')).toBeTruthy()

    // R18: Transparency accordion + Highlight-to-Codebook
    fireEvent.click(screen.getByTestId('llm-transparency-toggle'))
    const promptEl = screen.getByTestId('transparency-redacted-prompt')
    const origGetSelection = window.getSelection
    window.getSelection = (() => ({
      toString: () => 'November',
      anchorNode: promptEl.firstChild,
    })) as unknown as typeof window.getSelection
    try {
      fireEvent.mouseUp(promptEl)
      const addBtn = await screen.findByTestId('highlight-to-codebook-btn')
      expect((screen.getByTestId('codebook-token-input') as HTMLInputElement).value).toBe('[CUSTOM-01]')
      fireEvent.click(addBtn)
      expect(onAddTerm).toHaveBeenCalledWith('November', '[CUSTOM-01]')
      expect(await screen.findByTestId('rerun-ai-redaction-btn')).toBeTruthy()
    } finally {
      window.getSelection = origGetSelection
    }

    // R19 + MAJOR-1 + MAJOR-5: Auto-expanded Follow-Up Reply when reply is drafted, checkbox unchecks cleanly, Edit path toggles filing-target-box, Categorisation compact toggle
    expect(screen.getByTestId('microform-reply')).toBeTruthy()
    const followUpCb = screen.getByTestId('include-followup-checkbox') as HTMLInputElement
    expect(followUpCb.checked).toBe(true)
    fireEvent.click(followUpCb)
    expect(followUpCb.checked).toBe(false)

    // R19: Edit path starts collapsed (hidden) and toggles open; Categorisation starts compact and toggles open
    const filingBox = screen.getByTestId('filing-target-box')
    expect(filingBox.hidden).toBe(true)
    fireEvent.click(screen.getByTestId('edit-filing-path-btn'))
    expect(filingBox.hidden).toBe(false)
    fireEvent.click(screen.getByTestId('edit-filing-path-btn'))
    expect(filingBox.hidden).toBe(true)

    expect(screen.getByTestId('categorisation-compact-summary')).toBeTruthy()
    fireEvent.click(screen.getByTestId('categorisation-toggle'))
    expect(screen.getByTestId('categorisation-editor')).toBeTruthy()
    // R3-04 (D2): Department dropdown removed from V2 Core UI
    expect(screen.queryByLabelText('Department')).toBeNull()
    // R3-05 (D17): Provider-agnostic Email Labels and Email Disposition wording
    expect(screen.getByRole('group', { name: 'Email Labels' })).toBeTruthy()
    expect(screen.getByRole('radiogroup', { name: 'Email Disposition' })).toBeTruthy()

    // MAJOR-3 (V2-25): nambox:logout wipes in-memory custom Codebook terms
    fireEvent(window, new CustomEvent('nambox:logout'))
    expect(screen.queryByTestId('custom-codebook-terms')).toBeNull()

    // R20: Attachments sub-tab (Key Points, Quick Actions, Filing & Transparency)
    fireEvent.click(screen.getByTestId('panel-subtab-attachments'))
    expect(screen.getByTestId('attachments-subtab')).toBeTruthy()
    expect(screen.getByTestId('attachments-key-points')).toBeTruthy()
    expect(screen.getByTestId('attachments-quick-actions')).toBeTruthy()
    expect(screen.getByTestId('attachments-filing-transparency')).toBeTruthy()

    // R21: Sticky white footer with Do this for all N, Approve, Approve & Next
    expect(screen.getByTestId('proposal-sticky-footer')).toBeTruthy()
    expect(screen.getByTestId('do-this-for-all-btn')).toBeTruthy()
    fireEvent.click(screen.getByTestId('approve-and-next-btn'))
    expect(onCommit).toHaveBeenCalledWith(mailWithDraftAndDup, expect.any(Object), { advanceNext: true })
  })
})
