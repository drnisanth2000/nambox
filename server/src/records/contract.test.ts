// A3 acceptance: the shared contract suite, run against the server (web runs it against the stand-in).
import { afterAll, beforeAll } from 'vitest';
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
