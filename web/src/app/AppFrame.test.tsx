// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { fixedClock } from '../api/clock'
import { StandInApi } from '../api/standin/StandInApi'
import { ApiProvider, useApi } from './ApiContext'
import { AppFrame } from './AppFrame'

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

beforeEach(() => window.localStorage.clear())
afterEach(cleanup)

describe('AppFrame', () => {
  it('/ redirects to /today', async () => {
    await renderAt('/')
    expect(window.location.pathname).toBe('/today')
    expect(await screen.findByRole('heading', { name: 'Today' })).toBeTruthy()
  })

  it('sidebar lists the round 89 places in order', async () => {
    await renderAt('/today')
    const nav = screen.getByRole('navigation', { name: 'Places' })
    const ordered = Array.from(nav.querySelectorAll('a, button')).map((el) => el.getAttribute('aria-label') ?? el.textContent)
    expect(ordered).toEqual(['Inbox', 'Today', 'Outbox', 'Life map', 'Search'])
    expect(within(nav).getByRole('link', { name: 'Today' }).getAttribute('aria-current')).toBe('page')
  })

  it('sidebar links to each first-release placeholder, and to the Inbox (E2)', async () => {
    await renderAt('/today')
    const nav = screen.getByRole('navigation', { name: 'First release' })
    const links = within(nav).getAllByRole('link').map((el) => [el.getAttribute('aria-label'), el.getAttribute('href')])
    expect(links).toEqual([['Approvals', '/approvals'], ['Clean-up', '/cleanup'], ['Rules', '/rules'], ['First-run setup', '/setup']])
    fireEvent.click(within(nav).getByRole('link', { name: 'Rules' }))
    expect(await screen.findByRole('heading', { name: 'Rules' })).toBeTruthy()
    expect(screen.getByRole('link', { name: 'Inbox' }).getAttribute('href')).toBe('/inbox')
  })

  it('disabled entries do not navigate', async () => {
    await renderAt('/today')
    const lifeMap = screen.getByRole('button', { name: 'Life map' })
    expect(lifeMap.getAttribute('aria-disabled')).toBe('true')
    fireEvent.click(lifeMap)
    expect(window.location.pathname).toBe('/today')
  })

  it('Outbox link navigates', async () => {
    await renderAt('/today')
    fireEvent.click(screen.getByRole('link', { name: 'Outbox' }))
    expect(window.location.pathname).toBe('/outbox')
    expect(await screen.findByRole('heading', { name: 'Outbox' })).toBeTruthy()
  })

  it('footer shows [YOUR NAME]', async () => {
    await renderAt('/today')
    expect(await screen.findByText('[YOUR NAME]')).toBeTruthy()
  })

  it('kill switch dot appears when on', async () => {
    await renderAt('/today', async (api) => {
      await api.setKillSwitch(true, 'test-key-1')
    })
    expect(await screen.findByTestId('kill-switch-on')).toBeTruthy()
  })

  it('no kill switch dot when off', async () => {
    await renderAt('/today')
    await screen.findByText('[YOUR NAME]')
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
    await renderAt('/today/')
    expect(await screen.findByRole('heading', { name: 'Today' })).toBeTruthy()
  })

  it('below 900px the sidebar starts collapsed and Expand opens it without touching the stored choice', async () => {
    vi.stubGlobal('matchMedia', (query: string) => ({
      matches: query.includes('max-width'), media: query,
      addEventListener: () => {}, removeEventListener: () => {},
    }))
    try {
      await renderAt('/today')
      expect(screen.queryByText('Clinic workspace')).toBeNull()
      fireEvent.click(screen.getByRole('button', { name: 'Expand the sidebar' }))
      expect(screen.getByText('Clinic workspace')).toBeTruthy()
      expect(window.localStorage.getItem('nambox.ui-preferences')).toBeNull()
      fireEvent.click(screen.getByRole('button', { name: 'Collapse the sidebar' }))
      expect(screen.queryByText('Clinic workspace')).toBeNull()
      expect(window.localStorage.getItem('nambox.ui-preferences')).toBeNull()
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it.each([
    ['/inbox', 'Inbox'], ['/approvals', 'Approvals'], ['/cleanup', 'Clean-up'], ['/rules', 'Rules'],
    ['/setup', 'First-run setup'],
  ])('%s shows its placeholder', async (path, title) => {
    await renderAt(path)
    expect(await screen.findByRole('heading', { name: title })).toBeTruthy()
  })

  it('unknown path shows Not found', async () => {
    await renderAt('/nowhere')
    expect(screen.getByText('Not found')).toBeTruthy()
    expect(within(screen.getByRole('main')).getByRole('link', { name: 'Today' })).toBeTruthy()
  })

  it('theme button cycles light, dark, system and saves', async () => {
    await renderAt('/today')
    const btn = screen.getByRole('button', { name: 'Theme' })
    fireEvent.click(btn) // system -> light
    expect(document.documentElement.dataset.theme).toBe('light')
    fireEvent.click(btn) // light -> dark
    expect(document.documentElement.dataset.theme).toBe('dark')
    expect(window.localStorage.getItem('nambox.ui-preferences')).toContain('"dark"')
  })

  it('collapse button toggles and saves the preference', async () => {
    await renderAt('/today')
    fireEvent.click(screen.getByRole('button', { name: 'Collapse the sidebar' }))
    expect(window.localStorage.getItem('nambox.ui-preferences')).toContain('"sidebarCollapsed":true')
    expect(screen.queryByText('Clinic workspace')).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Expand the sidebar' }))
    expect(screen.getByText('Clinic workspace')).toBeTruthy()
    expect(window.localStorage.getItem('nambox.ui-preferences')).toContain('"sidebarCollapsed":false')
  })
})

describe('AppFrame, PR 34 review', () => {
  it('still renders when the browser blocks localStorage', async () => {
    const blocked = vi.spyOn(window, 'localStorage', 'get').mockImplementation(() => {
      throw new DOMException('Storage is blocked', 'SecurityError')
    })
    try {
      await renderAt('/today')
      expect(await screen.findByRole('heading', { name: 'Today' })).toBeTruthy()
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
      await renderAt('/today')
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
    window.history.replaceState({}, '', '/today')
    const api = await StandInApi.create({ clock: fixedClock('2026-12-14T09:00:00Z') })
    render(
      <ApiProvider api={api}>
        <AppFrame />
        <KillSwitchButton />
      </ApiProvider>,
    )
    await screen.findByText('[YOUR NAME]')
    expect(screen.queryByTestId('kill-switch-on')).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Switch off sending' }))
    expect(await screen.findByTestId('kill-switch-on')).toBeTruthy()
    expect(window.location.pathname).toBe('/today')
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
    expect(screen.queryByText('[YOUR NAME]')).toBeNull()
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
    expect(await screen.findByText('[YOUR NAME]')).toBeTruthy()
  })
})
