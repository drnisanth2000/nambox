// @vitest-environment jsdom
// E8 acceptance: first-run setup configures workspaces and addresses, PDF folders (1 or 2 years
// kept, never Downloads or Desktop), shows paired Macs, and cannot finish without a workspace.
import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { fixedClock } from '../../api/clock'
import type { NamBoxApi } from '../../api/contract'
import { StandInApi } from '../../api/standin/StandInApi'
import { ApiProvider } from '../../app/ApiContext'
import { Setup } from './Setup'

async function renderSetup(
  prepare?: (api: StandInApi) => Promise<void>,
  opts: { lose?: { method: string; times: number }; wrap?: (api: StandInApi) => NamBoxApi } = {},
) {
  let lost = 0
  const api = await StandInApi.create({
    clock: fixedClock('2026-12-14T09:00:00Z'),
    loseResponseAfterWrite: (m) => (m === opts.lose?.method && lost < opts.lose.times ? ((lost += 1), true) : false),
  })
  if (prepare) await prepare(api)
  render(
    <ApiProvider api={opts.wrap ? opts.wrap(api) : api}>
      <Setup />
    </ApiProvider>,
  )
  await screen.findByRole('heading', { name: 'First-run setup' })
  await screen.findByLabelText('Workspace name')
  return api
}

function addWorkspace(name: string, addresses = '') {
  fireEvent.change(screen.getByLabelText('Workspace name'), { target: { value: name } })
  fireEvent.change(screen.getByLabelText('Email addresses (optional)'), { target: { value: addresses } })
  fireEvent.click(screen.getByRole('button', { name: 'Add workspace' }))
}

function addFolder(path: string, years: '1' | '2' = '1') {
  fireEvent.change(screen.getByLabelText('Folder path'), { target: { value: path } })
  fireEvent.change(screen.getByLabelText('Financial years kept'), { target: { value: years } })
  fireEvent.click(screen.getByRole('button', { name: 'Add folder' }))
}

afterEach(cleanup)

describe('Setup', () => {
  it('cannot finish without one workspace', async () => {
    let finishCalls = 0
    const api = await renderSetup(undefined, {
      wrap: (inner) =>
        new Proxy(inner, {
          get(target, prop, receiver) {
            const v = Reflect.get(target, prop, receiver) as unknown
            if (prop === 'finishSetup') {
              return (key: string) => {
                finishCalls += 1
                return target.finishSetup(key)
              }
            }
            return typeof v === 'function' ? v.bind(target) : v
          },
        }),
    })

    const finishBtn = screen.getByRole('button', { name: 'Finish setup' }) as HTMLButtonElement
    expect(finishBtn.disabled).toBe(true)
    expect(screen.getByText('Add at least one workspace before finishing setup.')).toBeTruthy()
    expect(finishCalls).toBe(0)
    expect((await api.getSetup()).done).toBe(false)

    // Adding and removing a workspace returns to the blocked state.
    addWorkspace('Company')
    expect(finishBtn.disabled).toBe(false)
    fireEvent.click(screen.getByRole('button', { name: 'Remove workspace Company' }))
    expect(finishBtn.disabled).toBe(true)
    expect(finishCalls).toBe(0)
    expect((await api.getSetup()).done).toBe(false)
  })

  it('adds, edits, and removes workspaces with validated email addresses', async () => {
    await renderSetup()

    // Empty name and invalid email are rejected locally.
    addWorkspace('', 'me@company.example.test')
    expect(screen.getByRole('alert').textContent).toContain('Enter a workspace name.')

    addWorkspace('Company', 'not-an-email')
    expect(screen.getByRole('alert').textContent).toContain('@')
    expect(screen.queryByRole('list', { name: 'Workspaces' })).toBeNull()

    // Valid workspace with addresses is added.
    addWorkspace('Company', 'me@company.example.test, billing@company.example.test')
    const list = screen.getByRole('list', { name: 'Workspaces' })
    expect(list.textContent).toContain('Company')
    expect(list.textContent).toContain('me@company.example.test')
    expect(list.textContent).toContain('billing@company.example.test')

    // Duplicate name is rejected.
    addWorkspace('Company', '')
    expect(screen.getByRole('alert').textContent).toContain('already exists')

    // Edit workspace name and addresses.
    fireEvent.click(screen.getByRole('button', { name: 'Edit workspace Company' }))
    fireEvent.change(screen.getByLabelText('Edit workspace name'), { target: { value: 'Clinic' } })
    fireEvent.change(screen.getByLabelText('Edit email addresses'), { target: { value: 'desk@clinic.example.test' } })
    fireEvent.click(screen.getByRole('button', { name: 'Save workspace' }))

    expect(list.textContent).toContain('Clinic')
    expect(list.textContent).toContain('desk@clinic.example.test')
    expect(list.textContent).not.toContain('Company')
  })

  it('adds and removes PDF folders (1 or 2 years kept) and forbids Downloads or Desktop', async () => {
    await renderSetup()

    for (const bad of ['/Users/[YOU]/Downloads', '/Users/[YOU]/Desktop/bills', '/Users/[YOU]/Documents/../Downloads']) {
      addFolder(bad, '1')
      expect(screen.getByRole('alert').textContent).toContain('Downloads and Desktop cannot be used')
      expect(screen.queryByRole('list', { name: 'PDF folders' })).toBeNull()
    }

    addFolder('[STATEMENTS FOLDER]', '2')
    const folders = screen.getByRole('list', { name: 'PDF folders' })
    expect(folders.textContent).toContain('[STATEMENTS FOLDER]')
    expect(folders.textContent).toContain('Keep 2 financial years')

    fireEvent.click(screen.getByRole('button', { name: 'Remove folder [STATEMENTS FOLDER]' }))
    expect(screen.queryByRole('list', { name: 'PDF folders' })).toBeNull()
  })

  it('shows paired Mac devices without exposing machine ids, and handles empty device lists', async () => {
    await renderSetup()
    const macs = await screen.findByRole('list', { name: 'Paired Macs' })
    expect(macs.textContent).toContain('[YOUR MAC]')
    expect(macs.textContent).toContain('Paired')
    expect(macs.textContent).not.toContain('device-1')

    cleanup()
    await renderSetup(async (api) => {
      await api.revokeDevice('device-1', 'revoke-1')
    })
    const revokedList = await screen.findByRole('list', { name: 'Paired Macs' })
    expect(revokedList.textContent).toContain('Revoked')
    expect(screen.getByText('No active Mac is currently paired.')).toBeTruthy()
  })

  it('saves workspaces and PDF folders, finishes setup, and marks setup complete', async () => {
    const api = await renderSetup(undefined, { lose: { method: 'finishSetup', times: 1 } })
    addWorkspace('Company', 'me@company.example.test')
    addFolder('/Users/[YOU]/Documents/Statements', '2')

    fireEvent.click(screen.getByRole('button', { name: 'Finish setup' }))
    expect(await screen.findByText('Setup complete')).toBeTruthy()
    expect(screen.queryByRole('alert')).toBeNull()

    const saved = await api.getSetup()
    expect(saved.done).toBe(true)
    expect(saved.workspaces).toEqual([{ name: 'Company', addresses: ['me@company.example.test'] }])
    expect(saved.pdf_folders).toEqual([{ path: '/Users/[YOU]/Documents/Statements', keep_years: 2 }])
  })

  it('blocks saving or finishing while an inline workspace edit is still open', async () => {
    const submitSpy = vi.fn()
    await renderSetup(undefined, {
      wrap: (inner) =>
        new Proxy(inner, {
          get(target, prop, receiver) {
            const v = Reflect.get(target, prop, receiver) as unknown
            if (prop === 'submitSetup') {
              return (...args: Parameters<NamBoxApi['submitSetup']>) => {
                submitSpy()
                return target.submitSetup(...args)
              }
            }
            return typeof v === 'function' ? v.bind(target) : v
          },
        }),
    })

    addWorkspace('Company')
    fireEvent.click(within(screen.getByRole('list', { name: 'Workspaces' })).getByRole('button', { name: 'Edit workspace Company' }))
    fireEvent.click(screen.getByRole('button', { name: 'Finish setup' }))
    expect(screen.getByRole('alert').textContent).toContain('Save or cancel your workspace edit first.')
    expect(submitSpy).not.toHaveBeenCalled()
  })

  it('blocks saving and offers Retry when initial getSetup fails', async () => {
    const api = await StandInApi.create({ clock: fixedClock('2026-12-14T09:00:00Z') })
    let failOnce = true
    const wrapped = new Proxy(api, {
      get(target, prop, receiver) {
        const v = Reflect.get(target, prop, receiver) as unknown
        if (prop === 'getSetup') {
          return async () => {
            if (failOnce) {
              failOnce = false
              throw new Error('offline')
            }
            return target.getSetup()
          }
        }
        return typeof v === 'function' ? v.bind(target) : v
      },
    })

    render(
      <ApiProvider api={wrapped}>
        <Setup />
      </ApiProvider>,
    )

    expect(await screen.findByRole('alert')).toBeTruthy()
    expect(screen.queryByRole('button', { name: 'Save setup' })).toBeNull()

    fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
    expect(await screen.findByLabelText('Workspace name')).toBeTruthy()
  })

  it('shows live forbidden warning for Downloads path with trailing whitespace', async () => {
    await renderSetup()
    fireEvent.change(screen.getByLabelText('Folder path'), { target: { value: '/Users/[YOU]/Downloads   ' } })
    expect(screen.getByRole('alert').textContent).toContain('Downloads and Desktop cannot be used')
  })
})
