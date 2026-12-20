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

  // Enforces maxBytes cap even on chunked responses without Content-Length.
  const chunkedFetcher = createAttachmentFetcher({
    serverUrl: 'https://nambox.example.test',
    keychain,
    maxBytes: 8,
    fetchImpl: async () => new Response(new ReadableStream({
      start(controller) {
        controller.enqueue(new Uint8Array([1, 2, 3, 4, 5]));
        controller.enqueue(new Uint8Array([6, 7, 8, 9, 10]));
        controller.close();
      },
    }), { status: 200 }),
  });
  await assert.rejects(
    () => chunkedFetcher({}, { id: 'job-123', claim_id: '0190e000-0000-7000-8000-000000000001' }),
    /maximum allowed size/,
  );
});

test('createQpdfUnlocker pipes password over stdin (never argv or disk), accepts exit 0/3, and cleans up temp dir', async () => {
  const encrypted = Buffer.from('%PDF-1.4\nENCRYPTED\n%%EOF');
  const unlocked = Buffer.from('%PDF-1.4\nUNLOCKED\n%%EOF');
  let capturedArgs = [];
  let capturedStdin = '';
  let capturedDir = '';

  const fakeSpawn = (_bin, args) => {
    capturedArgs = [...args];
    const child = new EventEmitter();
    child.kill = () => {};
    const stdinChunks = [];
    child.stdin = new EventEmitter();
    child.stdin.end = (chunk) => {
      if (chunk !== undefined) stdinChunks.push(String(chunk));
      capturedStdin = stdinChunks.join('');
    };
    queueMicrotask(async () => {
      try {
        assert.ok(args.includes('--password-file=-'), 'expected --password-file=-');
        assert.ok(args.includes('--'), 'expected -- separator');
        // Password must never appear anywhere in argv.
        assert.equal(args.join(' ').includes('secret-pass-synthetic'), false);
        const outFile = args[args.length - 1];
        capturedDir = path.dirname(outFile);
        await fs.writeFile(outFile, unlocked);
        // Exit code 3 = qpdf succeeded with harmless PDF warnings.
        child.emit('close', 3);
      } catch (err) {
        child.emit('error', err);
      }
    });
    return child;
  };

  const unlock = createQpdfUnlocker({ qpdfBin: '/usr/local/bin/qpdf', spawnImpl: fakeSpawn });
  const result = await unlock(encrypted, 'secret-pass-synthetic');
  assert.deepEqual(result, unlocked);
  assert.equal(capturedStdin, 'secret-pass-synthetic');
  assert.ok(capturedArgs.includes('--decrypt'));

  // Temp directory must be removed after unlock completes.
  await assert.rejects(() => fs.stat(capturedDir), /ENOENT/);
});

test('createQpdfUnlocker cleans up temp dir on wrong password and timeout', async () => {
  const encrypted = Buffer.from('%PDF-1.4\nENCRYPTED\n%%EOF');

  // Case 1: wrong password (non-zero exit code other than 3)
  let errDir = '';
  const failSpawn = (_bin, args) => {
    const child = new EventEmitter();
    child.kill = () => {};
    child.stdin = new EventEmitter();
    child.stdin.end = () => {};
    errDir = path.dirname(args[args.length - 1]);
    queueMicrotask(() => child.emit('close', 2));
    return child;
  };
  const failUnlock = createQpdfUnlocker({ qpdfBin: '/usr/local/bin/qpdf', spawnImpl: failSpawn });
  await assert.rejects(() => failUnlock(encrypted, 'wrong-pass-synthetic'), /exit 2/);
  await assert.rejects(() => fs.stat(errDir), /ENOENT/);

  // Case 2: hung qpdf process times out and cleans up temp dir
  let timeoutDir = '';
  const hangSpawn = (_bin, args) => {
    const child = new EventEmitter();
    child.kill = () => {};
    child.stdin = new EventEmitter();
    child.stdin.end = () => {};
    timeoutDir = path.dirname(args[args.length - 1]);
    return child;
  };
  const timeoutUnlock = createQpdfUnlocker({
    qpdfBin: '/usr/local/bin/qpdf',
    spawnImpl: hangSpawn,
    timeoutMs: 25,
  });
  await assert.rejects(() => timeoutUnlock(encrypted, 'slow-pass-synthetic'), /timed out/);
  await assert.rejects(() => fs.stat(timeoutDir), /ENOENT/);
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
    assert.deepEqual(claimBodies[0], { action_types: ['file.cleanup', 'pdf.file'], supports_password_pdf: false });
    assert.equal(reports.length, 1);
    assert.equal(reports[0].ok, true);
    assert.equal(reports[0].receipt.sha256, pdfHash);
  } finally {
    await fs.rm(tmpRoot, { recursive: true, force: true });
  }
});

test('createHelperRuntime waits while Mac is offline (saves nothing) and files once back online', async () => {
  const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'nambox-offline-'));
  try {
    const keychain = new InMemoryKeychain();
    await saveHelperCredentials(keychain, {
      serverOrigin: 'https://nambox.example.test',
      deviceToken: 'dev-tok-offline',
    });

    const pdfBytes = Buffer.from('%PDF-1.4\n%offline-wait-synthetic\n%%EOF');
    const pdfHash = sha256Hex(pdfBytes);

    let offline = true;
    let served = false;
    /** @type {any[]} */
    const reports = [];

    const fetchImpl = async (url, init) => {
      if (offline) throw new TypeError('fetch failed: offline');
      const urlStr = String(url);
      if (urlStr.endsWith('/api/v1/helper/jobs/claim')) {
        if (served) return new Response(JSON.stringify({ job: null }), { status: 200 });
        served = true;
        return new Response(JSON.stringify({
          job: {
            id: 'job-offline-1',
            claim_id: '0190e000-0000-7000-8000-000000000055',
            action_type: 'pdf.file',
            params: {
              folder: 'Clinic/Statements',
              file_name: '2026-12-17_offline.pdf',
              attachment_hash: pdfHash,
              password_protected: false,
            },
          },
        }), { status: 200 });
      }
      if (urlStr.endsWith('/api/v1/helper/jobs/job-offline-1/attachment')) {
        return new Response(new Uint8Array(pdfBytes), { status: 200 });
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

    // While offline: poll throws network error, nothing is saved, no report sent.
    await assert.rejects(() => runtime.pollOnce(), /offline/);
    assert.equal(reports.length, 0);
    assert.deepEqual(await fs.readdir(tmpRoot), []);

    // Once online: job is claimed, downloaded, filed, and reported succeeded.
    offline = false;
    await runtime.pollOnce();
    assert.equal(reports.length, 1);
    assert.equal(reports[0].ok, true);
    assert.equal(reports[0].receipt.sha256, pdfHash);
  } finally {
    await fs.rm(tmpRoot, { recursive: true, force: true });
  }
});
