import { describe, expect, it, vi } from 'vitest'
import { fixedClock } from './clock'
import {
  createHttpMailV2Api,
  createStandInMailV2Api,
  deriveWorkspaces,
  formatLastPulled,
  isReadOnlyMailTab,
  tabOfMailRecord,
} from './mailV2'
import { StandInApi } from './standin/StandInApi'

describe('mailV2 client helpers', () => {
  it('formats relative Last pulled timestamps cleanly', () => {
    const now = Date.parse('2026-12-22T12:00:00.000Z')
    expect(formatLastPulled(null, now)).toBe('Not pulled yet')
    expect(formatLastPulled('invalid', now)).toBe('Not pulled yet')
    expect(formatLastPulled('2026-12-22T11:59:40.000Z', now)).toBe('Just now')
    expect(formatLastPulled('2026-12-22T11:55:00.000Z', now)).toBe('5m ago')
    expect(formatLastPulled('2026-12-22T09:00:00.000Z', now)).toBe('3h ago')
    expect(formatLastPulled('2026-12-20T12:00:00.000Z', now)).toBe('2d ago')
  })

  it('classifies mail records into Primary, Promotions, Bin, and Spam tabs without substring false positives', () => {
    const mk = (gmail: Record<string, unknown>) => ({
      current: { fields: { gmail } } as never,
    })
    expect(tabOfMailRecord(mk({ folder_kind: 'bin' }))).toBe('bin')
    expect(tabOfMailRecord(mk({ folder: '[Gmail]/Trash' }))).toBe('bin')
    expect(tabOfMailRecord(mk({ folder: '[Gmail]/Bin' }))).toBe('bin')
    expect(tabOfMailRecord(mk({ folder_kind: 'spam' }))).toBe('spam')
    expect(tabOfMailRecord(mk({ folder: '[Gmail]/Spam' }))).toBe('spam')
    expect(tabOfMailRecord(mk({ folder: '[Google Mail]/Junk' }))).toBe('spam')
    expect(tabOfMailRecord(mk({ category: 'promotions' }))).toBe('promotions')
    expect(tabOfMailRecord(mk({ category: 'primary' }))).toBe('primary')
    // Explicit non-bin/spam folder_kind returns early even if folder string resembles trash/spam.
    expect(tabOfMailRecord(mk({ folder_kind: 'inbox', folder: '[Gmail]/Trash' }))).toBe('primary')
    expect(tabOfMailRecord(mk({ folder_kind: 'all_mail', folder: '[Gmail]/Spam', category: 'promotions' }))).toBe('promotions')
    // Substring false positives must stay in primary.
    expect(tabOfMailRecord(mk({ folder: 'Webinars' }))).toBe('primary')
    expect(tabOfMailRecord(mk({ folder: 'Cabinet' }))).toBe('primary')
    expect(tabOfMailRecord(mk({ folder: 'Anti-Spam' }))).toBe('primary')
    expect(tabOfMailRecord(mk({ folder: 'Junket' }))).toBe('primary')
    expect(isReadOnlyMailTab('bin')).toBe(true)
    expect(isReadOnlyMailTab('spam')).toBe(true)
    expect(isReadOnlyMailTab('primary')).toBe(false)
    expect(isReadOnlyMailTab('promotions')).toBe(false)
  })

  it('derives workspaces with V2-07 defaults plus registry options', async () => {
    const api = await StandInApi.create({ clock: fixedClock('2026-12-22T12:00:00Z') })
    const reg = await api.getRegistry()
    const ws = deriveWorkspaces(reg)
    expect(ws.slice(0, 4)).toEqual(['Clinic', 'Home & Bills', 'Education', 'Personal'])
    expect(ws).toContain('Company')
    expect(ws).toContain('College')

    const mailV2 = createStandInMailV2Api(api, { initialLastPulledAt: '2026-12-22T11:58:00.000Z' })
    expect(await mailV2.getSyncStatus()).toEqual({
      lastPulledAt: '2026-12-22T11:58:00.000Z',
      syncing: false,
      lastError: null,
    })
    expect(await mailV2.listLabels()).toContain('Company')
  })

  it('calls HTTP endpoints and notifies onUnauthorized on 401', async () => {
    const onUnauthorized = vi.fn()
    const api = createHttpMailV2Api({
      baseUrl: 'https://nambox.example.test',
      onUnauthorized,
      fetch: async (input) => {
        const url = String(input)
        if (url.endsWith('/mail/sync-status')) {
          return new Response(JSON.stringify({ lastPulledAt: '2026-12-22T11:50:00.000Z', syncing: false, lastError: null }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          })
        }
        return new Response(JSON.stringify({ code: 'unauthenticated', message: 'Sign in' }), {
          status: 401,
          headers: { 'Content-Type': 'application/json' },
        })
      },
    })
    expect(await api.getSyncStatus()).toEqual({
      lastPulledAt: '2026-12-22T11:50:00.000Z',
      syncing: false,
      lastError: null,
    })
    await expect(api.listLabels()).rejects.toThrow()
    expect(onUnauthorized).toHaveBeenCalledTimes(1)
  })
})
