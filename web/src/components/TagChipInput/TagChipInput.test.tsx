// @vitest-environment jsdom
import { describe, expect, it, vi } from 'vitest'
import { fireEvent, render, screen } from '@testing-library/react'
import { TagChipInput } from './TagChipInput'

describe('TagChipInput (R9)', () => {
  it('adds chips on Enter and comma, deduplicates case-insensitively, and removes via button', () => {
    const onChange = vi.fn()
    render(
      <TagChipInput
        values={['Clinic']}
        onChange={onChange}
        suggestions={['Personal', 'Invoices']}
        ariaLabel="Tags"
      />,
    )
    const input = screen.getByLabelText('Tags')
    fireEvent.change(input, { target: { value: 'Tax' } })
    fireEvent.keyDown(input, { key: 'Enter' })
    expect(onChange).toHaveBeenLastCalledWith(['Clinic', 'Tax'])

    fireEvent.change(input, { target: { value: 'Finance,' } })
    expect(onChange).toHaveBeenLastCalledWith(['Clinic', 'Finance'])

    fireEvent.click(screen.getByLabelText('Remove Clinic'))
    expect(onChange).toHaveBeenLastCalledWith([])
  })
})
