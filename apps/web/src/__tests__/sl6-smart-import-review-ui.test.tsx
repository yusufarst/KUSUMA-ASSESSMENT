import JSZip from 'jszip';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

const bulkImport = vi.fn();
vi.mock('@/lib/adminApi', () => ({
  bulkImportQuestionsToPackage: (...args: unknown[]) => bulkImport(...args),
}));

import { AdminSmartImportDialog } from '@/components/admin/AdminSmartImportDialog';
import { findPreviousImport, ownerIdFromAccessToken, recordImportCommit } from '@/lib/smartImport/draftStore';
import { attachImageToField, removeImageFromField } from '@/lib/smartImport/repairOps';
import { recomputeSmartImportRows } from '@/lib/smartImport/diagnostics';
import type { SmartImportCandidateRow, SmartImportMediaAsset } from '@/lib/smartImport/types';

const W_NS = 'xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"';
const tr = (cells: string[]) => `<w:tr>${cells.map((c) => `<w:tc><w:p><w:r><w:t xml:space="preserve">${c}</w:t></w:r></w:p></w:tc>`).join('')}</w:tr>`;

async function docx(rows: string[][]): Promise<File> {
  const zip = new JSZip();
  zip.file('[Content_Types].xml', '<?xml version="1.0"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>');
  zip.file('_rels/.rels', '<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>');
  zip.file('word/document.xml', `<?xml version="1.0"?><w:document ${W_NS}><w:body><w:tbl>${[['No', 'Jenis', 'Isi', 'Jawaban'], ...rows].map(tr).join('')}</w:tbl></w:body></w:document>`);
  const bytes = (await zip.generateAsync({ type: 'uint8array' })) as Uint8Array<ArrayBuffer>;
  return new File([bytes], 'soal-uji.docx');
}

const PROBLEM_DOC: string[][] = [
  ['1', 'SOAL PG', 'Soal siap satu', ''],
  ['', 'JAWABAN', 'a', '1'],
  ['', 'JAWABAN', 'b', '0'],
  ['2', 'SOAL PG', 'Soal kunci belum lengkap', ''],
  ['', 'JAWABAN', 'a', '1'],
  ['', 'JAWABAN', 'b', ''],
  ['3', 'SOAL BS', 'Soal BS siap', ''],
  ['', 'PERNYATAAN', 'p1', '1'],
  ['', 'PERNYATAAN', 'p2', '0'],
];

function renderDialog() {
  const onSuccessCommit = vi.fn(async () => undefined);
  const onOpenChange = vi.fn();
  render(
    <AdminSmartImportDialog
      open
      onOpenChange={onOpenChange}
      accessToken="header.eyJzdWIiOiJndXJ1LTEifQ.sig"
      paketId="EKO-10"
      namaPaket="Ekonomi X"
      existingQuestionIds={[]}
      defaultNextUrutan={1}
      isLockedByActiveExam={false}
      teacherMode
      onSuccessCommit={onSuccessCommit}
    />
  );
  return { onSuccessCommit, onOpenChange };
}

async function upload(file: File) {
  const input = screen.getByLabelText(/Pilih berkas soal/i) as HTMLInputElement;
  fireEvent.change(input, { target: { files: [file] } });
  await screen.findByRole('group', { name: 'Ringkasan hasil impor' }, { timeout: 15_000 });
}

afterEach(() => {
  bulkImport.mockReset();
  vi.restoreAllMocks();
});

describe('SL6 Smart Import review & repair workspace (UI)', () => {
  it('shows totals, Semua / Siap / Perlu Perbaikan filters and the exact field to repair', async () => {
    renderDialog();
    await upload(await docx(PROBLEM_DOC));
    const summary = screen.getByRole('group', { name: 'Ringkasan hasil impor' });
    expect(within(summary).getByText('Total soal').nextSibling?.textContent).toBe('3');
    expect(within(summary).getByText('Siap').nextSibling?.textContent).toBe('2');
    expect(within(summary).getByText('Perlu perbaikan').nextSibling?.textContent).toBe('1');
    // Opens on the "Perlu Perbaikan" filter when something needs repair.
    expect(screen.getByRole('button', { name: /Perlu Perbaikan \(1\)/ })).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByText(/Opsi B: Penanda jawaban opsi B belum diisi/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /Semua \(3\)/ }));
    expect(screen.getAllByRole('row').length).toBeGreaterThanOrEqual(4);
    fireEvent.click(screen.getByRole('button', { name: /Siap \(2\)/ }));
    expect(screen.queryByText(/Soal kunci belum lengkap/)).not.toBeInTheDocument();
  });

  it('blocks saving while a selected question needs repair, and "Pilih yang siap saja" saves the ready ones without losing the rest', async () => {
    bulkImport.mockResolvedValue({ inserted: 2, updated: 0, deleted: 0 });
    const { onSuccessCommit } = renderDialog();
    await upload(await docx(PROBLEM_DOC));
    expect(screen.getByRole('button', { name: /1 soal terpilih perlu perbaikan/ })).toBeDisabled();
    fireEvent.click(screen.getByRole('button', { name: 'Pilih yang siap saja' }));
    const save = screen.getByRole('button', { name: /Simpan 2 soal siap/ });
    expect(save).toBeEnabled();
    fireEvent.click(save);
    // Cancel in the confirmation sends nothing.
    fireEvent.click(screen.getByRole('button', { name: 'Batal / Periksa Kembali' }));
    expect(bulkImport).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: /Simpan 2 soal siap/ }));
    fireEvent.click(screen.getByRole('button', { name: 'Ya, simpan soal' }));
    await waitFor(() => expect(bulkImport).toHaveBeenCalledTimes(1));
    const payload = bulkImport.mock.calls[0]![1] as { rows: Array<{ id_soal: string; kunci_jawaban: string }>; paketId: string };
    expect(payload.paketId).toBe('EKO-10');
    expect(payload.rows.map((r) => r.id_soal)).toEqual(['Q01', 'Q03']);
    await waitFor(() => expect(onSuccessCommit).toHaveBeenCalled());
    expect(await screen.findByText(/2 soal tersimpan ke paket\. 1 soal lain tetap di draf/)).toBeInTheDocument();
    expect(screen.getByText(/Soal kunci belum lengkap/)).toBeInTheDocument();
    // Duplicate-import memory records the file fingerprint for this package.
    expect(findPreviousImport('EKO-10', expect.any(String) as unknown as string)).toBeDefined();
  });

  it('repairs a question in place: confirming the key makes it ready and the student preview shows options without the key', async () => {
    renderDialog();
    await upload(await docx(PROBLEM_DOC));
    fireEvent.click(screen.getByRole('button', { name: /Perbaiki/ }));
    const panel = screen.getByText(/Perbaiki Soal 2/).closest('div')!.parentElement!;
    expect(within(panel).getByRole('region', { name: 'Pratinjau tampilan siswa' })).toBeInTheDocument();
    // The key computed from the markers is already A; the teacher confirms it explicitly (a missing marker never becomes 0 silently).
    expect((within(panel).getByLabelText('Kunci jawaban') as HTMLInputElement).value).toBe('A');
    fireEvent.click(within(panel).getByRole('button', { name: 'Kunci sudah benar' }));
    await waitFor(() => expect(screen.getByRole('button', { name: /Perlu Perbaikan \(0\)/ })).toBeInTheDocument());
    expect(within(screen.getByRole('region', { name: 'Pratinjau tampilan siswa' })).queryByText(/Kunci jawaban:/)).not.toBeInTheDocument();
  });
});

describe('SL6 Smart Import repair operations (pure)', () => {
  const baseRow = (): SmartImportCandidateRow => ({
    rowKey: 'r1',
    sourceRowNumber: 2,
    id_soal: 'Q01',
    urutan: 1,
    jenis_soal: 'PG',
    pertanyaan_html: '<p>Soal</p>',
    opsi_a: 'a',
    opsi_b: 'b',
    opsi_c: ' [GAMBAR TIDAK TERBACA: gambar #3] ',
    opsi_d: '',
    opsi_e: '',
    kunci_jawaban: 'A',
    poin: 1,
    status: 'AKTIF',
    includeInCommit: true,
    detectedMedia: [],
    mediaAssets: [],
    mathCount: 0,
    hasRtl: false,
    hasJavanese: false,
    isDuplicateInFile: false,
    existsInTargetPackage: false,
    validationErrors: [],
    validationWarnings: [],
    rowStatus: 'VALID',
    importIssues: [],
    importOptionCount: 3,
  });
  const asset = (id: string): SmartImportMediaAsset => ({
    id,
    placement: 'OPSI_C',
    fileName: 'x.png',
    mimeType: 'image/png',
    bytes: new Uint8Array([1]),
    width: 10,
    height: 10,
    sizeBytes: 1,
    sha256Hex: 'a'.repeat(64),
    altText: 'Opsi C',
    budgetCheck: 'OK',
  });

  it('replacing an unreadable option image clears only that issue, keeps other content, and replacing again keeps one image', () => {
    const before = recomputeSmartImportRows([baseRow()], [])[0]!;
    expect(before.repairIssues?.map((i) => [i.code, i.field])).toEqual([['IMAGE_UNREADABLE', 'OPSI_C']]);
    const once = attachImageToField(before, 'OPSI_C', asset('rep_1'));
    const after = recomputeSmartImportRows([once], [])[0]!;
    expect(after.repairIssues).toEqual([]);
    expect(after.readiness).toBe('READY');
    expect(after.opsi_a).toBe('a');
    const twice = attachImageToField(after, 'OPSI_C', asset('rep_2'));
    expect(twice.mediaAssets.map((a) => a.id)).toEqual(['rep_2']);
    const removed = recomputeSmartImportRows([removeImageFromField(twice, 'OPSI_C', 'rep_2')], [])[0]!;
    expect(removed.mediaAssets).toEqual([]);
    expect(removed.repairIssues?.map((i) => i.code)).toContain('OPTION_EMPTY');
  });

  it('flags images needing the exceptional budget until a justification is given', () => {
    const row = { ...baseRow(), opsi_c: '<img data-mas-import-media-id="big_1" alt="x" />', mediaAssets: [{ ...asset('big_1'), budgetCheck: 'EXCEPTIONAL_NEEDED' as const }] };
    const flagged = recomputeSmartImportRows([row], [])[0]!;
    expect(flagged.repairIssues?.map((i) => i.code)).toEqual(['MEDIA_NEEDS_EXCEPTIONAL_REASON']);
    const justified = recomputeSmartImportRows([{ ...row, mediaAssets: [{ ...row.mediaAssets[0]!, exceptionalReason: 'Peta detail harus terbaca' }] }], [])[0]!;
    expect(justified.readiness).toBe('READY');
  });

  it('scopes drafts to the signed-in account and remembers committed file fingerprints per package', () => {
    expect(ownerIdFromAccessToken('h.eyJzdWIiOiJndXJ1LTEifQ.s')).toBe('guru-1');
    expect(ownerIdFromAccessToken('rusak')).toBe('anonim');
    recordImportCommit({ paketId: 'P1', fileSha256: 'abc', committedAt: 1, committedCount: 3 });
    expect(findPreviousImport('P1', 'abc')).toMatchObject({ committedCount: 3 });
    expect(findPreviousImport('P2', 'abc')).toBeNull();
  });
});
