import { performance } from 'node:perf_hooks';
import type { Sql } from 'postgres';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createRecord } from '../db/records.js';
import { createTenant, withTenant } from '../db/tenant.js';
import { startTestDatabase, type TestDatabase } from '../db/testDatabase.js';
import { ServerApi } from './ServerApi.js';

const TENANT = '0190f000-0000-7000-8000-00000000b34c';
const SYSTEM = { id: null, kind: 'system' as const };

let db: TestDatabase;
let appSql: Sql;
let api: ServerApi;

beforeAll(async () => {
  db = await startTestDatabase();
  appSql = db.as('nambox_app');
  await createTenant(db.as('nambox_migrate'), TENANT, 'Benchmark tenant (synthetic)');
  api = new ServerApi({
    sql: appSql,
    tenantId: TENANT,
    clock: { now: () => new Date('2026-12-19T12:00:00Z') },
  });

  // Seed 1,000 synthetic emails using batched transactions for fast test setup.
  const largeBody = 'Synthetic email message body content. '.repeat(60);
  const batchSize = 100;
  for (let start = 0; start < 1000; start += batchSize) {
    await withTenant(appSql, TENANT, async (tx) => {
      for (let i = start; i < start + batchSize; i += 1) {
        const ws = i % 3 === 0 ? ['finance'] : i % 3 === 1 ? ['clinic'] : ['personal'];
        const tags = i % 5 === 0 ? ['money'] : ['general'];
        await createRecord(tx, TENANT, {
          kind: 'mail',
          content: {
            fields: {
              subject: `Synthetic notice #${i}`,
              sender: `sender${i % 20}@example.test`,
              workspaces: ws,
              tags,
              occurred_at: new Date(Date.UTC(2026, 11, 19, 0, i % 60, 0)).toISOString(),
              record_kind: i % 5 === 0 ? 'invoice' : 'message',
            },
            body: `${largeBody} #${i}`,
            attachments: [],
            trashed: false,
          },
          actor: SYSTEM,
          source: 'import',
          action: 'mail.import',
        });
      }
    });
  }
}, 180_000);

afterAll(async () => {
  await db?.stop();
});

describe('GB2 benchmark: 1,000 synthetic emails', () => {
  it('serves slim LIMIT 50 queries from v_current_records in <50ms median without body', async () => {
    // Warm up connection pool and query planner.
    await api.queryRecordsSlim({ kinds: ['mail'], limit: 50 });
    await api.queryRecordsSlim({ kinds: ['mail'], limit: 50 });

    const samples: number[] = [];
    let lastPage: Awaited<ReturnType<ServerApi['queryRecordsSlim']>> | null = null;
    for (let i = 0; i < 11; i += 1) {
      const t0 = performance.now();
      lastPage = await api.queryRecordsSlim({ kinds: ['mail'], limit: 50 });
      samples.push(performance.now() - t0);
    }
    samples.sort((a, b) => a - b);
    const medianMs = samples[Math.floor(samples.length / 2)]!;
    console.log(`[gb2-benchmark] 1,000 synthetic emails, LIMIT 50 slim query median = ${medianMs.toFixed(2)} ms (samples: ${samples.map((s) => s.toFixed(1)).join(', ')})`);

    expect(lastPage).not.toBeNull();
    expect(lastPage!.items).toHaveLength(50);
    expect(lastPage!.next_cursor).not.toBeNull();
    for (const item of lastPage!.items) {
      expect('body' in item).toBe(false);
    }
    expect(medianMs).toBeLessThan(50);

    // Verify lazy body fetch works for the first item.
    const bodyRes = await api.getRecordBody(lastPage!.items[0]!.id);
    expect(bodyRes.body).toContain('Synthetic email message body content.');
  });
});
