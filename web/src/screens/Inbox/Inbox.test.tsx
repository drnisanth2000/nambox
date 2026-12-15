// @vitest-environment jsdom
// E2 acceptance: views by tag, one mail in several views, a suggestion card with its source,
// and the side-by-side display that stays hidden on the blind tenth until the owner decides.
import { afterEach, describe, expect, it } from 'vitest'
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { fixedClock } from '../../api/clock'
import { StandInApi } from '../../api/standin/StandInApi'
import { ApiProvider } from '../../app/ApiContext'
import { Inbox } from './Inbox'

async function renderInbox(prepare?: (api: StandInApi) => Promise<void>) {
  const api = await StandInApi.create({ clock: fixedClock('2026-12-14T09:00:00Z') })
  if (prepare) await prepare(api)
  render(<ApiProvider api={api}><Inbox /></ApiProvider>)
  await screen.findByText('Invoice for November')
  return api
}

const listed = () => within(screen.getByRole('list', { name: 'Mail' })).queryAllByRole('button')
  .map((b) => b.querySelector('div')?.textContent)
const view = (name: string) => fireEvent.click(within(screen.getByRole('group', { name: 'Views' })).getByRole('button', { name }))
const open = (title: string) => fireEvent.click(screen.getByText(title, { selector: 'div' }))

afterEach(cleanup)

describe('Inbox', () => {
  it('All workspaces shows every mail; a workspace view shows only its tag', async () => {
    await renderInbox()
    expect([...listed()].sort()).toEqual(['Invoice for November', 'Timetable change', 'Weekly newsletter'])
    view('Company')
    expect(listed()).toEqual(['Invoice for November'])
    view('Clinic')
    expect(listed()).toEqual([])
    expect(screen.getByText('No mail in Clinic.')).toBeTruthy()
  })

  it('one mail shows in each of its workspace views', async () => {
    await renderInbox(async (api) => {
      const r = await api.getRecord('mail-1')
      await api.tagMail('mail-1', r.current.id, r.current.content_hash, ['Company', 'College'], 'test-tag-1')
    })
    view('Company')
    expect(listed()).toContain('Invoice for November')
    view('College')
    expect(listed()).toContain('Invoice for November')
  })

  it('a suggestion card says where it came from', async () => {
    await renderInbox(async (api) => {
      const r = await api.getRecord('mail-1')
      await api.createProposal({ origin: 'rule', on_behalf_of: 'Vendor bills go to Company', rationale: 'File the bill in Company.',
        items: [{ record_id: 'mail-1', base_version_id: r.current.id, set: { workspace_tags: ['Company', 'College'] } }] },
      'test-proposal-1')
    })
    open('Invoice for November')
    const card = await screen.findByTestId('suggestion')
    expect(card.textContent).toContain('File the bill in Company.')
    expect(card.textContent).toContain('From the rule "Vendor bills go to Company"')
  })

  it('a mail outside the study shows no side-by-side card', async () => {
    await renderInbox()
    open('Invoice for November')
    await screen.findByRole('region', { name: 'Selected mail' })
    expect(screen.queryByRole('region', { name: 'Side-by-side suggestions' })).toBeNull()
  })

  it('a hidden study mail shows no proposal before the decision', async () => {
    const api = await renderInbox()
    open('Weekly newsletter')
    const study = await screen.findByRole('region', { name: 'Side-by-side suggestions' })
    expect(within(study).getByText(/hidden tenth/)).toBeTruthy()
    expect(screen.queryByTestId('suggestion-left')).toBeNull()
    expect(screen.queryByTestId('suggestion-right')).toBeNull()
    expect(within(study).queryByText(/Suggestion 1|Suggestion 2|From your rules|From the AI/)).toBeNull()

    fireEvent.click(within(study).getByLabelText('Archive'))
    fireEvent.click(within(study).getByRole('button', { name: 'Save my choice' }))

    expect(await screen.findByText('Only the AI matched your choice.')).toBeTruthy()
    expect(screen.getByTestId('suggestion-left').textContent).toContain('From your rules')
    expect(screen.getByTestId('suggestion-right').textContent).toContain('From the AI')
    expect((await api.getStudyCard('mail-3')).decided).toBe(true)
  })

  it('an open study mail shows both suggestions, and who made each only after the choice', async () => {
    await renderInbox()
    open('Timetable change')
    const left = await screen.findByTestId('suggestion-left')
    const right = screen.getByTestId('suggestion-right')
    expect(left.textContent).toContain('College · Reply')
    expect(right.textContent).toContain('College · Keep in the inbox')
    expect(left.textContent).not.toMatch(/From your rules|From the AI/)
    expect(right.textContent).not.toMatch(/From your rules|From the AI/)

    fireEvent.click(within(left).getByRole('button', { name: 'Choose Suggestion 1' }))
    expect(await screen.findByText('Only the AI matched your choice.')).toBeTruthy()
    expect(screen.getByTestId('suggestion-left').textContent).toContain('From the AI')
    expect(screen.getByTestId('suggestion-right').textContent).toContain('From your rules')
  })
})
