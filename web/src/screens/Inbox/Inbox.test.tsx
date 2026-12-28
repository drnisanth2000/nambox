// @vitest-environment jsdom
// E2 acceptance: views by tag, one mail in several views, a suggestion card with its source,
// and the side-by-side display that stays hidden on the blind tenth until the owner decides.
import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { fixedClock } from '../../api/clock'
import { StandInApi } from '../../api/standin/StandInApi'
import { ApiProvider } from '../../app/ApiContext'
import type { NamBoxApi, RecordView } from '../../api/contract'
import { Inbox, loadCapturedNotes, loadMail } from './Inbox'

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

  it('omits the duplicate Refresh button from the Inbox header (global top bar owns Refresh, #2)', async () => {
    await renderInbox()
    expect(screen.queryByRole('button', { name: 'Refresh' })).toBeNull()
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

  it('1-click Delete (Ignore & Bin) shows 5s Undo toast and Undo restores the mail', async () => {
    await renderInbox()
    open('Invoice for November')
    const ignoreBinBtn = await screen.findByTestId('prime-action-delete')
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
      fireEvent.click(screen.getByTestId('categorisation-toggle'))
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
      await vi.waitFor(() => {
        expect(screen.getByTestId('patient-classified-toggle').getAttribute('aria-pressed')).toBe('false')
      })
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
    const ignoreBinBtn = await screen.findByTestId('prime-action-delete')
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

describe('Inbox Staging QA (#1, #2, #11, #14, #15)', () => {
  it('optimistically removes actioned email on Do it!, shows honest destination notice, advances selection, and excludes server-triaged emails (#1)', async () => {
    await renderInbox(undefined, {
      wrap: (api) => new Proxy(api, {
        get(target, prop, receiver) {
          if (prop === 'queryRecords') {
            return async (q: Parameters<NamBoxApi['queryRecords']>[0]) => {
              const page = await target.queryRecords(q)
              if (q.kinds[0] !== 'mail') return page
              return {
                ...page,
                rows: [
                  ...page.rows,
                  {
                    ...page.rows[0]!,
                    id: 'mail-already-triaged',
                    current: {
                      ...page.rows[0]!.current,
                      id: 'ver-already-triaged',
                      fields: {
                        ...page.rows[0]!.current.fields,
                        title: 'Already Triaged Mail',
                        inbox_state: 'triaged',
                      },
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

    // Server-side triaged mail is excluded from Inbox
    expect(screen.queryByText('Already Triaged Mail')).toBeNull()

    // Click Do it! with Keep disposition -> optimistically removed & notice says Saved to MyBox
    open('Invoice for November')
    const center = await screen.findByTestId('proposal-command-center')
    fireEvent.click(within(center).getByRole('radio', { name: 'Keep' }))
    fireEvent.click(within(center).getByTestId('do-it-btn'))

    expect(await screen.findByTestId('inbox-action-status')).toBeTruthy()
    expect(screen.getByTestId('inbox-action-status').textContent).toContain('Saved to MyBox')
    expect(screen.queryByTestId('inbox-row-mail-1')).toBeNull()
  })

  it('opens the Action Panel in a slide-up bottom sheet drawer on phone viewport (<=1023px) and closes on Close button, backdrop, and Escape (#2)', async () => {
    const origMatchMedia = window.matchMedia
    window.matchMedia = ((query: string) => ({
      matches: query.includes('max-width: 1023px'),
      media: query,
      onchange: null,
      addEventListener: () => {},
      removeEventListener: () => {},
      addListener: () => {},
      removeListener: () => {},
      dispatchEvent: () => false,
    })) as typeof window.matchMedia

    try {
      await renderInbox()
      expect(screen.queryByTestId('mobile-action-drawer')).toBeNull()

      // Tap row -> mobile bottom sheet opens with ProposalCommandCenter
      open('Invoice for November')
      const drawer = await screen.findByTestId('mobile-action-drawer')
      expect(within(drawer).getByTestId('proposal-command-center')).toBeTruthy()

      // CodeRabbit Major #3: Type a draft remark, close drawer, reopen same row -> draft is preserved!
      fireEvent.click(within(drawer).getByTestId('categorisation-toggle'))
      fireEvent.change(within(drawer).getByLabelText('Internal Remark'), { target: { value: 'Mobile draft note' } })

      // Close button closes drawer
      fireEvent.click(screen.getByTestId('mobile-drawer-close'))
      expect(screen.queryByTestId('mobile-action-drawer')).toBeNull()

      // Reopen and verify draft preserved, then close with Escape
      open('Invoice for November')
      const reopenedDrawer = await screen.findByTestId('mobile-action-drawer')
      expect((within(reopenedDrawer).getByLabelText('Internal Remark') as HTMLTextAreaElement).value).toBe('Mobile draft note')
      fireEvent.keyDown(window, { key: 'Escape' })
      expect(screen.queryByTestId('mobile-action-drawer')).toBeNull()

      // Reopen and close via backdrop click
      open('Invoice for November')
      expect(await screen.findByTestId('mobile-action-drawer')).toBeTruthy()
      fireEvent.click(screen.getByTestId('mobile-action-backdrop'))
      expect(screen.queryByTestId('mobile-action-drawer')).toBeNull()
    } finally {
      window.matchMedia = origMatchMedia
    }
  })

  it('integrates untriaged Quick Capture rows directly inside Inbox with colored Quick Capture / Email pills and opens Action Panel on click (#11, #14)', async () => {
    const editedCalls: unknown[] = []
    await renderInbox(undefined, {
      wrap: (api) => new Proxy(api, {
        get(target, prop, receiver) {
          if (prop === 'queryRecords') {
            return async (q: Parameters<NamBoxApi['queryRecords']>[0]) => {
              if (q.kinds[0] === 'note') {
                return {
                  rows: [
                    {
                      id: 'cap-qa-1',
                      kind: 'note',
                      current: {
                        id: 'ver-cap-1',
                        record_id: 'cap-qa-1',
                        seq: 1,
                        parent_version_id: null,
                        fields: {
                          title: 'Call Apex Lab about report',
                          record_kind: 'capture',
                          source_channel: 'web_modal',
                          inbox_state: 'triage',
                          workspace_tags: ['Clinic'],
                        },
                        body: 'Confirm synthetic calibration report delivery time.',
                        trashed: false,
                        content_hash: 'c'.repeat(64),
                        created_at: '2026-12-14T10:30:00Z',
                        created_by: 'owner',
                        source: 'create' as const,
                      },
                    },
                  ],
                  next_cursor: null,
                }
              }
              const page = await target.queryRecords(q)
              return {
                ...page,
                rows: page.rows.map((r) => (r.id !== 'mail-1' ? r : {
                  ...r,
                  current: {
                    ...r.current,
                    body: 'Synthetic monthly invoice details enclosed.',
                    fields: { ...r.current.fields, has_pdf: true },
                  },
                })),
              }
            }
          }
          if (prop === 'editRecord') {
            return async (...args: unknown[]) => {
              editedCalls.push(args)
              return {
                id: 'ver-cap-2',
                record_id: 'cap-qa-1',
                seq: 2,
                parent_version_id: 'ver-cap-1',
                fields: { inbox_state: 'triaged' },
                body: '',
                trashed: false,
                content_hash: 'd'.repeat(64),
                created_at: '2026-12-14T10:35:00Z',
                created_by: 'owner',
                source: 'owner_edit' as const,
              }
            }
          }
          const v = Reflect.get(target, prop, receiver)
          return typeof v === 'function' ? v.bind(target) : v
        },
      }),
    })

    // No separate Quick Captures banner above Inbox
    expect(screen.queryByTestId('inbox-captures-section')).toBeNull()

    // Quick Capture renders inside Inbox list with Quick Capture pill; regular email stays clean without redundant Email pill
    expect(await screen.findByTestId('inbox-row-cap-qa-1')).toBeTruthy()
    expect(screen.getByTestId('source-pill-cap-qa-1').textContent).toBe('Quick Capture')
    expect(screen.queryByTestId('source-pill-mail-1')).toBeNull()
    expect(screen.getByTestId('row-snippet-mail-1').textContent).toContain('Synthetic monthly invoice details enclosed.')
    expect(screen.getByTestId('row-attachment-mail-1')).toBeTruthy()
    expect(screen.getByTestId('row-time-mail-1').textContent).toMatch(/AM|PM/i)
    expect(screen.getByTestId('row-time-mail-1').textContent).not.toMatch(/UTC|T09:00:00Z/)

    // Clicking Quick Capture row opens the Action Panel and Do it! triages and removes it
    open('Call Apex Lab about report')
    const center = await screen.findByTestId('proposal-command-center')
    fireEvent.click(within(center).getByRole('radio', { name: 'Keep' }))
    fireEvent.click(within(center).getByTestId('do-it-btn'))

    expect(await screen.findByTestId('inbox-action-status')).toBeTruthy()
    expect(screen.getByTestId('inbox-action-status').textContent).toContain('Saved to MyBox')
    expect(screen.queryByTestId('inbox-row-cap-qa-1')).toBeNull()
    expect(editedCalls).toHaveLength(1)
  })

  it('paginates Inbox at 100 items per page with Previous/Next controls and range indicator (#15)', async () => {
    const api = await StandInApi.create({ clock: fixedClock('2026-12-14T09:00:00Z') })
    const basePage = await api.queryRecords({ kinds: ['mail'], limit: 100, cursor: null })
    const template = basePage.rows[0]!
    const manyRows: RecordView[] = Array.from({ length: 125 }, (_, i) => ({
      ...template,
      id: `mail-pg-${i + 1}`,
      current: {
        ...template.current,
        id: `ver-pg-${i + 1}`,
        record_id: `mail-pg-${i + 1}`,
        fields: {
          ...template.current.fields,
          title: `Synthetic Mail #${i + 1}`,
          workspace_tags: i < 10 ? ['Company'] : ['Personal'],
        },
      },
    }))

    const wrapped = new Proxy(api, {
      get(target, prop, receiver) {
        if (prop === 'queryRecords') {
          return async (q: Parameters<NamBoxApi['queryRecords']>[0]) => {
            if (q.kinds[0] !== 'mail') return { rows: [], next_cursor: null }
            return { rows: manyRows, next_cursor: null }
          }
        }
        const v = Reflect.get(target, prop, receiver)
        return typeof v === 'function' ? v.bind(target) : v
      },
    })

    render(<ApiProvider api={wrapped}><Inbox /></ApiProvider>)
    await screen.findByText('Synthetic Mail #1')

    expect(screen.getByTestId('inbox-pagination-range').textContent).toBe('Showing 1–100 of 125')
    expect(screen.queryByText('Synthetic Mail #101')).toBeNull()
    expect((screen.getByTestId('inbox-page-prev') as HTMLButtonElement).disabled).toBe(true)
    expect((screen.getByTestId('inbox-page-next') as HTMLButtonElement).disabled).toBe(false)

    fireEvent.click(screen.getByTestId('inbox-page-next'))
    expect(await screen.findByText('Synthetic Mail #101')).toBeTruthy()
    expect(screen.getByTestId('inbox-pagination-range').textContent).toBe('Showing 101–125 of 125')
    expect(screen.queryByText('Synthetic Mail #1')).toBeNull()
    expect((screen.getByTestId('inbox-page-next') as HTMLButtonElement).disabled).toBe(true)

    // Switching workspace view resets pagination to page 1
    view('Company')
    expect(await screen.findByText('Synthetic Mail #1')).toBeTruthy()
    expect(screen.getByTestId('inbox-pagination-range').textContent).toBe('Showing 1–10 of 10')
  })

  it('masks held and un-decrypted PHI records, suppresses attachments/FilingPicker/pdf.file, and keeps 3-engine proposals not_run (Critical #1)', async () => {
    const origFetch = globalThis.fetch
    // Fail /api/v1/patient/:id/view so PHI record remains un-decrypted
    globalThis.fetch = (async () => new Response('{}', { status: 503 })) as typeof fetch
    const pdfProposals: unknown[] = []
    try {
      await renderInbox(undefined, {
        wrap: (api) => new Proxy(api, {
          get(target, prop, receiver) {
            if (prop === 'queryRecords') {
              return async (q: Parameters<NamBoxApi['queryRecords']>[0]) => {
                const page = await target.queryRecords(q)
                if (q.kinds[0] !== 'mail') return page
                return {
                  ...page,
                  rows: page.rows.map((r) => {
                    if (r.id === 'mail-2') {
                      return {
                        ...r,
                        current: {
                          ...r.current,
                          body: 'Raw held body must never leak',
                          fields: {
                            ...r.current.fields,
                            title: 'Raw Held Subject',
                            sender: 'raw-held@clinic.example.test',
                            held: 'possible_phi',
                            attachments: [{ name: 'held-lab.pdf', mime: 'application/pdf', size_bytes: 12000, sha256: 'a'.repeat(64) }],
                          },
                        },
                      }
                    }
                    if (r.id === 'mail-3') {
                      return {
                        ...r,
                        current: {
                          ...r.current,
                          body: 'Raw encrypted PHI body must never leak',
                          fields: {
                            ...r.current.fields,
                            title: 'Raw PHI Subject',
                            sender: 'raw-phi@clinic.example.test',
                            sensitivity: 'phi',
                            attachments: [{ name: 'phi-chart.pdf', mime: 'application/pdf', size_bytes: 18000, sha256: 'b'.repeat(64) }],
                          },
                        },
                      }
                    }
                    return r
                  }),
                }
              }
            }
            if (prop === 'createActionProposal') {
              return async (...args: unknown[]) => {
                if (args[0] === 'pdf.file') pdfProposals.push(args[1])
                return (target.createActionProposal as (...a: unknown[]) => Promise<unknown>)(...args)
              }
            }
            const v = Reflect.get(target, prop, receiver)
            return typeof v === 'function' ? v.bind(target) : v
          },
        }),
      })

      // Held record masked in list
      const heldRow = screen.getByTestId('inbox-row-mail-2')
      expect(heldRow.textContent).toContain('Held: possible patient mail')
      expect(heldRow.textContent).not.toContain('Raw Held Subject')
      expect(heldRow.textContent).not.toContain('raw-held@clinic.example.test')
      expect(screen.queryByTestId('row-attachment-mail-2')).toBeNull()

      // Un-decrypted PHI record masked in list
      const phiRow = screen.getByTestId('inbox-row-mail-3')
      expect(phiRow.textContent).toContain('Patient / Classified (encrypted)')
      expect(phiRow.textContent).not.toContain('Raw PHI Subject')
      expect(phiRow.textContent).not.toContain('raw-phi@clinic.example.test')
      expect(screen.queryByTestId('row-attachment-mail-3')).toBeNull()

      // Open un-decrypted PHI record -> FilingPicker suppressed, all 3 engines not_run, pdf.file never invoked on Do it!
      open('Patient / Classified (encrypted)')
      const center = await screen.findByTestId('proposal-command-center')
      expect(within(center).getByTestId('masked-attachments-notice')).toBeTruthy()
      expect(within(center).queryByTestId('filing-target-box')).toBeNull()
      expect((within(center).getByTestId('engine-proposal-ai') as HTMLButtonElement).disabled).toBe(true)
      expect((within(center).getByTestId('engine-proposal-ml') as HTMLButtonElement).disabled).toBe(true)
      expect((within(center).getByTestId('engine-proposal-rules') as HTMLButtonElement).disabled).toBe(true)

      fireEvent.click(within(center).getByRole('radio', { name: 'Keep' }))
      fireEvent.click(within(center).getByTestId('do-it-btn'))
      await new Promise((r) => setTimeout(r, 20))
      expect(pdfProposals).toHaveLength(0)
    } finally {
      globalThis.fetch = origFetch
    }
  })

  it('syncs Step 2 FilingPicker target/category/entity live and forwards them to pdf.file proposal (Major #2)', async () => {
    const pdfParams: Array<Record<string, unknown>> = []
    await renderInbox(undefined, {
      wrap: (api) => new Proxy(api, {
        get(target, prop, receiver) {
          if (prop === 'queryRecords') {
            return async (q: Parameters<NamBoxApi['queryRecords']>[0]) => {
              const page = await target.queryRecords(q)
              if (q.kinds[0] !== 'mail') return page
              return {
                ...page,
                rows: page.rows.map((r) => (r.id !== 'mail-1' ? r : {
                  ...r,
                  current: {
                    ...r.current,
                    fields: {
                      ...r.current.fields,
                      attachments: [
                        { name: 'statement.pdf', mime: 'application/pdf', size_bytes: 32000, sha256: 'e'.repeat(64) },
                      ],
                    },
                  },
                })),
              }
            }
          }
          if (prop === 'createActionProposal') {
            return async (...args: unknown[]) => {
              if (args[0] === 'pdf.file') pdfParams.push(args[1] as Record<string, unknown>)
              return (target.createActionProposal as (...a: unknown[]) => Promise<unknown>)(...args)
            }
          }
          const v = Reflect.get(target, prop, receiver)
          return typeof v === 'function' ? v.bind(target) : v
        },
      }),
    })

    open('Invoice for November')
    fireEvent.click(await screen.findByTestId('edit-filing-path-btn'))
    const filingBox = await screen.findByTestId('filing-target-box')
    expect(within(filingBox).getByRole('button', { name: 'Apply to filing draft' })).toBeTruthy()

    // Change target to Google Drive, category to Bank Statements, and entity to Horizon
    fireEvent.click(within(filingBox).getByRole('button', { name: 'Google Drive' }))
    fireEvent.change(within(filingBox).getByLabelText('Category'), { target: { value: 'Bank Statements' } })
    fireEvent.change(within(filingBox).getByLabelText('Entity / main word'), { target: { value: 'Horizon' } })

    const center = screen.getByTestId('proposal-command-center')
    fireEvent.click(within(center).getByRole('radio', { name: 'Keep' }))
    fireEvent.click(within(center).getByTestId('do-it-btn'))

    await screen.findByTestId('inbox-action-status')
    expect(pdfParams).toHaveLength(1)
    expect(pdfParams[0]?.target).toBe('gdrive')
    expect(pdfParams[0]?.category).toBe('Bank Statements')
    expect(pdfParams[0]?.fy_folder).toBe('FY2026-27')
    expect(String(pdfParams[0]?.file_name ?? '')).toContain('Horizon')
  })

  it('keeps notices honest on Undo, failed delayed Archive, and failed learnAfter rollback (Major #3)', async () => {
    const { vi } = await import('vitest')
    let failArchive = true
    let failRule = true
    await renderInbox(undefined, {
      wrap: (api) => new Proxy(api, {
        get(target, prop, receiver) {
          if (prop === 'createActionProposal') {
            return async (...args: unknown[]) => {
              if (args[0] === 'mail.archive' && failArchive) {
                throw new Error('Archive backend unavailable')
              }
              return (target.createActionProposal as (...a: unknown[]) => Promise<unknown>)(...args)
            }
          }
          if (prop === 'createRule' || prop === 'editRule') {
            return async (...args: unknown[]) => {
              if (failRule) throw new Error('Rule store unavailable')
              return (target[prop] as (...a: unknown[]) => Promise<unknown>)(...args)
            }
          }
          const v = Reflect.get(target, prop, receiver)
          return typeof v === 'function' ? v.bind(target) : v
        },
      }),
    })

    // 1. Failed learnAfter() on Keep: mail stays selected & visible, error shown, no success notice
    open('Invoice for November')
    const center = await screen.findByTestId('proposal-command-center')
    fireEvent.click(within(center).getByRole('radio', { name: 'Keep' }))
    fireEvent.click(within(center).getByTestId('do-it-btn'))

    const errAlert = await screen.findByRole('alert')
    expect(errAlert.textContent).toContain('Rule store unavailable')
    expect(screen.queryByTestId('inbox-action-status')).toBeNull()
    expect(screen.getByTestId('inbox-row-mail-1')).toBeTruthy()

    // 2. Archive failure after 5s undo window: no premature "Moved to Archive" notice, error shown on settle
    failRule = false
    vi.useFakeTimers()
    try {
      fireEvent.click(within(center).getByRole('radio', { name: 'Archive' }))
      fireEvent.click(within(center).getByTestId('do-it-btn'))
      expect(screen.queryByTestId('inbox-action-status')).toBeNull()
      vi.advanceTimersByTime(5000)
    } finally {
      vi.useRealTimers()
    }
    const archiveErr = await screen.findByRole('alert')
    expect(screen.queryByTestId('inbox-action-status')).toBeNull()
    expect(archiveErr.textContent).toContain('Archive backend unavailable')
  })

  it('ignores Escape on mobile drawer while nested Delete forever modal is open (Major #6)', async () => {
    const origMatchMedia = window.matchMedia
    window.matchMedia = ((query: string) => ({
      matches: query.includes('max-width: 1023px'),
      media: query,
      onchange: null,
      addEventListener: () => {},
      removeEventListener: () => {},
      addListener: () => {},
      removeListener: () => {},
      dispatchEvent: () => false,
    })) as typeof window.matchMedia

    try {
      await renderInbox()
      open('Invoice for November')
      const drawer = await screen.findByTestId('mobile-action-drawer')
      fireEvent.click(within(drawer).getByTestId('do-it-menu-btn'))
      fireEvent.click(within(drawer).getByTestId('delete-forever-menu-item'))
      expect(screen.getByTestId('delete-forever-modal')).toBeTruthy()

      // Escape while nested modal is open must NOT close the underlying mobile drawer
      fireEvent.keyDown(window, { key: 'Escape' })
      expect(screen.getByTestId('mobile-action-drawer')).toBeTruthy()
    } finally {
      window.matchMedia = origMatchMedia
    }
  })

  it('paginates loadCapturedNotes across cursors and triages Quick Captures via editRecord on Ignore & Bin (Major #7)', async () => {
    // 1. Cursor pagination check
    const fakeApi = {
      queryRecords: async (q: { cursor?: string | null }) => {
        if (!q.cursor) {
          return {
            rows: [{
              id: 'cap-p1',
              kind: 'note',
              current: {
                id: 'v1', record_id: 'cap-p1', seq: 1, parent_version_id: null,
                fields: { record_kind: 'capture', inbox_state: 'triage', title: 'Page 1 capture' },
                body: '', trashed: false, content_hash: '1'.repeat(64),
                created_at: '2026-12-14T09:00:00Z', created_by: 'owner', source: 'create' as const,
              },
            }],
            next_cursor: 'page-2',
          }
        }
        return {
          rows: [{
            id: 'cap-p2',
            kind: 'note',
            current: {
              id: 'v2', record_id: 'cap-p2', seq: 1, parent_version_id: null,
              fields: { record_kind: 'capture', inbox_state: 'triage', title: 'Page 2 capture' },
              body: '', trashed: false, content_hash: '2'.repeat(64),
              created_at: '2026-12-14T09:05:00Z', created_by: 'owner', source: 'create' as const,
            },
          }],
          next_cursor: null,
        }
      },
    } as unknown as NamBoxApi
    const loaded = await loadCapturedNotes(fakeApi)
    expect(loaded.map((r) => r.id)).toEqual(['cap-p1', 'cap-p2'])

    // 2. Ignore & Bin on a Quick Capture uses editRecord (NOT mail.trash action proposal)
    const { vi } = await import('vitest')
    const mailTrashCalls: unknown[] = []
    const editCalls: unknown[] = []
    await renderInbox(undefined, {
      wrap: (api) => new Proxy(api, {
        get(target, prop, receiver) {
          if (prop === 'queryRecords') {
            return async (q: Parameters<NamBoxApi['queryRecords']>[0]) => {
              if (q.kinds[0] === 'note') {
                return {
                  rows: [{
                    id: 'cap-bin-1',
                    kind: 'note',
                    current: {
                      id: 'v-cap-bin-1', record_id: 'cap-bin-1', seq: 1, parent_version_id: null,
                      fields: { record_kind: 'capture', inbox_state: 'triage', title: 'Discardable Note' },
                      body: 'Temporary note', trashed: false, content_hash: 'f'.repeat(64),
                      created_at: '2026-12-14T10:00:00Z', created_by: 'owner', source: 'create' as const,
                    },
                  }],
                  next_cursor: null,
                }
              }
              return target.queryRecords(q)
            }
          }
          if (prop === 'createActionProposal') {
            return async (...args: unknown[]) => {
              if (args[0] === 'mail.trash') mailTrashCalls.push(args)
              return (target.createActionProposal as (...a: unknown[]) => Promise<unknown>)(...args)
            }
          }
          if (prop === 'editRecord') {
            return async (...args: unknown[]) => {
              editCalls.push(args)
              return {
                id: 'v-cap-bin-2', record_id: 'cap-bin-1', seq: 2, parent_version_id: 'v-cap-bin-1',
                fields: { inbox_state: 'triaged' }, body: '', trashed: true, content_hash: '9'.repeat(64),
                created_at: '2026-12-14T10:01:00Z', created_by: 'owner', source: 'owner_edit' as const,
              }
            }
          }
          const v = Reflect.get(target, prop, receiver)
          return typeof v === 'function' ? v.bind(target) : v
        },
      }),
    })

    open('Discardable Note')
    const ignoreBtn = await screen.findByTestId('prime-action-delete')
    vi.useFakeTimers()
    try {
      fireEvent.click(ignoreBtn)
      vi.advanceTimersByTime(5000)
      await Promise.resolve()
      await Promise.resolve()
      expect(mailTrashCalls).toHaveLength(0)
      expect(editCalls).toHaveLength(1)
    } finally {
      vi.useRealTimers()
    }
  })

  it('preserves per-attachment filenames for multi-PDF emails and keeps no-op Keep emails visible in Inbox (Qodo #3, #4)', async () => {
    const pdfParams: Array<Record<string, unknown>> = []
    await renderInbox(undefined, {
      wrap: (api) => new Proxy(api, {
        get(target, prop, receiver) {
          if (prop === 'queryRecords') {
            return async (q: Parameters<NamBoxApi['queryRecords']>[0]) => {
              const page = await target.queryRecords(q)
              if (q.kinds[0] !== 'mail') return page
              return {
                ...page,
                rows: page.rows.map((r) => (r.id !== 'mail-1' ? r : {
                  ...r,
                  current: {
                    ...r.current,
                    fields: {
                      ...r.current.fields,
                      attachments: [
                        { name: 'first-invoice.pdf', mime: 'application/pdf', size_bytes: 12000, sha256: '1'.repeat(64) },
                        { name: 'second-receipt.pdf', mime: 'application/pdf', size_bytes: 14000, sha256: '2'.repeat(64) },
                      ],
                    },
                  },
                })),
              }
            }
          }
          if (prop === 'createActionProposal') {
            return async (...args: unknown[]) => {
              if (args[0] === 'pdf.file') pdfParams.push(args[1] as Record<string, unknown>)
              return (target.createActionProposal as (...a: unknown[]) => Promise<unknown>)(...args)
            }
          }
          const v = Reflect.get(target, prop, receiver)
          return typeof v === 'function' ? v.bind(target) : v
        },
      }),
    })

    // Qodo #3: Multi-PDF email does NOT overwrite both filenames with one shared FilingPicker name
    open('Invoice for November')
    const center = await screen.findByTestId('proposal-command-center')
    fireEvent.click(within(center).getByRole('radio', { name: 'Keep' }))
    fireEvent.click(within(center).getByTestId('do-it-btn'))
    await screen.findByTestId('inbox-action-status')
    expect(pdfParams).toHaveLength(2)
    expect(pdfParams[0]?.file_name).toBe('first-invoice.pdf')
    expect(pdfParams[1]?.file_name).toBe('second-receipt.pdf')

    // Qodo #4: No-op Keep (Learn unchecked, zero edits) shows "Kept in Inbox" and leaves mail visible
    open('Timetable change')
    const center2 = await screen.findByTestId('proposal-command-center')
    fireEvent.click(within(center2).getByRole('radio', { name: 'Keep' }))
    const learnCb = within(center2).getByLabelText('Learn') as HTMLInputElement
    if (learnCb.checked) fireEvent.click(learnCb)
    fireEvent.click(within(center2).getByTestId('do-it-btn'))

    expect((await screen.findByTestId('inbox-action-status')).textContent).toBe('Kept in Inbox')
    expect(screen.getByTestId('inbox-row-mail-2')).toBeTruthy()
  })

  it('R12/R13: persists right panel resize/collapse, filters by triage tabs & priority pills, and expands inline email accordion', async () => {
    window.localStorage.clear()
    await renderInbox()

    // R12: 3 unclipped triage tabs + priority pills
    expect(screen.getByTestId('triage-tab-needs-you')).toBeTruthy()
    expect(screen.getByTestId('triage-tab-ready')).toBeTruthy()
    expect(screen.getByTestId('triage-tab-promotions')).toBeTruthy()
    expect(screen.getByTestId('priority-pill-high')).toBeTruthy()

    // Filter to High priority ("Invoice for November" matches high-priority invoice keyword)
    fireEvent.click(screen.getByTestId('priority-pill-high'))
    expect(screen.getByText('Invoice for November')).toBeTruthy()
    fireEvent.click(screen.getByTestId('priority-pill-all'))

    // R13: Clicking row expands inline vertical accordion alongside right panel
    open('Invoice for November')
    const accordion = await screen.findByTestId('accordion-body-mail-1')
    expect(accordion).toBeTruthy()
    expect(screen.getByTestId('inbox-right-panel')).toBeTruthy()

    // R12: Drag splitter & collapse right panel persist to localStorage (default 560 + 60 = 620)
    const splitter = screen.getByTestId('inbox-splitter')
    fireEvent.mouseDown(splitter, { clientX: 800 })
    fireEvent.mouseMove(window, { clientX: 740 })
    fireEvent.mouseUp(window)
    expect(window.localStorage.getItem('nambox.ui.rightPanelWidth')).toBe('620')

    fireEvent.click(screen.getByTestId('inbox-panel-toggle'))
    expect(window.localStorage.getItem('nambox.ui.rightPanelCollapsed')).toBe('true')

    // MAJOR-4: Preserve ?label= query param when switching between Promotions and Needs you
    const { act } = await import('@testing-library/react')
    act(() => {
      window.history.replaceState({}, '', '/inbox?label=Bills')
      window.dispatchEvent(new PopStateEvent('popstate'))
    })
    fireEvent.click(screen.getByTestId('triage-tab-promotions'))
    expect(window.location.search).toContain('label=Bills')
    expect(window.location.search).toContain('tab=promotions')
    fireEvent.click(screen.getByTestId('triage-tab-needs-you'))
    expect(window.location.search).toContain('label=Bills')
    expect(window.location.search).not.toContain('tab=promotions')
    window.localStorage.clear()
  })

  it('R3-05: renders active Email Label and NB Label filter chips with Clear controls from URL query params', async () => {
    window.history.replaceState({}, '', '/inbox?email_label=Receipts&nb_label=lbl-needs-reply')
    const api = await StandInApi.create({ clock: fixedClock('2026-12-14T09:00:00Z') })
    render(
      <ApiProvider api={api}>
        <Inbox />
      </ApiProvider>,
    )
    const emailChip = await screen.findByTestId('active-email-label-chip')
    expect(emailChip.textContent).toContain('Email Label: Receipts')
    const nbChip = await screen.findByTestId('active-nb-label-chip')
    expect(nbChip.textContent).toContain('NB Label: lbl-needs-reply')

    fireEvent.click(emailChip)
    expect(window.location.search).not.toContain('email_label=')
    expect(window.location.search).toContain('nb_label=lbl-needs-reply')

    fireEvent.click(screen.getByTestId('active-nb-label-chip'))
    expect(window.location.search).not.toContain('nb_label=')
    expect(await screen.findByText('Invoice for November')).toBeTruthy()
  })

  it('R3-03: shows Retry button on cold mail load error and reloads when clicked', async () => {
    window.history.replaceState({}, '', '/inbox')
    let shouldFail = true
    const api = await StandInApi.create({ clock: fixedClock('2026-12-14T09:00:00Z') })
    const origQuery = api.queryRecords.bind(api)
    api.queryRecords = async (q) => {
      if (shouldFail && q.kinds?.includes('mail')) {
        throw new Error('503 service unavailable')
      }
      return origQuery(q)
    }

    render(
      <ApiProvider api={api}>
        <Inbox />
      </ApiProvider>,
    )
    const coldErr = await screen.findByTestId('inbox-cold-error')
    expect(coldErr.textContent).toContain('The mail could not load.')
    shouldFail = false
    fireEvent.click(within(coldErr).getByRole('button', { name: 'Retry' }))
    expect(await screen.findByText('Invoice for November')).toBeTruthy()
  })

  it('Major #3: forwards availableLabels, availableNbLabels, and availableTags to Card 4 ProposalCommandCenter', async () => {
    window.history.replaceState({}, '', '/inbox')
    const api = await StandInApi.create({ clock: fixedClock('2026-12-14T09:00:00Z') })
    render(
      <ApiProvider api={api}>
        <Inbox
          availableLabels={['VendorReceipts', 'Tax2026']}
          availableNbLabels={[{ key: 'lbl-needs-reply', label: 'Needs reply' }]}
          availableTags={[{ key: 'tag-invoices', label: 'Invoices' }]}
        />
      </ApiProvider>,
    )
    await screen.findByText('Invoice for November')
    open('Invoice for November')
    const center = await screen.findByTestId('proposal-command-center')
    fireEvent.click(within(center).getByTestId('categorisation-toggle'))

    const emailLabelsGroup = within(center).getByRole('group', { name: 'Email Labels' })
    expect(within(emailLabelsGroup).getByRole('button', { name: 'VendorReceipts' })).toBeTruthy()
    expect(within(emailLabelsGroup).getByRole('button', { name: 'Tax2026' })).toBeTruthy()

    // Typing into NB labels & NB Tags chip inputs shows passed canonical suggestions
    const nbLabelsZone = within(center).getByTestId('categorisation-nb-labels')
    const nbInput = within(nbLabelsZone).getByLabelText('NB labels')
    fireEvent.focus(nbInput)
    expect(nbLabelsZone.textContent).toContain('Needs reply')

    const nbTagsZone = within(center).getByTestId('categorisation-nb-tags')
    const tagInput = within(nbTagsZone).getByLabelText('NB Tags')
    fireEvent.focus(tagInput)
    expect(nbTagsZone.textContent).toContain('Invoices')
  })

  it('R3-11: shows honest unscored_inbox badge, triggers async 202 batch runner, updates inline progress via proposals.progress SSE, and handles budget_paused', async () => {
    window.history.replaceState({}, '', '/inbox')
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = typeof input === 'string' ? input : input.toString()
      const method = (init?.method ?? 'GET').toUpperCase()
      if (url === '/api/v1/proposals/unscored-count' && method === 'GET') {
        return new Response(JSON.stringify({ unscored_inbox: 25, total_inbox: 40 }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        })
      }
      if (url === '/api/v1/proposals/run-now' && method === 'POST') {
        const body = JSON.parse(String(init?.body ?? '{}')) as { async?: boolean; limit?: number }
        expect(body.async).toBe(true)
        return new Response(JSON.stringify({ accepted: true, job_id: 'job-r3-1', total: 25, queued: 25 }), {
          status: 202,
          headers: { 'Content-Type': 'application/json' },
        })
      }
      return new Response('{}', { status: 404 })
    })
    try {
      const api = await StandInApi.create({ clock: fixedClock('2026-12-14T09:00:00Z') })
      render(<ApiProvider api={api}><Inbox /></ApiProvider>)
      await screen.findByText('Invoice for November')

      // Honest unscored_inbox badge appears on Run AI proposals button
      const runBtn = await screen.findByTestId('run-proposals-now-btn')
      await waitFor(() => {
        expect(runBtn.textContent).toContain('Run AI proposals (25)')
      })

      // Clicking triggers 202 async batch and shows inline progress indicator
      fireEvent.click(runBtn)
      const indicator = await screen.findByTestId('proposals-progress-indicator')
      expect(indicator.textContent).toContain('Scoring 0 / 25…')

      // Simulated SSE proposals.progress tick updates indicator to Scoring 4 / 25…
      fireEvent(window, new CustomEvent('nambox:proposals-progress', {
        detail: { type: 'proposals.progress', job_id: 'job-r3-1', done: 4, total: 25, status: 'running', at: '2026-12-14T09:00:05Z' },
      }))
      await waitFor(() => {
        expect(screen.getByTestId('proposals-progress-indicator').textContent).toContain('Scoring 4 / 25…')
      })

      // Budget pause event stops progress cleanly with calm notice
      fireEvent(window, new CustomEvent('nambox:proposals-progress', {
        detail: { type: 'proposals.progress', job_id: 'job-r3-1', done: 4, total: 25, status: 'budget_paused', budget_paused: true, at: '2026-12-14T09:00:06Z' },
      }))
      await waitFor(() => {
        expect(screen.queryByTestId('proposals-progress-indicator')).toBeNull()
        expect(screen.getByTestId('inbox-action-status').textContent).toContain('budget limit reached')
      })
    } finally {
      fetchSpy.mockRestore()
    }
  })

  it('R3-11 (Critical #3): fetches live progress and completion from /proposals/unscored-count on strictly content-free proposals.progress SSE event', async () => {
    window.history.replaceState({}, '', '/inbox')
    let serverStatus: { unscored_inbox: number; running: boolean; processed: number; total: number } = {
      unscored_inbox: 12,
      running: false,
      processed: 0,
      total: 12,
    }
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = typeof input === 'string' ? input : input.toString()
      const method = (init?.method ?? 'GET').toUpperCase()
      if (url === '/api/v1/proposals/unscored-count' && method === 'GET') {
        return new Response(JSON.stringify(serverStatus), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        })
      }
      if (url === '/api/v1/proposals/run-now' && method === 'POST') {
        serverStatus = { unscored_inbox: 12, running: true, processed: 0, total: 12 }
        return new Response(JSON.stringify({ accepted: true, job_id: 'job-cf-1', total: 12, queued: 12 }), {
          status: 202,
          headers: { 'Content-Type': 'application/json' },
        })
      }
      return new Response('{}', { status: 404 })
    })
    try {
      const api = await StandInApi.create({ clock: fixedClock('2026-12-14T09:00:00Z') })
      render(<ApiProvider api={api}><Inbox /></ApiProvider>)
      await screen.findByText('Invoice for November')

      const runBtn = await screen.findByTestId('run-proposals-now-btn')
      await waitFor(() => {
        expect(runBtn.textContent).toContain('Run AI proposals (12)')
      })

      fireEvent.click(runBtn)
      expect((await screen.findByTestId('proposals-progress-indicator')).textContent).toContain('Scoring 0 / 12…')

      // Strictly content-free SSE event ({ type, at } only) triggers GET /proposals/unscored-count -> updates to 7 / 12
      serverStatus = { unscored_inbox: 5, running: true, processed: 7, total: 12 }
      fireEvent(window, new CustomEvent('nambox:proposals-progress', {
        detail: { type: 'proposals.progress', at: '2026-12-14T09:00:05Z' },
      }))
      await waitFor(() => {
        expect(screen.getByTestId('proposals-progress-indicator').textContent).toContain('Scoring 7 / 12…')
      })

      // Second content-free SSE event sees running: false -> clears progress indicator & reports completion
      serverStatus = { unscored_inbox: 0, running: false, processed: 12, total: 12 }
      fireEvent(window, new CustomEvent('nambox:proposals-progress', {
        detail: { type: 'proposals.progress', at: '2026-12-14T09:00:10Z' },
      }))
      await waitFor(() => {
        expect(screen.queryByTestId('proposals-progress-indicator')).toBeNull()
        expect(screen.getByTestId('inbox-action-status').textContent).toContain('Scored 12 mail(s)')
      })
    } finally {
      fetchSpy.mockRestore()
    }
  })

  it('R3-22 (Critical #2): edited rule_suggestion with template_id calls recordParserTemplateOverride and skips learnParserTemplate', async () => {
    const parserUrls: string[] = []
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = String(input)
      if (url.includes('/api/v1/parser/templates')) {
        parserUrls.push(url)
        return new Response(
          JSON.stringify({
            template: { id: 'tpl-override-1', status: 'active', consecutive_overrides: 1 },
            demoted: false,
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        )
      }
      return new Response('{}', { status: 404 })
    })

    try {
      await renderInbox(undefined, {
        wrap: (api) => new Proxy(api, {
          get(target, prop, receiver) {
            if (prop === 'queryRecords') {
              return async (q: Parameters<NamBoxApi['queryRecords']>[0]) => {
                const page = await target.queryRecords(q)
                if (q.kinds[0] !== 'mail') return page
                return {
                  ...page,
                  rows: page.rows.map((r) => (r.id !== 'mail-1' ? r : {
                    ...r,
                    current: {
                      ...r.current,
                      fields: {
                        ...r.current.fields,
                        rule_suggestion: JSON.stringify({
                          template_id: 'tpl-override-1',
                          workspaces: ['Company'],
                          disposition: 'archive',
                        }),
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
      const center = await screen.findByTestId('proposal-command-center')
      // Override suggested disposition ('archive') -> 'keep'
      fireEvent.click(within(center).getByRole('radio', { name: 'Keep' }))
      fireEvent.click(within(center).getByTestId('do-it-btn'))

      await waitFor(() => {
        expect(parserUrls).toContain('/api/v1/parser/templates/tpl-override-1/override')
      })
      expect(parserUrls).not.toContain('/api/v1/parser/templates/learn')
    } finally {
      fetchSpy.mockRestore()
    }
  })
})
