// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { FilingPicker } from './FilingPicker'

afterEach(() => {
  cleanup()
  delete (window as unknown as { namboxDesktop?: unknown }).namboxDesktop
})

describe('FilingPicker (GB5, V2-10, V2-26)', () => {
  it('switches 3-way target, rolls India FY live between Mar 31 and Apr 1, and toggles Permanent folder', () => {
    render(
      <FilingPicker
        initialWorkspace="Clinic"
        initialCategory="Tax & GST"
        initialDocumentDate="2026-03-31"
        initialEntity="Horizon"
        initialDocType="Invoice"
        initialShortRef="INV-104"
      />,
    )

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

    fireEvent.click(screen.getByRole('button', { name: 'Local Drive' }))
    expect(screen.getByLabelText('Custom folder path (optional override)')).toBeTruthy()

    fireEvent.click(screen.getByLabelText(/Permanent folder/i))
    expect(screen.getByTestId('filing-fy-badge').textContent).toBe('Permanent')
    expect(screen.getByTestId('filing-path-preview').textContent).toBe(
      'Clinic/Permanent/2026-04-01 Horizon Invoice INV-104.pdf',
    )
  })

  it('rejects Downloads, Desktop, Downloads.., and drive prefixes inline and disables Propose Filing', () => {
    render(<FilingPicker initialDocumentDate="2026-04-01" />)
    const folderInput = screen.getByLabelText('Custom folder path (optional override)')
    const proposeBtn = screen.getByRole('button', { name: 'Propose Filing' }) as HTMLButtonElement

    for (const bad of ['~/Downloads/Bills', '/Users/owner/Desktop', 'Clinic/Downloads..', 'C:/Clinic']) {
      fireEvent.change(folderInput, { target: { value: bad } })
      expect(screen.getByTestId('filing-path-error').textContent).toMatch(/Downloads, Desktop/i)
      expect(proposeBtn.disabled).toBe(true)
    }

    fireEvent.change(folderInput, { target: { value: 'Clinic/FY2026-27/Insurance' } })
    expect(screen.queryByTestId('filing-path-error')).toBeNull()
    expect(proposeBtn.disabled).toBe(false)
  })

  it('invokes GB1 Electron window.namboxDesktop.pickFilingFolder IPC ({ canceled, folder }) and falls back gracefully', async () => {
    const { unmount } = render(<FilingPicker initialDocumentDate="2026-04-01" />)
    expect((screen.getByRole('button', { name: 'Select…' }) as HTMLButtonElement).disabled).toBe(true)
    expect(screen.getByText(/available inside the NamBox Mac app/i)).toBeTruthy()
    unmount()

    const pickFilingFolder = vi.fn()
      .mockResolvedValueOnce({ canceled: true, folder: null })
      .mockResolvedValueOnce({ canceled: false, folder: 'Clinic/FY2026-27/Bank Statements' })
    ;(window as unknown as { namboxDesktop: { isDesktop: true; pickFilingFolder: typeof pickFilingFolder } }).namboxDesktop = {
      isDesktop: true,
      pickFilingFolder,
    }
    render(<FilingPicker initialDocumentDate="2026-04-01" />)
    const selectBtn = screen.getByRole('button', { name: 'Select…' }) as HTMLButtonElement
    expect(selectBtn.disabled).toBe(false)

    // Cancel leaves input untouched.
    fireEvent.click(selectBtn)
    await waitFor(() => expect(pickFilingFolder).toHaveBeenCalledTimes(1))
    expect((screen.getByLabelText('Custom folder path (optional override)') as HTMLInputElement).value).toBe('')

    // Selection populates folder path.
    fireEvent.click(selectBtn)
    await waitFor(() => {
      expect((screen.getByLabelText('Custom folder path (optional override)') as HTMLInputElement).value).toBe(
        'Clinic/FY2026-27/Bank Statements',
      )
    })
  })

  it('never includes the local PDF password in onPropose payloads and omits misleading defaults when blank', async () => {
    const onPropose = vi.fn()
    render(<FilingPicker initialDocumentDate="2026-04-01" onPropose={onPropose} />)

    expect(screen.getByTestId('filing-path-preview').textContent).not.toContain('Drive not connected')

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

  it('ignores hidden Mac custom folder when switched to Google Drive-only mode (5017425021)', async () => {
    const onPropose = vi.fn()
    render(
      <FilingPicker
        initialWorkspace="Clinic"
        initialCategory="Tax & GST"
        initialDocumentDate="2026-04-01"
        onPropose={onPropose}
      />,
    )

    fireEvent.change(screen.getByLabelText('Custom folder path (optional override)'), {
      target: { value: 'MacOnly/Subfolder' },
    })
    expect(screen.getByTestId('filing-path-preview').textContent).toContain('MacOnly/Subfolder/')

    fireEvent.click(screen.getByRole('button', { name: 'Google Drive' }))
    expect(screen.getByTestId('filing-path-preview').textContent).toContain('Clinic/FY2026-27/Tax & GST/')
    expect(screen.getByTestId('filing-path-preview').textContent).not.toContain('MacOnly')

    fireEvent.click(screen.getByRole('button', { name: 'Propose Filing' }))
    await waitFor(() => expect(onPropose).toHaveBeenCalledTimes(1))
    expect(onPropose.mock.calls[0]![0]).toMatchObject({
      target: 'gdrive',
      folder: 'Clinic/FY2026-27/Tax & GST',
    })
  })

  it('rejects tilde/drive prefixes with blocked=true and requires document date on non-password Permanent previews (5017425009, 5017424922)', async () => {
    const { buildClientFilingPreview } = await import('../../api/filing')

    for (const bad of ['~/Clinic', '/~/Clinic', '\\~/Clinic', '/Users/owner/Clinic', 'C:/Clinic', 'C:\\Users\\owner\\Clinic', '/']) {
      const res = buildClientFilingPreview({
        workspace: 'Clinic',
        category: 'General',
        permanent: false,
        documentDate: '2026-04-01',
        entity: 'Apex',
        docType: 'Invoice',
        shortRef: '',
        customFolderPath: bad,
      })
      expect(res.ok, bad).toBe(false)
      expect(res.blocked, bad).toBe(true)
    }

    const permMissingDate = buildClientFilingPreview({
      workspace: 'Personal',
      category: 'General',
      permanent: true,
      documentDate: '',
      entity: 'Passport',
      docType: 'Scan',
      shortRef: '',
      customFolderPath: '',
      passwordProtected: false,
    })
    expect(permMissingDate.ok).toBe(false)
    expect(permMissingDate.fileName).not.toContain('YYYY-MM-DD')

    const permPassword = buildClientFilingPreview({
      workspace: 'Personal',
      category: 'General',
      permanent: true,
      documentDate: '',
      entity: 'Deed',
      docType: 'Scan',
      shortRef: '',
      customFolderPath: '',
      passwordProtected: true,
    })
    expect(permPassword.ok).toBe(true)
    expect(permPassword.folderPath).toBe('Personal/Permanent')

    // Invalid filename tokens match server 422 rejections (5029319786).
    for (const badEntity of ['///', 'Desktop', 'Downloads', 'CON']) {
      const badToken = buildClientFilingPreview({
        workspace: 'Clinic',
        category: 'General',
        permanent: false,
        documentDate: '2026-04-01',
        entity: badEntity,
        docType: 'Invoice',
        shortRef: '',
        customFolderPath: '',
      })
      expect(badToken.ok, badEntity).toBe(false)
    }
  })

  it('disables Open PDF when onOpenPdf handler is not provided (5029319801)', () => {
    render(<FilingPicker initialDocumentDate="2026-04-01" />)
    fireEvent.click(screen.getByLabelText(/Password-protected PDF/i))
    const openBtn = screen.getByRole('button', { name: 'Open PDF' }) as HTMLButtonElement
    expect(openBtn.disabled).toBe(true)
    expect(openBtn.title).toMatch(/Mac app/i)
  })

  it('auto-switches Google Drive to Local Drive and disables Google Drive when password-protected is checked (Qodo #7)', () => {
    render(<FilingPicker initialTarget="gdrive" initialDocumentDate="2026-04-01" />)
    const gdriveBtn = screen.getByRole('button', { name: 'Google Drive' }) as HTMLButtonElement
    const macBtn = screen.getByRole('button', { name: 'Local Drive' }) as HTMLButtonElement
    expect(gdriveBtn.getAttribute('aria-pressed')).toBe('true')
    expect(gdriveBtn.disabled).toBe(false)

    fireEvent.click(screen.getByLabelText(/Password-protected PDF/i))
    expect(gdriveBtn.disabled).toBe(true)
    expect(gdriveBtn.getAttribute('aria-pressed')).toBe('false')
    expect(macBtn.getAttribute('aria-pressed')).toBe('true')
  })
})
