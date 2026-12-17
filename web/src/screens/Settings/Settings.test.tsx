// @vitest-environment jsdom
// E7 acceptance: kill switch, AI budgets with validation, paired devices with revoke confirmation, and appearance.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { fixedClock } from '../../api/clock'
import { ApiError } from '../../api/errors'
import { StandInApi } from '../../api/standin/StandInApi'
import { ApiProvider } from '../../app/ApiContext'
import { DEFAULT_PREFERENCES, loadPreferences } from '../../app/preferences'
import { Settings } from './Settings'

async function renderSettings(
  prepare?: (api: StandInApi) => Promise<void>,
  opts?: { wrap?: (api: StandInApi) => StandInApi },
) {
  const api = await StandInApi.create({ clock: fixedClock('2026-12-14T09:00:00Z') })
  if (prepare) await prepare(api)
  const used = opts?.wrap ? opts.wrap(api) : api
  render(
    <ApiProvider api={used}>
      <Settings />
    </ApiProvider>,
  )
  await screen.findByRole('heading', { name: 'Settings' })
  return used
}

beforeEach(() => {
  window.localStorage.clear()
  document.documentElement.removeAttribute('data-theme')
  document.documentElement.removeAttribute('data-density')
  document.documentElement.style.removeProperty('--accent')
})

afterEach(cleanup)

describe('Settings', () => {
  it('shows kill switch status and toggles on and off', async () => {
    const api = await renderSettings()
    const section = screen.getByRole('region', { name: 'Kill switch' })

    expect(await within(section).findByText('Off')).toBeTruthy()
    expect(within(section).getByText(/outside actions cannot be approved or sent/i)).toBeTruthy()

    fireEvent.click(within(section).getByRole('button', { name: 'Turn kill switch on' }))
    expect(await within(section).findByText('On')).toBeTruthy()
    expect((await api.getKillSwitch()).on).toBe(true)

    fireEvent.click(within(section).getByRole('button', { name: 'Turn kill switch off' }))
    expect(await within(section).findByText('Off')).toBeTruthy()
    expect((await api.getKillSwitch()).on).toBe(false)
  })

  it('displays Ordinary and Study budgets with spent, limit, and paused state', async () => {
    await renderSettings()
    const ordinary = await screen.findByRole('region', { name: 'Ordinary AI' })
    const study = screen.getByRole('region', { name: 'Study' })

    expect(within(ordinary).getByText('Spent: $12.40')).toBeTruthy()
    expect(within(ordinary).getByText('Limit: $50.00')).toBeTruthy()
    expect(within(ordinary).getByText('Active')).toBeTruthy()

    expect(within(study).getByText('Spent: $50.00')).toBeTruthy()
    expect(within(study).getByText('Limit: $50.00')).toBeTruthy()
    expect(within(study).getByText('Paused')).toBeTruthy()
  })

  it.each([
    ['empty', ''],
    ['whitespace', '   '],
    ['zero', '0'],
    ['negative', '-15'],
    ['non-numeric', 'abc'],
    ['infinity', 'Infinity'],
  ])('rejects %s budget limit without calling changeBudgetLimit', async (_label, invalid) => {
    const api = await renderSettings()
    const spy = vi.spyOn(api, 'changeBudgetLimit')
    const ordinary = await screen.findByRole('region', { name: 'Ordinary AI' })
    const input = within(ordinary).getByLabelText('Monthly limit (USD)')

    fireEvent.change(input, { target: { value: invalid } })
    fireEvent.click(within(ordinary).getByRole('button', { name: 'Save' }))

    expect(within(ordinary).getByRole('alert')).toBeTruthy()
    expect(spy).not.toHaveBeenCalled()
  })

  it('updates a valid budget limit and resumes a paused budget when raised above spent', async () => {
    const api = await renderSettings()
    const study = await screen.findByRole('region', { name: 'Study' })
    const input = within(study).getByLabelText('Monthly limit (USD)')

    fireEvent.change(input, { target: { value: '75' } })
    fireEvent.click(within(study).getByRole('button', { name: 'Save' }))

    expect(await within(study).findByText('Limit: $75.00')).toBeTruthy()
    expect(within(study).getByText('Active')).toBeTruthy()
    expect(within(study).queryByRole('alert')).toBeNull()
    expect((await api.getBudgets()).study).toMatchObject({ limit_usd: 75, paused: false })
  })

  it('surfaces an API error if updating a budget fails', async () => {
    await renderSettings(undefined, {
      wrap: (api) => {
        api.changeBudgetLimit = () => Promise.reject(new ApiError(422, 'invalid_params', 'Budget service unavailable'))
        return api
      },
    })
    const ordinary = await screen.findByRole('region', { name: 'Ordinary AI' })
    fireEvent.change(within(ordinary).getByLabelText('Monthly limit (USD)'), { target: { value: '80' } })
    fireEvent.click(within(ordinary).getByRole('button', { name: 'Save' }))

    expect((await within(ordinary).findByRole('alert')).textContent).toBe('Budget service unavailable')
  })

  it('lists paired devices and revokes an active device after confirmation', async () => {
    const api = await renderSettings()
    const section = screen.getByRole('region', { name: 'Paired devices' })
    const list = await within(section).findByRole('list', { name: 'Paired devices' })
    const item = within(list).getByRole('listitem')

    expect(within(item).getByText('[YOUR MAC]')).toBeTruthy()
    expect(within(item).getByText(/Paired 2026-12-09/)).toBeTruthy()
    expect(within(item).getByText(/Last seen 2026-12-14/)).toBeTruthy()
    expect(within(item).getByText('Active')).toBeTruthy()

    // First click asks for confirmation rather than revoking immediately
    fireEvent.click(within(item).getByRole('button', { name: 'Revoke' }))
    expect(within(item).getByText('Revoke access for [YOUR MAC]?')).toBeTruthy()
    expect((await api.listDevices())[0]!.revoked_at).toBeNull()

    // Cancel aborts confirmation
    fireEvent.click(within(item).getByRole('button', { name: 'Cancel' }))
    expect(within(item).queryByText('Revoke access for [YOUR MAC]?')).toBeNull()

    // Confirm revokes the device
    fireEvent.click(within(item).getByRole('button', { name: 'Revoke' }))
    fireEvent.click(within(item).getByRole('button', { name: 'Confirm revoke' }))

    expect(await within(item).findByText('Revoked')).toBeTruthy()
    expect(within(item).queryByRole('button', { name: 'Revoke' })).toBeNull()
    expect((await api.listDevices())[0]!.revoked_at).not.toBeNull()
  })

  it('selects accent colour, theme, and density standalone and updates --accent', async () => {
    await renderSettings()

    fireEvent.click(screen.getByRole('button', { name: 'Deep teal' }))
    expect(document.documentElement.style.getPropertyValue('--accent')).toBe('#0F766E')
    expect(screen.getByText('#0F766E')).toBeTruthy()
    expect(loadPreferences(window.localStorage).accent).toBe('deep_teal')

    fireEvent.click(screen.getByRole('button', { name: 'Dark' }))
    expect(document.documentElement.dataset.theme).toBe('dark')
    expect(document.documentElement.style.getPropertyValue('--accent')).toBe('color-mix(in oklab, #0F766E 65%, white)')

    fireEvent.click(screen.getByRole('button', { name: 'Compact' }))
    expect(document.documentElement.dataset.density).toBe('compact')
    expect(loadPreferences(window.localStorage)).toEqual({
      ...DEFAULT_PREFERENCES,
      accent: 'deep_teal',
      theme: 'dark',
      density: 'compact',
    })
  })

  it('delegates preference updates to onPreferences when passed from AppFrame', async () => {
    const api = await StandInApi.create({ clock: fixedClock('2026-12-14T09:00:00Z') })
    const onPreferences = vi.fn()
    render(
      <ApiProvider api={api}>
        <Settings preferences={DEFAULT_PREFERENCES} onPreferences={onPreferences} />
      </ApiProvider>,
    )
    await screen.findByRole('heading', { name: 'Settings' })

    fireEvent.click(screen.getByRole('button', { name: 'Violet' }))
    expect(onPreferences).toHaveBeenCalledTimes(1)
    const updater = onPreferences.mock.calls[0]![0] as (p: typeof DEFAULT_PREFERENCES) => typeof DEFAULT_PREFERENCES
    expect(updater(DEFAULT_PREFERENCES).accent).toBe('violet')
  })

  it('generates and displays a one-time pairing code and clears it on Dismiss', async () => {
    const api = await StandInApi.create({ clock: fixedClock(new Date().toISOString()) })
    render(
      <ApiProvider api={api}>
        <Settings />
      </ApiProvider>,
    )
    await screen.findByRole('heading', { name: 'Settings' })

    const input = screen.getByLabelText('Mac device name')
    fireEvent.change(input, { target: { value: 'Studio MacBook' } })
    fireEvent.click(screen.getByRole('button', { name: 'Generate pairing code' }))

    const codeEl = await screen.findByTestId('pairing-code-value')
    expect(codeEl.textContent).toMatch(/^standin-pair-/)
    expect(screen.getByRole('status').textContent).toContain('Studio MacBook')

    fireEvent.click(screen.getByRole('button', { name: 'Dismiss' }))
    expect(screen.queryByTestId('pairing-code-value')).toBeNull()
  })

  it('clears a pairing code that is already expired when received', async () => {
    const api = await StandInApi.create({ clock: fixedClock('2026-12-14T09:00:00Z') })
    render(
      <ApiProvider api={api}>
        <Settings />
      </ApiProvider>,
    )
    await screen.findByRole('heading', { name: 'Settings' })

    fireEvent.click(screen.getByRole('button', { name: 'Generate pairing code' }))
    await waitFor(() => {
      expect(screen.queryByTestId('pairing-code-value')).toBeNull()
    })
  })

  it('shows an error alert if generating a pairing code fails', async () => {
    const api = await StandInApi.create({ clock: fixedClock('2026-12-14T09:00:00Z') })
    const failing = new Proxy(api, {
      get(target, prop, receiver) {
        if (prop === 'createPairingCode') {
          return async () => { throw new Error('Pairing temporarily unavailable') }
        }
        const v = Reflect.get(target, prop, receiver)
        return typeof v === 'function' ? v.bind(target) : v
      },
    })
    render(
      <ApiProvider api={failing}>
        <Settings />
      </ApiProvider>,
    )
    await screen.findByRole('heading', { name: 'Settings' })

    fireEvent.click(screen.getByRole('button', { name: 'Generate pairing code' }))
    const alert = await screen.findByRole('alert')
    expect(alert.textContent).toContain('Pairing temporarily unavailable')
  })
})
