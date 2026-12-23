// GB8 (V2-18..V2-22, V2-25): Plain-code (<2ms, $0 AI) daily workflow extractors & dispatcher.
import { performance } from 'node:perf_hooks';
import { type BankStatementExtraction, parseBankStatement } from './bankStatement.js';
import { type CompanyNetBankingExtraction, parseCompanyNetBanking } from './companyNetBanking.js';
import { type OpenLoopExtraction, parseActionLinkOpenLoop } from './openLoops.js';
import { type OtpOrSecurityExtraction, parseOtpOrSecurityAlert } from './otpSecurity.js';
import { type SubscriptionExtraction, parseSubscription } from './subscriptions.js';
import type { ExtractableMessage } from './types.js';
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
