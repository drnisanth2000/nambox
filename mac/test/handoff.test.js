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

test('agent hand-off starts the fake local Agent page if needed and opens it in the browser with the PDF', async () => {
  const rootDir = await fs.mkdtemp(path.join(os.tmpdir(), 'nambox-d6-'));
  let agentServer = null;

  try {
    const relPdf = 'Clinic/Statements/2026-11-30_bank_statement.pdf';
    const fullPdf = path.join(rootDir, relPdf);
    await fs.mkdir(path.dirname(fullPdf), { recursive: true });
    await fs.writeFile(fullPdf, '%PDF-1.4\nsynthetic statement\n%%EOF');

    // Reserve an unused loopback port, then close it so the Agent page starts "stopped"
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

    // First call: Agent is stopped -> starts Agent, waits for /health, opens browser
    const r1 = await handle({
      id: 'job-handoff-1',
      action_type: 'agent.handoff',
      params: { filed_action_id: 'action-filed-1', document: 'bank_statement' },
    });
    assert.equal(r1.ok, true);
    assert.equal(r1.receipt.started_agent, true);
    assert.equal(startCalls, 1);
    assert.equal(openedUrls.length, 1);

    const parsedUrl = new URL(openedUrls[0]);
    assert.equal(parsedUrl.origin, `http://127.0.0.1:${port}`);
    assert.equal(parsedUrl.searchParams.get('document'), 'bank_statement');
    assert.equal(parsedUrl.searchParams.get('pdf'), fullPdf);

    // Second call: Agent is already running -> does NOT restart, opens browser directly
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

test('agent hand-off refuses non-localhost URLs', () => {
  assert.throws(() => assertLocalAgentUrl('https://evil.example.test'));
  assert.throws(() => assertLocalAgentUrl('http://192.168.1.50:3000'));
  assert.equal(assertLocalAgentUrl('http://127.0.0.1:4123').hostname, '127.0.0.1');
});

test('Downloads PDF counter counts new weekly PDFs and never opens, reads, or moves any file', async () => {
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

    // Instrumented fs wrapper that throws if anything tries to open, read, rename, or delete a file
    const forbid = (name) => () => { throw new Error(`Forbidden fs.${name} called during Downloads count`); };
    const safeFs = {
      readdir: fs.readdir.bind(fs),
      stat: fs.stat.bind(fs),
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
    // Result is count-only: no file names or paths are returned
    assert.deepEqual(Object.keys(result).sort(), ['count', 'counted_at', 'since']);
    // All files remain untouched in Downloads
    const remaining = (await fs.readdir(downloadsDir)).sort();
    assert.deepEqual(remaining, ['NEW-INVOICE.PDF', 'new-statement.pdf', 'old-report.pdf', 'photo.png']);
  } finally {
    await fs.rm(downloadsDir, { recursive: true, force: true });
  }
});
