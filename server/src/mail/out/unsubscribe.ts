// R3-13 (#4, D6, C6): DKIM-Verified 3-Tier Unsubscribe Execution Ladder + Strict Public HTTPS SSRF Guard.
//   Tier 1: RFC 8058 One-Click HTTPS POST (`List-Unsubscribe=One-Click`, `redirect: 'manual'`)
//           ONLY when auth_dkim === 'pass' + list_unsubscribe_one_click === true +
//           assertPublicHttpsUrl passes + hostname matches `params.target_domain` bound in action_hash.
//   Tier 2: Sanitized `mailto:` SMTP ONLY when auth_dkim === 'pass' + target domain matches sender domain,
//           stripping ALL query params (`cc`/`bcc`/`body`), fixed subject "Unsubscribe", empty body "".
//   Tier 3: Safe default — Local Composite Mute Rule + 30d Bin (`mail.trash`).
//           NEVER performs a blind server-side HTTP GET on arbitrary links.
import { lookup as dnsLookupAll } from 'node:dns/promises';
import { request as httpsRequest } from 'node:https';
import { isIP } from 'node:net';
import { ApiError } from '../../../../web/src/api/errors.js';
import {
  computeCompositeFingerprint,
  type CompositeFingerprint,
  type CompositeMailInput,
} from '../../guards/compositeFingerprint.js';
import { parseSenderHeader } from '../../guards/mixedSender.js';
import type { MailSender } from './send.js';
import type { GmailWriter } from './writer.js';

export type DnsLookupFn = (hostname: string) => Promise<Array<{ address: string; family: number }>>;

export interface AssertPublicHttpsUrlOptions {
  dnsLookup?: DnsLookupFn;
  blockedHosts?: readonly string[];
  blockedIps?: readonly string[];
}

export interface VerifiedPublicHttpsUrl {
  url: URL;
  pinnedIp: string;
  family: 4 | 6;
}

export class UnsubscribeSsrfError extends ApiError {
  constructor(message: string) {
    super(422, 'invalid_params', message);
    this.name = 'UnsubscribeSsrfError';
  }
}

const CONTROL_RE = /[\u0000-\u001f\u007f]/;
const SINGLE_ADDR_RE = /^[a-z0-9.!#$%&'*+/=?^_`{|}~-]+@[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/i;

function normalizeHost(raw: string): string {
  const trimmed = raw.trim().toLowerCase().replace(/\.+$/, '');
  if (trimmed.startsWith('[') && trimmed.endsWith(']')) {
    return trimmed.slice(1, -1);
  }
  return trimmed;
}

function normalizeResolvedIp(raw: string): string {
  const lower = normalizeHost(raw).split('%')[0]!;
  // Dotted IPv4-mapped IPv6: ::ffff:127.0.0.1
  const dottedV4 = /^::ffff:(\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3})$/.exec(lower);
  if (dottedV4?.[1]) return dottedV4[1];
  // Hex IPv4-mapped IPv6: ::ffff:a9fe:a9fe or ::ffff:7f00:1
  const hexV4 = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(lower);
  if (hexV4?.[1] && hexV4[2]) {
    const hi = parseInt(hexV4[1], 16);
    const lo = parseInt(hexV4[2], 16);
    if (!Number.isNaN(hi) && !Number.isNaN(lo)) {
      return `${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`;
    }
  }
  return lower;
}

function parseIpv4Octets(ip: string): [number, number, number, number] | null {
  const parts = ip.split('.');
  if (parts.length !== 4) return null;
  const nums = parts.map((p) => (/^\d{1,3}$/.test(p) ? Number(p) : -1));
  if (nums.some((n) => n < 0 || n > 255)) return null;
  return [nums[0]!, nums[1]!, nums[2]!, nums[3]!];
}

function isNonPublicIpv4(ip: string): boolean {
  const octets = parseIpv4Octets(ip);
  if (!octets) return false;
  const [a, b, c] = octets;
  if (a === 0) return true; // 0.0.0.0/8 unspecified
  if (a === 10) return true; // 10.0.0.0/8 RFC1918
  if (a === 100 && b >= 64 && b <= 127) return true; // 100.64.0.0/10 CGNAT (RFC 6598)
  if (a === 127) return true; // 127.0.0.0/8 loopback
  if (a === 169 && b === 254) return true; // 169.254.0.0/16 link-local / cloud metadata
  if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12 RFC1918
  if (a === 192 && b === 0 && c === 0) return true; // 192.0.0.0/24 IETF protocol assignments
  if (a === 192 && b === 0 && c === 2) return true; // 192.0.2.0/24 TEST-NET-1
  if (a === 192 && b === 168) return true; // 192.168.0.0/16 RFC1918
  if (a === 198 && (b === 18 || b === 19)) return true; // 198.18.0.0/15 benchmark
  if (a === 198 && b === 51 && c === 100) return true; // 198.51.100.0/24 TEST-NET-2
  if (a === 203 && b === 0 && c === 113) return true; // 203.0.113.0/24 TEST-NET-3
  if (a >= 224) return true; // 224.0.0.0/4 multicast + 240.0.0.0/4 reserved + broadcast
  return false;
}

function isNonPublicIpv6(ip: string): boolean {
  const norm = normalizeResolvedIp(ip);
  if (norm !== ip) return isNonPublicIpv4(norm);
  if (norm === '::' || norm === '::1') return true; // unspecified / loopback
  if (/^f[cd][0-9a-f]{2}:/i.test(norm) || norm === 'fc00::' || norm === 'fd00::') return true; // fc00::/7 ULA
  if (/^fe[89ab][0-9a-f]:/i.test(norm)) return true; // fe80::/10 link-local
  if (/^ff[0-9a-f]{2}:/i.test(norm)) return true; // ff00::/8 multicast
  if (/^2001:0?db8:/i.test(norm)) return true; // 2001:db8::/32 documentation
  if (/^100::/i.test(norm)) return true; // discard prefix
  return false;
}

function isNonPublicIp(rawIp: string): boolean {
  const ip = normalizeResolvedIp(rawIp);
  const family = isIP(ip);
  if (family === 4) return isNonPublicIpv4(ip);
  if (family === 6) return isNonPublicIpv6(ip);
  return true;
}

function envBlockedHosts(): string[] {
  const raw = process.env.NAMBOX_ALLOWED_HOSTS ?? '';
  return raw
    .split(/[\s,]+/)
    .map((h) => normalizeHost(h.replace(/^https?:\/\//i, '').split('/')[0]!.split(':')[0]!))
    .filter(Boolean);
}

function envBlockedIps(): string[] {
  const raw = process.env.NAMBOX_EGRESS_IP ?? '';
  return raw
    .split(/[\s,]+/)
    .map((ip) => normalizeResolvedIp(ip))
    .filter(Boolean);
}

function isForbiddenHostname(host: string, blockedHosts: ReadonlySet<string>): boolean {
  if (!host) return true;
  if (
    host === 'localhost'
    || host.endsWith('.localhost')
    || host.endsWith('.local')
    || host.endsWith('.internal')
    || host.endsWith('.home.arpa')
    || host === 'metadata.google.internal'
    || host === 'metadata.goog'
  ) {
    return true;
  }
  if (blockedHosts.has(host)) return true;
  return false;
}

/**
 * Strict SSRF guard for RFC 8058 One-Click unsubscribe URLs.
 * Enforces:
 * - HTTPS only, no credentials in URL, no control characters
 * - Blocks localhost/internal/metadata and server's own NAMBOX_ALLOWED_HOSTS / egress IPs
 * - Resolves DNS and blocks RFC1918, loopback, link-local, CGNAT (100.64.0.0/10),
 *   IPv6 ULA (fc00::/7), IPv4-mapped IPv6, multicast, and reserved ranges.
 * - Returns `{ url, pinnedIp, family }` so the caller connects to the exact validated IP
 *   (preventing DNS rebinding / TOCTOU, CWE-918).
 */
export async function assertPublicHttpsUrl(
  rawUrl: string,
  opts: AssertPublicHttpsUrlOptions = {},
): Promise<VerifiedPublicHttpsUrl> {
  if (typeof rawUrl !== 'string' || !rawUrl.trim() || CONTROL_RE.test(rawUrl)) {
    throw new UnsubscribeSsrfError('Unsubscribe URL is missing or contains invalid characters');
  }
  let parsed: URL;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    throw new UnsubscribeSsrfError('Unsubscribe URL is not a valid URL');
  }
  if (parsed.protocol !== 'https:') {
    throw new UnsubscribeSsrfError('Unsubscribe URL must use https://');
  }
  if (parsed.username !== '' || parsed.password !== '') {
    throw new UnsubscribeSsrfError('Unsubscribe URL must not contain embedded credentials');
  }

  const host = normalizeHost(parsed.hostname);
  const blockedHosts = new Set([
    ...envBlockedHosts(),
    ...(opts.blockedHosts ?? []).map((h) => normalizeHost(h)),
  ]);
  const blockedIps = new Set([
    ...envBlockedIps(),
    ...(opts.blockedIps ?? []).map((ip) => normalizeResolvedIp(ip)),
  ]);

  if (isForbiddenHostname(host, blockedHosts)) {
    throw new UnsubscribeSsrfError('Unsubscribe URL host is blocked for security reasons');
  }

  let resolvedIps: string[];
  if (isIP(host) !== 0) {
    resolvedIps = [host];
  } else {
    const lookup = opts.dnsLookup ?? ((h: string) => dnsLookupAll(h, { all: true }));
    try {
      const records = await lookup(host);
      resolvedIps = records.map((r) => r.address);
    } catch {
      throw new UnsubscribeSsrfError('Unsubscribe URL host could not be resolved');
    }
    if (resolvedIps.length === 0) {
      throw new UnsubscribeSsrfError('Unsubscribe URL host returned no IP addresses');
    }
  }

  let pinnedIp: string | null = null;
  let family: 4 | 6 = 4;
  for (const rawIp of resolvedIps) {
    const ip = normalizeResolvedIp(rawIp);
    if (isNonPublicIp(ip) || blockedIps.has(ip)) {
      throw new UnsubscribeSsrfError('Unsubscribe URL resolves to a blocked or non-public IP address');
    }
    if (pinnedIp === null) {
      pinnedIp = ip;
      family = isIP(ip) === 6 ? 6 : 4;
    }
  }

  return { url: parsed, pinnedIp: pinnedIp!, family };
}

/**
 * Executes an RFC 8058 One-Click POST pinned to the exact validated IP address via Node `https.request`,
 * preserving TLS SNI (`servername`) and `Host` header while never following redirects (CWE-918).
 */
export function postPinnedHttpsOneClick(
  verified: VerifiedPublicHttpsUrl,
  opts: {
    timeoutMs?: number;
    requestImpl?: typeof httpsRequest;
  } = {},
): Promise<{ status: number }> {
  const body = 'List-Unsubscribe=One-Click';
  const reqFn = opts.requestImpl ?? httpsRequest;
  const timeoutMs = opts.timeoutMs ?? 10_000;
  const { url, pinnedIp, family } = verified;

  return new Promise((resolve, reject) => {
    let settled = false;
    let deadline: ReturnType<typeof setTimeout> | null = null;
    const clearDeadline = () => {
      if (deadline !== null) {
        clearTimeout(deadline);
        deadline = null;
      }
    };
    const finishResolve = (status: number) => {
      if (settled) return;
      settled = true;
      clearDeadline();
      resolve({ status });
    };
    const finishReject = (err: unknown) => {
      if (settled) return;
      settled = true;
      clearDeadline();
      reject(err);
    };

    const req = reqFn(
      {
        protocol: 'https:',
        hostname: url.hostname,
        port: url.port ? Number(url.port) : 443,
        path: `${url.pathname}${url.search}`,
        method: 'POST',
        ...(isIP(url.hostname) === 0 ? { servername: url.hostname } : {}),
        headers: {
          Host: url.host,
          'Content-Type': 'application/x-www-form-urlencoded',
          'Content-Length': Buffer.byteLength(body, 'utf8'),
        },
        lookup: (_hostname, options, callback) => {
          if (typeof options === 'object' && options !== null && options.all) {
            (callback as unknown as (err: null, addresses: Array<{ address: string; family: number }>) => void)(
              null,
              [{ address: pinnedIp, family }],
            );
          } else {
            callback(null, pinnedIp, family);
          }
        },
        timeout: timeoutMs,
      },
      (res) => {
        res.resume(); // drain response body without following redirects
        finishResolve(res.statusCode ?? 0);
      },
    );
    // Finding #2: Absolute wall-clock deadline in addition to socket inactivity timeout
    // so a slow-drip response cannot hang the mail runner indefinitely.
    deadline = setTimeout(() => {
      const err = new Error('RFC 8058 unsubscribe request timed out');
      req.destroy(err);
      finishReject(err);
    }, timeoutMs);
    req.on('timeout', () => {
      const err = new Error('RFC 8058 unsubscribe request timed out');
      req.destroy(err);
      finishReject(err);
    });
    req.on('error', finishReject);
    req.on('close', clearDeadline);
    req.end(body);
  });
}

export interface SanitizedMailto {
  address: string;
  domain: string;
}

/**
 * Parses a `mailto:` List-Unsubscribe URI, stripping ALL query parameters (`cc`, `bcc`, `body`, `subject`),
 * and validates a single clean recipient address.
 */
export function parseSanitizedMailto(rawMailto: string): SanitizedMailto | null {
  if (typeof rawMailto !== 'string' || CONTROL_RE.test(rawMailto)) return null;
  const trimmed = rawMailto.trim();
  if (!/^mailto:/i.test(trimmed)) return null;
  const withoutScheme = trimmed.slice('mailto:'.length);
  const qIndex = withoutScheme.indexOf('?');
  const rawAddr = (qIndex >= 0 ? withoutScheme.slice(0, qIndex) : withoutScheme).trim();
  if (!rawAddr || rawAddr.includes(',') || rawAddr.includes(';')) return null;
  let decoded: string;
  try {
    decoded = decodeURIComponent(rawAddr).trim().toLowerCase();
  } catch {
    return null;
  }
  if (!SINGLE_ADDR_RE.test(decoded)) return null;
  const at = decoded.lastIndexOf('@');
  const domain = decoded.slice(at + 1);
  if (!domain) return null;
  return { address: decoded, domain };
}

export type UnsubscribeTier =
  | 'tier1_rfc8058_one_click'
  | 'tier2_mailto_smtp'
  | 'tier3_local_mute_bin';

export interface UnsubscribeMailContext {
  recordId: string;
  sender: string;
  subject: string;
  bodyText?: string;
  authDkim?: string | null;
  listUnsubscribeUrl?: string | null;
  listUnsubscribeMailto?: string | null;
  listUnsubscribeOneClick?: boolean;
  listId?: string | null;
  recipientProfile?: string | null;
  gmailId?: string | null;
  attachments?: CompositeMailInput['attachments'];
}

export interface UnsubscribeExecutionResult {
  tier: UnsubscribeTier;
  target_domain: string;
  http_status?: number;
  mailto_address?: string;
  smtp_message_id?: string;
  binned_in_gmail: boolean;
  mute_fingerprint: CompositeFingerprint;
  fallback_reason?: string;
}

export interface ExecuteUnsubscribeOptions {
  mail: UnsubscribeMailContext;
  targetDomain: string;
  /** Optional action proposal id used to derive deterministic Tier 2 SMTP Message-ID. */
  actionId?: string;
  fromAddress?: string | null;
  /** Optional fetch implementation (for unit tests); when omitted, uses DNS-pinned `postPinnedHttpsOneClick`. */
  fetchImpl?: typeof fetch;
  /** Optional Node `https.request` override (for unit tests verifying pinned IP lookup & SNI). */
  httpsRequestImpl?: typeof httpsRequest;
  dnsLookup?: DnsLookupFn;
  blockedHosts?: readonly string[];
  blockedIps?: readonly string[];
  sender?: MailSender;
  writer?: GmailWriter;
  onCreateCompositeMuteRule?: (fingerprint: CompositeFingerprint) => Promise<void> | void;
}

/**
 * Executes the 3-tier DKIM-verified unsubscribe ladder:
 * - Tier 1: RFC 8058 One-Click HTTPS POST (`List-Unsubscribe=One-Click`, DNS-pinned, never follows redirects)
 * - Tier 2: Sanitized `mailto:` SMTP (deterministic Message-ID, fixed subject "Unsubscribe", empty body "", no query params)
 * - Tier 3 (safe default): Local Composite Mute Rule (persisted before/independently of Gmail trash) + 30d Bin.
 *   NEVER blind server-GET arbitrary links.
 */
export async function executeUnsubscribe(
  opts: ExecuteUnsubscribeOptions,
): Promise<UnsubscribeExecutionResult> {
  const { mail } = opts;
  const expectedDomain = normalizeHost(opts.targetDomain);
  const parsedSender = parseSenderHeader(mail.sender);
  const senderDomain = normalizeHost(parsedSender.domain);
  const dkimPass = (mail.authDkim ?? '').trim().toLowerCase() === 'pass';
  const muteFingerprint = computeCompositeFingerprint({
    sender: mail.sender,
    subject: mail.subject,
    ...(mail.bodyText ? { body_text: mail.bodyText } : {}),
    ...(mail.listId ? { list_id: mail.listId } : {}),
    ...(mail.recipientProfile ? { recipient_profile: mail.recipientProfile } : {}),
    list_unsubscribe: true,
    ...(mail.attachments ? { attachments: mail.attachments } : {}),
  });

  let fallbackReason: string | undefined;

  // --- Tier 1: RFC 8058 One-Click HTTPS POST ---
  if (dkimPass && mail.listUnsubscribeOneClick === true && mail.listUnsubscribeUrl) {
    let tier1Status: number | null = null;
    try {
      const verified = await assertPublicHttpsUrl(mail.listUnsubscribeUrl, {
        ...(opts.dnsLookup ? { dnsLookup: opts.dnsLookup } : {}),
        ...(opts.blockedHosts ? { blockedHosts: opts.blockedHosts } : {}),
        ...(opts.blockedIps ? { blockedIps: opts.blockedIps } : {}),
      });
      const urlHost = normalizeHost(verified.url.hostname);
      if (urlHost !== expectedDomain) {
        fallbackReason = 'tier1_target_domain_mismatch';
      } else {
        const res = opts.fetchImpl
          ? await opts.fetchImpl(verified.url.toString(), {
              method: 'POST',
              headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
              body: 'List-Unsubscribe=One-Click',
              redirect: 'manual',
              signal: AbortSignal.timeout(10_000),
            })
          : await postPinnedHttpsOneClick(verified, {
              ...(opts.httpsRequestImpl ? { requestImpl: opts.httpsRequestImpl } : {}),
            });
        if (res.status >= 200 && res.status < 300) {
          tier1Status = res.status;
        } else {
          fallbackReason = `tier1_http_${res.status}`;
        }
      }
    } catch (err) {
      fallbackReason = err instanceof UnsubscribeSsrfError ? 'tier1_ssrf_blocked' : 'tier1_network_error';
    }

    if (tier1Status !== null) {
      // Major #7: Tier 1 HTTP POST already succeeded; persist mute rule and handle Gmail Trash
      // failure gracefully without falling through to Tier 2/3.
      await opts.onCreateCompositeMuteRule?.(muteFingerprint);
      let binned = false;
      if (opts.writer && mail.gmailId) {
        try {
          await opts.writer.apply(mail.gmailId, { kind: 'trash' });
          binned = true;
        } catch {
          binned = false;
        }
      }
      return {
        tier: 'tier1_rfc8058_one_click',
        target_domain: expectedDomain,
        http_status: tier1Status,
        binned_in_gmail: binned,
        mute_fingerprint: muteFingerprint,
      };
    }
  } else if (!dkimPass) {
    fallbackReason = 'dkim_not_pass';
  }

  // --- Tier 2: Sanitized mailto: SMTP ---
  if (dkimPass && mail.listUnsubscribeMailto && opts.sender && opts.fromAddress) {
    const mailto = parseSanitizedMailto(mail.listUnsubscribeMailto);
    if (
      mailto
      && senderDomain !== ''
      && mailto.domain === senderDomain
      && mailto.domain === expectedDomain
    ) {
      const verified = await opts.sender.isSendAsVerified(opts.fromAddress);
      if (verified) {
        // Finding #7: Deterministic Message-ID prevents duplicate unsubscribe emails on retry.
        const deterministicId = `<unsub-${opts.actionId ?? mail.recordId}@nambox.local>`;
        const sent = await opts.sender.send({
          messageId: deterministicId,
          from: opts.fromAddress,
          to: [mailto.address],
          subject: 'Unsubscribe',
          text: '',
        });
        // Major #7: SMTP unsubscribe already succeeded; persist mute rule and handle Gmail Trash failure gracefully.
        await opts.onCreateCompositeMuteRule?.(muteFingerprint);
        let binned = false;
        if (opts.writer && mail.gmailId) {
          try {
            await opts.writer.apply(mail.gmailId, { kind: 'trash' });
            binned = true;
          } catch {
            binned = false;
          }
        }
        return {
          tier: 'tier2_mailto_smtp',
          target_domain: expectedDomain,
          mailto_address: mailto.address,
          smtp_message_id: sent.messageId,
          binned_in_gmail: binned,
          mute_fingerprint: muteFingerprint,
        };
      }
      fallbackReason = fallbackReason ?? 'tier2_from_unverified';
    } else {
      fallbackReason = fallbackReason ?? 'tier2_domain_mismatch';
    }
  }

  // --- Tier 3 (Safe Default): Local Composite Mute Rule + 30d Bin ---
  // NEVER blind server-GET arbitrary links.
  // Finding #7: Persist composite mute rule BEFORE Gmail trashing so a transient Gmail trash
  // error never skips saving the local mute rule.
  await opts.onCreateCompositeMuteRule?.(muteFingerprint);
  let binned = false;
  if (opts.writer && mail.gmailId) {
    try {
      await opts.writer.apply(mail.gmailId, { kind: 'trash' });
      binned = true;
    } catch {
      binned = false;
    }
  }
  return {
    tier: 'tier3_local_mute_bin',
    target_domain: expectedDomain,
    binned_in_gmail: binned,
    mute_fingerprint: muteFingerprint,
    ...(fallbackReason ? { fallback_reason: fallbackReason } : {}),
  };
}
