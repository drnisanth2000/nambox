// B6, real OwnWrites for B2's GmailSync: recognises label changes that NamBox itself wrote
// (approved/committed mail.label_add and mail.label_remove action proposals) when they come back
// through Gmail sync as an echo, so sync makes no extra version.
import type { Sql } from 'postgres';
import { withTenant } from '../../db/tenant.js';
import type { GmailState } from '../in/import.js';
import type { OwnWrites } from './sync.js';

interface MailRow {
  record_id: string;
  gmail_state: GmailState | null;
  created_at: Date;
}

interface LabelActionRow {
  action_type: 'mail.label_add' | 'mail.label_remove';
  label: string;
}

export class DatabaseOwnWrites implements OwnWrites {
  constructor(private readonly o: { sql: Sql; tenantId: string }) {}

  async isOwnEcho(messageKey: string, observed: GmailState): Promise<boolean> {
    if (!Array.isArray(observed.labels)) return false;
    return withTenant(this.o.sql, this.o.tenantId, async (tx) => {
      const [mail] = await tx<MailRow[]>`
        SELECT r.id AS record_id, v.fields->'gmail_state' AS gmail_state, v.created_at
        FROM records r JOIN record_versions v ON v.id = r.current_version_id
        WHERE r.kind = 'mail' AND v.fields->'gmail'->>'message_key' = ${messageKey}
        LIMIT 1`;
      if (!mail || !mail.gmail_state) return false;
      // Only label changes can be echoed by tagMail; if read/starred/location changed in Gmail, sync it.
      if (mail.gmail_state.read !== observed.read
        || mail.gmail_state.starred !== observed.starred
        || mail.gmail_state.location !== observed.location) {
        return false;
      }

      const expected = new Set<string>((mail.gmail_state.labels ?? []).map((l) => l.toLowerCase()));
      const observedSorted = [...new Set(observed.labels!.map((l) => l.toLowerCase()))].sort();
      if (sameStringList([...expected].sort(), observedSorted)) return true;

      const actions = await tx<LabelActionRow[]>`
        SELECT action_type, params->>'label' AS label
        FROM action_proposals
        WHERE about_record_id = ${mail.record_id}
          AND state = 'approved'
          AND (outcome IS NULL OR (outcome = 'committed' AND decided_at >= ${mail.created_at}))
          AND action_type IN ('mail.label_add', 'mail.label_remove')
        ORDER BY created_at, id`;
      if (actions.length === 0) return false;

      for (const a of actions) {
        const label = a.label.trim().toLowerCase();
        if (a.action_type === 'mail.label_add') expected.add(label);
        else expected.delete(label);
        if (sameStringList([...expected].sort(), observedSorted)) return true;
      }
      return false;
    });
  }
}

function sameStringList(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((v, i) => v === b[i]);
}
