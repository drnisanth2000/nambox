// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it } from 'vitest'
import { CreatorStudio } from './CreatorStudio'

afterEach(() => {
  cleanup()
})

describe('CreatorStudio (Block 7B)', () => {
  it('renders the 6-Tile Content Studio Home and switches tiles cleanly', () => {
    render(<CreatorStudio />)

    expect(screen.getByRole('heading', { name: 'Creator Studio' })).toBeTruthy()
    expect(screen.getByTestId('creator-tile-inbox')).toBeTruthy()
    expect(screen.getByTestId('creator-tile-strategy')).toBeTruthy()
    expect(screen.getByTestId('creator-tile-production')).toBeTruthy()
    expect(screen.getByTestId('creator-tile-publishing')).toBeTruthy()
    expect(screen.getByTestId('creator-tile-engagement')).toBeTruthy()
    expect(screen.getByTestId('creator-tile-intelligence')).toBeTruthy()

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

    // Approve Human Gate #5
    fireEvent.click(screen.getByTestId('approve-gate-5'))
    expect(screen.getByText('Approved by owner')).toBeTruthy()

    // Click Step 8 to inspect DM Trigger guardrail & What/How/When/Why
    const step8Trigger = screen.getByTestId('pipeline-step-8').querySelector('button')!
    fireEvent.click(step8Trigger)
    expect(screen.getByTestId('pipeline-step-details-8').textContent).toContain('Comment-to-DM')
  })

  it('regenerates a single deliverable independently without resetting approved sibling deliverables', () => {
    render(<CreatorStudio initialTile="production" />)

    // YouTube Master starts Approved; IG Carousel starts In Production (v1)
    expect(screen.getByTestId('deliverable-status-deliv_yt_16x9').textContent).toBe('Approved')
    expect(screen.getByTestId('deliverable-row-deliv_ig_carousel').textContent).toContain('v1')

    // Regenerate ONLY IG Carousel
    fireEvent.click(screen.getByTestId('regen-deliv_ig_carousel'))
    expect(screen.getByTestId('deliverable-row-deliv_ig_carousel').textContent).toContain('v2')
    // Sibling YouTube Master remains Approved!
    expect(screen.getByTestId('deliverable-status-deliv_yt_16x9').textContent).toBe('Approved')

    // Scene Inspector: toggle Closed Captions
    const captionsBtn = screen.getByRole('button', { name: /Closed Captions:/i })
    expect(captionsBtn.textContent).toContain('ON')
    fireEvent.click(captionsBtn)
    expect(captionsBtn.textContent).toContain('OFF')
  })

  it('enforces hard clinical escalation lock on 3-Box Engagement Card while allowing normal lead approval', () => {
    render(<CreatorStudio initialTile="engagement" />)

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
})
