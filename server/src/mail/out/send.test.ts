// B4 acceptance: approved mail.reply, mail.new and mail.forward send over SMTP from the verified
// send-as address; missing send-as refuses approval (never falling back); switching to the personal
// address builds a new proposal with a new action_hash; the receipt links the Sent copy; a reply
// carries the answered mail's workspace tags; drafts reach Gmail only after approval; kill switch
// blocks sending.
import type { Sql } from 'postgres';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { systemClock } from '../../../../web/src/api/clock.js';
import { ApiError } from '../../../../web/src/api/errors.js';
import { buildFixtures } from '../../../../web/src/api/standin/fixtures.js';
import { createTenant, withTenant } from '../../db/tenant.js';
import { startTestDatabase, type TestDatabase } from '../../db/testDatabase.js';
import { ServerApi } from '../../records/ServerApi.js';
import { PretendMailbox, syntheticMail } from '../in/fixtures/pretendMailbox.js';
import { MailImporter } from '../in/import.js';
import { AppPasswordLogin } from '../login/login.js';
import { MailActionRunner } from './runner.js';
import {
  createGmailSender, proposeReply, SENT_FOLDER, SmtpRefused, switchReplyFromAddress,
} from './send.js';
import { DRAFTS } from './writer.js';

let db: TestDatabase;
let app: Sql;
let tenants = 0;

beforeAll(async () => {
  db = await startTestDatabase();
  app = db.as('nambox_app');
}, 180_000);

afterAll(async () => {
  await db?.stop();
});

interface World {
  tenant: string;
  box: PretendMailbox;
  api: ServerApi;
  runner: MailActionRunner;
  mails: { recordId: string; gmailId: string }[];
}

async function world(opts: { to?: string[]; tags?: string[]; sendAs?: string[] } = {}): Promise<World> {
  tenants += 1;
  const tenant = `0190e000-0000-7000-8000-${(0xb4000 + tenants).toString(16).padStart(12, '0')}`;
  const owner = db.as('nambox_migrate');
  await createTenant(owner, tenant, `Mail send tenant ${tenants}`);
  const fixtures = await buildFixtures(systemClock.now());
  await withTenant(owner, tenant, (tx) =>
    tx`INSERT INTO registries (tenant_id, registry) VALUES (${tenant}, ${JSON.stringify(fixtures.registry)}::text::jsonb)`);
  const box = new PretendMailbox();
  if (opts.sendAs) box.allowSendAs(...opts.sendAs);
  box.deliver('INBOX', syntheticMail(1, { to: opts.to ?? ['Owner <owner@example.test>'], body: 'MADE-UP-INCOMING-1' }));
  await new MailImporter({ sql: app, tenantId: tenant, client: box, gate: () => 'ordinary' }).importUnread();
  const mails = await withTenant(app, tenant, (tx) => tx<{ recordId: string; gmailId: string }[]>`
    SELECT r.id AS "recordId", v.fields->'gmail'->>'gmail_id' AS "gmailId"
    FROM records r JOIN record_versions v ON v.id = r.current_version_id
    ORDER BY (v.fields->'gmail'->>'uid')::int`);
  const api = new ServerApi({ sql: app, tenantId: tenant, clock: systemClock, sendAs: box });
  if (opts.tags && mails[0]) {
    const m = await api.getRecord(mails[0].recordId);
    await api.editRecord(m.id, m.current.id, m.current.content_hash, { set: { workspace_tags: opts.tags } }, 'seed-tags');
  }
  const runner = new MailActionRunner({ sql: app, tenantId: tenant, writer: box, sender: box });
  return { tenant, box, api, runner, mails };
}

async function recordCount(tenant: string): Promise<number> {
  const [row] = await withTenant(app, tenant, (tx) => tx<{ n: number }[]>`
    SELECT count(*)::int AS n FROM records WHERE kind = 'mail'`);
  return row!.n;
}

describe('sending: reply, new mail, forward and drafts (B4)', () => {
  it('refuses approval when from_address is not a verified send-as, never falling back silently', async () => {
    const w = await world({ to: ['Clinic Desk <clinic@example.test>'] });
    const mail = await w.api.getRecord(w.mails[0]!.recordId);
    const reply = await proposeReply(w.api, {
      mail,
      body: 'Synthetic reply text.',
      personalAddress: 'owner@example.test',
      rationale: 'Reply from the clinic address',
      idempotencyKey: 'propose-1',
    });
    expect(reply.params.from_address).toBe('clinic@example.test');

    let caught: unknown;
    try {
      await w.api.approveAction(reply.id, reply.action_hash, 'approve-missing');
    } catch (e) {
      caught = e;
    }
    expect(caught).toBeInstanceOf(ApiError);
    expect((caught as ApiError).status).toBe(422);
    expect((caught as ApiError).code).toBe('send_as_unverified');

    const pending = (await w.api.listActionProposals()).find((a) => a.id === reply.id);
    expect(pending?.state).toBe('pending');
    expect(w.box.sent).toEqual([]);
    const audit = (await w.api.getAudit()).find((e) => e.action_proposal_id === reply.id);
    expect(audit).toMatchObject({ action: 'mail.reply', outcome: 'refused', reason: 'send_as_unverified' });

    // Once set up in Gmail, approving the same proposal works with a fresh idempotency key.
    w.box.allowSendAs('clinic@example.test');
    const approved = await w.api.approveAction(reply.id, reply.action_hash, 'approve-verified');
    expect([approved.state, approved.outcome]).toEqual(['approved', null]);
    expect(await w.runner.runApproved()).toEqual({ committed: 1, failed: 0, heldByKillSwitch: 0 });
    expect(w.box.sent).toHaveLength(1);
    expect(w.box.sent[0]!.from).toBe('clinic@example.test');
  });

  it('switching from_address to the personal address builds a new proposal with a new action_hash', async () => {
    const w = await world({ to: ['Clinic Desk <clinic@example.test>'] });
    const mail = await w.api.getRecord(w.mails[0]!.recordId);
    const original = await proposeReply(w.api, {
      mail,
      body: 'Synthetic reply text.',
      personalAddress: 'owner@example.test',
      rationale: 'Reply to vendor',
      idempotencyKey: 'orig-reply',
    });
    const switched = await switchReplyFromAddress(w.api, {
      proposal: original,
      fromAddress: 'owner@example.test',
      idempotencyKey: 'switch-reply',
    });

    expect(switched.id).not.toBe(original.id);
    expect(switched.params.from_address).toBe('owner@example.test');
    expect(switched.action_hash).not.toBe(original.action_hash);

    // Approving with the old hash is refused; approving with the new hash sends from the personal address.
    await expect(w.api.approveAction(switched.id, original.action_hash, 'wrong-hash'))
      .rejects.toMatchObject({ code: 'hash_mismatch' });
    await w.api.approveAction(switched.id, switched.action_hash, 'right-hash');
    expect(await w.runner.runApproved()).toEqual({ committed: 1, failed: 0, heldByKillSwitch: 0 });
    expect(w.box.sent.map((m) => m.from)).toEqual(['owner@example.test']);
  });

  it('attaches the Sent copy to the receipt and carries the answered mail tags on reply', async () => {
    const w = await world({
      to: ['Clinic Desk <clinic@example.test>'],
      tags: ['Clinic', 'Company'],
      sendAs: ['clinic@example.test'],
    });
    const origId = w.mails[0]!.recordId;
    const orig = await w.api.getRecord(origId);
    const reply = await proposeReply(w.api, {
      mail: orig,
      body: 'Confirmed for Tuesday.',
      personalAddress: 'owner@example.test',
      rationale: 'Confirm slot',
      idempotencyKey: 'reply-with-tags',
    });

    // Nothing sent before approval.
    expect(await w.runner.runApproved()).toEqual({ committed: 0, failed: 0, heldByKillSwitch: 0 });
    expect(w.box.sent).toHaveLength(0);

    const approved = await w.api.approveAction(reply.id, reply.action_hash, 'approve-reply');
    expect([approved.state, approved.outcome]).toEqual(['approved', null]);
    expect(w.box.sent).toHaveLength(0);

    expect(await w.runner.runApproved()).toEqual({ committed: 1, failed: 0, heldByKillSwitch: 0 });
    expect(await w.runner.runApproved()).toEqual({ committed: 0, failed: 0, heldByKillSwitch: 0 });

    const done = (await w.api.listActionProposals({ include: 'all' })).find((a) => a.id === reply.id)!;
    expect(done.outcome).toBe('committed');
    const sentCopy = done.receipt?.sent_copy as Record<string, unknown>;
    expect(sentCopy).toMatchObject({
      folder: SENT_FOLDER,
      uid: 1,
      message_id: done.receipt?.message_id,
    });
    expect(typeof sentCopy.gmail_id).toBe('string');

    // The sent reply record exists, carries source 'approval', and inherits the answered mail's workspace tags.
    const sentRecordId = String(done.receipt?.sent_record_id);
    const sentRecord = await w.api.getRecord(sentRecordId);
    expect(sentRecord.current.source).toBe('approval');
    expect(sentRecord.current.fields.workspace_tags).toEqual(['Clinic', 'Company']);
    expect(sentRecord.current.fields.sender).toBe('clinic@example.test');
    expect(sentRecord.current.fields.in_reply_to_record_id).toBe(origId);
    expect(sentRecord.current.body).toBe('Confirmed for Tuesday.');

    // Sent folder in pretend mailbox holds the message too.
    const sentFolder = await w.box.openReadOnly(SENT_FOLDER);
    try {
      expect((await sentFolder.observe()).length).toBe(1);
    } finally {
      await sentFolder.close();
    }
  });

  it('sends new mail and forwards, attaching the Sent copy to each receipt', async () => {
    const w = await world();
    const origId = w.mails[0]!.recordId;
    const newMail = await w.api.createActionProposal(
      'mail.new',
      {
        from_address: 'owner@example.test',
        to: ['vendor@example.test'],
        cc: ['accounts@example.test'],
        subject: 'Invoice question',
        body: 'Please share the updated bill.',
      },
      'Ask vendor',
      null,
      'create-new',
    );
    const fwd = await w.api.createActionProposal(
      'mail.forward',
      {
        mail_id: origId,
        from_address: 'owner@example.test',
        to: ['colleague@example.test'],
        body: 'Passing this along.',
      },
      'Forward to colleague',
      origId,
      'create-fwd',
    );

    await w.api.approveAction(newMail.id, newMail.action_hash, 'ok-new');
    await w.api.approveAction(fwd.id, fwd.action_hash, 'ok-fwd');

    expect(await w.runner.runApproved()).toEqual({ committed: 2, failed: 0, heldByKillSwitch: 0 });
    expect(w.box.sent.map((s) => [s.subject, s.to])).toEqual([
      ['Invoice question', ['vendor@example.test']],
      ['Fwd: Synthetic mail 1', ['colleague@example.test']],
    ]);

    const actions = await w.api.listActionProposals({ include: 'all' });
    for (const id of [newMail.id, fwd.id]) {
      const done = actions.find((a) => a.id === id)!;
      expect(done.outcome).toBe('committed');
      expect(done.receipt?.sent_copy).toMatchObject({ folder: SENT_FOLDER });
    }
    expect(await recordCount(w.tenant)).toBe(3);
  });

  it('saves a draft to Gmail Drafts only after its own approval', async () => {
    const w = await world();
    const draft = await w.api.createActionProposal(
      'mail.save_draft',
      {
        mail_id: w.mails[0]!.recordId,
        from_address: 'owner@example.test',
        to: ['sender1@vendor.example.test'],
        subject: 'Re: Synthetic mail 1',
        body: 'Draft reply text.',
      },
      'Save draft in Gmail',
      w.mails[0]!.recordId,
      'draft-1',
    );

    expect(await w.runner.runApproved()).toEqual({ committed: 0, failed: 0, heldByKillSwitch: 0 });
    expect(w.box.drafts).toEqual([]);

    const approved = await w.api.approveAction(draft.id, draft.action_hash, 'approve-draft');
    expect([approved.state, approved.outcome]).toEqual(['approved', null]);
    expect(w.box.drafts).toEqual([]);

    expect(await w.runner.runApproved()).toEqual({ committed: 1, failed: 0, heldByKillSwitch: 0 });
    expect(w.box.drafts).toHaveLength(1);
    expect(w.box.drafts[0]).toMatchObject({
      from: 'owner@example.test',
      subject: 'Re: Synthetic mail 1',
      text: 'Draft reply text.',
    });
    const done = (await w.api.listActionProposals({ include: 'all' })).find((a) => a.id === draft.id)!;
    expect(done.outcome).toBe('committed');
    expect(done.receipt?.draft).toMatchObject({ folder: DRAFTS, uid: 1 });
  });

  it('kill switch blocks approving and sending, and resumes once switched off', async () => {
    const w = await world();
    const msg = await w.api.createActionProposal(
      'mail.new',
      {
        from_address: 'owner@example.test',
        to: ['vendor@example.test'],
        subject: 'Blocked test',
        body: 'Synthetic text.',
      },
      'Send test',
      null,
      'ks-new',
    );
    await w.api.setKillSwitch(true, 'ks-on-1');
    await expect(w.api.approveAction(msg.id, msg.action_hash, 'ks-approve-blocked'))
      .rejects.toMatchObject({ status: 423, code: 'kill_switch' });

    await w.api.setKillSwitch(false, 'ks-off-1');
    await w.api.approveAction(msg.id, msg.action_hash, 'ks-approve-ok');
    await w.api.setKillSwitch(true, 'ks-on-2');

    expect(await w.runner.runApproved()).toEqual({ committed: 0, failed: 0, heldByKillSwitch: 1 });
    expect(w.box.sent).toEqual([]);

    await w.api.setKillSwitch(false, 'ks-off-2');
    expect(await w.runner.runApproved()).toEqual({ committed: 1, failed: 0, heldByKillSwitch: 0 });
    expect(w.box.sent).toHaveLength(1);
  });

  it('a failed SMTP send writes a failed receipt and creates no sent record', async () => {
    const w = await world();
    const before = await recordCount(w.tenant);
    const msg = await w.api.createActionProposal(
      'mail.new',
      {
        from_address: 'owner@example.test',
        to: ['vendor@example.test'],
        subject: 'Fail test',
        body: 'Synthetic text.',
      },
      'Send fail test',
      null,
      'fail-new',
    );
    await w.api.approveAction(msg.id, msg.action_hash, 'fail-approve');
    w.box.failNextSend = true;

    expect(await w.runner.runApproved()).toEqual({ committed: 0, failed: 1, heldByKillSwitch: 0 });
    const done = (await w.api.listActionProposals({ include: 'all' })).find((a) => a.id === msg.id)!;
    expect(done.outcome).toBe('failed');
    expect(done.receipt).toMatchObject({ provider: 'gmail', response: 'Gmail refused to send the mail' });
    expect(w.box.sent).toHaveLength(0);
    expect(await recordCount(w.tenant)).toBe(before);
  });

  it('production sender refuses unverified send-as before touching SMTP, and login keeps secrets out of logs', async () => {
    const login = new AppPasswordLogin('owner@example.test', async () => 'abcd efgh ijkl mnop');
    expect(await login.smtpOptions()).toEqual({
      host: 'smtp.gmail.com',
      port: 465,
      secure: true,
      auth: { user: 'owner@example.test', pass: 'abcdefghijklmnop' },
    });
    expect(JSON.stringify(login)).not.toContain('abcd');

    const sender = createGmailSender({ login, verifiedSendAs: ['owner@example.test'] });
    expect(sender.isSendAsVerified('OWNER@example.test')).toBe(true);
    expect(sender.isSendAsVerified('other@example.test')).toBe(false);
    expect(sender.isSendAsVerified('owner@example.test\r\n')).toBe(false);
    expect(() => createGmailSender({ login, verifiedSendAs: ['owner@example.test'], sentLookupAttempts: Number.NaN })).toThrow(RangeError);
    expect(() => createGmailSender({ login, verifiedSendAs: ['owner@example.test'], sentLookupDelayMs: -1 })).toThrow(RangeError);
    await expect(sender.send({
      from: 'other@example.test',
      to: ['vendor@example.test'],
      subject: 'Test',
      text: 'Body',
    })).rejects.toMatchObject({ name: 'SmtpRefused', code: 'send_as_unverified' } satisfies Partial<SmtpRefused>);
  });

  it('rejects CRLF/comma header smuggling, extracts bare replyFromAddress, and reconciles existing Sent copies without double-sending', async () => {
    const { replyFromAddress, sanitizeMessageId } = await import('./send.js');
    expect(replyFromAddress(['Clinic Desk <clinic@example.test>'], 'owner@example.test', ['clinic@example.test'])).toBe('clinic@example.test');
    expect(sanitizeMessageId('<ok-1@example.test>')).toBe('<ok-1@example.test>');
    expect(sanitizeMessageId('<bad@evil.test>\r\nBcc: spy@evil.test')).toBeUndefined();

    const w = await world();
    await expect(
      w.api.createActionProposal('mail.new', {
        from_address: 'owner@example.test',
        to: ['vendor@example.test, hidden@evil.example.test'],
        subject: 'Clean',
        body: 'Hi',
      }, 'Smuggled recipient', null, 'smug-1'),
    ).rejects.toMatchObject({ status: 422, code: 'invalid_params' });

    await expect(
      w.api.createActionProposal('mail.new', {
        from_address: 'owner@example.test',
        to: ['vendor@example.test'],
        subject: 'Line1\r\nBcc: spy@evil.example.test',
        body: 'Hi',
      }, 'CRLF subject', null, 'smug-2'),
    ).rejects.toMatchObject({ status: 422, code: 'invalid_params' });

    // Crash-safe reconciliation: if Sent already holds the deterministic Message-ID, runner reconciles without sending again.
    const msg = await w.api.createActionProposal('mail.new', {
      from_address: 'owner@example.test',
      to: ['vendor@example.test'],
      subject: 'Idempotent send',
      body: 'Already sent before crash.',
    }, 'Crash test', null, 'crash-1');
    await w.api.approveAction(msg.id, msg.action_hash, 'crash-approve');

    const detId = `<${msg.id}@nambox.local>`;
    await w.box.send({ from: 'owner@example.test', to: ['vendor@example.test'], subject: 'Idempotent send', text: 'Already sent before crash.', messageId: detId });
    expect(w.box.sent).toHaveLength(1);

    expect(await w.runner.runApproved()).toEqual({ committed: 1, failed: 0, heldByKillSwitch: 0 });
    expect(w.box.sent).toHaveLength(1); // Not sent a second time!
  });
});
