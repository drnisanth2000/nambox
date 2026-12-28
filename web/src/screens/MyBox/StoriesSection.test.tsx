// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import type { LivingStoryItem } from '../../api/wave5'
import { StoriesSection } from './StoriesSection'

afterEach(cleanup)

const SYNTHETIC_STORIES: LivingStoryItem[] = [
  {
    id: 'story-alpha',
    title: 'Annual Health Policy Renewal',
    vendor: 'ShieldCare Insurers',
    reference_no: 'POL-2026-88',
    summary: 'Quote approved and final receipt archived for FY2026-27.',
    status: 'open',
    workspace: 'Personal',
    filing_folder: 'Personal/FY2026-27/Insurance',
    linked_mails: [
      {
        mail_id: 'mail-101',
        subject: 'Renewal Quote POL-2026-88',
        sender: 'quotes@shieldcare.example',
        timestamp: '2026-12-18T09:15:00Z',
        summary: 'Initial annual premium quote.',
      },
      {
        mail_id: 'mail-102',
        subject: 'Payment Receipt POL-2026-88',
        sender: 'billing@shieldcare.example',
        timestamp: '2026-12-20T14:45:00Z',
      },
    ],
  },
  {
    id: 'story-beta',
    title: 'Policy Endorsement Follow-up',
    vendor: 'ShieldCare Insurers',
    reference_no: 'END-771',
    summary: 'Address update endorsement pending confirmation.',
    status: 'open',
    workspace: 'Personal',
    filing_folder: 'Personal/FY2026-27/Insurance',
    linked_mails: [],
  },
]

describe('StoriesSection (R3-20 Living Timeline Story Cards)', () => {
  it('renders living timeline cards, expands linked emails with sender/subject/12h timestamps, creates new stories, and merges stories', async () => {
    const onListStories = vi.fn(async () => ({
      items: SYNTHETIC_STORIES,
      total_count: SYNTHETIC_STORIES.length,
    }))
    const onCreateStory = vi.fn(async (input) => ({
      id: 'story-gamma',
      title: input.title,
      vendor: input.vendor ?? null,
      reference_no: input.reference_no ?? null,
      summary: input.summary ?? null,
      status: 'open',
      workspace: input.workspace ?? null,
      filing_folder: input.filing_folder ?? null,
      linked_mails: [],
    }))
    const onMergeStories = vi.fn(async () => ({
      merged: true,
      story: {
        ...SYNTHETIC_STORIES[0]!,
        summary: 'Merged quote, receipt, and address endorsement.',
      },
    }))

    render(
      <StoriesSection
        onListStories={onListStories}
        onCreateStory={onCreateStory}
        onMergeStories={onMergeStories}
      />,
    )

    // Cards render with vendor, ref, summary, and folder badge
    const alphaCard = await screen.findByTestId('living-story-card-story-alpha')
    expect(within(alphaCard).getByText('Annual Health Policy Renewal')).toBeTruthy()
    expect(within(alphaCard).getByText('ShieldCare Insurers')).toBeTruthy()
    expect(within(alphaCard).getByText('Ref POL-2026-88')).toBeTruthy()
    expect(within(alphaCard).getByText('Personal/FY2026-27/Insurance')).toBeTruthy()

    // Expand linked emails timeline
    expect(screen.queryByTestId('story-timeline-story-alpha')).toBeNull()
    fireEvent.click(screen.getByTestId('story-timeline-toggle-story-alpha'))
    const timeline = screen.getByTestId('story-timeline-story-alpha')
    expect(within(timeline).getByText('Renewal Quote POL-2026-88')).toBeTruthy()
    expect(within(timeline).getByText('quotes@shieldcare.example')).toBeTruthy()
    expect(within(timeline).getByText('Payment Receipt POL-2026-88')).toBeTruthy()
    expect(within(timeline).getByText('billing@shieldcare.example')).toBeTruthy()
    // Verify 12h AM/PM time formatting is present
    expect(timeline.textContent).toMatch(/AM|PM/i)

    // Create a new story via + New Story inline form
    fireEvent.click(screen.getByTestId('new-story-toggle-btn'))
    const form = screen.getByTestId('new-story-form')
    fireEvent.change(within(form).getByLabelText('Story title'), {
      target: { value: 'Clinic UPS Battery Replacement' },
    })
    fireEvent.change(within(form).getByLabelText('Vendor'), {
      target: { value: 'PowerGrid Services' },
    })
    fireEvent.change(within(form).getByLabelText('Reference number'), {
      target: { value: 'SRV-509' },
    })
    fireEvent.click(screen.getByTestId('create-story-submit-btn'))

    await waitFor(() => expect(onCreateStory).toHaveBeenCalledTimes(1))
    expect(await screen.findByTestId('living-story-card-story-gamma')).toBeTruthy()

    // Merge story-beta into story-alpha
    fireEvent.click(screen.getByTestId('story-merge-open-story-beta'))
    const mergePanel = screen.getByTestId('story-merge-panel-story-beta')
    const select = within(mergePanel).getByRole('combobox')
    fireEvent.change(select, { target: { value: 'story-alpha' } })
    fireEvent.click(screen.getByTestId('story-merge-confirm-story-beta'))

    await waitFor(() => expect(onMergeStories).toHaveBeenCalledWith('story-alpha', 'story-beta'))
    await waitFor(() => expect(screen.queryByTestId('living-story-card-story-beta')).toBeNull())
    expect(screen.getByTestId('stories-status-bar').textContent).toContain('Merged')
  })

  it('surfaces fetch errors via alert instead of swallowing them into empty state', async () => {
    const onListStories = vi.fn(async () => {
      throw new Error('Stories service temporarily unavailable')
    })

    render(<StoriesSection onListStories={onListStories} />)

    const alert = await screen.findByRole('alert')
    expect(alert.textContent).toContain('Stories service temporarily unavailable')
    expect(screen.queryByText(/No living stories yet/i)).toBeNull()
  })
})

