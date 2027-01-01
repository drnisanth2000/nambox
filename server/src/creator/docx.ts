// NamBox Creator Pack (Block 1) — Pure-TypeScript zero-dependency OOXML `.docx` generator.
// Generates `01_script_and_storyboard.docx` compatible with Microsoft Word & Google Docs:
//   1. Episode Metadata (incl. Visual Theme, ASCI SGI, Brand Deal, Course/Book Module)
//   2. A/B Packaging Variants (3 Titles & Thumbnail Hooks for YouTube Test & Compare)
//   3. Narration Script
//   4. Citation Check Report
//   5. Affiliate Placements (ASCI/FTC Disclosed)
//   6. Master Production Table:
//      Scene # | Time | Spoken Line | Visual Type (What) | Exact On-Screen Content (How) | Asset Source | SFX | Status
import type { StoryboardDocument } from './types.js';

function escapeXml(text: string): string {
  return text
    // Strip XML 1.0 disallowed C0 control chars & U+FFFE/U+FFFF non-characters (keeps \t, \n, \r).
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F\uFFFE\uFFFF]/g, '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

let crcTable: Uint32Array | null = null;
function crc32(buf: Buffer): number {
  if (!crcTable) {
    crcTable = new Uint32Array(256);
    for (let i = 0; i < 256; i++) {
      let c = i;
      for (let k = 0; k < 8; k++) {
        c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
      }
      crcTable[i] = c >>> 0;
    }
  }
  let crc = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    crc = crcTable[(crc ^ buf[i]!) & 0xff]! ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function buildStoreOnlyZip(entries: Array<{ name: string; data: Buffer }>): Buffer {
  const localParts: Buffer[] = [];
  const centralParts: Buffer[] = [];
  let offset = 0;

  for (const entry of entries) {
    const nameBuf = Buffer.from(entry.name, 'utf8');
    const data = entry.data;
    const crc = crc32(data);

    const localHeader = Buffer.alloc(30);
    localHeader.writeUInt32LE(0x04034b50, 0);
    localHeader.writeUInt16LE(20, 4);
    localHeader.writeUInt16LE(0, 6);
    localHeader.writeUInt16LE(0, 8);
    localHeader.writeUInt16LE(0, 10);
    localHeader.writeUInt16LE(0, 12);
    localHeader.writeUInt32LE(crc, 14);
    localHeader.writeUInt32LE(data.length, 18);
    localHeader.writeUInt32LE(data.length, 22);
    localHeader.writeUInt16LE(nameBuf.length, 26);
    localHeader.writeUInt16LE(0, 28);
    localParts.push(localHeader, nameBuf, data);

    const centralHeader = Buffer.alloc(46);
    centralHeader.writeUInt32LE(0x02014b50, 0);
    centralHeader.writeUInt16LE(20, 4);
    centralHeader.writeUInt16LE(20, 6);
    centralHeader.writeUInt16LE(0, 8);
    centralHeader.writeUInt16LE(0, 10);
    centralHeader.writeUInt16LE(0, 12);
    centralHeader.writeUInt16LE(0, 14);
    centralHeader.writeUInt32LE(crc, 16);
    centralHeader.writeUInt32LE(data.length, 20);
    centralHeader.writeUInt32LE(data.length, 24);
    centralHeader.writeUInt16LE(nameBuf.length, 28);
    centralHeader.writeUInt16LE(0, 30);
    centralHeader.writeUInt16LE(0, 32);
    centralHeader.writeUInt16LE(0, 34);
    centralHeader.writeUInt16LE(0, 36);
    centralHeader.writeUInt32LE(0, 38);
    centralHeader.writeUInt32LE(offset, 42);
    centralParts.push(centralHeader, nameBuf);

    offset += localHeader.length + nameBuf.length + data.length;
  }

  const centralSize = centralParts.reduce((sum, b) => sum + b.length, 0);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralSize, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([...localParts, ...centralParts, eocd]);
}

function headingXml(text: string, level: 1 | 2 | 3): string {
  const sizeHalfPt = level === 1 ? 32 : level === 2 ? 26 : 22;
  const color = level === 1 ? '1E1D1B' : '2A7B76';
  return (
    `<w:p><w:pPr><w:spacing w:before="200" w:after="100"/></w:pPr>`
    + `<w:r><w:rPr><w:b/><w:color w:val="${color}"/><w:sz w:val="${sizeHalfPt}"/></w:rPr>`
    + `<w:t xml:space="preserve">${escapeXml(text)}</w:t></w:r></w:p>`
  );
}

function paragraphXml(text: string, opts: { boldPrefix?: string } = {}): string {
  const prefix = opts.boldPrefix
    ? `<w:r><w:rPr><w:b/><w:sz w:val="20"/></w:rPr><w:t xml:space="preserve">${escapeXml(opts.boldPrefix)}</w:t></w:r>`
    : '';
  return (
    `<w:p><w:pPr><w:spacing w:after="80"/></w:pPr>${prefix}`
    + `<w:r><w:rPr><w:sz w:val="20"/></w:rPr><w:t xml:space="preserve">${escapeXml(text)}</w:t></w:r></w:p>`
  );
}

function tableCellXml(text: string, opts: { header?: boolean } = {}): string {
  const shd = opts.header ? '<w:shd w:val="clear" w:color="auto" w:fill="F4D35E"/>' : '';
  const bold = opts.header ? '<w:b/>' : '';
  return (
    `<w:tc><w:tcPr>${shd}</w:tcPr>`
    + `<w:p><w:r><w:rPr>${bold}<w:sz w:val="18"/></w:rPr>`
    + `<w:t xml:space="preserve">${escapeXml(text)}</w:t></w:r></w:p></w:tc>`
  );
}

function tableXml(headers: readonly string[], rows: string[][]): string {
  const borders =
    '<w:tblBorders>'
    + '<w:top w:val="single" w:sz="4" w:space="0" w:color="B8AFA2"/>'
    + '<w:left w:val="single" w:sz="4" w:space="0" w:color="B8AFA2"/>'
    + '<w:bottom w:val="single" w:sz="4" w:space="0" w:color="B8AFA2"/>'
    + '<w:right w:val="single" w:sz="4" w:space="0" w:color="B8AFA2"/>'
    + '<w:insideH w:val="single" w:sz="4" w:space="0" w:color="DDD4C4"/>'
    + '<w:insideV w:val="single" w:sz="4" w:space="0" w:color="DDD4C4"/>'
    + '</w:tblBorders>';

  const headerRow = `<w:tr>${headers.map((h) => tableCellXml(h, { header: true })).join('')}</w:tr>`;
  const dataRows = rows
    .map((cells) => `<w:tr>${cells.map((c) => tableCellXml(c)).join('')}</w:tr>`)
    .join('');

  return `<w:tbl><w:tblPr>${borders}</w:tblPr>${headerRow}${dataRows}</w:tbl>`;
}

export const MASTER_PRODUCTION_TABLE_HEADERS = [
  'Scene #',
  'Time',
  'Spoken Line',
  'Visual Type (What)',
  'Exact On-Screen Content (How)',
  'Asset Source',
  'SFX',
  'Status',
] as const;

/**
 * Builds a complete, Word/Google Docs-compatible OOXML `.docx` buffer for
 * `01_script_and_storyboard.docx`.
 */
export function buildEpisodeDocxBuffer(doc: StoryboardDocument): Buffer {
  const bodyParts: string[] = [];

  // 1. Title & Episode Metadata
  bodyParts.push(headingXml(`${doc.episode_code} — ${doc.title}`, 1));
  bodyParts.push(headingXml('1. Episode Metadata', 2));
  bodyParts.push(paragraphXml(doc.episode_code, { boldPrefix: 'Episode Code: ' }));
  bodyParts.push(paragraphXml(doc.slug, { boldPrefix: 'Slug: ' }));
  bodyParts.push(paragraphXml(doc.pillar_label, { boldPrefix: 'Content Pillar: ' }));
  bodyParts.push(paragraphXml(doc.visual_theme, { boldPrefix: 'Visual Theme: ' }));
  bodyParts.push(paragraphXml(doc.folder_path, { boldPrefix: 'Active Folder: ' }));
  bodyParts.push(paragraphXml(doc.archive_path, { boldPrefix: 'Archive Target: ' }));
  bodyParts.push(
    paragraphXml(
      `${doc.metrics.total_duration_seconds}s (${doc.metrics.scene_count} scenes) | Avatar screen time: ${Math.round(doc.metrics.avatar_screen_ratio * 100)}% (${doc.metrics.avatar_duration_seconds}s)`,
      { boldPrefix: 'Pacing & Avatar Ratio: ' },
    ),
  );
  bodyParts.push(
    paragraphXml(
      `${doc.metrics.estimated_heygen_credits} credits (episode cap: ${doc.metrics.max_credits_per_episode}) — ${doc.metrics.within_credit_cap ? 'WITHIN CAP' : 'OVER CAP'}`,
      { boldPrefix: 'HeyGen Credit Estimate: ' },
    ),
  );
  bodyParts.push(
    paragraphXml(
      doc.synthetic_media.contains_synthetic_media
        ? `Synthetic Media Detected — ASCI SGI Disclosure: ${doc.synthetic_media.sgi_disclosure_attached ? 'ATTACHED' : 'MISSING (BLOCKED)'} | YouTube containsSyntheticMedia: ${doc.synthetic_media.youtube_altered_content_flag ? 'TRUE' : 'FALSE'}`
        : 'No synthetic media detected',
      { boldPrefix: 'ASCI SGI / Synthetic Media: ' },
    ),
  );
  bodyParts.push(
    paragraphXml(
      doc.brand_deal.is_brand_deal
        ? `Brand Deal (${doc.brand_deal.sponsor_name ?? 'Sponsor'}) — ASCI/FTC Disclosure: ${doc.brand_deal.disclosure_attached ? 'ATTACHED' : 'MISSING (BLOCKED)'}`
        : 'Editorial (Non-Sponsored)',
      { boldPrefix: 'Sponsorship & ASCI/FTC Gate: ' },
    ),
  );
  if (doc.course_or_book_module) {
    bodyParts.push(
      paragraphXml(
        `${doc.course_or_book_module.course_or_book_title} — Module ${doc.course_or_book_module.module_number} (Playlist: ${doc.course_or_book_module.playlist_id} | DM Keyword: ${doc.course_or_book_module.lead_magnet_keyword})`,
        { boldPrefix: 'Course / Book Module: ' },
      ),
    );
  }
  bodyParts.push(paragraphXml(doc.target_platforms.join(', '), { boldPrefix: 'Target Platforms: ' }));
  bodyParts.push(paragraphXml(doc.disclaimer, { boldPrefix: 'Disclaimer: ' }));

  // 2. A/B Packaging Variants (YouTube Test & Compare)
  bodyParts.push(headingXml('2. A/B Packaging Variants (YouTube Test & Compare)', 2));
  bodyParts.push(
    tableXml(
      ['Variant', 'Angle', 'Title', 'Thumbnail Hook'],
      doc.packaging_variants.map((v) => [v.variant, v.angle, v.title, v.thumbnail_hook]),
    ),
  );

  // 3. Narration Script
  bodyParts.push(headingXml('3. Narration Script', 2));
  for (const scene of doc.scenes) {
    bodyParts.push(headingXml(`Scene ${scene.scene_number} (${scene.timecode}) — ${scene.visual_what}`, 3));
    bodyParts.push(paragraphXml(scene.spoken_line));
  }

  // 4. Citation Check Report
  bodyParts.push(headingXml('4. Citation Check Report', 2));
  bodyParts.push(
    paragraphXml(
      `${doc.citation_report.passed ? 'PASSED' : 'BLOCKED'} — ${doc.citation_report.verified_claims} verified / ${doc.citation_report.failed_claims} failed / ${doc.citation_report.unverified_script_claims.length} uncited claims`,
      { boldPrefix: 'Overall Citation Verdict: ' },
    ),
  );
  const citationRows = doc.citation_report.items.map((item) => [
    String(item.scene_number),
    item.citation_id,
    item.source_title ?? '(missing)',
    item.locator ?? '—',
    item.passed ? 'VERIFIED' : `FAILED: ${item.failure_reason ?? 'unknown'}`,
  ]);
  if (citationRows.length > 0) {
    bodyParts.push(
      tableXml(['Scene #', 'Citation ID', 'Source Title', 'Locator', 'Status'], citationRows),
    );
  }

  // 5. Affiliate Placements (ASCI/FTC Disclosed)
  bodyParts.push(headingXml('5. Affiliate Placements (ASCI/FTC Disclosed)', 2));
  if (doc.affiliate_placements.length > 0) {
    bodyParts.push(
      tableXml(
        ['Product', 'Matched Keywords', 'Scenes', 'Affiliate URL'],
        doc.affiliate_placements.map((aff) => [
          aff.product_name,
          aff.matched_keywords.join(', '),
          aff.scene_numbers.join(', '),
          aff.affiliate_url,
        ]),
      ),
    );
  } else {
    bodyParts.push(paragraphXml('No natural affiliate product matches found for this script.'));
  }

  // 6. Master Production Table
  bodyParts.push(headingXml('6. Master Production Table', 2));
  const productionRows = doc.scenes.map((s) => [
    String(s.scene_number),
    s.timecode,
    s.spoken_line,
    `${s.visual_type} — ${s.visual_what}`,
    s.exact_on_screen_how,
    s.asset_source,
    s.sfx,
    s.status,
  ]);
  bodyParts.push(tableXml(MASTER_PRODUCTION_TABLE_HEADERS, productionRows));

  const contentTypesXml =
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n'
    + '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">'
    + '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>'
    + '<Default Extension="xml" ContentType="application/xml"/>'
    + '<Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>'
    + '</Types>';

  const relsXml =
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n'
    + '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'
    + '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>'
    + '</Relationships>';

  const documentXml =
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n'
    + '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">'
    + `<w:body>${bodyParts.join('')}<w:sectPr/></w:body>`
    + '</w:document>';

  return buildStoreOnlyZip([
    { name: '[Content_Types].xml', data: Buffer.from(contentTypesXml, 'utf8') },
    { name: '_rels/.rels', data: Buffer.from(relsXml, 'utf8') },
    { name: 'word/document.xml', data: Buffer.from(documentXml, 'utf8') },
  ]);
}
