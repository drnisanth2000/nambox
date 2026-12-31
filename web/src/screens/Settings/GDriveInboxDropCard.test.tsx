// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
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

  it('shows folder status and triggers 1-click Sync Inbox-Drop now when connected', async () => {
    const loadStatus = vi.fn(async () => ({
      connected: true,
      folder_path: 'NamBox/Inbox-Drop',
      folder_id: 'folder-1',
      last_sync_at: '2026-06-15T10:00:00.000Z',
      last_sync_result: null,
      synced_count: 4,
      pdf_text_extraction_enabled: true,
    }))
    const syncNow = vi.fn(async () => ({
      folder_id: 'folder-1',
      folder_path: 'NamBox/Inbox-Drop',
      scanned: 2,
      imported: 2,
      skipped_existing: 0,
      skipped_oversized: 0,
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
      expect(screen.getByRole('status').textContent).toContain('Synced 2 new files from NamBox/Inbox-Drop.')
    })
    expect(screen.getByText(/6 imported/i)).toBeTruthy()
  })
})
