// Post-import background triage for ordinary (non-patient) mail:
// 1. Evaluates owner/learned rules and workspace patterns (`RulesService.evaluateMail`)
//    and creates idempotent content/action proposals for Approvals & Inbox.
// 2. Proposes PDF filing (`proposePdfFiling`) for ordinary mail with PDF attachments.
// Fail-closed: held/patient/PHI mail is never touched here.
import { createHash } from 'node:crypto';
import type { NamBoxApi, RecordView } from '../../../../web/src/api/contract.js';
import { classify } from '../../ai/gate/index.js';
import { proposePdfFiling, type AttachmentFetcher, type PdfFilingRule } from '../../pdf/index.js';
import type { RulesService } from '../../rules/RulesService.js';
import type { EvaluationResult } from '../../rules/types.js';

export interface TriageImportedMailOptions {
  api: Pick<NamBoxApi, 'getRecord' | 'createProposal' | 'createActionProposal'>;
  rules: Pick<RulesService, 'evaluateMail'>;
  /** Exact record IDs of newly imported ordinary mails from the current import pass. */
  mailIds: readonly string[];
  attachmentFetcher?: AttachmentFetcher;
  pdfRules?: readonly PdfFilingRule[];
  defaultPdfFolder?: string;
  /** Optional Presidio + OpenRouter AI suggestion hook for ordinary mail. */
  suggestAi?: (
    mail: RecordView,
    rulesResult: EvaluationResult,
  ) => Promise<{ proposalsCreated: number; studyEnrolled?: boolean; studyDeferred?: boolean }>;
  /** Never receives mail contents or secrets. */
  onError?: (err: unknown) => void;
}

export interface TriageReport {
  scanned: number;
  ruleProposals: number;
  aiProposals: number;
  pdfProposals: number;
  failed: number;
  failedIds: string[];
}

function asString(v: unknown): string {
  return typeof v === 'string' ? v : '';
}

function asStringArray(v: unknown): string[] {
  return Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : [];
}

function isHeldOrPhi(mail: RecordView): boolean {
  return typeof mail.current.fields.held === 'string' || mail.current.fields.sensitivity === 'phi';
}

function hasPdfAttachment(mail: RecordView): boolean {
  const atts = mail.current.fields.attachments;
  if (!Array.isArray(atts)) return false;
  return atts.some((a) => {
    if (typeof a !== 'object' || a === null) return false;
    const rec = a as { name?: unknown; type?: unknown };
    const name = typeof rec.name === 'string' ? rec.name.toLowerCase() : '';
    const type = typeof rec.type === 'string' ? rec.type.toLowerCase() : '';
    return name.endsWith('.pdf') || type === 'application/pdf';
  });
}

export async function triageImportedMail(o: TriageImportedMailOptions): Promise<TriageReport> {
  const report: TriageReport = { scanned: 0, ruleProposals: 0, aiProposals: 0, pdfProposals: 0, failed: 0, failedIds: [] };
  const uniqueIds = [...new Set(o.mailIds)];

  for (const id of uniqueIds) {
    let mail: RecordView;
    try {
      mail = await o.api.getRecord(id);
    } catch (err) {
      report.failed += 1;
      report.failedIds.push(id);
      o.onError?.(err);
      continue;
    }
    if (mail.kind !== 'mail' || mail.current.trashed || isHeldOrPhi(mail)) continue;
    report.scanned += 1;
    let mailFailed = false;

    const sender = asString(mail.current.fields.sender);
    const recipients = asStringArray(mail.current.fields.to);
    const recipient = recipients.length > 0 ? recipients.join(', ') : undefined;
    const subject = asString(mail.current.fields.title);

    // 1. Evaluate Rules & workspace patterns first (read-only).
    // Pass the full comma-separated recipient list in one evaluateMail() call so
    // matcher.ts preserves owner-over-learned precedence while matching secondary recipients.
    let evaluated: EvaluationResult | null = null;
    try {
      evaluated = await o.rules.evaluateMail({
        mail_id: mail.id,
        sender,
        ...(recipient ? { recipient } : {}),
        subject,
      });
    } catch (err) {
      report.failed += 1;
      mailFailed = true;
      o.onError?.(err);
    }

    // 2. Presidio + OpenRouter AI suggestions + Study enrollment (opt-in).
    // Run BEFORE publishing Rules proposals so mail enrolled in (or deferred for) the blind Study
    // suppresses both Rules and AI Approvals cards, keeping the side-by-side comparison strictly blind.
    let suppressRulesForStudy = false;
    if (o.suggestAi && evaluated) {
      try {
        const aiRes = await o.suggestAi(mail, evaluated);
        report.aiProposals += aiRes.proposalsCreated;
        suppressRulesForStudy = aiRes.studyEnrolled === true || aiRes.studyDeferred === true;
      } catch (err) {
        report.failed += 1;
        mailFailed = true;
        // Fail closed on blinding: a retryable AI failure must not leak unblinded Rules cards
        // before Study enrollment resolves on retry.
        suppressRulesForStudy = true;
        o.onError?.(err);
      }
    }

    // 3. Outside Study: publish Rules proposals (idempotent).
    if (evaluated && !suppressRulesForStudy) {
      try {
        const currentTags = new Set(asStringArray(mail.current.fields.workspace_tags));
        const newTags = evaluated.choice.tags.filter((t) => !currentTags.has(t)).sort();
        if (newTags.length > 0) {
          const mergedTags = [...new Set([...currentTags, ...newTags])].sort();
          const tagHash = createHash('sha256').update(newTags.join(',')).digest('hex').slice(0, 16);
          const key = `triage-tags:${mail.id}:${mail.current.id}:${tagHash}`;
          const rationale = evaluated.tags_authority === 'owner'
            ? 'Rule match: add workspace tag'
            : evaluated.tags_authority === 'learned'
              ? 'Learned rule: add workspace tag'
              : 'Workspace pattern: add workspace tag';
          await o.api.createProposal(
            {
              origin: 'rule',
              rationale,
              items: [{
                record_id: mail.id,
                base_version_id: mail.current.id,
                set: { workspace_tags: mergedTags },
              }],
            },
            key,
          );
          report.ruleProposals += 1;
        }
      } catch (err) {
        report.failed += 1;
        mailFailed = true;
        o.onError?.(err);
      }

      // Only body-less deterministic actions (archive / trash) can be auto-proposed without drafting.
      // `reply` rules intentionally wait for owner/AI reply composition so blank replies are never proposed.
      try {
        if (evaluated.choice.action === 'archive' || evaluated.choice.action === 'trash') {
          const actionType = evaluated.choice.action === 'archive' ? 'mail.archive' : 'mail.trash';
          const key = `triage-action:${mail.id}:${actionType}`;
          const rationale = evaluated.action_authority === 'owner'
            ? `Rule match: ${evaluated.choice.action} mail`
            : `Learned rule: ${evaluated.choice.action} mail`;
          await o.api.createActionProposal(
            actionType,
            { mail_id: mail.id },
            rationale,
            mail.id,
            key,
          );
          report.ruleProposals += 1;
        }
      } catch (err) {
        report.failed += 1;
        mailFailed = true;
        o.onError?.(err);
      }
    }

    // 3. PDF filing proposals for ordinary mail with PDF attachments.
    if (o.attachmentFetcher && hasPdfAttachment(mail)) {
      try {
        const cards = await proposePdfFiling({
          api: o.api as NamBoxApi,
          mail,
          fetcher: o.attachmentFetcher,
          rules: o.pdfRules ?? [],
          defaultFolder: o.defaultPdfFolder ?? 'Documents/Inbox',
          idempotencyKeyPrefix: `triage-pdf:${mail.id}`,
          classifyPdfText: async (text) => classify({
            from: sender,
            subject,
            body: text,
            attachmentNames: [],
          }).verdict,
        });
        report.pdfProposals += cards.length;
      } catch (err) {
        report.failed += 1;
        mailFailed = true;
        o.onError?.(err);
      }
    }

    if (mailFailed) {
      report.failedIds.push(id);
    }
  }

  return report;
}
