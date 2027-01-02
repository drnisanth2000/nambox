// NamBox Creator Pack (Block 7A) — Shared types, sanitization & SSRF guards for Polish/Analytics/Dubbing/Triage.
import { isIP } from 'node:net';
import { z } from 'zod';

export const FUNNEL_INTENTS = ['reach', 'trust', 'sales'] as const;
export type FunnelIntent = (typeof FUNNEL_INTENTS)[number];

export const CONTENT_FORMATS = [
  'video_16x9',
  'short_9x16',
  'carousel_4x5',
  'loop_gif',
  'loop_mp4_4x5',
  'astro_blog',
] as const;
export type ContentFormat = (typeof CONTENT_FORMATS)[number];

export const ENGAGEMENT_INTENTS = [
  'appreciation',
  'enquiry',
  'lead',
  'disagreement',
  'escalate_human_only',
  'spam',
] as const;
export type EngagementIntent = (typeof ENGAGEMENT_INTENTS)[number];

export const DUBBING_LANGUAGES = ['hi', 'ml', 'ta', 'te', 'kn', 'mr', 'es'] as const;
export type DubbingLanguage = (typeof DUBBING_LANGUAGES)[number];

export const DUBBING_PROVIDERS = ['heygen_video_translate', 'youtube_multi_audio', 'elevenlabs_dubbing'] as const;
export type DubbingProvider = (typeof DUBBING_PROVIDERS)[number];

export class CreatorPolishError extends Error {
  constructor(
    readonly status: 400 | 403 | 409 | 412 | 422,
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = 'CreatorPolishError';
  }
}

export function sanitizeSingleLine(value: string): string {
  return value
    .replace(/[\u200b\u200e\u200f\u00ad\ufeff\u202a-\u202e\u2066-\u2069]/g, '')
    .replace(/[\r\n\x00-\x1f\x7f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

export function normalizeForSecurityMatch(value: string): string {
  return sanitizeSingleLine(value).replace(/\p{Default_Ignorable_Code_Point}/gu, '');
}

const FORBIDDEN_HOST_SUFFIXES = [
  '.local',
  '.internal',
  '.localhost',
  '.localdomain',
  '.home.arpa',
  '.lan',
  '.corp',
];

export function assertSafePublicHttpsUrl(rawUrl: string): URL {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new CreatorPolishError(422, 'unsafe_url', 'URL is malformed');
  }
  if (parsed.protocol !== 'https:') {
    throw new CreatorPolishError(422, 'unsafe_url', `URL must use https: (got ${parsed.protocol})`);
  }
  if (parsed.username || parsed.password) {
    throw new CreatorPolishError(422, 'unsafe_url', 'URL must not contain embedded credentials');
  }
  if (parsed.port !== '' && parsed.port !== '443') {
    throw new CreatorPolishError(422, 'unsafe_url', `URL must use standard HTTPS port 443 (got ${parsed.port})`);
  }
  const host = parsed.hostname.toLowerCase();
  if (host.endsWith('.')) {
    throw new CreatorPolishError(422, 'unsafe_url', `FQDN trailing-dot host "${host}" is forbidden`);
  }
  const bare = host.startsWith('[') && host.endsWith(']') ? host.slice(1, -1) : host;
  if (isIP(bare) !== 0 || !bare.includes('.')) {
    throw new CreatorPolishError(422, 'unsafe_url', `Host "${host}" is forbidden`);
  }
  if (bare === 'localhost' || FORBIDDEN_HOST_SUFFIXES.some((s) => bare.endsWith(s))) {
    throw new CreatorPolishError(422, 'unsafe_url', `Host "${host}" is forbidden`);
  }
  if (/[\s()<>[\]{}\\"'`]/.test(parsed.toString())) {
    throw new CreatorPolishError(422, 'unsafe_url', 'URL contains unsafe Markdown/HTML characters');
  }
  return parsed;
}

export const SafePublicHttpsUrlSchema = z.string().url().refine((u) => {
  try {
    assertSafePublicHttpsUrl(u);
    return true;
  } catch {
    return false;
  }
}, 'URL must be a safe public https: URL');
