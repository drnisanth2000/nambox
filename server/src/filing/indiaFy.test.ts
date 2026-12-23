import { describe, expect, it } from 'vitest';
import {
  CA_CATEGORIES,
  FilingPathError,
  PERMANENT_FOLDER,
  assertAllowedFilingPath,
  buildDocumentFileName,
  buildFilingFolderPath,
  buildFilingTargetPreview,
  getIndiaFinancialYear,
  isBlockedFilingPath,
  sanitizePathSegment,
} from './indiaFy.js';

describe('India FY folder tree & document-date naming (GB5, V2-26, V2-29)', () => {
  it('rolls over India FY strictly between March 31 and April 1', () => {
    expect(getIndiaFinancialYear('2026-03-31')).toEqual({
      startYear: 2025,
      endYear: 2026,
      label: 'FY2025-26',
    });
    expect(getIndiaFinancialYear('2026-04-01')).toEqual({
      startYear: 2026,
      endYear: 2027,
      label: 'FY2026-27',
    });
    // 2026-03-31 20:00 UTC is 2026-04-01 01:30 IST -> FY2026-27
    expect(getIndiaFinancialYear(new Date('2026-03-31T20:00:00Z')).label).toBe('FY2026-27');
    // 2026-03-31 18:00 UTC is 2026-03-31 23:30 IST -> FY2025-26
    expect(getIndiaFinancialYear(new Date('2026-03-31T18:00:00Z')).label).toBe('FY2025-26');
  });

  it('rejects impossible or malformed calendar dates', () => {
    expect(() => getIndiaFinancialYear('2026-02-30')).toThrow(FilingPathError);
    expect(() => getIndiaFinancialYear('31-03-2026')).toThrow(FilingPathError);
    expect(() => getIndiaFinancialYear('')).toThrow(FilingPathError);
  });

  it('builds identical 3-level FY tree and Permanent folder for all CA categories', () => {
    for (const category of CA_CATEGORIES) {
      const built = buildFilingFolderPath({
        workspace: 'Clinic',
        documentDate: '2026-04-01',
        category,
      });
      expect(built.fyFolder).toBe('FY2026-27');
      expect(built.folderPath).toBe(`Clinic/FY2026-27/${category}`);
      expect(built.segments).toEqual(['Clinic', 'FY2026-27', category]);
      expect(built.permanent).toBe(false);
    }

    const perm = buildFilingFolderPath({
      workspace: 'Personal',
      permanent: true,
    });
    expect(perm.fyFolder).toBeNull();
    expect(perm.folderPath).toBe(`Personal/${PERMANENT_FOLDER}`);
    expect(perm.segments).toEqual(['Personal', 'Permanent']);
    expect(perm.permanent).toBe(true);
  });

  it('formats human-readable document-date filenames and never substitutes today silently', () => {
    expect(
      buildDocumentFileName({
        documentDate: '2026-03-31',
        entity: 'Horizon Bank',
        docType: 'Statement',
        shortRef: 'Q4',
      }),
    ).toBe('2026-03-31 Horizon Bank Statement Q4.pdf');

    expect(
      buildDocumentFileName({
        documentDate: '2026-04-01',
        entity: 'Acme Labs',
        docType: 'Invoice',
        extension: '.PDF',
      }),
    ).toBe('2026-04-01 Acme Labs Invoice.pdf');

    // Missing document date must throw rather than substituting today/download date.
    expect(() =>
      buildDocumentFileName({
        documentDate: null,
        entity: 'Acme',
        docType: 'Invoice',
      }),
    ).toThrow(/Document date is required/);

    // Explicit fallback allowed only when caller sets allowMissingDocumentDate: true.
    expect(
      buildDocumentFileName({
        documentDate: null,
        allowMissingDocumentDate: true,
        fallbackDate: '2026-05-10',
        entity: 'Acme',
        docType: 'Receipt',
      }),
    ).toBe('2026-05-10 Acme Receipt.pdf');
  });

  it('strips path traversal, control chars, and machine UUIDs from human-readable names', () => {
    expect(
      sanitizePathSegment('Acme 0190e000-0000-7000-8000-000000000042 ../Corp', 'Entity'),
    ).toBe('Acme Corp');

    expect(
      buildDocumentFileName({
        documentDate: '2026-04-02',
        entity: '../Evil/Vendor',
        docType: 'Tax\\Invoice',
        shortRef: '0190e000-0000-7000-8000-000000000001 INV-9',
      }),
    ).toBe('2026-04-02 Evil Vendor Tax Invoice INV-9.pdf');
  });

  it('blocks Downloads and Desktop across POSIX, Mac, tilde, Windows, Unicode, and traversal variants', () => {
    const blocked = [
      'Downloads',
      'downloads/sub',
      '~/Downloads',
      '~/desktop/bills',
      '~/Clinic/FY2026-27/General',
      '/~/Clinic/FY2026-27/General',
      '\\~/Clinic/FY2026-27/General',
      '/Users/owner/Clinic/FY2026-27/General',
      '/Users/owner/Downloads',
      '/Users/owner/Desktop/Taxes',
      'C:\\Users\\owner\\Downloads',
      'C:\\Users\\owner\\Desktop\\2026',
      'C:/Clinic/FY2026-27/General',
      'Clinic/Downloads..',
      'Clinic/Desktop...',
      'Clinic/Downloads. .',
      '/',
      '///',
      '\\\\',
      'Clinic/\uFF24ownloads',
      'Clinic/Downloads\u200B',
      'Clinic/Desktop.',
      '../Clinic/FY2026-27/General',
      'Clinic/../../etc',
      'Clinic/FY2026-27\0/General',
      '',
    ];
    for (const candidate of blocked) {
      expect(isBlockedFilingPath(candidate), candidate).toBe(true);
      expect(() => assertAllowedFilingPath(candidate), candidate).toThrow(FilingPathError);
    }

    expect(isBlockedFilingPath('Clinic/FY2026-27/Tax & GST')).toBe(false);
    expect(assertAllowedFilingPath('Clinic\\FY2026-27\\Tax & GST')).toBe('Clinic/FY2026-27/Tax & GST');
  });

  it('validates direct PDF filenames and enforces 255-byte UTF-8 cap (including repeated invisible-char calls)', async () => {
    const { sanitizeDirectPdfFileName, MAX_FILENAME_UTF8_BYTES } = await import('./indiaFy.js');
    expect(sanitizeDirectPdfFileName('2026-04-01 Horizon Invoice.pdf')).toBe('2026-04-01 Horizon Invoice.pdf');
    for (const bad of [
      '.hidden.pdf',
      'note.txt',
      'CON.pdf',
      'nul.pdf',
      'Invoice.pdf',
      '2026-02-30 Bad Date.pdf',
      '2026-04-01.pdf',
      '0190e000-0000-7000-8000-000000000001.pdf',
      'bad\u0007name.pdf',
      '2026-04-01 bad\u200Bname.pdf',
      '2026-04-01 bad\u200Bname.pdf',
      `2026-04-01 ${'é'.repeat(130)}.pdf`,
    ]) {
      expect(() => sanitizeDirectPdfFileName(bad), bad).toThrow(FilingPathError);
    }

    const built = buildDocumentFileName({
      documentDate: '2026-04-01',
      entity: 'रसीद'.repeat(20),
      docType: 'चालान'.repeat(20),
      shortRef: 'बिल'.repeat(20),
    });
    expect(Buffer.byteLength(built, 'utf8')).toBeLessThanOrEqual(MAX_FILENAME_UTF8_BYTES);
    expect(built.endsWith('.pdf')).toBe(true);
    expect(sanitizePathSegment('a\u0001b\u0002c', 'Test')).toBe('abc');
  });

  it('builds validated end-to-end target previews', () => {
    const preview = buildFilingTargetPreview({
      workspace: 'Clinic',
      category: 'Tax & GST',
      documentDate: '2026-03-31',
      entity: 'Metro Supply',
      docType: 'Invoice',
      shortRef: 'GST-77',
    });
    expect(preview).toEqual({
      fyFolder: 'FY2025-26',
      folderPath: 'Clinic/FY2025-26/Tax & GST',
      fileName: '2026-03-31 Metro Supply Invoice GST-77.pdf',
      fullPath: 'Clinic/FY2025-26/Tax & GST/2026-03-31 Metro Supply Invoice GST-77.pdf',
      segments: ['Clinic', 'FY2025-26', 'Tax & GST'],
      permanent: false,
      documentDateUsed: '2026-03-31',
    });

    expect(() =>
      buildFilingTargetPreview({
        workspace: 'Clinic',
        customFolderPath: '~/Downloads/Taxes',
        documentDate: '2026-04-01',
        entity: 'Metro',
        docType: 'Invoice',
      }),
    ).toThrow(FilingPathError);
  });
});
