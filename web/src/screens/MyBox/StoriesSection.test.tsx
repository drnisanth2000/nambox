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

  it('handles nambox:open-story (clearing search), strict workspace filter, logout loading reset, and record-erased immediate wipe', async () => {
    const storiesWithUncat: LivingStoryItem[] = [
      ...SYNTHETIC_STORIES,
      {
        id: 'story-uncat',
        title: 'Uncategorized Saga',
        status: 'open',
        workspace: null,
        linked_mails: [],
      },
    ]
    const deferred: {
      resolve: ((v: { items: LivingStoryItem[]; total_count: number }) => void) | null
      promise: Promise<{ items: LivingStoryItem[]; total_count: number }> | null
    } = { resolve: null, promise: null }
    let callCount = 0
    const onListStories = vi.fn(async () => {
      callCount += 1
      if (callCount === 2) {
        const p = new Promise<{ items: LivingStoryItem[]; total_count: number }>((res) => {
          deferred.resolve = res
        })
        deferred.promise = p
        return p
      }
      return { items: storiesWithUncat, total_count: storiesWithUncat.length }
    })

    const { rerender } = render(
      <StoriesSection selectedWorkspace="Personal" onListStories={onListStories} />,
    )

    // Strict workspace filter: uncategorized story is hidden when Personal is selected
    expect(await screen.findByTestId('living-story-card-story-alpha')).toBeTruthy()
    expect(screen.queryByTestId('living-story-card-story-uncat')).toBeNull()

    // Typing a search query then receiving nambox:open-story clears search and expands story-alpha
    const searchInput = screen.getByLabelText('Search living stories') as HTMLInputElement
    fireEvent.change(searchInput, { target: { value: 'something-else' } })
    expect(searchInput.value).toBe('something-else')
    fireEvent(window, new CustomEvent('nambox:open-story', { detail: { storyId: 'story-alpha' } }))
    await waitFor(() => expect(searchInput.value).toBe(''))
    expect(screen.getByTestId('story-timeline-story-alpha')).toBeTruthy()

    // nambox:record-erased immediately clears rendered stories while reload is in flight
    fireEvent(window, new CustomEvent('nambox:record-erased'))
    await waitFor(() => expect(screen.queryByTestId('living-story-card-story-alpha')).toBeNull())
    await waitFor(() => expect(deferred.promise).not.toBeNull())

    // nambox:logout clears stories and sets loading=false (never stuck on "Loading living stories…")
    fireEvent(window, new CustomEvent('nambox:logout'))
    await waitFor(() => expect(screen.queryByText(/Loading living stories/i)).toBeNull())

    // Deterministically await the stale in-flight reload promise resolving and verify it was discarded
    deferred.resolve?.({ items: storiesWithUncat, total_count: storiesWithUncat.length })
    await deferred.promise
    await waitFor(() => {
      expect(screen.queryByTestId('living-story-card-story-alpha')).toBeNull()
      expect(screen.queryByTestId('living-story-card-story-uncat')).toBeNull()
    })

    // Fresh reload with "All Workspaces" displays uncategorized stories
    rerender(<StoriesSection selectedWorkspace="" refreshTick={1} onListStories={onListStories} />)
    expect(await screen.findByTestId('living-story-card-story-uncat')).toBeTruthy()
  })
})

