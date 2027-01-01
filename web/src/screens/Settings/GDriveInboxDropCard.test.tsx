// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { GDriveInboxDropCard } from './GDriveInboxDropCard'

afterEach(() => {
  cleanup()
})

describe('GDriveInboxDropCard', () => {
  it('renders a calm Connect Google Drive first state when disconnected', async () => {
    const loadStatus = vi.fn(async () => ({
      connected: false,
      folder_path: 'NamBox/Inbox-Drop',
      folder_id: null,
      last_sync_at: null,
      last_sync_result: null,
      synced_count: 0,
      pdf_text_extraction_enabled: false,
    }))

    render(<GDriveInboxDropCard loadStatus={loadStatus} />)

    await waitFor(() => {
      expect(screen.getByText('Connect Google Drive first')).toBeTruthy()
    })
    expect(screen.getByText('Google Drive Inbox-Drop (24/7)')).toBeTruthy()
    expect(screen.queryByRole('alert')).toBeNull()
    expect(screen.queryByRole('button', { name: /Sync Inbox-Drop now/i })).toBeNull()
  })

  it('shows folder status, accurate sync counts, and triggers 1-click Sync Inbox-Drop now when connected', async () => {
    const loadStatus = vi
      .fn()
      .mockResolvedValueOnce({
        connected: true,
        folder_path: 'NamBox/Inbox-Drop',
        folder_id: 'folder-1',
        last_sync_at: '2026-06-15T10:00:00.000Z',
        last_sync_result: null,
        synced_count: 4,
        pdf_text_extraction_enabled: true,
      })
      .mockResolvedValueOnce({
        connected: true,
        folder_path: 'NamBox/Inbox-Drop',
        folder_id: 'folder-1',
        last_sync_at: '2026-06-15T10:30:00.000Z',
        last_sync_result: null,
        synced_count: 6,
        pdf_text_extraction_enabled: true,
      })
    const syncNow = vi.fn(async () => ({
      folder_id: 'folder-1',
      folder_path: 'NamBox/Inbox-Drop',
      scanned: 4,
      imported: 2,
      skipped_existing: 1,
      skipped_oversized: 1,
      failed: 0,
      synced_at: '2026-06-15T10:30:00.000Z',
      records: [
        {
          record_id: 'rec-1',
          title: 'Receipt One',
          drop_filename: 'receipt_one.txt',
          gdrive_file_id: 'file-1',
          created_at: '2026-06-15T10:30:00.000Z',
        },
      ],
    }))

    render(<GDriveInboxDropCard loadStatus={loadStatus} syncNow={syncNow} />)

    const btn = await screen.findByRole('button', { name: /Sync Inbox-Drop now/i })
    expect(screen.getByText(/4 imported/i)).toBeTruthy()

    fireEvent.click(btn)

    await waitFor(() => {
      expect(syncNow).toHaveBeenCalledTimes(1)
      expect(loadStatus).toHaveBeenCalledTimes(2)
      const statusEl = screen.getByRole('status')
      expect(statusEl.textContent).toContain('imported 2 new files')
      expect(statusEl.textContent).toContain('1 already imported')
      expect(statusEl.textContent).toContain('1 skipped (over 15 MiB)')
    })
    expect(screen.getByText(/6 imported/i)).toBeTruthy()
  })

  it('uses role="alert" when sync has failed > 0 and imported === 0', async () => {
    const loadStatus = vi.fn(async () => ({
      connected: true,
      folder_path: 'NamBox/Inbox-Drop',
      folder_id: 'folder-1',
      last_sync_at: null,
      last_sync_result: null,
      synced_count: 0,
      pdf_text_extraction_enabled: false,
    }))
    const syncNow = vi.fn(async () => ({
      folder_id: 'folder-1',
      folder_path: 'NamBox/Inbox-Drop',
      scanned: 2,
      imported: 0,
      skipped_existing: 0,
      skipped_oversized: 0,
      failed: 2,
      synced_at: '2026-06-15T10:30:00.000Z',
      records: [],
    }))

    render(<GDriveInboxDropCard loadStatus={loadStatus} syncNow={syncNow} />)
    const btn = await screen.findByRole('button', { name: /Sync Inbox-Drop now/i })
    fireEvent.click(btn)

    await waitFor(() => {
      const alert = screen.getByRole('alert')
      expect(alert.textContent).toContain('2 failed')
    })
    expect(screen.queryByRole('status')).toBeNull()
  })

  it('renders a distinct load-error alert with Retry button when status load fails with 500/network error', async () => {
    const loadStatus = vi
      .fn()
      .mockRejectedValueOnce(new Error('Could not load Inbox-Drop status (500)'))
      .mockResolvedValueOnce({
        connected: true,
        folder_path: 'NamBox/Inbox-Drop',
        folder_id: 'folder-1',
        last_sync_at: null,
        last_sync_result: null,
        synced_count: 1,
        pdf_text_extraction_enabled: false,
      })

    render(<GDriveInboxDropCard loadStatus={loadStatus} />)

    const alert = await screen.findByRole('alert')
    expect(alert.textContent).toContain('Could not load Inbox-Drop status (500)')

    const retryBtn = screen.getByRole('button', { name: /Retry/i })
    fireEvent.click(retryBtn)

    await waitFor(() => {
      expect(loadStatus).toHaveBeenCalledTimes(2)
      expect(screen.getByRole('button', { name: /Sync Inbox-Drop now/i })).toBeTruthy()
    })
    expect(screen.queryByRole('alert')).toBeNull()
  })

  it('toggles drive.readonly opt-in, shows reconnect CTA on mismatch, and navigates to auth_url', async () => {
    const loadStatus = vi.fn(async () => ({
      connected: true,
      folder_path: 'NamBox/Inbox-Drop',
      folder_id: 'folder-1',
      last_sync_at: null,
      last_sync_result: null,
      synced_count: 2,
      pdf_text_extraction_enabled: false,
      allow_gdrive_readonly: false,
      has_readonly_scope: false,
      scope: 'https://www.googleapis.com/auth/drive.file',
    }))
    const updateSettings = vi.fn(async ({ allow_gdrive_readonly }: { allow_gdrive_readonly: boolean }) => ({
      allow_gdrive_readonly,
      has_readonly_scope: false,
      scope: 'https://www.googleapis.com/auth/drive.file',
      reconnect_required: allow_gdrive_readonly,
    }))
    const requestAuthUrl = vi.fn(async () => ({
      auth_url: 'https://accounts.google.com/o/oauth2/v2/auth?scope=drive.file+drive.readonly',
      state: 'state-1',
      scope: 'https://www.googleapis.com/auth/drive.file https://www.googleapis.com/auth/drive.readonly',
      code_challenge_method: 'S256',
    }))
    const navigateToAuthUrl = vi.fn()

    render(
      <GDriveInboxDropCard
        loadStatus={loadStatus}
        updateSettings={updateSettings}
        requestAuthUrl={requestAuthUrl}
        navigateToAuthUrl={navigateToAuthUrl}
      />,
    )

    await screen.findByRole('button', { name: /Sync Inbox-Drop now/i })
    expect(screen.getByTestId('inbox-drop-scope-badge').textContent).toBe('drive.file')
    expect(screen.queryByTestId('inbox-drop-reconnect-callout')).toBeNull()

    const checkbox = screen.getByRole('checkbox', {
      name: /Allow reading manually uploaded Drive files/i,
    }) as HTMLInputElement
    expect(checkbox.checked).toBe(false)

    fireEvent.click(checkbox)

    await waitFor(() => {
      expect(updateSettings).toHaveBeenCalledWith({ allow_gdrive_readonly: true })
      expect(screen.getByTestId('inbox-drop-reconnect-callout')).toBeTruthy()
    })

    const reconnectBtn = screen.getByRole('button', { name: /Reconnect Google Drive to apply scope/i })
    fireEvent.click(reconnectBtn)

    await waitFor(() => {
      expect(requestAuthUrl).toHaveBeenCalledWith({ include_readonly: true })
      expect(navigateToAuthUrl).toHaveBeenCalledWith(
        'https://accounts.google.com/o/oauth2/v2/auth?scope=drive.file+drive.readonly',
      )
    })
  })

  it('shows a calm error alert if Drive OAuth is not configured (503) when reconnecting', async () => {
    const loadStatus = vi.fn(async () => ({
      connected: true,
      folder_path: 'NamBox/Inbox-Drop',
      folder_id: 'folder-1',
      last_sync_at: null,
      last_sync_result: null,
      synced_count: 0,
      pdf_text_extraction_enabled: false,
      allow_gdrive_readonly: true,
      has_readonly_scope: false,
      scope: 'https://www.googleapis.com/auth/drive.file',
    }))
    const requestAuthUrl = vi.fn(async () => {
      throw new Error('Google Drive OAuth is not configured on this server.')
    })

    render(<GDriveInboxDropCard loadStatus={loadStatus} requestAuthUrl={requestAuthUrl} />)

    const reconnectBtn = await screen.findByRole('button', { name: /Reconnect Google Drive to apply scope/i })
    fireEvent.click(reconnectBtn)

    await waitFor(() => {
      const alert = screen.getByRole('alert')
      expect(alert.textContent).toContain('Google Drive OAuth is not configured on this server.')
    })
  })

  it('wipes card state deterministically on CF_REAUTH_EVENT and nambox:unauthorized (V2-25)', async () => {
    const { CF_REAUTH_EVENT } = await import('../../api/http/transport')
    const loadStatus = vi.fn(async () => ({
      connected: true,
      folder_path: 'NamBox/Inbox-Drop',
      folder_id: 'folder-1',
      last_sync_at: '2026-06-15T10:00:00.000Z',
      last_sync_result: null,
      synced_count: 5,
      pdf_text_extraction_enabled: true,
      allow_gdrive_readonly: true,
      has_readonly_scope: true,
      scope: 'https://www.googleapis.com/auth/drive.file https://www.googleapis.com/auth/drive.readonly',
    }))

    render(<GDriveInboxDropCard loadStatus={loadStatus} />)

    await screen.findByRole('button', { name: /Sync Inbox-Drop now/i })
    expect(screen.getByTestId('inbox-drop-scope-badge').textContent).toBe('drive.file + drive.readonly')

    window.dispatchEvent(new CustomEvent(CF_REAUTH_EVENT))

    await waitFor(() => {
      expect(screen.getByText('Connect Google Drive first')).toBeTruthy()
      expect(screen.getByTestId('inbox-drop-scope-badge').textContent).toBe('drive.file')
    })
  })

  it('rejects non-Google or javascript: auth_url values without navigating', async () => {
    const loadStatus = vi.fn(async () => ({
      connected: true,
      folder_path: 'NamBox/Inbox-Drop',
      folder_id: 'folder-1',
      last_sync_at: null,
      last_sync_result: null,
      synced_count: 0,
      pdf_text_extraction_enabled: false,
      allow_gdrive_readonly: true,
      has_readonly_scope: false,
      scope: 'https://www.googleapis.com/auth/drive.file',
    }))
    const navigateToAuthUrl = vi.fn()
    const requestAuthUrl = vi
      .fn()
      .mockResolvedValueOnce({
        auth_url: 'https://evil.example.test/oauth',
        state: 's1',
        scope: 'https://www.googleapis.com/auth/drive.file https://www.googleapis.com/auth/drive.readonly',
        code_challenge_method: 'S256',
      })
      .mockResolvedValueOnce({
        auth_url: 'javascript:alert(1)',
        state: 's2',
        scope: 'https://www.googleapis.com/auth/drive.file https://www.googleapis.com/auth/drive.readonly',
        code_challenge_method: 'S256',
      })

    render(
      <GDriveInboxDropCard
        loadStatus={loadStatus}
        requestAuthUrl={requestAuthUrl}
        navigateToAuthUrl={navigateToAuthUrl}
      />,
    )

    const reconnectBtn = await screen.findByRole('button', { name: /Reconnect Google Drive to apply scope/i })

    fireEvent.click(reconnectBtn)
    await waitFor(() => {
      expect(screen.getByRole('alert').textContent).toContain('Google Drive OAuth returned an invalid authorization link.')
    })
    expect(navigateToAuthUrl).not.toHaveBeenCalled()

    fireEvent.click(reconnectBtn)
    await waitFor(() => {
      expect(requestAuthUrl).toHaveBeenCalledTimes(2)
      expect(screen.getByRole('alert').textContent).toContain('Google Drive OAuth returned an invalid authorization link.')
    })
    expect(navigateToAuthUrl).not.toHaveBeenCalled()
  })

  it('ignores stale deferred loadStatus() resolving after handleToggleReadonly(true) completes', async () => {
    let resolveDeferredFollowUp!: (value: import('../../api/inboxDrop').InboxDropStatus) => void
    const deferredFollowUp = new Promise<import('../../api/inboxDrop').InboxDropStatus>((resolve) => {
      resolveDeferredFollowUp = resolve
    })

    const loadStatus = vi
      .fn()
      .mockResolvedValueOnce({
        connected: true,
        folder_path: 'NamBox/Inbox-Drop',
        folder_id: 'folder-1',
        last_sync_at: null,
        last_sync_result: null,
        synced_count: 1,
        pdf_text_extraction_enabled: false,
        allow_gdrive_readonly: false,
        has_readonly_scope: false,
        scope: 'https://www.googleapis.com/auth/drive.file',
      })
      .mockReturnValueOnce(deferredFollowUp)

    const syncNow = vi.fn(async () => ({
      folder_id: 'folder-1',
      folder_path: 'NamBox/Inbox-Drop',
      scanned: 1,
      imported: 0,
      skipped_existing: 1,
      skipped_oversized: 0,
      failed: 0,
      synced_at: '2026-06-15T10:30:00.000Z',
      records: [],
    }))

    const updateSettings = vi.fn(async ({ allow_gdrive_readonly }: { allow_gdrive_readonly: boolean }) => ({
      allow_gdrive_readonly,
      has_readonly_scope: false,
      scope: 'https://www.googleapis.com/auth/drive.file',
      reconnect_required: allow_gdrive_readonly,
    }))

    render(
      <GDriveInboxDropCard
        loadStatus={loadStatus}
        syncNow={syncNow}
        updateSettings={updateSettings}
      />,
    )

    const syncBtn = await screen.findByRole('button', { name: /Sync Inbox-Drop now/i })
    fireEvent.click(syncBtn)

    // Wait for follow-up loadStatus() to be in-flight
    await waitFor(() => {
      expect(loadStatus).toHaveBeenCalledTimes(2)
    })

    // User toggles opt-in ON while follow-up loadStatus() is still pending
    const checkbox = screen.getByRole('checkbox', {
      name: /Allow reading manually uploaded Drive files/i,
    }) as HTMLInputElement
    fireEvent.click(checkbox)

    await waitFor(() => {
      expect(updateSettings).toHaveBeenCalledWith({ allow_gdrive_readonly: true })
      expect(checkbox.checked).toBe(true)
      expect(screen.getByTestId('inbox-drop-reconnect-callout')).toBeTruthy()
    })

    // Now the stale deferred loadStatus() resolves with allow_gdrive_readonly: false
    await act(async () => {
      resolveDeferredFollowUp({
        connected: true,
        folder_path: 'NamBox/Inbox-Drop',
        folder_id: 'folder-1',
        last_sync_at: '2026-06-15T10:30:00.000Z',
        last_sync_result: null,
        synced_count: 1,
        pdf_text_extraction_enabled: false,
        allow_gdrive_readonly: false,
        has_readonly_scope: false,
        scope: 'https://www.googleapis.com/auth/drive.file',
      })
      await Promise.resolve()
      await Promise.resolve()
    })

    // Confirm stale response did NOT overwrite opt-in toggle or reconnect CTA
    expect(checkbox.checked).toBe(true)
    expect(screen.getByTestId('inbox-drop-reconnect-callout')).toBeTruthy()
  })

  it('keeps checkbox enabled and checked when syncNow finishes before in-flight updateSettings and stale follow-up loadStatus resolves last', async () => {
    let resolveSync!: (value: import('../../api/inboxDrop').InboxDropSyncResponse) => void
    const deferredSync = new Promise<import('../../api/inboxDrop').InboxDropSyncResponse>((resolve) => {
      resolveSync = resolve
    })
    let resolveUpdate!: (value: import('../../api/inboxDrop').InboxDropSettingsResponse) => void
    const deferredUpdate = new Promise<import('../../api/inboxDrop').InboxDropSettingsResponse>((resolve) => {
      resolveUpdate = resolve
    })
    let resolveFollowUp!: (value: import('../../api/inboxDrop').InboxDropStatus) => void
    const deferredFollowUp = new Promise<import('../../api/inboxDrop').InboxDropStatus>((resolve) => {
      resolveFollowUp = resolve
    })

    const loadStatus = vi
      .fn()
      .mockResolvedValueOnce({
        connected: true,
        folder_path: 'NamBox/Inbox-Drop',
        folder_id: 'folder-1',
        last_sync_at: null,
        last_sync_result: null,
        synced_count: 1,
        pdf_text_extraction_enabled: false,
        allow_gdrive_readonly: false,
        has_readonly_scope: false,
        scope: 'https://www.googleapis.com/auth/drive.file',
      })
      .mockReturnValueOnce(deferredFollowUp)

    const syncNow = vi.fn(() => deferredSync)
    const updateSettings = vi.fn(() => deferredUpdate)

    render(
      <GDriveInboxDropCard
        loadStatus={loadStatus}
        syncNow={syncNow}
        updateSettings={updateSettings}
      />,
    )

    const syncBtn = await screen.findByRole('button', { name: /Sync Inbox-Drop now/i })
    const checkbox = screen.getByRole('checkbox', {
      name: /Allow reading manually uploaded Drive files/i,
    }) as HTMLInputElement

    // 1. Start syncNow (deferred)
    fireEvent.click(syncBtn)
    expect(syncNow).toHaveBeenCalledTimes(1)

    // 2. Toggle checkbox while syncNow is pending
    fireEvent.click(checkbox)
    expect(updateSettings).toHaveBeenCalledWith({ allow_gdrive_readonly: true })
    expect(checkbox.disabled).toBe(true)

    // 3. Resolve syncNow BEFORE updateSettings -> kicks off follow-up loadStatus()
    resolveSync({
      folder_id: 'folder-1',
      folder_path: 'NamBox/Inbox-Drop',
      scanned: 1,
      imported: 0,
      skipped_existing: 1,
      skipped_oversized: 0,
      failed: 0,
      synced_at: '2026-06-15T10:30:00.000Z',
      records: [],
    })
    await waitFor(() => {
      expect(loadStatus).toHaveBeenCalledTimes(2)
    })

    // 4. Resolve updateSettings -> must apply new state AND re-enable checkbox
    resolveUpdate({
      allow_gdrive_readonly: true,
      has_readonly_scope: false,
      scope: 'https://www.googleapis.com/auth/drive.file',
      reconnect_required: true,
    })
    await waitFor(() => {
      expect(checkbox.disabled).toBe(false)
      expect(checkbox.checked).toBe(true)
      expect(screen.getByTestId('inbox-drop-reconnect-callout')).toBeTruthy()
    })

    // 5. Stale follow-up loadStatus resolves with allow_gdrive_readonly: false -> must be discarded
    await act(async () => {
      resolveFollowUp({
        connected: true,
        folder_path: 'NamBox/Inbox-Drop',
        folder_id: 'folder-1',
        last_sync_at: '2026-06-15T10:30:00.000Z',
        last_sync_result: null,
        synced_count: 1,
        pdf_text_extraction_enabled: false,
        allow_gdrive_readonly: false,
        has_readonly_scope: false,
        scope: 'https://www.googleapis.com/auth/drive.file',
      })
      await Promise.resolve()
      await Promise.resolve()
    })

    expect(checkbox.disabled).toBe(false)
    expect(checkbox.checked).toBe(true)
    expect(screen.getByTestId('inbox-drop-reconnect-callout')).toBeTruthy()
  })
})
