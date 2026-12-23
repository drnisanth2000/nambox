// GB8 (V2-22, V2-36): Plain-code (<1ms, $0 AI) OTP vs. Security Alert splitter.
// HARD INVARIANT: Red Security Alerts (Unrecognized Login, Password Changed, 2FA Changed, etc.)
// are NEVER batched with disposable OTPs — even when a message also contains digits/codes.
import { type CanonicalFieldsPatch, type ExtractableMessage } from './types.js';

export type SecurityAlertCategory =
  | 'unrecognized_login'
  | 'password_changed'
  | 'mfa_changed'
  | 'recovery_changed'
  | 'suspicious_activity';

export interface DisposableOtpExtraction {
  matched: true;
  kind: 'disposable_otp';
  severity: 'low';
  badge: 'neutral';
  batchable: true;
  never_batch_with_otp: false;
  otp_digits_length: number;
  expires_minutes: number | null;
  issuer: string;
  fast_path_action: 'ignore_and_bin';
  canonical_fields: CanonicalFieldsPatch;
}

export interface SecurityAlertExtraction {
  matched: true;
  kind: 'security_alert';
  severity: 'critical';
  badge: 'red';
  batchable: false;
  never_batch_with_otp: true;
  alert_category: SecurityAlertCategory;
  alert_label: string;
  issuer: string;
  fast_path_action: 'review_required';
  canonical_fields: CanonicalFieldsPatch;
}

export type OtpOrSecurityExtraction = DisposableOtpExtraction | SecurityAlertExtraction;

const SECURITY_ALERT_PATTERNS: Array<{ re: RegExp; category: SecurityAlertCategory; label: string }> = [
  {
    re: /\b(?:unrecogni[sz]ed\s+(?:login|log-?in|sign-?in|device)\b|new\s+(?:login|sign-?in)\s+(?:from|on|detected)\b|(?:login|sign-?in)\s+from\s+a\s+new\s+device\b|unknown\s+(?:device|location)\s+(?:login|sign-?in)\b|was\s+this\s+you\?)/i,
    category: 'unrecognized_login',
    label: 'Unrecognized Login',
  },
  {
    re: /\b(?:password\s+(?:was\s+|has\s+(?:been\s+)?)?(?:changed|reset|updated)|your\s+password\s+has\s+(?:been\s+)?(?:changed|reset|updated)|pin\s+(?:was\s+|has\s+(?:been\s+)?)?changed)\b/i,
    category: 'password_changed',
    label: 'Password Changed',
  },
  {
    re: /\b(?:2fa|two-?factor(?:\s+authentication)?|multi-?factor(?:\s+authentication)?|authenticator|passkey|security\s+key)\s+(?:was\s+|has\s+been\s+|is\s+)?(?:disabled|removed|changed|turned\s+off|enrolled)\b/i,
    category: 'mfa_changed',
    label: '2FA / Passkey Changed',
  },
  {
    re: /\b(?:recovery\s+(?:email|phone|address)|backup\s+email)\s+(?:was\s+|has\s+been\s+)?(?:changed|updated|added|removed)\b/i,
    category: 'recovery_changed',
    label: 'Recovery Contact Changed',
  },
  {
    re: /\b(?:critical\s+security\s+alert|suspicious\s+(?:activity|sign-?in|login)|unauthori[sz]ed\s+(?:access|login|transaction)|account\s+(?:locked|compromised|suspended\s+for\s+security))\b/i,
    category: 'suspicious_activity',
    label: 'Suspicious Activity',
  },
];

const OTP_SIGNAL_RE = /\b(?:otp|one-?time\s+(?:password|passcode|code)|verification\s+code|login\s+code|sign-?in\s+code|security\s+code\s+is)\b/i;
const OTP_CODE_RE = /\b(\d{4,8})\b/;
const EXPIRES_MIN_RE = /\b(?:valid|expires?)\s+(?:for|in)\s+(\d{1,2})\s*(?:min(?:ute)?s?)\b/i;
const SENDER_NAME_RE = /^([^<@]+?)\s*</;

function inferIssuer(msg: ExtractableMessage): string {
  const name = SENDER_NAME_RE.exec(msg.sender.trim())?.[1]?.replace(/["']/g, '').trim();
  if (name && name.length >= 2) return name;
  const domain = msg.sender.split('@')[1]?.split('.')[0];
  return domain ? domain.charAt(0).toUpperCase() + domain.slice(1) : 'Account';
}

/**
 * Classifies a message as either a red Security Alert (checked FIRST — always wins),
 * a disposable OTP, or null.
 * Never returns the raw OTP code in canonical_fields (stores only otp_digits_length)
 * so short-lived secrets are not persisted in canonical records.
 */
export function parseOtpOrSecurityAlert(msg: ExtractableMessage): OtpOrSecurityExtraction | null {
  const combined = `${msg.subject}\n${msg.body}`;
  const issuer = inferIssuer(msg);
  const workspace = msg.workspace?.trim() || 'Personal';

  // Rule 1: Check critical Security Alerts FIRST. Never allow an alert to be treated as a batchable OTP.
  for (const pattern of SECURITY_ALERT_PATTERNS) {
    if (pattern.re.test(combined)) {
      const canonicalFields: CanonicalFieldsPatch = {
        record_kind: 'security_alert',
        source_channel: 'email',
        workspaces: [workspace],
        tags: ['Security Alert', pattern.label],
        security_alert_category: pattern.category,
        security_alert_label: pattern.label,
        security_severity: 'critical',
        security_badge: 'red',
        batchable_with_otp: false,
        issuer,
      };
      return {
        matched: true,
        kind: 'security_alert',
        severity: 'critical',
        badge: 'red',
        batchable: false,
        never_batch_with_otp: true,
        alert_category: pattern.category,
        alert_label: pattern.label,
        issuer,
        fast_path_action: 'review_required',
        canonical_fields: canonicalFields,
      };
    }
  }

  // Rule 2: Disposable OTP (must have both OTP phrasing and a 4-8 digit code).
  if (!OTP_SIGNAL_RE.test(combined)) return null;
  const codeMatch = OTP_CODE_RE.exec(combined);
  if (!codeMatch?.[1]) return null;

  const expiresMatch = EXPIRES_MIN_RE.exec(combined)?.[1];
  const expiresMinutes = expiresMatch ? Number(expiresMatch) : null;

  const canonicalFields: CanonicalFieldsPatch = {
    record_kind: 'disposable_otp',
    source_channel: 'email',
    workspaces: [workspace],
    tags: ['OTP'],
    retention_mode: 'ephemeral',
    otp_digits_length: codeMatch[1].length,
    otp_expires_minutes: expiresMinutes,
    batchable_with_otp: true,
    issuer,
  };

  return {
    matched: true,
    kind: 'disposable_otp',
    severity: 'low',
    badge: 'neutral',
    batchable: true,
    never_batch_with_otp: false,
    otp_digits_length: codeMatch[1].length,
    expires_minutes: expiresMinutes,
    issuer,
    fast_path_action: 'ignore_and_bin',
    canonical_fields: canonicalFields,
  };
}

export interface OtpSecuritySplitResult {
  disposable_otps: Array<{ message: ExtractableMessage; extraction: DisposableOtpExtraction }>;
  security_alerts: Array<{ message: ExtractableMessage; extraction: SecurityAlertExtraction }>;
  other: ExtractableMessage[];
}

/**
 * Splits a batch of messages into strictly separated disposable OTPs vs. red Security Alerts.
 * Guarantees zero Security Alerts ever enter `disposable_otps`.
 */
export function splitOtpAndSecurityAlerts(messages: readonly ExtractableMessage[]): OtpSecuritySplitResult {
  const disposable_otps: OtpSecuritySplitResult['disposable_otps'] = [];
  const security_alerts: OtpSecuritySplitResult['security_alerts'] = [];
  const other: ExtractableMessage[] = [];

  for (const message of messages) {
    const parsed = parseOtpOrSecurityAlert(message);
    if (!parsed) {
      other.push(message);
    } else if (parsed.kind === 'security_alert') {
      security_alerts.push({ message, extraction: parsed });
    } else {
      disposable_otps.push({ message, extraction: parsed });
    }
  }

  return { disposable_otps, security_alerts, other };
}
