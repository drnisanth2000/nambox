// Server-side PDF parsing (D3, design §7) using pdfjs-dist.
// Parses bytes in memory only; callers must never persist raw PDF bytes.
import { getDocument, PasswordException, VerbosityLevel } from 'pdfjs-dist/legacy/build/pdf.mjs';

export interface ParsedPdf {
  passwordProtected: false;
  text: string;
  documentDate: string | null;
  contentName: string;
  fileName: string | null;
  summary: string;
}

export interface LockedPdf {
  passwordProtected: true;
  text: null;
  documentDate: null;
  contentName: null;
  fileName: null;
  summary: 'Password-protected PDF (date set after unlock).';
}

export type PdfParseResult = ParsedPdf | LockedPdf;

const MONTHS: Record<string, string> = {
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

function pad2(n: number): string {
  return String(n).padStart(2, '0');
}

function validYmd(year: number, month: number, day: number): string | null {
  if (year < 1990 || year > 2100 || month < 1 || month > 12 || day < 1 || day > 31) return null;
  const d = new Date(Date.UTC(year, month - 1, day));
  if (d.getUTCFullYear() !== year || d.getUTCMonth() !== month - 1 || d.getUTCDate() !== day) return null;
  return `${year}-${pad2(month)}-${pad2(day)}`;
}

/** Extracts the first plausible document date in ISO `yyyy-mm-dd` form. */
export function extractDocumentDate(text: string): string | null {
  const iso = /\b(20\d{2}|19\d{2})-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])\b/.exec(text);
  if (iso) {
    const found = validYmd(Number(iso[1]), Number(iso[2]), Number(iso[3]));
    if (found) return found;
  }

  const dmyWord = /\b([0-3]?\d)\s+(Jan(?:uary)?|Feb(?:ruary)?|Mar(?:ch)?|Apr(?:il)?|May|Jun(?:e)?|Jul(?:y)?|Aug(?:ust)?|Sep(?:t(?:ember)?)?|Oct(?:ober)?|Nov(?:ember)?|Dec(?:ember)?)\s+(20\d{2}|19\d{2})\b/i.exec(text);
  if (dmyWord) {
    const month = MONTHS[dmyWord[2]!.toLowerCase()];
    const found = month ? validYmd(Number(dmyWord[3]), Number(month), Number(dmyWord[1])) : null;
    if (found) return found;
  }

  const mdyWord = /\b(Jan(?:uary)?|Feb(?:ruary)?|Mar(?:ch)?|Apr(?:il)?|May|Jun(?:e)?|Jul(?:y)?|Aug(?:ust)?|Sep(?:t(?:ember)?)?|Oct(?:ober)?|Nov(?:ember)?|Dec(?:ember)?)\s+([0-3]?\d),?\s+(20\d{2}|19\d{2})\b/i.exec(text);
  if (mdyWord) {
    const month = MONTHS[mdyWord[1]!.toLowerCase()];
    const found = month ? validYmd(Number(mdyWord[3]), Number(month), Number(mdyWord[2])) : null;
    if (found) return found;
  }

  const dmySlash = /\b(0?[1-9]|[12]\d|3[01])[/-](0?[1-9]|1[0-2])[/-](20\d{2}|19\d{2})\b/.exec(text);
  if (dmySlash) {
    const found = validYmd(Number(dmySlash[3]), Number(dmySlash[2]), Number(dmySlash[1]));
    if (found) return found;
  }

  return null;
}

/** Turns a heading/filename into a safe lowercase `content-name` slug. */
export function slugifyContentName(raw: string): string {
  const withoutExt = raw.replace(/\.pdf$/i, '');
  const slug = withoutExt
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 60)
    .replace(/-+$/, '');
  return slug || 'document';
}

export function deriveContentName(text: string, fallbackAttachmentName: string): string {
  const firstLine = text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find((line) => line.length >= 3 && !/^\d{4}-\d{2}-\d{2}$/.test(line));
  return slugifyContentName(firstLine ?? fallbackAttachmentName);
}

export function buildShortSummary(text: string, fallbackAttachmentName: string): string {
  const normalized = text.replace(/\s+/g, ' ').trim();
  if (!normalized) return `PDF attachment (${fallbackAttachmentName})`;
  if (normalized.length <= 160) return normalized;
  return `${normalized.slice(0, 157).trimEnd()}...`;
}

function isPasswordError(error: unknown): boolean {
  if (error instanceof PasswordException) return true;
  if (error && typeof error === 'object') {
    const e = error as { name?: string; message?: string };
    if (e.name === 'PasswordException') return true;
    if (typeof e.message === 'string' && /password/i.test(e.message)) return true;
  }
  return false;
}

export async function parsePdfBytes(bytes: Buffer, fallbackAttachmentName: string): Promise<PdfParseResult> {
  const task = getDocument({
    data: new Uint8Array(bytes),
    verbosity: VerbosityLevel.ERRORS,
    useSystemFonts: false,
    disableFontFace: true,
  });

  try {
    const doc = await task.promise;
    try {
      const pages: string[] = [];
      for (let p = 1; p <= doc.numPages; p += 1) {
        const page = await doc.getPage(p);
        const content = await page.getTextContent();
        const lines: string[] = [];
        let current = '';
        let lastY: number | null = null;
        for (const item of content.items) {
          if (!('str' in item) || typeof item.str !== 'string') continue;
          const y = Array.isArray(item.transform) && typeof item.transform[5] === 'number' ? item.transform[5] : null;
          if (lastY !== null && y !== null && Math.abs(y - lastY) > 2 && current.trim()) {
            lines.push(current.trim());
            current = '';
          }
          if (item.str) {
            current += (current && !current.endsWith(' ') && !item.str.startsWith(' ') ? ' ' : '') + item.str;
          }
          if ('hasEOL' in item && item.hasEOL && current.trim()) {
            lines.push(current.trim());
            current = '';
          }
          if (y !== null) lastY = y;
        }
        if (current.trim()) lines.push(current.trim());
        if (lines.length > 0) pages.push(lines.join('\n'));
      }
      const text = pages.join('\n');
      const documentDate = extractDocumentDate(text);
      const contentName = deriveContentName(text, fallbackAttachmentName);
      const fileName = documentDate ? `${documentDate}_${contentName}.pdf` : null;
      return {
        passwordProtected: false,
        text,
        documentDate,
        contentName,
        fileName,
        summary: buildShortSummary(text, fallbackAttachmentName),
      };
    } finally {
      await doc.cleanup();
    }
  } catch (error) {
    if (isPasswordError(error)) {
      return {
        passwordProtected: true,
        text: null,
        documentDate: null,
        contentName: null,
        fileName: null,
        summary: 'Password-protected PDF (date set after unlock).',
      };
    }
    throw error;
  } finally {
    await task.destroy();
  }
}
