/**
 * F48 regression — final submission confirmation.
 *
 * Real-backend run 20261201T010409Z-f285ff: the browser acceptance asserted "receipt shown" with a loose text pattern (/Hasil/i ...). Ordinary
 * question text ("Berapakah hasil 12 x 12?") satisfied it WHILE rpc_submit_exam_attempt was still in flight, so the status read-back raced the
 * server transaction and saw IN_PROGRESS. The application was correct; these tests pin the application-side invariants the corrected harness relies on:
 *
 *   - the final receipt exists ONLY after the server answered the submit request (no optimistic receipt);
 *   - the strict receipt markers never appear on the exam page / confirmation dialog / while the submit is pending, even though that text
 *     satisfies the legacy loose pattern;
 *   - exactly ONE submit request per attempt (double confirm), always for the session's own attempt id;
 *   - a rejected / failed submit never produces a receipt and offers an honest retry;
 *   - an already-submitted attempt (reload) shows the receipt only after the authoritative state + idempotent submit answered;
 *   - answers still pending on the device are included in the final submission payload.
 */
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AppProviders, AppRoutes } from '@/App';
import { resetInMemoryExamStorageForTest } from '@/lib/examStorage';
import { resetServerClockForTest } from '@/lib/serverClock';

const ATTEMPT_ID = '48484848-4848-4848-8484-848484848401';
const OTHER_ATTEMPT_ID = '48484848-4848-4848-8484-848484848499';
const STUDENT = 'SYNF48-SIS-01';
const RECEIPT_HEADING = 'Ringkasan Hasil Pengerjaan';
const RECEIPT_MARK = 'Ya, tercatat resmi';
/** The pattern the harness used before the fix. It is satisfied by plain question text, so it can never prove a receipt. */
const LEGACY_LOOSE_RECEIPT_PATTERN = /dikumpulkan|Selesai|selesai|Terima kasih|Hasil/i;

function renderAppAt(route: string) {
  window.history.pushState({}, '', route);
  return render(
    <AppProviders>
      <MemoryRouter initialEntries={[route]}>
        <AppRoutes />
      </MemoryRouter>
    </AppProviders>
  );
}

interface Gate {
  promise: Promise<void>;
  open: () => void;
}
function gate(): Gate {
  let open!: () => void;
  const promise = new Promise<void>((r) => {
    open = r;
  });
  return { promise, open };
}

type SubmitMode = 'immediate' | 'gated' | 'http500' | 'http403' | 'fail-first-500';

interface Scenario {
  submitMode: SubmitMode;
  submitGate?: Gate;
  /** state read answers SUBMITTED (a reload of an already submitted attempt) */
  stateSubmitted?: boolean;
  stateGate?: Gate;
  /** autosave batches fail (device offline) */
  saveOffline?: boolean;
}

function installServer(sc: Scenario) {
  const serverNow = new Date().toISOString();
  const deadline = new Date(Date.now() + 30 * 60 * 1000).toISOString();
  const model = {
    committed: Boolean(sc.stateSubmitted),
    submitCalls: [] as Array<Record<string, unknown>>,
    stateCalls: 0,
    saveCalls: [] as Array<Record<string, unknown>>,
    committedAtSubmitCall: null as number | null,
  };
  const json = (status: number, payload: unknown) => new Response(JSON.stringify(payload), { status });
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const body = init?.body ? JSON.parse(String(init.body)) : {};
      if (url.endsWith('/rpc/rpc_get_my_auth_context')) {
        return json(200, { user_id: 'uid-f48', has_role: true, role: 'SISWA', linked_entity_id: STUDENT, display_name: 'Siswa F48', must_change_password: false, credential_state: 'ACTIVE' });
      }
      if (url.endsWith('/rpc/rpc_get_attempt_state')) {
        model.stateCalls += 1;
        const submittedNow = model.committed; // snapshot of what is committed when the request ARRIVES
        if (sc.stateGate) await sc.stateGate.promise;
        return json(200, {
          attempt_id: ATTEMPT_ID,
          attempt_code: `SES-F48:PKT-F48:${STUDENT}`,
          mode: 'OFFICIAL',
          sesi_id: 'SES-F48',
          paket_id: 'PKT-F48',
          id_siswa: STUDENT,
          ruang_id: 'RNG-1',
          status: submittedNow ? 'SUBMITTED' : 'IN_PROGRESS',
          first_login_at: serverNow,
          started_at: serverNow,
          deadline_at: deadline,
          submitted_at: submittedNow ? serverNow : null,
          reset_count: 0,
          answer_reset_at: null,
          server_now: serverNow,
          violation_state: {
            violation_count: 0,
            violation_tokens_used: 0,
            reentry_tokens_used: 0,
            has_active_token: false,
            token_purpose: null,
            token_expires_at: null,
            pending_grace_until: null,
            pending_reason: null,
            is_blocked: false,
            is_stopped: false,
            last_heartbeat_at: serverNow,
            last_violation_reason: null,
          },
        });
      }
      if (url.endsWith('/rpc/rpc_get_attempt_questions')) {
        return json(200, {
          attempt_id: ATTEMPT_ID,
          mode: 'OFFICIAL',
          paket_id: 'PKT-F48',
          started_at: serverNow,
          deadline_at: deadline,
          answer_reset_at: null,
          reset_count: 0,
          server_now: serverNow,
          // the question text itself satisfies the legacy loose receipt pattern ("hasil")
          questions: [{ id: 'q-f48-1', id_soal: 'SOAL-F48-1', jenis_soal: 'PG', pertanyaan_html: '<p>Berapakah hasil 12 × 12?</p>', opsi_a: '124', opsi_b: '144', opsi_c: '', opsi_d: '', opsi_e: '', poin: 10 }],
          saved_answers: [],
        });
      }
      if (url.endsWith('/rpc/rpc_fetch_realtime_events')) return json(200, { events: [], last_id: 0, server_now: serverNow });
      if (url.endsWith('/rpc/rpc_save_answer_batch')) {
        model.saveCalls.push(body);
        if (sc.saveOffline) throw new TypeError('Failed to fetch');
        const items = (body.p_answers as Array<{ id_soal: string; revision: number }>) ?? [];
        return json(200, {
          saved: true,
          upserted_count: items.length,
          idempotent_replays: 0,
          stale_rejected: 0,
          item_acks: items.map((x) => ({ id_soal: x.id_soal, revision: x.revision, status: 'ACCEPTED', server_revision: x.revision })),
          accepted_items: items.map((x) => ({ id_soal: x.id_soal, revision: x.revision })),
          replayed_items: [],
          stale_items: [],
          op_id: String(body.p_operation_id ?? 'op-f48'),
          replayed_op: false,
          writer_lease_epoch: typeof body.p_writer_lease_epoch === 'number' ? body.p_writer_lease_epoch : 0,
          reset_count: typeof body.p_expected_reset_count === 'number' ? body.p_expected_reset_count : 0,
          answer_reset_at: (body.p_expected_answer_reset_at as string | null | undefined) ?? null,
          server_now: serverNow,
        });
      }
      if (url.endsWith('/rpc/rpc_submit_exam_attempt')) {
        model.submitCalls.push(body);
        const call = model.submitCalls.length;
        const duplicate = model.committed;
        if (sc.submitMode === 'http403') return json(403, { message: 'Akses ditolak: Anda bukan pemilik percobaan ujian ini' });
        if (sc.submitMode === 'http500' || (sc.submitMode === 'fail-first-500' && call === 1)) return json(500, { message: 'Kesalahan server sintetis' });
        if (sc.submitMode === 'gated' && sc.submitGate) await sc.submitGate.promise; // the server transaction is open: nothing is committed yet
        model.committed = true; // commit, then answer
        model.committedAtSubmitCall = call;
        return json(200, { submitted: true, duplicate, status: 'SELESAI', attempt_id: ATTEMPT_ID, id_hasil: 'HASIL-UJI', jumlah_benar: 1, jumlah_salah: 0, tidak_dijawab: 0, show_score: false, waktu_selesai: serverNow, server_now: serverNow });
      }
      return json(200, { server_now: serverNow });
    })
  );
  return model;
}

function seedStudentSession() {
  window.sessionStorage.setItem(
    'mas-v4-auth-session-v1',
    JSON.stringify({
      mode: 'INSFORGE_LIVE',
      userId: 'uid-f48',
      role: 'SISWA',
      linkedEntityId: STUDENT,
      displayName: 'Siswa F48',
      kelas: 'XII/A',
      mustChangePassword: false,
      credentialState: 'ACTIVE',
      accessToken: 'jwt-f48',
      emailMasked: true,
      isSyntheticPreview: false,
      activeAttemptSelection: { mode: 'OFFICIAL', sesiId: 'SES-F48', paketId: 'PKT-F48', attemptId: ATTEMPT_ID, namaPaket: 'Paket Uji F48', mapel: 'Matematika' },
    })
  );
}

const hasReceipt = () => screen.queryByText(RECEIPT_HEADING) !== null;
const bodyText = () => document.body.textContent ?? '';

async function openExam() {
  renderAppAt('/siswa/ujian');
  await waitFor(() => expect(screen.getByText('Berapakah hasil 12 × 12?')).toBeInTheDocument());
}
async function answerAndOpenReview() {
  fireEvent.click(screen.getByRole('radio', { name: /144/i }));
  fireEvent.click(screen.getAllByRole('button', { name: /Tinjau & Kumpulkan/i })[0]);
  const confirm = await screen.findByRole('button', { name: /Ya, Kumpulkan Sekarang/i });
  expect(confirm).toBeDisabled();
  fireEvent.click(screen.getByRole('checkbox', { name: /Identitas saya benar/i }));
  expect(confirm).toBeEnabled();
}

describe('F48 — final submission is confirmed by the server before any receipt is shown', () => {
  beforeEach(() => {
    window.sessionStorage.clear();
    window.localStorage.clear();
    resetInMemoryExamStorageForTest();
    resetServerClockForTest();
    seedStudentSession();
  });
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('immediate successful submission: one submit request for the own attempt, then the receipt with the same attempt id', async () => {
    const server = installServer({ submitMode: 'immediate' });
    await openExam();
    await answerAndOpenReview();
    fireEvent.click(screen.getByRole('button', { name: /Ya, Kumpulkan Sekarang/i }));
    await waitFor(() => expect(hasReceipt()).toBe(true));
    expect(screen.getByText(RECEIPT_MARK)).toBeInTheDocument();
    expect(server.submitCalls).toHaveLength(1);
    expect(server.submitCalls[0]!.p_attempt_id).toBe(ATTEMPT_ID);
    expect(server.submitCalls[0]!.p_status).toBe('SELESAI');
    expect(bodyText()).toContain(ATTEMPT_ID); // "Kode percobaan" shows the attempt that was really submitted
    expect(server.committed).toBe(true);
  });

  it('delayed submission response: no receipt (and no "tercatat resmi") until the server answered, although the page text still satisfies the legacy loose pattern', async () => {
    const submitGate = gate();
    const server = installServer({ submitMode: 'gated', submitGate });
    await openExam();
    await answerAndOpenReview();
    // the confirmation dialog copy itself talks about "dikumpulkan" and the question says "hasil": the legacy pattern is satisfied BEFORE any receipt exists
    expect(bodyText()).toMatch(LEGACY_LOOSE_RECEIPT_PATTERN);
    expect(hasReceipt()).toBe(false);
    fireEvent.click(screen.getByRole('button', { name: /Ya, Kumpulkan Sekarang/i }));
    await waitFor(() => expect(server.submitCalls).toHaveLength(1)); // the request is in flight; the server transaction is still open
    // still pending: the page shows the exam question (legacy pattern matches "hasil") but NOT the receipt, and nothing is committed
    expect(bodyText()).toMatch(LEGACY_LOOSE_RECEIPT_PATTERN);
    expect(hasReceipt()).toBe(false);
    expect(screen.queryByText(RECEIPT_MARK)).toBeNull();
    expect(screen.queryByText(/Berhasil Dikumpulkan/i)).toBeNull();
    expect(server.committed).toBe(false);
    submitGate.open();
    await waitFor(() => expect(hasReceipt()).toBe(true));
    expect(server.committed).toBe(true); // the receipt appeared only after the commit
    expect(screen.getByText(RECEIPT_MARK)).toBeInTheDocument();
    expect(server.submitCalls).toHaveLength(1);
  });

  it('duplicate confirmation: two clicks while the first submit is in flight produce ONE submit request', async () => {
    const submitGate = gate();
    const server = installServer({ submitMode: 'gated', submitGate });
    await openExam();
    await answerAndOpenReview();
    const confirm = screen.getByRole('button', { name: /Ya, Kumpulkan Sekarang/i });
    fireEvent.click(confirm);
    fireEvent.click(confirm);
    await waitFor(() => expect(server.submitCalls.length).toBeGreaterThanOrEqual(1));
    expect(server.submitCalls).toHaveLength(1);
    expect(hasReceipt()).toBe(false);
    submitGate.open();
    await waitFor(() => expect(hasReceipt()).toBe(true));
    expect(server.submitCalls).toHaveLength(1);
  });

  it('answers still pending on the device (autosave offline) are part of the final submission payload, and the receipt still waits for the server', async () => {
    const submitGate = gate();
    const server = installServer({ submitMode: 'gated', submitGate, saveOffline: true });
    await openExam();
    await answerAndOpenReview();
    fireEvent.click(screen.getByRole('button', { name: /Ya, Kumpulkan Sekarang/i }));
    await waitFor(() => expect(server.submitCalls).toHaveLength(1));
    const finals = server.submitCalls[0]!.p_final_answers as Array<Record<string, unknown>>;
    const mine = finals.find((a) => a.id_soal === 'SOAL-F48-1');
    expect(mine).toBeTruthy();
    expect(String(mine!.legacy_answer)).toBe('B'); // "144" is option B
    expect(Number(mine!.revision)).toBeGreaterThan(0);
    expect(mine!.source).toBe('FINAL_SUBMIT');
    expect(hasReceipt()).toBe(false);
    submitGate.open();
    await waitFor(() => expect(hasReceipt()).toBe(true));
  });

  it('submission failure (HTTP 500): no receipt, an honest retry is offered, and the retry succeeds with a single further request', async () => {
    const server = installServer({ submitMode: 'fail-first-500' });
    await openExam();
    await answerAndOpenReview();
    fireEvent.click(screen.getByRole('button', { name: /Ya, Kumpulkan Sekarang/i }));
    await waitFor(() => expect(screen.getByRole('button', { name: /Kirim Ulang Pengumpulan/i })).toBeInTheDocument());
    expect(hasReceipt()).toBe(false);
    expect(screen.queryByText(RECEIPT_MARK)).toBeNull();
    expect(server.committed).toBe(false);
    expect(server.submitCalls).toHaveLength(1);
    fireEvent.click(screen.getByRole('button', { name: /Kirim Ulang Pengumpulan/i }));
    await waitFor(() => expect(hasReceipt()).toBe(true));
    expect(server.submitCalls).toHaveLength(2);
    expect(server.submitCalls.every((c) => c.p_attempt_id === ATTEMPT_ID)).toBe(true);
    expect(server.committed).toBe(true);
  });

  it('wrong / foreign attempt identity (server answers 403): never a receipt; every request names the session\'s own attempt only', async () => {
    const server = installServer({ submitMode: 'http403' });
    await openExam();
    await answerAndOpenReview();
    fireEvent.click(screen.getByRole('button', { name: /Ya, Kumpulkan Sekarang/i }));
    await waitFor(() => expect(screen.getByRole('button', { name: /Kirim Ulang Pengumpulan/i })).toBeInTheDocument());
    expect(hasReceipt()).toBe(false);
    expect(screen.queryByText(RECEIPT_MARK)).toBeNull();
    expect(server.submitCalls.length).toBeGreaterThanOrEqual(1);
    for (const c of server.submitCalls) {
      expect(c.p_attempt_id).toBe(ATTEMPT_ID);
      expect(c.p_attempt_id).not.toBe(OTHER_ATTEMPT_ID);
    }
    expect(server.committed).toBe(false);
  });

  it('reload of an already submitted attempt with a DELAYED authoritative state read: no receipt until the server answered; the idempotent submit answers duplicate', async () => {
    const stateGate = gate();
    const server = installServer({ submitMode: 'immediate', stateSubmitted: true, stateGate });
    renderAppAt('/siswa/ujian');
    await waitFor(() => expect(server.stateCalls).toBeGreaterThanOrEqual(1));
    expect(hasReceipt()).toBe(false); // the delayed state read has not answered: nothing may claim completion
    expect(server.submitCalls).toHaveLength(0);
    stateGate.open();
    await waitFor(() => expect(hasReceipt()).toBe(true));
    expect(screen.getByText(RECEIPT_MARK)).toBeInTheDocument(); // duplicate:true is still an officially recorded submission
    expect(server.submitCalls.length).toBeGreaterThanOrEqual(1);
    expect(server.submitCalls.every((c) => c.p_attempt_id === ATTEMPT_ID)).toBe(true);
    expect(bodyText()).toContain(ATTEMPT_ID);
  });
});

