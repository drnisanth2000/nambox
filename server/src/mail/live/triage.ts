// Post-import background triage for ordinary (non-patient) mail:
// 1. Evaluates owner/learned rules and workspace patterns (`RulesService.evaluateMail`)
//    and creates idempotent content/action proposals for Approvals & Inbox.
// 2. Proposes PDF filing (`proposePdfFiling`) for ordinary mail with PDF attachments.
// Fail-closed: held/patient/PHI mail is never touched here.
import type { NamBoxApi, RecordView } from '../../../../web/src/api/contract.js';
import { classify } from '../../ai/gate/index.js';
import { proposePdfFiling, type AttachmentFetcher, type PdfFilingRule } from '../../pdf/index.js';
import type { RulesService } from '../../rules/RulesService.js';

export interface TriageImportedMailOptions {
  api: Pick<NamBoxApi, 'queryRecords' | 'createProposal' | 'createActionProposal'>;
  rules: Pick<RulesService, 'evaluateMail'>;
  attachmentFetcher?: AttachmentFetcher;
  pdfRules?: readonly PdfFilingRule[];
  defaultPdfFolder?: string;
  /** Maximum recent non-trashed mails to scan per triage pass (default 50). */
  limit?: number;
  /** Never receives mail contents or secrets. */
  onError?: (err: unknown) => void;
}

export interface TriageReport {
  scanned: number;
  ruleProposals: number;
  pdfProposals: number;
  failed: number;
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
  return atts.some((a) => (
    typeof a === 'object'
    && a !== null
    && typeof (a as { name?: unknown }).name === 'string'
    && (a as { name: string }).name.toLowerCase().endsWith('.pdf')
  ));
}

export async function triageImportedMail(o: TriageImportedMailOptions): Promise<TriageReport> {
  const report: TriageReport = { scanned: 0, ruleProposals: 0, pdfProposals: 0, failed: 0 };
  const page = await o.api.queryRecords({ kinds: ['mail'], limit: o.limit ?? 50 });

  for (const mail of page.rows) {
    if (mail.current.trashed || isHeldOrPhi(mail)) continue;
    report.scanned += 1;

    const sender = asString(mail.current.fields.sender);
    const recipient = asStringArray(mail.current.fields.recipients)[0];
    const subject = asString(mail.current.fields.title);

    // 1. Rules & workspace pattern suggestions -> idempotent proposals.
    try {
      const evaluated = await o.rules.evaluateMail({
        mail_id: mail.id,
        sender,
        ...(recipient ? { recipient } : {}),
        subject,
      });

      const currentTags = new Set(asStringArray(mail.current.fields.workspace_tags));
      const newTags = evaluated.choice.tags.filter((t) => !currentTags.has(t));
      if (newTags.length > 0) {
        const mergedTags = [...new Set([...currentTags, ...newTags])].sort();
        const key = `triage-tags:${mail.id}:${mergedTags.join(',')}`;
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
      o.onError?.(err);
    }

    // 2. PDF filing proposals for ordinary mail with PDF attachments.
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
        o.onError?.(err);
      }
    }
  }

  return report;
}
