import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import {
  HelperClient,
  InMemoryKeychain,
  KEYCHAIN_ACCOUNTS,
  KEYCHAIN_SERVICE,
  MacKeychain,
  clearHelperCredentials,
  loadHelperCredentials,
} from '../src/helper/index.js';

/** Spins up a tiny local HTTP server simulating the NamBox /api/v1/helper/* endpoints. */
async function startFakeHelperServer() {
  const validPairingCodes = new Set(['pair-code-synthetic-1', 'pair-code-synthetic-2']);
  const validDeviceTokens = new Map();
  let validCfId = 'cf-client-id-synthetic';
  let validCfSecret = 'cf-client-secret-synthetic';
  let tokenCounter = 0;

  /** @type {Array<{ id: string, action_type: string, params: Record<string, unknown>, state: string, claimedBy: string | null, receipt: any, error: string | null }>} */
  const jobs = [];

  const readJson = (req) => new Promise((resolve, reject) => {
    let raw = '';
    req.on('data', (chunk) => { raw += chunk; });
    req.on('end', () => {
      try { resolve(raw ? JSON.parse(raw) : {}); } catch (err) { reject(err); }
    });
    req.on('error', reject);
  });

  const server = http.createServer(async (req, res) => {
    const json = (status, body) => {
      res.writeHead(status, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(body));
    };

    const cfId = req.headers['cf-access-client-id'];
    const cfSecret = req.headers['cf-access-client-secret'];
    if (cfId !== validCfId || cfSecret !== validCfSecret) {
      return json(401, { code: 'unauthenticated', message: 'Cloudflare Access service token rejected' });
    }

    const body = await readJson(req);

    if (req.method === 'POST' && req.url === '/api/v1/helper/pair') {
      if (!validPairingCodes.has(body.code)) {
        return json(401, { code: 'invalid_pairing_code', message: 'Invalid or expired pairing code' });
      }
      validPairingCodes.delete(body.code);
      tokenCounter += 1;
      const deviceId = `device-${tokenCounter}`;
      const deviceToken = `helper-token-${tokenCounter}-synthetic`;
      validDeviceTokens.set(deviceToken, { id: deviceId, name: body.device_name ?? 'Mac helper' });
      return json(200, {
        device: { id: deviceId, name: body.device_name ?? 'Mac helper', paired_at: new Date().toISOString(), last_seen_at: null, revoked_at: null },
        device_token: deviceToken,
      });
    }

    const auth = req.headers.authorization ?? '';
    const match = /^Bearer\s+(\S+)$/.exec(auth);
    const device = match ? validDeviceTokens.get(match[1]) : null;
    if (!device) {
      return json(401, { code: 'unauthenticated', message: 'Unpaired or revoked helper' });
    }

    if (req.method === 'POST' && req.url === '/api/v1/helper/jobs/claim') {
      const next = jobs.find((j) => j.state === 'queued');
      if (!next) return json(200, { job: null });
      next.state = 'claimed';
      next.claimedBy = device.id;
      return json(200, { job: { id: next.id, action_type: next.action_type, params: next.params } });
    }

    const resultMatch = /^\/api\/v1\/helper\/jobs\/([^/]+)\/result$/.exec(req.url ?? '');
    if (req.method === 'POST' && resultMatch) {
      const job = jobs.find((j) => j.id === resultMatch[1] && j.claimedBy === device.id && j.state === 'claimed');
      if (!job) return json(409, { code: 'job_not_claimed', message: 'Job not claimed by this helper' });
      job.state = body.ok ? 'succeeded' : 'failed';
      job.receipt = body.receipt ?? null;
      job.error = body.error ?? null;
      return json(200, { job });
    }

    return json(404, { code: 'not_found', message: 'No such endpoint' });
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  const baseUrl = `http://127.0.0.1:${addr.port}`;

  return {
    baseUrl,
    jobs,
    revokeDeviceToken(token) { validDeviceTokens.delete(token); },
    rotateCfToken() { validCfSecret = 'cf-client-secret-rotated'; },
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

test('MacKeychain invokes /usr/bin/security via -i stdin hex so secrets never appear in argv or error messages', async () => {
  const calls = [];
  const fakeStore = new Map();
  const kc = new MacKeychain({
    execFile: async (file, args, stdinText) => {
      calls.push({ file, args, stdinText });
      if (args[0] === '-i' && typeof stdinText === 'string' && stdinText.startsWith('add-generic-password')) {
        const acctMatch = /-a\s+"([^"]+)"/.exec(stdinText);
        const hexMatch = /-X\s+([0-9a-f]+)/i.exec(stdinText);
        fakeStore.set(acctMatch[1], Buffer.from(hexMatch[1], 'hex').toString('utf8'));
        return { stdout: '', stderr: '' };
      }
      if (args[0] === 'find-generic-password') {
        const val = fakeStore.get(args[args.indexOf('-a') + 1]);
        if (val === undefined) {
          const err = new Error('not found');
          err.code = 44;
          throw err;
        }
        return { stdout: `${val}\n`, stderr: '' };
      }
      if (args[0] === 'delete-generic-password') {
        fakeStore.delete(args[args.indexOf('-a') + 1]);
        return { stdout: '', stderr: '' };
      }
      throw new Error(`unexpected args: ${args.join(' ')}`);
    },
  });

  assert.equal(await kc.get(KEYCHAIN_ACCOUNTS.deviceToken), null);
  await kc.set(KEYCHAIN_ACCOUNTS.deviceToken, 'tok-synthetic-abc');
  assert.equal(await kc.get(KEYCHAIN_ACCOUNTS.deviceToken), 'tok-synthetic-abc');
  await kc.delete(KEYCHAIN_ACCOUNTS.deviceToken);
  assert.equal(await kc.get(KEYCHAIN_ACCOUNTS.deviceToken), null);

  // Verify absolute binary path and that the secret never appeared in argv
  assert.equal(calls[1].file, '/usr/bin/security');
  assert.deepEqual(calls[1].args, ['-i']);
  assert.equal(calls[1].args.join(' ').includes('tok-synthetic-abc'), false);
  assert.ok(calls[1].stdinText.includes(KEYCHAIN_SERVICE));

  // Verify errors thrown by security are sanitized and never leak secret text
  const failingKc = new MacKeychain({
    execFile: async () => {
      const err = new Error('Command failed: /usr/bin/security -w TOP_SECRET_TOKEN_XYZ');
      err.code = 36;
      throw err;
    },
  });
  await assert.rejects(
    () => failingKc.set(KEYCHAIN_ACCOUNTS.deviceToken, 'TOP_SECRET_TOKEN_XYZ'),
    (err) => !err.message.includes('TOP_SECRET_TOKEN_XYZ'),
  );

  // HelperClient constructor validates pollIntervalMs and handler
  assert.throws(() => new HelperClient({
    serverUrl: 'http://127.0.0.1:3000',
    keychain: new InMemoryKeychain(),
    handler: async () => ({}),
    pollIntervalMs: 0,
  }), RangeError);
  assert.throws(() => new HelperClient({
    serverUrl: 'http://127.0.0.1:3000',
    keychain: new InMemoryKeychain(),
    handler: 'not-a-fn',
  }), TypeError);
});

test('unpaired helper gets nothing and never executes jobs', async () => {
  const srv = await startFakeHelperServer();
  try {
    srv.jobs.push({
      id: 'job-1',
      action_type: 'pdf.file',
      params: { path: 'Clinic/2026/sample.pdf' },
      state: 'queued',
      claimedBy: null,
      receipt: null,
      error: null,
    });

    const keychain = new InMemoryKeychain();
    let executed = 0;
    const client = new HelperClient({
      serverUrl: srv.baseUrl,
      keychain,
      handler: async () => { executed += 1; return { ok: true }; },
    });

    const res = await client.pollOnce();
    assert.equal(res.status, 'unpaired');
    assert.equal(executed, 0);
    assert.equal(srv.jobs[0].state, 'queued');
  } finally {
    await srv.close();
  }
});

test('pairing stores device token and Cloudflare Access service token in Keychain, then claims and completes jobs', async () => {
  const srv = await startFakeHelperServer();
  try {
    const keychain = new InMemoryKeychain();
    const client = new HelperClient({
      serverUrl: srv.baseUrl,
      keychain,
      handler: async (job) => ({ filed_to: job.params.path }),
    });

    const paired = await client.pair({
      pairingCode: 'pair-code-synthetic-1',
      deviceName: 'Clinic MacBook',
      cfClientId: 'cf-client-id-synthetic',
      cfClientSecret: 'cf-client-secret-synthetic',
    });
    assert.equal(paired.device.name, 'Clinic MacBook');

    const stored = await loadHelperCredentials(keychain);
    assert.ok(stored.deviceToken && stored.deviceToken.startsWith('helper-token-'));
    assert.equal(stored.cfClientId, 'cf-client-id-synthetic');
    assert.equal(stored.cfClientSecret, 'cf-client-secret-synthetic');

    assert.deepEqual(await client.pollOnce(), { status: 'idle' });

    srv.jobs.push({
      id: 'job-file-1',
      action_type: 'pdf.file',
      params: { path: 'Clinic/2026/lab-report.pdf' },
      state: 'queued',
      claimedBy: null,
      receipt: null,
      error: null,
    });

    const outcome = await client.pollOnce();
    assert.equal(outcome.status, 'processed');
    assert.equal(outcome.ok, true);
    assert.equal(srv.jobs[0].state, 'succeeded');
    assert.deepEqual(srv.jobs[0].receipt, { filed_to: 'Clinic/2026/lab-report.pdf' });

    await clearHelperCredentials(keychain);
    assert.equal((await loadHelperCredentials(keychain)).deviceToken, null);
  } finally {
    await srv.close();
  }
});

test('two concurrent helpers polling at once receive a queued job only once', async () => {
  const srv = await startFakeHelperServer();
  try {
    const kc1 = new InMemoryKeychain();
    const kc2 = new InMemoryKeychain();
    const ran = [];

    const helper1 = new HelperClient({
      serverUrl: srv.baseUrl,
      keychain: kc1,
      handler: async (job) => { ran.push(`h1:${job.id}`); return { by: 'h1' }; },
    });
    const helper2 = new HelperClient({
      serverUrl: srv.baseUrl,
      keychain: kc2,
      handler: async (job) => { ran.push(`h2:${job.id}`); return { by: 'h2' }; },
    });

    await helper1.pair({
      pairingCode: 'pair-code-synthetic-1',
      deviceName: 'Mac 1',
      cfClientId: 'cf-client-id-synthetic',
      cfClientSecret: 'cf-client-secret-synthetic',
    });
    await helper2.pair({
      pairingCode: 'pair-code-synthetic-2',
      deviceName: 'Mac 2',
      cfClientId: 'cf-client-id-synthetic',
      cfClientSecret: 'cf-client-secret-synthetic',
    });

    srv.jobs.push({
      id: 'job-race-1',
      action_type: 'file.cleanup',
      params: { count: 3 },
      state: 'queued',
      claimedBy: null,
      receipt: null,
      error: null,
    });

    const [r1, r2] = await Promise.all([helper1.pollOnce(), helper2.pollOnce()]);
    const statuses = [r1.status, r2.status].sort();
    assert.deepEqual(statuses, ['idle', 'processed']);
    assert.equal(ran.length, 1);
  } finally {
    await srv.close();
  }
});

test('revoking either the device token or Cloudflare Access service token cuts the helper off with 401', async () => {
  const srv = await startFakeHelperServer();
  try {
    const kc1 = new InMemoryKeychain();
    const helper1 = new HelperClient({
      serverUrl: srv.baseUrl,
      keychain: kc1,
      handler: async () => ({}),
    });
    await helper1.pair({
      pairingCode: 'pair-code-synthetic-1',
      deviceName: 'Mac 1',
      cfClientId: 'cf-client-id-synthetic',
      cfClientSecret: 'cf-client-secret-synthetic',
    });

    const { deviceToken } = await loadHelperCredentials(kc1);
    srv.revokeDeviceToken(deviceToken);
    const resDeviceRevoked = await helper1.pollOnce();
    assert.deepEqual(resDeviceRevoked, { status: 'unauthorized', statusCode: 401 });

    // Pair a second helper, then revoke the Cloudflare Access service token.
    const kc2 = new InMemoryKeychain();
    const helper2 = new HelperClient({
      serverUrl: srv.baseUrl,
      keychain: kc2,
      handler: async () => ({}),
    });
    await helper2.pair({
      pairingCode: 'pair-code-synthetic-2',
      deviceName: 'Mac 2',
      cfClientId: 'cf-client-id-synthetic',
      cfClientSecret: 'cf-client-secret-synthetic',
    });
    assert.deepEqual(await helper2.pollOnce(), { status: 'idle' });

    srv.rotateCfToken();
    const resCfRevoked = await helper2.pollOnce();
    assert.deepEqual(resCfRevoked, { status: 'unauthorized', statusCode: 401 });
  } finally {
    await srv.close();
  }
});
