// @vitest-environment jsdom
// E2 acceptance: views by tag, one mail in several views, a suggestion card with its source,
// and the side-by-side display that stays hidden on the blind tenth until the owner decides.
import { afterEach, describe, expect, it } from 'vitest'
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { fixedClock } from '../../api/clock'
import { StandInApi } from '../../api/standin/StandInApi'
import { ApiProvider } from '../../app/ApiContext'
import type { NamBoxApi, RecordView } from '../../api/contract'
import { Inbox, loadMail } from './Inbox'

async function renderInbox(prepare?: (api: StandInApi) => Promise<void>,
  opts: { lose?: { method: string; times: number }; wrap?: (api: StandInApi) => NamBoxApi } = {}) {
  let lost = 0
  const api = await StandInApi.create({ clock: fixedClock('2026-12-14T09:00:00Z'),
    loseResponseAfterWrite: (m) => (m === opts.lose?.method && lost < opts.lose.times ? (lost += 1, true) : false) })
  if (prepare) await prepare(api)
  render(<ApiProvider api={opts.wrap ? opts.wrap(api) : api}><Inbox /></ApiProvider>)
  await screen.findByText('Invoice for November')
  return api
}

const listed = () => within(screen.getByRole('list', { name: 'Mail' })).queryAllByRole('button')
  .map((b) => b.querySelector('div')?.textContent)
const view = (name: string) => fireEvent.click(within(screen.getByRole('group', { name: 'Views' })).getByRole('button', { name }))
const open = (title: string) => fireEvent.click(screen.getByText(title, { selector: 'div' }))

afterEach(cleanup)

describe('Inbox', () => {
  it('All workspaces shows every mail; a workspace view shows only its tag', async () => {
    await renderInbox()
    expect([...listed()].sort()).toEqual(['Invoice for November', 'Timetable change', 'Weekly newsletter'])
    view('Company')
    expect(listed()).toEqual(['Invoice for November'])
    view('Clinic')
    expect(listed()).toEqual([])
    expect(screen.getByText('No mail in Clinic.')).toBeTruthy()
  })

  it('one mail shows in each of its workspace views', async () => {
    await renderInbox(async (api) => {
      const r = await api.getRecord('mail-1')
      await api.tagMail('mail-1', r.current.id, r.current.content_hash, ['Company', 'College'], 'test-tag-1')
    })
    view('Company')
    expect(listed()).toContain('Invoice for November')
    view('College')
    expect(listed()).toContain('Invoice for November')
  })

  it('a suggestion card says where it came from', async () => {
    await renderInbox(async (api) => {
      const r = await api.getRecord('mail-1')
      await api.createProposal({ origin: 'rule', on_behalf_of: 'Vendor bills go to Company', rationale: 'File the bill in Company.',
        items: [{ record_id: 'mail-1', base_version_id: r.current.id, set: { workspace_tags: ['Company', 'College'] } }] },
      'test-proposal-1')
    })
    open('Invoice for November')
    const card = await screen.findByTestId('suggestion')
    expect(card.textContent).toContain('File the bill in Company.')
    expect(card.textContent).toContain('From the rule "Vendor bills go to Company"')
  })

  it('a mail outside the study shows no side-by-side card', async () => {
    await renderInbox()
    open('Invoice for November')
    await screen.findByRole('region', { name: 'Selected mail' })
    expect(screen.queryByRole('region', { name: 'Side-by-side suggestions' })).toBeNull()
  })

  it('a hidden study mail shows no proposal before the decision', async () => {
    const api = await renderInbox()
    open('Weekly newsletter')
    const study = await screen.findByRole('region', { name: 'Side-by-side suggestions' })
    expect(within(study).getByText(/hidden tenth/)).toBeTruthy()
    expect(screen.queryByTestId('suggestion-left')).toBeNull()
    expect(screen.queryByTestId('suggestion-right')).toBeNull()
    expect(within(study).queryByText(/Suggestion 1|Suggestion 2|From your rules|From the AI/)).toBeNull()

    fireEvent.click(within(study).getByLabelText('Archive'))
    fireEvent.click(within(study).getByRole('button', { name: 'Save my choice' }))

    expect(await screen.findByText('Only the AI matched your choice.')).toBeTruthy()
    expect(screen.getByTestId('suggestion-left').textContent).toContain('From your rules')
    expect(screen.getByTestId('suggestion-right').textContent).toContain('From the AI')
    expect((await api.getStudyCard('mail-3')).decided).toBe(true)
  })

  it('an open study mail shows both suggestions, and who made each only after the choice', async () => {
    await renderInbox()
    open('Timetable change')
    const left = await screen.findByTestId('suggestion-left')
    const right = screen.getByTestId('suggestion-right')
    expect(left.textContent).toContain('College · Reply')
    expect(right.textContent).toContain('College · Keep in the inbox')
    expect(left.textContent).not.toMatch(/From your rules|From the AI/)
    expect(right.textContent).not.toMatch(/From your rules|From the AI/)

    fireEvent.click(within(left).getByRole('button', { name: 'Choose Suggestion 1' }))
    expect(await screen.findByText('Only the AI matched your choice.')).toBeTruthy()
    expect(screen.getByTestId('suggestion-left').textContent).toContain('From the AI')
    expect(screen.getByTestId('suggestion-right').textContent).toContain('From your rules')
  })

  it('a lost answer is retried with the same key: the choice is saved once and no error shows', async () => {
    await renderInbox(undefined, { lose: { method: 'decideStudyMail', times: 1 } })
    open('Timetable change')
    const left = await screen.findByTestId('suggestion-left')
    fireEvent.click(within(left).getByRole('button', { name: 'Choose Suggestion 1' }))
    expect(await screen.findByText('Only the AI matched your choice.')).toBeTruthy()
    expect(screen.queryByRole('alert')).toBeNull()
  })

  it('after every retry is lost, a different choice shows the earlier saved one instead of replaying it', async () => {
    await renderInbox(undefined, { lose: { method: 'decideStudyMail', times: 3 } })
    open('Timetable change')
    const left = await screen.findByTestId('suggestion-left')
    fireEvent.click(within(left).getByRole('button', { name: 'Choose Suggestion 1' }))
    await screen.findByRole('alert')
    fireEvent.click(within(screen.getByTestId('suggestion-right')).getByRole('button', { name: 'Choose Suggestion 2' }))
    expect(await screen.findByText('Your earlier choice had already been saved.')).toBeTruthy()
    expect(screen.getByText('Only the AI matched your choice.')).toBeTruthy()
    expect(screen.queryByRole('button', { name: /Choose Suggestion/ })).toBeNull()
  })

  it('once a choice is saved its buttons do not come back while the card reloads', async () => {
    // After the first load of mail-2's card, every reload never finishes: only the write's own answer
    // can show the result. The count lives outside the trap, so it survives each property lookup.
    let mail2Loads = 0
    await renderInbox(undefined, { wrap: (api) => new Proxy(api, {
      get(target, prop, receiver) {
        const v = Reflect.get(target, prop, receiver) as unknown
        if (prop !== 'getStudyCard' || typeof v !== 'function') return typeof v === 'function' ? v.bind(target) : v
        return (id: string) => (id === 'mail-2' && ++mail2Loads > 1 ? new Promise(() => {}) : target.getStudyCard(id))
      },
    }) })
    open('Timetable change')
    const left = await screen.findByTestId('suggestion-left')
    fireEvent.click(within(left).getByRole('button', { name: 'Choose Suggestion 1' }))
    expect(await screen.findByText('Only the AI matched your choice.')).toBeTruthy()
    expect(screen.queryByRole('button', { name: /Choose Suggestion/ })).toBeNull()
    expect(mail2Loads).toBeGreaterThan(1)
  })

  it('a workspace whose key is "all" is still its own view', async () => {
    await renderInbox(undefined, { wrap: (api) => new Proxy(api, {
      get(target, prop, receiver) {
        const v = Reflect.get(target, prop, receiver) as unknown
        if (prop === 'getRegistry') {
          return async () => {
            const r = await target.getRegistry()
            return { ...r, facets: r.facets.map((f) => f.key !== 'workspace_tags' ? f
              : { ...f, options: [...(f.options ?? []), { key: 'all', label: 'Everything else', position: 99 }] }) }
          }
        }
        if (prop === 'queryRecords') {
          return async (q: Parameters<NamBoxApi['queryRecords']>[0]) => {
            const page = await target.queryRecords(q)
            return { ...page, rows: page.rows.map((m): RecordView => m.id !== 'mail-3' ? m
              : { ...m, current: { ...m.current, fields: { ...m.current.fields, workspace_tags: ['all'] } } }) }
          }
        }
        return typeof v === 'function' ? v.bind(target) : v
      },
    }) })
    view('Everything else')
    expect(listed()).toEqual(['Weekly newsletter'])
    view('All workspaces')
    expect(listed()).toHaveLength(3)
  })

  it('refreshes the inbox on demand when Refresh is clicked', async () => {
    let syncCalls = 0
    let synced = false
    await renderInbox(undefined, {
      wrap: (api) => new Proxy(api, {
        get(target, prop, receiver) {
          if (prop === 'syncMail') {
            return async () => {
              syncCalls += 1
              synced = true
              return { imported: 1, already_had: 1, held: 0, failed: 0, changed: 1 }
            }
          }
          if (prop === 'queryRecords') {
            return async (q: Parameters<NamBoxApi['queryRecords']>[0]) => {
              const page = await target.queryRecords(q)
              if (!synced || page.rows.length === 0) return page
              const template = page.rows[0]!
              return {
                ...page,
                rows: [
                  ...page.rows,
                  {
                    ...template,
                    id: 'mail-synced-new',
                    current: {
                      ...template.current,
                      id: 'ver-synced-new',
                      fields: { ...template.current.fields, title: 'Newly synced receipt' },
                    },
                  },
                ],
              }
            }
          }
          const v = Reflect.get(target, prop, receiver)
          return typeof v === 'function' ? v.bind(target) : v
        },
      }),
    })
    const btn = screen.getByRole('button', { name: 'Refresh' })
    fireEvent.click(btn)
    const status = await screen.findByRole('status')
    expect(status.textContent).toBe('Synced: 1 new, 1 updated.')
    expect(await screen.findByText('Newly synced receipt')).toBeTruthy()
    expect(syncCalls).toBe(1)
  })
})

describe('loadMail', () => {
  it('reads every page, past 2,000 mails', async () => {
    const total = 2050
    const fake = { queryRecords: async (q: { cursor?: string | null }) => {
      const start = q.cursor ? Number(q.cursor) : 0
      const rows = Array.from({ length: Math.min(100, total - start) }, (_, i) => ({ id: `mail-${start + i}` }))
      return { rows, next_cursor: start + 100 < total ? String(start + 100) : null }
    } } as unknown as NamBoxApi
    expect(await loadMail(fake)).toHaveLength(total)
  })

  it('stops with an error on a repeated page instead of looping', async () => {
    const fake = { queryRecords: async () => ({ rows: [], next_cursor: 'same' }) } as unknown as NamBoxApi
    await expect(loadMail(fake)).rejects.toThrow('The mail list repeated a page')
  })
})

describe('Inbox GB3 tab/label filtering and read-only Bin/Spam', () => {
  it('filters rows by activeTab and case-insensitive activeLabel and hides StudyPanel on Bin/Spam', async () => {
    const api = await StandInApi.create({ clock: fixedClock('2026-12-14T09:00:00Z') })
    const origQuery = api.queryRecords.bind(api)
    api.queryRecords = async (q) => {
      const page = await origQuery(q)
      if (q.kinds[0] !== 'mail') return page
      return {
        ...page,
        rows: page.rows.map((r) => {
          if (r.id === 'mail-1') {
            return {
              ...r,
              current: {
                ...r.current,
                fields: {
                  ...r.current.fields,
                  gmail: { folder_kind: 'inbox', category: 'primary' },
                  gmail_state: { read: false, starred: false, labels: ['Invoices'], location: 'in_folder' },
                },
              },
            }
          }
          if (r.id === 'mail-2') {
            return {
              ...r,
              current: {
                ...r.current,
                fields: {
                  ...r.current.fields,
                  gmail: { folder_kind: 'bin' },
                },
              },
            }
          }
          if (r.id === 'mail-3') {
            return {
              ...r,
              current: {
                ...r.current,
                fields: {
                  ...r.current.fields,
                  gmail: { folder_kind: 'inbox', category: 'promotions' },
                },
              },
            }
          }
          return r
        }),
      }
    }

    const { rerender } = render(
      <ApiProvider api={api}>
        <Inbox activeTab="primary" />
      </ApiProvider>,
    )
    expect(await screen.findByText('Invoice for November')).toBeTruthy()
    expect(screen.queryByText('Timetable change')).toBeNull()
    expect(screen.queryByText('Weekly newsletter')).toBeNull()

    // Case-insensitive label filter.
    rerender(
      <ApiProvider api={api}>
        <Inbox activeTab="primary" activeLabel="invoices" />
      </ApiProvider>,
    )
    expect(screen.getByText('Invoice for November')).toBeTruthy()

    rerender(
      <ApiProvider api={api}>
        <Inbox activeTab="primary" activeLabel="NonExistentLabel" />
      </ApiProvider>,
    )
    expect(screen.getByText('No mail labeled NonExistentLabel.')).toBeTruthy()

    // Promotions tab shows only promotions mail.
    rerender(
      <ApiProvider api={api}>
        <Inbox activeTab="promotions" />
      </ApiProvider>,
    )
    expect(screen.getByText('Weekly newsletter')).toBeTruthy()
    expect(screen.queryByText('Invoice for November')).toBeNull()

    // Bin tab shows only Bin mail and hides StudyPanel mutation controls.
    rerender(
      <ApiProvider api={api}>
        <Inbox activeTab="bin" />
      </ApiProvider>,
    )
    expect(screen.getByText('Timetable change')).toBeTruthy()
    fireEvent.click(screen.getByText('Timetable change', { selector: 'div' }))
    expect(await screen.findByTestId('inbox-panel-readonly')).toBeTruthy()
    expect(screen.queryByRole('region', { name: 'Side-by-side suggestions' })).toBeNull()
    expect(screen.queryByRole('button', { name: 'Save my choice' })).toBeNull()
  })
})

describe('Inbox GB4 accordion, quarantine, batch bar, keyboard triage & banners', () => {
  it('expands inline accordion with visual attachment thumbnails and .exe/.xlsm red quarantine lock', async () => {
    await renderInbox(undefined, {
      wrap: (api) => new Proxy(api, {
        get(target, prop, receiver) {
          if (prop === 'queryRecords') {
            return async (q: Parameters<NamBoxApi['queryRecords']>[0]) => {
              const page = await target.queryRecords(q)
              return {
                ...page,
                rows: page.rows.map((r) => (r.id !== 'mail-1' ? r : {
                  ...r,
                  current: {
                    ...r.current,
                    body: 'Synthetic invoice body for inline preview.',
                    fields: {
                      ...r.current.fields,
                      attachments: [
                        { name: 'invoice.pdf', mime: 'application/pdf', size_bytes: 24500 },
                        { name: 'payload.exe', mime: 'application/x-msdownload', size_bytes: 51200 },
                        { name: 'macro.xlsm', mime: 'application/vnd.ms-excel.sheet.macroEnabled.12', size_bytes: 12000 },
                      ],
                    },
                  },
                })),
              }
            }
          }
          const v = Reflect.get(target, prop, receiver)
          return typeof v === 'function' ? v.bind(target) : v
        },
      }),
    })

    open('Invoice for November')
    expect(await screen.findByTestId('accordion-body-mail-1')).toBeTruthy()
    expect(screen.getByTestId('thumb-quarantine-payload.exe')).toBeTruthy()
    expect(screen.getByTestId('thumb-quarantine-macro.xlsm')).toBeTruthy()
  })

  it('batch bar exposes Archive and Bin (30d) only — never batched Delete forever', async () => {
    await renderInbox()
    const cb = screen.getByLabelText('Select Invoice for November')
    fireEvent.click(cb)
    const bar = await screen.findByTestId('inbox-batch-bar')
    expect(within(bar).getByRole('button', { name: 'Archive selected' })).toBeTruthy()
    expect(within(bar).getByRole('button', { name: 'Bin selected (30d)' })).toBeTruthy()
    expect(within(bar).queryByRole('button', { name: /delete forever/i })).toBeNull()
  })

  it('1-click Ignore & Bin shows 5s Undo toast and Undo restores the mail', async () => {
    await renderInbox()
    open('Invoice for November')
    const ignoreBinBtn = await screen.findByTestId('ignore-and-bin-btn')
    fireEvent.click(ignoreBinBtn)

    expect(await screen.findByTestId('undo-toast')).toBeTruthy()
    expect(screen.queryByText('Invoice for November', { selector: 'div' })).toBeNull()

    fireEvent.click(screen.getByTestId('undo-toast-btn'))
    expect(screen.queryByTestId('undo-toast')).toBeNull()
    expect(await screen.findByText('Invoice for November', { selector: 'div' })).toBeTruthy()
  })

  it('supports 1-click red Patient / Classified toggle and panel collapse/expand', async () => {
    const origFetch = globalThis.fetch
    globalThis.fetch = (async () =>
      new Response(
        JSON.stringify({
          version: {},
          view: { isPatientClassified: true, ownerVisible: { subject: 'Invoice for November', body: 'Owner body' } },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      )) as typeof fetch
    try {
      await renderInbox()
      open('Invoice for November')
      const toggle = await screen.findByTestId('patient-classified-toggle')
      expect(toggle.getAttribute('aria-pressed')).toBe('false')
      fireEvent.click(toggle)
      expect(await screen.findByTestId('phi-owner-banner-mail-1')).toBeTruthy()
      expect(toggle.getAttribute('aria-pressed')).toBe('true')

      // Collapse & expand right panel preserves draft state (CR #43)
      fireEvent.change(screen.getByLabelText('Internal Remark'), { target: { value: 'Keep this note' } })
      fireEvent.click(screen.getByTestId('inbox-panel-toggle'))
      expect(screen.getByTestId('inbox-right-panel').hasAttribute('hidden')).toBe(true)
      fireEvent.click(screen.getAllByTestId('inbox-panel-toggle')[0]!)
      expect(screen.getByTestId('inbox-right-panel').hasAttribute('hidden')).toBe(false)
      expect((screen.getByLabelText('Internal Remark') as HTMLTextAreaElement).value).toBe('Keep this note')
    } finally {
      globalThis.fetch = origFetch
    }
  })

  it('renders quiet dismissible Decode Mismatch and Budget Prompt banners when active', async () => {
    await renderInbox(undefined, {
      wrap: (api) => new Proxy(api, {
        get(target, prop, receiver) {
          if (prop === 'listDecodeMismatches') {
            return async () => [{
              id: 'dm-1',
              mail_id: 'mail-1',
              sent: 'P1',
              answer: 'P9',
              unmatched_code: 'P9',
              candidates: ['P1'],
              state: 'open' as const,
            }]
          }
          if (prop === 'getBudgets') {
            return async () => ({
              ordinary: { limit_usd: 15, spent_usd: 15, warn_at: 0.8, paused: true },
              study: { limit_usd: 50, spent_usd: 5, warn_at: 0.8, paused: false },
              questions: [{ budget: 'ordinary' as const, asked_at: '2026-12-23T09:00:00Z' }],
            })
          }
          const v = Reflect.get(target, prop, receiver)
          return typeof v === 'function' ? v.bind(target) : v
        },
      }),
    })

    const decodeBanner = await screen.findByTestId('banner-decode-mismatch')
    const budgetBanner = await screen.findByTestId('banner-budget-prompt')
    expect(decodeBanner).toBeTruthy()
    expect(budgetBanner).toBeTruthy()

    fireEvent.click(screen.getByLabelText('Dismiss decode mismatch banner'))
    fireEvent.click(screen.getByLabelText('Dismiss budget prompt banner'))
    expect(screen.queryByTestId('banner-decode-mismatch')).toBeNull()
    expect(screen.queryByTestId('banner-budget-prompt')).toBeNull()
  })

  it('invokes POST /api/v1/patient/:id/toggle and requires explicit confirmation to declassify (Critical #3)', async () => {
    const fetchCalls: Array<{ url: string; method?: string; body?: string }> = []
    const origFetch = globalThis.fetch
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input.toString()
      fetchCalls.push({
        url,
        method: init?.method,
        body: typeof init?.body === 'string' ? init.body : undefined,
      })
      if (url.includes('/toggle')) {
        const parsed = JSON.parse(String(init?.body ?? '{}')) as { classified: boolean }
        return new Response(
          JSON.stringify({
            version: {},
            view: {
              isPatientClassified: parsed.classified,
              ownerVisible: { subject: 'Invoice for November', body: 'Decrypted owner body', sender: 'billing@vendor.example.test' },
            },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        )
      }
      return new Response(JSON.stringify({ ownerVisible: { subject: 'Invoice for November', body: 'Decrypted owner body', sender: 'billing@vendor.example.test' } }), { status: 200 })
    }) as typeof fetch

    try {
      await renderInbox()
      open('Invoice for November')
      const toggle = await screen.findByTestId('patient-classified-toggle')
      fireEvent.click(toggle)
      await screen.findByTestId('phi-owner-banner-mail-1')

      expect(fetchCalls.some((c) => c.url.endsWith('/api/v1/patient/mail-1/toggle') && c.body?.includes('"classified":true'))).toBe(true)

      // Clicking toggle OFF opens explicit confirmation modal instead of firing immediately
      fireEvent.click(toggle)
      expect(await screen.findByTestId('declassify-confirm-modal')).toBeTruthy()
      expect(fetchCalls.some((c) => c.body?.includes('"classified":false'))).toBe(false)

      // Confirming declassification sends confirm_declassify: true
      fireEvent.click(screen.getByTestId('confirm-declassify-btn'))
      await screen.findByText('Mark Patient / Classified')
      expect(
        fetchCalls.some((c) => c.url.endsWith('/api/v1/patient/mail-1/toggle')
          && c.body?.includes('"classified":false')
          && c.body?.includes('"confirm_declassify":true')),
      ).toBe(true)
    } finally {
      globalThis.fetch = origFetch
    }
  })

  it('commits 5s Undo exactly once with erase_content:true even if timer and Undo race in the same tick (Major #6, CR #30, CR #48)', async () => {
    const { vi } = await import('vitest')
    let trashProposals = 0
    let sawEraseContent = false
    await renderInbox(undefined, {
      wrap: (api) => new Proxy(api, {
        get(target, prop, receiver) {
          if (prop === 'createActionProposal') {
            return async (...args: unknown[]) => {
              if (args[0] === 'mail.trash') {
                trashProposals += 1
                if ((args[1] as Record<string, unknown>)?.erase_content === true) sawEraseContent = true
              }
              return (target.createActionProposal as (...a: unknown[]) => Promise<unknown>)(...args)
            }
          }
          const v = Reflect.get(target, prop, receiver)
          return typeof v === 'function' ? v.bind(target) : v
        },
      }),
    })

    open('Invoice for November')
    const ignoreBinBtn = await screen.findByTestId('ignore-and-bin-btn')
    vi.useFakeTimers()
    try {
      fireEvent.click(ignoreBinBtn)
      // Trigger timer expiry and immediate Undo click in the same tick
      vi.advanceTimersByTime(5000)
      const undoBtn = screen.queryByTestId('undo-toast-btn')
      if (undoBtn) fireEvent.click(undoBtn)
      await Promise.resolve()
      await Promise.resolve()
      expect(trashProposals).toBe(1)
      expect(sawEraseContent).toBe(true)
    } finally {
      vi.useRealTimers()
    }
  })

  it('fails closed on 503 or network error during Patient / Classified toggle and never shows active PHI banner (Critical #1)', async () => {
    const origFetch = globalThis.fetch
    // Case 1: 503 service unavailable
    globalThis.fetch = (async () =>
      new Response(JSON.stringify({ code: 'service_unavailable' }), { status: 503 })) as typeof fetch

    try {
      await renderInbox()
      open('Invoice for November')
      const toggle = await screen.findByTestId('patient-classified-toggle')
      fireEvent.click(toggle)

      const alert = await screen.findByRole('alert')
      expect(alert.textContent).toContain('Could not update Patient / Classified status.')
      expect(toggle.getAttribute('aria-pressed')).toBe('false')
      expect(screen.queryByTestId('phi-owner-banner-mail-1')).toBeNull()

      // Case 2: network rejection
      globalThis.fetch = (async () => {
        throw new Error('network down')
      }) as typeof fetch
      fireEvent.click(toggle)
      expect(await screen.findByRole('alert')).toBeTruthy()
      expect(toggle.getAttribute('aria-pressed')).toBe('false')
      expect(screen.queryByTestId('phi-owner-banner-mail-1')).toBeNull()
    } finally {
      globalThis.fetch = origFetch
    }
  })

  it('dispatches nambox:unauthorized on 401 from POST /api/v1/patient/:id/toggle (Major #3)', async () => {
    const origFetch = globalThis.fetch
    let unauthorizedEvents = 0
    const onUnauthorized = () => { unauthorizedEvents += 1 }
    window.addEventListener('nambox:unauthorized', onUnauthorized)
    globalThis.fetch = (async () => new Response(JSON.stringify({ code: 'unauthorized' }), { status: 401 })) as typeof fetch

    try {
      await renderInbox()
      open('Invoice for November')
      const toggle = await screen.findByTestId('patient-classified-toggle')
      fireEvent.click(toggle)
      await screen.findByRole('alert')
      expect(unauthorizedEvents).toBe(1)
      expect(toggle.getAttribute('aria-pressed')).toBe('false')
    } finally {
      window.removeEventListener('nambox:unauthorized', onUnauthorized)
      globalThis.fetch = origFetch
    }
  })

  it('fails closed on mail.save_draft when no verified send-as identity is configured and never emits hardcoded @example.test (Critical #1)', async () => {
    const origFetch = globalThis.fetch
    const savedDraftParams: unknown[] = []
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : input.toString()
      if (url.includes('/api/v1/workflows/send-as')) {
        return new Response(JSON.stringify({ identities: [] }), { status: 200, headers: { 'content-type': 'application/json' } })
      }
      return new Response('{}', { status: 404 })
    }) as typeof fetch

    try {
      await renderInbox(undefined, {
        wrap: (api) => new Proxy(api, {
          get(target, prop, receiver) {
            if (prop === 'createActionProposal') {
              return async (...args: unknown[]) => {
                if (args[0] === 'mail.save_draft') savedDraftParams.push(args[1])
                return (target.createActionProposal as (...a: unknown[]) => Promise<unknown>)(...args)
              }
            }
            const v = Reflect.get(target, prop, receiver)
            return typeof v === 'function' ? v.bind(target) : v
          },
        }),
      })
      open('Invoice for November')
      fireEvent.click(await screen.findByTestId('followup-draft'))
      fireEvent.change(screen.getByLabelText('Reply draft'), { target: { value: 'Thanks, received.' } })
      fireEvent.click(screen.getByTestId('do-it-btn'))

      const retryBanner = await screen.findByTestId('partial-failure-retry')
      expect(retryBanner.textContent).toContain('verified send-as')
      expect(savedDraftParams).toHaveLength(0)
    } finally {
      globalThis.fetch = origFetch
    }
  })

  it('does NOT send erase_content:true when committing retention=Full mail with disposition=Bin (Major #2)', async () => {
    const { vi } = await import('vitest')
    const trashParams: Array<Record<string, unknown>> = []
    await renderInbox(undefined, {
      wrap: (api) => new Proxy(api, {
        get(target, prop, receiver) {
          if (prop === 'createActionProposal') {
            return async (...args: unknown[]) => {
              if (args[0] === 'mail.trash') trashParams.push(args[1] as Record<string, unknown>)
              return (target.createActionProposal as (...a: unknown[]) => Promise<unknown>)(...args)
            }
          }
          const v = Reflect.get(target, prop, receiver)
          return typeof v === 'function' ? v.bind(target) : v
        },
      }),
    })

    open('Invoice for November')
    const center = await screen.findByTestId('proposal-command-center')
    fireEvent.click(within(center).getByRole('radio', { name: 'Full mail' }))
    fireEvent.click(within(center).getByRole('radio', { name: 'Bin' }))

    vi.useFakeTimers()
    try {
      fireEvent.click(within(center).getByTestId('do-it-btn'))
      await Promise.resolve()
      vi.advanceTimersByTime(5000)
      await Promise.resolve()
      await Promise.resolve()
      expect(trashParams).toHaveLength(1)
      expect(trashParams[0]?.erase_content).toBeUndefined()
    } finally {
      vi.useRealTimers()
    }
  })

  it('creates a new sender-only rule instead of overwriting an existing sender+subject_has rule', async () => {
    const editedRules: unknown[] = []
    const createdRules: unknown[] = []
    await renderInbox(undefined, {
      wrap: (api) => new Proxy(api, {
        get(target, prop, receiver) {
          if (prop === 'listRules') {
            return async () => [{
              id: 'rule-scoped-1',
              name: 'Only invoices from billing',
              source: 'owner' as const,
              enabled: true,
              when: { sender: 'billing@vendor.example.test', subject_has: 'Quarterly' },
              then: { add_tags: ['accounts'], action: 'archive' as const },
              created_at: '2026-12-20T00:00:00Z',
            }]
          }
          if (prop === 'editRule') {
            return async (...args: unknown[]) => {
              editedRules.push(args)
              return (target.editRule as (...a: unknown[]) => Promise<unknown>)(...args)
            }
          }
          if (prop === 'createRule') {
            return async (...args: unknown[]) => {
              createdRules.push(args[0])
              return (target.createRule as (...a: unknown[]) => Promise<unknown>)(...args)
            }
          }
          const v = Reflect.get(target, prop, receiver)
          return typeof v === 'function' ? v.bind(target) : v
        },
      }),
    })

    open('Invoice for November')
    const center = await screen.findByTestId('proposal-command-center')
    // Keep disposition + learnRule checkbox (already checked by default)
    fireEvent.click(within(center).getByRole('radio', { name: 'Keep' }))
    fireEvent.click(within(center).getByTestId('do-it-btn'))

    await screen.findByTestId('proposal-command-center')
    // Wait a microtask for async upsertLearnedRule
    await new Promise((r) => setTimeout(r, 20))
    expect(editedRules).toHaveLength(0)
    expect(createdRules).toHaveLength(1)
    expect((createdRules[0] as { when?: { sender?: string } })?.when?.sender).toBe('billing@vendor.example.test')
  })
})

