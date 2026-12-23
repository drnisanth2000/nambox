// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  ContextCardPiiBlockedError,
  type RouterStatusSnapshot,
  type ThreeWayScorecard,
  type ThreeWayStudyCard,
  type WorkspaceContextCard,
} from '../../api/router'
import { Study } from '../../screens/Study/Study'
import { ContextCardsPanel, EngineCards } from './index'

afterEach(() => cleanup())

const STATUS: RouterStatusSnapshot = {
  shadow_mode: true,
  ml_threshold: 0.85,
  dm_threshold: 0.85,
  zdr_enforced: true,
  pinned_decision_model: 'openai/gpt-4o-mini-2024-07-18',
  pinned_generative_model: 'anthropic/claude-3.5-haiku-20241022',
  ml_override_count: 0,
  dm_override_count: 0,
  ml_consecutive_overrides: 0,
  dm_consecutive_overrides: 0,
  drift_alert: false,
  last_drift_tighten_at: null,
}

const UNDECIDED_CARD: ThreeWayStudyCard = {
  mail_id: 'mail-ui-1',
  in_study: true,
  study_mode: 'three_way',
  blind_all: false,
  decided: false,
  options: [
    { label: 'Option A', engine: null, status: 'completed', choice: { tags: ['Company'], action: 'archive' }, matched: null, latency_ms: null, cost_micros: null },
    { label: 'Option B', engine: null, status: 'completed', choice: { tags: ['Finance'], action: 'keep' }, matched: null, latency_ms: null, cost_micros: null },
    { label: 'Option C', engine: null, status: 'paused', choice: null, matched: null, latency_ms: null, cost_micros: null },
  ],
  outcomes: null,
  option_map: null,
  chosen_option: null,
  protocol_deviations: [],
}

const DECIDED_CARD: ThreeWayStudyCard = {
  ...UNDECIDED_CARD,
  decided: true,
  options: [
    { label: 'Option A', engine: 'decision_model', status: 'completed', choice: { tags: ['Company'], action: 'archive' }, matched: true, latency_ms: 145, cost_micros: 300 },
    { label: 'Option B', engine: 'local_ml_rules', status: 'completed', choice: { tags: ['Finance'], action: 'keep' }, matched: false, latency_ms: 0.4, cost_micros: 0 },
    { label: 'Option C', engine: 'generative_llm', status: 'paused', choice: null, matched: null, latency_ms: 0, cost_micros: 0 },
  ],
  outcomes: { generative_llm_matched: null, decision_model_matched: true, local_ml_rules_matched: false },
  option_map: { 'Option A': 'decision_model', 'Option B': 'local_ml_rules', 'Option C': 'generative_llm' },
  chosen_option: 'Option A',
}

const SCORECARD: ThreeWayScorecard = {
  total_enrolled: 3,
  total_decided: 3,
  complete_three_engine_rows: 2,
  incomplete_rows: 1,
  per_engine: {
    generative_llm: { matched: 1, missed: 1, skipped: 1, match_rate: 0.5, median_latency_ms: 420, total_cost_micros: 1200 },
    decision_model: { matched: 2, missed: 1, skipped: 0, match_rate: 0.6667, median_latency_ms: 145, total_cost_micros: 900 },
    local_ml_rules: { matched: 1, missed: 2, skipped: 0, match_rate: 0.3333, median_latency_ms: 0.4, total_cost_micros: 0 },
  },
  eight_subset_matrix: {
    all_three: 1, gen_and_decision: 0, gen_and_ml: 0, decision_and_ml: 0,
    only_gen: 0, only_decision: 1, only_ml: 0, none: 0,
  },
  complete_denominator: 2,
  total_cost_micros: 2100,
  protocol_deviation_count: 1,
  denominator_note: '2 complete 3-engine rows in 8-subset denominator; 1 incomplete row(s) with skipped/null engine outcomes excluded.',
}

describe('EngineCards & ContextCardsPanel', () => {
  it('shows neutral expanded Option A/B/C cards before decide and auto-collapses revealing identities after decide', () => {
    const onDecide = vi.fn()
    const { rerender } = render(
      <EngineCards status={STATUS} card={UNDECIDED_CARD} scorecard={SCORECARD} onDecide={onDecide} />,
    )

    expect(screen.getByTestId('router-status-pill').textContent).toContain('ZDR pinned')
    expect(screen.getByTestId('router-status-pill').textContent).toContain('Shadow mode')
    expect(screen.getByTestId('router-status-pill').textContent).toContain('0.85')
    expect(screen.getByTestId('engine-card-option-a').getAttribute('data-collapsed')).toBe('false')
    expect(screen.queryByTestId('engine-identity-Option A')).toBeNull()

    fireEvent.click(screen.getByRole('button', { name: 'Choose Option A' }))
    expect(onDecide).toHaveBeenCalledWith({ tags: ['Company'], action: 'archive' }, 'Option A')

    rerender(<EngineCards status={STATUS} card={DECIDED_CARD} scorecard={SCORECARD} onDecide={onDecide} />)

    expect(screen.getByTestId('engine-card-option-a').getAttribute('data-collapsed')).toBe('true')
    expect(screen.getByTestId('engine-card-option-b').getAttribute('data-collapsed')).toBe('true')
    expect(screen.getByTestId('engine-card-option-c').getAttribute('data-collapsed')).toBe('true')
    expect(screen.getByTestId('engine-identity-Option A').textContent).toBe('Decision Model')
    expect(screen.getByTestId('engine-identity-Option B').textContent).toBe('Local ML & Code')
    expect(screen.getByTestId('engine-identity-Option C').textContent).toBe('Generative LLM')
    expect(screen.getByTestId('scorecard-denominator-note').textContent).toContain('1 incomplete row(s)')
  })

  it('hides all 3 proposals on blind_all (1 in 10)', () => {
    const blindCard: ThreeWayStudyCard = {
      ...UNDECIDED_CARD,
      blind_all: true,
      options: null,
    }
    render(<EngineCards status={STATUS} card={blindCard} scorecard={null} onDecide={vi.fn()} />)
    expect(screen.getByTestId('blind-all-banner').textContent).toContain('Blind check (1 in 10)')
    expect(screen.queryByTestId('engine-card-option-a')).toBeNull()
  })

  it('shows inline error alert when strict PII check blocks saving a Context Card', async () => {
    const cards: WorkspaceContextCard[] = [
      {
        id: 'c1',
        version_id: 'v1',
        workspace_key: 'company',
        title: 'Company operations',
        summary: 'Routine operational routing notes.',
        pinned_facts: ['Monthly GST closes on time'],
        word_count: 4,
        updated_by_owner: true,
        updated_at: '2026-12-22T10:00:00Z',
      },
    ]
    const onSave = vi.fn(async () => {
      throw new ContextCardPiiBlockedError('Blocked', ['aadhaar', 'phone'])
    })
    render(<ContextCardsPanel cards={cards} onSave={onSave} />)

    fireEvent.change(screen.getByLabelText(/Summary/i), {
      target: { value: 'ID 2345 6789 0123 phone 9876543210' },
    })
    fireEvent.click(screen.getByRole('button', { name: 'Save context card' }))

    await waitFor(() => {
      expect(screen.getByTestId('context-card-error').textContent).toContain('aadhaar, phone')
    })
  })

  it('shows ZDR unconfigured badge when decision model is unconfigured and masks skip reasons before decide', () => {
    const unconfiguredStatus: RouterStatusSnapshot = {
      ...STATUS,
      pinned_decision_model: 'decision/unconfigured',
    }
    const { container } = render(
      <EngineCards status={unconfiguredStatus} card={UNDECIDED_CARD} scorecard={null} onDecide={vi.fn()} />,
    )
    expect(screen.getByTestId('router-zdr-badge').textContent).toBe('ZDR unconfigured')
    expect(container.textContent).toContain('Unavailable')
    expect(container.textContent).not.toContain('paused')
  })

  it('hydrates async cards into ContextCardsPanel without clobbering dirty user edits', async () => {
    const onSave = vi.fn(async (input) => ({
      id: 'c1',
      version_id: 'v1',
      ...input,
      word_count: 2,
      updated_by_owner: true,
      updated_at: '2026-12-22T10:00:00Z',
    }))
    const { rerender } = render(<ContextCardsPanel cards={[]} onSave={onSave} />)
    expect((screen.getByLabelText(/Title/i) as HTMLInputElement).value).toBe('')

    const hydrated: WorkspaceContextCard[] = [
      {
        id: 'c1',
        version_id: 'v1',
        workspace_key: 'company',
        title: 'Hydrated Company',
        summary: 'Hydrated summary text.',
        pinned_facts: ['Fact A'],
        word_count: 3,
        updated_by_owner: true,
        updated_at: '2026-12-22T10:00:00Z',
      },
    ]
    rerender(<ContextCardsPanel cards={hydrated} onSave={onSave} />)
    await waitFor(() => {
      expect((screen.getByLabelText(/Title/i) as HTMLInputElement).value).toBe('Hydrated Company')
    })

    // User edits the title -> subsequent prop refresh must NOT clobber their draft.
    fireEvent.change(screen.getByLabelText(/Title/i), { target: { value: 'My Draft Title' } })
    rerender(
      <ContextCardsPanel
        cards={[{ ...hydrated[0]!, title: 'Server Overwrite Attempt' }]}
        onSave={onSave}
      />,
    )
    expect((screen.getByLabelText(/Title/i) as HTMLInputElement).value).toBe('My Draft Title')
  })

  it('Study fetches omitted resources independently even when one initial* prop is supplied', async () => {
    const requestedPaths: string[] = []
    const fakeFetch: typeof fetch = async (input) => {
      const url = String(input)
      requestedPaths.push(url)
      const payload = url.endsWith('/context-cards')
        ? []
        : url.endsWith('/scorecard')
          ? SCORECARD
          : url.endsWith('/three-way')
            ? { ...UNDECIDED_CARD, mail_id: 'partial-1' }
            : STATUS
      return new Response(JSON.stringify(payload), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    }

    render(<Study mailId="partial-1" initialStatus={STATUS} apiOptions={{ fetch: fakeFetch }} />)
    await waitFor(() => {
      expect(screen.getByTestId('study-scorecard')).toBeTruthy()
      expect(screen.getByTestId('engine-card-option-a')).toBeTruthy()
    })
    expect(requestedPaths.some((p) => p.endsWith('/router/status'))).toBe(false)
    expect(requestedPaths.some((p) => p.endsWith('/three-way'))).toBe(true)
    expect(requestedPaths.some((p) => p.endsWith('/scorecard'))).toBe(true)
    expect(requestedPaths.some((p) => p.endsWith('/context-cards'))).toBe(true)
  })

  it('Study binds displayed card to mailId, submits distinct new card choice, and shows load errors with Retry', async () => {
    let resolveFirst!: (card: ThreeWayStudyCard) => void
    const firstPromise = new Promise<ThreeWayStudyCard>((resolve) => {
      resolveFirst = resolve
    })
    const onDecide = vi.fn()
      .mockImplementationOnce(() => firstPromise)
      .mockImplementationOnce(async (choice: { tags: string[]; action: string | null }) => ({
        ...DECIDED_CARD,
        mail_id: 'mail-ui-2',
        options: [
          { ...DECIDED_CARD.options![0]!, choice: choice as ThreeWayStudyCard['options'] extends Array<infer T> ? T extends { choice: infer C } ? C : never : never },
          DECIDED_CARD.options![1]!,
          DECIDED_CARD.options![2]!,
        ],
      }))
    const secondCard: ThreeWayStudyCard = {
      ...UNDECIDED_CARD,
      mail_id: 'mail-ui-2',
      options: [
        { label: 'Option A', engine: null, status: 'completed', choice: { tags: ['Clinic'], action: 'reply' }, matched: null, latency_ms: null, cost_micros: null },
        UNDECIDED_CARD.options![1]!,
        UNDECIDED_CARD.options![2]!,
      ],
    }

    const { rerender } = render(
      <Study
        mailId="mail-ui-1"
        initialStatus={STATUS}
        initialCard={UNDECIDED_CARD}
        initialScorecard={SCORECARD}
        initialContextCards={[]}
        onDecide={onDecide}
      />,
    )

    fireEvent.click(screen.getByRole('button', { name: 'Choose Option A' }))
    expect(onDecide).toHaveBeenNthCalledWith(1, { tags: ['Company'], action: 'archive' }, 'Option A')
    expect((screen.getByRole('button', { name: 'Choose Option A' }) as HTMLButtonElement).disabled).toBe(true)

    rerender(
      <Study
        mailId="mail-ui-2"
        initialStatus={STATUS}
        initialCard={secondCard}
        initialScorecard={SCORECARD}
        initialContextCards={[]}
        onDecide={onDecide}
      />,
    )

    await waitFor(() => {
      expect((screen.getByRole('button', { name: 'Choose Option A' }) as HTMLButtonElement).disabled).toBe(false)
    })
    fireEvent.click(screen.getByRole('button', { name: 'Choose Option A' }))
    expect(onDecide).toHaveBeenNthCalledWith(2, { tags: ['Clinic'], action: 'reply' }, 'Option A')

    resolveFirst(DECIDED_CARD)
    await waitFor(() => {
      expect(screen.getByTestId('engine-card-option-a').getAttribute('data-collapsed')).toBe('true')
    })

    // Initial-load failure surfaces alert with Retry button.
    const failingFetch: typeof fetch = async () => new Response('Server error', { status: 500 })
    cleanup()
    render(<Study mailId="fail-1" apiOptions={{ fetch: failingFetch }} />)
    await waitFor(() => {
      expect(screen.getByTestId('study-load-error')).toBeTruthy()
      expect(screen.getByRole('button', { name: 'Retry' })).toBeTruthy()
    })
  })

  it('ContextCardsPanel preserves edits made while a save is in flight', async () => {
    let resolveSave!: (c: WorkspaceContextCard) => void
    const savePromise = new Promise<WorkspaceContextCard>((resolve) => {
      resolveSave = resolve
    })
    const onSave = vi.fn(() => savePromise)
    const initialCards: WorkspaceContextCard[] = [{
      id: 'c1',
      version_id: 'v1',
      workspace_key: 'company',
      title: 'Initial',
      summary: 'Old summary.',
      pinned_facts: [],
      word_count: 2,
      updated_by_owner: true,
      updated_at: '2026-12-22T10:00:00Z',
    }]

    const { rerender } = render(<ContextCardsPanel cards={initialCards} onSave={onSave} />)
    fireEvent.change(screen.getByLabelText(/Summary/i), { target: { value: 'First draft' } })
    fireEvent.click(screen.getByRole('button', { name: 'Save context card' }))

    // User keeps editing while save is in flight.
    fireEvent.change(screen.getByLabelText(/Summary/i), { target: { value: 'Second draft in progress' } })

    const savedFirst: WorkspaceContextCard = { ...initialCards[0]!, summary: 'First draft' }
    resolveSave(savedFirst)
    rerender(<ContextCardsPanel cards={[savedFirst]} onSave={onSave} />)

    await waitFor(() => {
      expect(screen.getByTestId('context-card-saved')).toBeTruthy()
    })
    expect((screen.getByLabelText(/Summary/i) as HTMLTextAreaElement).value).toBe('Second draft in progress')
  })
})
