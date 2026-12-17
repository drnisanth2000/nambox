// PDF filing folder rules (D3, design §7): never propose Downloads or Desktop.
export interface PdfFilingRule {
  name: string;
  folder: string;
  match?: {
    senderIncludes?: string;
    subjectIncludes?: string;
    attachmentIncludes?: string;
  };
}

const CONTROL_OR_NULL = /[\u0000-\u001f\u007f]/;
const INVISIBLE_FORMAT = /\p{Cf}/gu;
const FORBIDDEN_NAME = /^(?:downloads|desktop)\.?$/i;

export function isForbiddenPdfFolder(folder: string): boolean {
  if (CONTROL_OR_NULL.test(folder)) return true;
  const cleaned = folder.normalize('NFKC').replace(INVISIBLE_FORMAT, '').trim();
  if (!cleaned) return true;
  const segments = cleaned.replaceAll('\\', '/').replace(/\/+$/, '').split('/');
  if (segments.length === 0) return true;
  for (const rawSeg of segments) {
    const seg = rawSeg.trim();
    if (seg === '.' || seg === '..' || FORBIDDEN_NAME.test(seg)) return true;
  }
  return false;
}

export function assertAllowedPdfFolder(folder: string): string {
  const trimmed = folder.trim();
  if (isForbiddenPdfFolder(trimmed)) {
    throw new Error('Downloads and Desktop (and unsafe folder paths) are never allowed as PDF filing folders');
  }
  return trimmed;
}

export function pickPdfFolder(
  mail: { sender: string; subject: string; attachmentName: string },
  rules: readonly PdfFilingRule[],
  defaultFolder: string,
): { folder: string; matchedRule: string | null } {
  const sender = mail.sender.toLowerCase();
  const subject = mail.subject.toLowerCase();
  const attachment = mail.attachmentName.toLowerCase();

  for (const rule of rules) {
    const m = rule.match;
    if (!m) continue;
    const s = m.senderIncludes?.trim();
    const sub = m.subjectIncludes?.trim();
    const att = m.attachmentIncludes?.trim();
    if (!s && !sub && !att) continue;
    const senderOk = !s || sender.includes(s.toLowerCase());
    const subjectOk = !sub || subject.includes(sub.toLowerCase());
    const attachmentOk = !att || attachment.includes(att.toLowerCase());
    if (senderOk && subjectOk && attachmentOk) {
      return { folder: assertAllowedPdfFolder(rule.folder), matchedRule: rule.name };
    }
  }

  return { folder: assertAllowedPdfFolder(defaultFolder), matchedRule: null };
}
