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

test('folder clean-up validates upfront, refuses symlinks, and never silently appends .pdf', async () => {
  const rootDir = await fs.mkdtemp(path.join(os.tmpdir(), 'nambox-d5-bad-'));
  const outsideDir = await fs.mkdtemp(path.join(os.tmpdir(), 'nambox-d5-out-'));
  try {
    const dir = path.join(rootDir, 'Clinic/Statements');
    await fs.mkdir(dir, { recursive: true });
    await fs.writeFile(path.join(dir, '2025-03-31_valid.pdf'), 'keep-on-partial-error');
    await fs.writeFile(path.join(outsideDir, '2025-03-31_outside.pdf'), 'outside');
    await fs.symlink(outsideDir, path.join(rootDir, 'Clinic/LinkOut'));

    const handle = createFolderCleanupHandler({ rootDir });

    // Upfront validation: [valid, invalid] rejects AND leaves valid file untouched on disk!
    await assert.rejects(() => handle({
      id: 'job-partial',
      action_type: 'file.cleanup',
      params: {
        folder: 'Clinic/Statements',
        files: [
          { path: '2025-03-31_valid.pdf', filed_by_action_id: 'action-1' },
          { path: '../outside.pdf', filed_by_action_id: 'action-2' },
        ],
      },
    }));
    assert.equal(await fs.readFile(path.join(dir, '2025-03-31_valid.pdf'), 'utf8'), 'keep-on-partial-error');

    // Missing filed_by_action_id -> rejected
    await assert.rejects(() => handle({
      id: 'job-bad-1',
      action_type: 'file.cleanup',
      params: {
        folder: 'Clinic/Statements',
        files: [{ path: '2025-03-31_valid.pdf', filed_by_action_id: '' }],
      },
    }));

    // Symlink escape -> rejected and outside file untouched
    await assert.rejects(() => handle({
      id: 'job-symlink',
      action_type: 'file.cleanup',
      params: {
        folder: 'Clinic/LinkOut',
        files: [{ path: '2025-03-31_outside.pdf', filed_by_action_id: 'action-1' }],
      },
    }));
    assert.equal(await fs.readFile(path.join(outsideDir, '2025-03-31_outside.pdf'), 'utf8'), 'outside');

    // No silent .pdf appending: passing '2025-03-31_valid' does NOT delete '2025-03-31_valid.pdf'
    const noMutate = await handle({
      id: 'job-nomutate',
      action_type: 'file.cleanup',
      params: {
        folder: 'Clinic/Statements',
        files: [{ path: '2025-03-31_valid', filed_by_action_id: 'action-1' }],
      },
    });
    assert.deepEqual(noMutate.receipt.removed, []);
    assert.deepEqual(noMutate.receipt.missing, ['Clinic/Statements/2025-03-31_valid']);
    assert.equal(await fs.readFile(path.join(dir, '2025-03-31_valid.pdf'), 'utf8'), 'keep-on-partial-error');
  } finally {
    await fs.rm(rootDir, { recursive: true, force: true });
    await fs.rm(outsideDir, { recursive: true, force: true });
  }
});
