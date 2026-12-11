import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { LiveCorrectionPanel } from '@/components/lcr/LiveCorrectionPanel';
import type { LcrDataSource } from '@/components/lcr/lcrModel';
import { __resetAcxStateForTests } from '@/lib/acx/acxClient';
import { __resetStaffRevisionsForTests } from '@/lib/sl5/revisionNoticeDelivery';

/**
 * SL6 closure — Koreksi Langsung image management (ADMIN/GURU): picker/drop/paste input, automatic optimisation,
 * exceptional-media reason, upload confirmation, failure feedback, and preservation of the previous images and of the
 * unsaved question text. The transport is a boundary mock of the school-local server (jsdom: no canvas; the server's
 * own 300/500 KiB enforcement is covered by apps/server/test/sl6-media-budget.unit.test.ts).
 */

const TOKEN = 'jwt-staff-image';
const HASH_A = 'a'.repeat(64);
const KEY_OLD = 'packages/MTK-10/SOAL-001/aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee-old-full.png';
const KEY_NEW = 'packages/MTK-10/SOAL-001/11111111-2222-4333-8444-555555555555-lcr-full.png';

const dataSource: LcrDataSource = {
  listPackages: async () => [
    { paket_id: 'MTK-10', nama_paket: 'Matematika X', mapel: 'MATEMATIKA', status: 'AKTIF', show_score_after_submit: false, active_attempt_count: 12, total_question_count: 1 },
  ],
  listQuestions: async () => [{ id_soal: 'SOAL-001', urutan: 1, jenis_soal: 'PG', status: 'AKTIF', snippet: 'Gambar grafik' }],
};

const OLD_IMG = `<img data-mas-media-key="${KEY_OLD}" data-mas-media-thumb="${KEY_OLD}" data-mas-media-mobile="${KEY_OLD}" data-mas-media-full="${KEY_OLD}" data-mas-media-w="64" data-mas-media-h="64" alt="Gambar soal">`;

function questionState() {
  return {
    ok: true,
    paket_id: 'MTK-10',
    id_soal: 'SOAL-001',
    subject_mapel: 'MATEMATIKA',
    jenis_soal: 'PG',
    content: {
      jenis_soal: 'PG',
      pertanyaan_html: `<p>Perhatikan grafik berikut.</p>${OLD_IMG}`,
      opsi_a: '1',
      opsi_b: '2',
      opsi_c: '3',
      opsi_d: '4',
      opsi_e: '',
      kunci_jawaban: 'A',
      media_keys: [KEY_OLD],
      poin: 1,
      status: 'AKTIF',
    },
    content_sha256: HASH_A,
    revision_no: 0,
    exam_active: true,
    in_progress_attempts: 3,
    finalized_attempts: 0,
  };
}

function u32(n: number): number[] {
  return [(n >>> 24) & 255, (n >>> 16) & 255, (n >>> 8) & 255, n & 255];
}
function chunk(type: string, data: number[]): number[] {
  return [...u32(data.length), ...Array.from(type, (c) => c.charCodeAt(0)), ...data, 0, 0, 0, 0];
}
/** Synthetic PNG (no school content): incompressible IDAT filler so the byte size is controlled. */
function syntheticPng(idatBytes: number): Uint8Array {
  const filler = Array.from({ length: idatBytes }, (_, i) => (i * 2654435761) & 255);
  return Uint8Array.from([
    0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
    ...chunk('IHDR', [...u32(64), ...u32(64), 8, 2, 0, 0, 0]),
    ...chunk('IDAT', filler),
    ...chunk('IEND', []),
  ]);
}

type Call = { url: string; method: string; headers: Record<string, string>; body: Record<string, unknown> | undefined };
function installServer(uploadReply: (call: Call, n: number) => Response) {
  const calls: Call[] = [];
  const fetchMock = vi.fn(async (input: RequestInfo | URL, init: RequestInit = {}) => {
    const url = String(input);
    const method = String(init.method ?? 'GET').toUpperCase();
    const call: Call = {
      url,
      method,
      headers: { ...((init.headers ?? {}) as Record<string, string>) },
      body: typeof init.body === 'string' && init.body ? (JSON.parse(init.body) as Record<string, unknown>) : undefined,
    };
    calls.push(call);
    if (method === 'GET' && url.includes('/api/lcr/questions/state')) {
      return new Response(JSON.stringify(questionState()), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }
    if (method === 'POST' && url.includes('/functions/exam-media-guard')) {
      return uploadReply(call, calls.filter((c) => c.method === 'POST' && c.url.includes('exam-media-guard')).length);
    }
    if (method === 'GET' && url.includes('/functions/exam-media-guard')) {
      return new Response('', { status: 404 }); // image previews are not under test here
    }
    return new Response(JSON.stringify({ code: 'UNEXPECTED_TEST_CALL', message: `${method} ${url}` }), { status: 500 });
  });
  vi.stubGlobal('fetch', fetchMock);
  return { calls, uploads: () => calls.filter((c) => c.method === 'POST' && c.url.includes('exam-media-guard')) };
}

const okUpload = () =>
  new Response(JSON.stringify({ key: KEY_NEW, mime_type: 'image/png', size_bytes: 1000, sha256_hex: 'c'.repeat(64) }), {
    status: 200,
    headers: { 'Content-Type': 'application/json' },
  });

async function openQuestion() {
  render(<LiveCorrectionPanel accessToken={TOKEN} role="GURU" assignedMapel={['MATEMATIKA']} dataSource={dataSource} />);
  const paket = await screen.findByLabelText('Paket Soal');
  await waitFor(() => expect(within(paket).getByRole('option', { name: /MTK-10/ })).toBeInTheDocument());
  fireEvent.change(paket, { target: { value: 'MTK-10' } });
  const soal = await screen.findByLabelText('Soal');
  await waitFor(() => expect(within(soal).getByRole('option', { name: /SOAL-001/ })).toBeInTheDocument());
  fireEvent.change(soal, { target: { value: 'SOAL-001' } });
  return (await screen.findByLabelText(/Teks Soal/)) as HTMLTextAreaElement;
}

function pickImage(bytes: Uint8Array, name = 'grafik.png') {
  const input = document.querySelector('input[type="file"][accept="image/png,image/jpeg,image/webp"]') as HTMLInputElement;
  expect(input).not.toBeNull();
  const file = new File([bytes as unknown as BlobPart], name, { type: 'image/png' });
  fireEvent.change(input, { target: { files: [file] } });
}

function openDialog(): HTMLElement {
  const dlg = document.querySelector('dialog[open]');
  if (!dlg) throw new Error('Expected an open confirmation dialog');
  return dlg as HTMLElement;
}

describe('SL6 closure — Koreksi Langsung image management', () => {
  beforeEach(() => {
    window.sessionStorage.clear();
    window.localStorage.clear();
    __resetAcxStateForTests();
    __resetStaffRevisionsForTests();
  });
  afterEach(() => {
    __resetAcxStateForTests();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('offers file picker, drag-and-drop and paste on one drop zone, in simple Indonesian', async () => {
    installServer(okUpload);
    await openQuestion();
    expect(screen.getByRole('group', { name: /Tambah gambar ke teks soal: pilih, seret, atau tempel gambar/ })).toBeInTheDocument();
    expect(screen.getByText('Tambah gambar')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Tempel/ })).toBeInTheDocument();
    expect(screen.getByText(/Pilih berkas, seret ke kotak, atau tempel \(Ctrl\+V\)/)).toBeInTheDocument();
  });

  it('standard image: confirm shows the optimised size, uploads inside a confirmed ACX scope, ADDS the image and keeps unsaved text and the old image', async () => {
    const server = installServer(okUpload);
    const stem = await openQuestion();
    fireEvent.change(stem, { target: { value: `${stem.value}\n<p>Catatan guru yang belum disimpan.</p>` } });

    pickImage(syntheticPng(2_000));
    await waitFor(() => expect(openDialog().textContent).toContain('Unggah Gambar untuk Koreksi'));
    const dlg = openDialog();
    expect(dlg.textContent).toMatch(/Ukuran setelah dioptimalkan: \d+ KiB \(batas biasa 300 KiB\)/);
    expect(within(dlg).queryByLabelText(/Alasan gambar perlu detail/)).toBeNull();
    expect(server.uploads()).toHaveLength(0); // nothing is uploaded before the explicit confirmation

    fireEvent.click(within(dlg).getByRole('button', { name: 'Ya, Unggah Gambar' }));
    await waitFor(() => expect(server.uploads().length).toBeGreaterThanOrEqual(1));
    const first = server.uploads()[0]!;
    expect(first.headers['X-Action-Confirmed']).toBe('true');
    expect(first.headers['Idempotency-Key']).toBeTruthy();
    expect(first.headers.Authorization).toBe(`Bearer ${TOKEN}`);
    expect(first.body?.media_budget).toBeUndefined(); // STANDARD budget
    expect(first.body?.exceptional_reason).toBeUndefined();
    await waitFor(() => expect((screen.getByLabelText(/Teks Soal/) as HTMLTextAreaElement).value).toContain(KEY_NEW));
    const after = (screen.getByLabelText(/Teks Soal/) as HTMLTextAreaElement).value;
    expect(after).toContain('Catatan guru yang belum disimpan.'); // unsaved text preserved
    expect(after).toContain(KEY_OLD); // previous valid image preserved
    expect(screen.getByText(/Gambar 1 — /)).toBeInTheDocument();
    expect(screen.getByText(/Gambar 2 — /)).toBeInTheDocument();
  });

  it('exceptional image (> 300 KiB after optimisation): reason is mandatory (10–300 chars), then sent as EXCEPTIONAL', async () => {
    const server = installServer(okUpload);
    await openQuestion();
    pickImage(syntheticPng(350 * 1024), 'peta-detail.png');
    await waitFor(() => expect(openDialog().textContent).toContain('Gambar ini perlu ukuran lebih besar agar tetap terbaca'));
    const dlg = openDialog();
    const confirm = within(dlg).getByRole('button', { name: 'Ya, Unggah Gambar' });
    expect(confirm).toBeDisabled();
    const reason = within(dlg).getByLabelText(/Alasan gambar perlu detail/);
    fireEvent.change(reason, { target: { value: 'terlalu pendek' } });
    expect(confirm).not.toBeDisabled();
    fireEvent.change(reason, { target: { value: 'kecil' } });
    expect(confirm).toBeDisabled();
    expect(within(dlg).getByText(/minimal 10/)).toBeInTheDocument();
    fireEvent.change(reason, { target: { value: 'Peta dengan label kecil yang harus terbaca siswa.' } });
    expect(confirm).not.toBeDisabled();

    fireEvent.click(confirm);
    await waitFor(() => expect(server.uploads().length).toBeGreaterThanOrEqual(1));
    const body = server.uploads()[0]!.body!;
    expect(body.media_budget).toBe('EXCEPTIONAL');
    expect(body.exceptional_reason).toBe('Peta dengan label kecil yang harus terbaca siswa.');
    expect(server.uploads()[0]!.headers['X-Action-Confirmed']).toBe('true');
  });

  it('an image above the absolute 500 KiB limit is rejected locally with clear feedback and nothing is uploaded', async () => {
    const server = installServer(okUpload);
    const stem = await openQuestion();
    const before = stem.value;
    pickImage(syntheticPng(520 * 1024), 'terlalu-besar.png');
    await screen.findByRole('alert');
    expect(screen.getByRole('alert').textContent).toMatch(/500 KiB|batas|ukuran/i);
    expect(screen.getByRole('alert').textContent).toContain('Gambar sebelumnya tetap dipakai');
    expect(document.querySelector('dialog[open]')).toBeNull();
    expect(server.uploads()).toHaveLength(0);
    expect((screen.getByLabelText(/Teks Soal/) as HTMLTextAreaElement).value).toBe(before);
  });

  it('Cancel in the upload confirmation uploads nothing', async () => {
    const server = installServer(okUpload);
    await openQuestion();
    pickImage(syntheticPng(2_000));
    await waitFor(() => expect(openDialog().textContent).toContain('Unggah Gambar untuk Koreksi'));
    fireEvent.click(within(openDialog()).getByRole('button', { name: /Batal/ }));
    await waitFor(() => expect(document.querySelector('dialog[open]')).toBeNull());
    expect(server.uploads()).toHaveLength(0);
  });

  it('a failed upload shows feedback, keeps the previous image and the unsaved text, and adds no broken image', async () => {
    const server = installServer(() => new Response(JSON.stringify({ code: 'MEDIA_BUDGET_EXCEEDED', message: 'Gambar melebihi batas biasa.' }), { status: 413, headers: { 'Content-Type': 'application/json' } }));
    const stem = await openQuestion();
    fireEvent.change(stem, { target: { value: `${stem.value}\n<p>Teks sementara.</p>` } });
    pickImage(syntheticPng(2_000));
    await waitFor(() => expect(openDialog().textContent).toContain('Unggah Gambar untuk Koreksi'));
    fireEvent.click(within(openDialog()).getByRole('button', { name: 'Ya, Unggah Gambar' }));
    await waitFor(() => expect(server.uploads().length).toBeGreaterThanOrEqual(1));
    await screen.findByText(/Gambar sebelumnya dan isi soal yang belum disimpan tidak berubah/);
    const value = (screen.getByLabelText(/Teks Soal/) as HTMLTextAreaElement).value;
    expect(value).toContain(KEY_OLD);
    expect(value).not.toContain(KEY_NEW);
    expect(value).toContain('Teks sementara.');
    expect(screen.queryByText(/Gambar 2 — /)).toBeNull();
  });
});
