// B5, Clean-up list sender learning (design §6):
// - A sender the owner always leaves ticked gets an "always clean up" rule offered.
// - A sender the owner keeps unticking stops being suggested for Clean-up.
// Stored per tenant as versioned, audited records under RLS (no extra schema migration needed).
import type { Sql, TransactionSql } from 'postgres';
import { changeRecord, createRecord, type VersionContent } from '../db/records.js';
import { withTenant } from '../db/tenant.js';

const PREF_KIND = 'cleanup_sender_preference';
const SYSTEM = { id: null, kind: 'system' } as const;

export interface OfferedCleanupRule {
  kind: 'always_clean_up';
  sender: string;
  name: string;
  when: { sender: string };
  then: { action: 'trash' };
}

export interface CleanupFeedbackItem {
  sender: string;
  /** True when the owner left the mail ticked in the approved Clean-up batch; false when unticked. */
  ticked: boolean;
}

export interface CleanupFeedbackResult {
  offeredRules: OfferedCleanupRule[];
  suppressedSenders: string[];
}

interface PrefRow {
  record_id: string;
  version_id: string;
  fields: {
    sender?: string;
    ticked_count?: number;
    unticked_count?: number;
    rule_offered?: boolean;
    suppressed?: boolean;
  };
}

export class CleanupPreferenceStore {
  private readonly offerThreshold: number;
  private readonly suppressThreshold: number;

  constructor(private readonly o: {
    sql: Sql;
    tenantId: string;
    /** Number of times a sender is left ticked (with no unticks) before offering "always clean up". */
    offerThreshold?: number;
    /** Number of times a sender is unticked before stopping Clean-up suggestions for it. */
    suppressThreshold?: number;
  }) {
    this.offerThreshold = o.offerThreshold ?? 2;
    this.suppressThreshold = o.suppressThreshold ?? 2;
    if (!Number.isInteger(this.offerThreshold) || this.offerThreshold < 1) {
      throw new RangeError('offerThreshold must be a positive integer');
    }
    if (!Number.isInteger(this.suppressThreshold) || this.suppressThreshold < 1) {
      throw new RangeError('suppressThreshold must be a positive integer');
    }
  }

  /** Records ticked and unticked senders from a Clean-up batch, returning any newly offered rules or suppressions. */
  async recordFeedback(items: CleanupFeedbackItem[]): Promise<CleanupFeedbackResult> {
    // Aggregate per normalized sender so each sender record gets at most one version per transaction
    // (satisfying the deferred record_versions_current trigger) and lock in deterministic sorted order.
    const aggregated = new Map<string, { ticked: number; unticked: number }>();
    for (const raw of items) {
      const sender = raw.sender.trim().toLowerCase();
      if (!sender) continue;
      const entry = aggregated.get(sender) ?? { ticked: 0, unticked: 0 };
      if (raw.ticked) entry.ticked += 1;
      else entry.unticked += 1;
      aggregated.set(sender, entry);
    }

    const sortedSenders = [...aggregated.keys()].sort();
    const offeredRules: OfferedCleanupRule[] = [];
    const suppressedSenders: string[] = [];
    if (sortedSenders.length === 0) return { offeredRules, suppressedSenders };

    await withTenant(this.o.sql, this.o.tenantId, async (tx) => {
      // Acquire all sender advisory locks in sorted order BEFORE any record/audit writes to prevent AB-BA deadlocks.
      for (const sender of sortedSenders) {
        await tx`SELECT pg_advisory_xact_lock(hashtextextended(${`${this.o.tenantId}:cleanup-pref:${sender}`}, 0))`;
      }

      for (const sender of sortedSenders) {
        const delta = aggregated.get(sender)!;
        const existing = await this.load(tx, sender);
        const tickedCount = (existing?.fields.ticked_count ?? 0) + delta.ticked;
        const untickedCount = (existing?.fields.unticked_count ?? 0) + delta.unticked;
        const previouslyOffered = existing?.fields.rule_offered === true;
        const previouslySuppressed = existing?.fields.suppressed === true;

        const suppressed = previouslySuppressed || untickedCount >= this.suppressThreshold;
        const shouldOfferNow = !previouslyOffered && !suppressed && untickedCount === 0
          && tickedCount >= this.offerThreshold;
        const ruleOffered = previouslyOffered || shouldOfferNow;

        const content: VersionContent = {
          fields: {
            title: `Clean-up preference: ${sender}`,
            sender,
            ticked_count: tickedCount,
            unticked_count: untickedCount,
            rule_offered: ruleOffered,
            suppressed,
          },
          body: '',
          attachments: [],
          trashed: false,
        };
        if (existing) {
          await changeRecord(tx, this.o.tenantId, {
            recordId: existing.record_id,
            baseVersionId: existing.version_id,
            content,
            actor: SYSTEM,
            source: 'system',
            action: 'cleanup.feedback',
          });
        } else {
          await createRecord(tx, this.o.tenantId, {
            kind: PREF_KIND,
            content,
            actor: SYSTEM,
            source: 'system',
            action: 'cleanup.feedback',
          });
        }

        if (shouldOfferNow) {
          offeredRules.push({
            kind: 'always_clean_up',
            sender,
            name: `Always clean up mail from ${sender}`,
            when: { sender },
            then: { action: 'trash' },
          });
        }
        if (suppressed && !previouslySuppressed) {
          suppressedSenders.push(sender);
        }
      }
    });

    return { offeredRules, suppressedSenders };
  }

  /** Returns false once the owner has kept unticking this sender. */
  async shouldSuggest(sender: string): Promise<boolean> {
    const normalized = sender.trim().toLowerCase();
    if (!normalized) return false;
    return withTenant(this.o.sql, this.o.tenantId, async (tx) => {
      const row = await this.load(tx, normalized);
      return row?.fields.suppressed !== true;
    });
  }

  private async load(tx: TransactionSql, sender: string): Promise<PrefRow | undefined> {
    const [row] = await tx<PrefRow[]>`
      SELECT r.id AS record_id, v.id AS version_id, v.fields
      FROM records r JOIN record_versions v ON v.id = r.current_version_id
      WHERE r.kind = ${PREF_KIND} AND v.fields->>'sender' = ${sender}
      LIMIT 1`;
    return row;
  }
}
