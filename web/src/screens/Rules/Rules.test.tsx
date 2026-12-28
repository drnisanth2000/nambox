// @vitest-environment jsdom
// E6 acceptance: Rules screen lists owner and learned rules with conditions/tags/status,
// creates, edits, switches off/on, validates and surfaces API errors, and confirms before deleting.
import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { fixedClock } from '../../api/clock'
import type { NamBoxApi } from '../../api/contract'
import { StandInApi } from '../../api/standin/StandInApi'
import { ApiProvider } from '../../app/ApiContext'
import { Rules } from './Rules'

async function renderRules(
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
      <Rules />
    </ApiProvider>,
  )
  await screen.findByText('Vendor bills go to Company')
  return api
}

function ruleCard(name: string): HTMLElement {
  return screen.getByRole('article', { name })
}

afterEach(cleanup)

describe('Rules', () => {
  it('renders every rule with source, status, conditions, and tags', async () => {
    await renderRules(async (api) => {
      await api.createRule(
        {
          name: 'Clinic lab reports',
          when: { recipient: 'lab@clinic.example.test', subject_has: 'Bloods' },
          then: { add_tags: ['Clinic'] },
        },
        'seed-1',
      )
    })

    const ownerRule = ruleCard('Vendor bills go to Company')
    expect(ownerRule.textContent).toContain('Your rule')
    expect(ownerRule.textContent).toContain('Enabled')
    expect(ownerRule.textContent).toContain('Sender: billing@vendor.example.test')
    expect(ownerRule.textContent).toContain('Company')

    const learnedRule = ruleCard('College office goes to College')
    expect(learnedRule.textContent).toContain('Learned rule')
    expect(learnedRule.textContent).toContain('Enabled')
    expect(learnedRule.textContent).toContain('Sender: office@college.example.test')
    expect(learnedRule.textContent).toContain('College')

    const multiConditionRule = ruleCard('Clinic lab reports')
    expect(multiConditionRule.textContent).toContain('Recipient: lab@clinic.example.test')
    expect(multiConditionRule.textContent).toContain('Subject contains: Bloods')
    expect(multiConditionRule.textContent).toContain('Clinic')
  })

  it('validates before calling createRule and surfaces API errors clearly', async () => {
    const api = await renderRules()
    const createSpy = vi.spyOn(api, 'createRule')

    fireEvent.click(screen.getByRole('button', { name: 'New rule' }))
    const form = screen.getByRole('form', { name: 'New rule' })

    // Missing name
    fireEvent.click(within(form).getByRole('button', { name: 'Create rule' }))
    expect(within(form).getByRole('alert').textContent).toContain('Give this rule a name.')
    expect(createSpy).not.toHaveBeenCalled()

    // Missing condition
    fireEvent.change(within(form).getByLabelText('Rule name'), { target: { value: 'Clinic receipts' } })
    fireEvent.click(within(form).getByRole('button', { name: 'Create rule' }))
    expect(within(form).getByRole('alert').textContent).toContain('Add at least one condition')
    expect(createSpy).not.toHaveBeenCalled()

    // Missing workspace tag
    fireEvent.change(within(form).getByLabelText('Subject contains'), { target: { value: 'Receipt' } })
    fireEvent.click(within(form).getByRole('button', { name: 'Create rule' }))
    expect(within(form).getByRole('alert').textContent).toContain('Pick at least one workspace tag.')
    expect(createSpy).not.toHaveBeenCalled()

    // Custom tag rejected by API surfaces API error clearly
    fireEvent.change(within(form).getByLabelText('Custom tag'), { target: { value: 'Holiday' } })
    fireEvent.click(within(form).getByRole('button', { name: 'Add tag' }))
    expect((within(form).getByLabelText('Holiday') as HTMLInputElement).checked).toBe(true)
    fireEvent.click(within(form).getByRole('button', { name: 'Create rule' }))
    expect(createSpy).toHaveBeenCalledTimes(1)
    expect((await within(form).findByRole('alert')).textContent).toContain(
      'A rule adds one or more of your workspace tags',
    )
  })

  it('creates a new rule and adds it to the list', async () => {
    const api = await renderRules()

    fireEvent.click(screen.getByRole('button', { name: 'New rule' }))
    const form = screen.getByRole('form', { name: 'New rule' })

    fireEvent.change(within(form).getByLabelText('Rule name'), { target: { value: 'Clinic desk letters' } })
    fireEvent.change(within(form).getByLabelText('Sender'), { target: { value: 'desk@clinic.example.test' } })
    fireEvent.click(within(form).getByLabelText('Clinic'))
    fireEvent.click(within(form).getByRole('button', { name: 'Create rule' }))

    expect(await screen.findByRole('article', { name: 'Clinic desk letters' })).toBeTruthy()
    const created = ruleCard('Clinic desk letters')
    expect(created.textContent).toContain('Your rule')
    expect(created.textContent).toContain('Enabled')
    expect(created.textContent).toContain('Sender: desk@clinic.example.test')
    expect(created.textContent).toContain('Clinic')
    expect((await api.listRules()).some((r) => r.name === 'Clinic desk letters')).toBe(true)
  })

  it('retries a lost createRule response with the same key without error', async () => {
    await renderRules(undefined, { lose: { method: 'createRule', times: 1 } })

    fireEvent.click(screen.getByRole('button', { name: 'New rule' }))
    const form = screen.getByRole('form', { name: 'New rule' })
    fireEvent.change(within(form).getByLabelText('Rule name'), { target: { value: 'Invoices by subject' } })
    fireEvent.change(within(form).getByLabelText('Subject contains'), { target: { value: 'Invoice' } })
    fireEvent.click(within(form).getByLabelText('Company'))
    fireEvent.click(within(form).getByRole('button', { name: 'Create rule' }))

    expect(await screen.findByRole('article', { name: 'Invoices by subject' })).toBeTruthy()
    expect(screen.queryByRole('alert')).toBeNull()
  })

  it('edits an existing rule and switches a rule off and back on', async () => {
    const api = await renderRules()

    // Edit rule
    fireEvent.click(within(ruleCard('Vendor bills go to Company')).getByRole('button', { name: 'Edit' }))
    const editForm = screen.getByRole('form', { name: 'Edit rule' })
    fireEvent.change(within(editForm).getByLabelText('Rule name'), { target: { value: 'Vendor invoices' } })
    fireEvent.change(within(editForm).getByLabelText('Subject contains'), { target: { value: 'Statement' } })
    fireEvent.click(within(editForm).getByLabelText('Clinic'))
    fireEvent.click(within(editForm).getByRole('button', { name: 'Save changes' }))

    const updated = await screen.findByRole('article', { name: 'Vendor invoices' })
    expect(updated.textContent).toContain('Subject contains: Statement')
    expect(updated.textContent).toContain('Company')
    expect(updated.textContent).toContain('Clinic')

    // Switch off
    fireEvent.click(within(updated).getByRole('button', { name: 'Switch off' }))
    await screen.findByRole('button', { name: 'Switch on' })
    expect(ruleCard('Vendor invoices').textContent).toContain('Paused')
    expect((await api.listRules()).find((r) => r.name === 'Vendor invoices')?.enabled).toBe(false)

    // Switch back on
    fireEvent.click(within(ruleCard('Vendor invoices')).getByRole('button', { name: 'Switch on' }))
    await within(ruleCard('Vendor invoices')).findByRole('button', { name: 'Switch off' })
    expect(ruleCard('Vendor invoices').textContent).toContain('Enabled')
    expect((await api.listRules()).find((r) => r.name === 'Vendor invoices')?.enabled).toBe(true)
  })

  it('asks for confirmation before deleting a rule: cancel keeps it, confirm deletes it', async () => {
    const api = await renderRules()
    const removeSpy = vi.spyOn(api, 'removeRule')

    // First click asks for confirmation; does not call removeRule
    fireEvent.click(within(ruleCard('Vendor bills go to Company')).getByRole('button', { name: 'Delete' }))
    const card = ruleCard('Vendor bills go to Company')
    expect(within(card).getByText('Delete this rule?')).toBeTruthy()
    expect(within(card).getByRole('button', { name: 'Confirm delete' })).toBeTruthy()
    expect(within(card).getByRole('button', { name: 'Cancel' })).toBeTruthy()
    expect(removeSpy).not.toHaveBeenCalled()

    // Cancel keeps the rule and does not call removeRule
    fireEvent.click(within(card).getByRole('button', { name: 'Cancel' }))
    expect(within(ruleCard('Vendor bills go to Company')).queryByText('Delete this rule?')).toBeNull()
    expect(removeSpy).not.toHaveBeenCalled()
    expect((await api.listRules()).some((r) => r.name === 'Vendor bills go to Company')).toBe(true)

    // Confirm calls removeRule and removes the rule from the screen
    fireEvent.click(within(ruleCard('Vendor bills go to Company')).getByRole('button', { name: 'Delete' }))
    fireEvent.click(within(ruleCard('Vendor bills go to Company')).getByRole('button', { name: 'Confirm delete' }))

    await vi.waitFor(() => {
      expect(screen.queryByRole('article', { name: 'Vendor bills go to Company' })).toBeNull()
    })
    expect(removeSpy).toHaveBeenCalledTimes(1)
    expect((await api.listRules()).some((r) => r.name === 'Vendor bills go to Company')).toBe(false)
  })

  it('renders extended rule conditions including list_id, subject_pattern, mail_category, and has_attachment: false', async () => {
    await renderRules(async (api) => {
      const origList = api.listRules.bind(api)
      api.listRules = async () => [
        ...(await origList()),
        {
          id: 'rule-ext-1',
          name: 'Newsletter mute rule',
          source: 'owner',
          enabled: true,
          when: {
            list_id: 'news.promo.example',
            subject_pattern: 'Weekly .* Digest',
            mail_category: 'promotions',
            has_attachment: false,
          },
          then: { add_tags: ['Personal'], action: 'trash' },
          created_at: '2026-12-28T09:00:00Z',
        },
      ]
    })

    const card = await screen.findByRole('article', { name: 'Newsletter mute rule' })
    expect(card.textContent).toContain('Mailing list: news.promo.example')
    expect(card.textContent).toContain('Subject pattern: Weekly .* Digest')
    expect(card.textContent).toContain('Category: promotions')
    expect(card.textContent).toContain('Attachment: No attachment')
  })
})
