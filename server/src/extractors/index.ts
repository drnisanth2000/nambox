// GB8 (V2-18..V2-22, V2-25): Plain-code (<2ms, $0 AI) daily workflow extractors & dispatcher.
import { randomUUID } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import type { NamBoxApi, Proposal } from '../../../web/src/api/contract.js';
import { type BankStatementExtraction, parseBankStatement } from './bankStatement.js';
import { type CompanyNetBankingExtraction, parseCompanyNetBanking } from './companyNetBanking.js';
import { type OpenLoopExtraction, parseActionLinkOpenLoop } from './openLoops.js';
import { type OtpOrSecurityExtraction, parseOtpOrSecurityAlert } from './otpSecurity.js';
import { type SubscriptionExtraction, parseSubscription } from './subscriptions.js';
import type { CanonicalFieldsPatch, ExtractableMessage } from './types.js';
import { type PersonalUpiExtraction, parsePersonalUpi } from './upi.js';

export * from './bankStatement.js';
export * from './companyNetBanking.js';
export * from './composeEmail.js';
export * from './openLoops.js';
export * from './otpSecurity.js';
export * from './readDigest.js';
export * from './subscriptions.js';
export * from './types.js';
export * from './upi.js';

export interface ZeroAiExtractionBundle {
  elapsed_ms: number;
  ai_calls: 0;
  bank_statement: BankStatementExtraction | null;
  personal_upi: PersonalUpiExtraction | null;
  company_netbanking: CompanyNetBankingExtraction | null;
  subscription: SubscriptionExtraction | null;
  otp_or_security: OtpOrSecurityExtraction | null;
  open_loop: OpenLoopExtraction | null;
}

/**
 * Runs all GB8 plain-code zero-AI extractors in one synchronous pass (<2ms).
 * Every matched extractor returns canonical `records`/`record_versions` fields (zero duplicate tables).
 */
export function runZeroAiExtractors(
  msg: ExtractableMessage,
  opts: { trustedActionDomains?: readonly string[] } = {},
): ZeroAiExtractionBundle {
  const start = performance.now();
  const otpOrSecurity = parseOtpOrSecurityAlert(msg);
  const bankStatement = parseBankStatement(msg);
  const personalUpi = parsePersonalUpi(msg);
  const companyNetBanking = parseCompanyNetBanking(msg);
  const subscription = parseSubscription(msg);
  const openLoop = parseActionLinkOpenLoop(msg, {
    ...(opts.trustedActionDomains ? { trustedDomains: opts.trustedActionDomains } : {}),
  });
  const elapsedMs = Number((performance.now() - start).toFixed(3));

  return {
    elapsed_ms: elapsedMs,
    ai_calls: 0,
    bank_statement: bankStatement,
    personal_upi: personalUpi,
    company_netbanking: companyNetBanking,
    subscription,
    otp_or_security: otpOrSecurity,
    open_loop: openLoop,
  };
}

/**
 * Merges matched canonical fields from a ZeroAiExtractionBundle in priority order
 * (Security Alert / OTP > Personal UPI / Company NetBanking > Bank Statement > Subscription > Open Loop).
 */
export function mergeExtractedCanonicalFields(bundle: ZeroAiExtractionBundle): {
  matched_kinds: string[];
  fields: CanonicalFieldsPatch;
} {
  const matched_kinds: string[] = [];
  const fields: CanonicalFieldsPatch = {};
  const ordered: Array<[string, CanonicalFieldsPatch | undefined]> = [
    ['open_loop', bundle.open_loop?.canonical_fields],
    ['subscription', bundle.subscription?.canonical_fields],
    ['bank_statement', bundle.bank_statement?.canonical_fields],
    ['company_netbanking', bundle.company_netbanking?.canonical_fields],
    ['personal_upi', bundle.personal_upi?.canonical_fields],
    ['otp_or_security', bundle.otp_or_security?.canonical_fields],
  ];
  for (const [label, patch] of ordered) {
    if (!patch) continue;
    matched_kinds.push(label);
    Object.assign(fields, patch);
  }
  return { matched_kinds, fields };
}

/**
 * Submits an approval-gated §11 canonical record proposal applying matched zero-AI extraction fields
 * onto a canonical `records`/`record_versions` entry (never auto-applying without approval).
 */
export async function proposeExtractedFields(
  records: Pick<NamBoxApi, 'createProposal'>,
  input: {
    recordId: string;
    baseVersionId: string;
    bundle: ZeroAiExtractionBundle;
    idempotencyKey?: string;
  },
): Promise<Proposal | null> {
  const { matched_kinds, fields } = mergeExtractedCanonicalFields(input.bundle);
  if (matched_kinds.length === 0) return null;
  const nonNullSet: CanonicalFieldsPatch = {};
  for (const [k, v] of Object.entries(fields)) {
    if (v !== null && v !== undefined) {
      nonNullSet[k] = v;
    }
  }
  if (Object.keys(nonNullSet).length === 0) return null;
  return records.createProposal(
    {
      origin: 'rule',
      rationale: `Zero-AI extraction matched: ${matched_kinds.join(', ')}`,
      items: [
        {
          record_id: input.recordId,
          base_version_id: input.baseVersionId,
          set: nonNullSet,
        },
      ],
    },
    input.idempotencyKey ?? `extract-${input.recordId}-${randomUUID()}`,
  );
}
