// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { FilingPicker } from './FilingPicker'

afterEach(() => {
  cleanup()
  delete (window as unknown as { nambox?: unknown }).nambox
})

describe('FilingPicker (GB5, V2-10, V2-26)', () => {
  it('switches 3-way target, rolls India FY live between Mar 31 and Apr 1, and toggles Permanent folder', () => {
    render(<FilingPicker initialDocumentDate="2026-03-31" />)

    expect(screen.getByTestId('filing-fy-badge').textContent).toBe('FY2025-26')
    expect(screen.getByTestId('filing-path-preview').textContent).toBe(
      'Clinic/FY2025-26/Tax & GST/2026-03-31 Horizon Invoice INV-104.pdf',
    )

    fireEvent.change(screen.getByLabelText('Document date'), { target: { value: '2026-04-01' } })
    expect(screen.getByTestId('filing-fy-badge').textContent).toBe('FY2026-27')
    expect(screen.getByTestId('filing-path-preview').textContent).toBe(
      'Clinic/FY2026-27/Tax & GST/2026-04-01 Horizon Invoice INV-104.pdf',
    )

    fireEvent.click(screen.getByRole('button', { name: 'Google Drive' }))
    expect(screen.queryByLabelText('Custom folder path (optional override)')).toBeNull()

    fireEvent.click(screen.getByRole('button', { name: 'Mac Folder' }))
    expect(screen.getByLabelText('Custom folder path (optional override)')).toBeTruthy()

    fireEvent.click(screen.getByLabelText(/Permanent folder/i))
    expect(screen.getByTestId('filing-fy-badge').textContent).toBe('Permanent')
    expect(screen.getByTestId('filing-path-preview').textContent).toBe(
      'Clinic/Permanent/2026-04-01 Horizon Invoice INV-104.pdf',
    )
  })

  it('rejects Downloads and Desktop inline and disables Propose Filing', () => {
    render(<FilingPicker />)
    const folderInput = screen.getByLabelText('Custom folder path (optional override)')
    const proposeBtn = screen.getByRole('button', { name: 'Propose Filing' }) as HTMLButtonElement

    fireEvent.change(folderInput, { target: { value: '~/Downloads/Bills' } })
    expect(screen.getByTestId('filing-path-error').textContent).toMatch(/Downloads and Desktop/i)
    expect(proposeBtn.disabled).toBe(true)

    fireEvent.change(folderInput, { target: { value: '/Users/owner/Desktop' } })
    expect(screen.getByTestId('filing-path-error').textContent).toMatch(/Downloads and Desktop/i)
    expect(proposeBtn.disabled).toBe(true)

    fireEvent.change(folderInput, { target: { value: 'Clinic/FY2026-27/Insurance' } })
    expect(screen.queryByTestId('filing-path-error')).toBeNull()
    expect(proposeBtn.disabled).toBe(false)
  })

  it('invokes GB1 Mac folder picker IPC when available and falls back gracefully in browsers', async () => {
    const { unmount } = render(<FilingPicker />)
    expect((screen.getByRole('button', { name: 'Select…' }) as HTMLButtonElement).disabled).toBe(true)
    expect(screen.getByText(/available inside the NamBox Mac app/i)).toBeTruthy()
    unmount()

    const selectFilingFolder = vi.fn(async () => 'Clinic/FY2026-27/Bank Statements')
    ;(window as unknown as { nambox: { selectFilingFolder: typeof selectFilingFolder } }).nambox = {
      selectFilingFolder,
    }
    render(<FilingPicker />)
    const selectBtn = screen.getByRole('button', { name: 'Select…' }) as HTMLButtonElement
    expect(selectBtn.disabled).toBe(false)
    fireEvent.click(selectBtn)

    await waitFor(() => {
      expect((screen.getByLabelText('Custom folder path (optional override)') as HTMLInputElement).value).toBe(
        'Clinic/FY2026-27/Bank Statements',
      )
    })
  })

  it('never includes the local PDF password in onPropose payloads', async () => {
    const onPropose = vi.fn()
    render(<FilingPicker onPropose={onPropose} />)

    fireEvent.click(screen.getByLabelText(/Password-protected PDF/i))
    const pwInput = screen.getByLabelText('Local PDF password') as HTMLInputElement
    fireEvent.change(pwInput, { target: { value: 'secret-local-only' } })
    expect(screen.getByRole('button', { name: 'Open PDF' })).toBeTruthy()

    fireEvent.click(screen.getByRole('button', { name: 'Propose Filing' }))
    await waitFor(() => expect(onPropose).toHaveBeenCalledTimes(1))

    const payload = onPropose.mock.calls[0]![0] as Record<string, unknown>
    expect(payload.password_protected).toBe(true)
    expect(payload.file_name).toBeNull()
    expect(JSON.stringify(payload)).not.toContain('secret-local-only')
    expect(pwInput.value).toBe('')
  })
})
