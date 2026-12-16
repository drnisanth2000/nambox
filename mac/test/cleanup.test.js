import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createFolderCleanupHandler } from '../src/helper/index.js';

test('folder clean-up removes only explicitly approved NamBox-filed files and leaves untouched files alone', async () => {
  const rootDir = await fs.mkdtemp(path.join(os.tmpdir(), 'nambox-d5-'));
  try {
    const dir = path.join(rootDir, 'Clinic/Statements');
    await fs.mkdir(dir, { recursive: true });
    await fs.writeFile(path.join(dir, '2025-03-31_old.pdf'), 'old');
    await fs.writeFile(path.join(dir, '2025-04-01_keep.pdf'), 'keep');
    await fs.writeFile(path.join(dir, '2021-01-01_owner_manual.pdf'), 'manual');

    const handle = createFolderCleanupHandler({ rootDir });
    const res = await handle({
      id: 'job-cleanup-1',
      action_type: 'file.cleanup',
      params: {
        folder: 'Clinic/Statements',
        files: [{ path: '2025-03-31_old.pdf', filed_by_action_id: 'action-1' }],
      },
    });

    assert.equal(res.ok, true);
    assert.deepEqual(res.receipt.removed, ['Clinic/Statements/2025-03-31_old.pdf']);

    const remaining = (await fs.readdir(dir)).sort();
    assert.deepEqual(remaining, ['2021-01-01_owner_manual.pdf', '2025-04-01_keep.pdf']);
  } finally {
    await fs.rm(rootDir, { recursive: true, force: true });
  }
});

test('folder clean-up refuses entries missing filed_by_action_id or traversal paths', async () => {
  const rootDir = await fs.mkdtemp(path.join(os.tmpdir(), 'nambox-d5-bad-'));
  try {
    const handle = createFolderCleanupHandler({ rootDir });
    await assert.rejects(() => handle({
      id: 'job-bad-1',
      action_type: 'file.cleanup',
      params: {
        folder: 'Clinic/Statements',
        files: [{ path: '2025-03-31_old.pdf', filed_by_action_id: '' }],
      },
    }));
    await assert.rejects(() => handle({
      id: 'job-bad-2',
      action_type: 'file.cleanup',
      params: {
        folder: 'Clinic/Statements',
        files: [{ path: '../outside.pdf', filed_by_action_id: 'action-1' }],
      },
    }));
  } finally {
    await fs.rm(rootDir, { recursive: true, force: true });
  }
});
