// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { listSnippets, SnippetApiError, type SnippetItem } from '../../api/snippets'
import { CF_REAUTH_EVENT } from '../../api/http/transport'
import { fixedClock } from '../../api/clock'
import { StandInApi } from '../../api/standin/StandInApi'
import { ApiProvider } from '../../app/ApiContext'
import { AppFrame } from '../../app/AppFrame'
import { EmailTab } from '../../components/NewModal/EmailTab'
import { Snippets } from './Snippets'
import { SnippetsQuickPop } from './SnippetsQuickPop'
import { _resetSharedSnippetClipboardForTests } from './useSnippetClipboard'

const SAMPLE_SNIPPETS: SnippetItem[] = [
  {
    id: '0190f200-0000-7000-8000-000000000001',
    version_id: '0190f200-0000-7000-8000-000000000101',
    title: 'Synthetic Office Address',
    body: 'Suite 402, Harbor View Plaza\n120 Marina Road\nKochi 682011',
    lines: ['Suite 402, Harbor View Plaza', '120 Marina Road', 'Kochi 682011'],
    workspace: 'Company',
    order_index: 0,
    sensitivity: 'ordinary',
    media_ref: 'office-map-card.png',
    tags: ['address', 'shipping'],
    created_at: '2026-12-28T09:00:00Z',
    updated_at: '2026-12-28T09:00:00Z',
  },
  {
    id: '0190f200-0000-7000-8000-000000000002',
    version_id: '0190f200-0000-7000-8000-000000000102',
    title: 'Synthetic Bank Transfer',
    body: 'Synthetic Demo Corp\nIFSC: DEMO0001234',
    lines: ['Synthetic Demo Corp', 'IFSC: DEMO0001234'],
    workspace: 'Personal',
    order_index: 1,
    sensitivity: 'sensitive',
    media_ref: null,
    tags: ['finance'],
    created_at: '2026-12-28T09:05:00Z',
    updated_at: '2026-12-28T09:05:00Z',
  },
]

function makeJsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  })
}

describe('V2-28a Web: Multi-Line Snippets screen, Quick-Pop, and Compose insert', () => {
  let clipboardWriteMock: ReturnType<typeof vi.fn>

  beforeEach(() => {
    _resetSharedSnippetClipboardForTests()
    window.localStorage.clear()
    clipboardWriteMock = vi.fn().mockResolvedValue(undefined)
    Object.defineProperty(navigator, 'clipboard', {
      value: { writeText: clipboardWriteMock },
      configurable: true,
    })
    vi.stubGlobal('matchMedia', (query: string) => ({
      matches: false,
      media: query,
      addEventListener: () => {},
      removeEventListener: () => {},
    }))
  })

  afterEach(() => {
    cleanup()
    vi.useRealTimers()
    vi.unstubAllGlobals()
  })

  it('copies full card with top copy icon and single Enter-delimited line with per-line icon', async () => {
    const fetchMock = vi.fn(async () => makeJsonResponse({ snippets: SAMPLE_SNIPPETS, total_count: 2 }))

    render(
      <Snippets
        workspaces={[{ key: 'company', label: 'Company' }, { key: 'personal', label: 'Personal' }]}
        fetchImpl={fetchMock as unknown as typeof globalThis.fetch}
      />,
    )

    expect(await screen.findByText('Synthetic Office Address')).toBeTruthy()
    expect(screen.getByTestId(`snippet-media-badge-${SAMPLE_SNIPPETS[0]!.id}`).textContent).toContain('office-map-card.png')
    expect(screen.getByTestId(`snippet-sensitive-badge-${SAMPLE_SNIPPETS[1]!.id}`)).toBeTruthy()

    // Full card copy
    fireEvent.click(screen.getByTestId(`snippet-copy-card-${SAMPLE_SNIPPETS[0]!.id}`))
    await waitFor(() => {
      expect(clipboardWriteMock).toHaveBeenCalledWith(SAMPLE_SNIPPETS[0]!.body)
    })

    // Per-line copy (line 2 only: "120 Marina Road")
    fireEvent.click(screen.getByTestId(`snippet-copy-line-${SAMPLE_SNIPPETS[0]!.id}-1`))
    await waitFor(() => {
      expect(clipboardWriteMock).toHaveBeenCalledWith('120 Marina Road')
    })
  })

  it('triggers 30s clipboard auto-clear countdown on sensitive snippet copy and supports Clear now', async () => {
    const fetchMock = vi.fn(async () => makeJsonResponse({ snippets: SAMPLE_SNIPPETS, total_count: 2 }))

    render(
      <Snippets fetchImpl={fetchMock as unknown as typeof globalThis.fetch} />,
    )

    expect(await screen.findByText('Synthetic Bank Transfer')).toBeTruthy()

    fireEvent.click(screen.getByTestId(`snippet-copy-line-${SAMPLE_SNIPPETS[1]!.id}-1`))
    await waitFor(() => {
      expect(clipboardWriteMock).toHaveBeenCalledWith('IFSC: DEMO0001234')
    })

    const banner = await screen.findByTestId('snippets-copy-banner')
    expect(banner.textContent).toContain('clearing clipboard in 30s')

    fireEvent.click(screen.getByTestId('snippets-clear-clipboard-now'))
    await waitFor(() => {
      expect(clipboardWriteMock).toHaveBeenCalledWith('')
    })
  })

  it('filters by workspace and `/` search query, and creates/reorders/deletes snippets', async () => {
    let store = [...SAMPLE_SNIPPETS]
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input)
      const method = (init?.method ?? 'GET').toUpperCase()
      if (method === 'GET' && url.includes('/api/v1/snippets')) {
        return makeJsonResponse({ snippets: store, total_count: store.length })
      }
      if (method === 'POST' && url.endsWith('/api/v1/snippets/reorder')) {
        const payload = JSON.parse(String(init?.body ?? '{}')) as { ids: string[] }
        store = payload.ids
          .map((id, idx) => {
            const found = store.find((s) => s.id === id)
            return found ? { ...found, order_index: idx } : null
          })
          .filter((x): x is SnippetItem => x !== null)
        return makeJsonResponse({ snippets: store, total_count: store.length })
      }
      if (method === 'POST' && url.endsWith('/api/v1/snippets')) {
        const payload = JSON.parse(String(init?.body ?? '{}')) as {
          title: string
          body: string
          workspace?: string | null
          sensitivity?: 'ordinary' | 'sensitive'
          media_ref?: string | null
          tags?: string[]
        }
        const created: SnippetItem = {
          id: '0190f200-0000-7000-8000-000000000003',
          version_id: '0190f200-0000-7000-8000-000000000103',
          title: payload.title,
          body: payload.body,
          lines: payload.body.split('\n'),
          workspace: payload.workspace ?? null,
          order_index: store.length,
          sensitivity: payload.sensitivity ?? 'ordinary',
          media_ref: payload.media_ref ?? null,
          tags: payload.tags ?? [],
          created_at: '2026-12-28T10:00:00Z',
          updated_at: '2026-12-28T10:00:00Z',
        }
        store = [...store, created]
        return makeJsonResponse({ snippet: created }, 201)
      }
      if (method === 'DELETE' && url.includes('/api/v1/snippets/')) {
        const id = url.split('/').pop()!
        store = store.filter((s) => s.id !== id)
        return makeJsonResponse({ id, trashed: true })
      }
      return makeJsonResponse({}, 404)
    })

    render(
      <Snippets
        workspaces={[{ key: 'company', label: 'Company' }, { key: 'personal', label: 'Personal' }]}
        fetchImpl={fetchMock as unknown as typeof globalThis.fetch}
      />,
    )

    expect(await screen.findByText('Synthetic Office Address')).toBeTruthy()

    // Filter by workspace
    fireEvent.change(screen.getByTestId('snippets-workspace-filter'), { target: { value: 'Personal' } })
    expect(screen.queryByText('Synthetic Office Address')).toBeNull()
    expect(screen.getByText('Synthetic Bank Transfer')).toBeTruthy()

    // Reset workspace filter and test `/` shortcut + search
    fireEvent.change(screen.getByTestId('snippets-workspace-filter'), { target: { value: '' } })
    fireEvent.keyDown(window, { key: '/' })
    const searchInput = screen.getByTestId('snippets-search-input') as HTMLInputElement
    expect(document.activeElement).toBe(searchInput)
    fireEvent.change(searchInput, { target: { value: 'marina' } })
    expect(screen.getByText('Synthetic Office Address')).toBeTruthy()
    expect(screen.queryByText('Synthetic Bank Transfer')).toBeNull()
    fireEvent.change(searchInput, { target: { value: '' } })

    // Reorder via Move Down on card 0
    fireEvent.click(screen.getByTestId(`snippet-move-down-${SAMPLE_SNIPPETS[0]!.id}`))
    await waitFor(() => {
      const cards = screen.getAllByTestId(/^snippet-card-/)
      expect(cards[0]?.getAttribute('data-testid')).toBe(`snippet-card-${SAMPLE_SNIPPETS[1]!.id}`)
    })

    // Create a new snippet
    fireEvent.click(screen.getByTestId('snippets-new-btn'))
    fireEvent.change(screen.getByLabelText('Title'), { target: { value: 'Synthetic Greeting' } })
    fireEvent.change(screen.getByLabelText(/Lines/), { target: { value: 'Hello there,\nThanks for reaching out.' } })
    fireEvent.click(screen.getByTestId('snippets-save-btn'))
    expect(await screen.findByText('Synthetic Greeting')).toBeTruthy()

    // Delete the newly created snippet
    fireEvent.click(screen.getByTestId('snippet-delete-0190f200-0000-7000-8000-000000000003'))
    await waitFor(() => {
      expect(screen.queryByText('Synthetic Greeting')).toBeNull()
    })
  })

  it('opens SnippetsQuickPop via Cmd+Shift+S in AppFrame and closes on Escape', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      if (String(input).includes('/api/v1/snippets')) {
        return makeJsonResponse({ snippets: SAMPLE_SNIPPETS, total_count: 2 })
      }
      return makeJsonResponse({}, 404)
    })

    try {
      window.history.replaceState({}, '', '/inbox')
      const api = await StandInApi.create({ clock: fixedClock('2026-12-14T09:00:00Z') })
      render(
        <ApiProvider api={api}>
          <AppFrame />
        </ApiProvider>,
      )

      expect(await screen.findByRole('heading', { name: /Inbox/ })).toBeTruthy()

      // Cmd+Shift+S opens Quick-Pop
      await act(async () => {
        fireEvent.keyDown(window, { key: 'S', metaKey: true, shiftKey: true })
      })
      expect(await screen.findByTestId('snippets-quickpop')).toBeTruthy()
      expect(await screen.findByText('Synthetic Office Address')).toBeTruthy()

      // Escape closes Quick-Pop
      await act(async () => {
        fireEvent.keyDown(window, { key: 'Escape' })
      })
      expect(screen.queryByTestId('snippets-quickpop')).toBeNull()
    } finally {
      fetchSpy.mockRestore()
    }
  })

  it('supports 1-click snippet insertion inside + New -> Email (EmailTab)', async () => {
    render(
      <EmailTab
        workspaces={['Company', 'Personal']}
        initialWorkspace="Company"
        sendAsIdentities={[
          {
            workspace: 'Company',
            address: 'desk@synthetic-company.test',
            display_name: 'Synthetic Desk',
            verified: true,
          },
        ]}
        snippets={SAMPLE_SNIPPETS}
      />,
    )

    fireEvent.click(screen.getByTestId('email-insert-snippet-btn'))
    expect(screen.getByTestId('email-snippet-picker')).toBeTruthy()

    fireEvent.click(screen.getByTestId(`email-snippet-option-${SAMPLE_SNIPPETS[0]!.id}`))
    const bodyEl = screen.getByLabelText('Message') as HTMLTextAreaElement
    expect(bodyEl.value).toBe(SAMPLE_SNIPPETS[0]!.body)
  })

  it('SnippetsQuickPop copies a single line with 1 click', async () => {
    const fetchMock = vi.fn(async () => makeJsonResponse({ snippets: SAMPLE_SNIPPETS, total_count: 2 }))
    const onClose = vi.fn()

    render(
      <SnippetsQuickPop
        open
        fetchImpl={fetchMock as unknown as typeof globalThis.fetch}
        onClose={onClose}
      />,
    )

    expect(await screen.findByText('Synthetic Office Address')).toBeTruthy()
    fireEvent.click(screen.getByTestId(`quickpop-copy-line-${SAMPLE_SNIPPETS[0]!.id}-0`))
    await waitFor(() => {
      expect(clipboardWriteMock).toHaveBeenCalledWith('Suite 402, Harbor View Plaza')
    })
  })

  it('dispatches nambox:unauthorized on HTTP 401 in snippets API client before throwing SnippetApiError', async () => {
    const unauthorizedListener = vi.fn()
    window.addEventListener('nambox:unauthorized', unauthorizedListener)
    try {
      const fetchMock = vi.fn(async () =>
        makeJsonResponse({ code: 'unauthorized', message: 'Session expired' }, 401),
      )
      await expect(
        listSnippets({}, { fetchImpl: fetchMock as unknown as typeof globalThis.fetch }),
      ).rejects.toBeInstanceOf(SnippetApiError)
      expect(unauthorizedListener).toHaveBeenCalledTimes(1)
    } finally {
      window.removeEventListener('nambox:unauthorized', unauthorizedListener)
    }
  })

  it('wipes sensitive clipboard on unmount and auth events, and reports clipboard write failure honestly', async () => {
    const fetchMock = vi.fn(async () => makeJsonResponse({ snippets: SAMPLE_SNIPPETS, total_count: 2 }))
    const { unmount } = render(
      <Snippets fetchImpl={fetchMock as unknown as typeof globalThis.fetch} />,
    )

    expect(await screen.findByText('Synthetic Bank Transfer')).toBeTruthy()

    // Copy sensitive line -> triggers unmount wipe
    fireEvent.click(screen.getByTestId(`snippet-copy-line-${SAMPLE_SNIPPETS[1]!.id}-1`))
    await waitFor(() => {
      expect(clipboardWriteMock).toHaveBeenCalledWith('IFSC: DEMO0001234')
    })

    // Logout event immediately wipes sensitive clipboard
    act(() => {
      window.dispatchEvent(new CustomEvent('nambox:logout'))
    })
    await waitFor(() => {
      expect(clipboardWriteMock).toHaveBeenCalledWith('')
    })
    unmount()

    // Failed clipboard write reports honest error without claiming Copied or starting countdown
    clipboardWriteMock.mockRejectedValueOnce(new Error('Clipboard permission denied'))
    const { unmount: unmount2 } = render(
      <Snippets fetchImpl={fetchMock as unknown as typeof globalThis.fetch} />,
    )
    expect(await screen.findByText('Synthetic Bank Transfer')).toBeTruthy()
    fireEvent.click(screen.getByTestId(`snippet-copy-line-${SAMPLE_SNIPPETS[1]!.id}-1`))
    const banner = await screen.findByTestId('snippets-copy-banner')
    expect(banner.textContent).toBe('Could not copy to clipboard')
    expect(banner.textContent).not.toContain('Copied')
    expect(banner.textContent).not.toContain('clearing')
    expect(banner.getAttribute('role')).toBe('alert')
    unmount2()
  })

  it('wipes Snippets and SnippetsQuickPop state on auth expiry/logout events', async () => {
    const fetchMock = vi.fn(async () => makeJsonResponse({ snippets: SAMPLE_SNIPPETS, total_count: 2 }))
    render(<Snippets fetchImpl={fetchMock as unknown as typeof globalThis.fetch} />)
    expect(await screen.findByText('Synthetic Office Address')).toBeTruthy()

    const searchInput = screen.getByTestId('snippets-search-input') as HTMLInputElement
    fireEvent.change(searchInput, { target: { value: 'marina' } })
    expect(searchInput.value).toBe('marina')

    act(() => {
      window.dispatchEvent(new CustomEvent(CF_REAUTH_EVENT))
    })
    await waitFor(() => {
      expect(screen.queryByText('Synthetic Office Address')).toBeNull()
      expect(searchInput.value).toBe('')
    })
  })

  it('ignores stale out-of-order loadSnippets response when newer load completes first', async () => {
    let resolveFirst!: (res: Response) => void
    let callCount = 0
    const fetchMock = vi.fn(() => {
      callCount += 1
      if (callCount === 1) {
        return new Promise<Response>((resolve) => {
          resolveFirst = resolve
        })
      }
      return Promise.resolve(makeJsonResponse({ snippets: [SAMPLE_SNIPPETS[1]!], total_count: 1 }))
    })

    const { rerender } = render(
      <Snippets refreshTick={0} fetchImpl={fetchMock as unknown as typeof globalThis.fetch} />,
    )

    // Trigger second load while first is still in flight
    rerender(<Snippets refreshTick={1} fetchImpl={fetchMock as unknown as typeof globalThis.fetch} />)
    expect(await screen.findByText('Synthetic Bank Transfer')).toBeTruthy()
    expect(screen.queryByText('Synthetic Office Address')).toBeNull()

    // Now resolve the older first request — it must NOT overwrite newer state
    await act(async () => {
      resolveFirst(makeJsonResponse({ snippets: [SAMPLE_SNIPPETS[0]!], total_count: 1 }))
      await Promise.resolve()
    })
    expect(screen.getByText('Synthetic Bank Transfer')).toBeTruthy()
    expect(screen.queryByText('Synthetic Office Address')).toBeNull()
  })

  it('traps Tab focus inside SnippetsQuickPop and restores previous focus on close', async () => {
    const fetchMock = vi.fn(async () => makeJsonResponse({ snippets: SAMPLE_SNIPPETS, total_count: 2 }))
    const triggerBtn = document.createElement('button')
    triggerBtn.textContent = 'Trigger'
    document.body.appendChild(triggerBtn)
    triggerBtn.focus()
    expect(document.activeElement).toBe(triggerBtn)

    try {
      const { rerender } = render(
        <SnippetsQuickPop
          open
          fetchImpl={fetchMock as unknown as typeof globalThis.fetch}
          onClose={() => {}}
        />,
      )
      expect(await screen.findByText('Synthetic Office Address')).toBeTruthy()

      const dialog = screen.getByTestId('snippets-quickpop')
      const closeBtn = screen.getByRole('button', { name: 'Close snippets quick-pop' })
      const manageBtn = screen.getByTestId('snippets-quickpop-manage')
      manageBtn.focus()
      const notCanceled = fireEvent.keyDown(dialog, { key: 'Tab' })
      expect(notCanceled).toBe(false)
      // Wrapped around to first focusable inside dialog (Close button)
      expect(document.activeElement).toBe(closeBtn)

      rerender(
        <SnippetsQuickPop
          open={false}
          fetchImpl={fetchMock as unknown as typeof globalThis.fetch}
          onClose={() => {}}
        />,
      )
      expect(document.activeElement).toBe(triggerBtn)
    } finally {
      triggerBtn.remove()
    }
  })

  it('reuses the same Idempotency-Key across retries of the same create intent', async () => {
    const seenKeys: string[] = []
    let postAttempt = 0
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const method = (init?.method ?? 'GET').toUpperCase()
      if (method === 'GET') {
        return makeJsonResponse({ snippets: [], total_count: 0 })
      }
      if (method === 'POST' && String(input).endsWith('/api/v1/snippets')) {
        postAttempt += 1
        const headers = new Headers(init?.headers)
        const key = headers.get('idempotency-key') ?? ''
        seenKeys.push(key)
        if (postAttempt === 1) {
          return makeJsonResponse({ code: 'temp_error', message: 'Temporary failure' }, 500)
        }
        return makeJsonResponse({ snippet: SAMPLE_SNIPPETS[0]! }, 201)
      }
      return makeJsonResponse({}, 404)
    })

    render(<Snippets fetchImpl={fetchMock as unknown as typeof globalThis.fetch} />)
    await screen.findByTestId('snippets-empty')

    fireEvent.click(screen.getByTestId('snippets-new-btn'))
    fireEvent.change(screen.getByLabelText('Title'), { target: { value: 'Retry Test' } })
    fireEvent.change(screen.getByLabelText(/Lines/), { target: { value: 'Line 1' } })

    // First attempt fails
    fireEvent.click(screen.getByTestId('snippets-save-btn'))
    expect(await screen.findByTestId('snippets-form-error')).toBeTruthy()

    // Retry without editing inputs -> must reuse identical Idempotency-Key
    fireEvent.click(screen.getByTestId('snippets-save-btn'))
    expect(await screen.findByText('Synthetic Office Address')).toBeTruthy()

    expect(seenKeys.length).toBe(2)
    expect(seenKeys[0]).toBeTruthy()
    expect(seenKeys[1]).toBe(seenKeys[0])
  })

  it('syncs workspace filter on initialWorkspace prop change, omits clinical/vault workspaces from form, and ignores post-wipe create completion', async () => {
    let resolveCreate!: (res: Response) => void
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const method = (init?.method ?? 'GET').toUpperCase()
      if (method === 'GET') {
        return makeJsonResponse({ snippets: SAMPLE_SNIPPETS, total_count: 2 })
      }
      if (method === 'POST' && String(input).endsWith('/api/v1/snippets')) {
        return new Promise<Response>((resolve) => {
          resolveCreate = resolve
        })
      }
      return makeJsonResponse({}, 404)
    })

    const { rerender } = render(
      <Snippets
        workspaces={[
          { key: 'company', label: 'Company' },
          { key: 'personal', label: 'Personal' },
          { key: 'clinic', label: 'Clinic' },
        ]}
        initialWorkspace="Company"
        fetchImpl={fetchMock as unknown as typeof globalThis.fetch}
      />,
    )

    expect(await screen.findByText('Synthetic Office Address')).toBeTruthy()
    expect(screen.queryByText('Synthetic Bank Transfer')).toBeNull()

    // Route query param change updates workspaceFilter while mounted
    rerender(
      <Snippets
        workspaces={[
          { key: 'company', label: 'Company' },
          { key: 'personal', label: 'Personal' },
          { key: 'clinic', label: 'Clinic' },
        ]}
        initialWorkspace="Personal"
        fetchImpl={fetchMock as unknown as typeof globalThis.fetch}
      />,
    )
    expect(screen.getByText('Synthetic Bank Transfer')).toBeTruthy()
    expect(screen.queryByText('Synthetic Office Address')).toBeNull()

    // Clinic workspace is excluded from snippet workspace choices
    const wsSelect = screen.getByTestId('snippets-workspace-filter') as HTMLSelectElement
    const optionValues = Array.from(wsSelect.options).map((o) => o.value)
    expect(optionValues).toContain('Company')
    expect(optionValues).toContain('Personal')
    expect(optionValues).not.toContain('Clinic')

    // Start create, then fire CF_REAUTH_EVENT before create resolves -> stale completion must NOT restore items
    fireEvent.click(screen.getByTestId('snippets-new-btn'))
    fireEvent.change(screen.getByLabelText('Title'), { target: { value: 'Delayed Create' } })
    fireEvent.change(screen.getByLabelText(/Lines/), { target: { value: 'Line 1' } })
    fireEvent.click(screen.getByTestId('snippets-save-btn'))

    act(() => {
      window.dispatchEvent(new CustomEvent(CF_REAUTH_EVENT))
    })

    await act(async () => {
      resolveCreate(makeJsonResponse({ snippet: SAMPLE_SNIPPETS[0]! }, 201))
      await Promise.resolve()
    })
    expect(screen.queryByText('Synthetic Office Address')).toBeNull()
  })

  it('preserves sensitive clipboard on unmount when auto-clear is off, and keeps sensitive ownership when clear fails', async () => {
    const fetchMock = vi.fn(async () => makeJsonResponse({ snippets: SAMPLE_SNIPPETS, total_count: 2 }))
    const { unmount } = render(
      <Snippets fetchImpl={fetchMock as unknown as typeof globalThis.fetch} />,
    )
    expect(await screen.findByText('Synthetic Bank Transfer')).toBeTruthy()

    // Disable auto-clear, copy sensitive line, then unmount -> should NOT wipe clipboard
    fireEvent.click(screen.getByTestId('snippets-autoclear-toggle'))
    fireEvent.click(screen.getByTestId(`snippet-copy-line-${SAMPLE_SNIPPETS[1]!.id}-1`))
    await waitFor(() => {
      expect(clipboardWriteMock).toHaveBeenCalledWith('IFSC: DEMO0001234')
    })
    clipboardWriteMock.mockClear()
    unmount()
    expect(clipboardWriteMock).not.toHaveBeenCalledWith('')

    // On auth logout, sensitive clipboard IS wiped; if clear fails once, ownership is retained for retry
    clipboardWriteMock.mockRejectedValueOnce(new Error('denied'))
    act(() => {
      window.dispatchEvent(new CustomEvent('nambox:logout'))
    })
    await waitFor(() => {
      expect(clipboardWriteMock).toHaveBeenCalledWith('')
    })

    clipboardWriteMock.mockClear()
    clipboardWriteMock.mockResolvedValueOnce(undefined)
    act(() => {
      window.dispatchEvent(new CustomEvent('nambox:logout'))
    })
    await waitFor(() => {
      expect(clipboardWriteMock).toHaveBeenCalledWith('')
    })
  })

  it('moves focus to Message textarea after inserting a snippet in EmailTab', async () => {
    render(
      <EmailTab
        workspaces={['Company']}
        initialWorkspace="Company"
        sendAsIdentities={[
          {
            workspace: 'Company',
            address: 'desk@synthetic-company.test',
            display_name: 'Synthetic Desk',
            verified: true,
          },
        ]}
        snippets={SAMPLE_SNIPPETS}
      />,
    )

    fireEvent.click(screen.getByTestId('email-insert-snippet-btn'))
    fireEvent.click(screen.getByTestId(`email-snippet-option-${SAMPLE_SNIPPETS[0]!.id}`))
    const bodyEl = screen.getByLabelText('Message') as HTMLTextAreaElement
    expect(document.activeElement).toBe(bodyEl)
  })

  it('re-enables Move Up/Down buttons when a delete completes while reorder is in flight', async () => {
    const thirdSnippet: SnippetItem = {
      ...SAMPLE_SNIPPETS[0]!,
      id: '0190f200-0000-7000-8000-000000000003',
      version_id: '0190f200-0000-7000-8000-000000000103',
      title: 'Third Snippet',
      order_index: 2,
    }
    const initial = [...SAMPLE_SNIPPETS, thirdSnippet]
    let resolveReorder!: (res: Response) => void

    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input)
      const method = (init?.method ?? 'GET').toUpperCase()
      if (method === 'GET') {
        return makeJsonResponse({ snippets: initial, total_count: initial.length })
      }
      if (method === 'POST' && url.endsWith('/api/v1/snippets/reorder')) {
        return new Promise<Response>((resolve) => {
          resolveReorder = resolve
        })
      }
      if (method === 'DELETE' && url.includes('/api/v1/snippets/')) {
        const id = url.split('/').pop()!
        return makeJsonResponse({ id, trashed: true })
      }
      return makeJsonResponse({}, 404)
    })

    render(<Snippets fetchImpl={fetchMock as unknown as typeof globalThis.fetch} />)
    expect(await screen.findByText('Third Snippet')).toBeTruthy()

    // Start reorder (Move Down on card 0)
    fireEvent.click(screen.getByTestId(`snippet-move-down-${SAMPLE_SNIPPETS[0]!.id}`))
    const moveDownBtnAfterStart = screen.getByTestId(`snippet-move-down-${SAMPLE_SNIPPETS[1]!.id}`) as HTMLButtonElement
    expect(moveDownBtnAfterStart.disabled).toBe(true)

    // Delete card 2 while reorder is still in flight (bumps mutationGenRef)
    fireEvent.click(screen.getByTestId(`snippet-delete-${thirdSnippet.id}`))
    await waitFor(() => {
      expect(screen.queryByText('Third Snippet')).toBeNull()
    })

    // Resolve reorder -> Move buttons must re-enable cleanly AND deleted card must stay deleted
    await act(async () => {
      resolveReorder(makeJsonResponse({ snippets: initial, total_count: initial.length }))
      await Promise.resolve()
    })

    expect(screen.queryByText('Third Snippet')).toBeNull()
    const topMoveDownBtn = screen.getByTestId(`snippet-move-down-${SAMPLE_SNIPPETS[1]!.id}`) as HTMLButtonElement
    expect(topMoveDownBtn.disabled).toBe(false)
  })

  it('preserves sensitive clipboard ownership and countdown when ordinary copy A overlaps with later sensitive copy B settling A then B', async () => {
    let resolveA!: () => void
    let resolveB!: () => void
    let writeCall = 0
    clipboardWriteMock.mockImplementation(() => {
      writeCall += 1
      if (writeCall === 1) {
        return new Promise<void>((resolve) => { resolveA = resolve })
      }
      if (writeCall === 2) {
        return new Promise<void>((resolve) => { resolveB = resolve })
      }
      return Promise.resolve()
    })

    const fetchMock = vi.fn(async () => makeJsonResponse({ snippets: SAMPLE_SNIPPETS, total_count: 2 }))
    render(<Snippets fetchImpl={fetchMock as unknown as typeof globalThis.fetch} />)
    expect(await screen.findByText('Synthetic Bank Transfer')).toBeTruthy()

    // Start ordinary copy A, then sensitive copy B before A settles
    fireEvent.click(screen.getByTestId(`snippet-copy-line-${SAMPLE_SNIPPETS[0]!.id}-0`))
    fireEvent.click(screen.getByTestId(`snippet-copy-line-${SAMPLE_SNIPPETS[1]!.id}-1`))

    // Settle A first, then B
    await act(async () => {
      resolveA()
      await Promise.resolve()
    })
    await act(async () => {
      resolveB()
      await Promise.resolve()
    })

    // B must own the clipboard with active 30s countdown and clear on logout
    const banner = await screen.findByTestId('snippets-copy-banner')
    expect(banner.textContent).toContain('clearing clipboard in 30s')

    act(() => {
      window.dispatchEvent(new CustomEvent('nambox:logout'))
    })
    await waitFor(() => {
      expect(clipboardWriteMock).toHaveBeenCalledWith('')
    })
  })

  it('rejects an older save response for the same snippet when a newer save already committed', async () => {
    let resolveFirstSave!: (res: Response) => void
    let resolveSecondSave!: (res: Response) => void
    let patchCount = 0

    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const method = (init?.method ?? 'GET').toUpperCase()
      if (method === 'GET') {
        return makeJsonResponse({ snippets: [SAMPLE_SNIPPETS[0]!], total_count: 1 })
      }
      if (method === 'PATCH') {
        patchCount += 1
        return new Promise<Response>((resolve) => {
          if (patchCount === 1) resolveFirstSave = resolve
          else resolveSecondSave = resolve
        })
      }
      return makeJsonResponse({}, 404)
    })

    render(<Snippets fetchImpl={fetchMock as unknown as typeof globalThis.fetch} />)
    expect(await screen.findByText('Synthetic Office Address')).toBeTruthy()

    // Start save A
    fireEvent.click(screen.getByTestId(`snippet-edit-${SAMPLE_SNIPPETS[0]!.id}`))
    fireEvent.change(screen.getByLabelText('Title'), { target: { value: 'Title A (Older)' } })
    fireEvent.click(screen.getByTestId('snippets-save-btn'))

    // Reopen editor while save A is pending and start save B
    fireEvent.click(screen.getByTestId(`snippet-edit-${SAMPLE_SNIPPETS[0]!.id}`))
    fireEvent.change(screen.getByLabelText('Title'), { target: { value: 'Title B (Newer)' } })
    fireEvent.click(screen.getByTestId('snippets-save-btn'))

    // Resolve B first, then A
    await act(async () => {
      resolveSecondSave(makeJsonResponse({ snippet: { ...SAMPLE_SNIPPETS[0]!, title: 'Title B (Newer)' } }))
      await Promise.resolve()
    })
    expect(await screen.findByText('Title B (Newer)')).toBeTruthy()

    await act(async () => {
      resolveFirstSave(makeJsonResponse({ snippet: { ...SAMPLE_SNIPPETS[0]!, title: 'Title A (Older)' } }))
      await Promise.resolve()
    })
    // Newer Title B must remain intact; older Title A must not overwrite it
    expect(screen.getByText('Title B (Newer)')).toBeTruthy()
    expect(screen.queryByText('Title A (Older)')).toBeNull()
  })
})
