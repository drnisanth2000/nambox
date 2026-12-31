// @vitest-environment jsdom
// GB4 (V2-36): Unit tests for the 5-Step Proposal Command Center pipeline.
import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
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

    // R18 + R3-06: Transparency accordion editable textarea + selectionStart/selectionEnd Highlight-to-Codebook
    fireEvent.click(screen.getByTestId('llm-transparency-toggle'))
    const promptEl = screen.getByTestId('transparency-prompt-textarea') as HTMLTextAreaElement
    const phrase = 'CoastalBank'
    const idx = promptEl.value.indexOf(phrase)
    expect(idx).toBeGreaterThanOrEqual(0)
    promptEl.setSelectionRange(idx, idx + phrase.length)
    fireEvent.select(promptEl)
    const addBtn = await screen.findByTestId('highlight-to-codebook-btn')
    expect((screen.getByTestId('codebook-token-input') as HTMLInputElement).value).toBe('[CUSTOM-01]')
    fireEvent.click(addBtn)
    expect(onAddTerm).toHaveBeenCalledWith(phrase, '[CUSTOM-01]')
    expect(await screen.findByTestId('rerun-ai-redaction-btn')).toBeTruthy()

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

  it('R3-06 & R3-07: deduplicates custom Codebook pills, removes on ×, rejects <3 char selection, and shows 422 leak_blocked alert on edited prompt re-run', async () => {
    const onDeleteTerm = vi.fn().mockResolvedValue(undefined)
    const onRevise = vi.fn().mockRejectedValue(Object.assign(new Error('leak_blocked: unredacted identifier'), { status: 422, code: 'leak_blocked' }))

    render(
      <ProposalCommandCenter
        mail={makeSyntheticMail()}
        tagOptions={TAG_OPTIONS}
        customCodebookTerms={[
          { id: 'c1', term: 'ClinicAlpha', token: '[CUSTOM-01]' },
          { id: 'c2', term: 'clinicalpha', token: '[CUSTOM-01]' },
        ]}
        onDeleteCustomCodebookTerm={onDeleteTerm}
        onReviseDraftWithAi={onRevise}
        onIgnoreAndBin={vi.fn()}
        onCommit={vi.fn()}
        onDeleteForever={vi.fn()}
      />,
    )

    fireEvent.click(screen.getByTestId('llm-transparency-toggle'))

    // Deduplicated pill (only one [CUSTOM-01] rendered)
    expect(screen.getAllByTestId('custom-codebook-pill-[CUSTOM-01]')).toHaveLength(1)

    // Reject < 3 char selection with inline hint
    const textarea = screen.getByTestId('transparency-prompt-textarea') as HTMLTextAreaElement
    textarea.setSelectionRange(0, 2)
    fireEvent.select(textarea)
    expect(screen.getByTestId('codebook-selection-hint').textContent).toContain('at least 3 characters')
    expect(screen.queryByTestId('highlight-to-codebook-bar')).toBeNull()

    // Remove custom pill via ×
    fireEvent.click(screen.getByTestId('remove-codebook-pill-[CUSTOM-01]'))
    expect(onDeleteTerm).toHaveBeenCalledWith('c1')

    // Edit prompt & click Re-run AI with edited prompt -> 422 leak_blocked alert
    fireEvent.change(textarea, { target: { value: 'Edited prompt with unredacted token' } })
    fireEvent.click(screen.getByTestId('rerun-ai-redaction-btn'))

    await waitFor(() => {
      expect(onRevise).toHaveBeenCalledWith(
        expect.any(Object),
        expect.any(Object),
        'Re-run proposal with edited prompt',
        { edited_prompt: 'Edited prompt with unredacted token', force: true },
      )
    })
    expect(await screen.findByTestId('transparency-leak-error')).toBeTruthy()
  })

  it('R3-08: hydrates structured AI fields, protects manually edited fields via dirtyFieldsRef, applies + Create & apply taxonomy chips, and expands Card 3 on /ai/revise "reply with thanks" + quick reply pills + decode_mismatch', async () => {
    const onAddTaxonomy = vi.fn().mockResolvedValue(undefined)
    const onRevise = vi.fn().mockResolvedValue({
      reply_draft: 'Thank you for sending the invoice — received!',
      needs_reply: true,
      assistant_note: 'Drafted a polite thank-you reply.',
    })
    const onRedraft = vi.fn().mockResolvedValue({
      reply_text: 'Confirmed with [UNKNOWN_TOKEN] — please verify.',
      decode_mismatch: true,
    })

    const mailA = makeSyntheticMail({ id: 'mail-r3-a', title: 'Vendor Quote Q4' })
    const { rerender } = render(
      <ProposalCommandCenter
        mail={mailA}
        tagOptions={TAG_OPTIONS}
        engineProposals={[
          {
            engine: 'ai',
            label: 'AI',
            status: 'ready',
            workspaces: ['Company'],
            tags: ['Invoices'],
            nb_labels: ['Needs reply'],
            email_labels: ['Vendors'],
            disposition: 'keep',
            priority: 'high',
            summary: 'AI summary of Q4 vendor quote.',
            plan_sentence: 'File Q4 quote in Company and keep in Inbox.',
            proposed_new_taxonomy: { tags: ['VendorQuotes'], nb_labels: ['Q4 Review'] },
            winning_engine: 'ai',
          },
        ]}
        onAddTaxonomyItem={onAddTaxonomy}
        onReviseDraftWithAi={onRevise}
        onRedraft={onRedraft}
        onIgnoreAndBin={vi.fn()}
        onCommit={vi.fn()}
        onDeleteForever={vi.fn()}
      />,
    )

    // Hydrated Card 1 summary & Spotlight plan sentence
    expect((screen.getByTestId('editable-summary-input') as HTMLTextAreaElement).value).toBe('AI summary of Q4 vendor quote.')
    expect(screen.getByTestId('suggested-plan-sentence').textContent).toBe('File Q4 quote in Company and keep in Inbox.')

    // Owner manually edits summary -> marks dirtyFieldsRef
    fireEvent.change(screen.getByTestId('editable-summary-input'), { target: { value: 'Owner custom summary' } })

    // New AI suggestion arrives for same mail -> MUST NOT overwrite owner's dirty summary!
    rerender(
      <ProposalCommandCenter
        mail={mailA}
        tagOptions={TAG_OPTIONS}
        engineProposals={[
          {
            engine: 'ai',
            label: 'AI',
            status: 'ready',
            workspaces: ['Company'],
            tags: ['Invoices'],
            disposition: 'keep',
            summary: 'Overwriting AI summary that should be ignored',
            proposed_new_taxonomy: { tags: ['VendorQuotes'], nb_labels: ['Q4 Review'] },
          },
        ]}
        onAddTaxonomyItem={onAddTaxonomy}
        onReviseDraftWithAi={onRevise}
        onRedraft={onRedraft}
        onIgnoreAndBin={vi.fn()}
        onCommit={vi.fn()}
        onDeleteForever={vi.fn()}
      />,
    )
    expect((screen.getByTestId('editable-summary-input') as HTMLTextAreaElement).value).toBe('Owner custom summary')

    // 1-click dashed + Create & apply taxonomy chip
    const tagChip = screen.getByTestId('proposed-taxonomy-chip-tags-vendorquotes')
    fireEvent.click(tagChip)
    await waitFor(() => {
      expect(onAddTaxonomy).toHaveBeenCalledWith('tags', 'VendorQuotes')
    })

    // /ai/revise "reply with thanks" immediately populates and expands Card 3
    fireEvent.click(screen.getByTestId('ask-ai-revise-btn'))
    fireEvent.change(screen.getByLabelText('AI Instruction'), { target: { value: 'reply with thanks' } })
    fireEvent.click(screen.getByRole('button', { name: 'Revise draft' }))
    expect(await screen.findByTestId('microform-reply')).toBeTruthy()
    expect((screen.getByLabelText('Reply draft') as HTMLTextAreaElement).value).toContain('Thank you for sending the invoice')

    // Quick reply intent pill -> decode_mismatch warning disables Send until edited
    fireEvent.click(screen.getByTestId('quick-reply-pill-confirm'))
    await waitFor(() => {
      expect(onRedraft).toHaveBeenCalledWith(mailA, expect.any(Object), { intent: 'confirm' })
    })
    expect(await screen.findByTestId('decode-mismatch-warning')).toBeTruthy()
    expect((screen.getByTestId('reply-send-mode-send') as HTMLButtonElement).disabled).toBe(true)

    // Editing reply text to remove unknown bracket token clears decode_mismatch and re-enables Send
    fireEvent.change(screen.getByLabelText('Reply draft'), { target: { value: 'Confirmed — please proceed.' } })
    expect(screen.queryByTestId('decode-mismatch-warning')).toBeNull()
    expect((screen.getByTestId('reply-send-mode-send') as HTMLButtonElement).disabled).toBe(false)
  })

  it('R3-09 & R3-10: auto-selects winning_engine tab across 4 engines and shows V2-01 Presidio scrubbed badge on Patient mail unless patientLocalOnly is on', () => {
    const { rerender } = render(
      <ProposalCommandCenter
        mail={makeSyntheticMail()}
        tagOptions={TAG_OPTIONS}
        isPatientClassified={true}
        patientLocalOnly={false}
        engineProposals={[
          { engine: 'ai', label: 'AI', status: 'ready', workspaces: ['Clinic'], tags: [], disposition: 'keep' },
          { engine: 'decision', label: 'Decision', status: 'ready', workspaces: ['Clinic'], tags: [], disposition: 'archive', winning_engine: 'decision' },
          { engine: 'ml', label: 'ML', status: 'ready', workspaces: ['Clinic'], tags: [], disposition: 'keep' },
          { engine: 'rules', label: 'Plain Code', status: 'not_run', workspaces: [], tags: [], disposition: null },
        ]}
        onIgnoreAndBin={vi.fn()}
        onCommit={vi.fn()}
        onDeleteForever={vi.fn()}
      />,
    )

    // 4 engine tabs present & winning_engine ("decision") auto-selected
    expect(screen.getByTestId('engine-proposal-decision').getAttribute('aria-pressed')).toBe('true')
    // V2-01 Presidio scrubbed badge shown and Ask AI to revise is NOT blanket-disabled
    expect(screen.getByTestId('presidio-scrubbed-badge')).toBeTruthy()
    expect((screen.getByTestId('ask-ai-revise-btn') as HTMLButtonElement).disabled).toBe(false)

    // Turning patientLocalOnly on hides Presidio badge and disables Ask AI to revise
    rerender(
      <ProposalCommandCenter
        mail={makeSyntheticMail()}
        tagOptions={TAG_OPTIONS}
        isPatientClassified={true}
        patientLocalOnly={true}
        onIgnoreAndBin={vi.fn()}
        onCommit={vi.fn()}
        onDeleteForever={vi.fn()}
      />,
    )
    expect(screen.queryByTestId('presidio-scrubbed-badge')).toBeNull()
    expect((screen.getByTestId('ask-ai-revise-btn') as HTMLButtonElement).disabled).toBe(true)
  })

  it('Major #5: normalizes real server enums (decision_model, summary, medium, unsubscribe) cleanly on hydration', () => {
    render(
      <ProposalCommandCenter
        mail={makeSyntheticMail({ id: 'mail-enum-norm' })}
        tagOptions={TAG_OPTIONS}
        engineProposals={[
          {
            engine: 'ai',
            label: 'AI',
            status: 'ready',
            workspaces: ['Personal'],
            tags: [],
            disposition: 'keep',
          },
          {
            engine: 'decision',
            label: 'Decision',
            status: 'ready',
            workspaces: ['Personal'],
            tags: ['Newsletters'],
            // Real server enum spellings cast through unknown to mirror wire payloads
            disposition: 'unsubscribe' as unknown as 'bin',
            retention: 'summary' as unknown as 'summary_points',
            priority: 'medium' as unknown as 'normal',
            winning_engine: 'decision_model' as unknown as 'decision',
            summary: 'Promo newsletter — recommend unsubscribing.',
          },
        ]}
        onIgnoreAndBin={vi.fn()}
        onCommit={vi.fn()}
        onDeleteForever={vi.fn()}
      />,
    )

    // winning_engine: 'decision_model' -> auto-selects Decision tab
    expect(screen.getByTestId('engine-proposal-decision').getAttribute('aria-pressed')).toBe('true')
    // retention: 'summary' -> Summary radio active
    const retentionGroup = screen.getByRole('radiogroup', { name: 'Retention mode' })
    expect(within(retentionGroup).getByRole('radio', { name: 'Summary' }).getAttribute('aria-checked')).toBe('true')
    // disposition: 'unsubscribe' -> Bin radio active + unsubscribe-recommended-note shown
    const dispGroup = screen.getByRole('radiogroup', { name: 'Email Disposition' })
    expect(within(dispGroup).getByRole('radio', { name: 'Bin' }).getAttribute('aria-checked')).toBe('true')
    expect(screen.getByTestId('unsubscribe-recommended-note')).toBeTruthy()
    // priority: 'medium' -> Normal radio active
    fireEvent.click(screen.getByTestId('categorisation-toggle'))
    const prioGroup = screen.getByRole('radiogroup', { name: 'Priority' })
    expect(within(prioGroup).getByRole('radio', { name: 'Normal' }).getAttribute('aria-checked')).toBe('true')
  })

  it('Major #8: immediately downgrades reply_send_mode from send to save_draft when decode_mismatch is true, clears on clean redraft, and updates selectedEngine when winning_engine changes on same mail', async () => {
    const onCommit = vi.fn()
    const onRedraft = vi.fn().mockResolvedValue({
      reply_text: 'Hi team, thanks for the invoice — received cleanly.',
      decode_mismatch: false,
    })
    const mail = makeSyntheticMail({ id: 'mail-decode-downgrade' })
    const { rerender } = render(
      <ProposalCommandCenter
        mail={mail}
        tagOptions={TAG_OPTIONS}
        engineProposals={[
          {
            engine: 'ai',
            label: 'AI',
            status: 'ready',
            workspaces: ['Company'],
            tags: [],
            disposition: 'keep',
            needs_reply: true,
            reply_draft: 'Hi [NB_PERSON_1], thanks for the invoice.',
            reply_send_mode: 'send',
            decode_mismatch: true,
            winning_engine: 'ai',
          },
          {
            engine: 'decision',
            label: 'Decision',
            status: 'ready',
            workspaces: ['Company'],
            tags: [],
            disposition: 'archive',
          },
        ]}
        onRedraft={onRedraft}
        onIgnoreAndBin={vi.fn()}
        onCommit={onCommit}
        onDeleteForever={vi.fn()}
      />,
    )

    // Warning shown, Send radio disabled, and active mode downgraded immediately to Save Draft
    expect(screen.getByTestId('decode-mismatch-warning')).toBeTruthy()
    const sendRadio = screen.getByTestId('reply-send-mode-send') as HTMLButtonElement
    const saveDraftRadio = screen.getByTestId('reply-send-mode-save_draft') as HTMLButtonElement
    expect(sendRadio.disabled).toBe(true)
    expect(saveDraftRadio.getAttribute('aria-checked')).toBe('true')

    // Approving commits with save_draft (NEVER send)
    fireEvent.click(screen.getByTestId('do-it-btn'))
    expect(onCommit).toHaveBeenCalledWith(
      expect.any(Object),
      expect.objectContaining({ replySendMode: 'save_draft' }),
      undefined,
    )

    // Clean redraft replaces unresolved reply -> clears decodeMismatch and re-enables Send
    fireEvent.click(screen.getByTestId('quick-reply-pill-thanks'))
    await waitFor(() => {
      expect(screen.queryByTestId('decode-mismatch-warning')).toBeNull()
    })
    expect((screen.getByTestId('reply-send-mode-send') as HTMLButtonElement).disabled).toBe(false)

    // winning_engine changes on same mail (user hasn't manually switched tabs) -> auto-updates to Decision AND hydrates draft fields
    rerender(
      <ProposalCommandCenter
        mail={mail}
        tagOptions={TAG_OPTIONS}
        engineProposals={[
          {
            engine: 'ai',
            label: 'AI',
            status: 'ready',
            workspaces: ['Company'],
            tags: [],
            disposition: 'keep',
          },
          {
            engine: 'decision',
            label: 'Decision',
            status: 'ready',
            workspaces: ['Personal'],
            tags: ['DecisionTag'],
            disposition: 'archive',
            winning_engine: 'decision',
          },
        ]}
        onRedraft={onRedraft}
        onIgnoreAndBin={vi.fn()}
        onCommit={onCommit}
        onDeleteForever={vi.fn()}
      />,
    )
    expect(screen.getByTestId('engine-proposal-decision').getAttribute('aria-pressed')).toBe('true')
    const dispGroup = screen.getByRole('radiogroup', { name: 'Email Disposition' })
    expect(within(dispGroup).getByRole('radio', { name: 'Archive' }).getAttribute('aria-checked')).toBe('true')
    expect(screen.getByTestId('categorisation-compact-summary').textContent).toContain('Personal')
  })

  it('disables Unsubscribe and Snooze confirm buttons when handlers are absent and shows Tier 2 Send-As fallback warning', () => {
    const mail = makeSyntheticMail({
      sender: 'Offers <news@brand.example>',
      list_unsubscribe_mailto: 'mailto:unsub@brand.example?subject=track',
      auth_dkim: 'pass',
    })
    render(
      <ProposalCommandCenter
        mail={mail}
        tagOptions={TAG_OPTIONS}
        sendAsAddresses={[]}
        onIgnoreAndBin={vi.fn()}
        onCommit={vi.fn()}
        onDeleteForever={vi.fn()}
      />,
    )

    fireEvent.click(screen.getByTestId('prime-action-unsubscribe'))
    expect(screen.getByTestId('unsubscribe-sendas-fallback').textContent).toContain('No verified Send-As address')
    expect((screen.getByTestId('confirm-unsubscribe-btn') as HTMLButtonElement).disabled).toBe(true)

    fireEvent.click(screen.getByTestId('prime-action-snooze'))
    expect((screen.getByTestId('confirm-snooze-btn') as HTMLButtonElement).disabled).toBe(true)
    expect(screen.getByTestId('snooze-unavailable-note')).toBeTruthy()
  })

  it('R3-16: renders Rolling Context badge for normal vs PHI mail and toggles include_rolling_context on re-run', async () => {
    const onRevise = vi.fn(async () => ({ assistant_note: 'Revised without rolling context.' }))
    const { rerender } = render(
      <ProposalCommandCenter
        mail={makeSyntheticMail()}
        tagOptions={TAG_OPTIONS}
        rollingContextLayers={['Workspace', 'Person', 'Last 5']}
        onIgnoreAndBin={vi.fn()}
        onCommit={vi.fn()}
        onDeleteForever={vi.fn()}
        onReviseDraftWithAi={onRevise}
      />,
    )

    expect(screen.getByTestId('rolling-context-badge').textContent).toContain('Context: Workspace · Person · Last 5')

    // Open Transparency accordion and uncheck Include rolling context
    fireEvent.click(screen.getByTestId('llm-transparency-toggle'))
    const checkbox = screen.getByTestId('include-rolling-context-checkbox') as HTMLInputElement
    expect(checkbox.checked).toBe(true)
    fireEvent.click(checkbox)
    expect(checkbox.checked).toBe(false)
    expect(screen.getByTestId('rolling-context-badge').textContent).toContain('Context: Off')

    fireEvent.click(screen.getByTestId('rerun-ai-redaction-btn'))
    await waitFor(() => {
      expect(onRevise).toHaveBeenCalledWith(
        expect.any(Object),
        expect.any(Object),
        'Re-run proposal with edited prompt',
        expect.objectContaining({ include_rolling_context: false }),
      )
    })

    // On PHI mail, badge strictly reads Context: Off (Patient / Classified)
    rerender(
      <ProposalCommandCenter
        mail={{ ...makeSyntheticMail(), id: 'mail-rc-phi' }}
        tagOptions={TAG_OPTIONS}
        isPatientClassified
        onIgnoreAndBin={vi.fn()}
        onCommit={vi.fn()}
        onDeleteForever={vi.fn()}
      />,
    )
    expect(screen.getByTestId('rolling-context-badge').textContent).toContain('Context: Off (Patient / Classified)')

    // Server context_layers_used ['A'] maps cleanly to Context: Workspace
    rerender(
      <ProposalCommandCenter
        mail={{
          ...makeSyntheticMail({ ai_suggestion: { context_layers_used: ['A'] } }),
          id: 'mail-rc-layer-a',
        }}
        tagOptions={TAG_OPTIONS}
        onIgnoreAndBin={vi.fn()}
        onCommit={vi.fn()}
        onDeleteForever={vi.fn()}
      />,
    )
    expect(screen.getByTestId('rolling-context-badge').textContent).toContain('Context: Workspace')

    // Empty context_layers_used [] renders Context: None (never claims layers that were not used)
    rerender(
      <ProposalCommandCenter
        mail={{
          ...makeSyntheticMail({ ai_suggestion: { context_layers_used: [] } }),
          id: 'mail-rc-empty',
        }}
        tagOptions={TAG_OPTIONS}
        onIgnoreAndBin={vi.fn()}
        onCommit={vi.fn()}
        onDeleteForever={vi.fn()}
      />,
    )
    expect(screen.getByTestId('rolling-context-badge').textContent).toContain('Context: None')
  })

  it('R3-17: Prime Action Calendar Save Event calls onQuickCalendar and shows 1-click .ics download toast', async () => {
    const onQuickCalendar = vi.fn(async () => ({
      id: 'cal-saved-9',
      title: 'April Invoice Review',
      start_at: '2026-12-30T04:30:00Z',
    }))

    render(
      <ProposalCommandCenter
        mail={{ ...makeSyntheticMail(), id: 'mail-cal-1' }}
        tagOptions={TAG_OPTIONS}
        onIgnoreAndBin={vi.fn()}
        onQuickCalendar={onQuickCalendar}
        onCommit={vi.fn()}
        onDeleteForever={vi.fn()}
      />,
    )

    fireEvent.click(screen.getByTestId('prime-action-calendar'))
    expect(screen.getByTestId('prime-calendar-popover')).toBeTruthy()
    fireEvent.change(screen.getByLabelText('Calendar date'), { target: { value: '2026-12-30' } })
    fireEvent.change(screen.getByLabelText('Calendar time'), { target: { value: '10:00' } })
    fireEvent.click(screen.getByTestId('confirm-calendar-btn'))

    await waitFor(() => {
      expect(onQuickCalendar).toHaveBeenCalledWith(
        expect.objectContaining({ id: 'mail-cal-1' }),
        expect.objectContaining({ source_mail_id: 'mail-cal-1' }),
      )
    })
    expect(await screen.findByTestId('calendar-saved-toast')).toBeTruthy()
    expect(screen.getByTestId('calendar-saved-toast-ics').getAttribute('href')).toBe('/api/v1/calendar/events/cal-saved-9/ics')
  })

  it('R3-18: stages reply file upload, attaches from original email, removes staged chip, passes replyAttachments on Approve, and clears on cf-reauth', async () => {
    const onStageReplyFile = vi.fn(async (file: File) => ({
      id: 'staged-upload-1',
      filename: file.name,
      mime: file.type || 'application/pdf',
      size_bytes: file.size,
      source: 'upload' as const,
    }))
    const onStageAttachmentFromMail = vi.fn(async () => ({
      id: 'staged-orig-1',
      filename: '2026-11-01 CoastalBank Statement.pdf',
      mime: 'application/pdf',
      size_bytes: 48200,
      source: 'original_mail' as const,
    }))
    const onDeleteStagedAttachment = vi.fn(async () => {})
    const onCommit = vi.fn()

    render(
      <ProposalCommandCenter
        mail={{ ...makeSyntheticMail(), id: 'mail-att-1' }}
        tagOptions={TAG_OPTIONS}
        onIgnoreAndBin={vi.fn()}
        onStageReplyFile={onStageReplyFile}
        onStageAttachmentFromMail={onStageAttachmentFromMail}
        onDeleteStagedAttachment={onDeleteStagedAttachment}
        onCommit={onCommit}
        onDeleteForever={vi.fn()}
      />,
    )

    // Expand Reply/All microform
    fireEvent.click(screen.getByTestId('followup-reply_all'))
    expect(screen.getByTestId('reply-attachments-section')).toBeTruthy()

    // Upload a file via file input
    const fileInput = screen.getByTestId('reply-attach-file-input') as HTMLInputElement
    const smallFile = new File(['hello pdf'], 'receipt.pdf', { type: 'application/pdf' })
    fireEvent.change(fileInput, { target: { files: [smallFile] } })

    expect(await screen.findByTestId('staged-reply-att-staged-upload-1')).toBeTruthy()
    expect(onStageReplyFile).toHaveBeenCalledTimes(1)

    // Attach from original email passes real sourceRef (filename when no id/sha256)
    const origBtn = screen.getByTestId('attach-original-mail-att-1-att-0')
    fireEvent.click(origBtn)
    expect(await screen.findByTestId('staged-reply-att-staged-orig-1')).toBeTruthy()
    expect(onStageAttachmentFromMail).toHaveBeenCalledWith('mail-att-1', '2026-11-01 CoastalBank Statement.pdf')

    // Remove the uploaded chip
    fireEvent.click(screen.getByTestId('remove-staged-att-staged-upload-1'))
    await waitFor(() => {
      expect(screen.queryByTestId('staged-reply-att-staged-upload-1')).toBeNull()
    })
    expect(onDeleteStagedAttachment).toHaveBeenCalledWith('staged-upload-1')

    // Approve passes remaining staged replyAttachments into draft
    fireEvent.click(screen.getByTestId('do-it-btn'))
    expect(onCommit).toHaveBeenCalledWith(
      expect.any(Object),
      expect.objectContaining({
        replyAttachments: [expect.objectContaining({ id: 'staged-orig-1', filename: '2026-11-01 CoastalBank Statement.pdf' })],
      }),
      undefined,
    )

    // Dispatching nambox:cf-reauth clears staged attachments deterministically
    window.dispatchEvent(new CustomEvent('nambox:cf-reauth'))
    await waitFor(() => {
      expect(screen.queryByTestId('staged-reply-attachments')).toBeNull()
    })
  })

  it('R3-18 guards: disables Approve while staging, retains file 1 when file 2 fails, cleans up abandoned files on mail switch, and honors explicit empty context_layers_used', async () => {
    let resolveFirst: ((v: { id: string; filename: string; mime: string; size_bytes: number; source: 'upload' }) => void) | null = null
    let callCount = 0
    const onStageReplyFile = vi.fn((file: File) => {
      callCount += 1
      if (callCount === 1) {
        return new Promise<{ id: string; filename: string; mime: string; size_bytes: number; source: 'upload' }>((resolve) => {
          resolveFirst = resolve
        })
      }
      return Promise.reject(new Error(`Rejected ${file.name}`))
    })
    const onDeleteStagedAttachment = vi.fn(async () => {})
    const sha = 'a'.repeat(64)
    const mailWithSha = makeSyntheticMail({
      attachments: [{ name: 'statement.pdf', mime: 'application/pdf', size_bytes: 1024, sha256: sha }],
      ai_suggestion: { context_layers_used: ['A', 'B'] },
    })

    const { rerender } = render(
      <ProposalCommandCenter
        mail={mailWithSha}
        tagOptions={TAG_OPTIONS}
        engineProposals={[
          {
            engine: 'ai',
            label: 'AI',
            status: 'ready',
            workspaces: ['Company'],
            tags: [],
            disposition: 'archive',
            context_layers_used: [],
          },
        ]}
        onIgnoreAndBin={vi.fn()}
        onStageReplyFile={onStageReplyFile}
        onDeleteStagedAttachment={onDeleteStagedAttachment}
        onCommit={vi.fn()}
        onDeleteForever={vi.fn()}
      />,
    )

    // Explicit context_layers_used: [] on selected engine is authoritative (never falls back to ai_suggestion ['A', 'B'])
    expect(screen.getByTestId('rolling-context-badge').textContent).toContain('Context: None')

    // Expand reply form and start multi-file upload where file 1 succeeds and file 2 fails
    fireEvent.click(screen.getByTestId('followup-reply_all'))
    const fileInput = screen.getByTestId('reply-attach-file-input') as HTMLInputElement
    const file1 = new File(['one'], 'first.pdf', { type: 'application/pdf' })
    const file2 = new File(['two'], 'second.pdf', { type: 'application/pdf' })
    fireEvent.change(fileInput, { target: { files: [file1, file2] } })

    // While upload is in flight, Approve button is disabled
    expect((screen.getByTestId('do-it-btn') as HTMLButtonElement).disabled).toBe(true)

    resolveFirst!({ id: 'staged-first', filename: 'first.pdf', mime: 'application/pdf', size_bytes: 3, source: 'upload' })

    // File 1 is retained in UI state even though file 2 failed
    expect(await screen.findByTestId('staged-reply-att-staged-first')).toBeTruthy()
    expect(await screen.findByTestId('reply-attach-error')).toBeTruthy()
    expect((screen.getByTestId('do-it-btn') as HTMLButtonElement).disabled).toBe(false)

    // Switching mails without approving best-effort deletes the abandoned staged attachment
    rerender(
      <ProposalCommandCenter
        mail={{ ...makeSyntheticMail(), id: 'mail-other-2' }}
        tagOptions={TAG_OPTIONS}
        onIgnoreAndBin={vi.fn()}
        onDeleteStagedAttachment={onDeleteStagedAttachment}
        onCommit={vi.fn()}
        onDeleteForever={vi.fn()}
      />,
    )
    await waitFor(() => {
      expect(onDeleteStagedAttachment).toHaveBeenCalledWith('staged-first')
    })
  })

  it('R3-20: shows 1-click Link to existing story banner without silent auto-merge, dispatches nambox:stories-updated on click, and hides on PHI mail', async () => {
    const onSuggestStory = vi.fn(async () => ({
      story_id: 'story-99',
      title: 'Annual Health Policy Renewal',
      vendor: 'ShieldCare',
      reference_no: 'POL-9921',
    }))
    const onLinkStory = vi.fn(async () => ({ linked: true }))
    const updatedSpy = vi.fn()
    window.addEventListener('nambox:stories-updated', updatedSpy)

    try {
      const mail = makeSyntheticMail()
      const { rerender } = render(
        <ProposalCommandCenter
          mail={mail}
          tagOptions={TAG_OPTIONS}
          onSuggestStory={onSuggestStory}
          onLinkStory={onLinkStory}
          onIgnoreAndBin={vi.fn()}
          onCommit={vi.fn()}
          onDeleteForever={vi.fn()}
        />,
      )

      // Banner renders with matching story title and ref, and NEVER silently auto-merges
      const banner = await screen.findByTestId('story-link-banner')
      expect(banner.textContent).toContain('Matches open story:')
      expect(banner.textContent).toContain('Annual Health Policy Renewal')
      expect(banner.textContent).toContain('Ref POL-9921')
      expect(onLinkStory).not.toHaveBeenCalled()

      // Clicking Link to existing story links explicitly and dispatches nambox:stories-updated
      fireEvent.click(screen.getByTestId('link-to-story-btn'))
      await waitFor(() => {
        expect(onLinkStory).toHaveBeenCalledWith(
          'story-99',
          expect.objectContaining({ mail_id: mail.id }),
        )
      })
      expect(await screen.findByTestId('story-linked-confirmation')).toBeTruthy()
      expect(screen.getByTestId('story-linked-confirmation').textContent).toBe(
        'Linked to Annual Health Policy Renewal',
      )
      expect(updatedSpy).toHaveBeenCalledTimes(1)

      // Strict PHI isolation: on Patient / Classified mail, never query suggestStory or render banner
      const phiSuggestSpy = vi.fn(async () => ({
        story_id: 'story-phi',
        title: 'Should Never Appear',
      }))
      const phiMail = makeSyntheticMail({
        story_link_suggestion: {
          story_id: 'story-phi',
          title: 'Should Never Appear',
          reference_no: 'PHI-001',
        },
      })
      rerender(
        <ProposalCommandCenter
          mail={phiMail}
          tagOptions={TAG_OPTIONS}
          isPatientClassified
          onSuggestStory={phiSuggestSpy}
          onLinkStory={onLinkStory}
          onIgnoreAndBin={vi.fn()}
          onCommit={vi.fn()}
          onDeleteForever={vi.fn()}
        />,
      )
      expect(screen.queryByTestId('story-link-banner')).toBeNull()
      expect(phiSuggestSpy).not.toHaveBeenCalled()
    } finally {
      window.removeEventListener('nambox:stories-updated', updatedSpy)
    }
  })

  it('R3-20 (CR #29/#30): preserves dismissal on same-mail refresh and emits nambox:stories-updated even if user switches mail mid-link', async () => {
    const updatedSpy = vi.fn()
    window.addEventListener('nambox:stories-updated', updatedSpy)
    const deferred: { resolve: (() => void) | null } = { resolve: null }
    const onLinkStory = vi.fn(
      () =>
        new Promise<{ linked: boolean }>((res) => {
          deferred.resolve = () => res({ linked: true })
        }),
    )

    try {
      const suggestionField = {
        story_id: 'story-cr-1',
        title: 'Fiber Upgrade Order',
        reference_no: 'ORD-55',
      }
      const mailA1 = makeSyntheticMail({ story_link_suggestion: suggestionField })
      const { rerender } = render(
        <ProposalCommandCenter
          mail={mailA1}
          tagOptions={TAG_OPTIONS}
          onLinkStory={onLinkStory}
          onIgnoreAndBin={vi.fn()}
          onCommit={vi.fn()}
          onDeleteForever={vi.fn()}
        />,
      )

      expect(await screen.findByTestId('story-link-banner')).toBeTruthy()
      // Dismiss banner, then re-render with a fresh mail object reference for the SAME mail.id & story_id
      fireEvent.click(screen.getByTestId('dismiss-story-link-btn'))
      expect(screen.queryByTestId('story-link-banner')).toBeNull()

      const mailA2 = makeSyntheticMail({ story_link_suggestion: { ...suggestionField } })
      rerender(
        <ProposalCommandCenter
          mail={mailA2}
          tagOptions={TAG_OPTIONS}
          onLinkStory={onLinkStory}
          onIgnoreAndBin={vi.fn()}
          onCommit={vi.fn()}
          onDeleteForever={vi.fn()}
        />,
      )
      expect(screen.queryByTestId('story-link-banner')).toBeNull()

      // Switch to a different mail B, start linking, then switch to mail C before link resolves
      const mailB: RecordView = {
        ...makeSyntheticMail({ story_link_suggestion: suggestionField }),
        id: 'mail-b',
      }
      const mailC: RecordView = {
        ...makeSyntheticMail(),
        id: 'mail-c',
      }
      rerender(
        <ProposalCommandCenter
          mail={mailB}
          tagOptions={TAG_OPTIONS}
          onLinkStory={onLinkStory}
          onIgnoreAndBin={vi.fn()}
          onCommit={vi.fn()}
          onDeleteForever={vi.fn()}
        />,
      )
      fireEvent.click(await screen.findByTestId('link-to-story-btn'))
      rerender(
        <ProposalCommandCenter
          mail={mailC}
          tagOptions={TAG_OPTIONS}
          onSuggestStory={vi.fn(async () => null)}
          onLinkStory={onLinkStory}
          onIgnoreAndBin={vi.fn()}
          onCommit={vi.fn()}
          onDeleteForever={vi.fn()}
        />,
      )
      deferred.resolve?.()
      await waitFor(() => expect(updatedSpy).toHaveBeenCalledTimes(1))
      // Mail C must NOT show mail B's linked confirmation
      expect(screen.queryByTestId('story-linked-confirmation')).toBeNull()
    } finally {
      window.removeEventListener('nambox:stories-updated', updatedSpy)
    }
  })

  it('defaults Snooze and Calendar prime popovers to current local date and time', () => {
    vi.useFakeTimers()
    try {
      vi.setSystemTime(new Date(2026, 11, 30, 14, 25, 30))
      const onQuickSnooze = vi.fn(async () => {})
      render(
        <ProposalCommandCenter
          mail={makeSyntheticMail()}
          tagOptions={TAG_OPTIONS}
          onQuickSnooze={onQuickSnooze}
          onIgnoreAndBin={vi.fn()}
          onCommit={vi.fn()}
          onDeleteForever={vi.fn()}
        />,
      )

      fireEvent.click(screen.getByTestId('prime-action-snooze'))
      expect((screen.getByLabelText('Snooze date') as HTMLInputElement).value).toBe('2026-12-30')
      expect((screen.getByLabelText('Snooze time') as HTMLInputElement).value).toBe('14:25')

      // Clicking Snooze immediately at current minute keeps popover open with notice instead of hitting server 422
      fireEvent.click(screen.getByTestId('confirm-snooze-btn'))
      expect(onQuickSnooze).not.toHaveBeenCalled()
      expect(screen.getByTestId('prime-snooze-popover')).toBeTruthy()
      expect(screen.getByText(/Choose a future date and time to snooze/i)).toBeTruthy()

      fireEvent.click(screen.getByTestId('prime-action-calendar'))
      expect((screen.getByLabelText('Calendar date') as HTMLInputElement).value).toBe('2026-12-30')
      expect((screen.getByLabelText('Calendar time') as HTMLInputElement).value).toBe('14:25')
    } finally {
      vi.useRealTimers()
    }
  })

  it('W2-D3: renders compact 3-line Finance bridge card with Open in Finance deep-link for parsed invoice, Unlock & Parse for locked PDF, and hides when masked', () => {
    const parsedInvoiceMail = makeSyntheticMail({
      attachments: [
        { name: '2026-12-10 Harbour-Invoice.pdf', mime: 'application/pdf', size_bytes: 28000, password_protected: false },
      ],
      parsed_invoice: {
        vendor_name: 'Harbour Diagnostic Supplies',
        invoice_number: 'HDS-2026-0412',
        grand_total_paise: 814_200,
      },
      finance_checks_passed: true,
    })

    const { rerender } = render(
      <ProposalCommandCenter
        mail={parsedInvoiceMail}
        tagOptions={TAG_OPTIONS}
        onIgnoreAndBin={vi.fn()}
        onCommit={vi.fn()}
        onDeleteForever={vi.fn()}
      />,
    )

    const bridge = screen.getByTestId('finance-bridge-card')
    expect(bridge.textContent).toContain('Harbour Diagnostic Supplies')
    expect(bridge.textContent).toContain('Inv #HDS-2026-0412')
    expect(screen.getByTestId('finance-bridge-total').textContent).toBe('₹8,142.00')
    expect(screen.getByTestId('finance-bridge-checks').textContent).toContain('Checks passed')
    const openLink = screen.getByTestId('finance-open-link') as HTMLAnchorElement
    expect(openLink.getAttribute('href')).toBe('/finance?record=mail-gb4-1&tab=invoices')

    // Password-protected statement PDF shows Unlock & Parse button
    rerender(
      <ProposalCommandCenter
        mail={makeSyntheticMail()}
        tagOptions={TAG_OPTIONS}
        onIgnoreAndBin={vi.fn()}
        onCommit={vi.fn()}
        onDeleteForever={vi.fn()}
      />,
    )
    const unlockLink = screen.getByTestId('finance-unlock-parse-link') as HTMLAnchorElement
    expect(unlockLink.textContent).toContain('Unlock & Parse')
    expect(unlockLink.getAttribute('href')).toContain('/finance?record=mail-gb4-1')
    expect(unlockLink.getAttribute('href')).toContain('action=unlock')

    // Strictly hidden when masked (PHI/held mail)
    rerender(
      <ProposalCommandCenter
        mail={parsedInvoiceMail}
        tagOptions={TAG_OPTIONS}
        masked
        onIgnoreAndBin={vi.fn()}
        onCommit={vi.fn()}
        onDeleteForever={vi.fn()}
      />,
    )
    expect(screen.queryByTestId('finance-bridge-card')).toBeNull()

    // Strictly hidden when isPatientClassified=true even with masked=false (adversarial finding #1)
    rerender(
      <ProposalCommandCenter
        mail={parsedInvoiceMail}
        tagOptions={TAG_OPTIONS}
        isPatientClassified
        masked={false}
        onIgnoreAndBin={vi.fn()}
        onCommit={vi.fn()}
        onDeleteForever={vi.fn()}
      />,
    )
    expect(screen.queryByTestId('finance-bridge-card')).toBeNull()

    // Strictly hidden when record fields carry sensitivity: 'phi'
    const phiMail = makeSyntheticMail({
      sensitivity: 'phi',
      parsed_invoice: {
        vendor_name: 'Clinic Billing',
        invoice_number: 'PHI-001',
        grand_total_paise: 100_000,
      },
    })
    rerender(
      <ProposalCommandCenter
        mail={phiMail}
        tagOptions={TAG_OPTIONS}
        masked={false}
        onIgnoreAndBin={vi.fn()}
        onCommit={vi.fn()}
        onDeleteForever={vi.fn()}
      />,
    )
    expect(screen.queryByTestId('finance-bridge-card')).toBeNull()

    // Strictly hidden when fields.held is a non-empty string ('patient' / 'unsure')
    const heldPatientMail = makeSyntheticMail({
      held: 'patient',
      parsed_invoice: {
        vendor_name: 'Held Patient Clinic',
        invoice_number: 'HELD-001',
        grand_total_paise: 150_000,
      },
    })
    rerender(
      <ProposalCommandCenter
        mail={heldPatientMail}
        tagOptions={TAG_OPTIONS}
        masked={false}
        onIgnoreAndBin={vi.fn()}
        onCommit={vi.fn()}
        onDeleteForever={vi.fn()}
      />,
    )
    expect(screen.queryByTestId('finance-bridge-card')).toBeNull()
  })
})



