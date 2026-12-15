// A3 acceptance: the shared contract suite, run against the server (web runs it against the stand-in).
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ApiError } from '../../../web/src/api/errors.js';
import { actionWritesSuite } from '../../../web/src/api/contract-suite/action-writes.js';
import { batchAuditSuite } from '../../../web/src/api/contract-suite/batch-audit.js';
import { builderRulesSuite } from '../../../web/src/api/contract-suite/builder-rules.js';
import { contentWritesSuite } from '../../../web/src/api/contract-suite/content-writes.js';
import { messagesSuite } from '../../../web/src/api/contract-suite/messages.js';
import { pagingSuite } from '../../../web/src/api/contract-suite/paging.js';
import { readsSuite } from '../../../web/src/api/contract-suite/reads.js';
import type { MakeHarness } from '../../../web/src/api/contract-suite/harness.js';
import { startTestDatabase, type TestDatabase } from '../db/testDatabase.js';
import { serverHarness } from './serverHarness.js';

let db: TestDatabase | undefined;
beforeAll(async () => {
  db = await startTestDatabase();
}, 180_000);
afterAll(async () => {
  await db?.stop();
});

const make: MakeHarness = (opts) => serverHarness(db!)(opts);

readsSuite(make);
pagingSuite(make);
contentWritesSuite(make);
builderRulesSuite(make);
batchAuditSuite(make);
actionWritesSuite(make);
messagesSuite(make);

describe('server only (A3)', () => {
  it('two edits of one record at the same time: one wins, the other is record_moved, never a deadlock', async () => {
    const h = await make();
    const rec = await h.api.getRecord(h.id('matter-1'));
    const edit = (stage: string, key: string) =>
      h.api.editRecord(rec.id, rec.current.id, rec.current.content_hash, { set: { stage } }, key);
    const results = await Promise.allSettled([edit('sent', 'race-1'), edit('signed', 'race-2')]);
    const won = results.filter((r) => r.status === 'fulfilled');
    const lost = results.filter((r): r is PromiseRejectedResult => r.status === 'rejected');
    expect(won).toHaveLength(1);
    expect(lost).toHaveLength(1);
    expect(lost[0]!.reason).toBeInstanceOf(ApiError);
    expect((lost[0]!.reason as ApiError).code).toBe('record_moved');
    expect((await h.api.getRecord(rec.id)).current.seq).toBe(rec.current.seq + 1);
  });
});
