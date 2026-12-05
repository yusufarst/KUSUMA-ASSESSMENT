import { describe, expect, it, vi } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';
import JSZip from 'jszip';
import { normalizeQuestionContentHtml, sanitizeOptionText } from '@/lib/questionSanitizer';
import { parseSmartImportFile } from '@/lib/smartImport/parsers';
import { SpecialContentRenderer } from '@/components/exam/SpecialContentRenderer';
import { OptionCard } from '@/components/exam/OptionCard';
import { StatementMatrix } from '@/components/exam/StatementMatrix';
import { ExamMediaImage } from '@/components/exam/ExamMediaImage';
import type { LiveExamQuestion } from '@/types/domain';

vi.mock('@/lib/examMedia', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/examMedia')>();
  return {
    ...actual,
    fetchAuthorizedExamMediaBlob: vi.fn(async () => new Blob([new Uint8Array([137, 80, 78, 71])], { type: 'image/png' })),
    rememberMediaObjectUrl: vi.fn(() => 'blob:mock-diagram-1'),
  };
});

describe('Phase 3 — School DOCX Multi-Row Parser, Rich Content & Exam Readability', () => {
  it('normalizes empty Office paragraphs and preserves rich markup inside answer options & BS statements', () => {
    const cleaned = normalizeQuestionContentHtml(
      '<p>&nbsp;</p><p>Paragraf pembuka.<br><br>Paragraf lanjutan.&nbsp;&nbsp;Teks</p><p><br/></p>'
    );
    expect(cleaned).toBe('<p>Paragraf pembuka.</p><p>Paragraf lanjutan. Teks</p>');

    const optChem = sanitizeOptionText('<p>H<sub>2</sub>SO<sub>4</sub> dan <i>Homo sapiens</i></p>');
    expect(optChem.text).toBe('H<sub>2</sub>SO<sub>4</sub> dan <i>Homo sapiens</i>');

    const optMath = sanitizeOptionText(
      '<p><math xmlns="http://www.w3.org/1998/Math/MathML"><mfrac><mn>3</mn><mn>4</mn></mfrac></math></p>'
    );
    expect(optMath.text).toContain('<math');
    expect(optMath.text).toContain('<mfrac>');

    const optPlain = sanitizeOptionText('<p>Pilihan sederhana A &amp; B</p>');
    expect(optPlain.text).toBe('Pilihan sederhana A & B');
  });

  it('parses SMA Negeri 1 Mlati multi-row DOCX tables (thead, rowspan, omitted Jenis on BS, nested table, ignores duplicate .wdp)', async () => {
    const zip = new JSZip();
    const minPng = Uint8Array.from([
      0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
      0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01, 0x08, 0x06, 0x00, 0x00, 0x00, 0x1f, 0x15, 0xc4,
      0x89, 0x00, 0x00, 0x00, 0x0a, 0x49, 0x44, 0x41, 0x54, 0x78, 0x9c, 0x63, 0x00, 0x01, 0x00, 0x00,
      0x05, 0x00, 0x01, 0x0d, 0x0a, 0x2d, 0xb4, 0x00, 0x00, 0x00, 0x00, 0x49, 0x45, 0x4e, 0x44, 0xae,
      0x42, 0x60, 0x82,
    ]);
    zip.file(
      '[Content_Types].xml',
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
      <Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
        <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
        <Default Extension="xml" ContentType="application/xml"/>
        <Default Extension="png" ContentType="image/png"/>
        <Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>
      </Types>`
    );
    zip.file(
      '_rels/.rels',
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
      <Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
        <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>
      </Relationships>`
    );
    zip.file(
      'word/_rels/document.xml.rels',
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
      <Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"></Relationships>`
    );
    // Simulate alternate Office .wdp cropped layer beside a raster file
    zip.file('word/media/image1.png', minPng);
    zip.file('word/media/image2.wdp', Uint8Array.from([0x49, 0x49, 0xbc, 0x01]));
    zip.file(
      'word/document.xml',
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
      <w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
        <w:body>
          <w:tbl>
            <w:tr>
              <w:trPr><w:tblHeader/></w:trPr>
              <w:tc><w:p><w:r><w:t>Nomor</w:t></w:r></w:p></w:tc>
              <w:tc><w:p><w:r><w:t>Jenis</w:t></w:r></w:p></w:tc>
              <w:tc><w:p><w:r><w:t>Pertanyaan</w:t></w:r></w:p></w:tc>
              <w:tc><w:p><w:r><w:t>Poin</w:t></w:r></w:p></w:tc>
            </w:tr>
            <w:tr>
              <w:tc><w:tcPr><w:vMerge w:val="restart"/></w:tcPr><w:p><w:r><w:t>1.</w:t></w:r></w:p></w:tc>
              <w:tc><w:tcPr><w:vMerge w:val="restart"/></w:tcPr><w:p><w:r><w:t>PG</w:t></w:r></w:p></w:tc>
              <w:tc>
                <w:p><w:r><w:t>Perhatikan tabel permintaan berikut!</w:t></w:r></w:p>
                <w:tbl>
                  <w:tr>
                    <w:tc><w:p><w:r><w:t>Harga</w:t></w:r></w:p></w:tc>
                    <w:tc><w:p><w:r><w:t>Jumlah</w:t></w:r></w:p></w:tc>
                  </w:tr>
                  <w:tr>
                    <w:tc><w:p><w:r><w:t>Rp10.000</w:t></w:r></w:p></w:tc>
                    <w:tc><w:p><w:r><w:t>50</w:t></w:r></w:p></w:tc>
                  </w:tr>
                </w:tbl>
              </w:tc>
              <w:tc><w:p><w:r><w:t>0</w:t></w:r></w:p></w:tc>
            </w:tr>
            <w:tr>
              <w:tc><w:tcPr><w:vMerge/></w:tcPr><w:p/></w:tc>
              <w:tc><w:tcPr><w:vMerge/></w:tcPr><w:p/></w:tc>
              <w:tc><w:p><w:r><w:t>Opsi A salah</w:t></w:r></w:p></w:tc>
              <w:tc><w:p><w:r><w:t>0</w:t></w:r></w:p></w:tc>
            </w:tr>
            <w:tr>
              <w:tc><w:tcPr><w:vMerge/></w:tcPr><w:p/></w:tc>
              <w:tc><w:tcPr><w:vMerge/></w:tcPr><w:p/></w:tc>
              <w:tc><w:p><w:r><w:t>Opsi B benar</w:t></w:r></w:p></w:tc>
              <w:tc><w:p><w:r><w:t>1</w:t></w:r></w:p></w:tc>
            </w:tr>
            <w:tr>
              <w:tc><w:tcPr><w:vMerge/></w:tcPr><w:p/></w:tc>
              <w:tc><w:tcPr><w:vMerge/></w:tcPr><w:p/></w:tc>
              <w:tc><w:p><w:r><w:t>Opsi C salah</w:t></w:r></w:p></w:tc>
              <w:tc><w:p><w:r><w:t>0</w:t></w:r></w:p></w:tc>
            </w:tr>
            <w:tr>
              <w:tc><w:tcPr><w:vMerge/></w:tcPr><w:p/></w:tc>
              <w:tc><w:tcPr><w:vMerge/></w:tcPr><w:p/></w:tc>
              <w:tc><w:p><w:r><w:t>Opsi D salah</w:t></w:r></w:p></w:tc>
              <w:tc><w:p><w:r><w:t>0</w:t></w:r></w:p></w:tc>
            </w:tr>
            <w:tr>
              <w:tc><w:p><w:r><w:t>2</w:t></w:r></w:p></w:tc>
              <w:tc><w:p/></w:tc>
              <w:tc><w:p><w:r><w:t>Tentukan Benar atau Salah pernyataan ini:</w:t></w:r></w:p></w:tc>
              <w:tc><w:p><w:r><w:t>0</w:t></w:r></w:p></w:tc>
            </w:tr>
            <w:tr><w:tc><w:p/></w:tc><w:tc><w:p/></w:tc><w:tc><w:p><w:r><w:t>Pernyataan 1</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>1</w:t></w:r></w:p></w:tc></w:tr>
            <w:tr><w:tc><w:p/></w:tc><w:tc><w:p/></w:tc><w:tc><w:p><w:r><w:t>Pernyataan 2</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>0</w:t></w:r></w:p></w:tc></w:tr>
            <w:tr><w:tc><w:p/></w:tc><w:tc><w:p/></w:tc><w:tc><w:p><w:r><w:t>Pernyataan 3</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>1</w:t></w:r></w:p></w:tc></w:tr>
            <w:tr><w:tc><w:p/></w:tc><w:tc><w:p/></w:tc><w:tc><w:p/></w:tc><w:tc><w:p><w:r><w:t>0</w:t></w:r></w:p></w:tc></w:tr>
            <w:tr><w:tc><w:p/></w:tc><w:tc><w:p/></w:tc><w:tc><w:p/></w:tc><w:tc><w:p><w:r><w:t>0</w:t></w:r></w:p></w:tc></w:tr>
          </w:tbl>
        </w:body>
      </w:document>`
    );

    const buf = await zip.generateAsync({ type: 'arraybuffer' });
    const file = new File([buf], 'SOAL_RESMI_SEKOLAH.docx', {
      type: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    });

    const parsed = await parseSmartImportFile({ file });
    expect(parsed.rows.length).toBe(2);

    const q1 = parsed.rows[0]!;
    expect(q1.jenis_soal).toBe('PG');
    expect(q1.kunci_jawaban).toBe('B');
    expect(q1.pertanyaan_html).toContain('<table>');
    expect(q1.pertanyaan_html).toContain('Rp10.000');

    const q2 = parsed.rows[1]!;
    expect(q2.jenis_soal).toBe('BS');
    expect(q2.kunci_jawaban).toBe('B,S,B');
    expect(q2.opsi_d).toBe('');
    expect(q2.opsi_e).toBe('');
    expect(parsed.quarantinedMediaItems.some((m) => m.media.label.endsWith('.wdp'))).toBe(false);
  });

  it('renders HTML tables in scroll containers, 16px+ rich options/BS statements, and closes zoomed media on Escape without propagating', async () => {
    const sampleQuestion: LiveExamQuestion = {
      id: 'q-rich-1',
      id_soal: 'SOAL-001',
      urutan: 1,
      jenis_soal: 'PG',
      pertanyaan_html:
        '<p>Analisis tabel berikut:</p><table><thead><tr><th>Tahun</th><th>A</th><th>B</th><th>C</th></tr></thead><tbody><tr><td>2026</td><td>100</td><td>200</td><td>300</td></tr></tbody></table>',
      opsi_a: 'H<sub>2</sub>O',
      opsi_b: '<i>Homo sapiens</i>',
      opsi_c: 'Pilihan C',
      opsi_d: 'Pilihan D',
      opsi_e: '',
      poin: 1,
    };

    const { container } = render(
      <div>
        <SpecialContentRenderer question={sampleQuestion} fontSize="standard" script="latin" />
        <OptionCard
          inputId="opt-a"
          groupName="q1"
          type="PG"
          letter="A"
          labelText="H<sub>2</sub>O"
          checked={false}
          onToggle={() => {}}
          fontSize="standard"
          script="latin"
          lang="id"
        />
        <StatementMatrix
          questionId="q2"
          statements={['Kadar CO<sub>2</sub> meningkat']}
          values={['-']}
          clearLabel="Hapus pilihan"
          fontSize="standard"
          onChangeRow={() => {}}
        />
      </div>
    );

    const scrollWrapper = container.querySelector('.mas-exam-table-scroll');
    expect(scrollWrapper).not.toBeNull();
    expect(scrollWrapper?.querySelector('table')).not.toBeNull();
    expect(container.querySelector('.exam-reading-surface')?.getAttribute('style')).toContain('1rem');
    const subs = Array.from(container.querySelectorAll('sub')).map((el) => el.textContent);
    expect(subs).toContain('2');
    expect(container.textContent).toContain('CO2');

    const parentKeySpy = vi.fn();
    window.addEventListener('keydown', parentKeySpy);
    const mediaScope = { userId: 'u1', attemptId: 'att-1' };
    const mockKey = 'packages/EKO-10/SOAL-001/11111111-1111-4111-8111-111111111111-diagram-mobile.webp';
    render(
      <ExamMediaImage
        descriptor={{
          primaryKey: mockKey,
          thumbKey: mockKey,
          mobileKey: mockKey,
          fullKey: mockKey,
          alt: 'Diagram Kurva',
        }}
        accessToken="jwt-test"
        scope={mediaScope}
        allowZoom
      />
    );
    const zoomBtn = await screen.findByLabelText('Perbesar gambar soal');
    expect(zoomBtn).not.toBeNull();
    fireEvent.click(zoomBtn);
    expect(screen.getByRole('dialog')).toBeTruthy();

    fireEvent.keyDown(window, { key: 'Escape' });
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(parentKeySpy).not.toHaveBeenCalled();
    window.removeEventListener('keydown', parentKeySpy);
  });
});
