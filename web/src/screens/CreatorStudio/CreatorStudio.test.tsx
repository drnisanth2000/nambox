// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { CreatorStudio } from './CreatorStudio'
import { EngagementResponseCard } from './EngagementResponseCard'
import { SYNTHETIC_ENGAGEMENT_ITEMS } from './types'

afterEach(() => {
  cleanup()
})

describe('CreatorStudio (Block 7B)', () => {
  it('renders the 6-Tile Content Studio Home, syncs initialTile prop changes, and toggles mobile stepper', () => {
    const { rerender } = render(<CreatorStudio initialTile="production" />)

    expect(screen.getByRole('heading', { name: 'Creator Studio' })).toBeTruthy()
    expect(screen.getByTestId('creator-tile-inbox')).toBeTruthy()
    expect(screen.getByTestId('creator-tile-strategy')).toBeTruthy()
    expect(screen.getByTestId('creator-tile-production')).toBeTruthy()
    expect(screen.getByTestId('creator-tile-publishing')).toBeTruthy()
    expect(screen.getByTestId('creator-tile-engagement')).toBeTruthy()
    expect(screen.getByTestId('creator-tile-intelligence')).toBeTruthy()

    // Mobile stepper toggle flips aria-expanded & stepperWrapOpen class
    const toggleBtn = screen.getByTestId('mobile-stepper-toggle')
    const wrapper = screen.getByTestId('stepper-wrapper')
    expect(toggleBtn.getAttribute('aria-expanded')).toBe('false')
    expect(wrapper.className).not.toContain('stepperWrapOpen')
    fireEvent.click(toggleBtn)
    expect(toggleBtn.getAttribute('aria-expanded')).toBe('true')
    expect(wrapper.className).toContain('stepperWrapOpen')

    // URL query / initialTile prop update syncs activeTile while mounted
    rerender(<CreatorStudio initialTile="engagement" />)
    expect(screen.getByTestId('creator-tile-engagement').getAttribute('aria-pressed')).toBe('true')
    expect(screen.getByTestId('engagement-card-eng_clinical_1')).toBeTruthy()

    // Switch to Intelligence tile
    fireEvent.click(screen.getByTestId('creator-tile-intelligence'))
    expect(screen.getByText(/06\. Intelligence/i)).toBeTruthy()
    expect(screen.getAllByText(/19:00 IST/i).length).toBeGreaterThanOrEqual(2)
  })

  it('expands 10-Step Pipeline Stepper What/How/When/Why details and approves Human Gate #5', () => {
    render(<CreatorStudio />)

    // Step 5 (active human gate) is expanded by default
    const step5Details = screen.getByTestId('pipeline-step-details-5')
    expect(step5Details.textContent).toContain('What')
    expect(step5Details.textContent).toContain('How')
    expect(step5Details.textContent).toContain('When')
    expect(step5Details.textContent).toContain('Why')

    // Approve Human Gate #5 -> Step 6 completes automatically and Step 7 activates as next human gate
    fireEvent.click(screen.getByTestId('approve-gate-5'))
    expect(screen.getByText('Approved by owner')).toBeTruthy()
    const step7Trigger = screen.getByTestId('pipeline-step-7').querySelector('button')!
    fireEvent.click(step7Trigger)
    expect(screen.getByTestId('approve-gate-7')).toBeTruthy()

    // Click Step 8 to inspect DM Trigger guardrail & What/How/When/Why
    const step8Trigger = screen.getByTestId('pipeline-step-8').querySelector('button')!
    fireEvent.click(step8Trigger)
    expect(screen.getByTestId('pipeline-step-details-8').textContent).toContain('Comment-to-DM')
  })

  it('regenerates a single deliverable independently, gates Approve to ready_for_review, and invalidates approval on edit', () => {
    render(<CreatorStudio initialTile="production" />)

    // YouTube Master starts Approved; IG Carousel starts In Production (v1) with Mark Ready (not Approve)
    expect(screen.getByTestId('deliverable-status-deliv_yt_16x9').textContent).toBe('Approved')
    expect(screen.getByTestId('deliverable-row-deliv_ig_carousel').textContent).toContain('v1')
    expect(screen.queryByTestId('approve-deliv_ig_carousel')).toBeNull()
    expect(screen.getByTestId('mark-ready-deliv_ig_carousel')).toBeTruthy()

    // Regenerate ONLY IG Carousel -> stays in_production (v2), then Mark Ready -> Approve works
    fireEvent.click(screen.getByTestId('regen-deliv_ig_carousel'))
    expect(screen.getByTestId('deliverable-row-deliv_ig_carousel').textContent).toContain('v2')
    expect(screen.getByTestId('deliverable-status-deliv_yt_16x9').textContent).toBe('Approved')
    fireEvent.click(screen.getByTestId('mark-ready-deliv_ig_carousel'))
    expect(screen.getByTestId('deliverable-status-deliv_ig_carousel').textContent).toBe('Ready for Review')
    fireEvent.click(screen.getByTestId('approve-deliv_ig_carousel'))
    expect(screen.getByTestId('deliverable-status-deliv_ig_carousel').textContent).toBe('Approved')

    // Scene Inspector: toggling Closed Captions on approved YouTube Master invalidates approval -> Ready for Review
    const captionsBtn = screen.getByRole('button', { name: /Closed Captions:/i })
    expect(captionsBtn.textContent).toContain('ON')
    fireEvent.click(captionsBtn)
    expect(captionsBtn.textContent).toContain('OFF')
    expect(screen.getByTestId('deliverable-status-deliv_yt_16x9').textContent).toBe('Ready for Review')
    expect(screen.getByTestId('approve-deliv_yt_16x9')).toBeTruthy()
    // Sibling IG Carousel remains Approved
    expect(screen.getByTestId('deliverable-status-deliv_ig_carousel').textContent).toBe('Approved')
  })

  it('enforces hard clinical escalation lock with human-readable labels while allowing normal lead approval', () => {
    render(<CreatorStudio initialTile="engagement" />)

    // Human-readable Intent & Priority pills (no raw snake_case enum strings)
    expect(screen.getByText('Intent: Escalate (Human Only)')).toBeTruthy()
    expect(screen.getByText('Priority: Urgent (Human)')).toBeTruthy()

    // Clinical escalation card: Approve & Send is disabled and Auto-DM suppressed banner is visible
    expect(screen.getByTestId('escalation-lock-eng_clinical_1').textContent).toContain('Auto-DM suppressed')
    const lockedBtn = screen.getByTestId('approve-send-eng_clinical_1') as HTMLButtonElement
    expect(lockedBtn.disabled).toBe(true)

    // Acknowledge manual human escalation
    fireEvent.click(screen.getByTestId('ack-escalation-eng_clinical_1'))
    expect(screen.getByText('Escalated to Human Desk')).toBeTruthy()

    // Warm lead card: Edit Reply + Approve & Send works
    fireEvent.click(screen.getByTestId('edit-reply-eng_lead_2'))
    const textarea = screen.getByLabelText('Edit suggested reply') as HTMLTextAreaElement
    fireEvent.change(textarea, { target: { value: 'Synthetic custom reply for clinic lead.' } })
    fireEvent.click(screen.getByTestId('approve-send-eng_lead_2'))
    expect(screen.getByText('Approved & Queued')).toBeTruthy()
  })

  it('resets draftReply/editing on item prop change and locks fail-closed when suppressAutoDm is true', () => {
    const onApprove = vi.fn()
    const onAck = vi.fn()
    const leadItem = SYNTHETIC_ENGAGEMENT_ITEMS[1]!
    const enquiryItem = SYNTHETIC_ENGAGEMENT_ITEMS[2]!

    const { rerender } = render(
      <EngagementResponseCard item={leadItem} onApproveSend={onApprove} onAcknowledgeEscalation={onAck} />,
    )
    fireEvent.click(screen.getByTestId(`edit-reply-${leadItem.id}`))
    const box = screen.getByLabelText('Edit suggested reply') as HTMLTextAreaElement
    fireEvent.change(box, { target: { value: 'Stale draft for lead' } })

    // Switching item prop in place resets editing=false and loads new suggestedReply
    rerender(
      <EngagementResponseCard item={enquiryItem} onApproveSend={onApprove} onAcknowledgeEscalation={onAck} />,
    )
    expect(screen.queryByLabelText('Edit suggested reply')).toBeNull()
    expect(screen.getByText(enquiryItem.suggestedReply!)).toBeTruthy()

    // Even if intent is 'enquiry', suppressAutoDm: true must fail-closed and lock Approve & Send
    rerender(
      <EngagementResponseCard
        item={{ ...enquiryItem, id: 'eng_suppressed', suppressAutoDm: true }}
        onApproveSend={onApprove}
        onAcknowledgeEscalation={onAck}
      />,
    )
    expect(screen.getByTestId('escalation-lock-eng_suppressed')).toBeTruthy()
    expect((screen.getByTestId('approve-send-eng_suppressed') as HTMLButtonElement).disabled).toBe(true)
  })
})
