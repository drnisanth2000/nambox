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
export const MAX_FILENAME_UTF8_BYTES = 255;

const IST_OFFSET_MS = 330 * 60 * 1000; // UTC+05:30 (India Standard Time)
const ISO_DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const CONTROL_OR_NULL = /[\u0000-\u001f\u007f]/;
const CONTROL_OR_NULL_GLOBAL = /[\u0000-\u001f\u007f]/g;
const INVISIBLE_FORMAT = /\p{Cf}/gu;
const INVISIBLE_FORMAT_TEST = /\p{Cf}/u;
const FORBIDDEN_SEGMENT = /^(?:downloads|desktop)[\s.]*$/iu;
const WINDOWS_RESERVED_RE = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\..*)?$/i;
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
 * Truncates a UTF-8 string cleanly at code-point boundaries to at most `maxBytes`.
 */
function truncateUtf8(input: string, maxBytes: number): string {
  if (maxBytes <= 0) return '';
  if (Buffer.byteLength(input, 'utf8') <= maxBytes) return input;
  let out = '';
  let used = 0;
  for (const ch of input) {
    const size = Buffer.byteLength(ch, 'utf8');
    if (used + size > maxBytes) break;
    out += ch;
    used += size;
  }
  return out.trimEnd();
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
 * - Rejects `Downloads` and `Desktop` in any casing, unicode NFKC fold, trailing dots/spaces
 *   (e.g. `Downloads..`, `Desktop...`, `Downloads. .`), invisible-character disguise, POSIX,
 *   Mac (`/Users/x/Desktop`), tilde (`~/Downloads`), or Windows (`C:\Users\x\Downloads`) variant.
 * - Rejects drive/tilde prefixes (`C:/Clinic`, `~/Clinic`), colon segments, path traversal (`.`, `..`),
 *   control chars, empty paths, and empty-segment-only paths (`'/'`, `'///'`, `'\\\\'`).
 */
export function isBlockedFilingPath(rawPath: string): boolean {
  if (typeof rawPath !== 'string') return true;
  if (CONTROL_OR_NULL.test(rawPath)) return true;
  const cleaned = rawPath.normalize('NFKC').replace(INVISIBLE_FORMAT, '').trim();
  if (!cleaned || CONTROL_OR_NULL.test(cleaned)) return true;

  const normalized = cleaned.replaceAll('\\', '/');
  // Reject absolute POSIX/UNC/root-relative paths explicitly instead of silently stripping '/'.
  if (normalized.startsWith('/')) return true;

  const rawSegments = normalized.split('/');
  let meaningful = 0;

  for (let i = 0; i < rawSegments.length; i += 1) {
    const seg = rawSegments[i]!.trim();
    if (!seg) continue;
    // Reject tilde and Windows drive-letter prefixes outright (even after leading slashes/spaces).
    if (meaningful === 0 && (seg === '~' || /^[a-z]:$/i.test(seg))) return true;
    meaningful += 1;
    if (seg === '.' || seg === '..' || FORBIDDEN_SEGMENT.test(seg)) return true;
    if (seg.includes(':')) return true;
  }

  return meaningful === 0;
}

/** Validates and normalizes a relative folder path into clean forward-slash segments. */
export function assertAllowedFilingPath(rawPath: string): string {
  if (isBlockedFilingPath(rawPath)) {
    throw new FilingPathError(
      'Downloads, Desktop, absolute paths, drive/tilde prefixes, and unsafe traversal paths are never allowed as filing folders. Use a relative subfolder inside your NamBox root.',
    );
  }
  const cleaned = rawPath
    .normalize('NFKC')
    .replace(INVISIBLE_FORMAT, '')
    .trim()
    .replaceAll('\\', '/');
  if (cleaned.startsWith('/')) {
    throw new FilingPathError(
      'Use a relative subfolder path inside your NamBox root (absolute paths starting with / or \\ are not allowed).',
    );
  }
  const rawParts = cleaned.split('/');
  const segments: string[] = [];
  for (let i = 0; i < rawParts.length; i += 1) {
    const seg = rawParts[i]!.trim();
    if (!seg) continue;
    if (segments.length === 0 && (seg === '~' || /^[a-z]:$/i.test(seg))) {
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
 * path traversal, separators, control chars (global), invisible chars, and machine UUIDs.
 */
export function sanitizePathSegment(raw: string, label: string, maxLen = 80): string {
  if (typeof raw !== 'string') {
    throw new FilingPathError(`${label} must be text.`);
  }
  const cleaned = raw
    .normalize('NFKC')
    .replace(INVISIBLE_FORMAT, '')
    .replace(CONTROL_OR_NULL_GLOBAL, '')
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
  if (WINDOWS_RESERVED_RE.test(cleaned)) {
    throw new FilingPathError(`${label} cannot use a reserved system name.`);
  }
  return cleaned.slice(0, maxLen).trim();
}

/**
 * Strictly validates a caller-provided direct PDF filename:
 * - No control chars or invisible Unicode format chars (`\p{Cf}`)
 * - No path separators (`/`, `\`), traversal (`..`), or illegal filename chars
 * - No leading dot (hidden file), must end in `.pdf`, length > 4
 * - No machine UUIDs and no Windows reserved device names (`CON`, `PRN`, `AUX`, `NUL`, `COM1`..`LPT9`)
 * - Final UTF-8 length <= 255 bytes
 */
export function sanitizeDirectPdfFileName(raw: string): string {
  if (typeof raw !== 'string') {
    throw new FilingPathError('Filing filename must be text.');
  }
  if (CONTROL_OR_NULL.test(raw) || INVISIBLE_FORMAT_TEST.test(raw)) {
    throw new FilingPathError('Filing filename contains disallowed control or invisible characters.');
  }

  const trimmed = raw.normalize('NFKC').trim();
  if (!trimmed) {
    throw new FilingPathError('Filing filename cannot be empty.');
  }
  if (
    trimmed.includes('/')
    || trimmed.includes('\\')
    || trimmed.includes('..')
    || ILLEGAL_FILENAME_CHARS.test(trimmed)
  ) {
    ILLEGAL_FILENAME_CHARS.lastIndex = 0;
    throw new FilingPathError('Filing filename must not contain path separators, traversal, or illegal characters.');
  }
  ILLEGAL_FILENAME_CHARS.lastIndex = 0;

  if (trimmed.startsWith('.') || !trimmed.toLowerCase().endsWith('.pdf') || trimmed.length <= 4) {
    throw new FilingPathError('Filing filename must be a non-hidden .pdf file name.');
  }
  if (UUID_RE.test(trimmed)) {
    UUID_RE.lastIndex = 0;
    throw new FilingPathError('Filing filename must be human-readable and must not contain machine UUIDs.');
  }
  UUID_RE.lastIndex = 0;

  const stem = trimmed.slice(0, -4).trim();
  if (!stem || WINDOWS_RESERVED_RE.test(stem) || WINDOWS_RESERVED_RE.test(trimmed)) {
    throw new FilingPathError('Filing filename cannot be empty or use a reserved system name.');
  }
  const datePrefixMatch = /^(\d{4}-\d{2}-\d{2})\s+\S/.exec(stem);
  if (!datePrefixMatch) {
    throw new FilingPathError('Filing filename must begin with a valid YYYY-MM-DD document date prefix.');
  }
  parseIsoCalendarDate(datePrefixMatch[1]!);
  if (Buffer.byteLength(trimmed, 'utf8') > MAX_FILENAME_UTF8_BYTES) {
    throw new FilingPathError(`Filing filename must not exceed ${MAX_FILENAME_UTF8_BYTES} UTF-8 bytes.`);
  }
  return trimmed;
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
 * Guarantees final UTF-8 byte length <= 255 bytes.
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
  const suffix = `.${ext}`;
  const maxBaseBytes = MAX_FILENAME_UTF8_BYTES - Buffer.byteLength(suffix, 'utf8');
  const baseName = truncateUtf8(parts.join(' ').replace(/\s+/g, ' ').trim(), maxBaseBytes);
  const fullName = `${baseName}${suffix}`;

  if (
    fullName.includes('/')
    || fullName.includes('\\')
    || fullName.includes('..')
    || CONTROL_OR_NULL.test(fullName)
    || Buffer.byteLength(fullName, 'utf8') > MAX_FILENAME_UTF8_BYTES
  ) {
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
