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

function extractFirstDateFrom(segment: string): string | null {
  const candidates: { index: number; ymd: string }[] = [];

  const iso = /\b(20\d{2}|19\d{2})-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])\b/.exec(segment);
  if (iso) {
    const found = validYmd(Number(iso[1]), Number(iso[2]), Number(iso[3]));
    if (found) candidates.push({ index: iso.index, ymd: found });
  }

  const dmyWord = /\b([0-3]?\d)\s+(Jan(?:uary)?|Feb(?:ruary)?|Mar(?:ch)?|Apr(?:il)?|May|Jun(?:e)?|Jul(?:y)?|Aug(?:ust)?|Sep(?:t(?:ember)?)?|Oct(?:ober)?|Nov(?:ember)?|Dec(?:ember)?)\s+(20\d{2}|19\d{2})\b/i.exec(segment);
  if (dmyWord) {
    const month = MONTHS[dmyWord[2]!.toLowerCase()];
    const found = month ? validYmd(Number(dmyWord[3]), Number(month), Number(dmyWord[1])) : null;
    if (found) candidates.push({ index: dmyWord.index, ymd: found });
  }

  const mdyWord = /\b(Jan(?:uary)?|Feb(?:ruary)?|Mar(?:ch)?|Apr(?:il)?|May|Jun(?:e)?|Jul(?:y)?|Aug(?:ust)?|Sep(?:t(?:ember)?)?|Oct(?:ober)?|Nov(?:ember)?|Dec(?:ember)?)\s+([0-3]?\d),?\s+(20\d{2}|19\d{2})\b/i.exec(segment);
  if (mdyWord) {
    const month = MONTHS[mdyWord[1]!.toLowerCase()];
    const found = month ? validYmd(Number(mdyWord[3]), Number(month), Number(mdyWord[2])) : null;
    if (found) candidates.push({ index: mdyWord.index, ymd: found });
  }

  const slash = /\b(\d{1,2})[/-](\d{1,2})[/-](20\d{2}|19\d{2})\b/.exec(segment);
  if (slash) {
    const first = Number(slash[1]);
    const second = Number(slash[2]);
    const year = Number(slash[3]);
    // Support both DD/MM/YYYY (default) and unambiguous US MM/DD/YYYY (e.g. 12/31/2026).
    const found = (first <= 12 && second > 12)
      ? validYmd(year, first, second)
      : validYmd(year, second, first);
    if (found) candidates.push({ index: slash.index, ymd: found });
  }

  if (candidates.length === 0) return null;
  candidates.sort((a, b) => a.index - b.index);
  return candidates[0]!.ymd;
}

const LABELED_DOC_DATE_RE = /\b(?:invoice|statement|bill|document|issue|receipt|tax\s+invoice)\s+date\s*[:#-]\s*([^\r\n]{6,40})/gi;
const DUE_DATE_LINE_RE = /\b(?:due\s+date|payment\s+due|pay\s+by)\b/i;

/** Extracts the document's own date in ISO `yyyy-mm-dd` form, preferring labeled document dates over due dates. */
export function extractDocumentDate(text: string): string | null {
  LABELED_DOC_DATE_RE.lastIndex = 0;
  let labeled: RegExpExecArray | null;
  while ((labeled = LABELED_DOC_DATE_RE.exec(text)) !== null) {
    const found = extractFirstDateFrom(labeled[1] ?? '');
    if (found) return found;
  }

  // Prefer dates on non-due-date lines before falling back to any date in the document.
  const nonDueLines = text
    .split(/\r?\n/)
    .filter((line) => !DUE_DATE_LINE_RE.test(line))
    .join('\n');
  const fromNonDue = extractFirstDateFrom(nonDueLines);
  if (fromNonDue) return fromNonDue;

  return extractFirstDateFrom(text);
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

export const DEFAULT_MAX_PDF_BYTES = 25 * 1024 * 1024;
export const DEFAULT_MAX_PDF_PAGES = 10;
export const DEFAULT_MAX_TEXT_CHARS = 64 * 1024;

export interface ParsePdfOptions {
  maxBytes?: number;
  maxPages?: number;
  maxTextChars?: number;
}

export async function parsePdfBytes(
  bytes: Buffer,
  fallbackAttachmentName: string,
  options: ParsePdfOptions = {},
): Promise<PdfParseResult> {
  const maxBytes = options.maxBytes ?? DEFAULT_MAX_PDF_BYTES;
  const maxPages = options.maxPages ?? DEFAULT_MAX_PDF_PAGES;
  const maxTextChars = options.maxTextChars ?? DEFAULT_MAX_TEXT_CHARS;
  if (bytes.length > maxBytes) {
    throw new Error(`PDF exceeds maximum allowed size (${maxBytes} bytes)`);
  }

  const dataCopy = new Uint8Array(bytes);
  const task = getDocument({
    data: dataCopy,
    verbosity: VerbosityLevel.ERRORS,
    useSystemFonts: false,
    disableFontFace: true,
  });

  try {
    const doc = await task.promise;
    try {
      const pages: string[] = [];
      let totalChars = 0;
      const limit = Math.min(doc.numPages, maxPages);
      for (let p = 1; p <= limit && totalChars < maxTextChars; p += 1) {
        const page = await doc.getPage(p);
        try {
          const content = await page.getTextContent();
          const lines: string[] = [];
          let current = '';
          let lastY: number | null = null;
          let pageChars = 0;
          const remainingBudget = maxTextChars - totalChars;
          for (const item of content.items) {
            if (pageChars >= remainingBudget) break;
            if (!('str' in item) || typeof item.str !== 'string') continue;
            const y = Array.isArray(item.transform) && typeof item.transform[5] === 'number' ? item.transform[5] : null;
            if (lastY !== null && y !== null && Math.abs(y - lastY) > 2 && current.trim()) {
              lines.push(current.trim());
              pageChars += current.trim().length + 1;
              current = '';
            }
            if (item.str) {
              const noSpaceNeeded =
                !current ||
                current.endsWith(' ') ||
                current.endsWith('-') ||
                current.endsWith('/') ||
                item.str.startsWith(' ') ||
                item.str.startsWith('-') ||
                item.str.startsWith('/');
              const chunk = item.str.slice(0, Math.max(0, remainingBudget - pageChars));
              current += (noSpaceNeeded ? '' : ' ') + chunk;
              pageChars += chunk.length;
            }
            if ('hasEOL' in item && item.hasEOL && current.trim()) {
              lines.push(current.trim());
              current = '';
            }
            if (y !== null) lastY = y;
          }
          if (current.trim()) lines.push(current.trim());
          if (lines.length > 0) {
            const pageText = lines.join('\n').slice(0, remainingBudget);
            pages.push(pageText);
            totalChars += pageText.length;
          }
        } finally {
          page.cleanup();
        }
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
    if (dataCopy.byteLength > 0) dataCopy.fill(0);
    await task.destroy().catch(() => undefined);
  }
}
