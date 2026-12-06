import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import JSZip from 'jszip';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AdminQuestionBankPanel } from '@/components/admin/AdminQuestionBankPanel';
import {
  bulkImportQuestionsToPackage,
  createAdminQuestion,
  listAdminQuestions,
  setAdminQuestionStatus,
} from '@/lib/adminApi';
import {
  normalizeAnswerKeyClient,
  sanitizeQuestionHtml,
  validateQuestionDraft,
} from '@/lib/questionSanitizer';
import {
  extractAndReplaceDocxOmml,
  restoreMathMlPlaceholders,
} from '@/lib/smartImport/ommlToMathMl';
import { recomputeSmartImportRows } from '@/lib/smartImport/diagnostics';
import {
  parseCsvToMatrix,
  parseSmartImportFile,
  parseTxtToRawQuestions,
} from '@/lib/smartImport/parsers';
import {
  generateQuestionBankTemplateCsv,
  generateQuestionBankTemplateXlsx,
} from '@/lib/smartImport/templates';

async function buildMinimalDocxFile(documentXml: string, includeDummyMedia = false): Promise<File> {
  const zip = new JSZip();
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
  zip.file('word/document.xml', documentXml);
  if (includeDummyMedia) {
    zip.file('word/media/diagram1.png', new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]));
  }
  const ab = await zip.generateAsync({ type: 'arraybuffer' });
  return new File([ab], 'uji-bank-soal.docx', {
    type: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  });
}

describe('MAS V4 Phase 5B2A — Question Bank, Smart Import & Security Hardening', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('sanitizes XSS vectors, preserves MathML/tables/RTL/Javanese, and quarantines inline images', () => {
    const dirty = `
      <p dir="rtl" lang="ar">بِسْمِ اللَّهِ</p>
      <p lang="jv">ꦧꦱꦗꦮ <strong>tebal</strong> <em>miring</em> <u>garis</u></p>
      <table><tbody><tr><th>A</th><th>B</th></tr><tr><td>1</td><td>2</td></tr></tbody></table>
      <math xmlns="http://www.w3.org/1998/Math/MathML"><mfrac><mi>x</mi><mn>2</mn></mfrac></math>
      <img src="data:image/png;base64,iVBORw0KGgo=" alt="Grafik rahasia" />
      <svg><circle cx="10" cy="10" r="5" /></svg>
      <script>window.__hacked = true;</script>
      <p onclick="alert(1)">Teks aman</p>
    `;

    const res = sanitizeQuestionHtml(dirty);
    expect(res.html).not.toContain('<script');
    expect(res.html).not.toContain('<img');
    expect(res.html).not.toContain('<svg');
    expect(res.html).not.toContain('onclick=');
    expect(res.html).toContain('dir="rtl"');
    expect(res.html).toContain('<strong>tebal</strong>');
    expect(res.html).toContain('<math');
    expect(res.html).toContain('<mfrac>');
    expect(res.html).toContain('<table>');
    expect(res.hasArabicRtl).toBe(true);
    expect(res.hasJavanese).toBe(true);
    expect(res.hasMath).toBe(true);
    expect(res.detectedMedia.length).toBeGreaterThanOrEqual(2);
    expect(res.detectedMedia[0]?.label).toContain('Grafik rahasia');
  });

  it('normalizes and validates PG, PGK, and BS keys matching PostgreSQL scoring rules', () => {
    expect(normalizeAnswerKeyClient('PG', ' b ')).toBe('B');
    expect(normalizeAnswerKeyClient('PGK', 'd, a, d, b')).toBe('A,B,D');
    expect(normalizeAnswerKeyClient('BS', 'Benar, salah, T, f')).toBe('B,S,B,S');

    const bsMismatch = validateQuestionDraft({
      id_soal: 'QBS-1',
      urutan: 1,
      jenis_soal: 'BS',
      pertanyaan_html: '<p>Nilai pernyataan berikut:</p>',
      opsi_a: 'Pernyataan 1',
      opsi_b: 'Pernyataan 2',
      opsi_c: 'Pernyataan 3',
      opsi_d: '',
      opsi_e: '',
      kunci_jawaban: 'B,S',
      poin: 1,
      status: 'AKTIF',
    });
    expect(bsMismatch.some((i) => i.field === 'kunci_jawaban')).toBe(true);

    const bsValid = validateQuestionDraft({
      id_soal: 'QBS-1',
      urutan: 1,
      jenis_soal: 'BS',
      pertanyaan_html: '<p>Nilai pernyataan berikut:</p>',
      opsi_a: 'Pernyataan 1',
      opsi_b: 'Pernyataan 2',
      opsi_c: 'Pernyataan 3',
      opsi_d: '',
      opsi_e: '',
      kunci_jawaban: 'B,S,B',
      poin: 1.5,
      status: 'AKTIF',
    });
    expect(bsValid).toHaveLength(0);
  });

  it('converts Word OMML equations (fractions, roots, powers) into MathML without silent drops', () => {
    const sampleXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
      <w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"
                  xmlns:m="http://schemas.openxmlformats.org/officeDocument/2006/math">
        <w:body>
          <w:p>
            <w:r><w:t>Hitung nilai </w:t></w:r>
            <m:oMath>
              <m:f><m:num><m:sSup><m:e><m:r><m:t>x</m:t></m:r></m:e><m:sup><m:r><m:t>2</m:t></m:r></m:sup></m:sSup></m:num><m:den><m:rad><m:e><m:r><m:t>9</m:t></m:r></m:e></m:rad></m:den></m:f>
            </m:oMath>
            <m:oMath><m:customWeirdTag><m:t>z</m:t></m:customWeirdTag></m:oMath>
          </w:p>
        </w:body>
      </w:document>`;

    const extracted = extractAndReplaceDocxOmml(sampleXml);
    expect(extracted.equationsConverted).toBe(2);
    expect(extracted.unsupportedConstructs).toContain('m:customWeirdTag');
    const restored = restoreMathMlPlaceholders(
      '<p>Hitung nilai __MASV4_MATHML_0__ dan __MASV4_MATHML_1__</p>',
      extracted.mathMlByPlaceholder
    );
    expect(restored).toContain('<mfrac><msup><mi>x</mi><mn>2</mn></msup><msqrt><mn>9</mn></msqrt></mfrac>');
  });

  it('parses DOCX (4-col Word table + OMML MathML + embedded image quarantine), XLSX, CSV, TXT cleanly and supports inline fix + abort', async () => {
    const docxXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
      <w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"
                  xmlns:m="http://schemas.openxmlformats.org/officeDocument/2006/math"
                  xmlns:wp="http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing">
        <w:body>
          <w:tbl>
            <w:tr>
              <w:tc><w:p><w:r><w:t>No</w:t></w:r></w:p></w:tc>
              <w:tc><w:p><w:r><w:t>Jenis</w:t></w:r></w:p></w:tc>
              <w:tc><w:p><w:r><w:t>Pertanyaan &amp; Opsi</w:t></w:r></w:p></w:tc>
              <w:tc><w:p><w:r><w:t>Kunci</w:t></w:r></w:p></w:tc>
              <w:tc><w:p><w:r><w:t>Poin</w:t></w:r></w:p></w:tc>
            </w:tr>
            <w:tr>
              <w:tc><w:p><w:r><w:t>Q01</w:t></w:r></w:p></w:tc>
              <w:tc><w:p><w:r><w:t>PG</w:t></w:r></w:p></w:tc>
              <w:tc>
                <w:p>
                  <w:r><w:t>Nilai dari </w:t></w:r>
                  <m:oMath><m:f><m:num><m:r><m:t>3</m:t></m:r></m:num><m:den><m:r><m:t>4</m:t></m:r></m:den></m:f></m:oMath>
                  <w:r><w:drawing><wp:docPr id="1" name="diagram1.png"/></w:drawing></w:r>
                </w:p>
                <w:p><w:r><w:t>A. 0,75</w:t></w:r></w:p>
                <w:p><w:r><w:t>B. 0,50</w:t></w:r></w:p>
                <w:p><w:r><w:t>C. 0,25</w:t></w:r></w:p>
              </w:tc>
              <w:tc><w:p><w:r><w:t>A</w:t></w:r></w:p></w:tc>
              <w:tc><w:p><w:r><w:t>2</w:t></w:r></w:p></w:tc>
            </w:tr>
          </w:tbl>
        </w:body>
      </w:document>`;

    const docxFile = await buildMinimalDocxFile(docxXml, true);
    const docxRes = await parseSmartImportFile({
      file: docxFile,
      existingQuestionIds: [],
    });
    expect(docxRes.unsupportedMathWarnings).toEqual([]);
    expect(docxRes.format).toBe('DOCX');
    expect(docxRes.rows).toHaveLength(1);
    expect(docxRes.ommlEquationsConverted).toBe(1);
    expect(docxRes.rows[0]?.pertanyaan_html).toContain('<mfrac>');
    expect(docxRes.quarantinedMediaCount).toBeGreaterThanOrEqual(1);
    expect(docxRes.rows[0]?.rowStatus).toBe('WARNING'); // quarantined image warning

    // XLSX roundtrip using real generated workbook
    const xlsxBlob = await generateQuestionBankTemplateXlsx();
    const xlsxBuf =
      typeof xlsxBlob.arrayBuffer === 'function'
        ? await xlsxBlob.arrayBuffer()
        : await new Promise<ArrayBuffer>((resolve, reject) => {
            const reader = new FileReader();
            reader.onload = () => resolve(reader.result as ArrayBuffer);
            reader.onerror = () => reject(reader.error);
            reader.readAsArrayBuffer(xlsxBlob);
          });
    const xlsxFile = new File([xlsxBuf], 'template.xlsx', {
      type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    });
    const xlsxRes = await parseSmartImportFile({
      file: xlsxFile,
      existingQuestionIds: ['Q02'],
    });
    expect(xlsxRes.rows).toHaveLength(3);
    expect(xlsxRes.rows[0]?.jenis_soal).toBe('PG');
    expect(xlsxRes.rows[1]?.existsInTargetPackage).toBe(true);
    expect(xlsxRes.rows[2]?.kunci_jawaban).toBe('B,S,B');

    // CSV semicolon + bad BS key -> inline fix clears error
    const csvBad = [
      'id_soal;jenis_soal;pertanyaan_html;opsi_a;opsi_b;opsi_c;kunci_jawaban;poin',
      'Q10;BS;"Pernyataan ""berkutip""";Satu;Dua;;B,S,B;1',
    ].join('\n');
    const matrix = parseCsvToMatrix(csvBad);
    expect(matrix[1]?.[2]).toContain('"berkutip"');

    const csvFile = new File([csvBad], 'soal.csv', { type: 'text/csv' });
    const csvRes = await parseSmartImportFile({ file: csvFile });
    expect(csvRes.rows[0]?.rowStatus).toBe('ERROR');
    const fixedRows = recomputeSmartImportRows(
      csvRes.rows.map((r) => ({ ...r, kunci_jawaban: 'B,S' })),
      []
    );
    expect(fixedRows[0]?.rowStatus).toBe('VALID');

    // TXT parser with RTL & Javanese
    const txtParsed = parseTxtToRawQuestions(
      'ID: Q20\nJENIS: PGK\nSOAL: Pilih Arab <span dir="rtl" lang="ar">العلم</span>\nA. Pertama\nB. Kedua\nC. Ketiga\nKUNCI: A,C\nPOIN: 2'
    );
    expect(txtParsed).toHaveLength(1);
    expect(txtParsed[0]?.jenis_soal).toBe('PGK');

    // AbortController cancellation
    const csvTemplateBlob = await generateQuestionBankTemplateCsv();
    const csvTemplateText =
      typeof csvTemplateBlob.text === 'function'
        ? await csvTemplateBlob.text()
        : await new Promise<string>((resolve, reject) => {
            const reader = new FileReader();
            reader.onload = () => resolve(String(reader.result ?? ''));
            reader.onerror = () => reject(reader.error);
            reader.readAsText(csvTemplateBlob);
          });
    const abortFile = new File([csvTemplateText], 'cancel.csv', { type: 'text/csv' });
    const ac = new AbortController();
    ac.abort();
    await expect(
      parseSmartImportFile({ file: abortFile, signal: ac.signal })
    ).rejects.toThrow(/dibatalkan/i);
  }, 15000);

  it('uses Prefer: return=minimal for questions writes, fetches keys via rpc_admin_list_questions, and enforces IN_PROGRESS & last-question locks', async () => {
    const fetchCalls: Array<{ url: string; method: string; prefer: string | null }> = [];
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = typeof input === 'string' ? input : input.toString();
      const method = init?.method ?? 'GET';
      const headers = new Headers(init?.headers);
      fetchCalls.push({ url, method, prefer: headers.get('Prefer') });

      if (url.includes('/rpc/rpc_admin_list_questions')) {
        return new Response(
          JSON.stringify([
            {
              id: 'q-uuid-1',
              package_id: 'pkg-uuid-1',
              paket_id: 'PKT-01',
              id_soal: 'Q01',
              urutan: 1,
              jenis_soal: 'PG',
              pertanyaan_html: '<p>Apa ibukota?</p>',
              opsi_a: 'Jakarta',
              opsi_b: 'Bandung',
              opsi_c: '',
              opsi_d: '',
              opsi_e: '',
              kunci_jawaban: 'A',
              media_keys: [],
              poin: 1,
              status: 'AKTIF',
              created_at: '2026-11-21T00:00:00Z',
              updated_at: '2026-11-21T00:00:00Z',
            },
          ]),
          { status: 200 }
        );
      }

      if (url.includes('question_packages') && url.includes('paket_id=eq.PKT-BUSY')) {
        return new Response(
          JSON.stringify([{ id: 'pkg-busy', paket_id: 'PKT-BUSY', status: 'AKTIF' }]),
          { status: 200 }
        );
      }
      if (url.includes('exam_attempts') && url.includes('paket_id=eq.PKT-BUSY')) {
        return new Response(JSON.stringify([{ id: 'att-1' }]), { status: 200 });
      }
      if (url.includes('question_packages') && url.includes('paket_id=eq.PKT-01')) {
        return new Response(
          JSON.stringify([{ id: 'pkg-uuid-1', paket_id: 'PKT-01', status: 'AKTIF' }]),
          { status: 200 }
        );
      }
      if (url.includes('exam_attempts')) {
        return new Response(JSON.stringify([]), { status: 200 });
      }
      if (url.includes('questions?select=id_soal')) {
        return new Response(JSON.stringify([]), { status: 200 });
      }
      if (url.includes('question_packages')) {
        return new Response(
          JSON.stringify([
            {
              id: 'pkg-uuid-1',
              paket_id: 'PKT-01',
              nama_paket: 'Paket 1',
              mapel: 'INF',
              deskripsi: '',
              durasi_menit: 60,
              mode_default: 'BOTH',
              show_score_after_submit: false,
              status: 'AKTIF',
            },
          ]),
          { status: 200 }
        );
      }
      if (url.includes('questions?select=paket_id,status')) {
        return new Response(JSON.stringify([{ paket_id: 'PKT-01', status: 'AKTIF' }]), {
          status: 200,
        });
      }
      return new Response(JSON.stringify([]), { status: 200 });
    });

    const listRes = await listAdminQuestions('jwt-admin', 'PKT-01');
    expect(listRes.questions[0]?.kunci_jawaban).toBe('A');

    // Blocks creating question in active IN_PROGRESS package
    await expect(
      createAdminQuestion('jwt-admin', 'PKT-BUSY', {
        id_soal: 'Q02',
        urutan: 2,
        jenis_soal: 'PG',
        pertanyaan_html: '<p>Soal baru</p>',
        opsi_a: 'A',
        opsi_b: 'B',
        opsi_c: '',
        opsi_d: '',
        opsi_e: '',
        kunci_jawaban: 'A',
        poin: 1,
        status: 'AKTIF',
      })
    ).rejects.toMatchObject({ status: 409, code: 'PACKAGE_IN_USE' });

    // Blocks deactivating last active question in AKTIF package
    await expect(
      setAdminQuestionStatus('jwt-admin', 'PKT-01', 'q-uuid-1', 'NONAKTIF', 0)
    ).rejects.toMatchObject({ status: 409, code: 'LAST_ACTIVE_QUESTION_LOCKED' });

    // Batch import writes using return=minimal (no ON CONFLICT DO UPDATE so REVOKE SELECT(kunci_jawaban) never hits 42501)
    const bulkRes = await bulkImportQuestionsToPackage('jwt-admin', {
      paketId: 'PKT-01',
      mode: 'MERGE_UPSERT',
      rows: [
        {
          id_soal: 'Q02',
          urutan: 2,
          jenis_soal: 'PGK',
          pertanyaan_html: '<p>Pilih A dan B</p>',
          opsi_a: 'Benar A',
          opsi_b: 'Benar B',
          opsi_c: 'Salah C',
          opsi_d: '',
          opsi_e: '',
          kunci_jawaban: 'B, A',
          poin: 2,
          status: 'AKTIF',
        },
      ],
    });
    expect(bulkRes.committedCount).toBe(1);

    const postQuestionsCall = fetchCalls.find(
      (c) => c.method === 'POST' && c.url.includes('/records/questions')
    );
    expect(postQuestionsCall?.prefer).toBe('return=minimal');
    expect(postQuestionsCall?.url).not.toContain('on_conflict');
  });

  it('renders AdminQuestionBankPanel with live editor & smart import modals', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url.includes('/rpc/rpc_admin_list_questions')) {
        return new Response(
          JSON.stringify([
            {
              id: 'q-1',
              package_id: 'pkg-1',
              paket_id: 'PKT-UI',
              id_soal: 'Q01',
              urutan: 1,
              jenis_soal: 'PG',
              pertanyaan_html: '<p>Berapakah $$2+2$$?</p>',
              opsi_a: '3',
              opsi_b: '4',
              opsi_c: '5',
              opsi_d: '',
              opsi_e: '',
              kunci_jawaban: 'B',
              media_keys: [],
              poin: 1,
              status: 'AKTIF',
              created_at: '2026-11-21T00:00:00Z',
              updated_at: '2026-11-21T00:00:00Z',
            },
          ]),
          { status: 200 }
        );
      }
      if (url.includes('question_packages')) {
        return new Response(
          JSON.stringify([
            {
              id: 'pkg-1',
              paket_id: 'PKT-UI',
              nama_paket: 'Uji Bank Soal UI',
              mapel: 'MATEMATIKA',
              deskripsi: '',
              durasi_menit: 60,
              mode_default: 'BOTH',
              show_score_after_submit: false,
              status: 'DRAFT',
            },
          ]),
          { status: 200 }
        );
      }
      if (url.includes('questions?select=paket_id,status')) {
        return new Response(JSON.stringify([{ paket_id: 'PKT-UI', status: 'AKTIF' }]), {
          status: 200,
        });
      }
      return new Response(JSON.stringify([]), { status: 200 });
    });

    render(<AdminQuestionBankPanel accessToken="jwt-admin" paketId="PKT-UI" />);

    await waitFor(() => {
      expect(screen.getByText('Uji Bank Soal UI')).toBeInTheDocument();
      expect(screen.getAllByText('Q01').length).toBeGreaterThanOrEqual(1);
    });

    const parser = vi.spyOn(DOMParser.prototype, 'parseFromString');
    const catalogCallsBefore = fetchSpy.mock.calls.filter(([url]) =>
      url.toString().includes('/api/admin/catalog/questions')
    ).length;
    const search = screen.getByLabelText(/Cari ID Soal, Teks Pertanyaan, atau Kunci/);
    fireEvent.change(search, { target: { value: 'berapakah' } });
    fireEvent.change(search, { target: { value: 'tidak cocok' } });
    expect(screen.getByText(/Memperbarui hasil pencarian/)).toBeInTheDocument();
    await waitFor(() => expect(screen.queryByText('Q01')).toBeNull());
    fireEvent.change(search, { target: { value: 'Berapakah' } });
    await screen.findByText('Q01');
    expect(parser).not.toHaveBeenCalled();
    const catalogCallsDelta = fetchSpy.mock.calls
      .map(([url]) => url.toString())
      .filter((u) => u.includes('/api/admin/catalog/questions'))
      .slice(catalogCallsBefore);
    expect(catalogCallsDelta).toHaveLength(2);
    expect(catalogCallsDelta[0]).toMatch(/search=tidak(\+|%20)cocok/);
    expect(catalogCallsDelta[1]).toContain('search=berapakah');
    parser.mockRestore();

    fireEvent.click(screen.getByRole('button', { name: 'Opsi bank soal' }));
    fireEvent.click(screen.getByRole('button', { name: /Tampilan Soal \(1\)/ }));
    const preview = await screen.findByRole('dialog', { name: /Tampilan Soal Siswa/ });
    await waitFor(() => expect(preview.querySelector('.katex, math')).not.toBeNull());
    fireEvent.click(screen.getByRole('button', { name: 'Tutup jendela' }));

    fireEvent.click(screen.getByRole('button', { name: /Tambah Soal/i }));
    await waitFor(() => {
      expect(screen.getByText(/Tambah Butir Soal Baru — PKT-UI/i)).toBeInTheDocument();
    });
    expect(screen.getByRole('button', { name: /Arab RTL/i })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Aksara Jawa/i })).toBeInTheDocument();
  });
});
