import { describe, expect, it, vi } from 'vitest'
import {
  createStory,
  deleteParserTemplate,
  detectOverriddenParserTemplateId,
  extractEmbeddedStorySuggestion,
  learnParserTemplate,
  linkMailToStory,
  listParserTemplates,
  listStories,
  mergeStories,
  normalizeStorySuggestion,
  recordParserTemplateOverride,
  suggestStoryForMail,
} from './wave5'

describe('wave5 API client helpers (R3-19, R3-20, R3-22 exact server contracts)', () => {
  it('parses exact server Stories responses (stories, items, occurred_at, story_summary, story_status, matched/match_reasons) and sends exact server payloads', async () => {
    const calls: Array<{ url: string; method: string; body?: unknown }> = []
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input)
      const method = init?.method ?? 'GET'
      const body = typeof init?.body === 'string' ? JSON.parse(init.body) : undefined
      calls.push({ url, method, body })

      if (url.startsWith('/api/v1/stories?q=')) {
        return new Response(
          JSON.stringify({
            stories: [
              {
                id: 'story-1',
                version_id: 'ver-s1',
                title: 'Health Policy Renewal',
                story_status: 'open',
                vendor: 'Star Shield',
                reference_no: 'POL-9921',
                story_summary: 'Renewal quote received and receipt filed.',
                filing_folder: 'Personal/FY2026-27/Insurance',
                amount_inr: 24500,
                created_at: '2026-12-20T08:15:00Z',
                updated_at: '2026-12-22T10:30:00Z',
                items: [
                  {
                    id: 'm-2',
                    title: 'Payment Receipt POL-9921',
                    sender: 'receipts@starshield.example',
                    occurred_at: '2026-12-22T10:30:00Z',
                    kept_summary: 'Receipt filed',
                    filing_folder: 'Personal/FY2026-27/Insurance',
                  },
                  {
                    id: 'm-1',
                    title: 'Renewal Notice POL-9921',
                    sender: 'renewals@starshield.example',
                    occurred_at: '2026-12-20T08:15:00Z',
                    kept_summary: 'Quote received',
                    filing_folder: null,
                  },
                ],
              },
            ],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        )
      }

      if (url === '/api/v1/stories/suggest?mail_id=mail-42') {
        return new Response(
          JSON.stringify({
            matched: true,
            story: {
              id: 'story-1',
              version_id: 'ver-s1',
              title: 'Health Policy Renewal',
              story_status: 'open',
              vendor: 'Star Shield',
              reference_no: 'POL-9921',
              filing_folder: 'Personal/FY2026-27/Insurance',
              story_summary: 'Renewal quote received.',
              amount_inr: 24500,
              created_at: '2026-12-20T08:15:00Z',
              updated_at: '2026-12-22T10:30:00Z',
              items: [],
            },
            confidence: 0.94,
            match_reasons: ['reference_no:POL-9921', 'vendor:Star Shield'],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        )
      }

      if (url === '/api/v1/stories/suggest?mail_id=mail-unmatched') {
        return new Response(
          JSON.stringify({
            matched: false,
            confidence: 0,
            match_reasons: [],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        )
      }

      if (url === '/api/v1/stories' && method === 'POST') {
        return new Response(
          JSON.stringify({
            story: {
              id: 'story-2',
              version_id: 'ver-s2',
              title: 'Clinic Fiber Upgrade',
              story_status: 'open',
              vendor: 'MetroNet',
              reference_no: 'ORD-441',
              filing_folder: 'Clinic/FY2026-27/Infra',
              story_summary: 'Fiber installation order placed.',
              amount_inr: null,
              created_at: '2026-12-23T08:00:00Z',
              updated_at: '2026-12-23T08:00:00Z',
              items: [],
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
    expect(listed.items[0]?.status).toBe('open')
    expect(listed.items[0]?.summary).toBe('Renewal quote received and receipt filed.')
    expect(listed.items[0]?.linked_mails.map((m) => m.mail_id)).toEqual(['m-1', 'm-2'])
    expect(listed.items[0]?.linked_mails[0]?.timestamp).toBe('2026-12-20T08:15:00Z')
    expect(listed.items[0]?.linked_mails[0]?.summary).toBe('Quote received')

    const suggestion = await suggestStoryForMail('mail-42', opts)
    expect(suggestion?.story_id).toBe('story-1')
    expect(suggestion?.reference_no).toBe('POL-9921')
    expect(suggestion?.match_reasons).toEqual(['reference_no:POL-9921', 'vendor:Star Shield'])

    const noMatch = await suggestStoryForMail('mail-unmatched', opts)
    expect(noMatch).toBeNull()
    expect(normalizeStorySuggestion({ matched: false, story: { id: 's-x', title: 'Ignored' } })).toBeNull()
    expect(normalizeStorySuggestion({ suggested: false, story_id: 's-x', title: 'Ignored' })).toBeNull()

    const created = await createStory(
      {
        title: 'Clinic Fiber Upgrade',
        vendor: 'MetroNet',
        reference_no: 'ORD-441',
        story_summary: 'Fiber installation order placed.',
        initial_mail_id: 'mail-99',
      },
      opts,
    )
    expect(created.id).toBe('story-2')
    const createCall = calls.find((c) => c.url === '/api/v1/stories' && c.method === 'POST')
    expect(createCall?.body).toMatchObject({
      title: 'Clinic Fiber Upgrade',
      story_summary: 'Fiber installation order placed.',
      initial_mail_id: 'mail-99',
    })

    const linked = await linkMailToStory(
      'story-1',
      {
        mail_id: 'mail-42',
        filing_folder: 'Personal/FY2026-27/Insurance',
        summary_update: 'Receipt added',
      },
      opts,
    )
    expect(linked.linked).toBe(true)
    const linkCall = calls.find((c) => c.url === '/api/v1/stories/story-1/link')
    expect(linkCall?.body).toEqual({
      mail_id: 'mail-42',
      filing_folder: 'Personal/FY2026-27/Insurance',
      summary_update: 'Receipt added',
    })

    const merged = await mergeStories('story-1', 'story-2', opts)
    expect(merged.merged).toBe(true)
    expect(calls[calls.length - 1]?.body).toEqual({ source_story_id: 'story-2' })
  })

  it('aligns parser template requests/responses 1:1 with server and sends Content-Type: application/json on ALL non-GET requests including DELETE', async () => {
    const seen: Array<{
      url: string
      method: string
      body?: unknown
      contentType: string | undefined
      secFetchSite: string | undefined
    }> = []

    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const headers = (init?.headers ?? {}) as Record<string, string>
      const body = typeof init?.body === 'string' ? JSON.parse(init.body) : undefined
      seen.push({
        url: String(input),
        method: init?.method ?? 'GET',
        body,
        contentType: headers['Content-Type'] ?? headers['content-type'],
        secFetchSite: headers['Sec-Fetch-Site'] ?? headers['sec-fetch-site'],
      })
      if (String(input) === '/api/v1/parser/templates' && (init?.method ?? 'GET') === 'GET') {
        return new Response(
          JSON.stringify({
            templates: [
              {
                id: 'tpl-1',
                version_id: 'ver-t1',
                status: 'active',
                fingerprint_key: 'billing.example|invoice|pdf',
                sender_domain: 'billing.example',
                subject_pattern: 'Invoice {{REF}}',
                disposition: 'archive',
                workspaces: ['Company'],
                tags: ['invoice'],
                filing_folder: 'Company/FY2026-27/Invoices',
                example_count: 3,
                consecutive_overrides: 0,
                backtest_passed: true,
              },
            ],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        )
      }
      if (String(input) === '/api/v1/parser/templates/learn' && init?.method === 'POST') {
        return new Response(
          JSON.stringify({
            template: {
              id: 'tpl-1',
              status: 'active',
              fingerprint_key: 'billing.example|invoice|pdf',
              workspaces: ['Company'],
              disposition: 'archive',
              tags: ['invoice'],
              example_count: 2,
              consecutive_overrides: 0,
              backtest_passed: true,
            },
            synthesized: true,
            backtest_passed: true,
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        )
      }
      if (String(input) === '/api/v1/parser/templates/tpl-1/override' && init?.method === 'POST') {
        return new Response(
          JSON.stringify({
            template: {
              id: 'tpl-1',
              status: 'demoted',
              fingerprint_key: 'billing.example|invoice|pdf',
              workspaces: ['Company'],
              example_count: 2,
              consecutive_overrides: 2,
            },
            demoted: true,
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        )
      }
      return new Response(
        JSON.stringify({ deleted: true }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      )
    })

    const opts = { fetchImpl: fetchMock as unknown as typeof fetch }

    const templates = await listParserTemplates(opts)
    expect(templates.items).toHaveLength(1)
    expect(templates.items[0]?.fingerprint).toBe('billing.example|invoice|pdf')
    expect(templates.items[0]?.workspaces).toEqual(['Company'])
    expect(templates.items[0]?.example_count).toBe(3)

    const learned = await learnParserTemplate(
      { record_id: 'rec-1', workspace: 'Company', workspaces: ['Company'], disposition: 'archive', tags: ['invoice'] },
      opts,
    )
    expect(learned.synthesized).toBe(true)
    expect(learned.backtest_passed).toBe(true)
    expect(learned.activated).toBe(true)
    expect(learned.template_id).toBe('tpl-1')
    const learnCall = seen.find((s) => s.url === '/api/v1/parser/templates/learn')
    expect(learnCall?.body).toMatchObject({ record_id: 'rec-1', disposition: 'archive' })
    expect((learnCall?.body as Record<string, unknown>)?.mail_id).toBeUndefined()

    const ov = await recordParserTemplateOverride('tpl-1', opts)
    expect(ov.demoted).toBe(true)
    expect(ov.drifted).toBe(true)
    expect(ov.consecutive_overrides).toBe(2)

    const del = await deleteParserTemplate('tpl-1', opts)
    expect(del.deleted).toBe(true)

    const nonGet = seen.filter((s) => s.method !== 'GET')
    expect(nonGet).toHaveLength(3)
    const deleteCall = nonGet.find((s) => s.method === 'DELETE')
    expect(deleteCall?.url).toBe('/api/v1/parser/templates/tpl-1')
    for (const entry of nonGet) {
      expect(entry.contentType).toBe('application/json')
      expect(entry.secFetchSite).toBe('same-origin')
    }
  })

  it('extracts embedded story_link_suggestion from JSON-stringified ai_suggestion and detects rule_suggestion template overrides', () => {
    const embedded = extractEmbeddedStorySuggestion({
      ai_suggestion: JSON.stringify({
        story_link_suggestion: {
          suggested: true,
          story_id: 'story-77',
          title: 'Solar Inverter Warranty',
          reference_no: 'WRN-77',
          match_reasons: ['reference_no:WRN-77'],
        },
      }),
    })
    expect(embedded?.story_id).toBe('story-77')
    expect(embedded?.reference_no).toBe('WRN-77')

    const suppressed = extractEmbeddedStorySuggestion({
      ai_suggestion: JSON.stringify({
        story_link_suggestion: {
          suggested: false,
          story_id: 'story-77',
          title: 'Should Be Ignored',
        },
      }),
    })
    expect(suppressed).toBeNull()

    // rule_suggestion JSON string with template_id -> compares full workspaces set, tags set, filing_folder, and disposition
    const fieldsWithRule = {
      rule_suggestion: JSON.stringify({
        template_id: 'tpl-abc',
        workspaces: ['Company', 'Clinic'],
        tags: ['invoice', 'gst'],
        filing_folder: 'Company/FY2026-27/Invoices',
        disposition: 'archive',
      }),
    }
    // Identical sets (different order & casing) -> NOT overridden
    expect(
      detectOverriddenParserTemplateId(
        fieldsWithRule,
        ['clinic', 'Company'],
        'archive',
        ['GST', 'invoice'],
        'company/fy2026-27/invoices',
      ),
    ).toBeNull()
    // Adding/removing a second workspace -> overridden
    expect(
      detectOverriddenParserTemplateId(fieldsWithRule, ['Company'], 'archive', ['invoice', 'gst'], 'Company/FY2026-27/Invoices'),
    ).toBe('tpl-abc')
    // Changing tags -> overridden
    expect(
      detectOverriddenParserTemplateId(fieldsWithRule, ['Company', 'Clinic'], 'archive', ['invoice'], 'Company/FY2026-27/Invoices'),
    ).toBe('tpl-abc')
    // Changing filing_folder -> overridden
    expect(
      detectOverriddenParserTemplateId(fieldsWithRule, ['Company', 'Clinic'], 'archive', ['invoice', 'gst'], 'Company/FY2026-27/Other'),
    ).toBe('tpl-abc')
    // Changing disposition -> overridden
    expect(
      detectOverriddenParserTemplateId(fieldsWithRule, ['Company', 'Clinic'], 'bin', ['invoice', 'gst'], 'Company/FY2026-27/Invoices'),
    ).toBe('tpl-abc')
  })

  it('forwards workspace in createStory and passes bounded limit in listStories', async () => {
    const seen: Array<{ url: string; body?: unknown }> = []
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input)
      const body = typeof init?.body === 'string' ? JSON.parse(init.body) : undefined
      seen.push({ url, body })
      if (url.startsWith('/api/v1/stories?')) {
        return new Response(
          JSON.stringify({
            stories: [
              { id: 's-1', title: 'Server Story', story_status: 'open', workspace: 'Clinic', items: [] },
            ],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        )
      }
      return new Response(
        JSON.stringify({
          story: { id: 's-2', title: 'New Story', story_status: 'open', workspace: 'Clinic', items: [] },
        }),
        { status: 201, headers: { 'Content-Type': 'application/json' } },
      )
    })

    const opts = { fetchImpl: fetchMock as unknown as typeof fetch }
    const listed = await listStories('fiber', { ...opts, limit: 20 })
    expect(seen[0]?.url).toBe('/api/v1/stories?q=fiber&limit=20')
    expect(listed.items[0]?.workspace).toBe('Clinic')

    const created = await createStory({ title: 'New Story', workspace: 'Clinic' }, opts)
    expect(seen[1]?.body).toEqual({ title: 'New Story', workspace: 'Clinic' })
    expect(created.workspace).toBe('Clinic')
  })
})

