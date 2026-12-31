// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { fixedClock } from '../api/clock'
import { StandInApi } from '../api/standin/StandInApi'
import { ApiProvider, useApi } from './ApiContext'
import { AppFrame } from './AppFrame'
import { navigate, workspacePath } from './router'

async function renderAt(path: string, prepare?: (api: StandInApi) => Promise<void>) {
  window.history.replaceState({}, '', path)
  const api = await StandInApi.create({ clock: fixedClock('2026-12-14T09:00:00Z') })
  if (prepare) await prepare(api)
  render(
    <ApiProvider api={api}>
      <AppFrame />
    </ApiProvider>,
  )
  return api
}

beforeEach(() => {
  window.localStorage.clear()
  // Default tests assume 1440px Desktop viewport (jsdom defaults to 1024px which is Laptop auto-collapse).
  vi.stubGlobal('matchMedia', (query: string) => ({
    matches: false,
    media: query,
    addEventListener: () => {},
    removeEventListener: () => {},
  }))
})
afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

describe('AppFrame', () => {
  it('/ redirects to /inbox and retired V1 routes redirect cleanly', async () => {
    await renderAt('/')
    expect(window.location.pathname).toBe('/inbox')
    expect(await screen.findByRole('heading', { name: /Inbox/ })).toBeTruthy()
  })

  it('sidebar lists the V2-33 primary places in order including Snoozed, Calendar, and Finance', async () => {
    await renderAt('/inbox')
    const nav = screen.getByRole('navigation', { name: 'Places' })
    const ordered = Array.from(nav.querySelectorAll('a, button')).map((el) => el.getAttribute('aria-label') ?? el.textContent)
    expect(ordered).toEqual(['Inbox', 'Outbox', 'MyBox', 'Snoozed', 'Calendar', 'Finance'])
    expect(within(nav).getByRole('link', { name: 'Inbox' }).getAttribute('aria-current')).toBe('page')
    expect(screen.getByTestId('nav-snoozed').getAttribute('href')).toBe('/snoozed')
    expect(screen.getByTestId('nav-calendar').getAttribute('href')).toBe('/calendar')
    expect(screen.getByTestId('nav-finance').getAttribute('href')).toBe('/finance')
  })

  it('Finance sidebar link navigates to /finance, displays live pending badge, and hides when Accounting pack is disabled', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      if (String(input).includes('/api/v1/zoho/deals')) {
        return new Response(JSON.stringify({
          deals: [
            {
              record_id: 'deal-1',
              version_id: 'v-1',
              title: 'Harbour Diagnostic Order',
              customer_name: 'Harbour Diagnostic',
              stage: 'quoted',
              margin: {
                sale_amount_paise: 500_000,
                vendor_cost_paise: 350_000,
                gst_fees_paise: 90_000,
                net_margin_paise: 60_000,
                margin_percent_bps: 1200,
              },
              invoice_number: 'HDS-101',
              po_number: null,
              phone_context_note: null,
              zoho_filing_proposal_id: null,
              zoho_filing_state: 'not_proposed',
              zoho_filing_receipt: null,
              completed_at: null,
              notes: '',
              workspace: 'Company A/c',
            },
          ],
          has_more: false,
          stages: ['quoted'],
        }), { status: 200, headers: { 'Content-Type': 'application/json' } })
      }
      return new Response('{}', { status: 404 })
    })
    try {
      await renderAt('/inbox')
      expect(await screen.findByTestId('nav-badge-finance')).toBeTruthy()
      expect(screen.getByTestId('nav-badge-finance').textContent).toBe('1')
      fireEvent.click(screen.getByTestId('nav-finance'))
      expect(window.location.pathname).toBe('/finance')
      expect(await screen.findByRole('heading', { name: 'Finance' })).toBeTruthy()

      // Toggle Accounting pack off in Settings -> Finance link disappears from sidebar
      fireEvent.click(screen.getAllByRole('link', { name: 'Settings' })[0]!)
      fireEvent.click(await screen.findByTestId('accounting-pack-off'))
      expect(screen.queryByTestId('nav-finance')).toBeNull()
    } finally {
      fetchSpy.mockRestore()
    }
  })

  it('Snoozed sidebar link navigates to /snoozed and displays live badge count', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      if (String(input).includes('/api/v1/views/snoozed')) {
        return new Response(JSON.stringify({
          total_count: 2,
          items: [
            {
              id: 'snz-1',
              title: 'Follow up with supplier',
              sender: 'desk@supplier.example',
              snoozed_until: '2026-12-29T09:00:00Z',
              snooze_note: 'Morning check',
            },
          ],
        }), { status: 200, headers: { 'Content-Type': 'application/json' } })
      }
      return new Response('{}', { status: 404 })
    })
    try {
      await renderAt('/inbox')
      expect(await screen.findByTestId('nav-badge-snoozed')).toBeTruthy()
      expect(screen.getByTestId('nav-badge-snoozed').textContent).toBe('2')
      fireEvent.click(screen.getByTestId('nav-snoozed'))
      expect(window.location.pathname).toBe('/snoozed')
      expect(await screen.findByRole('heading', { name: 'Snoozed' })).toBeTruthy()
    } finally {
      fetchSpy.mockRestore()
    }
  })

  it('Calendar sidebar link navigates to /calendar and displays live badge count', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      if (String(input).includes('/api/v1/calendar/events')) {
        return new Response(JSON.stringify({
          total_count: 3,
          items: [
            {
              id: 'cal-1',
              title: 'Quarterly Tax Review',
              start_at: '2026-12-30T09:00:00Z',
              is_phi: false,
            },
          ],
        }), { status: 200, headers: { 'Content-Type': 'application/json' } })
      }
      return new Response('{}', { status: 404 })
    })
    try {
      await renderAt('/inbox')
      expect(await screen.findByTestId('nav-badge-calendar')).toBeTruthy()
      expect(screen.getByTestId('nav-badge-calendar').textContent).toBe('3')
      fireEvent.click(screen.getByTestId('nav-calendar'))
      expect(window.location.pathname).toBe('/calendar')
      expect(await screen.findByRole('heading', { name: 'Calendar' })).toBeTruthy()
      const mobileNav = screen.getByRole('navigation', { name: 'Mobile navigation' })
      expect(within(mobileNav).getAllByRole('link').length).toBeLessThanOrEqual(5)
    } finally {
      fetchSpy.mockRestore()
    }
  })

  it('sidebar groups Devices, Study, and Audit under Settings utility and retires top-level V1 routes', async () => {
    await renderAt('/inbox')
    const nav = screen.getByRole('navigation', { name: 'Settings links' })
    const links = within(nav).getAllByRole('link').map((el) => [el.getAttribute('aria-label'), el.getAttribute('href')])
    expect(links).toEqual([
      ['Vault', '/vault'],
      ['Devices', '/devices'],
      ['Study', '/study'],
      ['Audit', '/audit'],
    ])
    fireEvent.click(within(nav).getByRole('link', { name: 'Audit' }))
    expect(await screen.findByRole('heading', { name: 'Audit' })).toBeTruthy()
    expect(screen.getByRole('navigation', { name: 'Places' }).querySelector('a[href="/inbox"]')).toBeTruthy()
  })

  it('workspaces dropdown lists canonical taxonomy workspaces (excluding archived) and navigates to /workspaces/:id', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      if (String(input).includes('/api/v1/settings/taxonomy')) {
        return new Response(JSON.stringify({
          workspaces: [
            { id: 'ws-clinic', name: 'Clinic', color: '#E8F0FE', archived: false },
            { id: 'ws-home-bills', name: 'Home & Bills', color: '#FDEFD0', archived: false },
            { id: 'ws-old', name: 'Archived WS', color: '#EEEEEE', archived: true },
          ],
          nb_labels: [{ id: 'lbl-reply', name: 'Needs reply', color: '#E8F0FE', archived: false }],
          tags: [{ id: 'tag-invoices', name: 'Invoices', color: '#FDEFD0', archived: false }],
        }), { status: 200, headers: { 'Content-Type': 'application/json' } })
      }
      return new Response('{}', { status: 404 })
    })
    try {
      await renderAt('/inbox')
      const wsSelect = (await screen.findByTestId('sidebar-workspace-select')) as HTMLSelectElement
      await waitFor(() => {
        const optionTexts = Array.from(wsSelect.options).map((o) => o.text)
        expect(optionTexts).toContain('Clinic')
        expect(optionTexts).toContain('Home & Bills')
      })
      const optionTexts = Array.from(wsSelect.options).map((o) => o.text)
      expect(optionTexts).not.toContain('Archived WS')
      fireEvent.change(wsSelect, { target: { value: 'ws-home-bills' } })
      expect(window.location.pathname).toBe('/workspaces/ws-home-bills')
      expect(await screen.findByRole('heading', { name: 'Home & Bills' })).toBeTruthy()
    } finally {
      fetchSpy.mockRestore()
    }
  })

  it('Outbox link navigates', async () => {
    await renderAt('/today')
    fireEvent.click(within(screen.getByRole('navigation', { name: 'Places' })).getByRole('link', { name: 'Outbox' }))
    expect(window.location.pathname).toBe('/outbox')
    expect(await screen.findByRole('heading', { name: 'Outbox' })).toBeTruthy()
  })

  it('footer replaces literal [YOUR NAME] / YN placeholder with clean Owner / NB fallback', async () => {
    await renderAt('/today')
    expect(await screen.findByText('Owner')).toBeTruthy()
    expect(screen.getByTestId('sidebar-avatar').textContent).toBe('NB')
    expect(screen.queryByText('[YOUR NAME]')).toBeNull()
  })

  it('kill switch dot appears when on', async () => {
    await renderAt('/today', async (api) => {
      await api.setKillSwitch(true, 'test-key-1')
    })
    expect(await screen.findByTestId('kill-switch-on')).toBeTruthy()
  })

  it('no kill switch dot when off', async () => {
    await renderAt('/today')
    await screen.findByText('Owner')
    expect(screen.queryByTestId('kill-switch-on')).toBeNull()
  })

  it('kill switch link is named for its state', async () => {
    await renderAt('/today', async (api) => {
      await api.setKillSwitch(true, 'test-key-2')
    })
    expect(await screen.findByRole('link', { name: 'Kill switch (on)' })).toBeTruthy()
  })

  it('kill switch shows an unknown marker when the state cannot be read', async () => {
    window.history.replaceState({}, '', '/today')
    const api = await StandInApi.create({ clock: fixedClock('2026-12-14T09:00:00Z') })
    api.getKillSwitch = () => Promise.reject(new Error('unreachable'))
    render(
      <ApiProvider api={api}>
        <AppFrame />
      </ApiProvider>,
    )
    expect(await screen.findByTestId('kill-switch-unknown')).toBeTruthy()
    expect(screen.queryByTestId('kill-switch-on')).toBeNull()
    expect(screen.getByRole('link', { name: 'Kill switch (state unknown)' })).toBeTruthy()
  })

  it('two preference changes in one tick both persist', async () => {
    await renderAt('/today')
    act(() => {
      fireEvent.click(screen.getByRole('button', { name: 'Theme' }))
      fireEvent.click(screen.getByRole('button', { name: 'Collapse the sidebar' }))
    })
    const saved = window.localStorage.getItem('nambox.ui-preferences') ?? ''
    expect(saved).toContain('"theme":"light"')
    expect(saved).toContain('"sidebarCollapsed":true')
  })

  it('trailing slash is the same path', async () => {
    await renderAt('/mybox/')
    expect(await screen.findByRole('heading', { name: 'MyBox' })).toBeTruthy()
  })

  it('below 900px the sidebar starts collapsed and Expand opens it without touching the stored choice', async () => {
    vi.stubGlobal('matchMedia', (query: string) => ({
      matches: query.includes('max-width'), media: query,
      addEventListener: () => {}, removeEventListener: () => {},
    }))
    try {
      await renderAt('/mybox')
      expect(screen.queryByTestId('sidebar-subtitle')).toBeNull()
      fireEvent.click(screen.getByRole('button', { name: 'Expand the sidebar' }))
      expect(screen.getByTestId('sidebar-subtitle').textContent).toBe('One inbox, one outbox')
      expect(window.localStorage.getItem('nambox.ui-preferences')).toBeNull()
      fireEvent.click(screen.getByRole('button', { name: 'Collapse the sidebar' }))
      expect(screen.queryByTestId('sidebar-subtitle')).toBeNull()
      expect(window.localStorage.getItem('nambox.ui-preferences')).toBeNull()
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it.each([
    ['/inbox', /^Inbox/, '/inbox'],
    ['/mybox', /^MyBox$/, '/mybox'],
    ['/outbox', /^Outbox$/, '/outbox'],
    ['/today', /^MyBox$/, '/mybox'],
    ['/approvals', /^Outbox$/, '/outbox'],
    ['/cleanup', /^Inbox/, '/inbox'],
    ['/rules', /^Outbox$/, '/outbox'],
    ['/setup', /^First-run setup$/, '/setup'],
  ])('%s renders %s at %s', async (path, title, expectedPath) => {
    await renderAt(path)
    expect(await screen.findByRole('heading', { name: title })).toBeTruthy()
    expect(window.location.pathname).toBe(expectedPath)
  })

  it('unknown path shows Not found', async () => {
    await renderAt('/nowhere')
    expect(screen.getByText('Not found')).toBeTruthy()
    expect(within(screen.getByRole('main')).getByRole('link', { name: 'Inbox' })).toBeTruthy()
  })

  it('theme button cycles light, dark, system and saves', async () => {
    await renderAt('/mybox')
    const btn = screen.getByRole('button', { name: 'Theme' })
    fireEvent.click(btn) // system -> light
    expect(document.documentElement.dataset.theme).toBe('light')
    fireEvent.click(btn) // light -> dark
    expect(document.documentElement.dataset.theme).toBe('dark')
    expect(window.localStorage.getItem('nambox.ui-preferences')).toContain('"dark"')
  })

  it('collapse button toggles and saves the preference', async () => {
    await renderAt('/mybox')
    fireEvent.click(screen.getByRole('button', { name: 'Collapse the sidebar' }))
    expect(window.localStorage.getItem('nambox.ui-preferences')).toContain('"sidebarCollapsed":true')
    expect(screen.queryByTestId('sidebar-subtitle')).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Expand the sidebar' }))
    expect(screen.getByTestId('sidebar-subtitle').textContent).toBe('One inbox, one outbox')
    expect(window.localStorage.getItem('nambox.ui-preferences')).toContain('"sidebarCollapsed":false')
  })
})

describe('AppFrame, PR 34 review', () => {
  it('still renders when the browser blocks localStorage', async () => {
    const blocked = vi.spyOn(window, 'localStorage', 'get').mockImplementation(() => {
      throw new DOMException('Storage is blocked', 'SecurityError')
    })
    try {
      await renderAt('/mybox')
      expect(await screen.findByRole('heading', { name: 'MyBox' })).toBeTruthy()
      fireEvent.click(screen.getByRole('button', { name: 'Theme' }))
      expect(document.documentElement.dataset.theme).toBe('light')
    } finally {
      blocked.mockRestore()
    }
  })

  it('an OS theme change follows the live session choice, not the stored one', async () => {
    let osDark = false
    const listeners: Array<() => void> = []
    vi.stubGlobal('matchMedia', (query: string) => ({
      get matches() { return query.includes('prefers-color-scheme') ? osDark : false },
      media: query,
      addEventListener: (_: string, fn: () => void) => { if (query.includes('prefers-color-scheme')) listeners.push(fn) },
      removeEventListener: () => {},
    }))
    try {
      await renderAt('/mybox')
      // Stored theme is system; the OS turning dark applies dark.
      osDark = true
      act(() => listeners.forEach((fn) => fn()))
      expect(document.documentElement.dataset.theme).toBe('dark')
      // Choose light for this visit; the OS flipping again must not undo it.
      fireEvent.click(screen.getByRole('button', { name: 'Theme' }))
      expect(document.documentElement.dataset.theme).toBe('light')
      osDark = false
      act(() => listeners.forEach((fn) => fn()))
      osDark = true
      act(() => listeners.forEach((fn) => fn()))
      expect(document.documentElement.dataset.theme).toBe('light')
    } finally {
      vi.unstubAllGlobals()
    }
  })
})

describe('AppFrame, reads refresh after writes', () => {
  function KillSwitchButton() {
    const api = useApi()
    return (
      <button type="button" onClick={() => void api.setKillSwitch(true, 'write-refresh-1')}>
        Switch off sending
      </button>
    )
  }

  it('a write through the api from context updates the sidebar without a route change', async () => {
    window.history.replaceState({}, '', '/mybox')
    const api = await StandInApi.create({ clock: fixedClock('2026-12-14T09:00:00Z') })
    render(
      <ApiProvider api={api}>
        <AppFrame />
        <KillSwitchButton />
      </ApiProvider>,
    )
    await screen.findByText('Owner')
    expect(screen.queryByTestId('kill-switch-on')).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Switch off sending' }))
    expect(await screen.findByTestId('kill-switch-on')).toBeTruthy()
    expect(window.location.pathname).toBe('/mybox')
  })

  it('when requireAuth is true, gates the workspace behind Login until authenticated', async () => {
    window.history.replaceState({}, '', '/today')
    const api = await StandInApi.create({ clock: fixedClock('2026-12-14T09:00:00Z') })
    const unauthFetch = vi.fn<typeof fetch>(async () =>
      new Response(JSON.stringify({ authenticated: false, has_passkeys: true }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      }),
    )
    const { unmount } = render(
      <ApiProvider api={api}>
        <AppFrame requireAuth authFetchImpl={unauthFetch} />
      </ApiProvider>,
    )
    expect(await screen.findByRole('button', { name: /sign in with passkey/i })).toBeTruthy()
    expect(screen.queryByText('Owner')).toBeNull()
    unmount()

    const authedFetch = vi.fn<typeof fetch>(async () =>
      new Response(JSON.stringify({ authenticated: true, has_passkeys: true }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      }),
    )
    render(
      <ApiProvider api={api}>
        <AppFrame requireAuth authFetchImpl={authedFetch} />
      </ApiProvider>,
    )
    expect(await screen.findByText('Owner')).toBeTruthy()
  })
})

describe('GB3 shell: ⌘K palette, Last pulled, Gmail tabs, + New & SwrCache', () => {
  it('opens CommandPalette via Ctrl+K, navigates with keyboard, and closes on Escape', async () => {
    await renderAt('/today')
    fireEvent.keyDown(window, { key: 'k', ctrlKey: true })
    const dialog = await screen.findByRole('dialog', { name: 'Search NamBox' })
    const input = within(dialog).getByRole('combobox')
    fireEvent.change(input, { target: { value: 'Promotions' } })
    fireEvent.keyDown(input, { key: 'ArrowDown' })
    fireEvent.keyDown(input, { key: 'ArrowUp' })
    fireEvent.keyDown(input, { key: 'Enter' })

    expect(window.location.pathname).toBe('/inbox')
    expect(window.location.search).toBe('?tab=promotions')
    expect(screen.queryByRole('dialog', { name: 'Search NamBox' })).toBeNull()

    // Reopen with Meta+K and close with Escape.
    fireEvent.keyDown(window, { key: 'k', metaKey: true })
    expect(await screen.findByRole('dialog', { name: 'Search NamBox' })).toBeTruthy()
    fireEvent.keyDown(within(screen.getByRole('dialog', { name: 'Search NamBox' })).getByRole('combobox'), { key: 'Escape' })
    expect(screen.queryByRole('dialog', { name: 'Search NamBox' })).toBeNull()
  })

  it('renders single unified Inbox tab bar (Needs you | Ready to approve | Promotions / Updates | Bin | Spam) with read-only banners and sidebar label dropdown', async () => {
    await renderAt('/inbox')
    const tablist = await screen.findByRole('tablist', { name: 'Mail tabs' })
    expect(within(tablist).getByRole('tab', { name: /Needs you/i })).toBeTruthy()
    expect(within(tablist).getByRole('tab', { name: /Ready to approve/i })).toBeTruthy()
    expect(within(tablist).getByRole('tab', { name: /Promotions \/ Updates/i })).toBeTruthy()
    expect(within(tablist).getByRole('tab', { name: 'Bin' })).toBeTruthy()
    expect(within(tablist).getByRole('tab', { name: 'Spam' })).toBeTruthy()

    fireEvent.click(within(tablist).getByRole('tab', { name: 'Bin' }))
    expect(await screen.findByTestId('mail-readonly-banner')).toBeTruthy()
    expect(screen.getByTestId('mail-readonly-banner').textContent).toContain('Restore to Inbox')

    fireEvent.click(within(tablist).getByRole('tab', { name: 'Spam' }))
    expect(screen.getByTestId('mail-readonly-banner').textContent).toContain('Not Spam')

    fireEvent.click(within(tablist).getByRole('tab', { name: /Needs you/i }))
    expect(screen.queryByTestId('mail-readonly-banner')).toBeNull()

    const labelSelect = await screen.findByTestId('sidebar-email-label-select')
    fireEvent.change(labelSelect, { target: { value: 'Company' } })
    expect(window.location.search).toContain('email_label=Company')
  })

  it('renders Last pulled status chip and triggers manual sync on Refresh', async () => {
    window.history.replaceState({}, '', '/today')
    const api = await StandInApi.create({ clock: fixedClock('2026-12-14T09:00:00Z') })
    const syncSpy = vi.spyOn(api, 'syncMail')
    const fiveMinAgo = new Date(Date.now() - 5 * 60_000 - 10_000).toISOString()
    render(
      <ApiProvider api={api}>
        <AppFrame
          mailV2Api={{
            getSyncStatus: async () => ({
              lastPulledAt: fiveMinAgo,
              syncing: false,
              lastError: null,
            }),
            listLabels: async () => ['Clinic'],
          }}
        />
      </ApiProvider>,
    )
    const chip = await screen.findByTestId('last-pulled-chip')
    expect(chip.textContent).toContain('Last pulled: 5m ago')

    fireEvent.click(screen.getByRole('button', { name: 'Refresh mail' }))
    expect(syncSpy).toHaveBeenCalledTimes(1)
    expect(await screen.findByText(/Last pulled:\s*Just now/i)).toBeTruthy()
  })

  it('opens non-mutating + New dialog and closes on Escape', async () => {
    await renderAt('/today')
    fireEvent.click(screen.getByRole('button', { name: 'New item' }))
    const dialog = await screen.findByRole('dialog', { name: 'New item' })
    expect(dialog.textContent).toContain('Nothing is sent or changed in Gmail without your approval.')
    fireEvent.keyDown(window, { key: 'Escape' })
    expect(screen.queryByRole('dialog', { name: 'New item' })).toBeNull()
  })

  it('routes legacy /devices, /study, /audit, and /mybox cleanly and adopts SwrCache wipe on logout/401/erase', async () => {
    await renderAt('/mybox')
    expect(await screen.findByRole('heading', { name: 'MyBox' })).toBeTruthy()
    await screen.findByText('Owner')

    window.history.replaceState({}, '', '/audit')
    act(() => window.dispatchEvent(new PopStateEvent('popstate')))
    expect(await screen.findByRole('heading', { name: 'Audit' })).toBeTruthy()

    window.history.replaceState({}, '', '/study')
    act(() => window.dispatchEvent(new PopStateEvent('popstate')))
    expect(await screen.findByRole('heading', { name: 'Study' })).toBeTruthy()

    window.history.replaceState({}, '', '/devices')
    act(() => window.dispatchEvent(new PopStateEvent('popstate')))
    expect(await screen.findByRole('heading', { name: 'Devices & Mac Helper' })).toBeTruthy()

    // record-erased wipes cache and reloads fresh data.
    act(() => {
      window.dispatchEvent(new CustomEvent('nambox:record-erased'))
    })
    expect(await screen.findByText('Owner')).toBeTruthy()

    // logout and 401 wipe cached shell state immediately without repopulating.
    act(() => {
      window.dispatchEvent(new CustomEvent('nambox:logout'))
    })
    expect(screen.queryByText('Owner')).toBeNull()

    act(() => {
      window.dispatchEvent(new CustomEvent('nambox:unauthorized'))
    })
    expect(screen.queryByText('Owner')).toBeNull()
  })

  it('fires zero pre-login registry/labels/sync-status fetches when requireAuth is true, then loads post-login', async () => {
    window.history.replaceState({}, '', '/today')
    const api = await StandInApi.create({ clock: fixedClock('2026-12-14T09:00:00Z') })
    const getRegistrySpy = vi.spyOn(api, 'getRegistry')
    const getSyncStatus = vi.fn(async () => ({
      lastPulledAt: new Date(Date.now() - 60_000).toISOString(),
      syncing: false,
      lastError: null,
    }))
    const listLabels = vi.fn(async () => ['Clinic'])
    const unauthFetch = vi.fn<typeof fetch>(async () =>
      new Response(JSON.stringify({ authenticated: false, has_passkeys: true }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      }),
    )

    const { unmount } = render(
      <ApiProvider api={api}>
        <AppFrame
          requireAuth
          authFetchImpl={unauthFetch}
          mailV2Api={{ getSyncStatus, listLabels }}
        />
      </ApiProvider>,
    )
    expect(await screen.findByRole('button', { name: /sign in with passkey/i })).toBeTruthy()
    expect(getRegistrySpy).not.toHaveBeenCalled()
    expect(listLabels).not.toHaveBeenCalled()
    expect(getSyncStatus).not.toHaveBeenCalled()
    unmount()

    const authedFetch = vi.fn<typeof fetch>(async () =>
      new Response(JSON.stringify({ authenticated: true, has_passkeys: true }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      }),
    )
    render(
      <ApiProvider api={api}>
        <AppFrame
          requireAuth
          authFetchImpl={authedFetch}
          mailV2Api={{ getSyncStatus, listLabels }}
        />
      </ApiProvider>,
    )
    expect(await screen.findByText('Owner')).toBeTruthy()
    expect(getRegistrySpy).toHaveBeenCalledTimes(1)
    expect(listLabels).toHaveBeenCalledTimes(1)
    expect(getSyncStatus).toHaveBeenCalledTimes(1)
  })

  it('does not refetch mail labels on unrelated writes (prevents IMAP connection storms)', async () => {
    window.history.replaceState({}, '', '/today')
    const api = await StandInApi.create({ clock: fixedClock('2026-12-14T09:00:00Z') })
    const listLabels = vi.fn(async () => ['Clinic', 'Receipts'])

    function TriggerWrite() {
      const ctxApi = useApi()
      return (
        <button type="button" onClick={() => void ctxApi.setKillSwitch(true, 'gb3-write-label-check')}>
          Toggle kill switch
        </button>
      )
    }

    render(
      <ApiProvider api={api}>
        <AppFrame
          mailV2Api={{
            getSyncStatus: async () => ({ lastPulledAt: null, syncing: false, lastError: null }),
            listLabels,
          }}
        />
        <TriggerWrite />
      </ApiProvider>,
    )
    await screen.findByText('Owner')
    expect(listLabels).toHaveBeenCalledTimes(1)

    fireEvent.click(screen.getByRole('button', { name: 'Toggle kill switch' }))
    expect(await screen.findByTestId('kill-switch-on')).toBeTruthy()
    // Unrelated write invalidated SwrCache, wait — ensure ignoreWrites prevents refetch when cached.
    expect(listLabels).toHaveBeenCalledTimes(1)
  })

  it('routes renamed workspace links by opt.key while displaying opt.label so tagged mail still appears', async () => {
    window.history.replaceState({}, '', '/today')
    const api = await StandInApi.create({ clock: fixedClock('2026-12-14T09:00:00Z') })
    const origGetRegistry = api.getRegistry.bind(api)
    api.getRegistry = async () => {
      const reg = await origGetRegistry()
      return {
        ...reg,
        facets: reg.facets.map((f) =>
          f.key === 'workspace_tags'
            ? {
              ...f,
              options: (f.options ?? []).map((o) =>
                o.key === 'Company' ? { ...o, label: 'Acme Corp' } : o,
              ),
            }
            : f,
        ),
      }
    }

    render(
      <ApiProvider api={api}>
        <AppFrame />
      </ApiProvider>,
    )
    const wsSelect = (await screen.findByTestId('sidebar-workspace-select')) as HTMLSelectElement
    const opt = Array.from(wsSelect.options).find((o) => o.text === 'Acme Corp')
    expect(opt?.value).toBe('Company')
    fireEvent.change(wsSelect, { target: { value: 'Company' } })
    expect(window.location.pathname).toBe('/workspaces/Company')
    expect(await screen.findByRole('heading', { name: 'Acme Corp' })).toBeTruthy()
    expect(await screen.findByText('Invoice for November')).toBeTruthy()
  })

  it('searches paginated records beyond row 30 in CommandPalette and ignores Enter when focus is outside the input', async () => {
    window.history.replaceState({}, '', '/today')
    const api = await StandInApi.create({ clock: fixedClock('2026-12-14T09:00:00Z') })
    const origQuery = api.queryRecords.bind(api)
    const sample = (await origQuery({ kinds: ['mail'], limit: 1 })).rows[0]!
    const makeMail = (n: number) => ({
      ...sample,
      id: `0190e000-0000-7000-8000-${String(n).padStart(12, '0')}`,
      current: {
        ...sample.current,
        fields: {
          title: `Paginated synthetic mail #${n}`,
          sender: `sender${n}@example.test`,
          gmail: { folder_kind: 'inbox', category: 'primary' },
          gmail_state: { location: 'in_folder', read: false, starred: false },
        },
        trashed: false,
      },
    })
    api.queryRecords = async (q) => {
      if (q.kinds?.includes('mail')) {
        if (!q.cursor) {
          return {
            rows: Array.from({ length: 30 }, (_, i) => makeMail(i + 1)),
            next_cursor: 'page-2',
          }
        }
        return {
          rows: Array.from({ length: 5 }, (_, i) => makeMail(31 + i)),
          next_cursor: null,
        }
      }
      return origQuery(q)
    }

    render(
      <ApiProvider api={api}>
        <AppFrame />
      </ApiProvider>,
    )

    fireEvent.click(screen.getByRole('button', { name: 'Open search' }))
    const input = await screen.findByRole('combobox', { name: 'Search screens, workspaces, labels, and records' })
    fireEvent.change(input, { target: { value: '#35' } })
    expect(await screen.findByText('Paginated synthetic mail #35')).toBeTruthy()

    // Pressing Enter while focused on the Close button must NOT select/navigate to the active search result.
    const closeBtn = screen.getByRole('button', { name: 'Close search' })
    closeBtn.focus()
    fireEvent.keyDown(closeBtn, { key: 'Enter', bubbles: true })
    expect(window.location.pathname).toBe('/mybox')
  })

  it('navigates dot-only workspace keys without URL normalization and renders matching heading', async () => {
    expect(workspacePath('.')).toBe('/workspaces?tag=.')
    expect(workspacePath('..')).toBe('/workspaces?tag=..')
    await renderAt(workspacePath('.'))
    expect(window.location.pathname).toBe('/workspaces')
    expect(window.location.search).toBe('?tag=.')
    expect(await screen.findByRole('heading', { name: '.' })).toBeTruthy()

    act(() => navigate(workspacePath('..')))
    expect(window.location.pathname).toBe('/workspaces')
    expect(window.location.search).toBe('?tag=..')
    expect(await screen.findByRole('heading', { name: '..' })).toBeTruthy()
  })

  it('clears local syncError when server lastPulledAt advances even if client clock is +5 min ahead', async () => {
    window.history.replaceState({}, '', '/mybox')
    const api = await StandInApi.create({ clock: fixedClock('2026-12-14T09:00:00Z') })
    const serverStart = new Date(Date.now() - 5 * 60_000).toISOString()
    const serverNext = new Date(Date.now() - 4 * 60_000).toISOString()
    let remoteLastPulled = serverStart
    const getSyncStatus = vi.fn(async () => ({
      lastPulledAt: remoteLastPulled,
      syncing: false,
      lastError: null,
    }))
    const syncSpy = vi.spyOn(api, 'syncMail').mockRejectedValueOnce(new Error('partial fail'))

    render(
      <ApiProvider api={api}>
        <AppFrame
          mailV2Api={{
            getSyncStatus,
            listLabels: async () => ['Clinic'],
          }}
        />
      </ApiProvider>,
    )

    const chip = await screen.findByTestId('last-pulled-chip')
    expect(chip.textContent).not.toContain('· error')

    fireEvent.click(screen.getByRole('button', { name: 'Refresh mail' }))
    expect(syncSpy).toHaveBeenCalledTimes(1)
    expect(await screen.findByText(/· error/)).toBeTruthy()

    // Server advances its timestamp (still behind client's Date.now() by ~4 minutes).
    remoteLastPulled = serverNext
    act(() => {
      window.dispatchEvent(new CustomEvent('nambox:record-erased'))
    })
    await screen.findByTestId('last-pulled-chip')
    await vi.waitFor(() => {
      expect(screen.getByTestId('last-pulled-chip').textContent).not.toContain('· error')
    })
  })

  it('supports arrow/Home/End keyboard navigation in unified Inbox tab bar linked to Inbox tabpanel', async () => {
    await renderAt('/inbox')
    const needsYouTab = await screen.findByRole('tab', { name: /Needs you/i })
    expect(needsYouTab.getAttribute('aria-controls')).toBe('nambox-inbox-tabpanel')
    const panel = await screen.findByRole('tabpanel')
    expect(panel.getAttribute('id')).toBe('nambox-inbox-tabpanel')

    needsYouTab.focus()
    fireEvent.keyDown(needsYouTab, { key: 'End' })
    expect(new URLSearchParams(window.location.search).get('tab')).toBe('spam')

    const spamTab = await screen.findByRole('tab', { name: 'Spam' })
    fireEvent.keyDown(spamTab, { key: 'Home' })
    expect(new URLSearchParams(window.location.search).get('tab')).toBeNull()
  })

  it('shows error state with Retry on MyBox load failure and refreshes labels on manual Refresh', async () => {
    window.history.replaceState({}, '', '/mybox')
    const api = await StandInApi.create({ clock: fixedClock('2026-12-14T09:00:00Z') })
    const origQuery = api.queryRecords.bind(api)
    let failOnce = true
    api.queryRecords = async (q) => {
      if (q.kinds?.includes('mail') && failOnce) {
        failOnce = false
        throw new Error('temporary network error')
      }
      return origQuery(q)
    }
    const listLabels = vi.fn(async () => ['Clinic'])
    const syncSpy = vi.spyOn(api, 'syncMail').mockResolvedValue({
      imported: 0,
      already_had: 0,
      held: 0,
      failed: 0,
      changed: 0,
    })

    render(
      <ApiProvider api={api}>
        <AppFrame
          mailV2Api={{
            getSyncStatus: async () => ({ lastPulledAt: null, syncing: false, lastError: null }),
            listLabels,
          }}
        />
      </ApiProvider>,
    )

    const alert = await screen.findByTestId('lifemap-error')
    expect(alert.textContent).toContain('temporary network error')
    fireEvent.click(within(alert).getByRole('button', { name: 'Retry' }))
    await vi.waitFor(() => {
      expect(screen.queryByTestId('lifemap-error')).toBeNull()
      expect(screen.getByTestId('lifemap-kpi-money').textContent).toMatch(/\d+ items/)
    })
    expect(listLabels).toHaveBeenCalledTimes(1)

    fireEvent.click(screen.getByRole('button', { name: 'Refresh mail' }))
    await act(async () => Promise.resolve())
    expect(syncSpy).toHaveBeenCalledTimes(1)
    expect(listLabels.mock.calls.length).toBeGreaterThanOrEqual(2)
  })
})

describe('Staging QA PR A: sidebar chrome, badges, tags/labels, calm sync pill, and readable Audit', () => {
  it('removes duplicate sidebar Search button, shows context-aware subtitle, and derives real account initials', async () => {
    window.history.replaceState({}, '', '/inbox')
    const api = await StandInApi.create({ clock: fixedClock('2026-12-14T09:00:00Z') })
    api.getAccount = async () => ({ display_name: 'Dr. Asha Nair', initials: 'YN' })

    render(
      <ApiProvider api={api}>
        <AppFrame />
      </ApiProvider>,
    )

    // Only the single topbar Search button exists; no duplicate Search button inside the sidebar.
    const sidebar = screen.getByRole('complementary', { name: 'Primary sidebar' })
    expect(within(sidebar).queryByRole('button', { name: /search/i })).toBeNull()
    expect(screen.getByRole('button', { name: 'Open search' })).toBeTruthy()

    // Real account name and derived initials appear in footer.
    expect(await screen.findByText('Dr. Asha Nair')).toBeTruthy()
    expect(screen.getByTestId('sidebar-avatar').textContent).toBe('AN')

    // Global pages show "One inbox, one outbox"; workspace pages show "<Workspace> workspace".
    expect(screen.getByTestId('sidebar-subtitle').textContent).toBe('One inbox, one outbox')
    fireEvent.change(screen.getByTestId('sidebar-workspace-select'), { target: { value: 'Clinic' } })
    expect(screen.getByTestId('sidebar-subtitle').textContent).toBe('Clinic workspace')
  })

  it('renders pending count badges, 4 canonical sidebar dropdowns (zero hardcoded placeholders), and CF re-auth banner', async () => {
    window.history.replaceState({}, '', '/inbox')
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      if (String(input).includes('/api/v1/settings/taxonomy')) {
        return new Response(JSON.stringify({
          workspaces: [{ id: 'ws-clinic', name: 'Clinic', color: '#E8F0FE', archived: false }],
          nb_labels: [{ id: 'lbl-needs-reply', name: 'Needs reply', color: '#E8F0FE', archived: false }],
          tags: [
            { id: 'tag-invoices', name: 'Invoices', color: '#FDEFD0', archived: false },
            { id: 'tag-finance', name: 'Finance', color: '#DFF3E9', archived: false },
          ],
        }), { status: 200, headers: { 'Content-Type': 'application/json' } })
      }
      return new Response('{}', { status: 404 })
    })
    try {
      const api = await StandInApi.create({ clock: fixedClock('2026-12-14T09:00:00Z') })
      const origQuery = api.queryRecords.bind(api)
      const sample = (await origQuery({ kinds: ['mail'], limit: 1 })).rows[0]!
      const invoiceMail = {
        ...sample,
        id: '0190f100-0000-7000-8000-000000000001',
        current: {
          ...sample.current,
          fields: {
            title: 'Synthetic November Invoice #101',
            sender: 'billing@vendor.example.test',
            tags: ['Invoices'],
            gmail: { folder_kind: 'inbox', category: 'primary' },
            gmail_state: { location: 'in_folder', read: false, starred: false },
          },
          trashed: false,
        },
      }
      const untaggedMail = {
        ...sample,
        id: '0190f100-0000-7000-8000-000000000002',
        current: {
          ...sample.current,
          fields: {
            title: 'Untagged General Notice',
            sender: 'info@general.example.test',
            gmail: { folder_kind: 'inbox', category: 'primary' },
            gmail_state: { location: 'in_folder', read: false, starred: false },
          },
          trashed: false,
        },
      }
      api.queryRecords = async (q) => {
        if (q.kinds?.includes('mail')) {
          return { rows: [invoiceMail, untaggedMail], next_cursor: null }
        }
        return origQuery(q)
      }

      render(
        <ApiProvider api={api}>
          <AppFrame
            mailV2Api={{
              getSyncStatus: async () => ({ lastPulledAt: null, syncing: false, lastError: 'IMAP not configured' }),
              listLabels: async () => [],
            }}
          />
        </ApiProvider>,
      )

      // Pending count badge appears on Inbox from bootstrap counts.
      const inboxBadge = await screen.findByTestId('nav-badge-inbox')
      expect(Number(inboxBadge.textContent)).toBe(2)

      // All 4 separate sidebar filter dropdowns exist with zero hardcoded placeholder labels.
      expect(screen.getByTestId('sidebar-workspace-select')).toBeTruthy()
      const emailLabelSelect = screen.getByTestId('sidebar-email-label-select') as HTMLSelectElement
      expect(Array.from(emailLabelSelect.options).map((o) => o.text)).toEqual(['Any'])
      expect(screen.queryByTestId('sidebar-labels-placeholder')).toBeNull()

      const nbLabelSelect = screen.getByTestId('sidebar-nb-label-select') as HTMLSelectElement
      await waitFor(() => {
        expect(Array.from(nbLabelSelect.options).map((o) => o.text)).toContain('Needs reply')
      })
      fireEvent.change(nbLabelSelect, { target: { value: 'Needs reply' } })
      expect(window.location.search).toContain('nb_label=Needs%20reply')

      const tagSelect = screen.getByTestId('sidebar-tag-select') as HTMLSelectElement
      const tagOptions = Array.from(tagSelect.options).map((o) => o.text)
      for (const tag of ['Any', 'Invoices', 'Finance']) {
        expect(tagOptions).toContain(tag)
      }
      fireEvent.change(tagSelect, { target: { value: 'Invoices' } })
      expect(window.location.pathname).toBe('/tags/Invoices')
      expect(await screen.findByRole('heading', { name: 'Invoices' })).toBeTruthy()
      const filteredList = await screen.findByTestId('workspace-mail-list')
      expect(filteredList.textContent).toContain('Synthetic November Invoice #101')
      expect(filteredList.textContent).not.toContain('Untagged General Notice')

      // Calm neutral "Gmail not connected" pill when lastPulledAt is null and server reports not configured.
      const chip = await screen.findByTestId('last-pulled-chip')
      expect(chip.textContent).toBe('Gmail not connected')
      expect(chip.textContent).not.toContain('error')

      // Cloudflare Access re-auth event displays top reload banner.
      fireEvent(window, new CustomEvent('nambox:cf-reauth'))
      const cfBanner = await screen.findByTestId('cf-reauth-banner')
      expect(cfBanner.textContent).toContain('Your Cloudflare Access session expired')
      expect(within(cfBanner).getByRole('button', { name: 'Reload session' })).toBeTruthy()
    } finally {
      fetchSpy.mockRestore()
    }
  })

  it('does not double-count pending Outbox proposals under MyBox when MyBox has 0 open items', async () => {
    window.history.replaceState({}, '', '/inbox')
    const api = await StandInApi.create({ clock: fixedClock('2026-12-14T09:00:00Z') })
    const origQuery = api.queryRecords.bind(api)
    const sample = (await origQuery({ kinds: ['mail'], limit: 1 })).rows[0]!
    const plainMail = {
      ...sample,
      id: '0190f200-0000-7000-8000-000000000001',
      current: {
        ...sample.current,
        fields: {
          title: 'Plain Synthetic Mail',
          sender: 'sender@example.test',
          gmail: { folder_kind: 'inbox', category: 'primary' },
          gmail_state: { location: 'in_folder', read: false, starred: false },
        },
        trashed: false,
      },
    }
    api.queryRecords = async (q) => {
      if (q.kinds?.includes('mail')) return { rows: [plainMail], next_cursor: null }
      return { rows: [], next_cursor: null }
    }
    api.listProposals = async () => [
      {
        id: 'prop-1',
        state: 'pending',
        origin: 'agent',
        on_behalf_of: null,
        rationale: 'Synthetic pending proposal',
        expires_at: '2026-12-30T00:00:00Z',
        created_at: '2026-12-24T09:00:00Z',
        decided_at: null,
        items: [],
        owner_note: null,
      },
    ]
    api.listActionProposals = async () => []

    render(
      <ApiProvider api={api}>
        <AppFrame />
      </ApiProvider>,
    )

    const outboxBadge = await screen.findByTestId('nav-badge-outbox')
    expect(outboxBadge.textContent).toBe('1')
    expect(screen.queryByTestId('nav-badge-mybox')).toBeNull()
  })

  it('shows Checking sync while loading, Gmail not connected when unconfigured, and real sync errors with tooltip', async () => {
    window.history.replaceState({}, '', '/inbox')
    const api = await StandInApi.create({ clock: fixedClock('2026-12-14T09:00:00Z') })
    let resolveSync!: (v: { lastPulledAt: string | null; syncing: boolean; lastError: string | null }) => void
    const syncPromise = new Promise<{ lastPulledAt: string | null; syncing: boolean; lastError: string | null }>((r) => {
      resolveSync = r
    })

    const { unmount } = render(
      <ApiProvider api={api}>
        <AppFrame
          mailV2Api={{
            getSyncStatus: () => syncPromise,
            listLabels: async () => [],
          }}
        />
      </ApiProvider>,
    )

    // While sync status is still loading, must show "Checking sync…" instead of flashing "Gmail not connected".
    expect(screen.getByTestId('last-pulled-chip').textContent).toBe('Checking sync…')

    await act(async () => {
      resolveSync({ lastPulledAt: null, syncing: false, lastError: null })
    })
    expect(await screen.findByText('Gmail not connected')).toBeTruthy()
    unmount()

    // Real sync error (e.g. auth failure) must surface error state + tooltip even when lastPulledAt is null.
    render(
      <ApiProvider api={api}>
        <AppFrame
          mailV2Api={{
            getSyncStatus: async () => ({
              lastPulledAt: null,
              syncing: false,
              lastError: 'IMAP authentication failed',
            }),
            listLabels: async () => [],
          }}
        />
      </ApiProvider>,
    )
    const errChip = await screen.findByTestId('last-pulled-chip')
    await vi.waitFor(() => {
      expect(errChip.textContent).toContain('· error')
      expect(errChip.getAttribute('title')).toBe('IMAP authentication failed')
    })
  })

  it('renders human-readable Audit labels and local 12-hour AM/PM timestamps (zero raw codes or UTC)', async () => {
    window.history.replaceState({}, '', '/audit')
    const api = await StandInApi.create({ clock: fixedClock('2026-12-14T09:00:00Z') })
    api.getAudit = async () => [
      {
        id: 'ev-1',
        at: '2026-12-24T10:30:00Z',
        actor: 'owner',
        action: 'action.approve',
        proposal_id: null,
        action_proposal_id: 'ap-1',
        record_ids: [],
        outcome: 'committed',
        content_hash: null,
        reason: null,
        receipt: null,
      },
      {
        id: 'ev-2',
        at: '2026-12-24T11:15:00Z',
        actor: 'owner',
        action: 'zoho.deal_stage_vendor_purchase',
        proposal_id: null,
        action_proposal_id: null,
        record_ids: [],
        outcome: 'committed',
        content_hash: null,
        reason: 'kill_switch',
        receipt: null,
      },
      {
        id: 'ev-3',
        at: '2026-12-24T11:45:00Z',
        actor: 'owner',
        action: 'capture.create',
        proposal_id: null,
        action_proposal_id: null,
        record_ids: [],
        outcome: 'committed',
        content_hash: null,
        reason: null,
        receipt: null,
      },
    ]

    render(
      <ApiProvider api={api}>
        <AppFrame />
      </ApiProvider>,
    )

    const list = await screen.findByTestId('audit-event-list')
    expect(list.textContent).toContain('Approved action')
    expect(list.textContent).toContain('Moved Zoho deal to Vendor Purchase')
    expect(list.textContent).toContain('Paused by Kill Switch')
    expect(list.textContent).toContain('Quick capture saved')
    expect(list.textContent).not.toContain('action.approve')
    expect(list.textContent).not.toContain('zoho.deal_stage_vendor_purchase')
    expect(list.textContent).not.toContain('kill_switch')
    expect(list.textContent).not.toContain('capture.create')
    expect(list.textContent).not.toContain('UTC')
    expect(list.textContent).toMatch(/\b(AM|PM)\b/i)
  })

  it('WorkspaceView renders clickable Gmail-like expandable rows with var(--pill-*) badges, masks PHI/held rows, and opens RecordActionPanel', async () => {
    window.history.replaceState({}, '', '/workspaces/Clinic')
    const api = await StandInApi.create({ clock: fixedClock('2026-12-24T09:00:00Z') })
    const origQuery = api.queryRecords.bind(api)
    const sample = (await origQuery({ kinds: ['mail'], limit: 1 })).rows[0]!
    const syntheticNormal = {
      ...sample,
      id: 'ws-mail-normal-1',
      current: {
        ...sample.current,
        id: 'ws-mail-normal-1-v1',
        record_id: 'ws-mail-normal-1',
        fields: {
          title: 'Synthetic Clinic Roster Update',
          sender: 'ops@synthetic-clinic.test',
          workspace_tags: ['Clinic'],
          sent_at: '2026-12-24T08:15:00Z',
          attachments: [
            { name: 'roster-dec.pdf', mime: 'application/pdf', size_bytes: 12000, sha256: 'b'.repeat(64) },
          ],
        },
        body: 'Updated December synthetic clinic shift roster.',
      },
    }
    const syntheticHeld = {
      ...sample,
      id: 'ws-mail-held-1',
      current: {
        ...sample.current,
        id: 'ws-mail-held-1-v1',
        record_id: 'ws-mail-held-1',
        fields: {
          title: 'SECRET-WS-PATIENT-TITLE',
          sender: 'secret-ws@example.test',
          workspace_tags: ['Clinic'],
          held: 'possible_patient',
          attachments: [{ name: 'SECRET-WS.pdf', mime: 'application/pdf', size_bytes: 5000 }],
        },
        body: 'SECRET-WS-BODY',
      },
    }
    api.queryRecords = async (q) => {
      if (q.kinds?.includes('mail') && !q.cursor) {
        return { rows: [syntheticNormal, syntheticHeld], next_cursor: null }
      }
      return origQuery(q)
    }

    render(
      <ApiProvider api={api}>
        <AppFrame />
      </ApiProvider>,
    )

    const list = await screen.findByTestId('workspace-mail-list')
    const normalRow = within(list).getByTestId('workspace-row-ws-mail-normal-1')
    expect(normalRow.textContent).toContain('ops@synthetic-clinic.test')
    expect(normalRow.textContent).toContain('Synthetic Clinic Roster Update')
    expect(normalRow.textContent).toContain('Updated December synthetic clinic shift roster.')
    expect(within(normalRow).getByTestId('workspace-attach-ws-mail-normal-1').textContent).toContain('1')
    expect(normalRow.textContent).toMatch(/\b\d{1,2}:\d{2}\s?(?:AM|PM)/i)
    expect(normalRow.textContent).not.toContain('UTC')

    // Decision 155: Held/PHI row is excluded from plain workspace index filter and never leaks title, sender, body, or attachments
    expect(within(list).queryByTestId('workspace-row-ws-mail-held-1')).toBeNull()
    expect(list.textContent).not.toContain('SECRET-WS-PATIENT-TITLE')
    expect(list.textContent).not.toContain('secret-ws@example.test')
    expect(list.textContent).not.toContain('SECRET-WS-BODY')
    expect(within(list).queryByTestId('workspace-attach-ws-mail-held-1')).toBeNull()

    // Clicking normal row expands preview and opens right RecordActionPanel
    fireEvent.click(within(normalRow).getByRole('button'))
    expect(await within(normalRow).findByTestId('workspace-preview-ws-mail-normal-1')).toBeTruthy()
    const panel = await screen.findByTestId('unified-action-panel')
    expect(panel.textContent).toContain('Synthetic Clinic Roster Update')
    expect(within(panel).getByRole('button', { name: /Do it!/i })).toBeTruthy()
  })

  it('R12/R14: persists resized sidebar width, shows single Settings gear when collapsed, and auto-collapses on narrow laptop (1024-1200px)', async () => {
    await renderAt('/inbox')
    const splitter = screen.getByTestId('sidebar-splitter')
    fireEvent.mouseDown(splitter, { clientX: 224 })
    fireEvent.mouseMove(window, { clientX: 290 })
    fireEvent.mouseUp(window)
    expect(window.localStorage.getItem('nambox.ui.sidebarWidth')).toBe('290')

    // Collapse sidebar and verify only ONE Settings gear link exists (no duplicate icon)
    fireEvent.click(screen.getByRole('button', { name: 'Collapse the sidebar' }))
    const sidebar = screen.getByRole('complementary', { name: 'Primary sidebar' })
    const settingsLinks = within(sidebar).getAllByRole('link', { name: /Settings/i })
    expect(settingsLinks).toHaveLength(1)
    cleanup()

    // MAJOR-1 & MAJOR-2 & MAJOR-6: 1024-1200px narrow laptop auto-collapses, expanding then transitioning to compact (<1024px) resets expandedWhileCompact, and compact mode omits inline width
    window.localStorage.clear()
    window.localStorage.setItem('nambox.ui.sidebarWidth', '310')
    let mode: 'laptop' | 'compact' = 'laptop'
    const listeners = new Map<string, Set<() => void>>()
    vi.stubGlobal('matchMedia', (query: string) => ({
      get matches() {
        if (query.includes('1023px')) return mode === 'compact'
        if (query.includes('1024px') && query.includes('1200px')) return mode === 'laptop'
        return false
      },
      media: query,
      addEventListener: (_ev: string, fn: () => void) => {
        if (!listeners.has(query)) listeners.set(query, new Set())
        listeners.get(query)!.add(fn)
      },
      removeEventListener: (_ev: string, fn: () => void) => {
        listeners.get(query)?.delete(fn)
      },
    }))
    await renderAt('/inbox')
    expect(screen.queryByTestId('sidebar-subtitle')).toBeNull()
    expect(window.localStorage.getItem('nambox.ui-preferences')).toBeNull()

    // Expand in laptop mode, then transition to compact (<1024px): must reset to collapsed
    fireEvent.click(screen.getByRole('button', { name: 'Expand the sidebar' }))
    expect(screen.getByTestId('sidebar-subtitle')).toBeTruthy()
    act(() => {
      mode = 'compact'
      for (const set of listeners.values()) {
        for (const fn of set) fn()
      }
    })
    expect(screen.queryByTestId('sidebar-subtitle')).toBeNull()

    // Expanding in compact mode must NOT set desktop inline width style on <aside>
    fireEvent.click(screen.getByRole('button', { name: 'Expand the sidebar' }))
    const compactAside = screen.getByRole('complementary', { name: 'Primary sidebar' })
    expect(compactAside.style.width).toBe('')
  })
})



