// Tests for A7: the first-release action types and the stand-in's new methods. Synthetic data only.
import { describe, expect, it } from 'vitest';
import type { ActionProposal, ActionType } from '../contract.js';
import { ApiError } from '../errors.js';
import type { NamBoxApi } from '../contract.js';
import type { MakeHarness } from './harness.js';

/** Runs against any backend the harness builds (A3). */
export function firstReleaseSuite(make: MakeHarness): void {
  let id = (name: string): string => name;

  /** The open call shape, for tests that send deliberately wrong parameters past the typed signature. */
  type RawCreate = (type: string, params: Record<string, unknown>, rationale: string, about: string | null,
    key: string) => Promise<ActionProposal>;
  const raw = (api: NamBoxApi) => ({ createActionProposal: api.createActionProposal.bind(api) as unknown as RawCreate });

  async function makeApi() {
    const h = await make();
    id = h.id;
    return h.api;
  }

  async function rejection(p: Promise<unknown>): Promise<ApiError> {
    try {
      await p;
    } catch (e) {
      expect(e).toBeInstanceOf(ApiError);
      return e as ApiError;
    }
    throw new Error('expected a rejection');
  }

  const out = { from_address: 'me@example.test', to: ['vendor@example.test'], subject: 'Re: Invoice', body: '[MESSAGE TEXT]' };

  const VALID: Record<Exclude<ActionType, 'browser.open' | 'email.send' | 'archive.copy' | 'trash.move'>, Record<string, unknown>> = {
    'mail.reply': { mail_id: id('mail-1'), ...out },
    'mail.new': out,
    'mail.forward': { mail_id: id('mail-1'), from_address: out.from_address, to: out.to, body: out.body },
    'mail.archive': { mail_id: id('mail-1') },
    'mail.label_add': { mail_id: id('mail-1'), label: 'Company' },
    'mail.label_remove': { mail_id: id('mail-1'), label: 'Company' },
    'mail.mark_read': { mail_id: id('mail-1') },
    'mail.mark_unread': { mail_id: id('mail-1') },
    'mail.save_draft': { mail_id: null, ...out },
    'mail.trash': { mail_id: id('mail-1') },
    'mail.delete_forever': { mail_id: id('mail-1') },
    'mail.trash_batch': { mail_ids: [id('mail-3'), id('mail-2')] },
    'mail.untrash_batch': { mail_ids: [id('mail-3')], undoes_action_id: id('action-9') },
    'pdf.file': { mail_id: id('mail-1'), attachment_name: 'statement.pdf', attachment_hash: 'abc123',
      folder: '[STATEMENTS FOLDER]', naming: 'iso_date_content', file_name: '2026-11-30_vendor_invoice.pdf',
      password_protected: false },
    'file.cleanup': { folder: '[STATEMENTS FOLDER]', files: [{ path: '2024-03-31_old.pdf', filed_by_action_id: id('action-2') }] },
    'agent.handoff': { filed_action_id: id('action-2'), document: 'invoice' },
  };

  describe('first-release action types', () => {
    it.each(Object.entries(VALID))('%s accepts its parameters', async (type, params) => {
      const api = await makeApi();
      const a = await raw(api).createActionProposal(type, params, 'Test', id('mail-1'), `k-${type}`);
      expect(a.state).toBe('pending');
    });

    it.each(Object.entries(VALID))('%s refuses an unknown parameter', async (type, params) => {
      const api = await makeApi();
      const e = await rejection(raw(api).createActionProposal(type, { ...params, extra: 1 }, 'Test', null, 'k'));
      expect(e).toMatchObject({ status: 422, code: 'invalid_params' });
    });

    it.each(Object.entries(VALID))('%s refuses a missing required parameter', async (type, params) => {
      const api = await makeApi();
      const first = Object.keys(params)[0]!;
      const { [first]: _dropped, ...rest } = params;
      const e = await rejection(raw(api).createActionProposal(type, rest, 'Test', null, 'k'));
      expect(e.code).toBe('invalid_params');
    });

    it('delete forever refuses more than one mail', async () => {
      const api = await makeApi();
      for (const params of [{ mail_ids: [id('mail-1'), id('mail-2')] }, { mail_id: [id('mail-1'), id('mail-2')] }]) {
        const e = await rejection(raw(api).createActionProposal('mail.delete_forever', params, 'Test', null, JSON.stringify(params)));
        expect(e.code).toBe('invalid_params');
      }
    });

    it('batch Trash hashes exactly the ticked mails, in any order', async () => {
      const api = await makeApi();
      const a = await raw(api).createActionProposal('mail.trash_batch', { mail_ids: [id('mail-3'), id('mail-2')] }, 'Clean up', null, 'a');
      const b = await raw(api).createActionProposal('mail.trash_batch', { mail_ids: [id('mail-2'), id('mail-3')] }, 'Clean up', null, 'b');
      const c = await raw(api).createActionProposal('mail.trash_batch', { mail_ids: [id('mail-2'), id('mail-3'), id('mail-1')] }, 'Clean up', null, 'c');
      expect(a.action_hash).toBe(b.action_hash);
      expect(c.action_hash).not.toBe(a.action_hash);
      // Approving the shorter list with the longer list's hash is refused: a newer mail is never swept in.
      const e = await rejection(api.approveAction(a.id, c.action_hash, 'approve'));
      expect(e.code).toBe('hash_mismatch');
    });

    it('batch Trash refuses an empty or repeated list', async () => {
      const api = await makeApi();
      for (const ids of [[], [id('mail-2'), id('mail-2')]]) {
        const e = await rejection(raw(api).createActionProposal('mail.trash_batch', { mail_ids: ids }, 'Test', null, ids.join() || 'empty'));
        expect(e.code).toBe('invalid_params');
      }
    });

    it('a PDF is never filed into Downloads or the Desktop', async () => {
      const api = await makeApi();
      for (const folder of [
        '/Users/[YOU]/Downloads', '/Users/[YOU]/Desktop/bills', '/Users/[YOU]/downloads',
        '/Users/[YOU]/DESKTOP/bills', '/Users/[YOU]/Documents/../Downloads', '/Users/[YOU]/Documents/../x',
      ]) {
        const e = await rejection(raw(api).createActionProposal('pdf.file', { ...VALID['pdf.file'], folder }, 'Test', null, folder));
        expect(e.code).toBe('invalid_params');
      }
    });

    it('a password PDF is named after unlock; a plain one is approved with its full name', async () => {
      const api = await makeApi();
      const locked = { ...VALID['pdf.file'], password_protected: true, file_name: null };
      await expect(raw(api).createActionProposal('pdf.file', locked, 'Test', null, 'locked')).resolves.toBeTruthy();
      const e1 = await rejection(raw(api).createActionProposal('pdf.file', { ...locked, file_name: 'x.pdf' }, 'Test', null, 'e1'));
      const e2 = await rejection(raw(api).createActionProposal('pdf.file', { ...VALID['pdf.file'], file_name: null }, 'Test', null, 'e2'));
      expect([e1.code, e2.code]).toEqual(['invalid_params', 'invalid_params']);
    });

    it('the kill switch blocks approving a batch Trash and its undo, never refusing them', async () => {
      const api = await makeApi();
      await api.setKillSwitch(true, 'kill');
      const trash = await raw(api).createActionProposal('mail.trash_batch', { mail_ids: [id('mail-3')] }, 'Clean up', null, 't');
      const undo = await raw(api).createActionProposal('mail.untrash_batch', { mail_ids: [id('mail-3')], undoes_action_id: trash.id }, 'Undo', null, 'u');
      for (const a of [trash, undo]) {
        expect((await rejection(api.approveAction(a.id, a.action_hash, `ap-${a.id}`))).code).toBe('kill_switch');
        await expect(api.refuseAction(a.id, 'not_now', '', `rf-${a.id}`)).resolves.toMatchObject({ state: 'refused' });
      }
    });
  });

  describe('rules', () => {
    it('lists, creates, edits, switches off and removes a rule', async () => {
      const api = await makeApi();
      expect((await api.listRules()).map((r) => r.source)).toEqual(['owner', 'learned']);
      const r = await api.createRule({ name: 'Clinic letters', when: { sender: 'desk@clinic.example.test' },
        then: { add_tags: ['Clinic'] } }, 'c');
      expect(r).toMatchObject({ source: 'owner', enabled: true });
      expect((await api.editRule(r.id, { enabled: false }, 'e')).enabled).toBe(false);
      await api.removeRule(r.id, 'd');
      expect((await api.listRules()).some((x) => x.id === r.id)).toBe(false);
    });

    it('refuses a rule without a condition or with a tag not in your list', async () => {
      const api = await makeApi();
      const e1 = await rejection(api.createRule({ name: 'Empty', when: {}, then: { add_tags: ['Clinic'] } }, 'a'));
      const e2 = await rejection(api.createRule({ name: 'Odd', when: { sender: 'x@example.test' }, then: { add_tags: ['Holiday'] } }, 'b'));
      expect([e1.code, e2.code]).toEqual(['invalid_params', 'invalid_params']);
    });

    it('an unknown rule is not found', async () => {
      const api = await makeApi();
      expect((await rejection(api.editRule(id('rule-99'), { enabled: false }, 'k'))).status).toBe(404);
    });
  });

  describe('the side-by-side study card', () => {
    it('shows both proposals with neutral labels and no source before the decision', async () => {
      const api = await makeApi();
      const card = await api.getStudyCard(id('mail-2'));
      expect(card.proposals?.map((p) => [p.position, p.label, p.source])).toEqual([
        ['left', 'Suggestion 1', null], ['right', 'Suggestion 2', null],
      ]);
    });

    it('a blind mail shows no proposal before the decision, then both with their sources', async () => {
      const api = await makeApi();
      expect((await api.getStudyCard(id('mail-3'))).proposals).toBeNull();
      const after = await api.decideStudyMail(id('mail-3'), { tags: [], action: 'trash' }, 'd');
      expect(after.proposals?.map((p) => p.source)).toEqual(['rules', 'ai']);
      expect(after.outcome).toBe('only_rules');
    });

    it('records each of the four outcomes', async () => {
      const cases: [Parameters<NamBoxApi['decideStudyMail']>[1], string][] = [
        [{ tags: ['College'], action: 'keep' }, 'only_rules'],
        [{ tags: ['College'], action: 'reply' }, 'only_ai'],
        [{ tags: ['Company'], action: 'keep' }, 'neither'],
      ];
      for (const [choice, outcome] of cases) {
        const api = await makeApi();
        expect((await api.decideStudyMail(id('mail-2'), choice, 'k')).outcome).toBe(outcome);
      }
    });

    it('a mail is decided once; a mail outside the study has no card', async () => {
      const api = await makeApi();
      await api.decideStudyMail(id('mail-2'), { tags: ['College'], action: 'keep' }, 'a');
      expect((await rejection(api.decideStudyMail(id('mail-2'), { tags: [], action: null }, 'b'))).status).toBe(409);
      expect(await api.getStudyCard(id('mail-1'))).toMatchObject({ in_study: false, proposals: null });
    });

    it('the audit holds the outcome, never the mail text', async () => {
      const api = await makeApi();
      await api.decideStudyMail(id('mail-2'), { tags: ['College'], action: 'keep' }, 'a');
      const event = (await api.getAudit()).find((e) => e.action === 'study.decide')!;
      expect(JSON.stringify(event)).not.toContain('Timetable');
      expect(event.reason).toBe('only_rules');
    });
  });

  describe('decode mismatches', () => {
    it('maps an unmatched code to a name from the mail, once', async () => {
      const api = await makeApi();
      const [d] = await api.listDecodeMismatches();
      expect(d).toMatchObject({ unmatched_code: 'PERSON_3', state: 'open' });
      expect((await api.resolveDecodeMismatch(d!.id, { map_to: '[COLLEGE OFFICE]' }, 'a')).state).toBe('mapped');
      expect((await rejection(api.resolveDecodeMismatch(d!.id, { made_up: true }, 'b'))).status).toBe(409);
    });

    it('refuses a name that is not in the mail, and never stores the name in the audit', async () => {
      const api = await makeApi();
      expect((await rejection(api.resolveDecodeMismatch(id('decode-1'), { map_to: '[SOMEONE ELSE]' }, 'a'))).code).toBe('invalid_params');
      await api.resolveDecodeMismatch(id('decode-1'), { map_to: '[COLLEGE OFFICE]' }, 'b');
      expect(JSON.stringify(await api.getAudit())).not.toContain('[COLLEGE OFFICE]');
    });

    it('can mark a code made up, or send the mail to another model', async () => {
      for (const [resolution, state] of [[{ made_up: true }, 'made_up'], [{ retry_model: '[MODEL B]' }, 'retried']] as const) {
        const api = await makeApi();
        expect((await api.resolveDecodeMismatch(id('decode-1'), resolution, 'k')).state).toBe(state);
      }
    });
  });

  describe('budgets', () => {
    it('starts with $50 each and an open question about the study budget only', async () => {
      const api = await makeApi();
      const b = await api.getBudgets();
      expect([b.ordinary.limit_usd, b.study.limit_usd]).toEqual([50, 50]);
      expect(b.questions.map((q) => q.budget)).toEqual(['study']);
      expect(b.ordinary.paused).toBe(false);
    });

    it('spending more unpauses only the budget asked about', async () => {
      const api = await makeApi();
      const b = await api.answerBudgetQuestion('study', { spend_more_usd: 20 }, 'a');
      expect(b.study).toMatchObject({ limit_usd: 70, paused: false });
      expect(b.ordinary).toMatchObject({ limit_usd: 50, paused: false });
      expect(b.questions).toEqual([]);
    });

    it('declining keeps that budget paused and leaves the other running', async () => {
      const api = await makeApi();
      const b = await api.answerBudgetQuestion('study', { pause_until_next_month: true }, 'a');
      expect([b.study.paused, b.ordinary.paused]).toEqual([true, false]);
    });

    it('refuses an answer with no open question, and a limit of zero or less', async () => {
      const api = await makeApi();
      expect((await rejection(api.answerBudgetQuestion('ordinary', { spend_more_usd: 5 }, 'a'))).status).toBe(409);
      for (const amount of [0, -5, Number.NaN]) {
        expect((await rejection(api.changeBudgetLimit('ordinary', amount, `l${amount}`))).code).toBe('invalid_params');
      }
      expect((await api.changeBudgetLimit('ordinary', 75, 'ok')).ordinary.limit_usd).toBe(75);
    });
  });

  describe('first-run setup', () => {
    it('cannot finish without a workspace', async () => {
      const api = await makeApi();
      expect((await rejection(api.finishSetup('a'))).code).toBe('setup_incomplete');
    });

    it('saves workspaces and folders, then finishes', async () => {
      const api = await makeApi();
      await api.submitSetup({ workspaces: [{ name: 'Company', addresses: ['me@company.example.test'] }],
        pdf_folders: [{ path: '[STATEMENTS FOLDER]', keep_years: 2 }] }, 'a');
      expect((await api.finishSetup('b')).done).toBe(true);
    });

    it('refuses Downloads, a year count other than one or two, and duplicate names', async () => {
      const api = await makeApi();
      const ws = [{ name: 'Company', addresses: [] }];
      const bad = [
        { workspaces: ws, pdf_folders: [{ path: '/Users/[YOU]/Downloads', keep_years: 1 as const }] },
        { workspaces: ws, pdf_folders: [{ path: '/Users/[YOU]/desktop/bills', keep_years: 1 as const }] },
        { workspaces: ws, pdf_folders: [{ path: '[FOLDER]', keep_years: 3 as unknown as 1 }] },
        { workspaces: [...ws, ...ws], pdf_folders: [] },
      ];
      for (const [i, input] of bad.entries()) {
        expect((await rejection(api.submitSetup(input, `k${i}`))).code).toBe('invalid_params');
      }
    });
  });

  describe('devices', () => {
    it('revokes a paired Mac once', async () => {
      const api = await makeApi();
      const [d] = await api.listDevices();
      expect((await api.revokeDevice(d!.id, 'a')).revoked_at).not.toBeNull();
      expect((await rejection(api.revokeDevice(d!.id, 'b'))).code).toBe('already_revoked');
    });
  });

  describe('the tag click', () => {
    async function mail1(api: NamBoxApi) {
      return (await api.getRecord(id('mail-1'))).current;
    }

    it('commits the tag at once and approves the Gmail label with the same click', async () => {
      const api = await makeApi();
      const base = await mail1(api);
      const r = await api.tagMail(id('mail-1'), base.id, base.content_hash, ['Company', 'Clinic'], 'a');
      expect(r.version.source).toBe('owner_edit');
      expect(r.version.fields.workspace_tags).toEqual(['Clinic', 'Company']);
      expect(r.label_actions.map((a) => [a.action_type, a.params.label, a.state, a.outcome])).toEqual([
        // Approved by the click; the mail runner then changes Gmail and writes the outcome (B3).
        ['mail.label_add', 'Clinic', 'approved', null],
      ]);
    });

    it('with the kill switch on, the tag commits and the label waits, never approved on its own', async () => {
      const api = await makeApi();
      await api.setKillSwitch(true, 'kill');
      const base = await mail1(api);
      const r = await api.tagMail(id('mail-1'), base.id, base.content_hash, [], 'a');
      expect(r.version.fields.workspace_tags).toEqual([]);
      expect(r.label_actions.map((a) => [a.action_type, a.state])).toEqual([['mail.label_remove', 'pending']]);
      expect(r.label_actions[0]!.rationale).toContain('Waiting: kill switch');
      await api.setKillSwitch(false, 'unkill');
      expect((await api.listActionProposals()).find((a) => a.id === r.label_actions[0]!.id)?.state).toBe('pending');
    });

    it('refuses a tag on something that is not mail, and a stale base', async () => {
      const api = await makeApi();
      const matter = (await api.getRecord(id('matter-1'))).current;
      expect((await rejection(api.tagMail(id('matter-1'), matter.id, matter.content_hash, ['Company'], 'a'))).code).toBe('invalid_params');
      const base = await mail1(api);
      await api.tagMail(id('mail-1'), base.id, base.content_hash, ['Clinic'], 'b');
      expect((await rejection(api.tagMail(id('mail-1'), base.id, base.content_hash, ['College'], 'c'))).code).toBe('record_moved');
    });
  });

  describe('review fixes (CodeRabbit on #85)', () => {
    it('refuses a parameter name inherited from Object, such as toString', async () => {
      const api = await makeApi();
      const e = await rejection(raw(api).createActionProposal('mail.archive', { mail_id: id('mail-1'), toString: 'x' }, 'Test', null, 'k'));
      expect(e.code).toBe('invalid_params');
    });

    it('the typed signature rejects wrong parameters at compile time', async () => {
      const api = await makeApi();
      // @ts-expect-error delete forever takes one mail_id, never a list
      const e = await rejection(api.createActionProposal('mail.delete_forever', { mail_ids: [id('mail-1')] }, 'Test', null, 'k'));
      expect(e.code).toBe('invalid_params');
    });

    const filing = {
      mail_id: id('mail-1'), attachment_name: '[STATEMENT].pdf', attachment_hash: 'sha256-[HASH]', folder: '[STATEMENTS FOLDER]',
      naming: 'iso_date_content', file_name: '2026-11-30_statement.pdf', password_protected: false,
    } as const;

    it('a delete that waits for a filing stays approved but not done until the filing is confirmed', async () => {
      const api = await makeApi();
      const file = await api.createActionProposal('pdf.file', filing, 'File it', id('mail-1'), 'f');
      const del = await api.createActionProposal('mail.delete_forever', { mail_id: id('mail-1'), after_action_id: file.id }, 'Delete', id('mail-1'), 'd');
      const waiting = await api.approveAction(del.id, del.action_hash, 'ad');
      expect([waiting.state, waiting.outcome, waiting.receipt]).toEqual(['approved', null, null]);
      // The approval is recorded now, as an approval and not as a done delete (§11.4).
      const approval = (await api.getAudit()).filter((e) => e.action_proposal_id === del.id);
      expect(approval.map((e) => [e.action, e.outcome])).toEqual([['action.approve', 'committed']]);
      await api.approveAction(file.id, file.action_hash, 'af');
      // The filing succeeded, so the delete is ready; still approved and not done until the mail runner
      // deletes it in Gmail (B3). It never fails here, as it would if the filing had not succeeded.
      const ready = (await api.listActionProposals({ include: 'all' })).find((a) => a.id === del.id)!;
      expect([ready.state, ready.outcome]).toEqual(['approved', null]);
    });

    it('a delete fails, and deletes nothing, when the filing it waited for is refused', async () => {
      const api = await makeApi();
      const file = await api.createActionProposal('pdf.file', filing, 'File it', id('mail-1'), 'f');
      const del = await api.createActionProposal('mail.delete_forever', { mail_id: id('mail-1'), after_action_id: file.id }, 'Delete', id('mail-1'), 'd');
      await api.refuseAction(file.id, 'wrong', '', 'rf');
      const r = await api.approveAction(del.id, del.action_hash, 'ad');
      expect(r.outcome).toBe('failed');
    });

    it('a delete approved first fails, and deletes nothing, when its filing is refused afterwards', async () => {
      const api = await makeApi();
      const file = await api.createActionProposal('pdf.file', filing, 'File it', id('mail-1'), 'f');
      const del = await api.createActionProposal('mail.delete_forever', { mail_id: id('mail-1'), after_action_id: file.id }, 'Delete', id('mail-1'), 'd');
      expect((await api.approveAction(del.id, del.action_hash, 'ad')).outcome).toBeNull();
      await api.refuseAction(file.id, 'wrong', '', 'rf');
      const after = (await api.listActionProposals({ include: 'all' })).find((a) => a.id === del.id)!;
      expect(after.outcome).toBe('failed');
    });

    it('a delete approved first fails on its own once the filing it waits for expires unapproved', async () => {
      const { api, clock } = await (async () => { const h = await make(); id = h.id; return h; })();
      const file = await api.createActionProposal('pdf.file', filing, 'File it', id('mail-1'), 'f');
      const del = await api.createActionProposal('mail.delete_forever', { mail_id: id('mail-1'), after_action_id: file.id }, 'Delete', id('mail-1'), 'd');
      expect((await api.approveAction(del.id, del.action_hash, 'ad')).outcome).toBeNull();
      clock.advance(25 * 3600 * 1000); // past the filing's 24-hour expiry; nothing else happens
      const after = (await api.listActionProposals({ include: 'all' })).find((a) => a.id === del.id)!;
      expect([after.state, after.outcome]).toEqual(['approved', 'failed']);
      expect(after.receipt?.response).toBe('the action it waited for did not succeed');
    });

    it('refuses to wait for an action that does not exist', async () => {
      const api = await makeApi();
      const e = await rejection(api.createActionProposal('mail.trash', { mail_id: id('mail-1'), after_action_id: id('action-none') }, 'T', null, 'k'));
      expect(e.code).toBe('invalid_params');
    });

    it('lowering a limit below what is spent pauses that budget and asks', async () => {
      const api = await makeApi();
      const b = await api.changeBudgetLimit('ordinary', 5, 'l');
      expect(b.ordinary.paused).toBe(true);
      expect(b.questions.map((q) => q.budget).sort()).toEqual(['ordinary', 'study']);
      expect(b.study.limit_usd).toBe(50);
    });

    it('raising a paused limit above what is spent resumes it and closes its question', async () => {
      const api = await makeApi();
      await api.changeBudgetLimit('ordinary', 5, 'low');
      const b = await api.changeBudgetLimit('ordinary', 80, 'high');
      expect(b.ordinary.paused).toBe(false);
      expect(b.questions.some((q) => q.budget === 'ordinary')).toBe(false);
      expect(b.study.paused).toBe(true); // the other budget keeps its own pause and question
      expect(b.questions.some((q) => q.budget === 'study')).toBe(true);
    });

    it('spending more that still does not cover what is spent is refused, and the pause stays', async () => {
      const api = await makeApi();
      await api.changeBudgetLimit('study', 1, 'l');
      expect((await rejection(api.answerBudgetQuestion('study', { spend_more_usd: 20 }, 'a'))).code).toBe('invalid_params');
      const b = await api.getBudgets();
      expect([b.study.paused, b.questions.some((q) => q.budget === 'study')]).toEqual([true, true]);
    });

    it('a workspace named in setup can be used as a tag and in a rule; tags in use stay valid', async () => {
      const api = await makeApi();
      await api.submitSetup({ workspaces: [{ name: 'Research', addresses: ['me@research.example.test'] }], pdf_folders: [] }, 's');
      const base = (await api.getRecord(id('mail-2'))).current;
      const r = await api.tagMail(id('mail-2'), base.id, base.content_hash, ['Research'], 't');
      expect(r.version.fields.workspace_tags).toEqual(['Research']);
      await expect(api.createRule({ name: 'Research mail', when: { sender: 'lab@research.example.test' },
        then: { add_tags: ['Research'] } }, 'r')).resolves.toBeTruthy();
      const tags = (await api.getRegistry()).facets.find((f) => f.key === 'workspace_tags')!.options!.map((o) => o.key);
      expect(tags).toContain('Company'); // still on mail-1
    });

    it('a proposal made before setup keeps its tag valid: approving it later, then editing, still works', async () => {
      const api = await makeApi();
      const base = (await api.getRecord(id('mail-2'))).current;
      const p = await api.createProposal({ origin: 'agent', on_behalf_of: 'Inbox helper', rationale: 'Tag it', items: [
        { record_id: id('mail-2'), base_version_id: base.id, set: { workspace_tags: ['Clinic'] } }] }, 'p');
      await api.submitSetup({ workspaces: [{ name: 'Research', addresses: ['me@research.example.test'] }], pdf_folders: [] }, 's');
      const [v] = await api.approveProposal(p.id, p.items.map((i) => i.content_hash), 'ap');
      const r = await api.tagMail(id('mail-2'), v!.id, v!.content_hash, ['Clinic', 'Research'], 't');
      expect(r.version.fields.workspace_tags).toEqual(['Clinic', 'Research']);
    });

    it('an owner edit still being saved when setup runs keeps its tag a valid option', async () => {
      const api = await makeApi();
      const base = (await api.getRecord(id('mail-2'))).current;
      const click = api.tagMail(id('mail-2'), base.id, base.content_hash, ['Clinic'], 't1');
      await api.submitSetup({ workspaces: [{ name: 'Research', addresses: ['me@research.example.test'] }], pdf_folders: [] }, 's');
      const first = await click;
      const second = await api.tagMail(id('mail-2'), first.version.id, first.version.content_hash, ['Clinic', 'Research'], 't2');
      expect(second.version.fields.workspace_tags).toEqual(['Clinic', 'Research']);
    });

    it('a tag click survives the kill switch going on part-way: every label proposal exists, none fails', async () => {
      const api = await makeApi();
      const base = (await api.getRecord(id('mail-1'))).current;
      const click = api.tagMail(id('mail-1'), base.id, base.content_hash, ['Clinic'], 't');
      await api.setKillSwitch(true, 'k');
      const r = await click;
      expect(r.label_actions.map((a) => a.action_type).sort()).toEqual(['mail.label_add', 'mail.label_remove']);
      expect(r.label_actions.every((a) => a.state === 'pending' || a.state === 'approved')).toBe(true);
    });
  });
}
