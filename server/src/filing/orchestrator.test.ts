import { createHash } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Hono } from 'hono';
import { describe, expect, it, vi } from 'vitest';
import { SettingsConfigService } from '../setup/SettingsConfigService.js';
import {
  createHttpServerPdfUnlocker,
  ServerPdfUnlockError,
  type ServerPdfUnlocker,
} from './serverPdfUnlock.js';
import { mountFilingRoutes } from './routes.js';
import type { ActionProposal, ActionType, KillSwitchState } from '../../../web/src/api/contract.js';
import { checkActionParams } from '../../../web/src/api/core/actions.js';
import { createGmailAttachmentFetcher } from '../pdf/propose.js';
import { FakeGDriveClient, hashPdfBytes } from './gdrive.js';
import {
  executeApprovedFiling,
  proposeUnifiedFiling,
  recordMacDestinationComplete,
  type FilingProposalStore,
  type UnifiedFilingReceipt,
} from './orchestrator.js';

function makeMemoryFilingStore(): {
  store: FilingProposalStore;
  proposals: Map<string, ActionProposal>;
  audits: { proposalId: string; action: string; outcome: string; reason: string | null; receipt: UnifiedFilingReceipt }[];
  killSwitch: KillSwitchState;
} {
  const proposals = new Map<string, ActionProposal>();
  const audits: { proposalId: string; action: string; outcome: string; reason: string | null; receipt: UnifiedFilingReceipt }[] = [];
  const killSwitch: KillSwitchState = { on: false, changed_at: null };
  let seq = 0;

  const store: FilingProposalStore = {
    async createActionProposal(actionType: ActionType, params: object, rationale: string, aboutRecordId: string | null) {
      const validated = checkActionParams(actionType, params as Record<string, unknown>);
      seq += 1;
      const id = `0190e000-0000-7000-8000-${seq.toString(16).padStart(12, '0')}`;
      const row: ActionProposal = {
        id,
        action_type: actionType,
        params: validated,
        action_hash: createHash('sha256').update(JSON.stringify(validated)).digest('hex'),
        state: 'pending',
        origin: 'owner',
        on_behalf_of: null,
        rationale,
        expires_at: '2027-01-15T00:00:00.000Z',
        about_record_id: aboutRecordId,
        created_at: '2026-12-22T10:00:00.000Z',
        decided_at: null,
        outcome: null,
        receipt: null,
        owner_note: null,
      };
      proposals.set(id, row);
      return row;
    },
    async getActionProposal(id: string) {
      return proposals.get(id) ?? null;
    },
    async getKillSwitch() {
      return { ...killSwitch };
    },
    async getLatestProgress(proposalId: string) {
      for (let i = audits.length - 1; i >= 0; i -= 1) {
        if (audits[i]!.proposalId === proposalId) return audits[i]!.receipt;
      }
      return null;
    },
    async recordProgressEvent(opts) {
      audits.push({
        proposalId: opts.proposalId,
        action: opts.auditAction,
        outcome: opts.auditOutcome,
        reason: opts.reason ?? null,
        receipt: { ...opts.receipt },
      });
    },
    async finalizeActionOutcome(opts) {
      const existing = proposals.get(opts.proposalId);
      if (!existing) throw new Error('not found');
      if (existing.outcome !== null) return existing;
      const updated: ActionProposal = {
        ...existing,
        outcome: opts.outcome,
        receipt: { ...opts.receipt },
      };
      proposals.set(opts.proposalId, updated);
      audits.push({
        proposalId: opts.proposalId,
        action: opts.auditAction,
        outcome: opts.outcome,
        reason: opts.reason ?? null,
        receipt: { ...opts.receipt },
      });
      return updated;
    },
  };
  return { store, proposals, audits, killSwitch };
}

describe('Unified GDrive | Mac | Both filing coordinator (GB5, V2-10, V2-25)', () => {
  const samplePdf = Buffer.from('%PDF-1.4\n%synthetic-gb5-doc\n', 'utf8');
  const sampleHash = createHash('sha256').update(samplePdf).digest('hex');

  it('always creates a pending pdf.file proposal and rejects Downloads/Desktop & unsafe filenames', async () => {
    const { store } = makeMemoryFilingStore();

    const proposed = await proposeUnifiedFiling(store, {
      mailId: 'mail-1',
      attachmentName: 'invoice.pdf',
      attachmentHash: sampleHash,
      target: 'both',
      workspace: 'Clinic',
      category: 'Tax & GST',
      documentDate: '2026-04-01',
      entity: 'Horizon',
      docType: 'Invoice',
      shortRef: 'INV-88',
      idempotencyKey: 'gb5-prop-1',
    });

    expect(proposed.state).toBe('pending');
    expect(proposed.action_type).toBe('pdf.file');
    expect(proposed.params).toMatchObject({
      target: 'both',
      fy_folder: 'FY2026-27',
      workspace: 'Clinic',
      category: 'Tax & GST',
      folder: 'Clinic/FY2026-27/Tax & GST',
      file_name: '2026-04-01 Horizon Invoice INV-88.pdf',
      password_protected: false,
    });

    await expect(
      proposeUnifiedFiling(store, {
        mailId: 'mail-1',
        attachmentName: 'invoice.pdf',
        attachmentHash: sampleHash,
        target: 'gdrive',
        folder: '~/Downloads/Bills',
        fileName: '2026-04-01 Horizon Invoice.pdf',
        idempotencyKey: 'gb5-prop-bad',
      }),
    ).rejects.toThrow(/Downloads/);

    await expect(
      proposeUnifiedFiling(store, {
        mailId: 'mail-1',
        attachmentName: 'invoice.pdf',
        attachmentHash: sampleHash,
        target: 'gdrive',
        folder: 'Clinic/FY2026-27/Tax & GST',
        fileName: '.hidden.pdf',
        idempotencyKey: 'gb5-prop-bad-name',
      }),
    ).rejects.toThrow(/non-hidden \.pdf/);
  });

  it('blocks execution unless approved and while kill switch is ON', async () => {
    const { store, proposals, killSwitch } = makeMemoryFilingStore();
    const gdrive = new FakeGDriveClient();

    const proposed = await proposeUnifiedFiling(store, {
      mailId: 'mail-1',
      attachmentName: 'invoice.pdf',
      attachmentHash: sampleHash,
      target: 'gdrive',
      workspace: 'Clinic',
      category: 'Invoices & Receipts',
      documentDate: '2026-04-01',
      entity: 'Horizon',
      docType: 'Invoice',
      idempotencyKey: 'gb5-gate-1',
    });

    await expect(
      executeApprovedFiling(
        {
          store,
          gdrive,
          fetchPdfBytes: async () => Buffer.from(samplePdf),
        },
        proposed.id,
      ),
    ).rejects.toThrow(/approved action proposal/);
    expect(gdrive.uploadCalls).toBe(0);

    proposals.set(proposed.id, { ...proposed, state: 'approved' });
    killSwitch.on = true;
    await expect(
      executeApprovedFiling(
        {
          store,
          gdrive,
          fetchPdfBytes: async () => Buffer.from(samplePdf),
        },
        proposed.id,
      ),
    ).rejects.toThrow(/Kill switch is ON/);
    expect(gdrive.uploadCalls).toBe(0);
  });

  it('executes target=both with partial-failure idempotency (audit_events progress, outcome stays NULL until final), structured error codes, and buffer wipe', async () => {
    const { store, proposals, audits } = makeMemoryFilingStore();
    const gdrive = new FakeGDriveClient();

    const proposed = await proposeUnifiedFiling(store, {
      mailId: 'mail-1',
      attachmentName: 'invoice.pdf',
      attachmentHash: sampleHash,
      target: 'both',
      workspace: 'Clinic',
      category: 'Tax & GST',
      documentDate: '2026-04-01',
      entity: 'Horizon',
      docType: 'Invoice',
      shortRef: 'INV-90',
      idempotencyKey: 'gb5-both-1',
    });
    proposals.set(proposed.id, { ...proposed, state: 'approved' });

    let fetchedRef: Buffer | null = null;
    const enqueueMacFiling = vi.fn()
      .mockRejectedValueOnce(new Error('sensitive internal host detail'))
      .mockResolvedValueOnce({ status: 'pending' as const });

    // First attempt: GDrive succeeds, Mac fails (offline) -> action_proposals keeps outcome/receipt NULL!
    const first = await executeApprovedFiling(
      {
        store,
        gdrive,
        fetchPdfBytes: async () => {
          fetchedRef = Buffer.from(samplePdf);
          return fetchedRef;
        },
        enqueueMacFiling,
      },
      proposed.id,
    );

    expect(fetchedRef).not.toBeNull();
    expect(fetchedRef!.every((b) => b === 0)).toBe(true);
    expect(gdrive.uploadCalls).toBe(1);
    expect(first.skippedGDrive).toBe(false);
    expect(first.proposal.outcome).toBeNull();
    expect(first.proposal.receipt).toBeNull();
    expect(first.receipt.destinations).toEqual({ gdrive: 'done', mac: 'pending' });
    expect(first.receipt.error_code).toBe('mac_pending_retry');
    expect(JSON.stringify(audits)).not.toContain('sensitive internal host detail');

    // Second attempt (retry): skips GDrive completely and logs pdf.mac_queued (never pdf.filed_gdrive).
    const retry = await executeApprovedFiling(
      {
        store,
        gdrive,
        fetchPdfBytes: async () => {
          throw new Error('must not re-fetch or re-upload when gdrive is already done');
        },
        enqueueMacFiling,
      },
      proposed.id,
    );
    expect(retry.skippedGDrive).toBe(true);
    expect(gdrive.uploadCalls).toBe(1);
    expect(enqueueMacFiling).toHaveBeenCalledTimes(2);
    expect(audits.some((a) => a.action === 'pdf.mac_queued')).toBe(true);

    // Confinement/auth checks on recordMacDestinationComplete.
    await expect(
      recordMacDestinationComplete(store, proposed.id, {
        path: 'Clinic/FY2026-27/Tax & GST/nested/2026-04-01 Horizon Invoice INV-90.pdf',
        sha256: sampleHash,
      }),
    ).rejects.toThrow(/directly inside/);

    await expect(
      recordMacDestinationComplete(store, proposed.id, {
        path: 'Clinic/FY2026-27/Tax & GST/2026-04-01 Horizon Invoice INV-90.pdf',
        sha256: 'f'.repeat(64),
      }),
    ).rejects.toThrow(/does not match/);

    // Verified Mac save finalizes the canonical proposal row ONCE as committed.
    const completed = await recordMacDestinationComplete(store, proposed.id, {
      path: 'Clinic/FY2026-27/Tax & GST/2026-04-01 Horizon Invoice INV-90.pdf',
      sha256: sampleHash,
      sizeBytes: samplePdf.byteLength,
    });
    expect(completed.outcome).toBe('committed');
    expect(completed.receipt?.destinations).toEqual({ gdrive: 'done', mac: 'done' });
    expect(audits.some((a) => a.action === 'pdf.filed_gdrive' && a.outcome === 'committed')).toBe(true);
    expect(audits.some((a) => a.action === 'pdf.filed_both' && a.outcome === 'committed')).toBe(true);
  });

  it('defers GDrive on password-protected target=both until Mac unlocks, and deduplicates concurrent executeApprovedFiling calls', async () => {
    const { store, proposals, killSwitch } = makeMemoryFilingStore();
    const gdrive = new FakeGDriveClient();

    const locked = await proposeUnifiedFiling(store, {
      mailId: 'mail-locked',
      attachmentName: 'locked.pdf',
      attachmentHash: sampleHash,
      target: 'both',
      workspace: 'Personal',
      category: 'Bank Statements',
      documentDate: '2026-04-01',
      passwordProtected: true,
      idempotencyKey: 'gb5-locked-both',
    });
    proposals.set(locked.id, { ...locked, state: 'approved' });

    const out = await executeApprovedFiling(
      {
        store,
        gdrive,
        fetchPdfBytes: async () => Buffer.from(samplePdf),
        enqueueMacFiling: async () => ({ status: 'pending' }),
      },
      locked.id,
    );
    expect(out.skippedGDrive).toBe(true);
    expect(gdrive.uploadCalls).toBe(0);
    expect(out.receipt.destinations).toEqual({ gdrive: 'pending', mac: 'pending' });

    // Record unlocked Mac completion -> still pending GDrive until GDrive runs!
    const unlockedHash = 'b'.repeat(64);
    await expect(
      recordMacDestinationComplete(store, locked.id, {
        path: 'Personal/FY2026-27/Bank Statements/2026-04-01 Bank Statement.pdf',
        sha256: unlockedHash,
      }),
    ).rejects.toThrow(/unlocked: true/);

    const afterMac = await recordMacDestinationComplete(store, locked.id, {
      path: 'Personal/FY2026-27/Bank Statements/2026-04-01 Bank Statement.pdf',
      sha256: unlockedHash,
      unlocked: true,
    });
    expect(afterMac.outcome).toBeNull();

    // After Mac unlock, password-protected target='both' MUST require explicit fetchUnlockedPdfBytes.
    await expect(
      executeApprovedFiling(
        {
          store,
          gdrive,
          fetchPdfBytes: async () => {
            throw new Error('must never call raw fetchPdfBytes for password-protected PDF');
          },
        },
        locked.id,
      ),
    ).rejects.toThrow(/fetchUnlockedPdfBytes/);

    // Mismatched unlocked bytes against recorded Mac receipt sha256 are rejected.
    await expect(
      executeApprovedFiling(
        {
          store,
          gdrive,
          fetchUnlockedPdfBytes: async () => Buffer.from('%PDF-1.4\nwrong-bytes\n', 'utf8'),
        },
        locked.id,
      ),
    ).rejects.toThrow(/hash mismatch/i);
    expect(gdrive.uploadCalls).toBe(0);

    // Missing recorded Mac unlocked PDF sha256 fails closed before Drive upload.
    const lockedNoHash = await proposeUnifiedFiling(store, {
      mailId: 'mail-locked-no-hash',
      attachmentName: 'locked-no-hash.pdf',
      attachmentHash: sampleHash,
      target: 'both',
      workspace: 'Personal',
      category: 'Bank Statements',
      documentDate: '2026-04-01',
      passwordProtected: true,
      idempotencyKey: 'gb5-locked-no-hash',
    });
    proposals.set(lockedNoHash.id, { ...lockedNoHash, state: 'approved' });
    await store.recordProgressEvent({
      proposalId: lockedNoHash.id,
      aboutRecordId: lockedNoHash.about_record_id,
      receipt: {
        target: 'both',
        destinations: { gdrive: 'pending', mac: 'done' },
        has_mac_path: true,
      },
      auditAction: 'pdf.mac_done',
      auditOutcome: 'committed',
    });
    await expect(
      executeApprovedFiling(
        {
          store,
          gdrive,
          fetchUnlockedPdfBytes: async () => Buffer.from(samplePdf),
        },
        lockedNoHash.id,
      ),
    ).rejects.toThrow(/Missing recorded Mac unlocked PDF SHA-256/i);
    expect(gdrive.uploadCalls).toBe(0);

    // Matching unlocked bytes succeed cleanly.
    const lockedMatch = await proposeUnifiedFiling(store, {
      mailId: 'mail-locked-match',
      attachmentName: 'locked-match.pdf',
      attachmentHash: sampleHash,
      target: 'both',
      workspace: 'Personal',
      category: 'Bank Statements',
      documentDate: '2026-04-01',
      passwordProtected: true,
      idempotencyKey: 'gb5-locked-match',
    });
    proposals.set(lockedMatch.id, { ...lockedMatch, state: 'approved' });
    await recordMacDestinationComplete(store, lockedMatch.id, {
      path: 'Personal/FY2026-27/Bank Statements/2026-04-01 Bank Statement.pdf',
      sha256: sampleHash,
      unlocked: true,
    });
    const unlockedDone = await executeApprovedFiling(
      {
        store,
        gdrive,
        fetchUnlockedPdfBytes: async () => Buffer.from(samplePdf),
      },
      lockedMatch.id,
    );
    expect(unlockedDone.proposal.outcome).toBe('committed');
    expect(gdrive.uploadCalls).toBe(1);

    // Non-.pdf extension is rejected so Drive and Mac never diverge.
    await expect(
      proposeUnifiedFiling(store, {
        mailId: 'mail-bad-ext',
        attachmentName: 'doc.pdf',
        attachmentHash: sampleHash,
        target: 'both',
        workspace: 'Clinic',
        category: 'General',
        documentDate: '2026-04-01',
        entity: 'Apex',
        docType: 'Note',
        extension: 'txt',
        idempotencyKey: 'gb5-bad-ext',
      }),
    ).rejects.toThrow(/\.pdf extension/);

    // Transient GDrive failure leaves target='gdrive' retryable (outcome stays NULL), while hash_mismatch seals failed.
    const transient = await proposeUnifiedFiling(store, {
      mailId: 'mail-transient',
      attachmentName: 't.pdf',
      attachmentHash: sampleHash,
      target: 'gdrive',
      workspace: 'Clinic',
      category: 'Invoices & Receipts',
      documentDate: '2026-04-01',
      entity: 'Apex',
      docType: 'Invoice',
      idempotencyKey: 'retry-1',
    });
    proposals.set(transient.id, { ...transient, state: 'approved' });
    gdrive.failNextUpload = new Error('503 temporary outage');
    await expect(
      executeApprovedFiling({ store, gdrive, fetchPdfBytes: async () => Buffer.from(samplePdf) }, transient.id),
    ).rejects.toThrow(/503/);
    expect(proposals.get(transient.id)?.outcome).toBeNull();

    // Kill switch flipped mid-fetch aborts BEFORE calling gdrive.uploadPdf().
    const ksMid = await proposeUnifiedFiling(store, {
      mailId: 'mail-ks-mid',
      attachmentName: 'ks.pdf',
      attachmentHash: sampleHash,
      target: 'gdrive',
      workspace: 'Clinic',
      category: 'Invoices & Receipts',
      documentDate: '2026-04-01',
      entity: 'Apex',
      docType: 'Invoice',
      idempotencyKey: 'gb5-ks-mid',
    });
    proposals.set(ksMid.id, { ...ksMid, state: 'approved' });
    const uploadsBeforeKs = gdrive.uploadCalls;
    await expect(
      executeApprovedFiling(
        {
          store,
          gdrive,
          fetchPdfBytes: async () => {
            killSwitch.on = true;
            return Buffer.from(samplePdf);
          },
        },
        ksMid.id,
      ),
    ).rejects.toThrow(/Kill switch is ON/);
    killSwitch.on = false;
    expect(gdrive.uploadCalls).toBe(uploadsBeforeKs);

    const hashFail = await proposeUnifiedFiling(store, {
      mailId: 'mail-hash-fail',
      attachmentName: 'h.pdf',
      attachmentHash: 'd'.repeat(64),
      target: 'gdrive',
      workspace: 'Clinic',
      category: 'Invoices & Receipts',
      documentDate: '2026-04-01',
      entity: 'Apex',
      docType: 'Invoice',
      idempotencyKey: 'gb5-hash-fail-1',
    });
    proposals.set(hashFail.id, { ...hashFail, state: 'approved' });
    await expect(
      executeApprovedFiling({ store, gdrive, fetchPdfBytes: async () => Buffer.from(samplePdf) }, hashFail.id),
    ).rejects.toThrow(/hash mismatch/i);
    expect(proposals.get(hashFail.id)?.outcome).toBe('failed');

    // Already-failed proposal cannot be executed again.
    await expect(
      executeApprovedFiling({ store, gdrive, fetchPdfBytes: async () => Buffer.from(samplePdf) }, hashFail.id),
    ).rejects.toThrow(/already failed/);

    // recordMacDestinationComplete rejects an already-failed proposal.
    const failedMac = await proposeUnifiedFiling(store, {
      mailId: 'mail-failed-mac',
      attachmentName: 'm.pdf',
      attachmentHash: sampleHash,
      target: 'mac',
      workspace: 'Clinic',
      category: 'Invoices & Receipts',
      documentDate: '2026-04-01',
      entity: 'Apex',
      docType: 'Invoice',
      idempotencyKey: 'gb5-failed-mac-1',
    });
    proposals.set(failedMac.id, { ...failedMac, state: 'approved', outcome: 'failed' });
    await expect(
      recordMacDestinationComplete(store, failedMac.id, {
        path: 'Clinic/FY2026-27/Invoices & Receipts/2026-04-01 Apex Invoice.pdf',
        sha256: sampleHash,
      }),
    ).rejects.toThrow(/already failed/);

    // Non-null non-string params.target throws FilingPathError.
    const badTarget = {
      ...failedMac,
      id: '0190e000-0000-7000-8000-000000009999',
      state: 'approved' as const,
      outcome: null,
      params: { ...failedMac.params, target: 123 },
    };
    proposals.set(badTarget.id, badTarget);
    await expect(executeApprovedFiling({ store, gdrive }, badTarget.id)).rejects.toThrow(/Filing target must be/);

    // Concurrent executeApprovedFiling calls for the same proposal deduplicate to 1 upload.
    const normal = await proposeUnifiedFiling(store, {
      mailId: 'mail-dedup',
      attachmentName: 'inv.pdf',
      attachmentHash: sampleHash,
      target: 'gdrive',
      workspace: 'Clinic',
      category: 'Invoices & Receipts',
      documentDate: '2026-04-01',
      entity: 'Apex',
      docType: 'Invoice',
      idempotencyKey: 'gb5-dedup-1',
    });
    proposals.set(normal.id, { ...normal, state: 'approved' });

    const beforeDedupCalls = gdrive.uploadCalls;
    const [r1, r2] = await Promise.all([
      executeApprovedFiling(
        {
          store,
          gdrive,
          fetchPdfBytes: async () => {
            await new Promise((r) => setTimeout(r, 15));
            return Buffer.from(samplePdf);
          },
        },
        normal.id,
      ),
      executeApprovedFiling(
        {
          store,
          gdrive,
          fetchPdfBytes: async () => Buffer.from(samplePdf),
        },
        normal.id,
      ),
    ]);
    expect(r1.proposal.outcome).toBe('committed');
    expect(r2.proposal.outcome).toBe('committed');
    expect(gdrive.uploadCalls).toBe(beforeDedupCalls + 1);
  });

  it('does not overwrite gdrive=done with failed if audit persistence throws after uploadPdf succeeds', async () => {
    const { store, proposals, audits } = makeMemoryFilingStore();
    const gdrive = new FakeGDriveClient();

    const proposed = await proposeUnifiedFiling(store, {
      mailId: 'mail-db-blip',
      attachmentName: 'inv.pdf',
      attachmentHash: sampleHash,
      target: 'gdrive',
      workspace: 'Clinic',
      category: 'Invoices & Receipts',
      documentDate: '2026-04-01',
      entity: 'Apex',
      docType: 'Invoice',
      idempotencyKey: 'gb5-db-blip',
    });
    proposals.set(proposed.id, { ...proposed, state: 'approved' });

    const flakyStore: FilingProposalStore = {
      ...store,
      async finalizeActionOutcome() {
        throw new Error('transient DB disconnect');
      },
    };

    await expect(
      executeApprovedFiling(
        {
          store: flakyStore,
          gdrive,
          fetchPdfBytes: async () => Buffer.from(samplePdf),
        },
        proposed.id,
      ),
    ).rejects.toThrow(/transient DB disconnect/);
    expect(gdrive.uploadCalls).toBe(1);
    expect(audits.some((a) => a.action === 'pdf.filing_failed')).toBe(false);
    expect(proposals.get(proposed.id)?.outcome).toBeNull();
  });

  it('audits server/src/pdf/ for ZERO qpdf calls and confirms fetched source buffer wipe in finally', async () => {
    const pdfDir = join(import.meta.dirname, '..', 'pdf');
    for (const file of readdirSync(pdfDir)) {
      if (!file.endsWith('.ts')) continue;
      const content = readFileSync(join(pdfDir, file), 'utf8');
      expect(content.toLowerCase(), `qpdf must never appear in server/src/pdf/${file}`).not.toContain('qpdf');
    }

    const rawMail = Buffer.from(
      [
        'From: billing@example.test',
        'To: owner@example.test',
        'Subject: Synthetic Invoice',
        'MIME-Version: 1.0',
        'Content-Type: multipart/mixed; boundary="b1"',
        '',
        '--b1',
        'Content-Type: text/plain',
        '',
        'See attached.',
        '--b1',
        'Content-Type: application/pdf; name="inv.pdf"',
        'Content-Disposition: attachment; filename="inv.pdf"',
        'Content-Transfer-Encoding: base64',
        '',
        samplePdf.toString('base64'),
        '--b1--',
        '',
      ].join('\r\n'),
      'utf8',
    );
    const fakeClient = {
      openReadOnly: async () => ({
        state: { uidValidity: '100', exists: 1, uidNext: 2 },
        async *fetch() {
          yield {
            uid: 1,
            gmailId: '1',
            seen: false,
            starred: false,
            labels: [],
            receivedAt: new Date('2026-04-01T00:00:00Z'),
            source: rawMail,
          };
        },
        observe: async () => [],
        close: async () => {},
      }),
    };

    const fetcher = createGmailAttachmentFetcher(fakeClient as never);
    const extracted = await fetcher.fetchAttachment({ folder: 'INBOX', uid: 1, uid_validity: '100' }, 'inv.pdf');
    expect(extracted.equals(samplePdf)).toBe(true);
    expect(rawMail.every((b) => b === 0)).toBe(true);
    extracted.fill(0);
  });

  it('W2-D4: preserves Mac-only qpdf default when allowServerPdfUnlock is false and unlocks in RAM when opted in', async () => {
    const { store, proposals } = makeMemoryFilingStore();
    const gdrive = new FakeGDriveClient();
    const encryptedPdf = Buffer.from('%PDF-1.4\n%SYNTHETIC-ENCRYPTED\n%%EOF', 'utf8');
    const encryptedHash = hashPdfBytes(encryptedPdf);
    const unlockedPdf = Buffer.from('%PDF-1.4\n%SYNTHETIC-UNLOCKED\n%%EOF', 'utf8');

    const proposed = await proposeUnifiedFiling(store, {
      mailId: 'mail-pw-optin',
      attachmentName: 'statement.pdf',
      attachmentHash: encryptedHash,
      target: 'gdrive',
      workspace: 'Personal',
      category: 'Bank Statements',
      documentDate: '2026-05-14',
      passwordProtected: true,
      idempotencyKey: 'w2-d4-pw-1',
    });
    proposals.set(proposed.id, { ...proposed, state: 'approved' });

    const unlockSpy = vi.fn(async () => ({
      pagesText: ['Bank: Synthetic Metro Bank'],
      unlockedPdfBytes: Buffer.from(unlockedPdf),
    }));
    const unlocker: ServerPdfUnlocker = { unlockInMemory: unlockSpy };

    // 1. Default (allowServerPdfUnlock omitted / false) MUST preserve Mac-only rejection
    await expect(
      executeApprovedFiling(
        {
          store,
          gdrive,
          fetchPdfBytes: async () => Buffer.from(encryptedPdf),
          serverPdfUnlocker: unlocker,
        },
        proposed.id,
      ),
    ).rejects.toThrow(/Mac helper first/i);
    expect(unlockSpy).not.toHaveBeenCalled();

    // 2. Opt-in (allowServerPdfUnlock: true) unlocks in RAM, wipes encrypted buffer, uploads unlocked PDF
    let fetchedEncryptedRef: Buffer | null = null;
    let returnedUnlockedRef: Buffer | null = null;
    const optInUnlocker: ServerPdfUnlocker = {
      async unlockInMemory(req) {
        expect(req.password).toBe('synth-pw-42');
        returnedUnlockedRef = Buffer.from(unlockedPdf);
        return {
          pagesText: ['Bank: Synthetic Metro Bank'],
          unlockedPdfBytes: returnedUnlockedRef,
        };
      },
    };

    const outcome = await executeApprovedFiling(
      {
        store,
        gdrive,
        allowServerPdfUnlock: true,
        serverPdfUnlocker: optInUnlocker,
        resolvePdfPassword: async () => 'synth-pw-42',
        fetchPdfBytes: async () => {
          fetchedEncryptedRef = Buffer.from(encryptedPdf);
          return fetchedEncryptedRef;
        },
      },
      proposed.id,
    );

    expect(outcome.proposal.outcome).toBe('committed');
    expect(outcome.receipt.destinations.gdrive).toBe('done');
    expect(gdrive.uploadCalls).toBe(1);
    expect(fetchedEncryptedRef!.every((b) => b === 0)).toBe(true);
    expect(returnedUnlockedRef!.every((b) => b === 0)).toBe(true);
  });

  it('W2-D4: SettingsConfigService defaults allow_server_pdf_unlock to false and gates sealed password retrieval', async () => {
    const map = new Map<string, string>();
    const settings = new SettingsConfigService({
      tenantId: '00000000-0000-0000-0000-000000000001',
      secrets: {
        async get(_t, name) { return map.get(name) ?? null; },
        async put(_t, name, value) { map.set(name, value); },
        async remove(_t, name) { return map.delete(name); },
      },
    });

    expect(await settings.getPdfUnlockSettings()).toEqual({ allow_server_pdf_unlock: false });
    await settings.saveSealedPdfPassword('hdfc_stmt', 'synth-pw-42');

    // Fails closed with 403 while opt-in is false
    await expect(settings.getSealedPdfPassword('hdfc_stmt')).rejects.toMatchObject({
      status: 403,
      code: 'server_pdf_unlock_disabled',
    });

    // Succeeds once explicitly opted in
    expect(await settings.savePdfUnlockSettings({ allow_server_pdf_unlock: true })).toEqual({
      allow_server_pdf_unlock: true,
    });
    expect(await settings.getSealedPdfPassword('hdfc_stmt')).toBe('synth-pw-42');
    expect(await settings.removeSealedPdfPassword('hdfc_stmt')).toBe(true);
  });

  it('W2-D4: uses canonical filename, seals terminal invalid_password, wipes HTTP body buffer, and gates /filing/propose opt-in', async () => {
    const { store, proposals } = makeMemoryFilingStore();
    const gdrive = new FakeGDriveClient();
    const encryptedPdf = Buffer.from('%PDF-1.4\n%SYNTHETIC-ENCRYPTED\n%%EOF', 'utf8');
    const encryptedHash = hashPdfBytes(encryptedPdf);

    // 1. Decision A2: file_name is null at propose time, and named canonically after server unlock
    const proposed = await proposeUnifiedFiling(store, {
      mailId: 'mail-pw-canon',
      attachmentName: 'scan.pdf',
      attachmentHash: encryptedHash,
      target: 'gdrive',
      workspace: 'Personal',
      category: 'Bank Statements',
      documentDate: '2026-05-14',
      passwordProtected: true,
      allowServerPdfUnlock: true,
      idempotencyKey: 'w2-d4-canon-1',
    });
    expect(proposed.params.file_name).toBeNull();
    proposals.set(proposed.id, { ...proposed, state: 'approved' });

    // Verify canonical YYYY-MM-DD filename is used on GDrive upload after server unlock
    const gdriveCanon = new FakeGDriveClient();
    const okUnlocker: ServerPdfUnlocker = {
      async unlockInMemory() {
        return {
          pagesText: ['Bank: Synthetic Metro Bank'],
          unlockedPdfBytes: Buffer.from('%PDF-1.4\n%UNLOCKED\n%%EOF', 'utf8'),
        };
      },
    };
    const okProp = await proposeUnifiedFiling(store, {
      mailId: 'mail-pw-canon-ok',
      attachmentName: 'scan.pdf',
      attachmentHash: encryptedHash,
      target: 'gdrive',
      workspace: 'Personal',
      category: 'Bank Statements',
      documentDate: '2026-05-14',
      passwordProtected: true,
      allowServerPdfUnlock: true,
      idempotencyKey: 'w2-d4-canon-ok-1',
    });
    proposals.set(okProp.id, { ...okProp, state: 'approved' });
    await executeApprovedFiling(
      {
        store,
        gdrive: gdriveCanon,
        allowServerPdfUnlock: true,
        serverPdfUnlocker: okUnlocker,
        resolvePdfPassword: async () => 'synth-pw',
        fetchPdfBytes: async () => Buffer.from(encryptedPdf),
        now: () => new Date('2026-05-14T10:00:00Z'),
      },
      okProp.id,
    );
    expect([...gdriveCanon.files.values()][0]?.name).toBe('2026-05-14 Personal Bank Statements.pdf');

    // 2. Permanent invalid_password error seals outcome='failed' with pdf_unlock_invalid_password
    const badPwUnlocker: ServerPdfUnlocker = {
      async unlockInMemory() {
        throw new ServerPdfUnlockError(422, 'invalid_password', 'PDF password is incorrect');
      },
    };
    await expect(
      executeApprovedFiling(
        {
          store,
          gdrive,
          allowServerPdfUnlock: true,
          serverPdfUnlocker: badPwUnlocker,
          resolvePdfPassword: async () => 'wrong-pw',
          fetchPdfBytes: async () => Buffer.from(encryptedPdf),
        },
        proposed.id,
      ),
    ).rejects.toBeInstanceOf(ServerPdfUnlockError);
    const failedProp = proposals.get(proposed.id);
    expect(failedProp?.outcome).toBe('failed');
    expect((failedProp?.receipt as { error_code?: string })?.error_code).toBe('pdf_unlock_invalid_password');

    // 3. createHttpServerPdfUnlocker wipes the transmitted Uint8Array body buffer in finally
    let capturedBody: Uint8Array | null = null;
    const httpUnlocker = createHttpServerPdfUnlocker({
      baseUrl: 'http://pdf-unlock.internal:5002',
      fetchImpl: (async (_url: unknown, init?: RequestInit) => {
        capturedBody = init?.body as Uint8Array;
        return new Response(JSON.stringify({ ok: true, page_count: 1, pages_text: ['Hello'] }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }) as typeof fetch,
    });
    await httpUnlocker.unlockInMemory({
      encryptedBytes: Buffer.from(encryptedPdf),
      password: 'synth-secret-password',
    });
    expect(capturedBody).not.toBeNull();
    expect(capturedBody!.every((b) => b === 0)).toBe(true);

    // 4. /filing/propose allows protected gdrive when opt-in + unlocker configured, and rejects when disabled
    const appDisabled = new Hono();
    mountFilingRoutes(appDisabled, { records: store, allowServerPdfUnlock: false, serverPdfUnlocker: badPwUnlocker });
    const resDisabled = await appDisabled.request('/filing/propose', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Idempotency-Key': 'k-dis-1' },
      body: JSON.stringify({
        mail_id: 'mail-1',
        attachment_name: 'scan.pdf',
        attachment_hash: encryptedHash,
        target: 'gdrive',
        workspace: 'Personal',
        category: 'Bank Statements',
        document_date: '2026-05-14',
        password_protected: true,
      }),
    });
    expect(resDisabled.status).toBe(422);

    const appEnabled = new Hono();
    mountFilingRoutes(appEnabled, { records: store, allowServerPdfUnlock: true, serverPdfUnlocker: badPwUnlocker });
    const resEnabled = await appEnabled.request('/filing/propose', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Idempotency-Key': 'k-en-1' },
      body: JSON.stringify({
        mail_id: 'mail-1',
        attachment_name: 'scan.pdf',
        attachment_hash: encryptedHash,
        target: 'gdrive',
        workspace: 'Personal',
        category: 'Bank Statements',
        document_date: '2026-05-14',
        password_protected: true,
      }),
    });
    expect(resEnabled.status).toBe(201);
    const createdProp = (await resEnabled.json()) as { params: Record<string, unknown> };
    expect(createdProp.params.file_name).toBeNull();

    // 5. POST /filing/execute/:id returns structured 422 on invalid_password and forwards/wipes unlocked_pdf_base64
    let handoffBufRef: Buffer | undefined;
    const appExec = new Hono();
    mountFilingRoutes(appExec, {
      executeProposal: async (id, opts) => {
        if (id === 'bad-pw') {
          throw new ServerPdfUnlockError(422, 'invalid_password', 'PDF password is incorrect');
        }
        handoffBufRef = opts?.unlockedPdfBytes;
        return {
          proposal: okProp,
          receipt: { target: 'both', destinations: { gdrive: 'done', mac: 'done' } },
          skippedGDrive: false,
          skippedMac: true,
        };
      },
    });
    const badPwRes = await appExec.request('/filing/execute/bad-pw', { method: 'POST' });
    expect(badPwRes.status).toBe(422);
    expect(await badPwRes.json()).toMatchObject({ code: 'pdf_unlock_invalid_password' });

    const handoffRes = await appExec.request('/filing/execute/ok-both', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        unlocked_pdf_base64: Buffer.from('%PDF-1.4\n%UNLOCKED\n%%EOF', 'utf8').toString('base64'),
      }),
    });
    expect(handoffRes.status).toBe(200);
    expect(handoffBufRef).toBeDefined();
    expect(handoffBufRef!.every((b) => b === 0)).toBe(true);
  });
});
