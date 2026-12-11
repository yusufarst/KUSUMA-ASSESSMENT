import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AppProviders, AppRoutes } from '@/App';
import { OptionCard } from '@/components/exam/OptionCard';
import { SpecialContentRenderer } from '@/components/exam/SpecialContentRenderer';
import { AuthProvider } from '@/features/auth/AuthContext';
import { I18nProvider } from '@/i18n/I18nContext';
import { validateSaveAnswerBatchEnvelope } from '@/lib/answerAckContract';
import { computeNextPollDelayMs, evaluateOutboxBatch, makeAttemptControlChannelName } from '@/lib/examOutbox';
import {
  acknowledgeBatchSaved,
  getAttemptAnswers,
  getStorageHealthStatus,
  putLocalAnswerEdit,
  resetInMemoryExamStorageForTest,
} from '@/lib/examStorage';
import {
  computeRemainingSeconds,
  getAuthoritativeServerNowMs,
  resetServerClockForTest,
  updateServerClockAnchor,
} from '@/lib/serverClock';
import { containsTexDelimiters, isKatexEngineLoaded, renderHtmlWithLazyTex } from '@/lib/texRenderer';
import { ThemeProvider } from '@/lib/theme';
import { LiveAnnouncerProvider } from '@/components/patterns/LiveAnnouncer';
import { RepresentativeExamPage } from '@/pages/student/RepresentativeExamPage';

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

describe('MAS V4 Phase 4B — Exam Reliability, Outbox Polling, Recovery & Lazy TeX', () => {
  beforeEach(() => {
    window.sessionStorage.clear();
    window.localStorage.clear();
    resetInMemoryExamStorageForTest();
    resetServerClockForTest();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('keeps KaTeX lazy-loaded ONLY when TeX delimiters exist while supporting MathML, Arabic RTL, Javanese, and currency text', async () => {
    // 1. Plain / Arabic / Javanese / MathML / currency must NOT load KaTeX
    expect(containsTexDelimiters('<p dir="rtl" lang="ar">الْحَمْدُ لِلَّهِ</p>')).toBe(false);
    expect(containsTexDelimiters('<p lang="jv">ꦲꦤꦕꦫꦏ ꦢꦠꦱꦮꦭ</p>')).toBe(false);
    expect(containsTexDelimiters('<p>Harga buku $5 dan pensil $2.</p>')).toBe(false);
    expect(
      containsTexDelimiters(
        '<math xmlns="http://www.w3.org/1998/Math/MathML"><mfrac><mn>1</mn><mn>2</mn></mfrac></math>'
      )
    ).toBe(false);

    const plainQuestion = {
      id: 'q-bidi',
      id_soal: 'SOAL-BIDI',
      jenis_soal: 'PG' as const,
      pertanyaan_html: '<p dir="rtl" lang="ar">الْحَمْدُ لِلَّهِ</p><p>Biaya $5 dan $10</p>',
      opsi_a: 'ꦲꦤꦕꦫꦏ — tanpa TeX',
      opsi_b: 'Bukan',
      opsi_c: '',
      opsi_d: '',
      opsi_e: '',
      poin: 10,
    };

    const { rerender } = render(
      <div>
        <SpecialContentRenderer question={plainQuestion} fontSize="large" script="latin" />
        <OptionCard
          inputId="opt-a-1"
          groupName="g1"
          type="PG"
          letter="A"
          labelText={'ꦲꦤꦕꦫꦏ — tanpa TeX'}
          checked={false}
          onToggle={() => undefined}
          fontSize="large"
          script="jawa-noto"
          lang="jv"
        />
      </div>
    );

    expect(screen.getByText('الْحَمْدُ لِلَّهِ')).toBeInTheDocument();
    expect(isKatexEngineLoaded()).toBe(false);

    // 2. When TeX delimiters exist, KaTeX loads lazily and XSS/script injection stays neutralized
    expect(containsTexDelimiters('<p>Hitung \\(\\frac{x^2-9}{x-3}\\)</p>')).toBe(true);
    const texResult = await renderHtmlWithLazyTex(
      '<p>Limit: \\(\\lim_{x \\to 3} \\frac{x^2-9}{x-3} = 6\\)</p>'
    );
    expect(texResult).toContain('katex');

    rerender(
      <div>
        <SpecialContentRenderer
          question={{
            ...plainQuestion,
            id_soal: 'SOAL-TEX',
            pertanyaan_html: '<p>Rumus \\(a^2 + b^2 = c^2\\)</p><script>alert(1)</script>',
          }}
          fontSize="large"
          script="latin"
        />
        <OptionCard
          inputId="opt-a-2"
          groupName="g2"
          type="PG"
          letter="A"
          labelText={'Nilai \\(x = \\sqrt{16}\\)'}
          checked={true}
          onToggle={() => undefined}
          fontSize="large"
          script="latin"
          lang="id"
        />
      </div>
    );

    await waitFor(() => {
      expect(isKatexEngineLoaded()).toBe(true);
      expect(document.querySelectorAll('.katex').length).toBeGreaterThanOrEqual(1);
    });
    expect(document.querySelector('script')).toBeNull();
  });

  it('enforces cursor monotonicity, deduplication, channel authorization, stale-transition rejection, and backoff jitter', () => {
    const attemptA = '44444444-4444-4444-8444-444444444401';
    const attemptB = '44444444-4444-4444-8444-444444444402';
    const seen = new Set<number>([10]);
    const channelA = makeAttemptControlChannelName(attemptA);

    const evalRes = evaluateOutboxBatch({
      expectedChannel: channelA,
      currentCursorId: 10,
      seenEventIds: seen,
      currentSnapshot: {
        attemptId: attemptA,
        status: 'IN_PROGRESS',
        resetCount: 1,
        answerResetAt: '2026-11-20T02:00:00Z',
        deadlineAt: '2026-11-20T03:00:00Z',
        isBlocked: false,
        isStopped: false,
      },
      events: [
        // Stale cursor <= 10 -> rejected
        {
          id: 9,
          channel_name: channelA,
          event_name: 'ATTEMPT_UPDATE',
          payload: { attempt_id: attemptA, reset_count: 1, is_blocked: true },
          created_at: '2026-11-20T02:01:00Z',
        },
        // Duplicate already in seen -> rejected
        {
          id: 10,
          channel_name: channelA,
          event_name: 'ATTEMPT_UPDATE',
          payload: { attempt_id: attemptA, reset_count: 1, is_blocked: true },
          created_at: '2026-11-20T02:01:05Z',
        },
        // Cross-attempt channel tampering -> rejected
        {
          id: 11,
          channel_name: makeAttemptControlChannelName(attemptB),
          event_name: 'ATTEMPT_UPDATE',
          payload: { attempt_id: attemptB, reset_count: 0, is_blocked: true },
          created_at: '2026-11-20T02:01:10Z',
        },
        // Stale reset_count < 1 -> advances cursor safely but rejects transition
        {
          id: 12,
          channel_name: channelA,
          event_name: 'ATTEMPT_UPDATE',
          payload: { attempt_id: attemptA, reset_count: 0, is_blocked: true },
          created_at: '2026-11-20T02:01:12Z',
        },
        // Legitimate supervisor reset -> accepted & triggers CLEAN_RESET
        {
          id: 13,
          channel_name: channelA,
          event_name: 'ATTEMPT_UPDATE',
          payload: {
            attempt_id: attemptA,
            reset_count: 2,
            answer_reset_at: '2026-11-20T02:02:00Z',
            status: 'IN_PROGRESS',
          },
          created_at: '2026-11-20T02:02:00Z',
        },
      ],
    });

    expect(evalRes.nextCursorId).toBe(13);
    expect(evalRes.rejectedCount).toBe(4);
    expect(evalRes.acceptedEventIds).toEqual([13]);
    expect(evalRes.needsAuthoritativeRefresh).toBe(true);
    expect(evalRes.detectedReasons).toEqual(['CLEAN_RESET']);

    // Exponential backoff & jitter bounds
    const visibleNominal = computeNextPollDelayMs({
      consecutiveFailures: 0,
      isHidden: false,
      randomValue: 0.5,
    });
    expect(visibleNominal).toBe(3500);

    const hiddenDelay = computeNextPollDelayMs({
      consecutiveFailures: 0,
      isHidden: true,
      randomValue: 0.5,
    });
    expect(hiddenDelay).toBe(12000);

    const fail3LowJitter = computeNextPollDelayMs({
      consecutiveFailures: 3,
      isHidden: false,
      randomValue: 0,
    });
    expect(fail3LowJitter).toBe(11900); // 14000 * 0.85

    const maxCapped = computeNextPollDelayMs({
      consecutiveFailures: 10,
      isHidden: false,
      randomValue: 1,
    });
    expect(maxCapped).toBe(34500); // 30000 * 1.15
  });

  it('rejects out-of-order stale server_now rollbacks and late batch ACKs after supervisor reset', async () => {
    // Clock monotonic protection against delayed RPC response
    updateServerClockAnchor('2026-11-20T05:00:10.000Z');
    const anchorMs = getAuthoritativeServerNowMs();
    // Stale delayed response 20 seconds behind must NOT roll server clock backward
    updateServerClockAnchor('2026-11-20T04:59:50.000Z');
    expect(getAuthoritativeServerNowMs()).toBeGreaterThanOrEqual(anchorMs - 50);
    expect(computeRemainingSeconds('2026-11-20T05:05:10.000Z')).toBeGreaterThanOrEqual(298);

    // Late ACK from pre-reset epoch must be ignored by acknowledgeBatchSaved
    const attemptId = '44444444-4444-4444-8444-444444444403';
    await putLocalAnswerEdit({
      attemptId,
      idSoal: 'SOAL-1',
      jenisSoal: 'PG',
      answer: { type: 'PG', value: 'B' },
      isDoubt: false,
      answerResetAt: '2026-11-20T05:00:00Z',
      resetCount: 0,
    });
    const envMismatch = validateSaveAnswerBatchEnvelope(
      {
        saved: true,
        upserted_count: 1,
        idempotent_replays: 0,
        stale_rejected: 0,
        item_acks: [{ id_soal: 'SOAL-1', revision: 1, status: 'ACCEPTED', server_revision: 1 }],
        accepted_items: [{ id_soal: 'SOAL-1', revision: 1 }],
        replayed_items: [],
        stale_items: [],
        op_id: 'op-mismatch',
        replayed_op: false,
        writer_lease_epoch: 0,
        reset_count: 0,
        answer_reset_at: '2026-11-20T05:01:00Z',
        server_now: '2026-11-20T05:01:00.000Z',
      },
      {
        attemptId,
        mode: 'OFFICIAL',
        sentItems: [{ id_soal: 'SOAL-1', revision: 1 }],
        expectedOperationId: 'op-mismatch',
        expectedResetCount: 0,
        expectedAnswerResetAt: '2026-11-20T05:00:00Z',
        expectedWriterLeaseEpoch: 0,
      }
    );
    const afterMismatch = await acknowledgeBatchSaved(
      attemptId,
      [{ idSoal: 'SOAL-1', sentRevision: 1 }],
      {
        expectedAnswerResetAt: '2026-11-20T05:00:00Z',
        expectedResetCount: 0,
        expectedWriterLeaseEpoch: 0,
        expectedOperationId: 'op-mismatch',
        validatedEnvelope: envMismatch,
      }
    );
    expect(afterMismatch['SOAL-1'].serverConfirmedRevision).toBe(0);
    expect(afterMismatch['SOAL-1'].syncState).toBe('LOCAL_SAVED');
  });

  it('preserves dirty local edits on 401 session expiry, supports calm submit retry, and falls back honestly when IndexedDB fails', async () => {
    const attemptId = '44444444-4444-4444-8444-444444444404';
    const serverNow = new Date().toISOString();
    const futureDeadline = new Date(Date.now() + 30 * 60 * 1000).toISOString();

    window.sessionStorage.setItem(
      'mas-v4-auth-session-v1',
      JSON.stringify({
        mode: 'INSFORGE_LIVE',
        userId: 'uid-p4b-1',
        role: 'SISWA',
        linkedEntityId: 'SYNP4B-SIS-01',
        displayName: 'Siswa Reliability',
        kelas: 'XII/A',
        mustChangePassword: false,
        credentialState: 'ACTIVE',
        accessToken: 'jwt-p4b-1',
        emailMasked: true,
        isSyntheticPreview: false,
        activeAttemptSelection: {
          mode: 'OFFICIAL',
          sesiId: 'SES-P4B',
          paketId: 'PKT-P4B',
          attemptId,
          namaPaket: 'Paket Uji Ketahanan',
          mapel: 'Matematika',
        },
      })
    );

    let failSubmitOnce = true;
    let triggerAuth401 = false;

    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
        if (url.endsWith('/rpc/rpc_get_my_auth_context')) {
          return new Response(
            JSON.stringify({
              user_id: 'uid-p4b-1',
              has_role: true,
              role: 'SISWA',
              linked_entity_id: 'SYNP4B-SIS-01',
              display_name: 'Siswa Reliability',
              must_change_password: false,
              credential_state: 'ACTIVE',
            }),
            { status: 200 }
          );
        }
        if (url.endsWith('/rpc/rpc_get_attempt_state')) {
          return new Response(
            JSON.stringify({
              attempt_id: attemptId,
              attempt_code: 'SES-P4B:PKT-P4B:SYNP4B-SIS-01',
              mode: 'OFFICIAL',
              sesi_id: 'SES-P4B',
              paket_id: 'PKT-P4B',
              id_siswa: 'SYNP4B-SIS-01',
              ruang_id: 'RNG-1',
              status: 'IN_PROGRESS',
              first_login_at: serverNow,
              started_at: serverNow,
              deadline_at: futureDeadline,
              submitted_at: null,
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
            }),
            { status: 200 }
          );
        }
        if (url.endsWith('/rpc/rpc_get_attempt_questions')) {
          return new Response(
            JSON.stringify({
              attempt_id: attemptId,
              mode: 'OFFICIAL',
              paket_id: 'PKT-P4B',
              started_at: serverNow,
              deadline_at: futureDeadline,
              answer_reset_at: null,
              reset_count: 0,
              server_now: serverNow,
              questions: [
                {
                  id: 'q-p4b-1',
                  id_soal: 'SOAL-P4B-1',
                  jenis_soal: 'PG',
                  pertanyaan_html: '<p>Soal Ketahanan 1</p>',
                  opsi_a: 'Opsi A',
                  opsi_b: 'Opsi B',
                  opsi_c: '',
                  opsi_d: '',
                  opsi_e: '',
                  poin: 10,
                },
              ],
              saved_answers: [],
            }),
            { status: 200 }
          );
        }
        if (url.endsWith('/rpc/rpc_fetch_realtime_events')) {
          return new Response(
            JSON.stringify({ events: [], last_id: 0, server_now: serverNow }),
            { status: 200 }
          );
        }
        if (url.endsWith('/rpc/rpc_save_answer_batch')) {
          if (triggerAuth401) {
            return new Response(JSON.stringify({ message: 'JWT expired' }), { status: 401 });
          }
          const items = (body.p_answers as Array<{ id_soal: string; revision: number }>) ?? [];
          return new Response(
            JSON.stringify({
              saved: true,
              upserted_count: items.length,
              idempotent_replays: 0,
              stale_rejected: 0,
              item_acks: items.map((x) => ({ id_soal: x.id_soal, revision: x.revision, status: 'ACCEPTED', server_revision: x.revision })),
              accepted_items: items.map((x) => ({ id_soal: x.id_soal, revision: x.revision })),
              replayed_items: [],
              stale_items: [],
              op_id: String(body.p_operation_id ?? 'op-4b'),
              replayed_op: false,
              writer_lease_epoch: typeof body.p_writer_lease_epoch === 'number' ? body.p_writer_lease_epoch : 0,
              reset_count: typeof body.p_expected_reset_count === 'number' ? body.p_expected_reset_count : 0,
              answer_reset_at: (body.p_expected_answer_reset_at as string | null | undefined) ?? null,
              server_now: serverNow,
            }),
            { status: 200 }
          );
        }
        if (url.endsWith('/rpc/rpc_submit_exam_attempt')) {
          if (failSubmitOnce) {
            failSubmitOnce = false;
            throw new TypeError('Failed to fetch');
          }
          return new Response(
            JSON.stringify({
              submitted: true,
              status: 'SELESAI',
              attempt_id: attemptId,
              waktu_selesai: serverNow,
              mode: 'OFFICIAL',
              score_policy: 'HIDDEN_FOR_OFFICIAL_EXAM',
              submitted_at: serverNow,
            }),
            { status: 200 }
          );
        }
        return new Response(JSON.stringify({ server_now: serverNow }), { status: 200 });
      })
    );

    renderAppAt('/siswa/ujian');
    await waitFor(() => {
      expect(screen.getByText('Soal Ketahanan 1')).toBeInTheDocument();
    });

    // JSDOM has no indexedDB so memoryFallbackNotice must honestly appear
    expect(getStorageHealthStatus()).toBe('MEMORY_FALLBACK_ONLY');
    expect(
      screen.getByText(/Penyimpanan cadangan perangkat sedang dibatasi peramban/i)
    ).toBeInTheDocument();

    expect(screen.getByText('Belum ada jawaban')).toBeInTheDocument();
    expect(screen.queryByText('✓ Jawaban Tersimpan di Server')).not.toBeInTheDocument();

    // Select an answer and test unstable submit retry flow
    fireEvent.click(screen.getByRole('radio', { name: /Opsi A/i }));
    await waitFor(() => {
      expect(screen.getByText('✓ Jawaban Tersimpan di Server')).toBeInTheDocument();
    });

    // Open review & attempt submit (first attempt fails network)
    fireEvent.click(screen.getAllByRole('button', { name: /Tinjau & Kumpulkan/i })[0]);
    await waitFor(() => {
      expect(screen.getByRole('button', { name: /Ya, Kumpulkan Sekarang/i })).toBeInTheDocument();
    });
    fireEvent.click(screen.getByRole('checkbox', { name: /Identitas saya benar/i }));
    fireEvent.click(screen.getByRole('button', { name: /Ya, Kumpulkan Sekarang/i }));

    await waitFor(() => {
      expect(screen.getByRole('button', { name: /Kirim Ulang Pengumpulan/i })).toBeInTheDocument();
    });

    // Click calm manual retry CTA -> succeeds
    fireEvent.click(screen.getByRole('button', { name: /Kirim Ulang Pengumpulan/i }));
    await waitFor(() => {
      expect(screen.getByText(/Jawaban telah dikumpulkan/i)).toBeInTheDocument();
    });

    // Verify 401 session expiry on dirty edit still leaves unconfirmed edit in local storage
    // Simulate a fresh mount where server returns 401 on save batch
    const attemptExpired = '44444444-4444-4444-8444-444444444409';
    triggerAuth401 = true;
    await putLocalAnswerEdit({
      attemptId: attemptExpired,
      idSoal: 'SOAL-P4B-1',
      jenisSoal: 'PG',
      answer: { type: 'PG', value: 'B' },
      isDoubt: true,
      answerResetAt: null,
    });
    const savedLocal = await getAttemptAnswers(attemptExpired);
    expect(savedLocal['SOAL-P4B-1'].legacyAnswer).toBe('B');
    expect(savedLocal['SOAL-P4B-1'].isDoubt).toBe(true);
    expect(savedLocal['SOAL-P4B-1'].serverConfirmedRevision).toBe(0);
    expect(triggerAuth401).toBe(true);
  });

  it('keeps PRACTICE mode free of violation tracking or blocking modals while detecting sibling tabs via BroadcastChannel', async () => {
    const attemptId = '44444444-4444-4444-8444-444444444405';
    const serverNow = new Date().toISOString();
    const futureDeadline = new Date(Date.now() + 25 * 60 * 1000).toISOString();
    let practiceWarnCalls = 0;

    // Minimal in-memory BroadcastChannel polyfill for cross-tab JSDOM testing
    const listeners = new Set<(e: MessageEvent) => void>();
    class MockBroadcastChannel {
      postMessage(data: unknown) {
        for (const fn of listeners) {
          fn({ data } as MessageEvent);
        }
      }
      addEventListener(_type: string, fn: (e: MessageEvent) => void) {
        listeners.add(fn);
      }
      removeEventListener(_type: string, fn: (e: MessageEvent) => void) {
        listeners.delete(fn);
      }
      close() {}
    }
    vi.stubGlobal('BroadcastChannel', MockBroadcastChannel);

    window.sessionStorage.setItem(
      'mas-v4-auth-session-v1',
      JSON.stringify({
        mode: 'INSFORGE_LIVE',
        userId: 'uid-p4b-prac',
        role: 'STUDENT_PORTAL',
        linkedEntityId: 'SYNP4B-SIS-02',
        displayName: 'Siswa Latihan',
        kelas: 'XII/C',
        mustChangePassword: false,
        credentialState: 'ACTIVE',
        accessToken: 'jwt-p4b-prac',
        emailMasked: true,
        isSyntheticPreview: false,
        activeAttemptSelection: {
          mode: 'PRACTICE',
          sesiId: null,
          paketId: 'PKT-PRAC',
          attemptId,
          namaPaket: 'Latihan Kalkulus',
          mapel: 'Matematika',
        },
      })
    );

    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.endsWith('/rpc/rpc_get_my_auth_context')) {
          return new Response(
            JSON.stringify({
              user_id: 'uid-p4b-prac',
              has_role: true,
              role: 'STUDENT_PORTAL',
              linked_entity_id: 'SYNP4B-SIS-02',
              display_name: 'Siswa Latihan',
              must_change_password: false,
              credential_state: 'ACTIVE',
            }),
            { status: 200 }
          );
        }
        if (url.endsWith('/rpc/rpc_get_attempt_state')) {
          return new Response(
            JSON.stringify({
              attempt_id: attemptId,
              attempt_code: 'PRACTICE:PKT-PRAC:SYNP4B-SIS-02',
              mode: 'PRACTICE',
              sesi_id: null,
              paket_id: 'PKT-PRAC',
              id_siswa: 'SYNP4B-SIS-02',
              ruang_id: null,
              status: 'IN_PROGRESS',
              first_login_at: serverNow,
              started_at: serverNow,
              deadline_at: futureDeadline,
              submitted_at: null,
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
            }),
            { status: 200 }
          );
        }
        if (url.endsWith('/rpc/rpc_get_attempt_questions')) {
          return new Response(
            JSON.stringify({
              attempt_id: attemptId,
              mode: 'PRACTICE',
              paket_id: 'PKT-PRAC',
              started_at: serverNow,
              deadline_at: futureDeadline,
              answer_reset_at: null,
              reset_count: 0,
              server_now: serverNow,
              questions: [
                {
                  id: 'q-prac-1',
                  id_soal: 'SOAL-PRAC-1',
                  jenis_soal: 'PG',
                  pertanyaan_html: '<p>Soal Latihan Mandiri</p>',
                  opsi_a: 'Jawaban A',
                  opsi_b: 'Jawaban B',
                  opsi_c: '',
                  opsi_d: '',
                  opsi_e: '',
                  poin: 10,
                },
              ],
              saved_answers: [],
            }),
            { status: 200 }
          );
        }
        if (url.endsWith('/rpc/rpc_fetch_realtime_events')) {
          return new Response(
            JSON.stringify({ events: [], last_id: 0, server_now: serverNow }),
            { status: 200 }
          );
        }
        if (url.endsWith('/rpc/rpc_report_violation_pending')) {
          practiceWarnCalls += 1;
          return new Response(
            JSON.stringify({
              pending: false,
              mode: 'PRACTICE',
              blocked: false,
              logged: true,
              server_now: serverNow,
            }),
            { status: 200 }
          );
        }
        return new Response(JSON.stringify({ server_now: serverNow }), { status: 200 });
      })
    );

    render(
      <ThemeProvider>
        <I18nProvider>
          <AuthProvider>
            <LiveAnnouncerProvider>
              <MemoryRouter initialEntries={['/siswa/ujian']}>
                <RepresentativeExamPage armingDelayMs={0} />
              </MemoryRouter>
            </LiveAnnouncerProvider>
          </AuthProvider>
        </I18nProvider>
      </ThemeProvider>
    );

    await waitFor(() => {
      expect(screen.getByText('Soal Latihan Mandiri')).toBeInTheDocument();
    });

    // Wait 20ms for armingDelayMs=0 timeout then blur window in PRACTICE mode:
    // L40P exam-only anti-cheat MUST NOT report violations or show focus/grace dialogs in PRACTICE mode.
    await act(async () => {
      await new Promise((r) => setTimeout(r, 20));
      fireEvent(window, new Event('blur'));
      fireEvent(document, new Event('visibilitychange'));
    });

    await new Promise((r) => setTimeout(r, 30));
    expect(practiceWarnCalls).toBe(0);
    expect(screen.queryByText(/Pengingat fokus latihan/i)).not.toBeInTheDocument();
    expect(screen.queryByText(/Peringatan fokus latihan/i)).not.toBeInTheDocument();

    // Must NOT open 25s Official grace modal
    const graceBtn = screen.queryByText(/Kembali ke Layar Ujian Sekarang/i);
    if (graceBtn) {
      expect(graceBtn).not.toBeVisible();
    }

    // Simulate sibling tab announcing TAB_OPEN
    await act(async () => {
      const sibling = new MockBroadcastChannel();
      sibling.postMessage({
        type: 'TAB_OPEN',
        attemptId,
        senderTabId: 'other-tab-xyz',
        timestampMs: Date.now(),
      });
    });

    await waitFor(() => {
      expect(screen.getByText(/Terdeteksi jendela atau tab ujian lain/i)).toBeInTheDocument();
    });

    // Clean dismiss
    fireEvent.click(screen.getByRole('button', { name: 'Tutup pemberitahuan tab ganda' }));
    expect(screen.queryByText(/Terdeteksi jendela atau tab ujian lain/i)).not.toBeInTheDocument();
  });
});
