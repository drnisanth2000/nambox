// Synthetic fixtures only. Titles are invented labels; personal values are bracketed placeholders.
import type {
  ActionProposal, ActionType, AuditEvent, FacetChange, FacetDef, Fields, Proposal, ProposalItem,
  ProposalOrigin, Registry, Version,
} from '../contract';
import { actionHash, contentHash } from '../hash';
import type { Store } from './store';

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

function facet(def: Partial<FacetDef> & Pick<FacetDef, 'key' | 'label' | 'type' | 'applies_to'>): FacetDef {
  return { cardinality: 'one', required: false, sensitivity: 'normal', origin: 'core', retired_at: null, ...def };
}

function options(...keys: string[]) {
  return keys.map((key, i) => ({ key, label: key, position: i + 1 }));
}

const registry: Registry = {
  kinds: [{ key: 'matter', label: 'Matter' }, { key: 'inbox_item', label: 'Inbox item' }, { key: 'mail', label: 'Mail' }],
  packs: [],
  facets: [
    facet({ key: 'title', label: 'Title', type: 'text', required: true, applies_to: ['matter', 'inbox_item', 'mail'] }),
    facet({ key: 'stage', label: 'Stage', type: 'select', options: options('drafting', 'sent', 'signed'), applies_to: ['matter'] }),
    facet({ key: 'due', label: 'Due', type: 'date', applies_to: ['matter'] }),
    facet({ key: 'next_step', label: 'Next step', type: 'text', applies_to: ['matter'] }),
    facet({ key: 'contact_note', label: 'Contact note', type: 'text', sensitivity: 'sensitive', applies_to: ['matter'] }),
    facet({ key: 'clinical_note', label: 'Clinical note', type: 'long_text', sensitivity: 'phi', applies_to: ['matter'] }),
    facet({ key: 'source', label: 'Source', type: 'select', options: options('email', 'file', 'link', 'text'), applies_to: ['inbox_item'] }),
    facet({ key: 'triage', label: 'Triage', type: 'select', options: options('untriaged', 'sorted'), applies_to: ['inbox_item'] }),
    facet({ key: 'arrived', label: 'Arrived', type: 'date', applies_to: ['inbox_item'] }),
    // PROVISIONAL: mail facets for the first release (A7); B1 settles them.
    facet({ key: 'sender', label: 'Sender', type: 'email', sensitivity: 'sensitive', applies_to: ['mail'] }),
    facet({ key: 'workspace_tags', label: 'Workspaces', type: 'multi_select', cardinality: 'many',
      options: options('Company', 'College', 'Clinic'), applies_to: ['mail'] }),
    // V2-18..V2-22 / GB9 canonical LifeMap & Outbox facets (additive, optional).
    facet({ key: 'kept_summary', label: 'Kept Summary', type: 'text', applies_to: ['matter', 'inbox_item', 'mail'] }),
    facet({ key: 'waiting_on', label: 'Waiting On', type: 'text', applies_to: ['matter', 'inbox_item', 'mail'] }),
    facet({ key: 'due_at', label: 'Due At', type: 'datetime', applies_to: ['matter', 'inbox_item', 'mail'] }),
    facet({ key: 'completed_at', label: 'Completed At', type: 'datetime', applies_to: ['matter', 'inbox_item', 'mail'] }),
    facet({ key: 'loop_status', label: 'Open Loop Status', type: 'text', applies_to: ['matter', 'inbox_item', 'mail'] }),
    facet({ key: 'record_kind', label: 'Record Kind', type: 'text', applies_to: ['matter', 'inbox_item', 'mail'] }),
    facet({ key: 'workspaces', label: 'Canonical Workspaces', type: 'text', cardinality: 'many', applies_to: ['matter', 'inbox_item', 'mail'] }),
    facet({ key: 'tags', label: 'Tags', type: 'text', cardinality: 'many', applies_to: ['matter', 'inbox_item', 'mail'] }),
    facet({ key: 'upi_note', label: 'UPI Note', type: 'text', applies_to: ['mail'] }),
    facet({ key: 'upi_category', label: 'UPI Category', type: 'text', applies_to: ['mail'] }),
  ],
};

export async function buildFixtures(now: Date): Promise<Store> {
  const at = (offsetMs: number) => new Date(now.getTime() + offsetMs).toISOString();
  const day = (offsetDays: number) => at(offsetDays * DAY).slice(0, 10);

  const store: Store = {
    account: { display_name: '[YOUR NAME]', initials: 'YN' },
    registry: structuredClone(registry),
    records: new Map(),
    versions: new Map(),
    proposals: new Map(),
    actionProposals: new Map(),
    audit: [],
    killSwitch: { on: false, changed_at: null },
    idempotency: new Map(),
    rules: new Map(),
    study: new Map(),
    decodeMismatches: new Map(),
    budgets: {
      ordinary: { limit_usd: 50, spent_usd: 12.4, warn_at: 0.8, paused: false },
      study: { limit_usd: 50, spent_usd: 50, warn_at: 0.8, paused: true },
      questions: [{ budget: 'study', asked_at: at(-2 * HOUR) }],
    },
    setup: { done: false, workspaces: [], pdf_folders: [] },
    devices: new Map(),
  };

  async function addRecord(id: string, kind: string, history: { fields: Fields; ageDays: number }[]) {
    let parent: string | null = null;
    for (const [i, step] of history.entries()) {
      const vid = `${id}-v${i + 1}`;
      const version: Version = {
        id: vid, record_id: id, seq: i + 1, parent_version_id: parent, fields: step.fields, body: '',
        trashed: false, content_hash: await contentHash({ record_id: id, kind, fields: step.fields, body: '', trashed: false }),
        created_at: at(-step.ageDays * DAY), created_by: i === 0 ? 'rule.intake' : 'owner',
        source: i === 0 ? 'create' : 'owner_edit',
      };
      store.versions.set(vid, version);
      parent = vid;
    }
    store.records.set(id, { id, kind, current_version_id: parent! });
  }

  const matter = (title: string, stage: string, due: string, next_step: string): Fields => ({
    title, stage, due, next_step, contact_note: '[CONTACT NOTE]',
  });

  await addRecord('matter-1', 'matter', [{ fields: matter('Lease counter-offer', 'drafting', day(0), 'Review the clauses'), ageDays: 5 }]);
  await addRecord('matter-2', 'matter', [
    { fields: matter('Repeat bloods follow-up', 'drafting', day(2), 'Ask the lab for the results'), ageDays: 6 },
    { fields: matter('Repeat bloods follow-up', 'sent', day(0), 'Chase the lab'), ageDays: 2 },
  ]);
  await addRecord('matter-3', 'matter', [{ fields: matter('Clinic rota review', 'drafting', day(3), 'Draft the new rota'), ageDays: 4 }]);
  await addRecord('matter-4', 'matter', [{ fields: matter('Supplier contract renewal', 'sent', day(7), 'Wait for the reply'), ageDays: 9 }]);
  await addRecord('matter-5', 'matter', [
    { fields: matter('Insurance renewal paperwork', 'sent', day(-4), 'Sign the form'), ageDays: 12 },
    { fields: matter('Insurance renewal paperwork', 'signed', day(-2), 'File the copy'), ageDays: 3 },
  ]);
  await addRecord('matter-6', 'matter', [{ fields: matter('Equipment quote comparison', 'drafting', day(14), 'Collect two more quotes'), ageDays: 1 }]);

  const inbox = (title: string, source: string, triage: string, arrivedDaysAgo: number): Fields => ({
    title, source, triage, arrived: day(-arrivedDaysAgo),
  });
  await addRecord('inbox-1', 'inbox_item', [{ fields: inbox('Scanned lab letter', 'file', 'untriaged', 0), ageDays: 0 }]);
  await addRecord('inbox-2', 'inbox_item', [{ fields: inbox('Webinar invitation', 'email', 'untriaged', 0), ageDays: 0 }]);
  await addRecord('inbox-3', 'inbox_item', [{ fields: inbox('Article to read later', 'link', 'untriaged', 1), ageDays: 1 }]);
  await addRecord('inbox-4', 'inbox_item', [
    { fields: inbox('Reminder note', 'text', 'untriaged', 3), ageDays: 3 },
    { fields: inbox('Reminder note', 'text', 'sorted', 3), ageDays: 2 },
  ]);
  await addRecord('inbox-5', 'inbox_item', [{ fields: inbox('Parking receipt', 'file', 'sorted', 4), ageDays: 4 }]);

  async function item(recordId: string, set: Fields): Promise<ProposalItem> {
    const rec = store.records.get(recordId)!;
    const base = store.versions.get(rec.current_version_id)!;
    const fields = { ...base.fields, ...set };
    const changes: FacetChange[] = Object.keys(set).map((f) => ({ facet: f, old: base.fields[f], new: set[f] }));
    return {
      record_id: recordId, kind: rec.kind, base_version_id: base.id, base_content_hash: base.content_hash,
      fields, body: base.body, trashed: base.trashed,
      content_hash: await contentHash({ record_id: recordId, kind: rec.kind, fields, body: base.body, trashed: base.trashed }),
      changes,
    };
  }

  function addProposal(p: Pick<Proposal, 'id' | 'origin' | 'rationale' | 'items'> & Partial<Proposal>) {
    const proposal: Proposal = {
      state: 'pending', on_behalf_of: null, expires_at: at(7 * DAY), created_at: at(-10 * MINUTE),
      decided_at: null, owner_note: null, ...p,
    };
    store.proposals.set(proposal.id, proposal);
  }
  const rule: ProposalOrigin = 'rule';

  addProposal({
    id: 'proposal-1', origin: rule, rationale: 'Mail from the clinic marks this matter as sent.',
    created_at: at(-10 * MINUTE), items: [await item('matter-3', { stage: 'sent' })],
  });
  addProposal({
    id: 'proposal-2', origin: 'agent', on_behalf_of: 'hermes.triage',
    rationale: 'The supplier replied with a new date.', created_at: at(-20 * MINUTE),
    items: [await item('matter-4', { due: day(10) })],
  });
  addProposal({
    id: 'proposal-3', origin: rule, rationale: 'Three matters match the weekly stage rule.',
    created_at: at(-30 * MINUTE),
    items: [
      await item('matter-1', { stage: 'sent' }),
      await item('matter-2', { stage: 'signed' }),
      await item('matter-6', { stage: 'sent' }),
    ],
  });
  addProposal({
    id: 'proposal-4', origin: rule, rationale: 'Left pending past its expiry.',
    created_at: at(-8 * DAY), expires_at: at(-1 * HOUR),
    items: [await item('matter-5', { next_step: 'Archive the paperwork' })],
  });

  async function addAction(a: {
    id: string; type: ActionType; params: Record<string, unknown>; origin: ActionProposal['origin'];
    rationale: string; about: string | null; createdMinutesAgo: number;
    decided?: { outcome: 'committed' | 'failed'; receipt: Record<string, unknown>; error?: string };
  }) {
    const created = -a.createdMinutesAgo * MINUTE;
    store.actionProposals.set(a.id, {
      id: a.id, action_type: a.type, params: a.params, action_hash: await actionHash(a.type, a.params),
      state: a.decided ? 'approved' : 'pending', origin: a.origin,
      on_behalf_of: a.origin === 'agent' ? 'hermes.triage' : null, rationale: a.rationale,
      expires_at: at(created + DAY), about_record_id: a.about, created_at: at(created),
      decided_at: a.decided ? at(created + 5 * MINUTE) : null,
      outcome: a.decided?.outcome ?? null, receipt: a.decided?.receipt ?? null, owner_note: null,
    });
    if (a.decided) {
      const hash = await actionHash(a.type, a.params);
      const event: AuditEvent = {
        id: `audit-${a.id}`, at: at(created + 5 * MINUTE), actor: 'owner', action: a.type,
        proposal_id: null, action_proposal_id: a.id, record_ids: a.about ? [a.about] : [],
        outcome: a.decided.outcome, content_hash: hash, reason: a.decided.error ?? null, receipt: a.decided.receipt,
      };
      store.audit.push(event);
    }
  }

  await addAction({ id: 'action-1', type: 'browser.open', params: { url: '[LINK]' }, origin: 'agent',
    rationale: 'Open the supplier portal to check the reply.', about: 'matter-4', createdMinutesAgo: 5 });
  await addAction({ id: 'action-2', type: 'archive.copy', params: { record_id: 'matter-5', destination: '[ARCHIVE FOLDER]' },
    origin: 'rule', rationale: 'Signed matters are copied to the archive.', about: 'matter-5', createdMinutesAgo: 15 });
  await addAction({ id: 'action-3', type: 'email.send',
    params: { to: '[LAB ADDRESS]', subject: 'Repeat bloods follow-up', body: '[MESSAGE TEXT]' },
    origin: 'rule', rationale: 'Chase the lab for the results.', about: 'matter-2', createdMinutesAgo: 25 });
  await addAction({ id: 'action-4', type: 'archive.copy', params: { record_id: 'matter-5', destination: '[ARCHIVE FOLDER]' },
    origin: 'rule', rationale: 'Copy the earlier paperwork.', about: 'matter-5', createdMinutesAgo: 600,
    decided: { outcome: 'committed', receipt: { copied: 1, destination: '[ARCHIVE FOLDER]' } } });
  await addAction({ id: 'action-5', type: 'email.send',
    params: { to: '[LAB ADDRESS]', subject: 'Earlier request', body: '[MESSAGE TEXT]' },
    origin: 'rule', rationale: 'Send the earlier request.', about: 'matter-2', createdMinutesAgo: 900,
    decided: { outcome: 'failed', error: 'the mail provider refused the connection',
      receipt: { provider: 'stand-in', response: 'connection refused' } } });

  // First-release fixtures (A7). Addresses are example.test placeholders, never real ones.
  const mail = (title: string, sender: string, tags: string[]): Fields => ({ title, sender, workspace_tags: tags });
  await addRecord('mail-1', 'mail', [{ fields: mail('Invoice for November', 'billing@vendor.example.test', ['Company']), ageDays: 1 }]);
  await addRecord('mail-2', 'mail', [{ fields: mail('Timetable change', 'office@college.example.test', []), ageDays: 0 }]);
  await addRecord('mail-3', 'mail', [{ fields: mail('Weekly newsletter', 'news@list.example.test', []), ageDays: 0 }]);

  store.rules.set('rule-1', { id: 'rule-1', name: 'Vendor bills go to Company', source: 'owner', enabled: true,
    when: { sender: 'billing@vendor.example.test' }, then: { add_tags: ['Company'] }, created_at: at(-3 * DAY) });
  store.rules.set('rule-2', { id: 'rule-2', name: 'College office goes to College', source: 'learned', enabled: true,
    when: { sender: 'office@college.example.test' }, then: { add_tags: ['College'] }, created_at: at(-1 * DAY) });

  store.study.set('mail-2', { mail_id: 'mail-2', in_study: true, blind: false, left_source: 'ai',
    rules_choice: { tags: ['College'], action: 'keep' }, ai_choice: { tags: ['College'], action: 'reply' }, decided: null });
  store.study.set('mail-3', { mail_id: 'mail-3', in_study: true, blind: true, left_source: 'rules',
    rules_choice: { tags: [], action: 'trash' }, ai_choice: { tags: [], action: 'archive' }, decided: null });

  store.decodeMismatches.set('decode-1', { id: 'decode-1', mail_id: 'mail-2',
    sent: 'PERSON_1 (role: office) asks ORG_1 (role: college) about the timetable.',
    answer: 'Reply to PERSON_3 and confirm the new slot.', unmatched_code: 'PERSON_3',
    candidates: ['[COLLEGE OFFICE]', '[YOUR NAME]'], state: 'open' });

  store.devices.set('device-1', { id: 'device-1', name: '[YOUR MAC]', paired_at: at(-5 * DAY),
    last_seen_at: at(-10 * MINUTE), revoked_at: null });

  return store;
}
