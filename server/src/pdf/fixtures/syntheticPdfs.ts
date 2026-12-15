// Synthetic valid PDF fixtures for D3 tests (never real documents).
import { createHash } from 'node:crypto';

function escapePdfText(line: string): string {
  return line.replace(/\\/g, '\\\\').replace(/\(/g, '\\(').replace(/\)/g, '\\)');
}

function buildPdf(objects: string[], encryptDict?: string): Buffer {
  const chunks: string[] = ['%PDF-1.4\n'];
  const offsets: number[] = [0];
  let len = Buffer.byteLength(chunks[0]!, 'latin1');

  for (let i = 0; i < objects.length; i += 1) {
    offsets.push(len);
    const obj = `${i + 1} 0 obj\n${objects[i]}\nendobj\n`;
    chunks.push(obj);
    len += Buffer.byteLength(obj, 'latin1');
  }

  const xrefStart = len;
  const xrefRows = [`xref\n0 ${objects.length + 1}\n`, '0000000000 65535 f \n'];
  for (let i = 1; i < offsets.length; i += 1) {
    xrefRows.push(`${String(offsets[i]).padStart(10, '0')} 00000 n \n`);
  }
  const encryptRef = encryptDict ? ` /Encrypt ${encryptDict}` : '';
  const trailer =
    `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R${encryptRef} /ID [<0123456789abcdef0123456789abcdef><0123456789abcdef0123456789abcdef>] >>\n` +
    `startxref\n${xrefStart}\n%%EOF\n`;

  return Buffer.from(chunks.join('') + xrefRows.join('') + trailer, 'latin1');
}

/** Builds a minimal, valid, unprotected PDF with the given lines of text. */
export function makeSyntheticPdf(lines: string[]): Buffer {
  const textOps = lines
    .map((line, i) => `${i === 0 ? '' : '0 -16 Td '}(${escapePdfText(line)}) Tj`)
    .join('\n');
  const stream = `BT\n/F1 12 Tf\n50 750 Td\n${textOps}\nET`;
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>',
    `<< /Length ${Buffer.byteLength(stream, 'latin1')} >>\nstream\n${stream}\nendstream`,
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
  ];
  return buildPdf(objects);
}

/**
 * Builds a minimal PDF declaring Standard Security encryption (/Encrypt dictionary),
 * so pdfjs-dist rejects reading it without a password (PasswordException).
 */
export function makePasswordPdf(): Buffer {
  const fakeO = createHash('md5').update('owner-secret').digest().toString('hex') + '00'.repeat(16);
  const fakeU = createHash('md5').update('user-secret').digest().toString('hex') + '00'.repeat(16);
  const stream = 'BT /F1 12 Tf 50 750 Td (CONFIDENTIAL) Tj ET';
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>',
    `<< /Length ${Buffer.byteLength(stream, 'latin1')} >>\nstream\n${stream}\nendstream`,
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
    `<< /Filter /Standard /V 1 /R 2 /O <${fakeO}> /U <${fakeU}> /P -4 >>`,
  ];
  return buildPdf(objects, '6 0 R');
}
