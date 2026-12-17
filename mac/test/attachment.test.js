import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  InMemoryKeychain,
  createAttachmentFetcher,
  createHelperRuntime,
  createQpdfUnlocker,
  saveHelperCredentials,
  sha256Hex,
} from '../src/helper/index.js';

test('createAttachmentFetcher sends origin-bound credentials, X-NamBox-Claim-Id, redirect:error, and enforces maxBytes', async () => {
  const keychain = new InMemoryKeychain();
  await saveHelperCredentials(keychain, {
    serverOrigin: 'https://nambox.example.test',
    deviceToken: 'dev-tok-synthetic',
    cfClientId: 'cf-id-synthetic',
    cfClientSecret: 'cf-secret-synthetic',
  });

  const pdfBytes = Buffer.from('%PDF-1.4\n%synthetic-attachment\n%%EOF');
  /** @type {Array<{ url: string, init: any }>} */
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url: String(url), init });
    return new Response(new Uint8Array(pdfBytes), {
      status: 200,
      headers: { 'Content-Type': 'application/pdf', 'Content-Length': String(pdfBytes.byteLength) },
    });
  };

  const fetcher = createAttachmentFetcher({
    serverUrl: 'https://nambox.example.test',
    keychain,
    fetchImpl,
  });

  const got = await fetcher({}, { id: 'job-123', claim_id: '0190e000-0000-7000-8000-000000000001' });
  assert.deepEqual(got, pdfBytes);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, 'https://nambox.example.test/api/v1/helper/jobs/job-123/attachment');
  assert.equal(calls[0].init.redirect, 'error');
  assert.equal(calls[0].init.headers.Authorization, 'Bearer dev-tok-synthetic');
  assert.equal(calls[0].init.headers['X-NamBox-Claim-Id'], '0190e000-0000-7000-8000-000000000001');
  assert.equal(calls[0].init.headers['CF-Access-Client-Id'], 'cf-id-synthetic');
  assert.equal(calls[0].init.headers['CF-Access-Client-Secret'], 'cf-secret-synthetic');

  // Refuses origin mismatch without making any outbound request.
  const wrongOriginFetcher = createAttachmentFetcher({
    serverUrl: 'https://other-origin.example.test',
    keychain,
    fetchImpl,
  });
  await assert.rejects(
    () => wrongOriginFetcher({}, { id: 'job-123', claim_id: '0190e000-0000-7000-8000-000000000001' }),
    /not paired for this NamBox server/,
  );
  assert.equal(calls.length, 1);

  // Enforces maxBytes cap.
  const tinyFetcher = createAttachmentFetcher({
    serverUrl: 'https://nambox.example.test',
    keychain,
    fetchImpl,
    maxBytes: 8,
  });
  await assert.rejects(
    () => tinyFetcher({}, { id: 'job-123', claim_id: '0190e000-0000-7000-8000-000000000001' }),
    /maximum allowed size/,
  );
});

test('createQpdfUnlocker passes password via 0600 file (never argv), returns unlocked bytes, and cleans up temp dir', async () => {
  const encrypted = Buffer.from('%PDF-1.4\nENCRYPTED\n%%EOF');
  const unlocked = Buffer.from('%PDF-1.4\nUNLOCKED\n%%EOF');
  let capturedArgs = [];
  let capturedPassDir = '';

  const fakeSpawn = (_bin, args) => {
    capturedArgs = [...args];
    const child = new EventEmitter();
    child.kill = () => {};
    queueMicrotask(async () => {
      try {
        const passArg = args.find((a) => a.startsWith('--password-file='));
        assert.ok(passArg, 'expected --password-file argument');
        const passFile = passArg.slice('--password-file='.length);
        capturedPassDir = path.dirname(passFile);
        const passText = await fs.readFile(passFile, 'utf8');
        assert.equal(passText, 'secret-pass-synthetic');
        // Password must never appear anywhere in argv.
        assert.equal(args.join(' ').includes('secret-pass-synthetic'), false);
        const outFile = args[args.length - 1];
        await fs.writeFile(outFile, unlocked);
        child.emit('close', 0);
      } catch (err) {
        child.emit('error', err);
      }
    });
    return child;
  };

  const unlock = createQpdfUnlocker({ qpdfBin: '/usr/local/bin/qpdf', spawnImpl: fakeSpawn });
  const result = await unlock(encrypted, 'secret-pass-synthetic');
  assert.deepEqual(result, unlocked);
  assert.ok(capturedArgs.includes('--decrypt'));

  // Temp directory must be removed after unlock completes.
  await assert.rejects(() => fs.stat(capturedPassDir), /ENOENT/);
});

test('createHelperRuntime with createAttachmentFetcher advertises pdf.file and files downloaded PDF end-to-end', async () => {
  const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'nambox-att-rt-'));
  try {
    const keychain = new InMemoryKeychain();
    await saveHelperCredentials(keychain, {
      serverOrigin: 'https://nambox.example.test',
      deviceToken: 'dev-tok-rt',
    });

    const pdfBytes = Buffer.from('%PDF-1.4\n%end-to-end-synthetic\n%%EOF');
    const pdfHash = sha256Hex(pdfBytes);

    /** @type {any[]} */
    const claimBodies = [];
    /** @type {any[]} */
    const reports = [];
    let servedJob = false;

    const fetchImpl = async (url, init) => {
      const urlStr = String(url);
      if (urlStr.endsWith('/api/v1/helper/jobs/claim')) {
        claimBodies.push(JSON.parse(String(init?.body ?? '{}')));
        if (servedJob) return new Response(JSON.stringify({ job: null }), { status: 200 });
        servedJob = true;
        return new Response(JSON.stringify({
          job: {
            id: 'job-pdf-e2e',
            claim_id: '0190e000-0000-7000-8000-000000000042',
            action_type: 'pdf.file',
            params: {
              folder: 'Clinic/Statements',
              file_name: '2026-12-17_statement.pdf',
              attachment_hash: pdfHash,
              password_protected: false,
            },
          },
        }), { status: 200 });
      }
      if (urlStr.endsWith('/api/v1/helper/jobs/job-pdf-e2e/attachment')) {
        assert.equal(init.headers['X-NamBox-Claim-Id'], '0190e000-0000-7000-8000-000000000042');
        return new Response(new Uint8Array(pdfBytes), {
          status: 200,
          headers: { 'Content-Type': 'application/pdf', 'Content-Length': String(pdfBytes.byteLength) },
        });
      }
      if (urlStr.includes('/result')) {
        reports.push(JSON.parse(String(init?.body ?? '{}')));
        return new Response(JSON.stringify({ job: { state: 'succeeded' } }), { status: 200 });
      }
      return new Response('not found', { status: 404 });
    };

    const runtime = createHelperRuntime({
      serverUrl: 'https://nambox.example.test',
      rootDir: tmpRoot,
      keychain,
      fetchImpl,
      fetchAttachment: createAttachmentFetcher({
        serverUrl: 'https://nambox.example.test',
        keychain,
        fetchImpl,
      }),
    });

    await runtime.pollOnce();
    assert.deepEqual(claimBodies[0], { action_types: ['file.cleanup', 'pdf.file'] });
    assert.equal(reports.length, 1);
    assert.equal(reports[0].ok, true);
    assert.equal(reports[0].receipt.sha256, pdfHash);
  } finally {
    await fs.rm(tmpRoot, { recursive: true, force: true });
  }
});
