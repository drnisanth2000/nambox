import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { isMainWindowSender, pickSafeFilingFolder } from '../src/folderPicker.js';

test('isMainWindowSender allows only mainWindow top frame on appUrl origin', () => {
  const mainFrame = { url: 'https://nambox.example.test/settings' };
  const webContents = { mainFrame };
  const mainWindow = { webContents, isDestroyed: () => false };
  const appUrl = new URL('https://nambox.example.test');

  assert.equal(isMainWindowSender({ sender: webContents, senderFrame: mainFrame }, mainWindow, appUrl), true);
  assert.equal(
    isMainWindowSender({ sender: webContents, senderFrame: { url: 'https://nambox.example.test/settings' } }, mainWindow, appUrl),
    false,
  );
  assert.equal(
    isMainWindowSender({ sender: webContents, senderFrame: { url: 'https://evil.example.test/' } }, mainWindow, appUrl),
    false,
  );
  assert.equal(
    isMainWindowSender({ sender: {}, senderFrame: mainFrame }, mainWindow, appUrl),
    false,
  );
});

test('pickSafeFilingFolder validates sender, handles cancel, allows safe folder, and blocks Downloads/Desktop and symlinks', async () => {
  const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'nambox-picker-'));
  try {
    const safeDir = path.join(tmpRoot, 'NamBoxFiles');
    const downloadsDir = path.join(tmpRoot, 'Downloads');
    const desktopDir = path.join(tmpRoot, 'Desktop');
    const symlinkToDownloads = path.join(tmpRoot, 'SafeAlias');
    await fs.mkdir(safeDir, { recursive: true });
    await fs.mkdir(downloadsDir, { recursive: true });
    await fs.mkdir(desktopDir, { recursive: true });
    await fs.symlink(downloadsDir, symlinkToDownloads);

    // Rejects unauthorized IPC sender before invoking dialog.
    let called = false;
    await assert.rejects(
      () => pickSafeFilingFolder({
        isValidSender: () => false,
        openDialog: async () => { called = true; return { canceled: false, filePaths: [safeDir] }; },
      }),
      /Unauthorized/,
    );
    assert.equal(called, false);

    // Cancel returns clean canceled payload.
    const cancelled = await pickSafeFilingFolder({
      isValidSender: () => true,
      openDialog: async () => ({ canceled: true, filePaths: [] }),
    });
    assert.deepEqual(cancelled, { canceled: true, folder: null });

    // Safe folder succeeds and returns resolved realpath.
    const picked = await pickSafeFilingFolder({
      isValidSender: () => true,
      openDialog: async () => ({ canceled: false, filePaths: [safeDir] }),
    });
    assert.equal(picked.canceled, false);
    assert.equal(picked.folder, await fs.realpath(safeDir));

    // Downloads, Desktop, and symlink pointing into Downloads are rejected.
    for (const forbidden of [downloadsDir, desktopDir, symlinkToDownloads]) {
      await assert.rejects(
        () => pickSafeFilingFolder({
          isValidSender: () => true,
          openDialog: async () => ({ canceled: false, filePaths: [forbidden] }),
        }),
        /Downloads or Desktop/,
      );
    }
  } finally {
    await fs.rm(tmpRoot, { recursive: true, force: true });
  }
});
