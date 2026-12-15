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

const FORBIDDEN_SEGMENT = /(?:^|\/)(?:downloads|desktop)(?:\/|$)/i;

export function isForbiddenPdfFolder(folder: string): boolean {
  const normalized = folder.trim().replaceAll('\\', '/').replace(/\/+$/, '');
  if (!normalized) return true;
  return FORBIDDEN_SEGMENT.test(normalized);
}

export function assertAllowedPdfFolder(folder: string): string {
  const trimmed = folder.trim();
  if (isForbiddenPdfFolder(trimmed)) {
    throw new Error('Downloads and Desktop are never allowed as PDF filing folders');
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
    const senderOk = !m.senderIncludes || sender.includes(m.senderIncludes.toLowerCase());
    const subjectOk = !m.subjectIncludes || subject.includes(m.subjectIncludes.toLowerCase());
    const attachmentOk = !m.attachmentIncludes || attachment.includes(m.attachmentIncludes.toLowerCase());
    if (senderOk && subjectOk && attachmentOk) {
      return { folder: assertAllowedPdfFolder(rule.folder), matchedRule: rule.name };
    }
  }

  return { folder: assertAllowedPdfFolder(defaultFolder), matchedRule: null };
}
