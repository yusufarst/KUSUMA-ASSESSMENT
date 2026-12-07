import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AttemptGovernanceDialog } from '@/components/proctor/AttemptGovernanceDialog';
import { PracticeReviewDialog } from '@/components/student/PracticeReviewDialog';
import { UnlockAuthorizationCard } from '@/components/unlock/UnlockAuthorizationCard';
import { describeAcxRequest } from '@/lib/acx/acxClient';
import { CLIENT_BUILD_VERSION, InsforgeApiError } from '@/lib/insforge';
import {
  UNLOCK_REASON_OPTIONS,
  adminRotateSessionTokenV2Rpc,
  appendRoomMinutesAddendumRpc,
  isValidUnlockReason,
  recordCatalogExportIntentApi,
  staffRecordFlagReviewRpc,
  staffVerifySubmissionReceiptRpc,
  studentRequestHelpRpc,
} from '@/lib/sl10GovernanceApi';
import { openRealtimeStream, parseRetryAfterMs, type RealtimeStreamEvent, type RealtimeStreamStatus } from '@/lib/sl5/realtimeStream';
import { NON_CHEATING_SIGNAL_LABELS, formatReceiptCodeDisplay } from '@/lib/violationPolicy';

describe('SL10 RC8 Wave 3 — Proctoring Governance, Unlock Reasons, Realtime & Disclosure (Web)', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('validates all 8 structured unlock reason codes and enforces min 5-char note for OTHER_VERIFIED', () => {
    expect(UNLOCK_REASON_OPTIONS).toHaveLength(8);
    for (const opt of UNLOCK_REASON_OPTIONS) {
      if (opt.value === 'OTHER_VERIFIED') {
        expect(isValidUnlockReason(opt.value, '')).toBe(false);
        expect(isValidUnlockReason(opt.value, 'abcd')).toBe(false);
        expect(isValidUnlockReason(opt.value, 'Perangkat cadangan ruang')).toBe(true);
      } else {
        expect(isValidUnlockReason(opt.value)).toBe(true);
      }
    }
    expect(isValidUnlockReason('UNKNOWN_CODE')).toBe(false);
  });

  it('dispatches 0026 governance RPCs and export-intent quota endpoint cleanly', async () => {
    const calls: Array<{ url: string; method: string; body: Record<string, unknown>; headers: Record<string, string> }> = [];

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      const method = (init?.method ?? 'GET').toUpperCase();
      const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
      const headers = (init?.headers ?? {}) as Record<string, string>;
      calls.push({ url, method, body, headers });

      if (url.includes('/rpc/rpc_student_request_help')) {
        return new Response(
          JSON.stringify({ requested: false, coalesced: true, help_id: 'h-1', cooldown_seconds: 42, server_now: '2026-12-07T08:00:00Z' }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      if (url.includes('/rpc/rpc_staff_verify_submission_receipt')) {
        return new Response(
          JSON.stringify({ verified: true, receipt_verification_code: 'RCP-1234-ABCD-5678', id_hasil: 'HASIL-1', server_now: '2026-12-07T08:00:00Z' }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      if (url.includes('/export-intent')) {
        if (body.itemCount === 999) {
          return new Response(
            JSON.stringify({ error: 'EXPORT_QUOTA_EXCEEDED', message: 'Kuota habis.' }),
            { status: 429, headers: { 'Content-Type': 'application/json', 'Retry-After': '180' } }
          );
        }
        return new Response(
          JSON.stringify({ ok: true, paketId: 'PKT-1', mapel: 'MATEMATIKA', format: 'CSV', itemCount: 40, remainingQuota: 19, windowSeconds: 900, recordedAt: '2026-12-07T08:00:00Z' }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      return new Response(
        JSON.stringify({ ok: true, recorded: true, review_id: 'rev-1', attempt_id: '11111111-1111-4111-8111-111111111111', decision_type: 'INSPECTION_NOTE', reason_code: 'CHECK', created_at: '2026-12-07T08:00:00Z', sesi_id: 'S1', token_ttl_seconds: 3600, previous_token_valid_until: '2026-12-07T08:02:00Z', updated_at: '2026-12-07T08:00:00Z', server_now: '2026-12-07T08:00:00Z' }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    });

    await appendRoomMinutesAddendumRpc('tok-w3', { sesiId: 'S1', ruangId: 'R1', addendumNote: 'Koreksi waktu ruang 5 menit' });
    await staffRecordFlagReviewRpc('tok-w3', {
      attemptId: '11111111-1111-4111-8111-111111111111',
      decisionType: 'INSPECTION_NOTE',
      reasonCode: 'CHECK',
      reasonNote: 'Pengawas memverifikasi layar peserta.',
    });
    const helpRes = await studentRequestHelpRpc('tok-w3', { attemptId: '11111111-1111-4111-8111-111111111111', category: 'TEKNIS', messageText: 'Layar berkedip' });
    expect(helpRes.coalesced).toBe(true);
    expect(helpRes.cooldown_seconds).toBe(42);

    const rcpRes = await staffVerifySubmissionReceiptRpc('tok-w3', 'rcp-1234-abcd-5678');
    expect(rcpRes.verified).toBe(true);

    await adminRotateSessionTokenV2Rpc('tok-w3', { sesiId: 'S1', newToken: 'BARU2026', ttlSeconds: 3600, overlapSeconds: 120 });
    expect(calls.some((c) => c.url.includes('/rpc/rpc_append_room_minutes_addendum') && c.body.p_addendum_note === 'Koreksi waktu ruang 5 menit')).toBe(true);
    expect(calls.some((c) => c.url.includes('/rpc/rpc_admin_rotate_session_token_v2') && c.body.p_new_token === 'BARU2026')).toBe(true);

    const expOk = await recordCatalogExportIntentApi('tok-w3', { paketId: 'PKT-1', format: 'CSV', itemCount: 40 });
    expect(expOk.remainingQuota).toBe(19);
    const exportCall = calls.find((c) => c.url.includes('/api/admin/catalog/packages/PKT-1/export-intent'));
    expect(exportCall?.headers['X-Client-Build']).toBe(CLIENT_BUILD_VERSION);

    await expect(
      recordCatalogExportIntentApi('tok-w3', { paketId: 'PKT-1', format: 'CSV', itemCount: 999 })
    ).rejects.toSatisfy((err: unknown) => {
      return err instanceof InsforgeApiError && err.status === 429 && err.code === 'EXPORT_QUOTA_EXCEEDED' && err.recoveryHint.includes('180 detik');
    });
  });

  it('realtimeStream sends X-Client-Build, honors Retry-After on 429/503, and stops as UNAVAILABLE on 426', async () => {
    expect(parseRetryAfterMs('12')).toBe(12_000);
    expect(parseRetryAfterMs('999')).toBe(60_000);
    expect(parseRetryAfterMs('invalid')).toBeNull();

    const sleepWaits: number[] = [];
    const statuses: RealtimeStreamStatus[] = [];
    const events: RealtimeStreamEvent[] = [];
    const sentHeaders: Array<Record<string, string>> = [];
    let attempt = 0;

    const handle = openRealtimeStream({
      channel: 'exam_session:S1:R1',
      getAccessToken: () => 'tok-sse',
      onEvent: (ev) => events.push(ev),
      onStatus: (st) => statuses.push(st),
      random: () => 0,
      sleep: async (ms) => {
        sleepWaits.push(ms);
      },
      fetchImpl: async (_input, init) => {
        attempt += 1;
        sentHeaders.push((init?.headers ?? {}) as Record<string, string>);
        if (attempt === 1) {
          return new Response('', { status: 429, headers: { 'Retry-After': '7' } });
        }
        return new Response('', { status: 426 });
      },
    });

    await waitFor(() => expect(statuses).toContain('UNAVAILABLE'));
    handle.close();

    expect(sentHeaders[0]?.['X-Client-Build']).toBe(CLIENT_BUILD_VERSION);
    expect(sleepWaits[0]).toBe(7_000);
    expect(events.some((e) => e.event === 'client_build_outdated')).toBe(true);
  });

  it('provides human-readable Indonesian ACX labels for 0026 room & governance actions', () => {
    expect(
      describeAcxRequest(
        { kind: 'RPC', target: 'rpc_upsert_room_attendance', method: 'POST' },
        { code: 'CONFIRMATION_REQUIRED', message: 'Konfirmasi diperlukan' }
      ).title
    ).toContain('Catat kehadiran peserta ruang');
    expect(
      describeAcxRequest(
        { kind: 'RPC', target: 'rpc_upsert_room_incident', method: 'POST' },
        { code: 'CONFIRMATION_REQUIRED', message: 'Konfirmasi diperlukan' }
      ).title
    ).toContain('Catat insiden pelaksanaan ruang');
    expect(
      describeAcxRequest(
        { kind: 'RPC', target: 'rpc_admin_rotate_session_token_v2', method: 'POST' },
        { code: 'REAUTH_REQUIRED', message: 'Re-autentikasi diperlukan' }
      ).requiresReauth
    ).toBe(true);
    expect(
      describeAcxRequest(
        { kind: 'RPC', target: 'rpc_staff_record_flag_review', method: 'POST' },
        { code: 'REAUTH_REQUIRED', message: 'Re-autentikasi diperlukan' }
      ).title
    ).toContain('Catat tinjauan pelanggaran atau eskalasi');
  });

  it('PracticeReviewDialog translates OFFICIAL_EXAM_REUSE_BLOCKED, PRACTICE_REVIEW_DISABLED & OFFICIAL_FORBIDDEN cleanly', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch');

    fetchSpy.mockResolvedValueOnce(
      new Response(JSON.stringify({ error: 'OFFICIAL_EXAM_REUSE_BLOCKED', message: 'OFFICIAL_EXAM_REUSE_BLOCKED: blocked' }), {
        status: 403,
        headers: { 'Content-Type': 'application/json' },
      })
    );
    const { rerender } = render(
      <PracticeReviewDialog
        open
        onOpenChange={() => undefined}
        accessToken="tok-pr-1"
        attemptId="11111111-1111-4111-8111-111111111111"
      />
    );
    await waitFor(() => expect(screen.getByText(/dijadwalkan untuk ujian resmi/i)).toBeTruthy());

    fetchSpy.mockResolvedValueOnce(
      new Response(JSON.stringify({ error: 'PRACTICE_REVIEW_DISABLED', message: 'PRACTICE_REVIEW_DISABLED: off' }), {
        status: 403,
        headers: { 'Content-Type': 'application/json' },
      })
    );
    rerender(
      <PracticeReviewDialog
        open
        onOpenChange={() => undefined}
        accessToken="tok-pr-2"
        attemptId="22222222-2222-4222-8222-222222222222"
      />
    );
    await waitFor(() => expect(screen.getByText(/belum mengaktifkan tampilan pembahasan/i)).toBeTruthy());

    fetchSpy.mockResolvedValueOnce(
      new Response(JSON.stringify({ error: 'PRACTICE_REVIEW_OFFICIAL_FORBIDDEN', message: 'PRACTICE_REVIEW_OFFICIAL_FORBIDDEN: no' }), {
        status: 403,
        headers: { 'Content-Type': 'application/json' },
      })
    );
    rerender(
      <PracticeReviewDialog
        open
        onOpenChange={() => undefined}
        accessToken="tok-pr-3"
        attemptId="33333333-3333-4333-8333-333333333333"
      />
    );
    await waitFor(() => expect(screen.getByText(/hanya tersedia untuk latihan mandiri/i)).toBeTruthy());
  });

  it('UnlockAuthorizationCard renders structured unlock reason code and note when recorded', () => {
    render(
      <UnlockAuthorizationCard
        participantName="Budi Santoso"
        issuedClientMs={Date.now()}
        issued={{
          attempt_id: '11111111-1111-4111-8111-111111111111',
          purpose: 'VIOLATION',
          token_code: '654321',
          qr_payload: 'MGU1.654321.0123456789ABCDEF0123456789ABCDEF',
          expires_at: new Date(Date.now() + 90_000).toISOString(),
          ttl_seconds: 90,
          replaced_previous: false,
          credential: 'TOKEN_AND_QR_SINGLE_USE',
          violation_tokens_used: 1,
          reentry_tokens_used: 0,
          reason_code: 'OTHER_VERIFIED',
          reason_note: 'Peramban tablet crash saat ganti jaringan',
          server_now: new Date().toISOString(),
        }}
        onReissue={() => undefined}
        onCancel={() => undefined}
        onClose={() => undefined}
      />
    );
    expect(screen.getByTestId('unlock-reason-badge').textContent).toContain('OTHER_VERIFIED');
    expect(screen.getByTestId('unlock-reason-badge').textContent).toContain('Peramban tablet crash saat ganti jaringan');
  });

  it('AttemptGovernanceDialog loads timeline events and shows re-auth warning on reversal decisions', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(
        JSON.stringify({
          items: [
            {
              id: 'ev-1',
              category: 'VIOLATION',
              event_type: 'TAB_HIDDEN',
              summary: 'Peserta berpindah jendela selama 4 detik',
              actor_role: 'SISWA',
              created_at: '2026-12-07T08:01:00Z',
            },
          ],
          server_now: '2026-12-07T08:05:00Z',
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      )
    );

    render(
      <AttemptGovernanceDialog
        open
        onOpenChange={() => undefined}
        accessToken="tok-gov"
        attemptId="11111111-1111-4111-8111-111111111111"
        idSiswa="SIS-01"
        studentName="Siti Aminah"
        sesiId="SES-1"
        ruangId="R-1"
      />
    );

    await waitFor(() => expect(screen.getByTestId('attempt-timeline-list').textContent).toContain('TAB_HIDDEN'));

    fireEvent.click(screen.getByRole('tab', { name: /Tinjauan & Eskalasi/i }));
    const selectEl = screen.getByLabelText(/Jenis Keputusan Tinjauan/i) as HTMLSelectElement;
    fireEvent.change(selectEl, { target: { value: 'FLAG_REVERSED_FALSE_POSITIVE' } });

    expect(screen.getByText(/Memerlukan Re-Autentikasi Kata Sandi/i)).toBeTruthy();
  });

  it('formatReceiptCodeDisplay and NON_CHEATING_SIGNAL_LABELS return neutral Indonesian labels', () => {
    expect(formatReceiptCodeDisplay('rcp-11aa-22bb-33cc')).toBe('RCP-11AA-22BB-33CC');
    expect(formatReceiptCodeDisplay(null)).toBe('Belum tersedia');
    expect(NON_CHEATING_SIGNAL_LABELS.NETWORK_DROP).toContain('bukan pelanggaran');
    expect(NON_CHEATING_SIGNAL_LABELS.LOW_BATTERY).toContain('bukan pelanggaran');
  });
});
