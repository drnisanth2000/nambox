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

test('assertSafeRootDir refuses Downloads, Desktop, relative, Unicode, and symlink bypasses', async () => {
  assert.throws(() => assertSafeRootDir(''), /non-empty/);
  assert.throws(() => assertSafeRootDir('relative/nambox'), /absolute/);
  assert.throws(() => assertSafeRootDir('/tmp/nambox\u0000evil'), /non-empty absolute rootDir/);
  assert.throws(() => assertSafeRootDir('/Users/owner/Downloads/NamBox'), /Downloads or Desktop/);
  assert.throws(() => assertSafeRootDir('/Users/owner/Desktop'), /Downloads or Desktop/);
  assert.throws(() => assertSafeRootDir('/Users/owner/Downloads\u200B/NamBox'), /Downloads or Desktop/);
  assert.throws(() => assertSafeRootDir('/Users/owner/Desktop./NamBox'), /Downloads or Desktop/);

  const tmpBase = await fs.mkdtemp(path.join(os.tmpdir(), 'nambox-symlink-'));
  try {
    const safeDir = path.join(tmpBase, 'nambox-test-root');
    await fs.mkdir(safeDir);
    const realSafeDir = await fs.realpath(safeDir);
    assert.equal(assertSafeRootDir(safeDir), realSafeDir);

    const downloadsDir = path.join(tmpBase, 'Downloads');
    await fs.mkdir(downloadsDir);
    const linkDir = path.join(tmpBase, 'SafeAlias');
    await fs.symlink(downloadsDir, linkDir);
    assert.throws(() => assertSafeRootDir(path.join(linkDir, 'NamBox')), /Downloads or Desktop/);
  } finally {
    await fs.rm(tmpBase, { recursive: true, force: true });
  }
});

test('createHelperRuntime routes pdf.file and file.cleanup jobs end-to-end', async () => {
  const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'nambox-runtime-'));
  try {
    const keychain = new InMemoryKeychain();
    await saveHelperCredentials(keychain, {
      serverOrigin: 'https://nambox.example.test',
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

test('createHelperRuntime passes unlockPdf and resolveAfterUnlock for password-protected pdf.file', async () => {
  const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'nambox-runtime-pw-'));
  try {
    const keychain = new InMemoryKeychain();
    await saveHelperCredentials(keychain, {
      serverOrigin: 'https://nambox.example.test',
      deviceToken: 'dev-token-synthetic',
      cfClientId: 'cf-id-synthetic',
      cfClientSecret: 'cf-secret-synthetic',
    });
    await keychain.set('pdf_password:clinic-statements', 'synthetic-pass');

    const encryptedBytes = Buffer.from('%PDF-1.4\n%encrypted-synthetic\n');
    const unlockedBytes = Buffer.from('%PDF-1.4\n%unlocked-synthetic\n');
    const encryptedHash = sha256Hex(encryptedBytes);

    const queue = [
      {
        id: 'job-pw-1',
        claim_id: '0190e000-0000-7000-8000-000000000010',
        action_type: 'pdf.file',
        params: {
          folder: 'Clinic/Statements',
          file_name: null,
          attachment_hash: encryptedHash,
          password_protected: true,
          password_key: 'pdf_password:clinic-statements',
        },
      },
    ];

    /** @type {Array<{ url: string, body: any }>} */
    const reports = [];
    const fetchImpl = async (url, init) => {
      const urlStr = String(url);
      if (urlStr.endsWith('/api/v1/helper/jobs/claim')) {
        return new Response(JSON.stringify({ job: queue.shift() ?? null }), { status: 200 });
      }
      if (urlStr.includes('/result')) {
        reports.push({ url: urlStr, body: JSON.parse(String(init?.body ?? '{}')) });
        return new Response(JSON.stringify({ job: { state: 'failed' } }), { status: 200 });
      }
      return new Response('not found', { status: 404 });
    };

    let sawPassword = '';
    let sawUnlocked = false;
    const runtime = createHelperRuntime({
      serverUrl: 'https://nambox.example.test',
      rootDir: tmpRoot,
      keychain,
      fetchImpl,
      fetchAttachment: async () => encryptedBytes,
      unlockPdf: async (bytes, password) => {
        assert.deepEqual(bytes, encryptedBytes);
        sawPassword = password;
        return unlockedBytes;
      },
      resolveAfterUnlock: async (bytes) => {
        assert.deepEqual(bytes, unlockedBytes);
        sawUnlocked = true;
        return { folder: 'Clinic/Tax', fileName: '2024-03-31_tax_notice.pdf' };
      },
    });

    await runtime.pollOnce();

    assert.equal(sawPassword, 'synthetic-pass');
    assert.equal(sawUnlocked, true);
    assert.equal(reports.length, 1);
    assert.equal(reports[0].body.ok, false);
    assert.equal(reports[0].body.receipt.folder_mismatch, true);
    assert.equal(reports[0].body.receipt.actual_folder, 'Clinic/Tax');
  } finally {
    await fs.rm(tmpRoot, { recursive: true, force: true });
  }
});

test('createHelperRuntime stays alive while unpaired, resumes after pairing, and advertises only configured action_types', async () => {
  const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'nambox-runtime-pair-'));
  try {
    const keychain = new InMemoryKeychain();
    /** @type {Array<any>} */
    const claimBodies = [];
    const fetchImpl = async (url, init) => {
      const urlStr = String(url);
      if (urlStr.endsWith('/api/v1/helper/jobs/claim')) {
        claimBodies.push(JSON.parse(String(init?.body ?? '{}')));
        return new Response(JSON.stringify({ job: null }), { status: 200 });
      }
      return new Response('not found', { status: 404 });
    };

    const runtime = createHelperRuntime({
      serverUrl: 'https://nambox.example.test',
      rootDir: tmpRoot,
      keychain,
      fetchImpl,
      pollIntervalMs: 15,
    });

    /** @type {string[]} */
    const statuses = [];
    await new Promise((resolve, reject) => {
      const timeout = setTimeout(() => {
        runtime.stop();
        reject(new Error(`Timed out waiting for post-pairing idle poll; statuses=${statuses.join(',')}`));
      }, 2000);
      let paired = false;
      runtime.start((evt) => {
        statuses.push(evt.status);
        if (evt.status === 'unpaired' && !paired) {
          paired = true;
          void saveHelperCredentials(keychain, {
            serverOrigin: 'https://nambox.example.test',
            deviceToken: 'dev-token-late-pair',
            cfClientId: 'cf-id-synthetic',
            cfClientSecret: 'cf-secret-synthetic',
          });
        } else if (evt.status === 'idle') {
          clearTimeout(timeout);
          runtime.stop();
          resolve(undefined);
        }
      });
    });

    assert.ok(statuses.includes('unpaired'));
    assert.ok(statuses.includes('idle'));
    assert.equal(claimBodies.length, 1);
    assert.deepEqual(claimBodies[0], { action_types: ['file.cleanup'], supports_password_pdf: false });
  } finally {
    await fs.rm(tmpRoot, { recursive: true, force: true });
  }
});

test('createHelperRuntime never sends credentials to a different origin or for legacy unbound credentials', async () => {
  const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'nambox-runtime-origin-'));
  try {
    const keychain = new InMemoryKeychain();
    let fetchCalls = 0;
    const fetchImpl = async () => {
      fetchCalls += 1;
      return new Response(JSON.stringify({ job: null }), { status: 200 });
    };

    // 1. Credentials paired for origin A must never be sent to origin B.
    await saveHelperCredentials(keychain, {
      serverOrigin: 'https://origin-a.example.test',
      deviceToken: 'dev-token-origin-a',
      cfClientId: 'cf-id-a',
      cfClientSecret: 'cf-secret-a',
    });
    const runtimeB = createHelperRuntime({
      serverUrl: 'https://origin-b.example.test',
      rootDir: tmpRoot,
      keychain,
      fetchImpl,
    });
    assert.deepEqual(await runtimeB.pollOnce(), { status: 'unpaired' });
    assert.equal(fetchCalls, 0);

    // 2. Legacy credentials with no serverOrigin must also never be sent.
    const legacyKeychain = new InMemoryKeychain();
    await legacyKeychain.set('device_token', 'legacy-token-without-origin');
    const runtimeLegacy = createHelperRuntime({
      serverUrl: 'https://origin-a.example.test',
      rootDir: tmpRoot,
      keychain: legacyKeychain,
      fetchImpl,
    });
    assert.deepEqual(await runtimeLegacy.pollOnce(), { status: 'unpaired' });
    assert.equal(fetchCalls, 0);
  } finally {
    await fs.rm(tmpRoot, { recursive: true, force: true });
  }
});
