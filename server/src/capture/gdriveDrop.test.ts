import { describe, expect, it, vi } from 'vitest';
import { createApp } from '../app.js';
import {
  FakeGDriveClient,
  HttpGDriveClient,
  MAX_GDRIVE_DROP_FILE_BYTES,
  type ServerPdfUnlocker,
} from '../filing/index.js';
import {
  createMemoryGDriveDropStore,
  extractDropHints,
  GDRIVE_DROP_SOURCE_CHANNEL,
  GDriveInboxDropService,
  INBOX_DROP_FOLDER_PATH,
} from './gdriveDrop.js';

describe('Google Drive Inbox-Drop (W2-D7)', () => {
  it('extracts dates, exact integer paise INR amounts, contacts, URLs, and categories with zero AI', () => {
    const hints = extractDropHints(
      [
        'Annual Medical Education Workshop Flyer',
        'Date: 14 Apr 2026 (Registration closes 2026-04-05)',
        'Fee: ₹4,500.50 or INR 2500 for early bird',
        'Contact: coordinator@synthetic-cme.test',
        'Register at https://events.synthetic-cme.test/register.',
      ].join('\n'),
      'cme_workshop_flyer.txt',
    );

    expect(hints.dates).toEqual(['2026-04-05', '2026-04-14']);
    expect(hints.amounts_inr).toEqual([
      { raw: '₹4,500.50', amount_paise: 450050, currency: 'INR' },
      { raw: 'INR 2500', amount_paise: 250000, currency: 'INR' },
    ]);
    expect(hints.emails).toEqual(['coordinator@synthetic-cme.test']);
    expect(hints.urls).toEqual(['https://events.synthetic-cme.test/register']);
    expect(hints.suggested_category).toBe('Education');
    expect(hints.document_type).toBe('flyer');

    const taxHints = extractDropHints('GSTIN 27AAACS1234F1Z5 GSTR-3B Challan Rs. 12,000', 'gst_challan.pdf');
    expect(taxHints.suggested_category).toBe('Tax & GST');
    expect(taxHints.amounts_inr[0]?.amount_paise).toBe(1200000);
  });

  it('syncs NamBox/Inbox-Drop files 24/7, deduplicates by gdrive_file_id, skips oversized files, and uses opt-in PDF extraction', async () => {
    const gdrive = new FakeGDriveClient();
    const store = createMemoryGDriveDropStore();
    const changedIds: string[] = [];

    await gdrive.seedDropFile({
      folderPath: INBOX_DROP_FOLDER_PATH,
      fileId: 'drive-txt-1',
      name: 'clinic_vendor_invoice.txt',
      mimeType: 'text/plain',
      bytes: Buffer.from('Tax Invoice #INV-901\nDate: 10/05/2026\nGrand Total: ₹18,500.00\n', 'utf8'),
    });
    await gdrive.seedDropFile({
      folderPath: INBOX_DROP_FOLDER_PATH,
      fileId: 'drive-pdf-1',
      name: 'bank_statement_may.pdf',
      mimeType: 'application/pdf',
      bytes: Buffer.from('%PDF-1.4\n%synthetic-statement\n', 'utf8'),
    });
    await gdrive.seedDropFile({
      folderPath: INBOX_DROP_FOLDER_PATH,
      fileId: 'drive-img-1',
      name: 'conference_poster.png',
      mimeType: 'image/png',
      bytes: Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01]),
    });
    await gdrive.seedDropFile({
      folderPath: INBOX_DROP_FOLDER_PATH,
      fileId: 'drive-big-1',
      name: 'huge_video.bin',
      mimeType: 'application/octet-stream',
      bytes: Buffer.from('tiny-stub', 'utf8'),
      sizeBytes: MAX_GDRIVE_DROP_FILE_BYTES + 1024,
    });

    const pdfUnlocker: ServerPdfUnlocker = {
      unlockInMemory: vi.fn(async () => ({
        pagesText: ['Bank Statement for May 2026\nClosing Balance: INR 95,400.25\nIFSC: HDFC0001234'],
      })),
    };

    const service = new GDriveInboxDropService({
      gdrive,
      store,
      isConnected: async () => true,
      serverPdfUnlocker: pdfUnlocker,
      allowServerPdfUnlock: async () => true,
      onRecordChanged: (id) => changedIds.push(id),
      now: () => new Date('2026-05-12T10:00:00.000Z'),
    });

    const first = await service.syncNow();
    expect(first.folder_path).toBe(INBOX_DROP_FOLDER_PATH);
    expect(first.scanned).toBe(4);
    expect(first.imported).toBe(3);
    expect(first.skipped_existing).toBe(0);
    expect(first.skipped_oversized).toBe(1);
    expect(first.failed).toBe(0);
    expect(changedIds).toHaveLength(3);
    expect(pdfUnlocker.unlockInMemory).toHaveBeenCalledTimes(1);

    const txtRec = [...store.records.values()].find((r) => r.gdrive_file_id === 'drive-txt-1');
    expect(txtRec?.kind).toBe('note');
    expect(txtRec?.ocr_text).toContain('INV-901');
    expect(txtRec?.extracted_hints?.suggested_category).toBe('Invoices & Receipts');
    expect(txtRec?.extracted_hints?.amounts_inr[0]?.amount_paise).toBe(1850000);

    const pdfRec = [...store.records.values()].find((r) => r.gdrive_file_id === 'drive-pdf-1');
    expect(pdfRec?.ocr_text).toContain('Bank Statement for May 2026');
    expect(pdfRec?.extracted_hints?.suggested_category).toBe('Bank Statements');

    const imgRec = [...store.records.values()].find((r) => r.gdrive_file_id === 'drive-img-1');
    expect(imgRec?.ocr_text).toBe('');
    expect(imgRec?.body).toContain('conference_poster.png');

    // Second sync deduplicates cleanly without creating duplicates
    const second = await service.syncNow();
    expect(second.imported).toBe(0);
    expect(second.skipped_existing).toBe(3);
    expect(second.skipped_oversized).toBe(1);
    expect(store.records.size).toBe(3);
    expect(gdrive.uploadCalls).toBe(0);
  });

  it('proposeOcrDocExport creates an approval-gated §11 doc.export_gdrive proposal with zero silent uploads and blocks PHI', async () => {
    const gdrive = new FakeGDriveClient();
    const store = createMemoryGDriveDropStore();
    await gdrive.seedDropFile({
      folderPath: INBOX_DROP_FOLDER_PATH,
      fileId: 'drive-note-1',
      name: 'workshop_notes.md',
      mimeType: 'text/markdown',
      bytes: Buffer.from('# Workshop Notes\nDate: 2026-06-01\nFee: Rs. 1,200\n', 'utf8'),
    });

    const service = new GDriveInboxDropService({
      gdrive,
      store,
      isConnected: async () => true,
      now: () => new Date('2026-06-01T08:00:00.000Z'),
    });

    const synced = await service.syncNow();
    const recordId = synced.records[0]!.record_id;

    const { proposal, preview_markdown } = await service.proposeOcrDocExport(recordId, {
      format: 'docx',
      folder: 'NamBox/Inbox-Drop/Exports',
    });

    expect(proposal.action_type).toBe('doc.export_gdrive');
    expect(proposal.state).toBe('pending');
    expect(proposal.about_record_id).toBe(recordId);
    expect(proposal.params.format).toBe('docx');
    expect(proposal.params.file_name).toBe('workshop notes.docx');
    expect(preview_markdown).toContain('# workshop notes');
    expect(preview_markdown).toContain('INR 1200.00');
    // Rule 3: Nothing leaves without approval — zero Drive uploads occurred
    expect(gdrive.uploadCalls).toBe(0);

    // Rejects forbidden folders
    await expect(
      service.proposeOcrDocExport(recordId, { folder: 'Downloads/Exports' }),
    ).rejects.toThrow();

    // Blocks PHI/vault records from export
    const stored = store.records.get(recordId)!;
    stored.sensitivity = 'phi';
    await expect(service.proposeOcrDocExport(recordId)).rejects.toThrow(
      /Protected or patient records cannot be exported/i,
    );
  });

  it('HttpGDriveClient.listFolderFiles & downloadFileBytes enforce 15 MiB cap and wipe buffers', async () => {
    const fetchMock = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            files: [
              {
                id: 'file_abc123',
                name: 'receipt.txt',
                mimeType: 'text/plain',
                size: '12',
                modifiedTime: '2026-05-01T00:00:00.000Z',
              },
            ],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        ),
      )
      .mockResolvedValueOnce(
        new Response('hello world!', {
          status: 200,
          headers: { 'Content-Length': '12' },
        }),
      )
      .mockResolvedValueOnce(
        new Response('oversized', {
          status: 200,
          headers: { 'Content-Length': String(MAX_GDRIVE_DROP_FILE_BYTES + 1) },
        }),
      );

    const client = new HttpGDriveClient({
      getAccessToken: async () => 'synthetic-token',
      fetchFn: fetchMock,
    });

    const listed = await client.listFolderFiles('folder_xyz');
    expect(listed).toEqual([
      {
        fileId: 'file_abc123',
        name: 'receipt.txt',
        mimeType: 'text/plain',
        sizeBytes: 12,
        modifiedTime: '2026-05-01T00:00:00.000Z',
      },
    ]);

    let capturedRef: Buffer | null = null;
    const text = await client.downloadFileBytes('file_abc123', async (buf) => {
      capturedRef = buf;
      return buf.toString('utf8');
    });
    expect(text).toBe('hello world!');
    // Buffer was deterministically wiped in finally (V2-25)
    expect(capturedRef!.every((byte) => byte === 0)).toBe(true);

    await expect(
      client.downloadFileBytes('file_too_big', async (buf) => buf.length),
    ).rejects.toThrow(/safety cap/i);
  });

  it('serves GET /inbox-drop/status, POST /inbox-drop/sync, and POST /inbox-drop/:recordId/propose-doc', async () => {
    const gdrive = new FakeGDriveClient();
    const store = createMemoryGDriveDropStore();
    await gdrive.seedDropFile({
      folderPath: INBOX_DROP_FOLDER_PATH,
      fileId: 'http-file-1',
      name: 'receipt_clinic.txt',
      mimeType: 'text/plain',
      bytes: Buffer.from('Receipt #42\nDate: 2026-07-10\nTotal: ₹750\n', 'utf8'),
    });

    const service = new GDriveInboxDropService({
      gdrive,
      store,
      isConnected: async () => true,
      now: () => new Date('2026-07-10T11:00:00.000Z'),
    });

    const app = createApp({ inboxDrop: { service } });

    const statusRes = await app.request('/api/v1/inbox-drop/status');
    expect(statusRes.status).toBe(200);
    const statusJson = (await statusRes.json()) as { connected: boolean; folder_path: string };
    expect(statusJson.connected).toBe(true);
    expect(statusJson.folder_path).toBe(INBOX_DROP_FOLDER_PATH);

    const syncRes = await app.request('/api/v1/inbox-drop/sync', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Sec-Fetch-Site': 'same-origin' },
      body: '{}',
    });
    expect(syncRes.status).toBe(200);
    const syncJson = (await syncRes.json()) as {
      imported: number;
      records: Array<{ record_id: string; source_channel: string }>;
    };
    expect(syncJson.imported).toBe(1);
    expect(syncJson.records[0]?.source_channel).toBe(GDRIVE_DROP_SOURCE_CHANNEL);

    const recordId = syncJson.records[0]!.record_id;
    const propRes = await app.request(`/api/v1/inbox-drop/${recordId}/propose-doc`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Sec-Fetch-Site': 'same-origin' },
      body: JSON.stringify({ format: 'google_doc' }),
    });
    expect(propRes.status).toBe(201);
    const propJson = (await propRes.json()) as { proposal: { id: string; action_type: string; state: string } };
    expect(propJson.proposal.action_type).toBe('doc.export_gdrive');
    expect(propJson.proposal.state).toBe('pending');

    // Execute before approval -> 409
    const preExec = await app.request(`/api/v1/inbox-drop/exports/${propJson.proposal.id}/execute`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Sec-Fetch-Site': 'same-origin' },
      body: '{}',
    });
    expect(preExec.status).toBe(409);

    // Approve then execute -> 200 with real gdrive receipt, double-execute -> 409
    store.approveProposal(propJson.proposal.id);
    const execRes = await app.request(`/api/v1/inbox-drop/exports/${propJson.proposal.id}/execute`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Sec-Fetch-Site': 'same-origin' },
      body: '{}',
    });
    expect(execRes.status).toBe(200);
    expect(gdrive.uploadCalls).toBe(1);

    const doubleExec = await app.request(`/api/v1/inbox-drop/exports/${propJson.proposal.id}/execute`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Sec-Fetch-Site': 'same-origin' },
      body: '{}',
    });
    expect(doubleExec.status).toBe(409);
    expect(gdrive.uploadCalls).toBe(1);
  });

  it('aborts syncNow on Drive 401, skips 413 oversized downloads without creating stub records, and rejects concurrent syncs with 409', async () => {
    const gdrive = new FakeGDriveClient();
    const store = createMemoryGDriveDropStore();
    await gdrive.seedDropFile({
      folderPath: INBOX_DROP_FOLDER_PATH,
      fileId: 'oversized-pdf-1',
      name: 'huge_scan.pdf',
      mimeType: 'application/pdf',
      bytes: Buffer.from('%PDF-1.4\n', 'utf8'),
    });

    const { GDriveApiError } = await import('../filing/index.js');
    // Simulate streaming 413 during downloadFileBytes (when metadata size wasn't known upfront)
    const origDownload = gdrive.downloadFileBytes.bind(gdrive);
    gdrive.downloadFileBytes = async () => {
      throw new GDriveApiError('Google Drive file exceeds safety cap.', 413);
    };

    const service = new GDriveInboxDropService({
      gdrive,
      store,
      isConnected: async () => true,
      serverPdfUnlocker: { unlockInMemory: async () => ({ pagesText: ['never'] }) },
      allowServerPdfUnlock: async () => true,
    });

    const res413 = await service.syncNow();
    expect(res413.skipped_oversized).toBe(1);
    expect(res413.imported).toBe(0);
    expect(res413.failed).toBe(0);
    expect(store.records.size).toBe(0);

    // 401 during download aborts sync immediately (mapped to 412 by HTTP route)
    gdrive.downloadFileBytes = async () => {
      throw new GDriveApiError('Token expired', 401);
    };
    const app = createApp({ inboxDrop: { service } });
    const res401 = await app.request('/api/v1/inbox-drop/sync', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Sec-Fetch-Site': 'same-origin' },
      body: '{}',
    });
    expect(res401.status).toBe(412);

    // Single-flight lock rejects concurrent syncNow with 409
    let releaseList!: () => void;
    const gate = new Promise<void>((resolve) => {
      releaseList = resolve;
    });
    gdrive.downloadFileBytes = origDownload;
    const origList = gdrive.listFolderFiles.bind(gdrive);
    gdrive.listFolderFiles = async (folderId, opts) => {
      await gate;
      return origList(folderId, opts);
    };

    const firstSync = service.syncNow();
    await expect(service.syncNow()).rejects.toThrow(/already running/i);
    releaseList();
    await firstSync;
  });

  it('prevents concurrent executeApprovedDocExport calls from uploading twice (200 + 409, exactly 1 Drive upload)', async () => {
    const gdrive = new FakeGDriveClient();
    const store = createMemoryGDriveDropStore();
    await gdrive.seedDropFile({
      folderPath: INBOX_DROP_FOLDER_PATH,
      fileId: 'concurrent-exec-file',
      name: 'note_concurrent.txt',
      mimeType: 'text/plain',
      bytes: Buffer.from('Synthetic concurrent execution note', 'utf8'),
    });

    const service = new GDriveInboxDropService({
      gdrive,
      store,
      isConnected: async () => true,
    });
    const synced = await service.syncNow();
    const { proposal } = await service.proposeOcrDocExport(synced.records[0]!.record_id, {
      format: 'markdown',
    });
    store.approveProposal(proposal.id);

    let releaseUpload!: () => void;
    const uploadGate = new Promise<void>((resolve) => {
      releaseUpload = resolve;
    });
    const origUpload = gdrive.uploadDocument.bind(gdrive);
    gdrive.uploadDocument = async (input) => {
      await uploadGate;
      return origUpload(input);
    };

    const app = createApp({ inboxDrop: { service } });
    const reqInit = {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Sec-Fetch-Site': 'same-origin' },
      body: '{}',
    };

    const p1 = app.request(`/api/v1/inbox-drop/exports/${proposal.id}/execute`, reqInit);
    const p2 = app.request(`/api/v1/inbox-drop/exports/${proposal.id}/execute`, reqInit);
    releaseUpload();
    const results = await Promise.allSettled([p1, p2]);

    expect(results.every((r) => r.status === 'fulfilled')).toBe(true);
    const statuses = results
      .map((r) => (r.status === 'fulfilled' ? r.value.status : 0))
      .sort((a, b) => a - b);
    expect(statuses).toEqual([200, 409]);
    expect(gdrive.uploadCalls).toBe(1);
  });

  it('packages format="docx" into a valid PK\\x03\\x04 OOXML ZIP with XML-escaped word/document.xml and DOCX MIME type', async () => {
    const gdrive = new FakeGDriveClient();
    const store = createMemoryGDriveDropStore();
    await gdrive.seedDropFile({
      folderPath: INBOX_DROP_FOLDER_PATH,
      fileId: 'docx-test-file',
      name: 'clinic_terms.txt',
      mimeType: 'text/plain',
      bytes: Buffer.from('Terms & Conditions <v2> "quoted" & \'single\'', 'utf8'),
    });

    const service = new GDriveInboxDropService({
      gdrive,
      store,
      isConnected: async () => true,
    });
    const synced = await service.syncNow();
    const { proposal } = await service.proposeOcrDocExport(synced.records[0]!.record_id, {
      format: 'docx',
    });
    store.approveProposal(proposal.id);

    const captured: { mimeType?: string; targetMimeType?: string | undefined; bytes?: Buffer } = {};
    const origUpload = gdrive.uploadDocument.bind(gdrive);
    gdrive.uploadDocument = async (input) => {
      captured.mimeType = input.mimeType;
      captured.targetMimeType = input.targetMimeType;
      captured.bytes = Buffer.from(input.bytes);
      return origUpload(input);
    };

    const result = await service.executeApprovedDocExport(proposal.id);
    expect(result.outcome).toBe('committed');
    expect(captured.mimeType).toBe('application/vnd.openxmlformats-officedocument.wordprocessingml.document');
    expect(captured.targetMimeType).toBe('application/vnd.openxmlformats-officedocument.wordprocessingml.document');
    expect(captured.bytes).toBeDefined();
    // Valid ZIP local file header magic PK\x03\x04
    expect(captured.bytes!.subarray(0, 4)).toEqual(Buffer.from([0x50, 0x4b, 0x03, 0x04]));
    const zipText = captured.bytes!.toString('utf8');
    expect(zipText).toContain('[Content_Types].xml');
    expect(zipText).toContain('_rels/.rels');
    expect(zipText).toContain('word/document.xml');
    expect(zipText).toContain('Terms &amp; Conditions &lt;v2&gt; &quot;quoted&quot; &amp; &apos;single&apos;');
  });

  it('paginates HttpGDriveClient.listFolderFiles across nextPageToken pages and strips XML 1.0 control chars in docx', async () => {
    const fetchMock = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            nextPageToken: 'page-2-token',
            files: [{ id: 'file_p1', name: 'newer.txt', mimeType: 'text/plain', size: '10' }],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        ),
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            files: [{ id: 'file_p2', name: 'older.txt', mimeType: 'text/plain', size: '12' }],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        ),
      );

    const client = new HttpGDriveClient({
      getAccessToken: async () => 'synthetic-token',
      fetchFn: fetchMock,
    });
    const files = await client.listFolderFiles('folder_multi', { pageSize: 1 });
    expect(files.map((f) => f.fileId)).toEqual(['file_p1', 'file_p2']);
    expect(fetchMock).toHaveBeenCalledTimes(2);

    const { buildMinimalDocxBuffer } = await import('./gdriveDrop.js');
    const docx = buildMinimalDocxBuffer('Page 1\u000cPage 2\u0000\u0007OK');
    const xmlText = docx.toString('utf8');
    expect(xmlText).not.toContain('\u000c');
    expect(xmlText).not.toContain('\u0007');
    expect(xmlText).toContain('Page 1Page 2OK');
  });

  it('reconciles interrupted Drive uploads via appProperties.nambox_proposal_id on retry without uploading a duplicate', async () => {
    const gdrive = new FakeGDriveClient();
    const store = createMemoryGDriveDropStore();
    await gdrive.seedDropFile({
      folderPath: INBOX_DROP_FOLDER_PATH,
      fileId: 'retry-source-1',
      name: 'retry_doc.txt',
      mimeType: 'text/plain',
      bytes: Buffer.from('Synthetic content for retry reconciliation', 'utf8'),
    });

    const service = new GDriveInboxDropService({
      gdrive,
      store,
      isConnected: async () => true,
    });
    const synced = await service.syncNow();
    const { proposal } = await service.proposeOcrDocExport(synced.records[0]!.record_id, {
      format: 'markdown',
    });
    store.approveProposal(proposal.id);

    // Simulate DB settlement failure AFTER Drive upload succeeded on attempt 1
    const origSettle = store.settleDocExportProposal.bind(store);
    let failOnce = true;
    store.settleDocExportProposal = async (id, receipt) => {
      if (failOnce) {
        failOnce = false;
        throw new Error('transient DB disconnect');
      }
      return origSettle(id, receipt);
    };

    await expect(service.executeApprovedDocExport(proposal.id)).rejects.toThrow(/transient DB disconnect/);
    expect(gdrive.uploadCalls).toBe(1);

    // Retry reconciles the already-uploaded Drive file via appProperties — zero duplicate Drive upload!
    const retried = await service.executeApprovedDocExport(proposal.id);
    expect(retried.outcome).toBe('committed');
    expect(gdrive.uploadCalls).toBe(1);
    expect(retried.receipt.gdrive_file_id).toMatch(/^gdrive-doc-/);
  });

  it('aborts with 423 and releases claim if Kill Switch is toggled ON while findFileByAppProperty is pending (Item #1)', async () => {
    const gdrive = new FakeGDriveClient();
    const store = createMemoryGDriveDropStore();
    await gdrive.seedDropFile({
      folderPath: INBOX_DROP_FOLDER_PATH,
      fileId: 'ks-race-source-1',
      name: 'ks_race.txt',
      mimeType: 'text/plain',
      bytes: Buffer.from('Kill switch mid-lookup test', 'utf8'),
    });

    const service = new GDriveInboxDropService({
      gdrive,
      store,
      isConnected: async () => true,
    });
    const synced = await service.syncNow();
    const { proposal } = await service.proposeOcrDocExport(synced.records[0]!.record_id, {
      format: 'markdown',
    });
    store.approveProposal(proposal.id);

    // Toggle kill switch ON while findFileByAppProperty is in flight
    gdrive.findFileByAppProperty = async () => {
      store.killSwitchOn = true;
      return null;
    };

    await expect(service.executeApprovedDocExport(proposal.id)).rejects.toThrow(/Kill switch is on/i);
    expect(gdrive.uploadCalls).toBe(0);
    // Claim was released cleanly (receipt is null, outcome is null)
    const p = await store.getDocExportProposal(proposal.id);
    expect(p?.outcome).toBeNull();
    expect(p?.receipt).toBeNull();
  });

  it('preserves approved folder_path and locally computed sha256 when Drive lookup omits checksum/subfolder (Items #2, #3)', async () => {
    const gdrive = new FakeGDriveClient();
    const store = createMemoryGDriveDropStore();
    await gdrive.seedDropFile({
      folderPath: INBOX_DROP_FOLDER_PATH,
      fileId: 'gdoc-reconcile-source',
      name: 'gdoc_notes.txt',
      mimeType: 'text/plain',
      bytes: Buffer.from('Native Google Doc reconciliation test', 'utf8'),
    });

    const service = new GDriveInboxDropService({
      gdrive,
      store,
      isConnected: async () => true,
    });
    const synced = await service.syncNow();
    const { proposal } = await service.proposeOcrDocExport(synced.records[0]!.record_id, {
      format: 'google_doc',
      folder: 'NamBox/Inbox-Drop/Exports',
    });
    store.approveProposal(proposal.id);

    // Simulate Drive lookup finding a native Google Doc with empty sha256 and empty folderPath
    gdrive.findFileByAppProperty = async () => ({
      fileId: 'gdrive-native-doc-99',
      name: 'gdoc notes.gdoc',
      folderPath: '',
      sha256: '',
      sizeBytes: 0,
    });

    const res = await service.executeApprovedDocExport(proposal.id);
    expect(res.outcome).toBe('committed');
    expect(gdrive.uploadCalls).toBe(0);
    expect(res.receipt.gdrive_file_id).toBe('gdrive-native-doc-99');
    expect(res.receipt.folder_path).toBe('NamBox/Inbox-Drop/Exports');
    expect(res.receipt.sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(res.receipt.size_bytes).toBeGreaterThan(0);
  });

  it('exposes drive.readonly opt-in state on status and validates PUT /api/v1/inbox-drop/settings with CSRF protection', async () => {
    const { GDRIVE_READONLY_SCOPE, GDRIVE_REQUIRED_SCOPE } = await import('../filing/index.js');
    const { SettingsConfigService } = await import('../setup/SettingsConfigService.js');
    const { createApiRouter } = await import('../web/routes.js');

    const secretsMap = new Map<string, string>();
    const tenantId = '0190e000-0000-7000-8000-000000000077';
    const secretStore = {
      async get(_t: string, name: string) {
        return secretsMap.get(name) ?? null;
      },
      async put(_t: string, name: string, value: string) {
        secretsMap.set(name, value);
      },
      async remove(_t: string, name: string) {
        return secretsMap.delete(name);
      },
    };
    const settingsConfig = new SettingsConfigService({ secrets: secretStore, tenantId });

    let tokenScope = GDRIVE_REQUIRED_SCOPE as string;
    const gdrive = new FakeGDriveClient();
    const store = createMemoryGDriveDropStore();
    const service = new GDriveInboxDropService({
      gdrive,
      store,
      isConnected: async () => true,
      allowGDriveReadonly: async () => (await settingsConfig.getGDriveReadonlySettings()).allow_gdrive_readonly,
      getConnectedScope: async () => tokenScope,
    });

    const api = createApiRouter({
      tenantId,
      settingsConfig,
      inboxDrop: { service },
    });

    // Default: allow_gdrive_readonly is false, has_readonly_scope is false, scope is drive.file
    const initialRes = await api.request('/inbox-drop/status');
    expect(initialRes.status).toBe(200);
    expect(await initialRes.json()).toMatchObject({
      connected: true,
      allow_gdrive_readonly: false,
      has_readonly_scope: false,
      scope: GDRIVE_REQUIRED_SCOPE,
    });

    // Cross-site PUT is rejected with 403 CSRF
    const csrfRes = await api.request('/inbox-drop/settings', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', 'Sec-Fetch-Site': 'cross-site' },
      body: JSON.stringify({ allow_gdrive_readonly: true }),
    });
    expect(csrfRes.status).toBe(403);

    // Non-boolean payload is rejected with 422
    const badRes = await api.request('/inbox-drop/settings', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', 'Sec-Fetch-Site': 'same-origin' },
      body: JSON.stringify({ allow_gdrive_readonly: 'yes' }),
    });
    expect(badRes.status).toBe(422);

    // Enable opt-in -> reconnect_required is true because connected token is still drive.file only
    const enableRes = await api.request('/inbox-drop/settings', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', 'Sec-Fetch-Site': 'same-origin' },
      body: JSON.stringify({ allow_gdrive_readonly: true }),
    });
    expect(enableRes.status).toBe(200);
    expect(await enableRes.json()).toEqual({
      allow_gdrive_readonly: true,
      has_readonly_scope: false,
      scope: GDRIVE_REQUIRED_SCOPE,
      reconnect_required: true,
    });

    // After reconnecting with drive.file + drive.readonly, status reflects has_readonly_scope: true
    tokenScope = `${GDRIVE_REQUIRED_SCOPE} ${GDRIVE_READONLY_SCOPE}`;
    const afterReconnectRes = await api.request('/inbox-drop/status');
    expect(afterReconnectRes.status).toBe(200);
    expect(await afterReconnectRes.json()).toMatchObject({
      allow_gdrive_readonly: true,
      has_readonly_scope: true,
      scope: `${GDRIVE_REQUIRED_SCOPE} ${GDRIVE_READONLY_SCOPE}`,
    });

    // Turning opt-in back off reports reconnect_required: true (to downgrade token)
    const disableRes = await api.request('/inbox-drop/settings', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', 'Sec-Fetch-Site': 'same-origin' },
      body: JSON.stringify({ allow_gdrive_readonly: false }),
    });
    expect(disableRes.status).toBe(200);
    expect(await disableRes.json()).toEqual({
      allow_gdrive_readonly: false,
      has_readonly_scope: true,
      scope: `${GDRIVE_REQUIRED_SCOPE} ${GDRIVE_READONLY_SCOPE}`,
      reconnect_required: true,
    });
  });
});
