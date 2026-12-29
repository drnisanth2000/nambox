// Shared unified RecordActionPanel for Workspaces, Tags, MyBox, and Outbox (Staging QA P0 #3).
// Reuses ProposalCommandCenter, extractAttachments, formatLocalTime, and strict PHI/held masking.
// Renders as a sticky right split-pane (>= 1024px) or a slide-up mobile bottom-sheet drawer (<= 1023px).
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { FacetOption, RecordView } from '../../api/contract'
import { ApiError } from '../../api/errors'
import { labelsOfMailRecord } from '../../api/mailV2'
import { fetchVerifiedSendAs, type VerifiedSendAsIdentity } from '../../api/workflows'
import { proposeAndApproveAction, snoozeMail, unsnoozeMail, type UnsubscribePlanInfo } from '../../api/wave3'
import { useApi } from '../../app/ApiContext'
import { useApiData } from '../../app/useApiData'
import {
  extractAttachments,
  formatBytes,
  ProposalCommandCenter,
  type PartialFailureStep,
  type ProposalDraftState,
} from '../ProposalCenter'
import { formatLocalTime } from '../../ui/formatTime'
import {
  boundedKey,
  buildEngineProposals,
  capturePillStyle,
  emailPillStyle,
  recordTimestampIso,
  resolveSafeRecordDisplay,
  shortKeyHash,
  workspacePillStyle,
  workspacesOfRecord,
} from './recordHelpers'
import css from './RecordActionPanel.module.css'

const COMPACT_MEDIA = '(max-width: 1023px)'
const FOCUSABLE_SELECTOR =
  'button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])'

function isCompactNow(): boolean {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return false
  return window.matchMedia(COMPACT_MEDIA).matches
}

export interface RecordActionPanelProps {
  record: RecordView | null
  loading?: boolean
  loadError?: string | null
  tagOptions?: readonly FacetOption[]
  onClose: () => void
  onMutated?: () => void | Promise<void>
  returnFocusTo?: HTMLElement | null
}

export function RecordActionPanel({
  record,
  loading = false,
  loadError = null,
  tagOptions: tagOptionsProp,
  onClose,
  onMutated,
  returnFocusTo = null,
}: RecordActionPanelProps) {
  const api = useApi()
  const [isCompact, setIsCompact] = useState<boolean>(isCompactNow)
  const [failedStep, setFailedStep] = useState<PartialFailureStep | null>(null)
  const [notice, setNotice] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [sendAsIdentities, setSendAsIdentities] = useState<VerifiedSendAsIdentity[]>([])
  const [snoozeUndo, setSnoozeUndo] = useState<{ mailId: string; timerId: number } | null>(null)
  const [undoingSnooze, setUndoingSnooze] = useState(false)

  const drawerRef = useRef<HTMLDivElement | null>(null)
  const closeBtnRef = useRef<HTMLButtonElement | null>(null)
  const submitNonceRef = useRef(0)
  const busyRef = useRef(false)
  const mountedRef = useRef(true)
  const selectionGenRef = useRef(0)
  const snoozeUndoRef = useRef<{ mailId: string; timerId: number } | null>(null)

  const clearSnoozeUndo = useCallback(() => {
    if (snoozeUndoRef.current) {
      window.clearTimeout(snoozeUndoRef.current.timerId)
      snoozeUndoRef.current = null
    }
    setSnoozeUndo(null)
  }, [])

  const open = Boolean(record || loading || loadError)

  const registry = useApiData((a) => a.getRegistry(), [], { cacheKey: 'shell:registry' })
  const rulesData = useApiData((a) => a.listRules(), [], { cacheKey: 'panel:rules' })

  const sendAsAddresses = useMemo(
    () => sendAsIdentities.map((i) => i.address).filter(Boolean),
    [sendAsIdentities],
  )

  useEffect(() => {
    let active = true
    void fetchVerifiedSendAs()
      .then((list) => {
        if (active && mountedRef.current) setSendAsIdentities(list)
      })
      .catch(() => {
        // Stand-in / offline harnesses without /workflows/send-as
      })
    return () => {
      active = false
    }
  }, [])

  const tagOptions: FacetOption[] = useMemo(() => {
    if (tagOptionsProp && tagOptionsProp.length > 0) return [...tagOptionsProp]
    return [...(registry.data?.facets.find((f) => f.key === 'workspace_tags')?.options ?? [])]
      .sort((a, b) => a.position - b.position)
  }, [registry.data, tagOptionsProp])

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      selectionGenRef.current += 1
      if (snoozeUndoRef.current) {
        window.clearTimeout(snoozeUndoRef.current.timerId)
        snoozeUndoRef.current = null
      }
    }
  }, [])

  // Reset per-record status/errors when switching records
  useEffect(() => {
    selectionGenRef.current += 1
    setFailedStep(null)
    setNotice(null)
    setError(null)
    clearSnoozeUndo()
  }, [clearSnoozeUndo, record?.id])

  // Clear state and close immediately on session end or record erasure
  useEffect(() => {
    const clear = () => {
      selectionGenRef.current += 1
      setFailedStep(null)
      setNotice(null)
      setError(null)
      setSendAsIdentities([])
      clearSnoozeUndo()
      onClose()
    }
    window.addEventListener('nambox:unauthorized', clear)
    window.addEventListener('nambox:logout', clear)
    window.addEventListener('nambox:record-erased', clear)
    return () => {
      window.removeEventListener('nambox:unauthorized', clear)
      window.removeEventListener('nambox:logout', clear)
      window.removeEventListener('nambox:record-erased', clear)
    }
  }, [clearSnoozeUndo, onClose])

  // Track responsive viewport breakpoint (<= 1023px = mobile bottom-sheet drawer)
  useEffect(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return
    const mq = window.matchMedia(COMPACT_MEDIA)
    const sync = () => setIsCompact(mq.matches)
    sync()
    if (typeof mq.addEventListener === 'function') {
      mq.addEventListener('change', sync)
      return () => mq.removeEventListener('change', sync)
    }
    return undefined
  }, [])

  const handleClose = useCallback(() => {
    onClose()
    returnFocusTo?.focus?.()
  }, [onClose, returnFocusTo])

  // Escape key & Tab focus trap when open as mobile bottom-sheet drawer
  useEffect(() => {
    if (!open || !isCompact) return
    closeBtnRef.current?.focus()
    const onKeyDown = (e: KeyboardEvent) => {
      if (document.querySelectorAll('[role="dialog"]').length > 1) return
      if (e.key === 'Escape') {
        e.preventDefault()
        handleClose()
        return
      }
      if (e.key === 'Tab') {
        const container = drawerRef.current
        if (!container) return
        const focusables = Array.from(container.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR))
          .filter((el) => !el.closest('[hidden]'))
        if (focusables.length === 0) return
        const first = focusables[0]!
        const last = focusables[focusables.length - 1]!
        if (e.shiftKey && (document.activeElement === first || !container.contains(document.activeElement))) {
          e.preventDefault()
          last.focus()
        } else if (!e.shiftKey && (document.activeElement === last || !container.contains(document.activeElement))) {
          e.preventDefault()
          first.focus()
        }
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [open, isCompact, handleClose])

  const safe = useMemo(() => (record ? resolveSafeRecordDisplay(record) : null), [record])
  const attachments = useMemo(
    () => (record && safe && !safe.masked ? extractAttachments(record) : []),
    [record, safe],
  )
  const recordWorkspaces = useMemo(
    () => (record && safe && !safe.masked ? workspacesOfRecord(record) : []),
    [record, safe],
  )
  const engineProposals = useMemo(
    () => (record && safe ? buildEngineProposals(record, rulesData.data ?? [], safe.masked) : []),
    [record, rulesData.data, safe],
  )

  const upsertLearnedRule = useCallback(async (
    senderAddr: string,
    workspaces: string[],
    action: 'keep' | 'archive' | 'trash',
    nonce: number,
  ) => {
    const trimmed = senderAddr.trim()
    if (!trimmed || workspaces.length === 0) return
    const existing = await api.listRules()
    const match = existing.find((r) =>
      r.when.sender?.trim().toLowerCase() === trimmed.toLowerCase()
      && !r.when.subject_has?.trim()
      && !r.when.recipient?.trim()
    )
    const key = boundedKey('urp-rule', [trimmed.toLowerCase(), workspaces.join(','), action], nonce)
    if (match) {
      await api.editRule(match.id, { then: { add_tags: workspaces, action } }, key)
    } else {
      await api.createRule(
        {
          name: `Learned: ${trimmed}`,
          when: { sender: trimmed },
          then: { add_tags: workspaces, action },
        },
        key,
      )
    }
  }, [api])

  const runCommit = useCallback(async (
    target: RecordView,
    draft: ProposalDraftState,
    opts?: { retryStep?: PartialFailureStep },
  ) => {
    if (busyRef.current) return
    busyRef.current = true
    setFailedStep(null)
    setError(null)
    setNotice(null)
    submitNonceRef.current += 1
    const nonce = submitNonceRef.current
    const targetSafe = resolveSafeRecordDisplay(target)

    try {
      // Non-mail records (Quick Capture, Note, Deal, etc.) update via canonical editRecord.
      if (target.kind !== 'mail') {
        if (targetSafe.masked) {
          setError('Protected or encrypted record cannot be edited in plaintext.')
          return
        }
        const movingToBin = draft.retention === 'ignore' || draft.disposition === 'bin'
        const existingWorkspaces = workspacesOfRecord(target)
        const workspacesChanged =
          draft.workspaces.length !== existingWorkspaces.length
          || draft.workspaces.some((w) => !existingWorkspaces.includes(w))
        const nextFields: Record<string, unknown> = {}
        if (workspacesChanged) {
          nextFields.workspace_tags = draft.workspaces
          nextFields.workspaces = draft.workspaces
        }
        if (targetSafe.isCapture && target.current.fields.inbox_state !== 'triaged') {
          nextFields.inbox_state = 'triaged'
        }
        const remark = draft.internalRemark.trim()
        if (Object.keys(nextFields).length === 0 && !remark && !movingToBin) {
          setNotice('No changes to apply.')
          return
        }
        try {
          const bodyPatch = remark
            ? { body: { op: 'replace' as const, text: target.current.body ? `${target.current.body}\n\n[Remark] ${remark}` : `[Remark] ${remark}` } }
            : {}
          await api.editRecord(
            target.id,
            target.current.id,
            target.current.content_hash,
            {
              ...(Object.keys(nextFields).length > 0 ? { set: nextFields } : {}),
              ...bodyPatch,
              ...(movingToBin ? { trashed: true } : {}),
            },
            boundedKey('urp-rec-edit', [target.id, target.current.id, movingToBin ? 'bin' : 'save'], nonce),
          )
          if (!mountedRef.current) return
          setNotice(movingToBin ? 'Moved record to Bin.' : 'Saved record updates.')
          await onMutated?.()
        } catch (err) {
          if (!mountedRef.current) return
          setError(err instanceof Error && err.message ? err.message : 'Could not update record.')
        }
        return
      }

      const retryStep = opts?.retryStep ?? null
      const startFrom = retryStep?.stepKey ?? null
      let skipping = startFrom !== null
      let queuedOutbox = false
      let wroteServer = false

      const shouldRun = (stepKey: string): boolean => {
        if (!skipping) return true
        if (stepKey === startFrom) {
          skipping = false
          return true
        }
        return false
      }

      const keyForStep = (stepKey: string, prefix: string, parts: string[]): string => {
        if (retryStep && retryStep.stepKey === stepKey && retryStep.retryableWithSameKey) {
          return retryStep.idempotencyKey
        }
        return boundedKey(prefix, parts, nonce)
      }

      const failStep = async (step: PartialFailureStep) => {
        setFailedStep(step)
        if (wroteServer) {
          rulesData.reload()
          await onMutated?.()
        }
      }

      // Step 2: PDF Filing (never on held or un-decrypted PHI)
      if (draft.retention !== 'ignore' && draft.includeAttachment !== false && !targetSafe.masked) {
        const atts = extractAttachments(target)
        const savedPdfs = atts.filter((att) => {
          if (att.quarantined || !att.isPdf) return false
          const act = draft.attachmentActions[att.id]
          return act === 'save' || act === 'save_summary' || act === 'rename'
        })
        if (savedPdfs.length > 0 && draft.filingValid === false) {
          await failStep({
            mailId: target.id,
            stepKey: 'pdf-validation',
            label: 'Filing destination',
            error: draft.filingError || 'Invalid filing destination — fix Step 2 before approving.',
            idempotencyKey: keyForStep('pdf-validation', 'urp-pdf-val', [target.id, draft.filingFolder]),
            draft,
            retryableWithSameKey: false,
          })
          return
        }
        const useSharedFilingName = savedPdfs.length === 1
        for (const att of savedPdfs) {
          const action = draft.attachmentActions[att.id]
          const stepKey = `pdf-${att.id}`
          if (!shouldRun(stepKey)) continue
          if (!att.sha256) {
            await failStep({
              mailId: target.id,
              stepKey,
              label: `File ${att.name}`,
              error: 'Attachment SHA-256 hash is not available yet — sync this mail before filing.',
              idempotencyKey: keyForStep(stepKey, 'urp-pdf', [target.id, att.id, draft.filingFolder]),
              draft,
              retryableWithSameKey: false,
            })
            return
          }
          const passwordProtected = Boolean(att.passwordProtected || (useSharedFilingName && draft.filingPasswordProtected))
          const resolvedName = passwordProtected
            ? null
            : (action === 'rename' ? draft.attachmentRenames[att.id]?.trim() : '')
              || (useSharedFilingName ? (draft.filingFileName?.trim() || '') : '')
              || att.name
          const fileKey = keyForStep(stepKey, 'urp-pdf', [target.id, att.sha256, draft.filingFolder, draft.filingTarget, resolvedName ?? 'enc'])
          try {
            const created = await api.createActionProposal(
              'pdf.file',
              {
                mail_id: target.id,
                attachment_name: att.name,
                attachment_hash: att.sha256,
                folder: draft.filingFolder,
                naming: 'iso_date_content',
                file_name: resolvedName,
                password_protected: passwordProtected,
                target: draft.filingTarget,
                workspace: draft.filingWorkspace || draft.workspaces[0] || tagOptions[0]?.key || 'Personal',
                ...(draft.filingFyFolder ? { fy_folder: draft.filingFyFolder } : {}),
                ...(draft.filingCategory ? { category: draft.filingCategory } : {}),
                ...(draft.filingPermanent !== undefined ? { permanent: draft.filingPermanent } : {}),
              },
              `File attachment ${att.name} to ${draft.filingFolder}`,
              target.id,
              fileKey,
            )
            await api.approveAction(created.id, created.action_hash, `${fileKey}-ok`)
            queuedOutbox = true
            wroteServer = true
          } catch (err) {
            await failStep({
              mailId: target.id,
              stepKey,
              label: `File ${att.name}`,
              error: err instanceof Error ? err.message : 'Failed to file attachment',
              idempotencyKey: fileKey,
              draft,
              retryableWithSameKey: !(err instanceof ApiError),
            })
            return
          }
        }
      }

      let activeVersionId = target.current.id
      let activeContentHash = target.current.content_hash

      // Step 3A: Workspace tags
      const existingTags = Array.isArray(target.current.fields.workspace_tags)
        ? (target.current.fields.workspace_tags as string[])
        : []
      const tagsChanged = draft.retention !== 'ignore'
        && draft.includeCategorisation !== false
        && (draft.workspaces.length !== existingTags.length
          || draft.workspaces.some((w) => !existingTags.includes(w)))

      if (shouldRun('tags') && tagsChanged) {
        const tagKey = keyForStep('tags', 'urp-tags', [target.id, activeContentHash, draft.workspaces.join(',')])
        if (targetSafe.masked) {
          await failStep({
            mailId: target.id,
            stepKey: 'tags',
            label: 'Update Workspaces',
            error: 'Protected / encrypted mail cannot accept plaintext workspace edits.',
            idempotencyKey: tagKey,
            draft,
            retryableWithSameKey: false,
          })
          return
        }
        try {
          const res = await api.tagMail(target.id, activeVersionId, activeContentHash, draft.workspaces, tagKey)
          activeVersionId = res.version.id
          activeContentHash = res.version.content_hash
          wroteServer = true
        } catch (err) {
          await failStep({
            mailId: target.id,
            stepKey: 'tags',
            label: 'Update Workspaces',
            error: err instanceof Error ? err.message : 'Failed to update workspaces',
            idempotencyKey: tagKey,
            draft,
            retryableWithSameKey: !(err instanceof ApiError),
          })
          return
        }
      }

      // Step 3B: Gmail labels
      if (draft.retention !== 'ignore' && draft.includeCategorisation !== false) {
        const existingLabels = labelsOfMailRecord(target)
        for (const lbl of draft.gmailLabels) {
          const stepKey = `label-add-${shortKeyHash(lbl)}`
          if (!shouldRun(stepKey) || existingLabels.includes(lbl)) continue
          const lblKey = keyForStep(stepKey, 'urp-ladd', [target.id, lbl])
          try {
            const created = await api.createActionProposal(
              'mail.label_add',
              { mail_id: target.id, label: lbl },
              `Add Gmail label "${lbl}"`,
              target.id,
              lblKey,
            )
            await api.approveAction(created.id, created.action_hash, `${lblKey}-ok`)
            queuedOutbox = true
            wroteServer = true
          } catch (err) {
            await failStep({
              mailId: target.id,
              stepKey,
              label: `Add Gmail label ${lbl}`,
              error: err instanceof Error ? err.message : 'Failed to add Gmail label',
              idempotencyKey: lblKey,
              draft,
              retryableWithSameKey: !(err instanceof ApiError),
            })
            return
          }
        }
        for (const lbl of existingLabels) {
          const stepKey = `label-rem-${shortKeyHash(lbl)}`
          if (!shouldRun(stepKey) || draft.gmailLabels.includes(lbl)) continue
          const lblKey = keyForStep(stepKey, 'urp-lrem', [target.id, lbl])
          try {
            const created = await api.createActionProposal(
              'mail.label_remove',
              { mail_id: target.id, label: lbl },
              `Remove Gmail label "${lbl}"`,
              target.id,
              lblKey,
            )
            await api.approveAction(created.id, created.action_hash, `${lblKey}-ok`)
            queuedOutbox = true
            wroteServer = true
          } catch (err) {
            await failStep({
              mailId: target.id,
              stepKey,
              label: `Remove Gmail label ${lbl}`,
              error: err instanceof Error ? err.message : 'Failed to remove Gmail label',
              idempotencyKey: lblKey,
              draft,
              retryableWithSameKey: !(err instanceof ApiError),
            })
            return
          }
        }
      }

      // Step 4: Internal Remark
      if (shouldRun('remark') && draft.retention !== 'ignore' && draft.internalRemark.trim()) {
        const remarkKey = keyForStep('remark', 'urp-remark', [target.id, activeContentHash, draft.internalRemark.trim()])
        if (targetSafe.masked) {
          await failStep({
            mailId: target.id,
            stepKey: 'remark',
            label: 'Save Internal Remark',
            error: 'Protected / encrypted mail cannot accept plaintext remarks.',
            idempotencyKey: remarkKey,
            draft,
            retryableWithSameKey: false,
          })
          return
        }
        const updatedBody = target.current.body
          ? `${target.current.body}\n\n[Remark] ${draft.internalRemark.trim()}`
          : `[Remark] ${draft.internalRemark.trim()}`
        try {
          const nextVer = await api.editRecord(
            target.id,
            activeVersionId,
            activeContentHash,
            { body: { op: 'replace', text: updatedBody } },
            remarkKey,
          )
          activeVersionId = nextVer.id
          activeContentHash = nextVer.content_hash
          wroteServer = true
        } catch (err) {
          await failStep({
            mailId: target.id,
            stepKey: 'remark',
            label: 'Save Internal Remark',
            error: err instanceof Error ? err.message : 'Failed to save internal remark',
            idempotencyKey: remarkKey,
            draft,
            retryableWithSameKey: !(err instanceof ApiError),
          })
          return
        }
      }

      // Step 5B: Reply / Draft follow-up
      if (
        shouldRun('reply-draft')
        && draft.includeFollowUp !== false
        && draft.replySendMode !== 'leave_it'
        && (draft.followUps.includes('reply_all') || draft.followUps.includes('draft'))
        && draft.replyText.trim()
      ) {
        const draftKey = keyForStep('reply-draft', 'urp-draft', [target.id, draft.replyText.trim()])
        if (targetSafe.masked) {
          await failStep({
            mailId: target.id,
            stepKey: 'reply-draft',
            label: 'Save Reply Draft',
            error: 'Protected / encrypted mail cannot create plaintext reply drafts.',
            idempotencyKey: draftKey,
            draft,
            retryableWithSameKey: false,
          })
          return
        }
        const rawSender = targetSafe.sender
        const fallbackRecipient = rawSender.match(/<([^>]+)>/)?.[1]?.trim() ?? rawSender.trim()
        const recipientEmail = draft.replyTo?.trim() || fallbackRecipient
        try {
          const identities = await fetchVerifiedSendAs()
          const primaryWs = (draft.workspaces[0] ?? '').toLowerCase()
          const requestedFrom = draft.replyFrom?.trim().toLowerCase()
          const matched = (requestedFrom
            ? identities.find((id) => id.verified && id.address.toLowerCase() === requestedFrom)
            : undefined)
            ?? identities.find((id) => id.verified && id.workspace.toLowerCase() === primaryWs)
            ?? identities.find((id) => id.verified)
          const fromAddress = matched?.address?.trim() ?? ''
          if (!fromAddress) {
            await failStep({
              mailId: target.id,
              stepKey: 'reply-draft',
              label: 'Save Reply Draft',
              error: 'No verified send-as address is configured for this workspace.',
              idempotencyKey: draftKey,
              draft,
              retryableWithSameKey: false,
            })
            return
          }
          if (!recipientEmail || !recipientEmail.includes('@')) {
            await failStep({
              mailId: target.id,
              stepKey: 'reply-draft',
              label: 'Save Reply Draft',
              error: 'Cannot save reply draft: a valid recipient address is required.',
              idempotencyKey: draftKey,
              draft,
              retryableWithSameKey: false,
            })
            return
          }
          const stagedAttachments = draft.replyAttachments && draft.replyAttachments.length > 0
            ? draft.replyAttachments.map((a) => ({
              id: a.id,
              filename: a.filename,
              sha256: a.sha256 ?? '',
              size_bytes: a.size_bytes,
              mime: a.mime,
            }))
            : undefined
          if (draft.replySendMode === 'send') {
            await api.createActionProposal(
              'mail.reply',
              {
                mail_id: target.id,
                from_address: fromAddress,
                to: [recipientEmail],
                subject: `Re: ${targetSafe.title}`,
                body: draft.replyText.trim(),
                ...(stagedAttachments ? { attachments: stagedAttachments } : {}),
              },
              'Send approval-gated reply from Record Action Panel (queued for Outbox approval).',
              target.id,
              draftKey,
            )
          } else {
            await api.createActionProposal(
              'mail.save_draft',
              {
                mail_id: target.id,
                from_address: fromAddress,
                to: [recipientEmail],
                subject: `Re: ${targetSafe.title}`,
                body: draft.replyText.trim(),
                ...(stagedAttachments ? { attachments: stagedAttachments } : {}),
              },
              'Save approval-gated reply draft from Record Action Panel.',
              target.id,
              draftKey,
            )
          }
          queuedOutbox = true
          wroteServer = true
        } catch (err) {
          await failStep({
            mailId: target.id,
            stepKey: 'reply-draft',
            label: 'Save Reply Draft',
            error: err instanceof Error ? err.message : 'Failed to create reply draft proposal',
            idempotencyKey: draftKey,
            draft,
            retryableWithSameKey: !(err instanceof ApiError),
          })
          return
        }
      }

      // Step 5A: Disposition
      const effectiveDisposition = draft.retention === 'ignore'
        ? 'bin'
        : (draft.disposition === 'keep' && draft.removeInbox ? 'archive' : draft.disposition)

      if (effectiveDisposition === 'spam') {
        setError('Report Spam is not available yet — use Bin (30d) instead.')
        if (wroteServer) {
          rulesData.reload()
          await onMutated?.()
        }
        return
      }

      if (shouldRun('disposition') && effectiveDisposition === 'bin') {
        const binKey = keyForStep('disposition', 'urp-bin', [target.id, activeContentHash])
        const eraseContent = draft.retention === 'ignore'
        try {
          const created = await api.createActionProposal(
            'mail.trash',
            eraseContent ? { mail_id: target.id, erase_content: true } : { mail_id: target.id },
            eraseContent ? 'Ignore & Bin (zero body retained).' : 'Move mail to Bin (30d).',
            target.id,
            binKey,
          )
          await api.approveAction(created.id, created.action_hash, `${binKey}-ok`)
          queuedOutbox = true
          wroteServer = true
        } catch (err) {
          await failStep({
            mailId: target.id,
            stepKey: 'disposition',
            label: 'Move to Bin',
            error: err instanceof Error ? err.message : 'Failed to approve move to Bin',
            idempotencyKey: binKey,
            draft,
            retryableWithSameKey: !(err instanceof ApiError),
          })
          return
        }
      } else if (shouldRun('disposition') && effectiveDisposition === 'archive') {
        const archKey = keyForStep('disposition', 'urp-arch', [target.id, activeContentHash])
        try {
          const created = await api.createActionProposal(
            'mail.archive',
            { mail_id: target.id },
            'Archive email from Record Action Panel.',
            target.id,
            archKey,
          )
          await api.approveAction(created.id, created.action_hash, `${archKey}-ok`)
          queuedOutbox = true
          wroteServer = true
        } catch (err) {
          await failStep({
            mailId: target.id,
            stepKey: 'disposition',
            label: 'Archive Email',
            error: err instanceof Error ? err.message : 'Failed to approve archive',
            idempotencyKey: archKey,
            draft,
            retryableWithSameKey: !(err instanceof ApiError),
          })
          return
        }
      }

      // Save as Rule (Learning) — requires at least one workspace tag (server rejects empty add_tags with 422)
      const ruleActionMap: Record<'keep' | 'archive' | 'bin', 'keep' | 'archive' | 'trash'> = {
        keep: 'keep',
        archive: 'archive',
        bin: 'trash',
      }
      if (
        shouldRun('learn-rule')
        && draft.learnRule
        && draft.workspaces.length > 0
        && !targetSafe.masked
        && targetSafe.sender
        && targetSafe.sender !== 'Unknown sender'
      ) {
        try {
          await upsertLearnedRule(targetSafe.sender, draft.workspaces, ruleActionMap[effectiveDisposition], nonce)
          wroteServer = true
        } catch (err) {
          await failStep({
            mailId: target.id,
            stepKey: 'learn-rule',
            label: 'Save Learned Rule',
            error: err instanceof Error ? err.message : 'Failed to save learned rule',
            idempotencyKey: keyForStep('learn-rule', 'urp-rule', [target.id, targetSafe.sender]),
            draft,
            retryableWithSameKey: !(err instanceof ApiError),
          })
          return
        }
      }

      if (!mountedRef.current) return
      setNotice(
        queuedOutbox
          ? 'Approved and queued in Outbox.'
          : wroteServer
            ? 'Saved changes.'
            : 'No changes to apply.',
      )
      rulesData.reload()
      await onMutated?.()
    } finally {
      busyRef.current = false
    }
  }, [api, onMutated, rulesData, tagOptions, upsertLearnedRule])

  const handleIgnoreAndBin = useCallback(async (target: RecordView) => {
    if (busyRef.current) return
    busyRef.current = true
    setError(null)
    setNotice(null)
    submitNonceRef.current += 1
    const nonce = submitNonceRef.current
    try {
      if (target.kind !== 'mail') {
        await api.editRecord(
          target.id,
          target.current.id,
          target.current.content_hash,
          { trashed: true },
          boundedKey('urp-rec-bin', [target.id, target.current.content_hash], nonce),
        )
        if (!mountedRef.current) return
        setNotice('Moved record to Bin.')
        await onMutated?.()
        return
      }
      const key = boundedKey('urp-ignore-bin', [target.id, target.current.content_hash], nonce)
      const created = await api.createActionProposal(
        'mail.trash',
        { mail_id: target.id, erase_content: true },
        'Ignore & Bin (zero body retained).',
        target.id,
        key,
      )
      await api.approveAction(created.id, created.action_hash, `${key}-ok`)
      if (!mountedRef.current) return
      setNotice('Approved move to Bin (queued in Outbox).')
      await onMutated?.()
    } catch (err) {
      if (!mountedRef.current) return
      setError(err instanceof Error && err.message ? err.message : 'Could not move item to Bin.')
    } finally {
      busyRef.current = false
    }
  }, [api, onMutated])

  const handleDeleteForever = useCallback(async (target: RecordView) => {
    if (busyRef.current) return
    busyRef.current = true
    setError(null)
    setNotice(null)
    submitNonceRef.current += 1
    const nonce = submitNonceRef.current
    try {
      if (target.kind !== 'mail') {
        await api.editRecord(
          target.id,
          target.current.id,
          target.current.content_hash,
          { trashed: true },
          boundedKey('urp-rec-del', [target.id, target.current.content_hash], nonce),
        )
        if (!mountedRef.current) return
        setNotice('Moved record to Bin.')
        await onMutated?.()
        return
      }
      const key = boundedKey('urp-del-forever', [target.id, target.current.content_hash], nonce)
      const created = await api.createActionProposal(
        'mail.delete_forever',
        { mail_id: target.id },
        'Owner explicit single-item Delete forever confirmation.',
        target.id,
        key,
      )
      await api.approveAction(created.id, created.action_hash, `${key}-ok`)
      if (!mountedRef.current) return
      setNotice('Approved permanent deletion (queued in Outbox).')
      await onMutated?.()
    } catch (err) {
      if (!mountedRef.current) return
      setError(err instanceof Error && err.message ? err.message : 'Could not delete item permanently.')
    } finally {
      busyRef.current = false
    }
  }, [api, onMutated])

  const handleRetryFailedStep = useCallback(async (step: PartialFailureStep) => {
    if (!record || record.id !== step.mailId) {
      setFailedStep(null)
      return
    }
    if (busyRef.current) return
    let fresh = record
    try {
      fresh = await api.getRecord(record.id)
    } catch {
      // Fall back to current record prop if lookup is unavailable
    }
    await runCommit(fresh, step.draft, { retryStep: step })
  }, [api, record, runCommit])

  if (!open) return null

  const headerTitle = safe?.title ?? (loading ? 'Loading record…' : 'Action Panel')

  const innerContent = (
    <>
      {loading && !record ? (
        <p className={css.loadingText} data-testid="unified-panel-loading">Loading record details…</p>
      ) : null}

      {loadError ? (
        <div role="alert" className={css.errorBanner} data-testid="unified-panel-load-error">
          {loadError}
        </div>
      ) : null}

      {record && safe ? (
        <>
          <div className={css.metaRow}>
            {!safe.masked && safe.sender ? (
              <span className={css.senderText}>{safe.sender}</span>
            ) : null}
            <time dateTime={recordTimestampIso(record)}>
              {formatLocalTime(recordTimestampIso(record))}
            </time>
            <span>· v{record.current.seq}</span>
          </div>

          <div className={css.pillRow}>
            {safe.isCapture ? (
              <span className={css.pill} style={capturePillStyle()}>Quick Capture</span>
            ) : record.kind === 'mail' ? (
              <span className={css.pill} style={emailPillStyle()}>Email</span>
            ) : null}
            {recordWorkspaces.map((ws) => (
              <span key={ws} className={css.pill} style={workspacePillStyle(ws)}>
                {ws}
              </span>
            ))}
          </div>

          {safe.masked ? (
            <div className={css.maskedBox} data-testid="unified-panel-masked">
              {safe.isHeld
                ? 'Held: possible patient mail — content and attachments are hidden.'
                : 'Patient / Classified (encrypted) — content and attachments are hidden.'}
            </div>
          ) : (
            <>
              {safe.body ? (
                <div className={css.previewBox} data-testid="unified-panel-preview">
                  {safe.body}
                </div>
              ) : null}

              {attachments.length > 0 ? (
                <div className={css.attachStrip} data-testid="unified-panel-attachments">
                  {attachments.map((att) => (
                    <span
                      key={att.id}
                      className={`${css.attachChip} ${att.quarantined ? css.attachQuarantined : ''}`}
                    >
                      <span aria-hidden="true">{att.quarantined ? '🔒' : '📎'}</span>
                      <span>{att.name}</span>
                      <span>({formatBytes(att.sizeBytes)})</span>
                    </span>
                  ))}
                </div>
              ) : null}
            </>
          )}

          {error ? (
            <div role="alert" className={css.errorBanner} data-testid="unified-panel-error">
              {error}
            </div>
          ) : null}
          {notice ? (
            <div role="status" className={css.statusBanner} data-testid="unified-panel-status" style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
              <span>{notice}</span>
              {snoozeUndo ? (
                <button
                  type="button"
                  className={css.closeBtn}
                  disabled={undoingSnooze}
                  data-testid="unified-panel-snooze-undo"
                  onClick={async () => {
                    const activeUndo = snoozeUndoRef.current
                    if (!activeUndo || undoingSnooze) return
                    const gen = selectionGenRef.current
                    setUndoingSnooze(true)
                    try {
                      await unsnoozeMail(activeUndo.mailId)
                      window.dispatchEvent(new CustomEvent('nambox:snoozed-updated'))
                      await onMutated?.()
                      if (mountedRef.current && selectionGenRef.current === gen) {
                        clearSnoozeUndo()
                        setNotice('Unsnoozed — returned to Inbox.')
                      }
                    } catch (err) {
                      if (mountedRef.current && selectionGenRef.current === gen) {
                        setError(err instanceof Error && err.message ? err.message : 'Could not undo snooze.')
                      }
                    } finally {
                      if (mountedRef.current) setUndoingSnooze(false)
                    }
                  }}
                >
                  {undoingSnooze ? 'Undoing…' : 'Undo'}
                </button>
              ) : null}
            </div>
          ) : null}

          <ProposalCommandCenter
            mail={record}
            tagOptions={tagOptions}
            sendAsAddresses={sendAsAddresses}
            engineProposals={engineProposals}
            isPatientClassified={safe.isPhi}
            masked={safe.masked}
            failedStep={failedStep}
            onRetryFailedStep={handleRetryFailedStep}
            onIgnoreAndBin={handleIgnoreAndBin}
            {...(record.kind === 'mail'
              ? {
                  onQuickUnsubscribe: async (target: RecordView, plan: UnsubscribePlanInfo) => {
                    const gen = selectionGenRef.current
                    setError(null)
                    setNotice(null)
                    clearSnoozeUndo()
                    submitNonceRef.current += 1
                    const key = boundedKey('urp-unsub', [target.id, plan.targetDomain], submitNonceRef.current)
                    const mailWorkspaces = workspacesOfRecord(target).map((w) => w.toLowerCase())
                    const matchedIdentity = sendAsIdentities.find(
                      (i) => i.workspace && mailWorkspaces.includes(i.workspace.toLowerCase()),
                    )
                    const verifiedFromAddress = matchedIdentity?.address ?? sendAsAddresses[0] ?? undefined
                    try {
                      await proposeAndApproveAction({
                        actionType: 'mail.unsubscribe',
                        params: {
                          mail_id: target.id,
                          target_domain: plan.targetDomain,
                          create_mute_rule: true,
                          ...(verifiedFromAddress ? { from_address: verifiedFromAddress } : {}),
                        },
                        rationale: `Owner confirmed Unsubscribe (${plan.tierLabel}) for ${plan.targetDomain}.`,
                        aboutRecordId: target.id,
                        idempotencyKey: key,
                      })
                      await onMutated?.()
                      if (!mountedRef.current || selectionGenRef.current !== gen) return
                      setNotice(`Unsubscribe approved (${plan.tierLabel} · ${plan.targetDomain}).`)
                    } catch (err) {
                      if (!mountedRef.current || selectionGenRef.current !== gen) return
                      setError(err instanceof Error && err.message ? err.message : 'Could not execute Unsubscribe.')
                    }
                  },
                  onQuickSnooze: async (target: RecordView, snoozedUntilIso: string, snoozeNote?: string) => {
                    const gen = selectionGenRef.current
                    setError(null)
                    setNotice(null)
                    clearSnoozeUndo()
                    try {
                      await snoozeMail(target.id, snoozedUntilIso, snoozeNote)
                      window.dispatchEvent(new CustomEvent('nambox:snoozed-updated'))
                      await onMutated?.()
                      if (!mountedRef.current || selectionGenRef.current !== gen) return
                      const timerId = window.setTimeout(() => {
                        if (snoozeUndoRef.current?.mailId === target.id) {
                          snoozeUndoRef.current = null
                          if (mountedRef.current) setSnoozeUndo(null)
                        }
                      }, 5000)
                      const nextUndo = { mailId: target.id, timerId }
                      snoozeUndoRef.current = nextUndo
                      setSnoozeUndo(nextUndo)
                      setNotice(`Snoozed until ${formatLocalTime(snoozedUntilIso)}.`)
                    } catch (err) {
                      if (!mountedRef.current || selectionGenRef.current !== gen) return
                      setError(err instanceof Error && err.message ? err.message : 'Could not snooze mail.')
                    }
                  },
                }
              : {})}
            onCommit={(m, d) => runCommit(m, d)}
            onDeleteForever={handleDeleteForever}
          />
        </>
      ) : null}
    </>
  )

  if (isCompact) {
    return (
      <div
        className={css.drawerBackdrop}
        onClick={(e) => {
          if (e.target === e.currentTarget) handleClose()
        }}
      >
        <div
          ref={drawerRef}
          className={css.drawerSheet}
          role="dialog"
          aria-modal="true"
          aria-label={headerTitle}
          data-testid="unified-action-drawer"
        >
          <div className={css.drawerHeader}>
            <h2 className={css.drawerTitle}>{headerTitle}</h2>
            <button
              ref={closeBtnRef}
              type="button"
              className={css.closeBtn}
              aria-label="Close action panel"
              onClick={handleClose}
            >
              Close
            </button>
          </div>
          <div className={css.drawerBody}>{innerContent}</div>
        </div>
      </div>
    )
  }

  return (
    <aside
      className={css.desktopPane}
      aria-label="Record action panel"
      data-testid="unified-action-panel"
    >
      <div className={css.panelHeader}>
        <div className={css.headerTitleGroup}>
          <h2 className={css.panelTitle}>{headerTitle}</h2>
        </div>
        <button
          type="button"
          className={css.closeBtn}
          aria-label="Close action panel"
          onClick={handleClose}
        >
          Close
        </button>
      </div>
      {innerContent}
    </aside>
  )
}
