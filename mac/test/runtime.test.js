import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  InMemoryKeychain,
  assertSafeRootDir,
  createHelperRuntime,
  saveHelperCredentials,
  sha256Hex,
} from '../src/helper/index.js';

test('assertSafeRootDir refuses Downloads and Desktop paths', () => {
  assert.throws(() => assertSafeRootDir(''), /non-empty/);
  assert.throws(() => assertSafeRootDir('/Users/owner/Downloads/NamBox'), /Downloads or Desktop/);
  assert.throws(() => assertSafeRootDir('/Users/owner/Desktop'), /Downloads or Desktop/);
  assert.equal(assertSafeRootDir('/tmp/nambox-test-root'), path.resolve('/tmp/nambox-test-root'));
});

test('createHelperRuntime routes pdf.file and file.cleanup jobs end-to-end', async () => {
  const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'nambox-runtime-'));
  try {
    const keychain = new InMemoryKeychain();
    await saveHelperCredentials(keychain, {
      deviceToken: 'dev-token-synthetic',
      cfClientId: 'cf-id-synthetic',
      cfClientSecret: 'cf-secret-synthetic',
    });

    const pdfBytes = Buffer.from('%PDF-1.4\n%synthetic\n');
    const pdfHash = sha256Hex(pdfBytes);

    /** @type {Array<{ id: string, action_type: string, claim_id: string, params: Record<string, unknown> }>} */
    const queue = [
      {
        id: 'job-file-1',
        claim_id: '0190e000-0000-7000-8000-000000000001',
        action_type: 'pdf.file',
        params: {
          folder: 'Clinic/Statements',
          file_name: '2024-03-31_statement.pdf',
          attachment_hash: pdfHash,
          password_protected: false,
        },
      },
      {
        id: 'job-cleanup-1',
        claim_id: '0190e000-0000-7000-8000-000000000002',
        action_type: 'file.cleanup',
        params: {
          folder: 'Clinic/Statements',
          files: [
            {
              path: '2024-03-31_statement.pdf',
              filed_by_action_id: '0190e000-0000-7000-8000-000000000099',
              sha256: pdfHash,
            },
          ],
        },
      },
    ];

    /** @type {Array<{ url: string, body: any }>} */
    const reports = [];
    const fetchImpl = async (url, init) => {
      const urlStr = String(url);
      if (urlStr.endsWith('/api/v1/helper/jobs/claim')) {
        const next = queue.shift() ?? null;
        return new Response(JSON.stringify({ job: next }), { status: 200 });
      }
      if (urlStr.includes('/result')) {
        reports.push({ url: urlStr, body: JSON.parse(String(init?.body ?? '{}')) });
        return new Response(JSON.stringify({ job: { state: 'succeeded' } }), { status: 200 });
      }
      return new Response('not found', { status: 404 });
    };

    const runtime = createHelperRuntime({
      serverUrl: 'https://nambox.example.test',
      rootDir: tmpRoot,
      keychain,
      fetchImpl,
      fetchAttachment: async () => pdfBytes,
    });

    await runtime.pollOnce();
    await runtime.pollOnce();

    assert.equal(reports.length, 2);
    assert.equal(reports[0].body.ok, true);
    assert.equal(reports[0].body.claim_id, '0190e000-0000-7000-8000-000000000001');
    assert.equal(reports[0].body.receipt.saved, true);
    assert.equal(reports[0].body.receipt.sha256, pdfHash);

    assert.equal(reports[1].body.ok, true);
    assert.equal(reports[1].body.claim_id, '0190e000-0000-7000-8000-000000000002');
    assert.deepEqual(reports[1].body.receipt.removed, ['Clinic/Statements/2024-03-31_statement.pdf']);
  } finally {
    await fs.rm(tmpRoot, { recursive: true, force: true });
  }
});
