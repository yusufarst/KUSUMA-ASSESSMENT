import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { AppProviders, AppRoutes } from '@/App';
import { LiveCorrectionPanel } from '@/components/lcr/LiveCorrectionPanel';
import { ReassessmentPanel } from '@/components/lcr/ReassessmentPanel';
import type { LcrDataSource, LcrPackageOption, LcrQuestionOption } from '@/components/lcr/lcrModel';
import { __resetAcxStateForTests } from '@/lib/acx/acxClient';
import type { AuthSession } from '@/types/domain';

// ---------------------------------------------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------------------------------------------
const TOKEN = 'jwt-staff-token';
const HASH_A = 'a'.repeat(64);
const HASH_B = 'b'.repeat(64);
const PREVIEW_SHA = 'd'.repeat(64);
const BONUS_SHA = 'e'.repeat(64);
const REVISION_ID = '11111111-2222-4333-8444-555555555555';
const RUN_ID = '99999999-8888-4777-8666-555555555555';
const RESULT_1 = 'aaaaaaaa-0000-4000-8000-000000000001';
const RESULT_2 = 'aaaaaaaa-0000-4000-8000-000000000002';
const RESULT_3 = 'aaaaaaaa-0000-4000-8000-000000000003';

const PACKAGES: LcrPackageOption[] = [
  { paket_id: 'MTK-10', nama_paket: 'Matematika X', mapel: 'MATEMATIKA', status: 'AKTIF', show_score_after_submit: false, active_attempt_count: 12, total_question_count: 2 },
  { paket_id: 'FIS-10', nama_paket: 'Fisika X', mapel: 'FISIKA', status: 'AKTIF', show_score_after_submit: false, active_attempt_count: 0, total_question_count: 1 },
  { paket_id: 'BIO-11', nama_paket: 'Biologi XI', mapel: 'Biologi', status: 'AKTIF', show_score_after_submit: false, active_attempt_count: 0, total_question_count: 1 },
];

const QUESTIONS: LcrQuestionOption[] = [
  { id_soal: 'SOAL-001', urutan: 1, jenis_soal: 'PG', status: 'AKTIF', snippet: 'Berapakah 2 + 2?' },
  { id_soal: 'SOAL-002', urutan: 2, jenis_soal: 'PG', status: 'AKTIF', snippet: 'Berapakah 3 + 3?' },
];

function makeDataSource(): LcrDataSource {
  return {
    listPackages: vi.fn(async () => PACKAGES),
    listQuestions: vi.fn(async () => QUESTIONS),
  };
}

function questionState(hash = HASH_A, kunci = 'A') {
  return {
    ok: true,
    paket_id: 'MTK-10',
    id_soal: 'SOAL-001',
    subject_mapel: 'MATEMATIKA',
    jenis_soal: 'PG',
    content: {
      jenis_soal: 'PG',
      pertanyaan_html: '<p>Berapakah 2 + 2?</p>',
      opsi_a: '3',
      opsi_b: '4',
      opsi_c: '5',
      opsi_d: '6',
      opsi_e: '',
      kunci_jawaban: kunci,
      media_keys: [],
      poin: 1,
      status: 'AKTIF',
    },
    content_sha256: hash,
    revision_no: hash === HASH_A ? 0 : 1,
    exam_active: true,
    in_progress_attempts: 12,
    finalized_attempts: 30,
  };
}

const LCR_PREVIEW = {
  ok: true,
  estimate: true,
  paket_id: 'MTK-10',
  id_soal: 'SOAL-001',
  subject_mapel: 'MATEMATIKA',
  change_kind: 'ANSWER_KEY_ONLY',
  visible_parts_changed: [],
  option_changes: { A: 'UNCHANGED', B: 'UNCHANGED', C: 'UNCHANGED', D: 'UNCHANGED', E: 'UNCHANGED' },
  answer_key_changed: true,
  exam_active: true,
  estimated_in_progress_attempts: 12,
  estimated_finalized_attempts: 30,
  estimated_rooms: 2,
  estimated_student_notices: 12,
  student_notice_title: 'Pembaruan soal',
  student_notice_template: 'Terdapat pembaruan pada soal nomor {display_number}. Jawaban Anda tetap tersimpan.',
  estimated_in_progress_answers_to_review: 0,
  estimated_finalized_answers_to_review: 0,
  estimated_finalized_answers_affected_by_key_change: 27,
  answers_preserved: true,
  results_modified: false,
};

function scoringContext() {
  return {
    package: { paket_id: 'MTK-10', nama_paket: 'Matematika X', mapel: 'MATEMATIKA', show_score_after_submit: false },
    sessions: ['Sesi1'],
    latest_revisions: [],
    active_bonus: [],
    in_progress_attempts: 0,
    grading_note: 'Peserta yang masih mengerjakan dinilai otomatis saat selesai.',
  };
}

const REASSESSMENT_PREVIEW = {
  ok: true,
  paket_id: 'MTK-10',
  state_sha256: 'f'.repeat(64),
  fingerprint_sha256: '0'.repeat(64),
  scope: 'RESCORE_CURRENT_STATE',
  preview_sha256: PREVIEW_SHA,
  read_only: true,
  results_modified: false,
  ...scoringContext(),
  rows: [
    {
      result_id: RESULT_1, attempt_id: 'att-1', id_siswa: 'SIS-1', nama: 'Ani', kelas: 'X-1', sesi_id: 'Sesi1', ruang_id: 'R1',
      result_status: 'FINAL', classification: 'CHANGED', direction: 'INCREASED', executable: true, score_version: 1,
      previous: { nilai: 70, jumlah_benar: 7, jumlah_salah: 3, tidak_dijawab: 0 },
      proposed: { nilai: 80, jumlah_benar: 8, jumlah_salah: 2, tidak_dijawab: 0, earned_points: 8, total_points: 10 },
      nilai_delta: 10, bonus_question_ids: [],
      items_changed_vs_original: [{ id_soal: 'SOAL-001', original_status: 'SALAH', proposed_status: 'BENAR', original_points: 0, proposed_points: 1, bonus: false }],
    },
    {
      result_id: RESULT_2, attempt_id: 'att-2', id_siswa: 'SIS-2', nama: 'Budi', kelas: 'X-1', sesi_id: 'Sesi1', ruang_id: 'R1',
      result_status: 'FINAL', classification: 'CHANGED', direction: 'DECREASED', executable: true, score_version: 1,
      previous: { nilai: 90, jumlah_benar: 9, jumlah_salah: 1, tidak_dijawab: 0 },
      proposed: { nilai: 85, jumlah_benar: 8, jumlah_salah: 2, tidak_dijawab: 0, earned_points: 8.5, total_points: 10 },
      nilai_delta: -5, bonus_question_ids: [], items_changed_vs_original: [],
    },
    {
      result_id: RESULT_3, attempt_id: 'att-3', id_siswa: 'SIS-3', nama: 'Citra', kelas: 'X-2', sesi_id: 'Sesi1', ruang_id: 'R2',
      result_status: 'FINAL', classification: 'EXCLUDED_PUBLISHED_SCORE_POLICY_REQUIRED', direction: null, executable: false, score_version: 1,
      previous: { nilai: 75, jumlah_benar: 7, jumlah_salah: 3, tidak_dijawab: 0 },
      proposed: null, nilai_delta: null, bonus_question_ids: [], items_changed_vs_original: [],
    },
  ],
  summary: {
    finalized_results: 3, executable_changes: 2, increased: 1, decreased: 1, unchanged: 0, changed_counts_only: 0,
    ambiguous: 0, excluded_published_score_policy_required: 1, excluded_no_item_evidence: 0, excluded_baseline_mismatch: 0,
  },
};

const BONUS_PREVIEW = {
  ...REASSESSMENT_PREVIEW,
  scope: 'BONUS_GRANT:q1,q2',
  preview_sha256: BONUS_SHA,
  action: 'GRANT',
  id_soal: ['SOAL-001', 'SOAL-002'],
  question_ids: ['q1', 'q2'],
  bonus_policy: 'FULL_ITEM_CREDIT_ALL_ASSIGNED',
  bonus_policy_note: 'Default teknis: seluruh peserta yang mendapat soal tersebut menerima poin penuh butir.',
  rows: [
    {
      ...REASSESSMENT_PREVIEW.rows[0],
      previous: { nilai: 60, jumlah_benar: 6, jumlah_salah: 4, tidak_dijawab: 0 },
      proposed: { nilai: 70, jumlah_benar: 6, jumlah_salah: 4, tidak_dijawab: 0, earned_points: 7, total_points: 10 },
      nilai_delta: 10,
    },
  ],
  summary: { ...REASSESSMENT_PREVIEW.summary, finalized_results: 1, executable_changes: 1, increased: 1, decreased: 0, excluded_published_score_policy_required: 0 },
};

function runSummary(overrides: Record<string, unknown> = {}) {
  return {
    ok: true,
    run_id: RUN_ID,
    paket_id: 'MTK-10',
    subject_mapel: 'MATEMATIKA',
    run_kind: 'RESCORE_CURRENT_STATE',
    status: 'PARTIAL',
    preview_sha256: PREVIEW_SHA,
    total_items: 300,
    applied_items: 200,
    stale_items: 0,
    pending_items: 100,
    idempotent_replay: false,
    answers_preserved: true,
    previous_scores_preserved: true,
    ...overrides,
  };
}

// ---------------------------------------------------------------------------------------------------------------
// fetch boundary
// ---------------------------------------------------------------------------------------------------------------
interface RecordedCall {
  url: string;
  method: string;
  headers: Record<string, string>;
  body: unknown;
}

interface Route {
  method: string;
  match: string;
  reply: (call: RecordedCall) => Response;
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
}

function installFetch(routes: Route[]) {
  const calls: RecordedCall[] = [];
  const fetchMock = vi.fn(async (input: RequestInfo | URL, init: RequestInit = {}) => {
    const url = String(input);
    const method = String(init.method ?? 'GET').toUpperCase();
    const headers = { ...((init.headers ?? {}) as Record<string, string>) };
    const body = typeof init.body === 'string' && init.body ? JSON.parse(init.body) : undefined;
    const call: RecordedCall = { url, method, headers, body };
    calls.push(call);
    const route = routes.find((r) => r.method === method && url.includes(r.match));
    if (!route) return json({ code: 'UNEXPECTED_TEST_CALL', message: `${method} ${url}` }, 500);
    return route.reply(call);
  });
  vi.stubGlobal('fetch', fetchMock);
  return {
    calls,
    to: (method: string, match: string) => calls.filter((c) => c.method === method && c.url.includes(match)),
  };
}

function openDialog(): HTMLElement {
  const dlg = document.querySelector('dialog[open]');
  if (!dlg) throw new Error('Expected an open confirmation dialog');
  return dlg as HTMLElement;
}

async function selectPackageAndQuestion() {
  const paket = await screen.findByLabelText('Paket Soal');
  await waitFor(() => expect(within(paket).getByRole('option', { name: /MTK-10/ })).toBeInTheDocument());
  fireEvent.change(paket, { target: { value: 'MTK-10' } });
  const soal = await screen.findByLabelText('Soal');
  await waitFor(() => expect(within(soal).getByRole('option', { name: /SOAL-001/ })).toBeInTheDocument());
  fireEvent.change(soal, { target: { value: 'SOAL-001' } });
  await screen.findByLabelText('Kunci B');
}

async function fillKeyChangeAndPreview() {
  await selectPackageAndQuestion();
  fireEvent.click(screen.getByLabelText('Kunci B'));
  fireEvent.change(screen.getByLabelText(/Alasan Koreksi/), { target: { value: 'Kunci salah ketik' } });
  fireEvent.click(screen.getByRole('button', { name: 'Pratinjau Dampak' }));
  await screen.findByRole('heading', { name: 'Pratinjau Dampak Koreksi' });
}

function renderLcr(role: 'ADMIN' | 'GURU' = 'GURU', assignedMapel: string[] = ['MATEMATIKA']) {
  const dataSource = makeDataSource();
  render(<LiveCorrectionPanel accessToken={TOKEN} role={role} assignedMapel={assignedMapel} dataSource={dataSource} />);
  return dataSource;
}

function renderScoring(role: 'ADMIN' | 'GURU' = 'GURU', assignedMapel: string[] = ['MATEMATIKA']) {
  const dataSource = makeDataSource();
  render(<ReassessmentPanel accessToken={TOKEN} role={role} assignedMapel={assignedMapel} dataSource={dataSource} />);
  return dataSource;
}

async function selectScoringPackage() {
  const paket = await screen.findByLabelText('Paket Soal');
  await waitFor(() => expect(within(paket).getByRole('option', { name: /MTK-10/ })).toBeInTheDocument());
  fireEvent.change(paket, { target: { value: 'MTK-10' } });
}

describe('SL6 — Koreksi Langsung (LCR), Penilaian Ulang & Soal Bonus', () => {
  beforeEach(() => {
    window.sessionStorage.clear();
    window.localStorage.clear();
    __resetAcxStateForTests();
  });

  afterEach(() => {
    __resetAcxStateForTests();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('GURU only sees officially assigned subjects (wildcard "*" never grants scope); ADMIN sees all subjects', async () => {
    installFetch([]);
    renderLcr('GURU', ['MATEMATIKA', '*']);
    const subject = await screen.findByLabelText('Mata Pelajaran');
    await waitFor(() => expect(within(subject).getAllByRole('option')).toHaveLength(1));
    expect(within(subject).getByRole('option', { name: 'MATEMATIKA' })).toBeInTheDocument();
    expect(within(subject).queryByRole('option', { name: 'FISIKA' })).toBeNull();
    expect(within(subject).queryByRole('option', { name: 'Biologi' })).toBeNull();
    const paket = screen.getByLabelText('Paket Soal');
    expect(within(paket).queryByRole('option', { name: /FIS-10/ })).toBeNull();
  });

  it('ADMIN scope lists every subject in the catalog', async () => {
    installFetch([]);
    renderScoring('ADMIN', []);
    const subject = await screen.findByLabelText('Mata Pelajaran');
    await waitFor(() => expect(within(subject).getAllByRole('option')).toHaveLength(3));
    expect(screen.getByText(/semua mata pelajaran \(Admin\)/i)).toBeInTheDocument();
  });

  it('GURU without any official subject gets an explanation instead of a picker list', async () => {
    installFetch([]);
    renderLcr('GURU', ['*']);
    expect(await screen.findByText(/Belum ada paket soal pada mata pelajaran yang ditugaskan resmi/i)).toBeInTheDocument();
  });

  it('preview → confirm sends the previewed expected_content_sha256 with X-Action-Confirmed + Idempotency-Key', async () => {
    let stateCalls = 0;
    const net = installFetch([
      {
        method: 'GET',
        match: '/api/lcr/questions/state',
        reply: () => {
          stateCalls += 1;
          return json(stateCalls === 1 ? questionState(HASH_A, 'A') : questionState(HASH_B, 'B'));
        },
      },
      { method: 'POST', match: '/api/lcr/questions/preview', reply: () => json(LCR_PREVIEW) },
      {
        method: 'POST',
        match: '/api/lcr/questions/revise',
        reply: () =>
          json({
            ok: true,
            no_change: false,
            revision_id: REVISION_ID,
            revision_no: 1,
            paket_id: 'MTK-10',
            id_soal: 'SOAL-001',
            change_kind: 'ANSWER_KEY_ONLY',
            answer_key_changed: true,
            student_notices_created: 12,
            answers_flagged_for_review: 0,
            reassessment_status: 'REVIEWED_REASSESSMENT_AVAILABLE',
            answers_preserved: true,
            results_modified: false,
            timers_modified: false,
          }),
      },
      {
        method: 'GET',
        match: `/api/lcr/revisions/${REVISION_ID}/delivery`,
        reply: () =>
          json({
            ok: true,
            revision_id: REVISION_ID,
            paket_id: 'MTK-10',
            id_soal: 'SOAL-001',
            revision_no: 1,
            scope: 'SUBJECT_OR_ADMIN',
            change_kind: 'ANSWER_KEY_ONLY',
            totals: { notices: 12, retrieved_by_client: 10, acknowledged_by_student: 7, dismissed_by_student: 2, unresolved: 3, pending_acknowledgement: 5 },
            rows: [],
          }),
      },
    ]);
    renderLcr();
    await fillKeyChangeAndPreview();

    // Preview is read-only and carries no ACX headers; reason is not part of the preview body.
    const [previewCall] = net.to('POST', '/api/lcr/questions/preview');
    expect(previewCall!.body).toEqual({
      paket_id: 'MTK-10',
      id_soal: 'SOAL-001',
      expected_content_sha256: HASH_A,
      changes: { kunci_jawaban: 'B' },
    });
    expect(previewCall!.headers['X-Action-Confirmed']).toBeUndefined();
    const previewCard = screen.getByRole('region', { name: 'Pratinjau dampak koreksi' });
    expect(within(previewCard).getByText(/Perbaikan kunci jawaban saja/)).toBeInTheDocument();
    expect(within(previewCard).getByText(/27 jawaban/)).toBeInTheDocument();
    expect(within(previewCard).getByText(/Kunci salah ketik/)).toBeInTheDocument();
    expect(net.to('POST', '/api/lcr/questions/revise')).toHaveLength(0);

    fireEvent.click(screen.getByRole('button', { name: 'Terapkan Koreksi' }));
    const dialog = openDialog();
    expect(within(dialog).getByText(/Jawaban siswa tetap tersimpan/)).toBeInTheDocument();
    fireEvent.click(within(dialog).getByRole('button', { name: 'Ya, Terapkan Koreksi' }));

    await waitFor(() => expect(net.to('POST', '/api/lcr/questions/revise')).toHaveLength(1));
    const [revise] = net.to('POST', '/api/lcr/questions/revise');
    expect(revise!.body).toEqual({
      paket_id: 'MTK-10',
      id_soal: 'SOAL-001',
      expected_content_sha256: HASH_A,
      changes: { kunci_jawaban: 'B' },
      reason: 'Kunci salah ketik',
    });
    expect(revise!.headers['X-Action-Confirmed']).toBe('true');
    expect(revise!.headers['Idempotency-Key']).toMatch(/^mg6\./);

    expect(await screen.findByText(/Koreksi tersimpan sebagai revisi ke-1/)).toBeInTheDocument();
    expect(screen.getByText(/Nilai TIDAK berubah otomatis/)).toBeInTheDocument();
    // Delivery monitor (retrieved / acknowledged / dismissed) for the new revision.
    const monitor = await screen.findByRole('region', { name: /Pemantauan pemberitahuan/i });
    await waitFor(() => expect(within(monitor).getByText('Dikonfirmasi siswa')).toBeInTheDocument());
    expect(within(monitor).getByText('7')).toBeInTheDocument();
    expect(within(monitor).getByText('Ditutup siswa (X)')).toBeInTheDocument();
    // Fresh state (new content hash) was reloaded after commit.
    await waitFor(() => expect(stateCalls).toBe(2));
  });

  it('option text edits require an explicit meaning declaration and only the changed option letter is sent', async () => {
    const net = installFetch([
      { method: 'GET', match: '/api/lcr/questions/state', reply: () => json(questionState()) },
      {
        method: 'POST',
        match: '/api/lcr/questions/preview',
        reply: () => json({ ...LCR_PREVIEW, change_kind: 'VISIBLE_CONTENT', visible_parts_changed: ['PILIHAN_JAWABAN'], answer_key_changed: false, option_changes: { ...LCR_PREVIEW.option_changes, C: 'TEXT_CORRECTED_SAME_MEANING' } }),
      },
    ]);
    renderLcr();
    await selectPackageAndQuestion();
    fireEvent.change(screen.getByLabelText('Opsi C'), { target: { value: '5,0' } });
    fireEvent.change(screen.getByLabelText(/Alasan Koreksi/), { target: { value: 'Format desimal' } });
    fireEvent.click(screen.getByRole('button', { name: 'Pratinjau Dampak' }));
    expect(await screen.findByText(/Tentukan apakah perubahan Opsi C/)).toBeInTheDocument();
    expect(net.to('POST', '/api/lcr/questions/preview')).toHaveLength(0);

    fireEvent.click(screen.getByLabelText('Hanya perbaikan penulisan (makna tetap)'));
    fireEvent.click(screen.getByRole('button', { name: 'Pratinjau Dampak' }));
    await screen.findByRole('heading', { name: 'Pratinjau Dampak Koreksi' });
    expect(net.to('POST', '/api/lcr/questions/preview')[0]!.body).toEqual({
      paket_id: 'MTK-10',
      id_soal: 'SOAL-001',
      expected_content_sha256: HASH_A,
      changes: { opsi_c: '5,0' },
      option_semantics: { C: 'TEXT_CORRECTED_SAME_MEANING' },
    });
  });

  it('Cancel in the confirmation dialog sends no mutation', async () => {
    const net = installFetch([
      { method: 'GET', match: '/api/lcr/questions/state', reply: () => json(questionState()) },
      { method: 'POST', match: '/api/lcr/questions/preview', reply: () => json(LCR_PREVIEW) },
    ]);
    renderLcr();
    await fillKeyChangeAndPreview();
    fireEvent.click(screen.getByRole('button', { name: 'Terapkan Koreksi' }));
    fireEvent.click(within(openDialog()).getByRole('button', { name: 'Batal / Periksa Kembali' }));
    await waitFor(() => expect(document.querySelector('dialog[open]')).toBeNull());
    expect(net.to('POST', '/api/lcr/questions/revise')).toHaveLength(0);
    expect(net.calls.filter((c) => c.headers['X-Action-Confirmed'])).toHaveLength(0);
    // Preview stays available for review.
    expect(screen.getByRole('button', { name: 'Terapkan Koreksi' })).toBeEnabled();
  });

  it('stale preview (409 LCR_REVISION_CONFLICT) shows refresh guidance and never auto-retries', async () => {
    let stateCalls = 0;
    const net = installFetch([
      {
        method: 'GET',
        match: '/api/lcr/questions/state',
        reply: () => {
          stateCalls += 1;
          return json(questionState(stateCalls === 1 ? HASH_A : HASH_B, 'A'));
        },
      },
      { method: 'POST', match: '/api/lcr/questions/preview', reply: () => json(LCR_PREVIEW) },
      {
        method: 'POST',
        match: '/api/lcr/questions/revise',
        reply: () =>
          json(
            {
              error: 'LCR_REVISION_CONFLICT',
              code: 'LCR_REVISION_CONFLICT',
              message: 'Revisi soal ditolak server.',
              current_content_sha256: HASH_B,
            },
            409
          ),
      },
    ]);
    renderLcr();
    await fillKeyChangeAndPreview();
    fireEvent.click(screen.getByRole('button', { name: 'Terapkan Koreksi' }));
    fireEvent.click(within(openDialog()).getByRole('button', { name: 'Ya, Terapkan Koreksi' }));

    expect(await screen.findByText(/Soal ini sudah berubah sejak Anda membuka/)).toBeInTheDocument();
    expect(screen.getByText(/buat pratinjau baru/i)).toBeInTheDocument();
    // Give any (forbidden) automatic retry a chance to happen.
    await new Promise((r) => setTimeout(r, 50));
    expect(net.to('POST', '/api/lcr/questions/revise')).toHaveLength(1);
    expect(net.to('POST', '/api/lcr/questions/preview')).toHaveLength(1);
    expect(screen.queryByRole('button', { name: 'Terapkan Koreksi' })).toBeNull();

    // The user explicitly reloads; the previous draft is kept visible (not silently re-applied).
    fireEvent.click(screen.getByRole('button', { name: 'Muat Ulang Soal Terbaru' }));
    await waitFor(() => expect(stateCalls).toBe(2));
    expect(await screen.findByText(/Draf Anda sebelumnya \(belum tersimpan\)/)).toBeInTheDocument();
    expect(net.to('POST', '/api/lcr/questions/revise')).toHaveLength(1);
  });

  it('legacy backend 404 shows a neutral "belum tersedia" message (LCR and scoring)', async () => {
    installFetch([
      {
        method: 'GET',
        match: '/api/lcr/questions/state',
        reply: () => json({ message: 'Route GET:/api/lcr/questions/state not found', error: 'Not Found', statusCode: 404 }, 404),
      },
    ]);
    renderLcr();
    const paket = await screen.findByLabelText('Paket Soal');
    await waitFor(() => expect(within(paket).getByRole('option', { name: /MTK-10/ })).toBeInTheDocument());
    fireEvent.change(paket, { target: { value: 'MTK-10' } });
    const soal = await screen.findByLabelText('Soal');
    await waitFor(() => expect(within(soal).getByRole('option', { name: /SOAL-001/ })).toBeInTheDocument());
    fireEvent.change(soal, { target: { value: 'SOAL-001' } });
    const notice = await screen.findByText(/belum tersedia pada server yang sedang dipakai/i);
    const box = notice.closest('[data-error-kind]');
    expect(box).toHaveAttribute('data-error-kind', 'UNAVAILABLE');
    expect(box).toHaveAttribute('role', 'status');
    expect(screen.queryByRole('button', { name: 'Pratinjau Dampak' })).toBeNull();
  });

  it('legacy backend 404 on Simulasi Nilai is neutral too', async () => {
    installFetch([
      {
        method: 'GET',
        match: '/api/scoring/reassessment/preview',
        reply: () => json({ message: 'Route GET:/api/scoring/reassessment/preview not found', error: 'Not Found', statusCode: 404 }, 404),
      },
    ]);
    renderScoring();
    await selectScoringPackage();
    fireEvent.click(screen.getByRole('button', { name: 'Simulasi Nilai' }));
    const notice = await screen.findByText(/belum tersedia pada server yang sedang dipakai/i);
    expect(notice.closest('[data-error-kind]')).toHaveAttribute('data-error-kind', 'UNAVAILABLE');
  });

  it('reassessment shows Nilai Sebelum / Sesudah / Selisih, executes bound to preview_sha256, reports partial run and resumes', async () => {
    const net = installFetch([
      { method: 'GET', match: '/api/scoring/reassessment/preview', reply: () => json(REASSESSMENT_PREVIEW) },
      { method: 'POST', match: '/api/scoring/reassessment/execute', reply: () => json(runSummary()) },
      {
        method: 'POST',
        match: `/api/scoring/reassessment/runs/${RUN_ID}/resume`,
        reply: () => json(runSummary({ status: 'COMPLETED', applied_items: 300, pending_items: 0 })),
      },
    ]);
    renderScoring('ADMIN', []);
    const subject = await screen.findByLabelText('Mata Pelajaran');
    await waitFor(() => expect(within(subject).getAllByRole('option')).toHaveLength(3));
    fireEvent.change(subject, { target: { value: 'MATEMATIKA' } });
    await selectScoringPackage();
    fireEvent.click(screen.getByRole('button', { name: 'Simulasi Nilai' }));

    const table = await screen.findByRole('table');
    expect(within(table).getByRole('columnheader', { name: 'Nilai Sebelum' })).toBeInTheDocument();
    expect(within(table).getByRole('columnheader', { name: 'Nilai Sesudah' })).toBeInTheDocument();
    expect(within(table).getByRole('columnheader', { name: 'Selisih Nilai' })).toBeInTheDocument();
    expect(within(table).getByText('70,00')).toBeInTheDocument();
    expect(within(table).getByText('80,00')).toBeInTheDocument();
    expect(within(table).getByText('+10,00')).toBeInTheDocument();
    expect(within(table).getByText('90,00')).toBeInTheDocument();
    expect(within(table).getByText('85,00')).toBeInTheDocument();
    expect(within(table).getByText('-5,00')).toBeInTheDocument();
    // Published grades are explained, never silently modified.
    expect(screen.getByText(/tidak dinilai ulang/)).toBeInTheDocument();
    expect(net.calls.filter((c) => c.method !== 'GET')).toHaveLength(0);

    // Reason is required before confirmation.
    const confirmBtn = screen.getByRole('button', { name: 'Konfirmasi Penilaian Ulang' });
    fireEvent.click(confirmBtn);
    expect(await screen.findByText(/Alasan penilaian ulang wajib diisi/)).toBeInTheDocument();
    expect(document.querySelector('dialog[open]')).toBeNull();

    fireEvent.change(screen.getByLabelText(/Alasan Penilaian Ulang/), { target: { value: 'Kunci soal 1 dikoreksi' } });
    fireEvent.click(confirmBtn);
    fireEvent.click(within(openDialog()).getByRole('button', { name: 'Ya, Nilai Ulang Sekarang' }));

    await waitFor(() => expect(net.to('POST', '/api/scoring/reassessment/execute')).toHaveLength(1));
    const [exec] = net.to('POST', '/api/scoring/reassessment/execute');
    expect(exec!.body).toEqual({ paket_id: 'MTK-10', expected_preview_sha256: PREVIEW_SHA, reason: 'Kunci soal 1 dikoreksi' });
    expect(exec!.headers['X-Action-Confirmed']).toBe('true');
    expect(exec!.headers['Idempotency-Key']).toMatch(/^mg6\./);

    // Partial batch: processed / remaining reported truthfully, with a resume action.
    const progress = await screen.findByRole('status', { name: 'Status proses penilaian' });
    expect(within(progress).getByText(/Sebagian selesai/)).toBeInTheDocument();
    expect(within(progress).getByText('200 dari 300')).toBeInTheDocument();
    expect(within(progress).getByText(/100 masih menunggu/)).toBeInTheDocument();
    fireEvent.click(within(progress).getByRole('button', { name: 'Lanjutkan Proses' }));
    fireEvent.click(within(openDialog()).getByRole('button', { name: 'Ya, Lanjutkan Proses' }));

    await waitFor(() => expect(net.to('POST', '/resume')).toHaveLength(1));
    const [resume] = net.to('POST', '/resume');
    expect(resume!.body).toEqual({});
    expect(resume!.headers['X-Action-Confirmed']).toBe('true');
    expect(resume!.headers['Idempotency-Key']).toMatch(/^mg6\./);
    await waitFor(() =>
      expect(within(screen.getByRole('status', { name: 'Status proses penilaian' })).getByText('300 dari 300')).toBeInTheDocument()
    );
  });

  it('bonus commit is bound to the reviewed bonus preview (same questions, action and preview_sha256)', async () => {
    const net = installFetch([
      { method: 'POST', match: '/api/scoring/bonus/preview', reply: () => json(BONUS_PREVIEW) },
      {
        method: 'POST',
        match: '/api/scoring/bonus/commit',
        reply: () =>
          json(runSummary({ run_kind: 'BONUS_GRANT', status: 'COMPLETED', total_items: 1, applied_items: 1, pending_items: 0, bonus_action: 'GRANT', student_notices_created: 0 })),
      },
    ]);
    renderScoring('GURU', ['MATEMATIKA']);
    await selectScoringPackage();
    fireEvent.click(screen.getByRole('tab', { name: 'Soal Bonus' }));
    fireEvent.click(await screen.findByLabelText(/SOAL-002/));
    fireEvent.click(screen.getByLabelText(/SOAL-001/));
    fireEvent.click(screen.getByRole('button', { name: 'Simulasi Nilai' }));

    const table = await screen.findByRole('table');
    expect(within(table).getByText('60,00')).toBeInTheDocument();
    expect(within(table).getByText('70,00')).toBeInTheDocument();
    expect(net.to('POST', '/api/scoring/bonus/preview')[0]!.body).toEqual({
      paket_id: 'MTK-10',
      id_soal: ['SOAL-001', 'SOAL-002'],
      action: 'GRANT',
    });

    fireEvent.change(screen.getByLabelText(/Alasan Pemberian Bonus/), { target: { value: 'Soal ambigu, disepakati bonus' } });
    fireEvent.click(screen.getByRole('button', { name: 'Jadikan Soal Bonus' }));
    const dialog = openDialog();
    expect(within(dialog).getByText(/poin penuh/)).toBeInTheDocument();
    fireEvent.click(within(dialog).getByRole('button', { name: 'Ya, Jadikan Soal Bonus' }));

    await waitFor(() => expect(net.to('POST', '/api/scoring/bonus/commit')).toHaveLength(1));
    const [commit] = net.to('POST', '/api/scoring/bonus/commit');
    expect(commit!.body).toEqual({
      paket_id: 'MTK-10',
      id_soal: ['SOAL-001', 'SOAL-002'],
      action: 'GRANT',
      expected_preview_sha256: BONUS_SHA,
      reason: 'Soal ambigu, disepakati bonus',
    });
    expect(commit!.headers['X-Action-Confirmed']).toBe('true');
    expect(commit!.headers['Idempotency-Key']).toMatch(/^mg6\./);
    const progress = await screen.findByRole('status', { name: 'Status proses penilaian' });
    expect(within(progress).getByText(/Jadikan soal bonus — Selesai/)).toBeInTheDocument();
  });

  it('changing the bonus selection after a simulation invalidates it; a stale bonus commit (409) is not retried', async () => {
    const net = installFetch([
      { method: 'POST', match: '/api/scoring/bonus/preview', reply: () => json(BONUS_PREVIEW) },
      {
        method: 'POST',
        match: '/api/scoring/bonus/commit',
        reply: () =>
          json({ error: 'REASSESSMENT_PREVIEW_STALE', code: 'REASSESSMENT_PREVIEW_STALE', message: 'Keputusan soal bonus ditolak server.', current_preview_sha256: 'c'.repeat(64) }, 409),
      },
    ]);
    renderScoring('GURU', ['MATEMATIKA']);
    await selectScoringPackage();
    fireEvent.click(screen.getByRole('tab', { name: 'Soal Bonus' }));
    fireEvent.click(await screen.findByLabelText(/SOAL-001/));
    fireEvent.click(screen.getByRole('button', { name: 'Simulasi Nilai' }));
    await screen.findByRole('table');

    // Selection change discards the bound simulation.
    fireEvent.click(screen.getByLabelText(/SOAL-002/));
    expect(screen.queryByRole('table')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Simulasi Nilai' }));
    await screen.findByRole('table');

    fireEvent.change(screen.getByLabelText(/Alasan Pemberian Bonus/), { target: { value: 'Soal ambigu' } });
    fireEvent.click(screen.getByRole('button', { name: 'Jadikan Soal Bonus' }));
    fireEvent.click(within(openDialog()).getByRole('button', { name: 'Ya, Jadikan Soal Bonus' }));

    expect(await screen.findByText(/Data nilai berubah sejak simulasi dibuat/)).toBeInTheDocument();
    await new Promise((r) => setTimeout(r, 50));
    expect(net.to('POST', '/api/scoring/bonus/commit')).toHaveLength(1);
    expect(net.to('POST', '/api/scoring/bonus/preview')).toHaveLength(2);
    expect(screen.getByRole('button', { name: 'Jadikan Soal Bonus' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Jalankan Simulasi Ulang' })).toBeInTheDocument();
  });

  it('Riwayat Penilaian lists runs and bonus decisions and shows immutable score versions', async () => {
    installFetch([
      {
        method: 'GET',
        match: '/api/scoring/history',
        reply: () =>
          json({
            ok: true,
            paket_id: 'MTK-10',
            bonus_decisions: [
              { decision_id: 'd1', id_soal: 'SOAL-002', version_no: 1, action: 'GRANT', policy: 'FULL_ITEM_CREDIT_ALL_ASSIGNED', reason: 'Soal ambigu', actor_role: 'GURU', created_at: '2026-11-30T03:00:00Z' },
            ],
            runs: [runSummary({ reason: 'Kunci soal 1 dikoreksi', actor_role: 'ADMIN', created_at: '2026-11-30T02:00:00Z' })],
          }),
      },
      {
        method: 'GET',
        match: `/api/scoring/reassessment/runs/${RUN_ID}`,
        reply: () =>
          json({
            ...runSummary(),
            items: [
              { item_seq: 1, result_id: RESULT_1, attempt_id: 'att-1', status: 'APPLIED', previous_nilai: 70, new_nilai: 80, previous: {}, new: {}, changed_items: [], applied_at: '2026-11-30T02:00:01Z' },
            ],
          }),
      },
      {
        method: 'GET',
        match: `/api/scoring/results/${RESULT_1}/versions`,
        reply: () =>
          json({
            ok: true,
            result_id: RESULT_1,
            versions: [
              { version_no: 1, source: 'ORIGINAL_GRADING', nilai: 70, jumlah_benar: 7, jumlah_salah: 3, tidak_dijawab: 0, earned_points: 7, total_points: 10, bonus_question_ids: [], run_id: null, actor_role: null, reason: null, created_at: '2026-11-29T01:00:00Z' },
              { version_no: 2, source: 'REASSESSMENT', nilai: 80, jumlah_benar: 8, jumlah_salah: 2, tidak_dijawab: 0, earned_points: 8, total_points: 10, bonus_question_ids: [], run_id: RUN_ID, actor_role: 'ADMIN', reason: 'Kunci soal 1 dikoreksi', created_at: '2026-11-30T02:00:01Z' },
            ],
          }),
      },
    ]);
    renderScoring('GURU', ['MATEMATIKA']);
    await selectScoringPackage();
    fireEvent.click(screen.getByRole('tab', { name: 'Riwayat Penilaian' }));
    const history = await screen.findByRole('region', { name: 'Riwayat Penilaian' });
    expect(await within(history).findByText('Kunci soal 1 dikoreksi')).toBeInTheDocument();
    expect(within(history).getByText('Dijadikan bonus')).toBeInTheDocument();
    expect(within(history).getByRole('button', { name: 'Lanjutkan' })).toBeInTheDocument();

    fireEvent.click(within(history).getByRole('button', { name: 'Rincian' }));
    const detail = await screen.findByRole('region', { name: 'Rincian proses penilaian' });
    fireEvent.click(within(detail).getByRole('button', { name: 'Riwayat Nilai' }));
    const versions = await screen.findByRole('region', { name: /Riwayat nilai hasil #1/ });
    expect(await within(versions).findByText('Penilaian awal')).toBeInTheDocument();
    expect(within(versions).getByText('Penilaian ulang / bonus')).toBeInTheDocument();
    expect(within(versions).getByText(/Versi lama tidak pernah diubah/)).toBeInTheDocument();
  });

  it('mounts "Koreksi Langsung" and "Penilaian Ulang" as in-page tabs of the GURU workspace (/guru)', async () => {
    const session: AuthSession = {
      mode: 'INSFORGE_LIVE',
      userId: 'uid-guru-1',
      role: 'GURU',
      linkedEntityId: 'GR-01',
      displayName: 'Guru Matematika',
      kelas: null,
      mustChangePassword: false,
      credentialState: 'ACTIVE',
      accessToken: TOKEN,
      emailMasked: true,
      isSyntheticPreview: false,
      isTeacher: true,
      isProctor: false,
      assignedMapel: ['MATEMATIKA'],
    };
    window.sessionStorage.setItem('mas-v4-auth-session-v1', JSON.stringify(session));
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.includes('rpc_get_my_auth_context')) {
          return json({
            user_id: session.userId,
            has_role: true,
            role: 'GURU',
            linked_entity_id: session.linkedEntityId,
            display_name: session.displayName,
            must_change_password: false,
            credential_state: 'ACTIVE',
            is_teacher: true,
            is_proctor: false,
            assigned_mapel: ['MATEMATIKA'],
          });
        }
        if (url.includes('question_packages')) {
          return json([
            { id: 'p1', paket_id: 'MTK-10', nama_paket: 'Matematika X', mapel: 'MATEMATIKA', deskripsi: '', durasi_menit: 90, mode_default: 'OFFICIAL', show_score_after_submit: false, status: 'AKTIF' },
            { id: 'p2', paket_id: 'FIS-10', nama_paket: 'Fisika X', mapel: 'FISIKA', deskripsi: '', durasi_menit: 90, mode_default: 'OFFICIAL', show_score_after_submit: false, status: 'AKTIF' },
          ]);
        }
        return json([]);
      })
    );
    render(
      <AppProviders>
        <MemoryRouter initialEntries={['/guru']}>
          <AppRoutes />
        </MemoryRouter>
      </AppProviders>
    );
    await screen.findByRole('heading', { name: /Bank Soal Guru/i });
    expect(screen.getByRole('tab', { name: 'Koreksi Langsung' })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('tab', { name: 'Koreksi Langsung' }));
    expect(await screen.findByRole('heading', { name: 'Koreksi Langsung Soal' })).toBeInTheDocument();
    const subject = screen.getByLabelText('Mata Pelajaran');
    await waitFor(() => expect(within(subject).getAllByRole('option').map((o) => o.textContent)).toEqual(['MATEMATIKA']));

    fireEvent.click(screen.getByRole('tab', { name: 'Penilaian Ulang' }));
    expect(await screen.findByRole('heading', { name: /Penilaian Ulang & Soal Bonus/ })).toBeInTheDocument();
  });
});
