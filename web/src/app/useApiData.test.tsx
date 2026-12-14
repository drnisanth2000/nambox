// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, render, screen } from '@testing-library/react'
import { fixedClock } from '../api/clock'
import { StandInApi } from '../api/standin/StandInApi'
import { ApiProvider } from './ApiContext'
import { useApiData } from './useApiData'

afterEach(cleanup)

function deferred<T>() {
  let resolve!: (v: T) => void
  const promise = new Promise<T>((r) => (resolve = r))
  return { promise, resolve }
}

function Probe({ id, loads }: { id: string; loads: Record<string, Promise<string>> }) {
  const r = useApiData(() => loads[id]!, [id])
  return <p data-testid="out">{r.status}:{r.data ?? ''}</p>
}

async function setup() {
  return StandInApi.create({ clock: fixedClock('2026-12-14T09:00:00Z') })
}

describe('useApiData', () => {
  it('ignores a stale response when deps change mid-flight', async () => {
    const api = await setup()
    const a = deferred<string>()
    const b = deferred<string>()
    const loads = { a: a.promise, b: b.promise }
    const tree = (id: string) => (
      <ApiProvider api={api}>
        <Probe id={id} loads={loads} />
      </ApiProvider>
    )
    const { rerender } = render(tree('a'))
    rerender(tree('b'))
    await act(async () => b.resolve('new'))
    await act(async () => a.resolve('old'))
    expect(screen.getByTestId('out').textContent).toBe('ready:new')
  })

  it('does not set state after unmount', async () => {
    const api = await setup()
    const a = deferred<string>()
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {})
    const { unmount } = render(
      <ApiProvider api={api}>
        <Probe id="a" loads={{ a: a.promise }} />
      </ApiProvider>,
    )
    unmount()
    await act(async () => a.resolve('late'))
    expect(errors).not.toHaveBeenCalled()
    errors.mockRestore()
  })
})
