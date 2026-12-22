// GB5 (V2-26, V2-29): Pure India Financial Year (1 April – 31 March) folder tree builder,
// document-date file naming, and strict Downloads/Desktop blocklist for both GDrive and Mac targets.

export const CA_CATEGORIES = [
  'Invoices & Receipts',
  'Bank Statements',
  'Tax & GST',
  'Insurance',
  'Clinic Ops',
  'Education',
  'General',
] as const;

export type CaCategory = (typeof CA_CATEGORIES)[number];

export const PERMANENT_FOLDER = 'Permanent';
export const DEFAULT_FILING_ROOT = 'NamBox';

const IST_OFFSET_MS = 330 * 60 * 1000; // UTC+05:30 (India Standard Time)
const ISO_DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const CONTROL_OR_NULL = /[\u0000-\u001f\u007f]/;
const INVISIBLE_FORMAT = /\p{Cf}/gu;
const FORBIDDEN_SEGMENT = /^(?:downloads|desktop)\.?$/i;
const ILLEGAL_FILENAME_CHARS = /[<>:"/\\|?*]+/g;
const EXTENSION_RE = /^[a-z0-9]{1,10}$/;
const UUID_RE = /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi;

export class FilingPathError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'FilingPathError';
  }
}

export interface IndiaFinancialYear {
  startYear: number;
  endYear: number;
  /** Human-readable India FY label, e.g. `FY2026-27`. */
  label: string;
}

/**
 * Validates and parses a strict `YYYY-MM-DD` calendar date string.
 * Rejects impossible calendar dates such as `2026-02-30`.
 */
export function parseIsoCalendarDate(raw: string): { year: number; month: number; day: number; iso: string } {
  const trimmed = raw.trim();
  const match = ISO_DATE_RE.exec(trimmed);
  if (!match) {
    throw new FilingPathError(`Invalid document date "${raw}". Expected YYYY-MM-DD.`);
  }
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (year < 1900 || year > 2199 || month < 1 || month > 12 || day < 1 || day > 31) {
    throw new FilingPathError(`Invalid document date "${raw}".`);
  }
  const check = new Date(Date.UTC(year, month - 1, day));
  if (
    check.getUTCFullYear() !== year
    || check.getUTCMonth() !== month - 1
    || check.getUTCDate() !== day
  ) {
    throw new FilingPathError(`Invalid calendar date "${raw}".`);
  }
  return { year, month, day, iso: trimmed };
}

/**
 * Computes the India Financial Year (1 April – 31 March) for a given calendar date string or Date.
 * - `2026-03-31` -> `FY2025-26`
 * - `2026-04-01` -> `FY2026-27`
 * Date objects are evaluated in IST (UTC+05:30).
 */
export function getIndiaFinancialYear(dateInput: string | Date): IndiaFinancialYear {
  let year: number;
  let month: number;
  if (typeof dateInput === 'string') {
    const parsed = parseIsoCalendarDate(dateInput);
    year = parsed.year;
    month = parsed.month;
  } else if (dateInput instanceof Date && !Number.isNaN(dateInput.getTime())) {
    const ist = new Date(dateInput.getTime() + IST_OFFSET_MS);
    year = ist.getUTCFullYear();
    month = ist.getUTCMonth() + 1;
  } else {
    throw new FilingPathError('A valid document date is required to compute the India financial year.');
  }
  const startYear = month >= 4 ? year : year - 1;
  const endYear = startYear + 1;
  const endShort = String(endYear % 100).padStart(2, '0');
  return { startYear, endYear, label: `FY${startYear}-${endShort}` };
}

/**
 * Checks whether a filing path or folder segment violates NamBox safety rules:
 * - Rejects `Downloads` and `Desktop` in any casing, unicode NFKC fold, trailing dot,
 *   invisible-character disguise, POSIX, Mac (`/Users/x/Desktop`), tilde (`~/Downloads`),
 *   or Windows (`C:\Users\x\Downloads`) variant.
 * - Rejects path traversal (`.`, `..`), control chars, and empty paths.
 */
export function isBlockedFilingPath(rawPath: string): boolean {
  if (typeof rawPath !== 'string') return true;
  if (CONTROL_OR_NULL.test(rawPath)) return true;
  const cleaned = rawPath.normalize('NFKC').replace(INVISIBLE_FORMAT, '').trim();
  if (!cleaned || CONTROL_OR_NULL.test(cleaned)) return true;

  const normalized = cleaned.replaceAll('\\', '/');
  const rawSegments = normalized.split('/');
  let meaningful = 0;

  for (let i = 0; i < rawSegments.length; i += 1) {
    const seg = rawSegments[i]!.trim();
    if (!seg) continue;
    // Skip leading tilde or Windows drive root when checking segments, still inspect the rest.
    if (i === 0 && (seg === '~' || /^[a-z]:$/i.test(seg))) continue;
    meaningful += 1;
    if (seg === '.' || seg === '..' || FORBIDDEN_SEGMENT.test(seg)) return true;
    if (seg.includes(':')) return true;
  }

  return meaningful === 0;
}

/** Validates and normalizes a folder path into clean forward-slash segments. */
export function assertAllowedFilingPath(rawPath: string): string {
  if (isBlockedFilingPath(rawPath)) {
    throw new FilingPathError(
      'Downloads, Desktop, and unsafe traversal paths are never allowed as filing folders.',
    );
  }
  const cleaned = rawPath
    .normalize('NFKC')
    .replace(INVISIBLE_FORMAT, '')
    .trim()
    .replaceAll('\\', '/');
  const rawParts = cleaned.split('/');
  const segments: string[] = [];
  for (let i = 0; i < rawParts.length; i += 1) {
    const seg = rawParts[i]!.trim();
    if (!seg) continue;
    if (i === 0 && (seg === '~' || /^[a-z]:$/i.test(seg))) {
      throw new FilingPathError(
        'Filing paths must be relative to the NamBox root or a validated folder without drive/tilde prefixes.',
      );
    }
    if (seg === '.' || seg === '..' || FORBIDDEN_SEGMENT.test(seg) || seg.includes(':')) {
      throw new FilingPathError(
        'Downloads, Desktop, and unsafe traversal paths are never allowed as filing folders.',
      );
    }
    segments.push(seg);
  }
  if (segments.length === 0) {
    throw new FilingPathError('Filing folder path cannot be empty.');
  }
  return segments.join('/');
}

/**
 * Sanitizes a single human-readable folder segment or filename token against
 * path traversal, separators, control chars, invisible chars, and machine UUIDs.
 */
export function sanitizePathSegment(raw: string, label: string, maxLen = 80): string {
  if (typeof raw !== 'string') {
    throw new FilingPathError(`${label} must be text.`);
  }
  const cleaned = raw
    .normalize('NFKC')
    .replace(INVISIBLE_FORMAT, '')
    .replace(CONTROL_OR_NULL, '')
    .replace(UUID_RE, '')
    .replace(ILLEGAL_FILENAME_CHARS, ' ')
    .replace(/\.\.+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/^\.+|\.+$/g, '')
    .trim();

  if (!cleaned) {
    throw new FilingPathError(`${label} cannot be empty after sanitization.`);
  }
  if (FORBIDDEN_SEGMENT.test(cleaned)) {
    throw new FilingPathError(
      'Downloads and Desktop are never allowed as filing folder names.',
    );
  }
  return cleaned.slice(0, maxLen).trim();
}

export interface FilingFolderOptions {
  workspace: string;
  documentDate?: string | null;
  category?: string | null;
  permanent?: boolean;
  /** Optional prefix (e.g. `NamBox`) for full display paths; excluded by default from 3-level tree. */
  rootFolder?: string | null;
  /** Must be explicitly true to allow `fallbackDate` when `documentDate` is missing. */
  allowMissingDocumentDate?: boolean;
  fallbackDate?: string | null;
}

export interface FilingFolderResult {
  rootFolder: string | null;
  fyFolder: string | null;
  folderPath: string;
  segments: string[];
  permanent: boolean;
  documentDateUsed: string | null;
}

function resolveDocumentDate(opts: {
  documentDate?: string | null | undefined;
  allowMissingDocumentDate?: boolean | undefined;
  fallbackDate?: string | null | undefined;
}): string {
  if (typeof opts.documentDate === 'string' && opts.documentDate.trim() !== '') {
    return parseIsoCalendarDate(opts.documentDate).iso;
  }
  if (opts.allowMissingDocumentDate === true) {
    if (typeof opts.fallbackDate === 'string' && opts.fallbackDate.trim() !== '') {
      return parseIsoCalendarDate(opts.fallbackDate).iso;
    }
    throw new FilingPathError('Missing document date: provide fallbackDate when allowMissingDocumentDate is true.');
  }
  throw new FilingPathError(
    'Document date is required (download or today date is never substituted automatically).',
  );
}

/**
 * Builds the identical 3-level India FY folder tree used on both Google Drive and Mac:
 * - Dated docs: `<Workspace>/FY2026-27/<Category>`
 * - Permanent docs: `<Workspace>/Permanent`
 */
export function buildFilingFolderPath(opts: FilingFolderOptions): FilingFolderResult {
  const workspace = sanitizePathSegment(opts.workspace, 'Workspace', 60);
  const rootFolder = opts.rootFolder
    ? sanitizePathSegment(opts.rootFolder, 'Root folder', 60)
    : null;

  const segments: string[] = [];
  if (rootFolder) segments.push(rootFolder);
  segments.push(workspace);

  if (opts.permanent === true) {
    segments.push(PERMANENT_FOLDER);
    const folderPath = assertAllowedFilingPath(segments.join('/'));
    const docDate = typeof opts.documentDate === 'string' && opts.documentDate.trim()
      ? parseIsoCalendarDate(opts.documentDate).iso
      : null;
    return {
      rootFolder,
      fyFolder: null,
      folderPath,
      segments,
      permanent: true,
      documentDateUsed: docDate,
    };
  }

  const documentDateUsed = resolveDocumentDate(opts);
  const fy = getIndiaFinancialYear(documentDateUsed);
  const category = sanitizePathSegment(opts.category || 'General', 'Category', 60);

  segments.push(fy.label, category);
  const folderPath = assertAllowedFilingPath(segments.join('/'));
  return {
    rootFolder,
    fyFolder: fy.label,
    folderPath,
    segments,
    permanent: false,
    documentDateUsed,
  };
}

export interface DocumentFileNameOptions {
  documentDate?: string | null;
  allowMissingDocumentDate?: boolean;
  fallbackDate?: string | null;
  entity: string;
  docType: string;
  shortRef?: string | null;
  extension?: string;
}

/**
 * Formats a human-readable document-date filename:
 * `YYYY-MM-DD <Entity/MainWord> <DocType> [<ShortRef>].<ext>`
 * Never uses today's date or download date unless `allowMissingDocumentDate: true` and `fallbackDate` are explicit.
 */
export function buildDocumentFileName(opts: DocumentFileNameOptions): string {
  const dateIso = resolveDocumentDate(opts);
  const entity = sanitizePathSegment(opts.entity, 'Entity', 48);
  const docType = sanitizePathSegment(opts.docType, 'Document type', 40);
  const rawRef = typeof opts.shortRef === 'string' ? opts.shortRef.trim() : '';
  const shortRef = rawRef ? sanitizePathSegment(rawRef, 'Short reference', 32) : '';

  const ext = (opts.extension ?? 'pdf').trim().replace(/^\.+/, '').toLowerCase();
  if (!EXTENSION_RE.test(ext)) {
    throw new FilingPathError(`Invalid file extension "${opts.extension}".`);
  }

  const parts = [dateIso, entity, docType];
  if (shortRef) parts.push(shortRef);
  const baseName = parts.join(' ').replace(/\s+/g, ' ').trim();
  const fullName = `${baseName}.${ext}`;

  if (fullName.includes('/') || fullName.includes('\\') || fullName.includes('..') || CONTROL_OR_NULL.test(fullName)) {
    throw new FilingPathError('Generated filename failed safety validation.');
  }
  return fullName;
}

export interface FilingTargetPreviewInput {
  workspace: string;
  category?: string | null;
  permanent?: boolean;
  documentDate?: string | null;
  allowMissingDocumentDate?: boolean;
  fallbackDate?: string | null;
  entity: string;
  docType: string;
  shortRef?: string | null;
  extension?: string;
  rootFolder?: string | null;
  customFolderPath?: string | null;
}

export interface FilingTargetPreview {
  fyFolder: string | null;
  folderPath: string;
  fileName: string;
  fullPath: string;
  segments: string[];
  permanent: boolean;
  documentDateUsed: string;
}

/** Builds a validated preview of folder path + document-date filename for UI and API preview. */
export function buildFilingTargetPreview(input: FilingTargetPreviewInput): FilingTargetPreview {
  const documentDateUsed = resolveDocumentDate(input);
  let folderPath: string;
  let fyFolder: string | null = null;
  let segments: string[];
  const permanent = input.permanent === true;

  if (typeof input.customFolderPath === 'string' && input.customFolderPath.trim() !== '') {
    folderPath = assertAllowedFilingPath(input.customFolderPath);
    segments = folderPath.split('/');
    fyFolder = permanent ? null : getIndiaFinancialYear(documentDateUsed).label;
  } else {
    const built = buildFilingFolderPath({
      workspace: input.workspace,
      documentDate: documentDateUsed,
      category: input.category ?? null,
      permanent,
      rootFolder: input.rootFolder ?? null,
    });
    folderPath = built.folderPath;
    fyFolder = built.fyFolder;
    segments = built.segments;
  }

  const fileName = buildDocumentFileName({
    documentDate: documentDateUsed,
    entity: input.entity,
    docType: input.docType,
    shortRef: input.shortRef ?? null,
    ...(input.extension !== undefined ? { extension: input.extension } : {}),
  });

  return {
    fyFolder,
    folderPath,
    fileName,
    fullPath: `${folderPath}/${fileName}`,
    segments,
    permanent,
    documentDateUsed,
  };
}
