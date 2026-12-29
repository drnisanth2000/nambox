import { describe, expect, it, vi } from 'vitest'
import {
  deleteCalendarEvent,
  deletePersonContextCard,
  deleteStagedAttachment,
  deleteTopicContextCard,
  stageAttachmentFromMail,
  stageReplyAttachmentFile,
} from './wave4'

describe('wave4 API client helpers (Critical #1, Critical #2, Minor #11)', () => {
  it('parses attachment_id FIRST from stage and stage-from-mail responses and sets source/source_mail_id on stageAttachmentFromMail', async () => {
    const uuidUpload = '11111111-2222-4333-8444-555555555555'
    const uuidOrig = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee'
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input)
      if (url.endsWith('/api/v1/mail/attachments/stage')) {
        return new Response(JSON.stringify({
          attachment_id: uuidUpload,
          filename: 'receipt.pdf',
          mime: 'application/pdf',
          size_bytes: 1234,
          sha256: 'a'.repeat(64),
          expires_at: '2026-12-29T00:00:00Z',
        }), { status: 201, headers: { 'Content-Type': 'application/json' } })
      }
      if (url.endsWith('/api/v1/mail/attachments/stage-from-mail')) {
        return new Response(JSON.stringify({
          attachment_id: uuidOrig,
          filename: 'invoice.pdf',
          mime: 'application/pdf',
          size_bytes: 5678,
          sha256: 'b'.repeat(64),
          expires_at: '2026-12-29T00:00:00Z',
        }), { status: 201, headers: { 'Content-Type': 'application/json' } })
      }
      return new Response('{}', { status: 404 })
    })

    const file = new File(['pdf-bytes'], 'receipt.pdf', { type: 'application/pdf' })
    const uploaded = await stageReplyAttachmentFile(file, { fetchImpl: fetchMock as unknown as typeof fetch })
    expect(uploaded.id).toBe(uuidUpload)
    expect(uploaded.filename).toBe('receipt.pdf')
    expect(uploaded.sha256).toBe('a'.repeat(64))

    const fromMail = await stageAttachmentFromMail('mail-42', 'att-0', { fetchImpl: fetchMock as unknown as typeof fetch })
    expect(fromMail.id).toBe(uuidOrig)
    expect(fromMail.filename).toBe('invoice.pdf')
    expect(fromMail.source).toBe('original_mail')
    expect(fromMail.source_mail_id).toBe('mail-42')
  })

  it('sends Content-Type: application/json on all DELETE requests to satisfy §11.7 middleware', async () => {
    const seenHeaders: Array<{ url: string; contentType: string | undefined; secFetchSite: string | undefined }> = []
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const headers = (init?.headers ?? {}) as Record<string, string>
      seenHeaders.push({
        url: String(input),
        contentType: headers['Content-Type'] ?? headers['content-type'],
        secFetchSite: headers['Sec-Fetch-Site'] ?? headers['sec-fetch-site'],
      })
      return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { 'Content-Type': 'application/json' } })
    })
    const opts = { fetchImpl: fetchMock as unknown as typeof fetch }

    await deletePersonContextCard('p-1', opts)
    await deleteTopicContextCard('t-1', opts)
    await deleteCalendarEvent('c-1', opts)
    await deleteStagedAttachment('att-1', opts)

    expect(seenHeaders).toHaveLength(4)
    for (const entry of seenHeaders) {
      expect(entry.contentType).toBe('application/json')
      expect(entry.secFetchSite).toBe('same-origin')
    }
  })
})
