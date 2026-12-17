import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import {
  HelperClient,
  InMemoryKeychain,
  createPdfFilingHandler,
  saveHelperCredentials,
  sha256Hex,
} from '../src/helper/index.js';

async function withTempRoot(fn) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'nambox-d4-'));
  try {
    return await fn(dir);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
}

test('saves approved PDF, verifies disk hash, and appends -2 suffix without overwriting existing files', async () => {
  await withTempRoot(async (rootDir) => {
    const keychain = new InMemoryKeychain();
    const pdf1 = Buffer.from('%PDF-1.4\nsynthetic invoice one\n%%EOF');
    const pdf2 = Buffer.from('%PDF-1.4\nsynthetic invoice two\n%%EOF');

    let nextBytes = pdf1;
    const handle = createPdfFilingHandler({
      rootDir,
      keychain,
      fetchAttachment: async () => nextBytes,
    });

    const r1 = await handle({
      id: 'job-1',
      action_type: 'pdf.file',
      params: {
        folder: 'Clinic/Invoices/2026',
        file_name: '2026-11-30_vendor_invoice.pdf',
        attachment_hash: sha256Hex(pdf1),
        password_protected: false,
      },
    });
    assert.equal(r1.ok, true);
    assert.equal(r1.receipt.path, 'Clinic/Invoices/2026/2026-11-30_vendor_invoice.pdf');
    assert.equal(r1.receipt.file_name, '2026-11-30_vendor_invoice.pdf');
    assert.equal(r1.receipt.sha256, sha256Hex(pdf1));

    // Second PDF with the exact same name gets a -2 suffix and never overwrites the first!
    nextBytes = pdf2;
    const r2 = await handle({
      id: 'job-2',
      action_type: 'pdf.file',
      params: {
        folder: 'Clinic/Invoices/2026',
        file_name: '2026-11-30_vendor_invoice.pdf',
        attachment_hash: sha256Hex(pdf2),
        password_protected: false,
      },
    });
    assert.equal(r2.ok, true);
    assert.equal(r2.receipt.path, 'Clinic/Invoices/2026/2026-11-30_vendor_invoice-2.pdf');
    assert.equal(r2.receipt.file_name, '2026-11-30_vendor_invoice-2.pdf');

    const disk1 = await fs.readFile(path.join(rootDir, 'Clinic/Invoices/2026/2026-11-30_vendor_invoice.pdf'));
    const disk2 = await fs.readFile(path.join(rootDir, 'Clinic/Invoices/2026/2026-11-30_vendor_invoice-2.pdf'));
    assert.deepEqual(disk1, pdf1);
    assert.deepEqual(disk2, pdf2);
  });
});

test('hash mismatch on written file returns failed receipt and removes corrupt file', async () => {
  await withTempRoot(async (rootDir) => {
    const keychain = new InMemoryKeychain();
    const pdf = Buffer.from('%PDF-1.4\nsynthetic lab report\n%%EOF');

    const handle = createPdfFilingHandler({
      rootDir,
      keychain,
      fetchAttachment: async () => pdf,
      // Simulate disk corruption on read-back
      readBackFile: async () => Buffer.from('%PDF-1.4\ncorrupted bytes\n%%EOF'),
    });

    const result = await handle({
      id: 'job-corrupt',
      action_type: 'pdf.file',
      params: {
        folder: 'Clinic/Reports',
        file_name: '2026-11-30_lab.pdf',
        attachment_hash: sha256Hex(pdf),
        password_protected: false,
      },
    });

    assert.equal(result.ok, false);
    assert.equal(result.receipt.hash_mismatch, true);
    assert.equal(result.receipt.saved, false);

    // Corrupt file must have been cleaned up
    const entries = await fs.readdir(path.join(rootDir, 'Clinic/Reports'));
    assert.deepEqual(entries, []);
  });
});

test('password PDF unlocks locally via Keychain, refuses folder mismatch without saving, and never uploads unlocked bytes', async () => {
  await withTempRoot(async (rootDir) => {
    const keychain = new InMemoryKeychain();
    await keychain.set('pdf_password:Clinic/Statements', 'synthetic-pdf-pass');

    const encryptedBytes = Buffer.from('%PDF-1.4\nENCRYPTED_BLOB\n%%EOF');
    const unlockedSecretText = 'UNLOCKED_PRIVATE_STATEMENT_CONTENT_DO_NOT_UPLOAD';
    const unlockedBytes = Buffer.from(`%PDF-1.4\n${unlockedSecretText}\n%%EOF`);

    // 1. Folder mismatch after unlock -> nothing saved, folder_mismatch receipt
    const mismatchHandler = createPdfFilingHandler({
      rootDir,
      keychain,
      fetchAttachment: async () => encryptedBytes,
      unlockPdf: async (_enc, pass) => {
        assert.equal(pass, 'synthetic-pdf-pass');
        return unlockedBytes;
      },
      resolveAfterUnlock: async () => ({
        folder: 'Personal/Tax',
        fileName: '2026-11-30_tax_notice.pdf',
      }),
    });

    const mismatchRes = await mismatchHandler({
      id: 'job-mismatch',
      action_type: 'pdf.file',
      params: {
        folder: 'Clinic/Statements',
        file_name: null,
        attachment_hash: sha256Hex(encryptedBytes),
        password_protected: true,
      },
    });
    assert.equal(mismatchRes.ok, false);
    assert.equal(mismatchRes.receipt.folder_mismatch, true);
    assert.equal(mismatchRes.receipt.actual_folder, 'Personal/Tax');
    assert.equal(mismatchRes.receipt.suggested_file_name, '2026-11-30_tax_notice.pdf');
    await assert.rejects(() => fs.readdir(path.join(rootDir, 'Clinic/Statements')));
    await assert.rejects(() => fs.readdir(path.join(rootDir, 'Personal/Tax')));

    // 2. Matching folder -> saved locally AND outgoing HTTP traffic never contains unlocked PDF bytes/text
    const outgoingBodies = [];
    const server = http.createServer((req, res) => {
      let raw = '';
      req.on('data', (c) => { raw += c; });
      req.on('end', () => {
        outgoingBodies.push({ url: req.url, body: raw });
        res.writeHead(200, { 'Content-Type': 'application/json' });
        if (req.url === '/api/v1/helper/jobs/claim') {
          res.end(JSON.stringify({
            job: {
              id: 'job-unlock-ok',
              action_type: 'pdf.file',
              params: {
                folder: 'Clinic/Statements',
                file_name: null,
                attachment_hash: sha256Hex(encryptedBytes),
                password_protected: true,
              },
            },
          }));
        } else {
          res.end(JSON.stringify({ job: { id: 'job-unlock-ok', state: 'succeeded' } }));
        }
      });
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = server.address().port;
    await saveHelperCredentials(keychain, {
      serverOrigin: `http://127.0.0.1:${port}`,
      deviceToken: 'helper-tok-synthetic-123456',
    });

    try {
      const okHandler = createPdfFilingHandler({
        rootDir,
        keychain,
        fetchAttachment: async () => encryptedBytes,
        unlockPdf: async () => unlockedBytes,
        resolveAfterUnlock: async () => ({
          folder: 'Clinic/Statements',
          fileName: '2026-11-30_bank_statement.pdf',
        }),
      });

      const client = new HelperClient({
        serverUrl: `http://127.0.0.1:${port}`,
        keychain,
        handler: okHandler,
      });

      const polled = await client.pollOnce();
      assert.equal(polled.status, 'processed');
      assert.equal(polled.ok, true);

      // Verify unlocked file exists on disk
      const saved = await fs.readFile(path.join(rootDir, 'Clinic/Statements/2026-11-30_bank_statement.pdf'));
      assert.deepEqual(saved, unlockedBytes);

      // Verify NO outgoing call to the server ever contained unlocked PDF content
      const allOutbound = outgoingBodies.map((b) => b.body).join('\n');
      assert.equal(allOutbound.includes(unlockedSecretText), false);
      assert.equal(allOutbound.includes(unlockedBytes.toString('base64')), false);
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  });
});

test('refuses Downloads, Desktop, traversal, symlinks, arbitrary password_key, and sanitizes unlock errors', async () => {
  await withTempRoot(async (rootDir) => {
    const outsideDir = await fs.mkdtemp(path.join(os.tmpdir(), 'nambox-d4-outside-'));
    try {
      const keychain = new InMemoryKeychain();
      await keychain.set('device_token', 'SECRET_DEVICE_TOKEN_DO_NOT_READ');
      await keychain.set('pdf_password:Clinic/Locked', 'SECRET_PDF_PASS_999');

      const pdf = Buffer.from('%PDF-1.4\nsynthetic\n%%EOF');
      const handle = createPdfFilingHandler({
        rootDir,
        keychain,
        fetchAttachment: async () => pdf,
        unlockPdf: async () => {
          throw new Error('qpdf --password=SECRET_PDF_PASS_999 failed: PRIVATE_PATIENT_TEXT');
        },
        resolveAfterUnlock: async () => ({ folder: 'Clinic/Locked', fileName: 'x.pdf' }),
      });

      for (const badFolder of ['Downloads', 'Desktop', '../outside', 'Clinic/Downloads/2026']) {
        await assert.rejects(() => handle({
          id: 'job-bad',
          action_type: 'pdf.file',
          params: {
            folder: badFolder,
            file_name: '2026-11-30_doc.pdf',
            attachment_hash: sha256Hex(pdf),
            password_protected: false,
          },
        }));
      }

      // Symlink escape inside rootDir -> rejected, outsideDir untouched
      await fs.symlink(outsideDir, path.join(rootDir, 'ClinicLink'));
      await assert.rejects(() => handle({
        id: 'job-symlink',
        action_type: 'pdf.file',
        params: {
          folder: 'ClinicLink/Sub',
          file_name: '2026-11-30_doc.pdf',
          attachment_hash: sha256Hex(pdf),
          password_protected: false,
        },
      }));
      assert.deepEqual(await fs.readdir(outsideDir), []);

      // Arbitrary password_key trying to read device_token -> rejected
      await assert.rejects(() => handle({
        id: 'job-key-abuse',
        action_type: 'pdf.file',
        params: {
          folder: 'Clinic/Locked',
          file_name: null,
          attachment_hash: sha256Hex(pdf),
          password_protected: true,
          password_key: 'device_token',
        },
      }));

      // Unlock error is sanitized (never leaks password or patient text)
      const unlockErrRes = await handle({
        id: 'job-unlock-fail',
        action_type: 'pdf.file',
        params: {
          folder: 'Clinic/Locked',
          file_name: null,
          attachment_hash: sha256Hex(pdf),
          password_protected: true,
        },
      });
      assert.equal(unlockErrRes.ok, false);
      assert.equal(unlockErrRes.receipt.unlock_failed, true);
      assert.equal(unlockErrRes.error.includes('SECRET_PDF_PASS_999'), false);
      assert.equal(unlockErrRes.error.includes('PRIVATE_PATIENT_TEXT'), false);
    } finally {
      await fs.rm(outsideDir, { recursive: true, force: true });
    }
  });
});
