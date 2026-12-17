import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import {
  assertLocalAgentUrl,
  countNewDownloadsPdfs,
  createAgentHandoffHandler,
} from '../src/helper/index.js';

test('agent hand-off starts the fake local Agent page if needed, opens it with the PDF, and keeps local paths out of receipt', async () => {
  const rootDir = await fs.mkdtemp(path.join(os.tmpdir(), 'nambox-d6-'));
  let agentServer = null;

  try {
    const relPdf = 'Clinic/Statements/2026-11-30_bank_statement.pdf';
    const fullPdf = path.join(rootDir, relPdf);
    await fs.mkdir(path.dirname(fullPdf), { recursive: true });
    await fs.writeFile(fullPdf, '%PDF-1.4\nsynthetic statement\n%%EOF');

    const probe = http.createServer();
    await new Promise((resolve) => probe.listen(0, '127.0.0.1', resolve));
    const port = probe.address().port;
    await new Promise((resolve) => probe.close(resolve));

    let startCalls = 0;
    const openedUrls = [];

    const handle = createAgentHandoffHandler({
      agentUrl: `http://127.0.0.1:${port}`,
      rootDir,
      resolveFiledPath: async (id) => (id === 'action-filed-1' ? relPdf : null),
      startAgent: async () => {
        startCalls += 1;
        agentServer = http.createServer((req, res) => {
          if (req.url === '/health') {
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ ok: true }));
            return;
          }
          res.writeHead(200, { 'Content-Type': 'text/html' });
          res.end('<html><body>Fake Agent Page</body></html>');
        });
        await new Promise((resolve) => agentServer.listen(port, '127.0.0.1', resolve));
      },
      openBrowser: async (url) => { openedUrls.push(url); },
    });

    const r1 = await handle({
      id: 'job-handoff-1',
      action_type: 'agent.handoff',
      params: { filed_action_id: 'action-filed-1', document: 'bank_statement' },
    });
    assert.equal(r1.ok, true);
    assert.equal(r1.receipt.started_agent, true);
    assert.equal(r1.receipt.agent_origin, `http://127.0.0.1:${port}`);
    // Receipt must never leak absolute local filesystem paths
    assert.equal(JSON.stringify(r1.receipt).includes(rootDir), false);
    assert.equal(startCalls, 1);
    assert.equal(openedUrls.length, 1);

    const parsedUrl = new URL(openedUrls[0]);
    assert.equal(parsedUrl.origin, `http://127.0.0.1:${port}`);
    assert.equal(parsedUrl.searchParams.get('document'), 'bank_statement');
    assert.equal(parsedUrl.searchParams.get('pdf'), await fs.realpath(fullPdf));

    const r2 = await handle({
      id: 'job-handoff-2',
      action_type: 'agent.handoff',
      params: { filed_action_id: 'action-filed-1', document: 'invoice' },
    });
    assert.equal(r2.ok, true);
    assert.equal(r2.receipt.started_agent, false);
    assert.equal(startCalls, 1);
    assert.equal(openedUrls.length, 2);
  } finally {
    if (agentServer) {
      await new Promise((resolve) => agentServer.close(resolve));
    }
    await fs.rm(rootDir, { recursive: true, force: true });
  }
});

test('agent hand-off refuses non-localhost URLs, SSRF healthPath, invalid timeouts, symlinks, and non-PDFs', async () => {
  assert.throws(() => assertLocalAgentUrl('https://evil.example.test'));
  assert.throws(() => assertLocalAgentUrl('http://192.168.1.50:3000'));
  assert.equal(assertLocalAgentUrl('http://127.0.0.1:4123').hostname, '127.0.0.1');

  const rootDir = await fs.mkdtemp(path.join(os.tmpdir(), 'nambox-d6-sec-'));
  const outsideDir = await fs.mkdtemp(path.join(os.tmpdir(), 'nambox-d6-out-'));
  try {
    const baseOpts = {
      agentUrl: 'http://127.0.0.1:4123',
      rootDir,
      resolveFiledPath: async () => null,
      startAgent: async () => {},
      openBrowser: async () => {},
    };

    // SSRF healthPath and invalid timeout options rejected at construction time
    assert.throws(() => createAgentHandoffHandler({ ...baseOpts, healthPath: 'https://evil.example.test/health' }));
    assert.throws(() => createAgentHandoffHandler({ ...baseOpts, healthPath: '//169.254.169.254/latest' }));
    assert.throws(() => createAgentHandoffHandler({ ...baseOpts, pollTimeoutMs: -1 }), RangeError);
    assert.throws(() => createAgentHandoffHandler({ ...baseOpts, pollTimeoutMs: Infinity }), RangeError);
    assert.throws(() => createAgentHandoffHandler({ ...baseOpts, pollStepMs: 0 }), RangeError);

    // Symlink to outside PDF, directory, and non-PDF file all rejected
    const outsidePdf = path.join(outsideDir, 'secret.pdf');
    await fs.writeFile(outsidePdf, '%PDF-1.4\noutside\n%%EOF');
    await fs.mkdir(path.join(rootDir, 'Clinic'), { recursive: true });
    await fs.symlink(outsidePdf, path.join(rootDir, 'Clinic/escape.pdf'));
    await fs.writeFile(path.join(rootDir, 'Clinic/notes.txt'), 'not a pdf');

    for (const target of ['Clinic/escape.pdf', 'Clinic', 'Clinic/notes.txt']) {
      const handle = createAgentHandoffHandler({
        ...baseOpts,
        resolveFiledPath: async () => target,
      });
      await assert.rejects(() => handle({
        id: 'job-bad-target',
        action_type: 'agent.handoff',
        params: { filed_action_id: 'act-1', document: 'invoice' },
      }));
    }
  } finally {
    await fs.rm(rootDir, { recursive: true, force: true });
    await fs.rm(outsideDir, { recursive: true, force: true });
  }
});

test('Downloads PDF counter counts new weekly PDFs, tolerates transient ENOENT, never leaks filenames, and never opens or moves files', async () => {
  const downloadsDir = await fs.mkdtemp(path.join(os.tmpdir(), 'nambox-d6-dl-'));
  try {
    const now = new Date('2026-12-16T12:00:00Z');
    const twoDaysAgo = new Date(now.getTime() - 2 * 24 * 60 * 60 * 1000);
    const twentyDaysAgo = new Date(now.getTime() - 20 * 24 * 60 * 60 * 1000);

    const p1 = path.join(downloadsDir, 'new-statement.pdf');
    const p2 = path.join(downloadsDir, 'NEW-INVOICE.PDF');
    const pOld = path.join(downloadsDir, 'old-report.pdf');
    const pNonPdf = path.join(downloadsDir, 'photo.png');

    await fs.writeFile(p1, 'pdf1');
    await fs.writeFile(p2, 'pdf2');
    await fs.writeFile(pOld, 'old');
    await fs.writeFile(pNonPdf, 'img');
    await fs.utimes(p1, twoDaysAgo, twoDaysAgo);
    await fs.utimes(p2, twoDaysAgo, twoDaysAgo);
    await fs.utimes(pOld, twentyDaysAgo, twentyDaysAgo);
    await fs.utimes(pNonPdf, twoDaysAgo, twoDaysAgo);

    const forbid = (name) => () => { throw new Error(`Forbidden fs.${name} called during Downloads count`); };
    const safeFs = {
      readdir: fs.readdir.bind(fs),
      lstat: fs.lstat.bind(fs),
      open: forbid('open'),
      readFile: forbid('readFile'),
      rename: forbid('rename'),
      unlink: forbid('unlink'),
      rm: forbid('rm'),
      copyFile: forbid('copyFile'),
      writeFile: forbid('writeFile'),
    };

    const result = await countNewDownloadsPdfs({ downloadsDir, now, fsImpl: safeFs });
    assert.equal(result.count, 2);
    assert.deepEqual(Object.keys(result).sort(), ['count', 'counted_at', 'since']);

    // Transient ENOENT on one entry is skipped without aborting; unexpected error never leaks filename
    const enoentFs = {
      readdir: async () => [
        { name: 'Secret_Patient_File.pdf', isFile: () => true },
        { name: 'surviving.pdf', isFile: () => true },
      ],
      lstat: async (p) => {
        if (p.includes('Secret_Patient_File.pdf')) {
          const e = new Error("ENOENT: no such file, lstat '/tmp/Secret_Patient_File.pdf'");
          e.code = 'ENOENT';
          throw e;
        }
        return { isFile: () => true, mtimeMs: twoDaysAgo.getTime() };
      },
    };
    const partialRes = await countNewDownloadsPdfs({ downloadsDir, now, fsImpl: enoentFs });
    assert.equal(partialRes.count, 1);

    const ioErrFs = {
      readdir: async () => [{ name: 'Secret_Patient_File.pdf', isFile: () => true }],
      lstat: async () => {
        const e = new Error("EIO: i/o error, lstat '/tmp/Secret_Patient_File.pdf'");
        e.code = 'EIO';
        throw e;
      },
    };
    await assert.rejects(
      () => countNewDownloadsPdfs({ downloadsDir, now, fsImpl: ioErrFs }),
      (err) => !err.message.includes('Secret_Patient_File.pdf'),
    );
  } finally {
    await fs.rm(downloadsDir, { recursive: true, force: true });
  }
});
