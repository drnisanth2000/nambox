// GB8 (V2-18..V2-22, V2-25): Shared types for plain-code (<2ms, $0 AI) extractors
// writing onto canonical records/record_versions (zero duplicate ledger tables).
import type { Json } from '../db/canonical.js';

export interface ExtractableAttachment {
  name: string;
  mime_type?: string;
  size_bytes?: number;
}

export interface ExtractableMessage {
  record_id?: string;
  sender: string;
  recipient?: string;
  subject: string;
  body: string;
  received_at?: string;
  workspace?: string;
  attachments?: ExtractableAttachment[];
}

export type CanonicalFieldsPatch = { [key: string]: Json };

/**
 * Extracts a lowercase email domain from a `Name <user@domain>` or `user@domain` string.
 * Matches only the trailing `<addr-spec>` so display-name angle brackets cannot spoof the domain.
 */
export function extractEmailDomain(address: string): string | null {
  const angle = /<([^<>]+)>\s*$/.exec(address);
  const candidate = (angle?.[1] ?? address).trim().toLowerCase();
  const at = candidate.lastIndexOf('@');
  if (at <= 0 || at === candidate.length - 1) return null;
  const domain = candidate.slice(at + 1).replace(/\.$/, '');
  if (!/^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)+$/.test(domain)) {
    return null;
  }
  return domain;
}

/**
 * Parses an Indian currency amount string (e.g. "250", "1,45,000.50", "12,500") into a finite number.
 */
export function parseInrAmount(raw: string): number | null {
  const cleaned = raw.replace(/,/g, '').trim();
  if (!/^\d+(?:\.\d{1,2})?$/.test(cleaned)) return null;
  const num = Number(cleaned);
  return Number.isFinite(num) && num >= 0 ? num : null;
}

const MONTH_MAP: Record<string, string> = {
  jan: '01', january: '01',
  feb: '02', february: '02',
  mar: '03', march: '03',
  apr: '04', april: '04',
  may: '05',
  jun: '06', june: '06',
  jul: '07', july: '07',
  aug: '08', august: '08',
  sep: '09', sept: '09', september: '09',
  oct: '10', october: '10',
  nov: '11', november: '11',
  dec: '12', december: '12',
};

/**
 * Normalizes common Indian date formats (`YYYY-MM-DD`, `DD-MM-YYYY`, `DD/MM/YYYY`, `DD Mon YYYY`)
 * into a validated ISO calendar date `YYYY-MM-DD`.
 */
export function parseIndianDateToIso(raw: string): string | null {
  const text = raw.trim();
  const iso = /^(\d{4})-(\d{2})-(\d{2})$/.exec(text);
  if (iso) {
    return validateIsoDate(Number(iso[1]), Number(iso[2]), Number(iso[3]));
  }
  const dmy = /^(\d{1,2})[-/](\d{1,2})[-/](\d{2,4})$/.exec(text);
  if (dmy) {
    const year = dmy[3]!.length === 2 ? 2000 + Number(dmy[3]) : Number(dmy[3]);
    return validateIsoDate(year, Number(dmy[2]), Number(dmy[1]));
  }
  const dMonY = /^(\d{1,2})[\s-]+([A-Za-z]{3,9})[\s,-]+(\d{2,4})$/.exec(text);
  if (dMonY) {
    const month = MONTH_MAP[dMonY[2]!.toLowerCase()];
    if (!month) return null;
    const year = dMonY[3]!.length === 2 ? 2000 + Number(dMonY[3]) : Number(dMonY[3]);
    return validateIsoDate(year, Number(month), Number(dMonY[1]));
  }
  const monDY = /^([A-Za-z]{3,9})\s+(\d{1,2}),?\s+(\d{4})$/.exec(text);
  if (monDY) {
    const month = MONTH_MAP[monDY[1]!.toLowerCase()];
    if (!month) return null;
    return validateIsoDate(Number(monDY[3]), Number(month), Number(monDY[2]));
  }
  return null;
}

function validateIsoDate(year: number, month: number, day: number): string | null {
  if (year < 1990 || year > 2199 || month < 1 || month > 12 || day < 1 || day > 31) return null;
  const d = new Date(Date.UTC(year, month - 1, day));
  if (d.getUTCFullYear() !== year || d.getUTCMonth() !== month - 1 || d.getUTCDate() !== day) {
    return null;
  }
  return `${String(year).padStart(4, '0')}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
}
