import { createHash, createHmac, randomBytes } from 'node:crypto';
import { inspect } from 'node:util';
import { describe, expect, it } from 'vitest';
import { Keyring } from '../secrets/keyring.js';
import { storageFromEnv } from './cli.js';
import { decryptBackup } from './crypto.js';
import { R2BackupStorage } from './index.js';
import { backupObjectKey, planRetention } from './retention.js';
import { runBackup } from './runner.js';

const TEST_ACCOUNT_ID = 'synthetic-acct-01';
const TEST_BUCKET = 'nambox-backups-test';
const TEST_KEY_ID = 'SYNTHETIC_R2_KEY_ID_001';
const TEST_SECRET = 'SYNTHETIC_R2_SECRET_ACCESS_KEY_001';
const EMPTY_SHA256 = 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855';

function sha256Hex(data: Buffer | Uint8Array | string): string {
  return createHash('sha256').update(data).digest('hex');
}

function hmac(key: Buffer | string, data: string): Buffer {
  return createHmac('sha256', key).update(data, 'utf8').digest();
}

function escapeXml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

/** Independently verifies an incoming AWS SigV4 Authorization header against the raw request. */
function verifySigV4Request(
  urlString: string,
  init: RequestInit | undefined,
  accessKeyId: string,
  secretAccessKey: string,
): void {
  const url = new URL(urlString);
  const method = (init?.method ?? 'GET').toUpperCase();
  const headers = new Headers(init?.headers);
  const authHeader = headers.get('authorization');
  expect(authHeader).toBeTruthy();

  const match =
    /^AWS4-HMAC-SHA256 Credential=([^/]+)\/(\d{8}\/auto\/s3\/aws4_request), SignedHeaders=([^,]+), Signature=([0-9a-f]{64})$/.exec(
      authHeader ?? '',
    );
  expect(match).not.toBeNull();
  const [, credKey, scope, signedHeadersList, providedSig] = match!;
  expect(credKey).toBe(accessKeyId);

  const amzDate = headers.get('x-amz-date');
  expect(amzDate).toMatch(/^\d{8}T\d{6}Z$/);
  const dateStamp = amzDate!.slice(0, 8);
  expect(scope).toBe(`${dateStamp}/auto/s3/aws4_request`);

  const bodyBytes = init?.body instanceof Uint8Array ? init.body : Buffer.alloc(0);
  const expectedPayloadHash = method === 'PUT' ? sha256Hex(bodyBytes) : EMPTY_SHA256;
  expect(headers.get('x-amz-content-sha256')).toBe(expectedPayloadHash);

  const signedHeaderNames = signedHeadersList!.split(';');
  expect(signedHeaderNames).toContain('host');
  expect(signedHeaderNames).toContain('x-amz-date');
  expect(signedHeaderNames).toContain('x-amz-content-sha256');

  const canonicalHeaders = signedHeaderNames
    .map((name) => {
      const value = name === 'host' ? (headers.get('host') ?? url.host.toLowerCase()) : (headers.get(name) ?? '');
      return `${name}:${value.trim().replace(/\s+/g, ' ')}\n`;
    })
    .join('');

  // R2BackupStorage canonicalizes and encodes query string in sorted order already.
  const rawQuery = url.search.startsWith('?') ? url.search.slice(1) : '';
  const canonicalRequest = [
    method,
    url.pathname,
    rawQuery,
    canonicalHeaders,
    signedHeadersList!,
    expectedPayloadHash,
  ].join('\n');

  const stringToSign = ['AWS4-HMAC-SHA256', amzDate!, scope!, sha256Hex(canonicalRequest)].join('\n');
  const kDate = hmac(`AWS4${secretAccessKey}`, dateStamp);
  const kRegion = hmac(kDate, 'auto');
  const kService = hmac(kRegion, 's3');
  const kSigning = hmac(kService, 'aws4_request');
  const expectedSig = createHmac('sha256', kSigning).update(stringToSign, 'utf8').digest('hex');

  expect(providedSig).toBe(expectedSig);
}

interface StoredItem {
  data: Buffer;
  lastModified: Date;
}

function createFakeR2Fetch(options: {
  bucketPathPrefix?: string;
  now?: () => Date;
  maxKeysPerPage?: number;
  verifySig?: boolean;
}) {
  const objects = new Map<string, StoredItem>();
  const requests: { method: string; url: string }[] = [];
  const bucketPrefix = options.bucketPathPrefix ?? `/${TEST_BUCKET}`;
  const getTime = options.now ?? (() => new Date('2026-12-17T06:00:00Z'));

  const fakeFetch: typeof globalThis.fetch = async (input, init) => {
    const urlStr = typeof input === 'string' ? input : input.toString();
    const method = (init?.method ?? 'GET').toUpperCase();
    requests.push({ method, url: urlStr });

    if (options.verifySig ?? true) {
      verifySigV4Request(urlStr, init, TEST_KEY_ID, TEST_SECRET);
    }

    const url = new URL(urlStr);
    if (method === 'GET' && url.pathname === bucketPrefix && url.searchParams.get('list-type') === '2') {
      const prefix = url.searchParams.get('prefix') ?? '';
      const tokenRaw = url.searchParams.get('continuation-token');
      const offset = tokenRaw ? Number.parseInt(tokenRaw, 10) : 0;
      const limit = options.maxKeysPerPage ?? 1000;

      const matched = [...objects.entries()]
        .filter(([k]) => !prefix || k.startsWith(prefix))
        .sort(([a], [b]) => a.localeCompare(b));
      const slice = matched.slice(offset, offset + limit);
      const isTruncated = offset + limit < matched.length;
      const nextToken = isTruncated ? String(offset + limit) : '';

      const contentsXml = slice
        .map(
          ([key, item]) =>
            `<Contents><Key>${escapeXml(key)}</Key><LastModified>${item.lastModified.toISOString()}</LastModified><Size>${item.data.byteLength}</Size></Contents>`,
        )
        .join('');

      const xml =
        `<?xml version="1.0" encoding="UTF-8"?>` +
        `<ListBucketResult>` +
        `<IsTruncated>${isTruncated ? 'true' : 'false'}</IsTruncated>` +
        (isTruncated ? `<NextContinuationToken>${escapeXml(nextToken)}</NextContinuationToken>` : '') +
        contentsXml +
        `</ListBucketResult>`;

      return new Response(xml, { status: 200, headers: { 'content-type': 'application/xml' } });
    }

    const objectPrefix = `${bucketPrefix}/`;
    if (!url.pathname.startsWith(objectPrefix)) {
      return new Response('NoSuchBucket', { status: 404 });
    }
    const rawKey = decodeURIComponent(url.pathname.slice(objectPrefix.length));

    if (method === 'PUT') {
      const body = init?.body instanceof Uint8Array ? Buffer.from(init.body) : Buffer.alloc(0);
      objects.set(rawKey, { data: body, lastModified: getTime() });
      return new Response(null, { status: 200 });
    }

    if (method === 'GET') {
      const found = objects.get(rawKey);
      if (!found) return new Response('<Error><Code>NoSuchKey</Code></Error>', { status: 404 });
      return new Response(new Uint8Array(found.data), { status: 200 });
    }

    if (method === 'DELETE') {
      objects.delete(rawKey);
      return new Response(null, { status: 204 });
    }

    return new Response('MethodNotAllowed', { status: 405 });
  };

  return { fetch: fakeFetch, objects, requests };
}

describe('R2BackupStorage (F3 Cloudflare R2 adapter)', () => {
  it('signs requests with AWS SigV4 (auto/s3) and round-trips put, get, delete, and 404', async () => {
    const fixedNow = new Date('2026-12-17T06:00:00.000Z');
    const mock = createFakeR2Fetch({ now: () => fixedNow });
    let headerChecked = false;

    const wrappingFetch: typeof globalThis.fetch = async (input, init) => {
      const headers = new Headers(init?.headers);
      if (init?.method === 'PUT') {
        expect(headers.get('content-type')).toBe('application/octet-stream');
        expect(headers.get('host')).toBe(`${TEST_ACCOUNT_ID}.r2.cloudflarestorage.com`);
        headerChecked = true;
      }
      return mock.fetch(input, init);
    };

    const storage = new R2BackupStorage({
      accountId: TEST_ACCOUNT_ID,
      bucketName: TEST_BUCKET,
      accessKeyId: TEST_KEY_ID,
      secretAccessKey: TEST_SECRET,
      fetch: wrappingFetch,
      now: () => fixedNow,
    });

    const key = 'nightly/nambox-2026-12-17T06-00-00Z.pgdump.enc';
    const payload = Buffer.from('synthetic-encrypted-backup-payload', 'utf8');

    await storage.put(key, payload);
    expect(headerChecked).toBe(true);
    expect(mock.requests[0]?.url).toBe(`https://${TEST_ACCOUNT_ID}.r2.cloudflarestorage.com/${TEST_BUCKET}/${key}`);

    const fetched = await storage.get(key);
    expect(fetched.equals(payload)).toBe(true);

    await storage.delete(key);
    await expect(storage.get(key)).rejects.toThrow(/404/);
  });

  it('supports custom endpoints with base paths and signs canonical URI accurately', async () => {
    const fixedNow = new Date('2026-12-17T08:15:30.000Z');
    const mock = createFakeR2Fetch({
      bucketPathPrefix: `/edge-s3/${TEST_BUCKET}`,
      now: () => fixedNow,
    });

    const storage = new R2BackupStorage({
      accountId: TEST_ACCOUNT_ID,
      bucketName: TEST_BUCKET,
      accessKeyId: TEST_KEY_ID,
      secretAccessKey: TEST_SECRET,
      endpoint: 'http://127.0.0.1:9000/edge-s3/',
      fetch: mock.fetch,
      now: () => fixedNow,
    });

    const key = 'weekly/nambox-2026-12-17T08-15-30Z.pgdump.enc';
    await storage.put(key, Buffer.from('weekly-bytes'));
    const got = await storage.get(key);
    expect(got.toString('utf8')).toBe('weekly-bytes');
    expect(mock.requests[0]?.url).toBe(`http://127.0.0.1:9000/edge-s3/${TEST_BUCKET}/${key}`);
  });

  it('surfaces HTTP errors on put, get, delete, and list', async () => {
    const errorFetch = (status: number, body: string): typeof globalThis.fetch =>
      async () => new Response(body, { status });

    const makeStorage = (fetchFn: typeof globalThis.fetch) =>
      new R2BackupStorage({
        accountId: TEST_ACCOUNT_ID,
        bucketName: TEST_BUCKET,
        accessKeyId: TEST_KEY_ID,
        secretAccessKey: TEST_SECRET,
        fetch: fetchFn,
      });

    const key = 'nightly/nambox-2026-12-17T00-00-00Z.pgdump.enc';
    await expect(makeStorage(errorFetch(500, 'InternalError')).put(key, Buffer.from('x'))).rejects.toThrow(/HTTP 500/);
    await expect(makeStorage(errorFetch(403, 'AccessDenied')).get(key)).rejects.toThrow(/HTTP 403/);
    await expect(makeStorage(errorFetch(503, 'SlowDown')).delete(key)).rejects.toThrow(/HTTP 503/);
    await expect(makeStorage(errorFetch(502, 'BadGateway')).list()).rejects.toThrow(/HTTP 502/);
  });

  it('handles multi-page list pagination, prefix normalization/stripping, and XML entity unescaping', async () => {
    let pageCalls = 0;
    const seenUrls: string[] = [];
    const customFetch: typeof globalThis.fetch = async (input, init) => {
      const urlStr = typeof input === 'string' ? input : input.toString();
      seenUrls.push(urlStr);
      verifySigV4Request(urlStr, init, TEST_KEY_ID, TEST_SECRET);
      pageCalls += 1;

      if (pageCalls === 1) {
        return new Response(
          `<?xml version="1.0" encoding="UTF-8"?>
          <ListBucketResult>
            <IsTruncated>true</IsTruncated>
            <NextContinuationToken>tok&amp;page2&lt;v1&gt;</NextContinuationToken>
            <Contents><Key>env-a/nambox/nightly/</Key><LastModified>2026-12-17T01:00:00Z</LastModified><Size>0</Size></Contents>
            <Contents><Key>other-tenant/nightly/skip.pgdump.enc</Key><LastModified>2026-12-17T01:00:00Z</LastModified><Size>42</Size></Contents>
            <Contents><Key>env-a/nambox/nightly/first.pgdump.enc</Key><LastModified>2026-12-17T01:00:00Z</LastModified><Size>128</Size></Contents>
          </ListBucketResult>`,
          { status: 200 },
        );
      }

      const url = new URL(urlStr);
      expect(url.searchParams.get('continuation-token')).toBe('tok&page2<v1>');
      return new Response(
        `<?xml version="1.0" encoding="UTF-8"?>
        <ListBucketResult>
          <IsTruncated>false</IsTruncated>
          <Contents><Key>env-a/nambox/nightly/backup&amp;copy&#x2d;1.pgdump.enc</Key><LastModified>2026-12-17T02:00:00Z</LastModified><Size>256</Size></Contents>
        </ListBucketResult>`,
        { status: 200 },
      );
    };

    const storage = new R2BackupStorage({
      accountId: TEST_ACCOUNT_ID,
      bucketName: TEST_BUCKET,
      accessKeyId: TEST_KEY_ID,
      secretAccessKey: TEST_SECRET,
      prefix: '/env-a/nambox/',
      fetch: customFetch,
      now: () => new Date('2026-12-17T06:00:00Z'),
    });

    const items = await storage.list('nightly/');
    expect(pageCalls).toBe(2);
    expect(new URL(seenUrls[0]!).searchParams.get('prefix')).toBe('env-a/nambox/nightly/');
    expect(items).toEqual([
      {
        key: 'nightly/first.pgdump.enc',
        sizeBytes: 128,
        createdAt: new Date('2026-12-17T01:00:00.000Z'),
      },
      {
        key: 'nightly/backup&copy-1.pgdump.enc',
        sizeBytes: 256,
        createdAt: new Date('2026-12-17T02:00:00.000Z'),
      },
    ]);
  });

  it('stops infinite pagination with truncated-no-token, repeated-token, and 100-page guards', async () => {
    const makeListStorage = (fetchFn: typeof globalThis.fetch) =>
      new R2BackupStorage({
        accountId: TEST_ACCOUNT_ID,
        bucketName: TEST_BUCKET,
        accessKeyId: TEST_KEY_ID,
        secretAccessKey: TEST_SECRET,
        fetch: fetchFn,
      });

    await expect(
      makeListStorage(async () => new Response('<ListBucketResult><IsTruncated>true</IsTruncated></ListBucketResult>')).list(),
    ).rejects.toThrow(/without NextContinuationToken/);

    await expect(
      makeListStorage(
        async () =>
          new Response(
            '<ListBucketResult><IsTruncated>true</IsTruncated><NextContinuationToken>same-token</NextContinuationToken></ListBucketResult>',
          ),
      ).list(),
    ).rejects.toThrow(/repeated/);

    let count = 0;
    await expect(
      makeListStorage(async () => {
        count += 1;
        return new Response(
          `<ListBucketResult><IsTruncated>true</IsTruncated><NextContinuationToken>token-${count}</NextContinuationToken></ListBucketResult>`,
        );
      }).list(),
    ).rejects.toThrow(/maximum of 100 pages/);
    expect(count).toBe(100);
  });

  it('runs end-to-end encrypted runBackup and planRetention retention pruning over R2', async () => {
    const mock = createFakeR2Fetch({ maxKeysPerPage: 5 });
    const storage = new R2BackupStorage({
      accountId: TEST_ACCOUNT_ID,
      bucketName: TEST_BUCKET,
      accessKeyId: TEST_KEY_ID,
      secretAccessKey: TEST_SECRET,
      prefix: 'prod-arm',
      fetch: mock.fetch,
      now: () => new Date('2026-12-20T03:00:00.000Z'),
    });

    // Seed 16 prior nightly and 9 prior weekly backups before Sunday runBackup.
    for (let i = 1; i <= 16; i++) {
      const ts = new Date(Date.UTC(2026, 11, i, 2, 0, 0));
      mock.objects.set(`prod-arm/${backupObjectKey('nightly', ts)}`, {
        data: Buffer.from(`old-nightly-${i}`),
        lastModified: ts,
      });
    }
    for (let w = 1; w <= 9; w++) {
      const ts = new Date(Date.UTC(2026, 9, w, 2, 0, 0));
      mock.objects.set(`prod-arm/${backupObjectKey('weekly', ts)}`, {
        data: Buffer.from(`old-weekly-${w}`),
        lastModified: ts,
      });
    }

    const keyring = new Keyring([{ version: 1, key: randomBytes(32) }]);
    const sqlDump = Buffer.from('-- synthetic pg dump content\nSELECT 1;\n', 'utf8');

    const result = await runBackup({
      dump: async () => sqlDump,
      storage,
      keyring,
      now: new Date('2026-12-20T03:00:00.000Z'), // Sunday UTC -> writes nightly + weekly
    });

    expect(result.uploadedKeys).toEqual([
      'nightly/nambox-2026-12-20T03-00-00-000Z.pgdump.enc',
      'weekly/nambox-2026-12-20T03-00-00-000Z.pgdump.enc',
    ]);
    expect(result.deletedKeys).toHaveLength(5); // 3 excess nightly + 2 excess weekly
    expect(result.keptNightly).toBe(14);
    expect(result.keptWeekly).toBe(8);

    const remaining = await storage.list();
    expect(remaining.filter((o) => o.key.startsWith('nightly/'))).toHaveLength(14);
    expect(remaining.filter((o) => o.key.startsWith('weekly/'))).toHaveLength(8);
    expect(planRetention(remaining).delete).toEqual([]);

    const encrypted = await storage.get(result.uploadedKeys[0]!);
    const decrypted = decryptBackup(encrypted, keyring);
    expect(decrypted.equals(sqlDump)).toBe(true);
  });

  it('rejects invalid constructor options and unsafe object keys/prefixes', async () => {
    const baseOpts = {
      accountId: TEST_ACCOUNT_ID,
      bucketName: TEST_BUCKET,
      accessKeyId: TEST_KEY_ID,
      secretAccessKey: TEST_SECRET,
      fetch: async () => new Response(null, { status: 200 }),
    };

    expect(() => new R2BackupStorage({ ...baseOpts, accountId: '' })).toThrow(/accountId/);
    expect(() => new R2BackupStorage({ ...baseOpts, accountId: 'bad/account' })).toThrow(/accountId/);
    expect(() => new R2BackupStorage({ ...baseOpts, bucketName: '' })).toThrow(/bucketName/);
    expect(() => new R2BackupStorage({ ...baseOpts, bucketName: 'bad/bucket' })).toThrow(/bucketName/);
    expect(() => new R2BackupStorage({ ...baseOpts, accessKeyId: '   ' })).toThrow(/accessKeyId/);
    expect(() => new R2BackupStorage({ ...baseOpts, secretAccessKey: '' })).toThrow(/secretAccessKey/);
    expect(() => new R2BackupStorage({ ...baseOpts, prefix: '../escape' })).toThrow(/prefix/);
    expect(() => new R2BackupStorage({ ...baseOpts, prefix: '.' })).toThrow(/prefix/);
    expect(() => new R2BackupStorage({ ...baseOpts, prefix: './prod' })).toThrow(/prefix/);
    expect(() => new R2BackupStorage({ ...baseOpts, prefix: 'backups/./prod' })).toThrow(/prefix/);
    expect(() => new R2BackupStorage({ ...baseOpts, prefix: 'backups/.' })).toThrow(/prefix/);
    expect(() => new R2BackupStorage({ ...baseOpts, endpoint: 'ftp://example.test' })).toThrow(/protocol/);
    expect(() => new R2BackupStorage({ ...baseOpts, endpoint: 'http://r2.example.test' })).toThrow(/protocol/);
    expect(() => new R2BackupStorage({ ...baseOpts, endpoint: 'http://127.0.0.1:9000' })).not.toThrow();
    expect(() => new R2BackupStorage({ ...baseOpts, endpoint: 'http://localhost:9000' })).not.toThrow();
    expect(() => new R2BackupStorage({ ...baseOpts, endpoint: 'https://user:pass@example.test' })).toThrow(/credentials/);
    expect(() => new R2BackupStorage({ ...baseOpts, endpoint: 'https://example.test?foo=bar' })).toThrow(/query/);
    expect(() => new R2BackupStorage({ ...baseOpts, timeoutMs: 0 })).toThrow(/timeoutMs/);
    expect(() => new R2BackupStorage({ ...baseOpts, timeoutMs: 1.5 })).toThrow(/timeoutMs/);
    expect(() => new R2BackupStorage({ ...baseOpts, timeoutMs: 2_147_483_648 })).toThrow(/timeoutMs/);

    const storage = new R2BackupStorage(baseOpts);
    await expect(storage.put('../evil.pgdump.enc', Buffer.from('x'))).rejects.toThrow(/unsafe backup object key/);
    await expect(storage.get('arbitrary/file.pgdump.enc')).rejects.toThrow(/unsafe backup object key/);
    await expect(storage.delete('nightly/bad.sql')).rejects.toThrow(/unsafe backup object key/);
    await expect(storage.list('../nightly/')).rejects.toThrow(/invalid backup list prefix/);
    await expect(storage.list('nightly/./2026')).rejects.toThrow(/invalid backup list prefix/);
    await expect(storage.list('/leading')).rejects.toThrow(/invalid backup list prefix/);

    // Signed R2 mutations must never silently accept a 3xx redirect
    const redirectStorage = new R2BackupStorage({
      ...baseOpts,
      fetch: async (_url, init) => {
        expect(init?.redirect).toBe('manual');
        return new Response(null, { status: 302, headers: { location: 'https://example.test/other' } });
      },
    });
    await expect(redirectStorage.put('nightly/2026-12-17.pgdump.enc', Buffer.from('x'))).rejects.toThrow(/redirect/i);
    await expect(redirectStorage.delete('nightly/2026-12-17.pgdump.enc')).rejects.toThrow(/redirect/i);
  });

  it('redacts R2 credentials in JSON.stringify, String, util.inspect, and thrown errors', async () => {
    const secretFetch: typeof globalThis.fetch = async (_input, init) => {
      const auth = new Headers(init?.headers).get('authorization') ?? '';
      return new Response(
        `echo key=${TEST_KEY_ID} secret=${TEST_SECRET} auth=${auth}`,
        { status: 403 },
      );
    };

    const storage = new R2BackupStorage({
      accountId: TEST_ACCOUNT_ID,
      bucketName: TEST_BUCKET,
      accessKeyId: TEST_KEY_ID,
      secretAccessKey: TEST_SECRET,
      fetch: secretFetch,
    });

    const jsonOut = JSON.stringify(storage);
    const stringOut = String(storage);
    const inspectOut = inspect(storage, { showHidden: true, depth: 5 });

    for (const rendered of [jsonOut, stringOut, inspectOut]) {
      expect(rendered).not.toContain(TEST_KEY_ID);
      expect(rendered).not.toContain(TEST_SECRET);
    }
    expect(JSON.parse(jsonOut)).toMatchObject({
      backend: 'r2',
      accessKeyId: '[REDACTED]',
      secretAccessKey: '[REDACTED]',
    });

    let capturedMsg = '';
    try {
      await storage.get('nightly/nambox-2026-12-17T00-00-00Z.pgdump.enc');
    } catch (err) {
      capturedMsg = err instanceof Error ? err.message : String(err);
    }
    expect(capturedMsg).toContain('HTTP 403');
    expect(capturedMsg).not.toContain(TEST_KEY_ID);
    expect(capturedMsg).not.toContain(TEST_SECRET);
    expect(capturedMsg).toContain('[REDACTED]');

    const throwingFetchStorage = new R2BackupStorage({
      accountId: TEST_ACCOUNT_ID,
      bucketName: TEST_BUCKET,
      accessKeyId: TEST_KEY_ID,
      secretAccessKey: TEST_SECRET,
      fetch: async () => {
        throw new Error(`network failure while sending ${TEST_SECRET} and ${TEST_KEY_ID}`);
      },
    });
    await expect(
      throwingFetchStorage.put('nightly/nambox-2026-12-17T00-00-00Z.pgdump.enc', Buffer.from('x')),
    ).rejects.toThrow(/\[REDACTED\]/);
    await expect(
      throwingFetchStorage.put('nightly/nambox-2026-12-17T00-00-00Z.pgdump.enc', Buffer.from('x')),
    ).rejects.not.toThrow(new RegExp(TEST_SECRET));
  });

  it('constructs R2BackupStorage from storageFromEnv when NAMBOX_BACKUP_STORAGE=r2', () => {
    const validEnv: NodeJS.ProcessEnv = {
      NAMBOX_BACKUP_STORAGE: 'r2',
      NAMBOX_R2_ACCOUNT_ID: TEST_ACCOUNT_ID,
      NAMBOX_R2_BUCKET: TEST_BUCKET,
      NAMBOX_R2_ACCESS_KEY_ID: TEST_KEY_ID,
      NAMBOX_R2_SECRET_ACCESS_KEY: TEST_SECRET,
      NAMBOX_R2_PREFIX: 'prod/backups',
      NAMBOX_R2_ENDPOINT: 'https://custom-r2.example.test',
    };

    const storage = storageFromEnv(validEnv);
    expect(storage).toBeInstanceOf(R2BackupStorage);
    expect((storage as R2BackupStorage).toJSON()).toEqual({
      backend: 'r2',
      accountId: TEST_ACCOUNT_ID,
      bucketName: TEST_BUCKET,
      prefix: 'prod/backups',
      endpoint: 'https://custom-r2.example.test',
      accessKeyId: '[REDACTED]',
      secretAccessKey: '[REDACTED]',
    });

    for (const missingKey of [
      'NAMBOX_R2_ACCOUNT_ID',
      'NAMBOX_R2_BUCKET',
      'NAMBOX_R2_ACCESS_KEY_ID',
      'NAMBOX_R2_SECRET_ACCESS_KEY',
    ] as const) {
      const broken = { ...validEnv };
      delete broken[missingKey];
      expect(() => storageFromEnv(broken)).toThrow(new RegExp(missingKey));
    }
  });
});
