import JSZip from 'jszip';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { recomputeSmartImportRows } from '@/lib/smartImport/diagnostics';
import {
  OfficeArchiveRejectedError,
  assertSafeOfficeArchive,
  markUnsupportedWordObjects,
} from '@/lib/smartImport/docxSafety';
import { parseSmartImportFile } from '@/lib/smartImport/parsers';
import {
  isSchoolTemplateHeader,
  parseSchoolMarker,
  parseSchoolTemplateRows,
  type SchoolTemplateRowInput,
} from '@/lib/smartImport/schoolTemplate';
import {
  SCHOOL_EXAMPLE_DOCX_FILENAME,
  SCHOOL_TEMPLATE_DOCX_FILENAME,
  SCHOOL_TEMPLATE_XLSX_FILENAME,
  generateAllSchoolTemplates,
} from '@/lib/smartImport/schoolTemplateFiles';
import { buildSampleTemplateImages } from '@/lib/smartImport/masterDocxTemplate';
import type { SmartImportCandidateRow } from '@/lib/smartImport/types';

// Node file access without depending on @types/node in the web project.
const nodeFs = (await import(/* @vite-ignore */ 'node:fs' as string)) as { readFileSync(p: string): Uint8Array };
// Vitest runs with the web project as working directory (import.meta.url is virtual in multi-file runs).
const webRoot = (globalThis as unknown as { process: { cwd(): string } }).process.cwd();
const readTemplate = (name: string): Uint8Array<ArrayBuffer> => new Uint8Array(nodeFs.readFileSync(`${webRoot}/public/templates/${name}`));
const sameBytes = (a: Uint8Array, b: Uint8Array): boolean => a.byteLength === b.byteLength && a.every((v, i) => v === b[i]);
const W_NS =
  'xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:wp="http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing" xmlns:mc="http://schemas.openxmlformats.org/markup-compatibility/2006" xmlns:v="urn:schemas-microsoft-com:vml" xmlns:o="urn:schemas-microsoft-com:office:office"';

const rowIn = (rowNumber: number, jenis: string, isi: string, jawaban = '', no = ''): SchoolTemplateRowInput => ({
  rowNumber,
  no,
  jenis,
  isiHtml: isi ? `<p>${isi}</p>` : '',
  jawaban,
});

function tr(cells: string[]): string {
  return `<w:tr>${cells.map((c) => `<w:tc>${c.startsWith('<w:p') ? c : `<w:p><w:r><w:t xml:space="preserve">${c}</w:t></w:r></w:p>`}</w:tc>`).join('')}</w:tr>`;
}

async function buildDocx(rowsXml: string[], extras: { rels?: string; media?: Record<string, Uint8Array> } = {}): Promise<File> {
  const zip = new JSZip();
  zip.file(
    '[Content_Types].xml',
    '<?xml version="1.0" encoding="UTF-8"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Default Extension="png" ContentType="image/png"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>'
  );
  zip.file(
    '_rels/.rels',
    '<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>'
  );
  zip.file(
    'word/_rels/document.xml.rels',
    `<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${extras.rels ?? ''}</Relationships>`
  );
  for (const [name, bytes] of Object.entries(extras.media ?? {})) zip.file(`word/media/${name}`, bytes);
  zip.file(
    'word/document.xml',
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><w:document ${W_NS}><w:body><w:tbl>${rowsXml.join('')}</w:tbl></w:body></w:document>`
  );
  const bytes = (await zip.generateAsync({ type: 'uint8array' })) as Uint8Array<ArrayBuffer>;
  return new File([bytes], 'uji.docx', { type: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document' });
}

const blipPara = (relId: string) =>
  `<w:p><w:r><w:drawing><wp:inline><wp:extent cx="952500" cy="952500"/><wp:docPr id="9" name="x" descr="gambar uji"/><a:graphic xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"><a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/picture"><pic:pic xmlns:pic="http://schemas.openxmlformats.org/drawingml/2006/picture"><pic:nvPicPr><pic:cNvPr id="9" name="x"/><pic:cNvPicPr/></pic:nvPicPr><pic:blipFill><a:blip r:embed="${relId}"/></pic:blipFill><pic:spPr/></pic:pic></a:graphicData></a:graphic></wp:inline></w:drawing></w:r></w:p>`;

const HEADER = tr(['No', 'Jenis', 'Isi', 'Jawaban']);
const byNo = (rows: SmartImportCandidateRow[], n: number) => rows.find((r) => r.displayNumber === n)!;

afterEach(() => {
  vi.restoreAllMocks();
});

describe('SL6 Smart Import — universal school template rules (pure)', () => {
  it('recognizes the four-column header in its common spellings only', () => {
    expect(isSchoolTemplateHeader(['No', 'Jenis', 'Isi', 'Jawaban'])).toBe(true);
    expect(isSchoolTemplateHeader(['Nomor', 'Tipe', 'Isi Soal', 'Kunci'])).toBe(true);
    expect(isSchoolTemplateHeader(['Nomor', 'Jenis', 'Pertanyaan', 'Poin'])).toBe(false);
    expect(isSchoolTemplateHeader(['No', 'Jenis', 'Isi'])).toBe(false);
  });

  it('treats markers strictly: 1, 0, missing (never 0) and invalid', () => {
    expect(parseSchoolMarker('1')).toBe('1');
    expect(parseSchoolMarker(' 0 ')).toBe('0');
    expect(parseSchoolMarker('')).toBe('MISSING');
    expect(parseSchoolMarker('B')).toBe('INVALID');
    expect(parseSchoolMarker('10')).toBe('INVALID');
  });

  it('parses mixed PG, PGK and BS with explicit types and computes keys from the markers', () => {
    const { questions, notes } = parseSchoolTemplateRows([
      rowIn(2, 'SOAL PG', 'Soal satu', '', '1'),
      rowIn(3, 'JAWABAN', 'a', '0'),
      rowIn(4, 'JAWABAN', 'b', '1'),
      rowIn(5, 'JAWABAN', 'c', '0'),
      rowIn(6, 'SOAL PGK', 'Soal dua', '', '2'),
      rowIn(7, 'JAWABAN', 'a', '1'),
      rowIn(8, 'JAWABAN', 'b', '0'),
      rowIn(9, 'JAWABAN', 'c', '1'),
      rowIn(10, 'SOAL BS', 'Soal tiga', '', '3'),
      rowIn(11, 'PERNYATAAN', 'p1', '1'),
      rowIn(12, 'PERNYATAAN', 'p2', '0'),
      rowIn(13, 'PERNYATAAN', 'p3', '1'),
    ]);
    expect(notes).toEqual([]);
    expect(questions.map((q) => [q.displayNumber, q.resolvedType, q.kunci])).toEqual([
      [1, 'PG', 'B'],
      [2, 'PGK', 'A, C'],
      [3, 'BS', 'B, S, B'],
    ]);
    expect(questions.every((q) => q.issues.every((i) => i.severity !== 'BLOCKING'))).toBe(true);
  });

  it('reports a missing marker as a blocking repair item instead of silently using 0', () => {
    const { questions } = parseSchoolTemplateRows([
      rowIn(2, 'SOAL PG', 'Soal', '', '1'),
      rowIn(3, 'JAWABAN', 'a', '1'),
      rowIn(4, 'JAWABAN', 'b', ''),
      rowIn(5, 'JAWABAN', 'c', 'x'),
    ]);
    const issues = questions[0]!.issues;
    expect(issues).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ code: 'MARKER_MISSING', field: 'OPSI_B', severity: 'BLOCKING' }),
        expect.objectContaining({ code: 'MARKER_INVALID', field: 'OPSI_C', severity: 'BLOCKING' }),
      ])
    );
    expect(questions[0]!.options.map((o) => o.marker)).toEqual(['1', 'MISSING', 'INVALID']);
  });

  it('blocks PG with several keys, converts single-key PGK to PG (approved policy) and blocks a missing key', () => {
    const { questions } = parseSchoolTemplateRows([
      rowIn(2, 'SOAL PG', 'x', ''),
      rowIn(3, 'JAWABAN', 'a', '1'),
      rowIn(4, 'JAWABAN', 'b', '1'),
      rowIn(5, 'SOAL PGK', 'y', ''),
      rowIn(6, 'JAWABAN', 'a', '0'),
      rowIn(7, 'JAWABAN', 'b', '1'),
      rowIn(8, 'SOAL PG', 'z', ''),
      rowIn(9, 'JAWABAN', 'a', '0'),
      rowIn(10, 'JAWABAN', 'b', '0'),
    ]);
    expect(questions[0]!.issues.map((i) => i.code)).toContain('PG_MULTIPLE_KEYS');
    expect(questions[1]).toMatchObject({ resolvedType: 'PG', normalizedFromSingleKeyPgk: true, kunci: 'B' });
    expect(questions[1]!.issues.find((i) => i.code === 'PGK_SINGLE_KEY_TO_PG')?.severity).toBe('WARNING');
    expect(questions[2]!.issues.find((i) => i.code === 'KEY_MISSING')?.severity).toBe('BLOCKING');
  });

  it('classifies the school legacy "SOAL" rows deterministically and always reports them for review', () => {
    const { questions } = parseSchoolTemplateRows([
      rowIn(2, 'SOAL', 'Legacy satu'),
      rowIn(3, 'JAWABAN', 'a', '0'),
      rowIn(4, 'JAWABAN', 'b', '1'),
      rowIn(5, 'SOAL', 'Legacy dua'),
      rowIn(6, 'JAWABAN', 'a', '1'),
      rowIn(7, 'JAWABAN', 'b', '1'),
      rowIn(8, 'JAWABAN', 'c', '0'),
      rowIn(9, 'SOAL', 'Legacy tiga'),
      rowIn(10, 'PERNYATAAN', 'p', '0'),
    ]);
    expect(questions.map((q) => [q.displayNumber, q.resolvedType, q.typeInferredFromLegacy])).toEqual([
      [1, 'PG', true],
      [2, 'PGK', true],
      [3, 'BS', true],
    ]);
    for (const q of questions) {
      expect(q.issues.find((i) => i.code === 'TYPE_INFERRED_FROM_LEGACY')?.severity).toBe('WARNING');
    }
  });

  it('never drops content silently: orphan rows, unknown types, merged rows and >5 options are reported', () => {
    const { questions, notes } = parseSchoolTemplateRows([
      rowIn(2, 'JAWABAN', 'yatim', '1'),
      rowIn(3, 'SOAL PG', 'Stem', ''),
      rowIn(4, '', 'lanjutan stem', ''),
      rowIn(5, 'JAWABAN', 'a', '1'),
      rowIn(6, 'JAWABAN', 'b', '0'),
      rowIn(7, 'JAWABAN', 'c', '0'),
      rowIn(8, 'JAWABAN', 'd', '0'),
      rowIn(9, 'JAWABAN', 'e', '0'),
      rowIn(10, 'JAWABAN', 'f', '0'),
      rowIn(11, 'GAMBAR', 'aneh', ''),
    ]);
    expect(notes.join(' ')).toContain('Baris 2');
    const codes = questions[0]!.issues.map((i) => i.code);
    expect(codes).toEqual(expect.arrayContaining(['ROW_WITHOUT_TYPE_MERGED', 'TOO_MANY_OPTIONS', 'ROW_TYPE_UNKNOWN']));
    expect(questions[0]!.stemHtml).toContain('lanjutan stem');
    expect(questions[0]!.options).toHaveLength(5);
  });
});

describe('SL6 Smart Import — shipped templates are the generator output and parse with the real importer', () => {
  it('public/templates files are byte-identical to the deterministic generator', async () => {
    const generated = await generateAllSchoolTemplates();
    for (const [name, bytes] of Object.entries(generated)) {
      expect(sameBytes(readTemplate(name), bytes), name).toBe(true);
    }
  });

  it('Contoh_Pengisian_Soal_MlatiGrade.docx covers PG text, question image, image options, PGK, BS, table and formula — all ready', async () => {
    const bytes = readTemplate(SCHOOL_EXAMPLE_DOCX_FILENAME);
    const res = await parseSmartImportFile({ file: new File([bytes], SCHOOL_EXAMPLE_DOCX_FILENAME), existingQuestionIds: [] });
    expect(res.rows).toHaveLength(7);
    expect(res.rows.map((r) => r.jenis_soal)).toEqual(['PG', 'PG', 'PG', 'PGK', 'BS', 'PG', 'PG']);
    expect(res.rows.every((r) => r.readiness === 'READY' && r.rowStatus !== 'ERROR')).toBe(true);
    expect(byNo(res.rows, 2).mediaAssets.map((a) => a.placement)).toEqual(['STEM']);
    expect(byNo(res.rows, 3).mediaAssets.map((a) => a.placement)).toEqual(['OPSI_A', 'OPSI_B', 'OPSI_C']);
    expect(byNo(res.rows, 4).kunci_jawaban.replace(/\s/g, '')).toBe('A,C,E');
    expect(byNo(res.rows, 5).kunci_jawaban.replace(/\s/g, '')).toBe('B,S,B');
    expect(byNo(res.rows, 5).opsi_b).toContain('<sub>2</sub>');
    expect(byNo(res.rows, 5).opsi_c).toContain('<sup>2</sup>');
    expect(byNo(res.rows, 6).pertanyaan_html).toContain('<table');
    expect(byNo(res.rows, 7).pertanyaan_html).toContain('<mfrac>');
    expect(res.ommlEquationsConverted).toBe(1);
    expect(res.quarantinedMediaCount).toBe(0);
  });

  it('Template_Soal_MlatiGrade.docx and .xlsx parse into ready PG, PGK and BS skeletons', async () => {
    for (const name of [SCHOOL_TEMPLATE_DOCX_FILENAME, SCHOOL_TEMPLATE_XLSX_FILENAME]) {
      const bytes = readTemplate(name);
      const res = await parseSmartImportFile({ file: new File([bytes], name), existingQuestionIds: [] });
      expect(res.rows.map((r) => r.jenis_soal), name).toEqual(['PG', 'PGK', 'BS']);
      expect(res.rows.every((r) => r.readiness === 'READY'), name).toBe(true);
    }
  });
});

describe('SL6 Smart Import — draft repair workspace semantics', () => {
  it('pinpoints the question and field of unreadable images, legacy equations, charts and missing markers, and clears each after repair', async () => {
    const goodPng = buildSampleTemplateImages().segitigaSiku;
    const brokenPng = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 1, 2, 3]);
    const file = await buildDocx(
      [
        HEADER,
        tr(['1', 'SOAL PG', `<w:p><w:r><w:t xml:space="preserve">Hitung </w:t></w:r><w:r><w:object w:dxaOrig="100" w:dyaOrig="100"><v:shape id="e1"/><o:OLEObject ProgID="Equation.3"/></w:object></w:r></w:p>`, '']),
        tr(['', 'JAWABAN', 'satu', '1']),
        tr(['', 'JAWABAN', 'dua', '']),
        tr(['', 'JAWABAN', blipPara('rIdBad'), '0']),
        tr(['2', 'SOAL PG', `<w:p><w:r><mc:AlternateContent><mc:Choice Requires="c"><w:drawing><wp:inline><a:graphic xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"><a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/chart"><c:chart xmlns:c="http://schemas.openxmlformats.org/drawingml/2006/chart" r:id="rIdC"/></a:graphicData></a:graphic></wp:inline></w:drawing></mc:Choice><mc:Fallback/></mc:AlternateContent></w:r></w:p>`, '']),
        tr(['', 'JAWABAN', blipPara('rIdGood'), '1']),
        tr(['', 'JAWABAN', 'teks', '0']),
      ],
      {
        rels:
          '<Relationship Id="rIdBad" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="media/bad.png"/><Relationship Id="rIdGood" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="media/good.png"/>',
        media: { 'bad.png': brokenPng, 'good.png': goodPng },
      }
    );
    const res = await parseSmartImportFile({ file, existingQuestionIds: [] });
    expect(res.rows).toHaveLength(2);
    const [q1, q2] = res.rows as [SmartImportCandidateRow, SmartImportCandidateRow];
    const q1Issues = q1.repairIssues ?? [];
    expect(q1Issues).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ code: 'FORMULA_UNSUPPORTED', field: 'STEM', severity: 'BLOCKING' }),
        expect.objectContaining({ code: 'MARKER_MISSING', field: 'OPSI_B', severity: 'BLOCKING' }),
        expect.objectContaining({ code: 'IMAGE_UNREADABLE', field: 'OPSI_C', severity: 'BLOCKING', message: 'Gambar opsi C tidak terbaca. Unggah gambar pengganti.' }),
      ])
    );
    expect(q1.readiness).toBe('NEEDS_REPAIR');
    expect(q2.repairIssues).toEqual(expect.arrayContaining([expect.objectContaining({ code: 'OBJECT_UNSUPPORTED', field: 'STEM' })]));
    expect(q2.mediaAssets.map((a) => a.placement)).toEqual(['OPSI_A']);

    // Repair q1 in place: replace the unreadable option image, retype the formula, confirm the key.
    const asset = { ...q2.mediaAssets[0]!, id: 'repair_q1_c', placement: 'OPSI_C' as const, suppliedByRepair: true };
    const repaired = recomputeSmartImportRows(
      [
        {
          ...q1,
          pertanyaan_html: '<p>Hitung 1/2 + 1/4</p>',
          opsi_c: '<img data-mas-import-media-id="repair_q1_c" alt="pengganti">',
          mediaAssets: [...q1.mediaAssets, asset],
          kunci_jawaban: 'A',
          keyReviewed: true,
        },
        q2,
      ],
      []
    );
    expect(repaired[0]!.repairIssues?.filter((i) => i.severity === 'BLOCKING')).toEqual([]);
    expect(repaired[0]!.readiness).toBe('READY');
    // The untouched question keeps its blocking item (successful repairs never discard other drafts).
    expect(repaired[1]!.readiness).toBe('NEEDS_REPAIR');
  });

  it('accepts the school legacy layout (auto-numbered No column, "SOAL" + 1/0 JAWABAN rows) with review warnings only', async () => {
    const rows = [HEADER];
    for (let q = 0; q < 2; q += 1) {
      rows.push(tr(['', 'SOAL', `Pertanyaan sintetis ${q + 1}`, '']));
      for (let o = 0; o < 5; o += 1) rows.push(tr(['', 'JAWABAN', `Pilihan ${o + 1}`, o === q ? '1' : '0']));
    }
    const res = await parseSmartImportFile({ file: await buildDocx(rows), existingQuestionIds: [] });
    expect(res.rows.map((r) => [r.displayNumber, r.jenis_soal, r.kunci_jawaban.replace(/\s/g, ''), r.readiness])).toEqual([
      [1, 'PG', 'A', 'READY'],
      [2, 'PG', 'B', 'READY'],
    ]);
    expect(res.rows[0]!.repairIssues?.map((i) => i.code)).toEqual(['TYPE_INFERRED_FROM_LEGACY']);
    // Explicit review clears the legacy-type notice.
    expect(recomputeSmartImportRows([{ ...res.rows[0]!, typeReviewed: true }], [])[0]!.repairIssues).toEqual([]);
  });
});

describe('SL6 Smart Import — document resource and content safety', () => {
  async function zipWith(files: Record<string, string | Uint8Array>): Promise<Uint8Array> {
    const z = new JSZip();
    for (const [k, v] of Object.entries(files)) z.file(k, v);
    return z.generateAsync({ type: 'uint8array', compression: 'DEFLATE' });
  }

  it('rejects zip bombs, unsafe entry names, oversized and non-ZIP files before inflating', async () => {
    const bomb = await zipWith({ 'word/document.xml': 'A'.repeat(5 * 1024 * 1024) });
    expect(() => assertSafeOfficeArchive(bomb)).toThrow(OfficeArchiveRejectedError);
    try {
      assertSafeOfficeArchive(bomb);
    } catch (e) {
      expect((e as OfficeArchiveRejectedError).code).toBe('ARCHIVE_EXPANSION_SUSPICIOUS');
    }
    const traversal = await zipWith({ '../evil.xml': 'x', 'word/document.xml': '<x/>' });
    expect(() => assertSafeOfficeArchive(traversal)).toThrow(/tidak aman/);
    expect(() => assertSafeOfficeArchive(new TextEncoder().encode('bukan zip'))).toThrow(/bukan dokumen Office/);
    expect(() => assertSafeOfficeArchive(new Uint8Array(26 * 1024 * 1024))).toThrow(/melebihi batas/);
    const many: Record<string, string> = {};
    for (let i = 0; i < 1001; i += 1) many[`x/${i}.xml`] = '1';
    await expect(
      (async () => assertSafeOfficeArchive(await zipWith(many)))()
    ).rejects.toThrow(/bagian/);
  });

  it('rejects malformed Word XML with a readable message', async () => {
    const zip = new JSZip();
    zip.file('word/document.xml', '<w:document><w:body><w:tbl></w:body>');
    const bytes = (await zip.generateAsync({ type: 'uint8array' })) as Uint8Array<ArrayBuffer>;
    await expect(parseSmartImportFile({ file: new File([bytes], 'rusak.docx'), existingQuestionIds: [] })).rejects.toThrow(/rusak/);
  });

  it('never fetches linked (external) images and reports them', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    const file = await buildDocx(
      [HEADER, tr(['1', 'SOAL PG', `<w:p><w:r><w:drawing><wp:inline><wp:extent cx="1" cy="1"/><wp:docPr id="1" name="l"/><a:graphic xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"><a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/picture"><pic:pic xmlns:pic="http://schemas.openxmlformats.org/drawingml/2006/picture"><pic:nvPicPr><pic:cNvPr id="1" name="l"/><pic:cNvPicPr/></pic:nvPicPr><pic:blipFill><a:blip r:link="rIdExt"/></pic:blipFill><pic:spPr/></pic:pic></a:graphicData></a:graphic></wp:inline></w:drawing></w:r></w:p>`, '']), tr(['', 'JAWABAN', 'a', '1']), tr(['', 'JAWABAN', 'b', '0'])],
      { rels: '<Relationship Id="rIdExt" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="http://169.254.169.254/latest/meta-data" TargetMode="External"/>' }
    );
    const res = await parseSmartImportFile({ file, existingQuestionIds: [] });
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(res.parseNotes.join(' ')).toContain('tertaut ke berkas/alamat luar tidak diambil');
    expect(res.rows).toHaveLength(1);
  });

  it('marks unsupported Word objects in place and leaves ordinary pictures untouched', () => {
    const scan = markUnsupportedWordObjects(
      '<w:r><w:object><o:OLEObject/></w:object></w:r><w:r><w:drawing><pic:pic/></w:drawing></w:r><w:r><w:pict><v:shape><v:imagedata r:id="x"/></v:shape></w:pict></w:r><w:r><w:pict><v:textbox/></w:pict></w:r>'
    );
    expect(scan.counts).toMatchObject({ OLE: 1, VML: 1, CHART: 0 });
    expect(scan.xml).toContain('<w:drawing><pic:pic/></w:drawing>');
    expect(scan.xml).toContain('v:imagedata');
    expect(scan.xml).toContain('[OBJEK WORD BELUM DIDUKUNG: objek tersemat/persamaan lama]');
  });
});
