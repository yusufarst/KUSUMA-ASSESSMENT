import JSZip from 'jszip';
import { buildSampleTemplateImages } from './masterDocxTemplate';

/**
 * SL6 — downloadable Smart Import templates for the universal school format (No | Jenis | Isi | Jawaban).
 *
 *   Template_Soal_MlatiGrade.docx          — blank-ready template (one short skeleton per type)
 *   Contoh_Pengisian_Soal_MlatiGrade.docx  — filled example: PG text, PG question image, PG image options, PGK,
 *                                            BS (3 statements), a table, a formula (Word equation), sub/superscript
 *   Template_Soal_MlatiGrade.xlsx          — same four columns for text-only questions
 *
 * Every byte is deterministic (fixed ZIP timestamps, no generated dates) so the files shipped in
 * `apps/web/public/templates/` can be regenerated and compared byte-for-byte by the regression tests.
 * All content is synthetic (no official school questions or answer keys).
 * Imports are relative only so the generator also runs under plain Node/tsx.
 */

export const SCHOOL_TEMPLATE_DOCX_FILENAME = 'Template_Soal_MlatiGrade.docx';
export const SCHOOL_EXAMPLE_DOCX_FILENAME = 'Contoh_Pengisian_Soal_MlatiGrade.docx';
export const SCHOOL_TEMPLATE_XLSX_FILENAME = 'Template_Soal_MlatiGrade.xlsx';
export const SCHOOL_TEMPLATE_PUBLIC_DIR = '/templates/';

const FIXED_DATE = new Date(Date.UTC(2026, 10, 30, 0, 0, 0));
const NAVY = '344D67';
const STEEL = 'DFE8F1';

function esc(value: string): string {
  return value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

type Run = string | { text: string; bold?: boolean; vert?: 'superscript' | 'subscript'; color?: string };

function runs(parts: Run[]): string {
  return parts
    .map((p) => {
      const r = typeof p === 'string' ? { text: p } : p;
      const rPr = [r.bold ? '<w:b/>' : '', r.color ? `<w:color w:val="${r.color}"/>` : '', r.vert ? `<w:vertAlign w:val="${r.vert}"/>` : '']
        .filter(Boolean)
        .join('');
      return `<w:r>${rPr ? `<w:rPr>${rPr}</w:rPr>` : ''}<w:t xml:space="preserve">${esc(r.text)}</w:t></w:r>`;
    })
    .join('');
}

function para(parts: Run[] | string, opts?: { style?: string; extraXml?: string }): string {
  const list = typeof parts === 'string' ? [parts] : parts;
  const pPr = opts?.style ? `<w:pPr><w:pStyle w:val="${opts.style}"/></w:pPr>` : '';
  return `<w:p>${pPr}${runs(list)}${opts?.extraXml ?? ''}</w:p>`;
}

function drawing(relId: string, id: number, name: string, alt: string, w: number, h: number): string {
  const cx = Math.round(w * 9525);
  const cy = Math.round(h * 9525);
  return `<w:p><w:r><w:drawing><wp:inline distT="0" distB="0" distL="0" distR="0"><wp:extent cx="${cx}" cy="${cy}"/><wp:docPr id="${id}" name="${esc(name)}" descr="${esc(alt)}"/><a:graphic xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"><a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/picture"><pic:pic xmlns:pic="http://schemas.openxmlformats.org/drawingml/2006/picture"><pic:nvPicPr><pic:cNvPr id="${id}" name="${esc(name)}" descr="${esc(alt)}"/><pic:cNvPicPr/></pic:nvPicPr><pic:blipFill><a:blip r:embed="${relId}"/><a:stretch><a:fillRect/></a:stretch></pic:blipFill><pic:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="${cx}" cy="${cy}"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom></pic:spPr></pic:pic></a:graphicData></a:graphic></wp:inline></w:drawing></w:r></w:p>`;
}

const COL_WIDTHS = [700, 1500, 5600, 1200] as const;

function cell(inner: string, col: number, shade?: string): string {
  const shd = shade ? `<w:shd w:val="clear" w:color="auto" w:fill="${shade}"/>` : '';
  return `<w:tc><w:tcPr><w:tcW w:w="${COL_WIDTHS[col]}" w:type="dxa"/>${shd}</w:tcPr>${inner || '<w:p/>'}</w:tc>`;
}

function row(no: string, jenis: string, isiXml: string, jawaban: string, header = false): string {
  const shade = header ? STEEL : jenis.startsWith('SOAL') ? 'F1F3F5' : undefined;
  const txt = (t: string) => (t ? para([{ text: t, bold: header || jenis.startsWith('SOAL'), ...(header ? { color: NAVY } : {}) }]) : '<w:p/>');
  return `<w:tr>${header ? '<w:trPr><w:tblHeader/></w:trPr>' : ''}${cell(txt(no), 0, shade)}${cell(txt(jenis), 1, shade)}${cell(
    header ? txt('Isi') : isiXml,
    2,
    shade
  )}${cell(txt(jawaban), 3, shade)}</w:tr>`;
}

function table(rowsXml: string[]): string {
  const b = (side: string, sz: number, color: string) => `<w:${side} w:val="single" w:sz="${sz}" w:space="0" w:color="${color}"/>`;
  return `<w:tbl><w:tblPr><w:tblW w:w="9000" w:type="dxa"/><w:tblBorders>${b('top', 6, '7A8A9C')}${b('left', 6, '7A8A9C')}${b('bottom', 6, '7A8A9C')}${b('right', 6, '7A8A9C')}${b('insideH', 4, 'DCE3EA')}${b('insideV', 4, 'DCE3EA')}</w:tblBorders></w:tblPr><w:tblGrid>${COL_WIDTHS.map((w) => `<w:gridCol w:w="${w}"/>`).join('')}</w:tblGrid>${rowsXml.join('')}</w:tbl>`;
}

function innerTable(rowsData: string[][]): string {
  const b = (side: string) => `<w:${side} w:val="single" w:sz="4" w:space="0" w:color="7A8A9C"/>`;
  const trs = rowsData
    .map(
      (r, i) =>
        `<w:tr>${r
          .map((c) => `<w:tc><w:tcPr><w:tcW w:w="1600" w:type="dxa"/>${i === 0 ? `<w:shd w:val="clear" w:color="auto" w:fill="${STEEL}"/>` : ''}</w:tcPr>${para([{ text: c, bold: i === 0 }])}</w:tc>`)
          .join('')}</w:tr>`
    )
    .join('');
  return `<w:tbl><w:tblPr><w:tblBorders>${b('top')}${b('left')}${b('bottom')}${b('right')}${b('insideH')}${b('insideV')}</w:tblBorders></w:tblPr>${trs}</w:tbl><w:p/>`;
}

const HEADER_ROW = row('No', 'Jenis', '', 'Jawaban', true);

const INSTRUCTIONS: string[] = [
  'Petunjuk singkat:',
  '1. Kolom Jenis diisi SOAL PG, SOAL PGK, atau SOAL BS untuk baris soal; JAWABAN untuk pilihan PG/PGK; PERNYATAAN untuk soal BS.',
  '2. Kolom Jawaban diisi 1 (benar) atau 0 (salah) pada setiap baris JAWABAN/PERNYATAAN. Jangan dikosongkan.',
  '3. PG: tepat satu pilihan bertanda 1. PGK: dua atau lebih pilihan bertanda 1. BS: 1 = Benar, 0 = Salah. Maksimal 5 pilihan/pernyataan.',
  '4. Gambar boleh disisipkan langsung di kolom Isi (soal maupun pilihan). Rumus boleh memakai Equation Word, pangkat/subskrip, atau tabel.',
  '5. Bagian yang tidak terbaca akan ditandai di ruang perbaikan; Anda tidak perlu mengunggah ulang seluruh dokumen.',
];

function documentXml(bodyXml: string): string {
  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:wp="http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing" xmlns:m="http://schemas.openxmlformats.org/officeDocument/2006/math"><w:body>${bodyXml}<w:sectPr><w:pgSz w:w="11906" w:h="16838"/><w:pgMar w:top="1134" w:right="1134" w:bottom="1134" w:left="1134" w:header="708" w:footer="708" w:gutter="0"/></w:sectPr></w:body></w:document>`;
}

const STYLES_XML = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:styles xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:docDefaults><w:rPrDefault><w:rPr><w:rFonts w:ascii="Calibri" w:hAnsi="Calibri" w:cs="Calibri"/><w:sz w:val="22"/><w:szCs w:val="22"/><w:lang w:val="id-ID"/></w:rPr></w:rPrDefault></w:docDefaults><w:style w:type="paragraph" w:default="1" w:styleId="Normal"><w:name w:val="Normal"/></w:style><w:style w:type="paragraph" w:styleId="Heading1"><w:name w:val="heading 1"/><w:rPr><w:b/><w:color w:val="${NAVY}"/><w:sz w:val="30"/></w:rPr></w:style></w:styles>`;

async function packDocx(bodyXml: string, images: Array<{ relId: string; target: string; bytes: Uint8Array }>): Promise<Uint8Array> {
  const zip = new JSZip();
  const opts = { date: FIXED_DATE, createFolders: false } as const;
  zip.file(
    '[Content_Types].xml',
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Default Extension="png" ContentType="image/png"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/><Override PartName="/word/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml"/></Types>`,
    opts
  );
  zip.file(
    '_rels/.rels',
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>`,
    opts
  );
  zip.file(
    'word/_rels/document.xml.rels',
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rIdStyles" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>${images
      .map((i) => `<Relationship Id="${i.relId}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="${i.target}"/>`)
      .join('')}</Relationships>`,
    opts
  );
  zip.file('word/styles.xml', STYLES_XML, opts);
  zip.file('word/document.xml', documentXml(bodyXml), opts);
  for (const img of images) zip.file(`word/${img.target}`, img.bytes, opts);
  return zip.generateAsync({ type: 'uint8array', compression: 'DEFLATE', compressionOptions: { level: 9 } });
}

/** Blank-ready template: instructions + one short skeleton per type (parses cleanly, all rows READY). */
export async function generateSchoolTemplateDocx(): Promise<Uint8Array> {
  const body =
    para([{ text: 'Templat Soal KUSUMA ASSESSMENT', bold: true }], { style: 'Heading1' }) +
    INSTRUCTIONS.map((t) => para(t)).join('') +
    table([
      HEADER_ROW,
      row('1', 'SOAL PG', para('Tulis pertanyaan pilihan ganda di sini.'), ''),
      row('', 'JAWABAN', para('Pilihan A'), '1'),
      row('', 'JAWABAN', para('Pilihan B'), '0'),
      row('', 'JAWABAN', para('Pilihan C'), '0'),
      row('', 'JAWABAN', para('Pilihan D'), '0'),
      row('', 'JAWABAN', para('Pilihan E'), '0'),
      row('2', 'SOAL PGK', para('Tulis pertanyaan dengan lebih dari satu jawaban benar di sini.'), ''),
      row('', 'JAWABAN', para('Pilihan A'), '1'),
      row('', 'JAWABAN', para('Pilihan B'), '0'),
      row('', 'JAWABAN', para('Pilihan C'), '1'),
      row('', 'JAWABAN', para('Pilihan D'), '0'),
      row('3', 'SOAL BS', para('Tentukan Benar atau Salah untuk setiap pernyataan berikut.'), ''),
      row('', 'PERNYATAAN', para('Pernyataan pertama'), '1'),
      row('', 'PERNYATAAN', para('Pernyataan kedua'), '0'),
      row('', 'PERNYATAAN', para('Pernyataan ketiga'), '1'),
    ]);
  return packDocx(body, []);
}

/** Filled synthetic example covering every supported content kind. */
export async function generateSchoolExampleDocx(): Promise<Uint8Array> {
  const img = buildSampleTemplateImages();
  const fraction = `<m:oMath><m:f><m:num><m:r><m:t>1</m:t></m:r></m:num><m:den><m:r><m:t>2</m:t></m:r></m:den></m:f><m:r><m:t>+</m:t></m:r><m:f><m:num><m:r><m:t>1</m:t></m:r></m:num><m:den><m:r><m:t>4</m:t></m:r></m:den></m:f></m:oMath>`;
  const body =
    para([{ text: 'Contoh Pengisian Soal KUSUMA ASSESSMENT', bold: true }], { style: 'Heading1' }) +
    INSTRUCTIONS.map((t) => para(t)).join('') +
    table([
      HEADER_ROW,
      // 1. PG text only
      row('1', 'SOAL PG', para('Ibu kota Daerah Istimewa Yogyakarta adalah ....'), ''),
      row('', 'JAWABAN', para('Sleman'), '0'),
      row('', 'JAWABAN', para('Yogyakarta'), '1'),
      row('', 'JAWABAN', para('Bantul'), '0'),
      row('', 'JAWABAN', para('Kulon Progo'), '0'),
      row('', 'JAWABAN', para('Gunungkidul'), '0'),
      // 2. PG with question image
      row(
        '2',
        'SOAL PG',
        para('Perhatikan grafik fungsi kuadrat berikut.') +
          drawing('rIdImg1', 201, 'grafik-fungsi.png', 'Grafik fungsi kuadrat memotong sumbu X di dua titik', 240, 150) +
          para('Banyak titik potong grafik dengan sumbu X adalah ....'),
        ''
      ),
      row('', 'JAWABAN', para('1'), '0'),
      row('', 'JAWABAN', para('2'), '1'),
      row('', 'JAWABAN', para('3'), '0'),
      row('', 'JAWABAN', para('4'), '0'),
      // 3. PG with image options
      row('3', 'SOAL PG', para('Manakah gambar yang menunjukkan segitiga siku-siku?'), ''),
      row('', 'JAWABAN', drawing('rIdImg2', 202, 'opsi-segitiga.png', 'Gambar segitiga siku-siku', 180, 110), '1'),
      row('', 'JAWABAN', drawing('rIdImg3', 203, 'opsi-diagram-batang.png', 'Gambar diagram batang', 200, 120), '0'),
      row('', 'JAWABAN', drawing('rIdImg4', 204, 'opsi-peta.png', 'Gambar peta zona', 220, 130), '0'),
      row('', 'JAWABAN', para('Tidak ada yang menunjukkan segitiga siku-siku'), '0'),
      // 4. PGK
      row('4', 'SOAL PGK', para('Manakah yang termasuk bilangan prima? Pilih semua jawaban yang benar.'), ''),
      row('', 'JAWABAN', para('2'), '1'),
      row('', 'JAWABAN', para('4'), '0'),
      row('', 'JAWABAN', para('5'), '1'),
      row('', 'JAWABAN', para('9'), '0'),
      row('', 'JAWABAN', para('11'), '1'),
      // 5. BS with three statements, subscript and superscript
      row('5', 'SOAL BS', para('Tentukan Benar atau Salah untuk setiap pernyataan berikut.'), ''),
      row('', 'PERNYATAAN', para(['Air murni mendidih pada suhu 100 °C pada tekanan 1 atm.']), '1'),
      row('', 'PERNYATAAN', para(['Rumus kimia air adalah H', { text: '2', vert: 'subscript' }, 'O', { text: '2', vert: 'subscript' }, '.']), '0'),
      row('', 'PERNYATAAN', para(['Luas persegi dengan sisi 4 cm adalah 16 cm', { text: '2', vert: 'superscript' }, '.']), '1'),
      // 6. PG with a table
      row(
        '6',
        'SOAL PG',
        para('Perhatikan tabel penjualan berikut.') +
          innerTable([
            ['Bulan', 'Terjual'],
            ['Januari', '120'],
            ['Februari', '150'],
          ]) +
          para('Kenaikan penjualan dari Januari ke Februari adalah ....'),
        ''
      ),
      row('', 'JAWABAN', para('20'), '0'),
      row('', 'JAWABAN', para('30'), '1'),
      row('', 'JAWABAN', para('120'), '0'),
      row('', 'JAWABAN', para('270'), '0'),
      // 7. PG with a Word equation and a superscript
      row(
        '7',
        'SOAL PG',
        para([{ text: 'Hasil dari ' }], { extraXml: `${fraction}${runs([' adalah ....'])}` }),
        ''
      ),
      row('', 'JAWABAN', para('1/2'), '0'),
      row('', 'JAWABAN', para('3/4'), '1'),
      row('', 'JAWABAN', para('2/6'), '0'),
      row('', 'JAWABAN', para('1/8'), '0'),
    ]);
  return packDocx(body, [
    { relId: 'rIdImg1', target: 'media/contoh-grafik.png', bytes: img.grafikFungsi },
    { relId: 'rIdImg2', target: 'media/contoh-opsi-segitiga.png', bytes: img.segitigaSiku },
    { relId: 'rIdImg3', target: 'media/contoh-opsi-batang.png', bytes: img.diagramBatang },
    { relId: 'rIdImg4', target: 'media/contoh-opsi-peta.png', bytes: img.petaWilayah },
  ]);
}

/** Minimal deterministic SpreadsheetML workbook (shared strings) with the same four columns. */
export async function generateSchoolTemplateXlsx(): Promise<Uint8Array> {
  const rowsData: string[][] = [
    ['No', 'Jenis', 'Isi', 'Jawaban'],
    ['1', 'SOAL PG', 'Tulis pertanyaan pilihan ganda di sini.', ''],
    ['', 'JAWABAN', 'Pilihan A', '1'],
    ['', 'JAWABAN', 'Pilihan B', '0'],
    ['', 'JAWABAN', 'Pilihan C', '0'],
    ['', 'JAWABAN', 'Pilihan D', '0'],
    ['2', 'SOAL PGK', 'Tulis pertanyaan dengan lebih dari satu jawaban benar di sini.', ''],
    ['', 'JAWABAN', 'Pilihan A', '1'],
    ['', 'JAWABAN', 'Pilihan B', '1'],
    ['', 'JAWABAN', 'Pilihan C', '0'],
    ['3', 'SOAL BS', 'Tentukan Benar atau Salah untuk setiap pernyataan berikut.', ''],
    ['', 'PERNYATAAN', 'Pernyataan pertama', '1'],
    ['', 'PERNYATAAN', 'Pernyataan kedua', '0'],
    ['', 'PERNYATAAN', 'Pernyataan ketiga', '1'],
  ];
  const help: string[][] = [['Petunjuk'], ...INSTRUCTIONS.map((t) => [t]), ['Excel hanya untuk soal teks. Soal bergambar, tabel, atau rumus gunakan templat Word.']];
  const strings: string[] = [];
  const index = new Map<string, number>();
  const si = (s: string) => {
    if (!index.has(s)) {
      index.set(s, strings.length);
      strings.push(s);
    }
    return index.get(s)!;
  };
  const colName = (c: number) => String.fromCharCode(65 + c);
  const sheetXml = (data: string[][], widths: number[]) =>
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><cols>${widths
      .map((w, i) => `<col min="${i + 1}" max="${i + 1}" width="${w}" customWidth="1"/>`)
      .join('')}</cols><sheetData>${data
      .map(
        (r, ri) =>
          `<row r="${ri + 1}">${r
            .map((v, ci) => (v === '' ? '' : `<c r="${colName(ci)}${ri + 1}" t="s"${ri === 0 ? ' s="1"' : ''}><v>${si(v)}</v></c>`))
            .join('')}</row>`
      )
      .join('')}</sheetData></worksheet>`;
  const sheet1 = sheetXml(rowsData, [6, 14, 70, 10]);
  const sheet2 = sheetXml(help, [120]);
  const zip = new JSZip();
  const opts = { date: FIXED_DATE, createFolders: false } as const;
  zip.file(
    '[Content_Types].xml',
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/><Override PartName="/xl/worksheets/sheet2.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/><Override PartName="/xl/sharedStrings.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sharedStrings+xml"/><Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/></Types>`,
    opts
  );
  zip.file(
    '_rels/.rels',
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/></Relationships>`,
    opts
  );
  zip.file(
    'xl/workbook.xml',
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="SOAL" sheetId="1" r:id="rId1"/><sheet name="PETUNJUK" sheetId="2" r:id="rId2"/></sheets></workbook>`,
    opts
  );
  zip.file(
    'xl/_rels/workbook.xml.rels',
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/><Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet2.xml"/><Relationship Id="rId3" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/sharedStrings" Target="sharedStrings.xml"/><Relationship Id="rId4" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/></Relationships>`,
    opts
  );
  zip.file('xl/worksheets/sheet1.xml', sheet1, opts);
  zip.file('xl/worksheets/sheet2.xml', sheet2, opts);
  zip.file(
    'xl/sharedStrings.xml',
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<sst xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" count="${strings.length}" uniqueCount="${strings.length}">${strings
      .map((s) => `<si><t xml:space="preserve">${esc(s)}</t></si>`)
      .join('')}</sst>`,
    opts
  );
  zip.file(
    'xl/styles.xml',
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><fonts count="2"><font><sz val="11"/><name val="Calibri"/></font><font><b/><sz val="11"/><color rgb="FF${NAVY}"/><name val="Calibri"/></font></fonts><fills count="3"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill><fill><patternFill patternType="solid"><fgColor rgb="FF${STEEL}"/><bgColor indexed="64"/></patternFill></fill></fills><borders count="1"><border><left/><right/><top/><bottom/><diagonal/></border></borders><cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs><cellXfs count="2"><xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/><xf numFmtId="0" fontId="1" fillId="2" borderId="0" xfId="0" applyFont="1" applyFill="1"/></cellXfs></styleSheet>`,
    opts
  );
  return zip.generateAsync({ type: 'uint8array', compression: 'DEFLATE', compressionOptions: { level: 9 } });
}

export async function generateAllSchoolTemplates(): Promise<Record<string, Uint8Array>> {
  return {
    [SCHOOL_TEMPLATE_DOCX_FILENAME]: await generateSchoolTemplateDocx(),
    [SCHOOL_EXAMPLE_DOCX_FILENAME]: await generateSchoolExampleDocx(),
    [SCHOOL_TEMPLATE_XLSX_FILENAME]: await generateSchoolTemplateXlsx(),
  };
}
