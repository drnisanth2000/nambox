import { describe, expect, it, vi } from 'vitest'
import {
  createStory,
  deleteParserTemplate,
  learnParserTemplate,
  linkMailToStory,
  listParserTemplates,
  listStories,
  mergeStories,
  recordParserTemplateOverride,
  suggestStoryForMail,
} from './wave5'

describe('wave5 API client helpers (R3-19, R3-20, R3-22)', () => {
  it('handles Stories endpoints (list, suggest, create, link, merge) and normalizes timeline chronologically', async () => {
    const calls: Array<{ url: string; method: string; body?: unknown }> = []
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input)
      const method = init?.method ?? 'GET'
      const body = typeof init?.body === 'string' ? JSON.parse(init.body) : undefined
      calls.push({ url, method, body })

      if (url.startsWith('/api/v1/stories?q=')) {
        return new Response(
          JSON.stringify({
            items: [
              {
                id: 'story-1',
                title: 'Health Policy Renewal',
                vendor: 'Star Shield',
                reference_no: 'POL-9921',
                summary: 'Renewal quote received and receipt filed.',
                status: 'open',
                filing_folder: 'Personal/FY2026-27/Insurance',
                linked_mails: [
                  {
                    mail_id: 'm-2',
                    subject: 'Payment Receipt POL-9921',
                    sender: 'receipts@starshield.example',
                    timestamp: '2026-12-22T10:30:00Z',
                  },
                  {
                    mail_id: 'm-1',
                    subject: 'Renewal Notice POL-9921',
                    sender: 'renewals@starshield.example',
                    timestamp: '2026-12-20T08:15:00Z',
                  },
                ],
              },
            ],
            total_count: 1,
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        )
      }

      if (url.startsWith('/api/v1/stories/suggest?mail_id=')) {
        return new Response(
          JSON.stringify({
            suggestion: {
              story_id: 'story-1',
              title: 'Health Policy Renewal',
              vendor: 'Star Shield',
              reference_no: 'POL-9921',
              confidence: 0.94,
            },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        )
      }

      if (url === '/api/v1/stories' && method === 'POST') {
        return new Response(
          JSON.stringify({
            story: {
              id: 'story-2',
              title: 'Clinic Fiber Upgrade',
              vendor: 'MetroNet',
              reference_no: 'ORD-441',
              status: 'open',
              linked_mails: [],
            },
          }),
          { status: 201, headers: { 'Content-Type': 'application/json' } },
        )
      }

      if (url === '/api/v1/stories/story-1/link' && method === 'POST') {
        return new Response(
          JSON.stringify({ linked: true }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        )
      }

      if (url === '/api/v1/stories/story-1/merge' && method === 'POST') {
        return new Response(
          JSON.stringify({ merged: true }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        )
      }

      return new Response('{}', { status: 404 })
    })

    const opts = { fetchImpl: fetchMock as unknown as typeof fetch }

    const listed = await listStories('POL-9921', opts)
    expect(listed.total_count).toBe(1)
    expect(listed.items[0]?.id).toBe('story-1')
    expect(listed.items[0]?.linked_mails.map((m) => m.mail_id)).toEqual(['m-1', 'm-2'])

    const suggestion = await suggestStoryForMail('mail-42', opts)
    expect(suggestion?.story_id).toBe('story-1')
    expect(suggestion?.reference_no).toBe('POL-9921')

    const created = await createStory({ title: 'Clinic Fiber Upgrade', vendor: 'MetroNet', reference_no: 'ORD-441' }, opts)
    expect(created.id).toBe('story-2')
    expect(created.vendor).toBe('MetroNet')

    const linked = await linkMailToStory('story-1', { mail_id: 'mail-42', filing_folder: 'Personal/FY2026-27/Insurance' }, opts)
    expect(linked.linked).toBe(true)

    const merged = await mergeStories('story-1', 'story-2', opts)
    expect(merged.merged).toBe(true)
    expect(calls[calls.length - 1]?.body).toEqual({ source_story_id: 'story-2' })
  })

  it('sends Content-Type: application/json and Sec-Fetch-Site: same-origin on ALL non-GET requests including DELETE', async () => {
    const seen: Array<{
      url: string
      method: string
      contentType: string | undefined
      secFetchSite: string | undefined
    }> = []

    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const headers = (init?.headers ?? {}) as Record<string, string>
      seen.push({
        url: String(input),
        method: init?.method ?? 'GET',
        contentType: headers['Content-Type'] ?? headers['content-type'],
        secFetchSite: headers['Sec-Fetch-Site'] ?? headers['sec-fetch-site'],
      })
      if (String(input) === '/api/v1/parser/templates' && (init?.method ?? 'GET') === 'GET') {
        return new Response(
          JSON.stringify({
            items: [
              {
                id: 'tpl-1',
                fingerprint: 'fp-billing-1',
                sender_domain: 'billing.example',
                status: 'active',
                workspace: 'Company',
                disposition: 'archive',
                tags: ['invoice'],
                approved_count: 3,
                override_count: 0,
                consecutive_overrides: 0,
              },
            ],
            total_count: 1,
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        )
      }
      if (String(input) === '/api/v1/stories' && init?.method === 'POST') {
        return new Response(
          JSON.stringify({ id: 'story-9', title: 'Synthetic Saga', status: 'open', linked_mails: [] }),
          { status: 201, headers: { 'Content-Type': 'application/json' } },
        )
      }
      return new Response(
        JSON.stringify({ ok: true, learned: true, recorded: true, deleted: true, linked: true, merged: true }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      )
    })

    const opts = { fetchImpl: fetchMock as unknown as typeof fetch }

    const templates = await listParserTemplates(opts)
    expect(templates.items).toHaveLength(1)
    expect(templates.items[0]?.id).toBe('tpl-1')

    await createStory({ title: 'Synthetic Saga' }, opts)
    await linkMailToStory('story-9', { mail_id: 'mail-1' }, opts)
    await mergeStories('story-9', 'story-8', opts)
    await learnParserTemplate({ mail_id: 'mail-1', workspace: 'Company', disposition: 'archive' }, opts)
    await recordParserTemplateOverride('tpl-1', opts)
    const del = await deleteParserTemplate('tpl-1', opts)
    expect(del.deleted).toBe(true)

    const nonGet = seen.filter((s) => s.method !== 'GET')
    expect(nonGet).toHaveLength(6)
    const deleteCall = nonGet.find((s) => s.method === 'DELETE')
    expect(deleteCall?.url).toBe('/api/v1/parser/templates/tpl-1')
    for (const entry of nonGet) {
      expect(entry.contentType).toBe('application/json')
      expect(entry.secFetchSite).toBe('same-origin')
    }
  })
})
