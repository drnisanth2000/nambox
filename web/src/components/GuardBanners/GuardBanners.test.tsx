// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import * as guardsApi from '../../api/guards'
import type {
  DedupResult,
  MixedSenderGuardResult,
  SpamRescueScanResult,
} from '../../api/guards'
import { DedupBanner, GuardBanners, InboxGuardBannerHost, MixedSenderBadge, SpamRescuePill } from './index'

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

const DEDUP_MATCH: DedupResult = {
  is_duplicate: true,
  layer: 'l1_exact',
  match_kind: 'repeat_reminder',
  confidence: 0.96,
  matched_record_id: 'rec-orig-bill-1',
  matched_subject: 'Coastal Utility Electricity Bill INV-2026-8841 (Nov 2026)',
  matched_occurred_at: '2026-11-06T07:00:00Z',
  period_conflict: false,
  incoming_period: '2026-11',
  matched_period: '2026-11',
  tfidf_score: null,
  l3_invoked: false,
  reason: 'Repeat reminder from coastalutility.example.test sharing reference inv:2026-8841.',
  choices: [
    {
      id: 'delete_only',
      label: 'Delete only — already recorded',
      description: 'Create a Bin proposal for this repeat mail and keep the original record as-is.',
    },
    {
      id: 'update_and_delete',
      label: 'Update existing record & delete',
      description: 'Propose merging newer details into the original record, then move this mail to Bin.',
    },
    {
      id: 'not_duplicate',
      label: 'Not a duplicate',
      description: 'Keep this mail separate and continue normal triage.',
    },
  ],
}

const MIXED_SENDER_BLOCKED: MixedSenderGuardResult = {
  sender: 'alerts@coastalbank.example.test',
  sender_domain: 'coastalbank.example.test',
  is_trusted_sender: true,
  sub_intent: 'transactional',
  compound_key: 'alerts@coastalbank.example.test::transactional',
  transactional_anchors: [
    { kind: 'account_last4', label: 'Account or card last-4' },
    { kind: 'inr_amount', label: 'INR / ₹ amount' },
  ],
  confidence: 0.99,
  threshold_required: 0.95,
  proposed_disposition: 'bin',
  effective_disposition: 'keep',
  allowed: false,
  spam_blocked: false,
  warning_level: 'danger',
  warning_title: 'Trusted sender — transactional anchor detected',
  warning_detail: 'Blocked Bin routing because this message contains: Account or card last-4, INR / ₹ amount.',
}

const MIXED_SENDER_SPAM_REWRITTEN: MixedSenderGuardResult = {
  sender: 'offers@coastalbank.example.test',
  sender_domain: 'coastalbank.example.test',
  is_trusted_sender: true,
  sub_intent: 'promotional',
  compound_key: 'offers@coastalbank.example.test::promotional',
  transactional_anchors: [],
  confidence: 0.97,
  threshold_required: 0.95,
  proposed_disposition: 'spam',
  effective_disposition: 'bin',
  allowed: false,
  spam_blocked: true,
  warning_level: 'warn',
  warning_title: 'Trusted sender — routed to Bin, never Spam',
  warning_detail: 'Marking coastalbank.example.test as Spam would suppress future statements or alerts.',
}

const SPAM_SCAN: SpamRescueScanResult = {
  scanned_at: '2026-12-22T10:00:00Z',
  folder: '[Gmail]/Spam',
  read_only_examine: true,
  remote_images_blocked: 2,
  total_inspected: 2,
  rescue_count: 1,
  spoofed_count: 1,
  candidates: [
    {
      id: 'gm-verified-1',
      uid: 101,
      gmail_id: 'gm-verified-1',
      sender: 'statements@coastalbank.example.test',
      sender_domain: 'coastalbank.example.test',
      subject: 'CoastalBank Statement December 2026 A/c XX4471',
      received_at: '2026-12-22T08:30:00Z',
      safe_snippet: 'Your December 2026 statement for A/c XX4471 is attached.',
      remote_images_blocked: 0,
      auth: {
        spf: 'pass',
        dkim: 'pass',
        dmarc: 'pass',
        header_from_domain: 'coastalbank.example.test',
        dkim_domain: 'coastalbank.example.test',
        spf_domain: 'coastalbank.example.test',
        alignment_mismatch: false,
      },
      spoof_status: 'verified',
      spoof_reason: null,
      rescue_recommended: true,
      rescue_blocked: false,
      rescue_reason: 'Authenticated mail (SPF/DKIM/DMARC verified) from trusted sender coastalbank.example.test.',
      proposal_id: null,
      action_hash: null,
      dismissed: false,
    },
    {
      id: 'gm-spoofed-2',
      uid: 102,
      gmail_id: 'gm-spoofed-2',
      sender: 'alerts@companybank.example.test',
      sender_domain: 'companybank.example.test',
      subject: 'Urgent NetBanking KYC Verification',
      received_at: '2026-12-22T08:45:00Z',
      safe_snippet: 'Verify your account now.',
      remote_images_blocked: 2,
      auth: {
        spf: 'fail',
        dkim: 'fail',
        dmarc: 'fail',
        header_from_domain: 'companybank.example.test',
        dkim_domain: null,
        spf_domain: 'badactor.example.test',
        alignment_mismatch: true,
      },
      spoof_status: 'spoofed',
      spoof_reason: 'Spoofed sender blocked (DMARC failed; DKIM failed; SPF fail). Do not rescue.',
      rescue_recommended: false,
      rescue_blocked: true,
      rescue_reason: 'Spoofed sender blocked (DMARC failed; DKIM failed; SPF fail). Do not rescue.',
      proposal_id: null,
      action_hash: null,
      dismissed: false,
    },
  ],
}

describe('GB7 GuardBanners', () => {
  it('renders DedupBanner 3-option strip, opens original record link, and fires choice callbacks', () => {
    const onChoose = vi.fn()
    const onOpenOriginal = vi.fn()

    render(
      <DedupBanner
        result={DEDUP_MATCH}
        onChoose={onChoose}
        onOpenOriginal={onOpenOriginal}
      />,
    )

    expect(screen.getByTestId('dedup-guard-banner')).toBeTruthy()
    expect(screen.getByTestId('dedup-period-pill').textContent).toContain('2026-11')

    fireEvent.click(screen.getByTestId('dedup-original-link'))
    expect(onOpenOriginal).toHaveBeenCalledWith('rec-orig-bill-1')

    fireEvent.click(screen.getByTestId('dedup-choice-delete_only'))
    expect(onChoose).toHaveBeenCalledWith('delete_only')

    fireEvent.click(screen.getByTestId('dedup-choice-update_and_delete'))
    expect(onChoose).toHaveBeenCalledWith('update_and_delete')

    fireEvent.click(screen.getByTestId('dedup-choice-not_duplicate'))
    expect(onChoose).toHaveBeenCalledWith('not_duplicate')
  })

  it('renders MixedSenderBadge with transactional anchor chips and Spam-blocked notice', () => {
    const { rerender } = render(<MixedSenderBadge result={MIXED_SENDER_BLOCKED} />)

    const badge = screen.getByTestId('mixed-sender-badge')
    expect(badge.getAttribute('data-warning-level')).toBe('danger')
    expect(screen.getByTestId('mixed-sender-anchors').textContent).toContain('Account or card last-4')
    expect(screen.getByTestId('mixed-sender-anchors').textContent).toContain('INR / ₹ amount')

    rerender(<MixedSenderBadge result={MIXED_SENDER_SPAM_REWRITTEN} />)
    expect(screen.getByTestId('mixed-sender-spam-blocked').textContent).toContain('Bin only')
  })

  it('renders quiet dismissible SpamRescuePill, blocks rescue on spoofed bank mail, and proposes rescue on verified mail', () => {
    const onPropose = vi.fn()
    const onDismissPill = vi.fn()

    render(
      <SpamRescuePill
        scan={SPAM_SCAN}
        onProposeRescue={onPropose}
        onDismissPill={onDismissPill}
      />,
    )

    expect(screen.getByTestId('spam-rescue-pill')).toBeTruthy()
    expect(screen.queryByTestId('spam-rescue-drawer')).toBeNull()

    // Expand drawer
    fireEvent.click(screen.getByTestId('spam-rescue-toggle'))
    expect(screen.getByTestId('spam-rescue-drawer')).toBeTruthy()

    // Verified candidate has Propose rescue button
    const proposeBtn = screen.getByTestId('spam-propose-btn-gm-verified-1')
    fireEvent.click(proposeBtn)
    expect(onPropose).toHaveBeenCalledWith(SPAM_SCAN.candidates[0])

    // Spoofed candidate is flagged red and NEVER has a Propose rescue button
    expect(screen.getByTestId('spam-spoof-badge-gm-spoofed-2').textContent).toContain('Rescue blocked')
    expect(screen.getByTestId('spam-blocked-notice-gm-spoofed-2')).toBeTruthy()
    expect(screen.queryByTestId('spam-propose-btn-gm-spoofed-2')).toBeNull()

    // Dismiss pill hides it cleanly
    fireEvent.click(screen.getByTestId('spam-rescue-dismiss-pill'))
    expect(onDismissPill).toHaveBeenCalledTimes(1)
    expect(screen.queryByTestId('spam-rescue-pill')).toBeNull()
  })

  it('composes all 3 guard banners cleanly inside GuardBanners', () => {
    render(
      <GuardBanners
        dedup={DEDUP_MATCH}
        mixedSender={MIXED_SENDER_BLOCKED}
        spamRescue={SPAM_SCAN}
      />,
    )
    expect(screen.getByTestId('guard-banners-stack')).toBeTruthy()
    expect(screen.getByTestId('spam-rescue-pill')).toBeTruthy()
    expect(screen.getByTestId('dedup-guard-banner')).toBeTruthy()
    expect(screen.getByTestId('mixed-sender-badge')).toBeTruthy()
  })

  it('InboxGuardBannerHost surfaces proposeSpamRescue errors with Retry/Refresh and refreshes on window focus', async () => {
    const fetchSpy = vi.spyOn(guardsApi, 'fetchSpamRescue').mockResolvedValue(SPAM_SCAN)
    const proposeSpy = vi
      .spyOn(guardsApi, 'proposeSpamRescue')
      .mockRejectedValueOnce(new Error('Scan cache expired — refresh to retry'))

    render(<InboxGuardBannerHost />)

    await waitFor(() => {
      expect(screen.getByTestId('spam-rescue-pill')).toBeTruthy()
    })
    expect(fetchSpy).toHaveBeenCalledTimes(1)

    // Expand drawer and click Propose rescue -> error banner surfaces cleanly
    fireEvent.click(screen.getByTestId('spam-rescue-toggle'))
    fireEvent.click(screen.getByTestId('spam-propose-btn-gm-verified-1'))

    await waitFor(() => {
      expect(screen.getByTestId('spam-rescue-proposal-error').textContent).toContain(
        'Scan cache expired — refresh to retry',
      )
    })
    expect(proposeSpy).toHaveBeenCalledTimes(1)

    // Clicking Refresh clears the error and re-fetches scan
    fireEvent.click(screen.getByTestId('spam-rescue-error-refresh'))
    await waitFor(() => {
      expect(screen.queryByTestId('spam-rescue-proposal-error')).toBeNull()
      expect(fetchSpy).toHaveBeenCalledTimes(2)
    })

    // Window focus triggers background refresh
    fireEvent(window, new Event('focus'))
    await waitFor(() => {
      expect(fetchSpy).toHaveBeenCalledTimes(3)
    })
  })
})
