// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { fixedClock } from '../api/clock'
import { StandInApi } from '../api/standin/StandInApi'
import { ApiProvider } from './ApiContext'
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

  it('disabled entries do not navigate', async () => {
    await renderAt('/today')
    const inbox = screen.getByRole('button', { name: 'Inbox' })
    expect(inbox.getAttribute('aria-disabled')).toBe('true')
    fireEvent.click(inbox)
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
    expect(screen.queryByText(/Nisanth/)).toBeNull()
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
  })
})
