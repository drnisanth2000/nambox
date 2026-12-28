// @vitest-environment jsdom
import { describe, expect, it, vi } from 'vitest'
import type { RecordView } from './contract'
import {
  detectUnsubscribePlan,
  listBulkCleanupGroups,
  listSnoozedMail,
  proposeAndApproveAction,
  snoozeMail,
  unsnoozeMail,
} from './wave3'

function makeMail(fields: Record<string, unknown>): RecordView {
  return {
    id: 'mail-w3-1',
    kind: 'mail',
    current: {
      id: 'ver-1',
      record_id: 'mail-w3-1',
      seq: 1,
      parent_version_id: null,
      fields,
      body: 'Synthetic newsletter content.',
      trashed: false,
      content_hash: 'hash-1',
      created_at: '2026-12-28T08:00:00Z',
      created_by: 'system',
      source: 'create',
    },
  }
}

describe('wave3 client helpers (R3-12–R3-15)', () => {
  it('detectUnsubscribePlan selects Tier 1 RFC 8058 POST only when DKIM is verified', () => {
    const tier1 = detectUnsubscribePlan(makeMail({
      sender: 'Offers <news@brand.example>',
      list_unsubscribe: '<https://unsub.brand.example/one-click?id=99>, <mailto:unsub@brand.example>',
      list_unsubscribe_post: 'List-Unsubscribe=One-Click',
      auth_dkim: 'pass',
    }))
    expect(tier1.tier).toBe(1)
    expect(tier1.targetDomain).toBe('unsub.brand.example')
    expect(tier1.dkimVerified).toBe(true)

    // Without DKIM pass, falls back to Tier 2 stripped mailto:
    const tier2 = detectUnsubscribePlan(makeMail({
      sender: 'Offers <news@brand.example>',
      list_unsubscribe: '<https://unsub.brand.example/one-click>, <mailto:unsub@brand.example?subject=track123>',
      list_unsubscribe_post: 'List-Unsubscribe=One-Click',
      auth_dkim: 'fail',
    }))
    expect(tier2.tier).toBe(2)
    expect(tier2.targetDomain).toBe('brand.example')
    expect(tier2.targetMailto).toBe('mailto:unsub@brand.example')

    // Without headers, falls back to Tier 3 Local Mute + 30d Bin
    const tier3 = detectUnsubscribePlan(makeMail({
      sender: 'Digest <digest@alerts.example>',
    }))
    expect(tier3.tier).toBe(3)
    expect(tier3.targetDomain).toBe('alerts.example')
  })

  it('snoozeMail and unsnoozeMail hit the canonical mail snooze endpoints', async () => {
    const calls: Array<{ url: string; method: string; body?: unknown }> = []
    const fetchImpl: typeof globalThis.fetch = vi.fn(async (input, init) => {
      calls.push({
        url: String(input),
        method: init?.method ?? 'GET',
        body: init?.body ? JSON.parse(String(init.body)) : undefined,
      })
      return new Response(JSON.stringify({ ok: true }), { status: 200 })
    })

    await snoozeMail('mail-1', '2026-12-30T09:00:00.000Z', 'Call vendor', { fetchImpl })
    await unsnoozeMail('mail-1', { fetchImpl })

    expect(calls[0]).toEqual({
      url: '/api/v1/mail/mail-1/snooze',
      method: 'POST',
      body: { snoozed_until: '2026-12-30T09:00:00.000Z', snooze_note: 'Call vendor' },
    })
    expect(calls[1]).toEqual({
      url: '/api/v1/mail/mail-1/unsnooze',
      method: 'POST',
      body: {},
    })
  })

  it('listSnoozedMail and listBulkCleanupGroups normalize responses and strip PHI', async () => {
    const fetchImpl: typeof globalThis.fetch = vi.fn(async (input) => {
      const url = String(input)
      if (url.includes('/views/snoozed')) {
        return new Response(JSON.stringify({
          total_count: 1,
          items: [{ id: 's-1', title: 'Later', sender: 'a@b.example', snoozed_until: '2026-12-30T09:00:00Z', snooze_note: null }],
        }), { status: 200 })
      }
      return new Response(JSON.stringify({
        groups: [{
          sender: 'promo@shop.example',
          sender_domain: 'shop.example',
          count: 2,
          items: [
            { id: 'c-1', title: 'Promo', sender: 'promo@shop.example', sender_domain: 'shop.example', received_at: '2026-12-28T08:00:00Z', proposed_disposition: 'bin', confidence: 0.9, has_attachments: false, trusted_sender: false },
            { id: 'c-phi', title: 'Patient chart', sender: 'promo@shop.example', sender_domain: 'shop.example', received_at: '2026-12-28T08:00:00Z', proposed_disposition: 'bin', confidence: 0.9, has_attachments: false, trusted_sender: false, is_phi: true },
          ],
        }],
      }), { status: 200 })
    })

    const snz = await listSnoozedMail({ fetchImpl })
    expect(snz.total_count).toBe(1)
    expect(snz.items[0]?.id).toBe('s-1')

    const bulk = await listBulkCleanupGroups({ fetchImpl })
    expect(bulk.total_count).toBe(1)
    expect(bulk.groups[0]?.items.map((i) => i.id)).toEqual(['c-1'])
  })

  it('proposeAndApproveAction performs both §11 propose and approve steps', async () => {
    const calls: Array<{ url: string; body: unknown }> = []
    const fetchImpl: typeof globalThis.fetch = vi.fn(async (input, init) => {
      const url = String(input)
      const body = init?.body ? JSON.parse(String(init.body)) : undefined
      calls.push({ url, body })
      if (url.endsWith('/actions')) {
        return new Response(JSON.stringify({ id: 'act-9', action_hash: 'h-9', state: 'pending' }), { status: 200 })
      }
      return new Response(JSON.stringify({ id: 'act-9', action_hash: 'h-9', state: 'approved' }), { status: 200 })
    })

    const res = await proposeAndApproveAction({
      actionType: 'mail.unsubscribe',
      params: { mail_id: 'mail-1', tier: 3, target_domain: 'alerts.example' },
      rationale: 'Unsubscribe test',
      aboutRecordId: 'mail-1',
      idempotencyKey: 'k-unsub-1',
    }, { fetchImpl })

    expect(res.state).toBe('approved')
    expect(calls[0]?.url).toBe('/api/v1/actions')
    expect(calls[1]).toEqual({
      url: '/api/v1/actions/act-9/approve',
      body: { shown_action_hash: 'h-9' },
    })
  })
})
