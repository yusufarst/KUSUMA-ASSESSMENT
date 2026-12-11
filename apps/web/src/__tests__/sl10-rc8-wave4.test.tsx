import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AppProviders, AppRoutes } from '@/App';
import { OptionCard } from '@/components/exam/OptionCard';
import { resetInMemoryExamStorageForTest } from '@/lib/examStorage';
import {
  buildDisplayedOptionEntries,
  resolveCanonicalOptionForDisplayKey,
} from '@/lib/questionPresentation';
import { resetServerClockForTest } from '@/lib/serverClock';
import { staffSetQuestionPresentationRpc } from '@/lib/sl10GovernanceApi';
import type { LiveExamQuestion } from '@/types/domain';

const ATTEMPT_ID = '47474747-4747-4747-8747-474747474701';
const Q_UUID = '47474747-4747-4747-8747-474747474702';

function makePgQuestion(overrides?: Partial<LiveExamQuestion>): LiveExamQuestion {
  return {
    id: Q_UUID,
    id_soal: 'SOAL-W4-01',
    jenis_soal: 'PG',
    pertanyaan_html: '<p>Pilih opsi C asli</p>',
    opsi_a: 'Teks A asli',
    opsi_b: 'Teks B asli',
    opsi_c: 'Teks C asli',
    opsi_d: 'Teks D asli',
    opsi_e: '',
    poin: 1,
    ...overrides,
  };
}

describe('SL10 RC8 Wave 4 — Canonical Option Order, Stimulus Groups & Keyboard Mapping (Web)', () => {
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

  it('preserves canonical order for legacy questions (no option_order) and BS questions even if option_order is present', () => {
    const legacyEntries = buildDisplayedOptionEntries(makePgQuestion());
    expect(legacyEntries.map((e) => [e.displayLetter, e.canonicalLetter])).toEqual([
      ['A', 'A'],
      ['B', 'B'],
      ['C', 'C'],
      ['D', 'D'],
    ]);

    const bsEntries = buildDisplayedOptionEntries(
      makePgQuestion({
        jenis_soal: 'BS',
        option_order: ['D', 'C', 'B', 'A'],
      })
    );
    expect(bsEntries.map((e) => [e.displayLetter, e.canonicalLetter])).toEqual([
      ['A', 'A'],
      ['B', 'B'],
      ['C', 'C'],
      ['D', 'D'],
    ]);
  });

  it('maps two different student option permutations to the exact same canonical letter for identical option text and reconciles LCR edits', () => {
    const p1 = buildDisplayedOptionEntries(makePgQuestion({ option_order: ['C', 'A', 'D', 'B'] }));
    const p2 = buildDisplayedOptionEntries(makePgQuestion({ option_order: ['B', 'D', 'A', 'C'] }));

    // Student 1 sees Teks C asli at slot A; Student 2 sees Teks C asli at slot D; BOTH record canonical 'C'
    expect(p1[0]).toEqual({ displayLetter: 'A', canonicalLetter: 'C', text: 'Teks C asli' });
    expect(p2[3]).toEqual({ displayLetter: 'D', canonicalLetter: 'C', text: 'Teks C asli' });

    // Reconcile removed D & newly added E via LCR cleanly
    const reconciled = buildDisplayedOptionEntries(
      makePgQuestion({
        opsi_d: '',
        opsi_e: 'Teks E baru',
        option_order: ['C', 'A', 'D', 'B'],
      })
    );
    expect(reconciled.map((e) => [e.displayLetter, e.canonicalLetter])).toEqual([
      ['A', 'C'],
      ['B', 'A'],
      ['C', 'B'],
      ['D', 'E'],
    ]);
  });

  it('resolveCanonicalOptionForDisplayKey translates keyboard slot A/1 to the visual slot canonical letter', () => {
    const entries = buildDisplayedOptionEntries(makePgQuestion({ option_order: ['C', 'A', 'D', 'B'] }));
    expect(resolveCanonicalOptionForDisplayKey(entries, 'a')).toBe('C');
    expect(resolveCanonicalOptionForDisplayKey(entries, '1')).toBe('C');
    expect(resolveCanonicalOptionForDisplayKey(entries, 'B')).toBe('A');
    expect(resolveCanonicalOptionForDisplayKey(entries, '4')).toBe('B');
    expect(resolveCanonicalOptionForDisplayKey(entries, 'e')).toBeNull();
  });

  it('OptionCard renders visual display letter while preserving data-canonical-option', () => {
    const { container } = render(
      <OptionCard
        inputId="q1-opt-C"
        groupName="q1"
        type="PG"
        letter="A"
        canonicalOptionId="C"
        labelText="Teks C asli"
        checked={false}
        onToggle={() => undefined}
        fontSize="standard"
        script="latin"
        lang="id"
      />
    );
    const label = container.querySelector('label[data-canonical-option="C"]');
    expect(label).not.toBeNull();
    expect(label?.textContent).toContain('A');
    expect(label?.textContent).toContain('Teks C asli');
  });

  it('staffSetQuestionPresentationRpc sends expected RPC payload', async () => {
    const captured: Array<{ url: string; body: Record<string, unknown> }> = [];
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
      captured.push({ url, body });
      return new Response(
        JSON.stringify({
          updated: true,
          question_id: Q_UUID,
          paket_id: 'PKT-W4',
          id_soal: 'SOAL-W4-01',
          option_shuffle_mode: 'FIXED',
          stimulus_group_id: 'STIM-01',
          stimulus_order: 2,
          server_now: '2026-12-07T09:00:00Z',
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    });

    const res = await staffSetQuestionPresentationRpc('tok-w4', {
      questionId: Q_UUID,
      optionShuffleMode: 'FIXED',
      stimulusGroupId: 'STIM-01',
      stimulusOrder: 2,
    });
    expect(res.updated).toBe(true);
    expect(captured[0]?.url).toContain('/rpc/rpc_staff_set_question_presentation');
    expect(captured[0]?.body).toEqual({
      p_question_id: Q_UUID,
      p_option_shuffle_mode: 'FIXED',
      p_stimulus_group_id: 'STIM-01',
      p_stimulus_order: 2,
    });
  });

  it('RepresentativeExamPage renders shuffled visual slot A for opsi_c and persists canonical answer C via rpc_save_answer_batch', async () => {
    const serverNow = new Date().toISOString();
    const deadline = new Date(Date.now() + 30 * 60 * 1000).toISOString();
    const saveCalls: Array<Record<string, unknown>> = [];

    window.sessionStorage.setItem(
      'mas-v4-auth-session-v1',
      JSON.stringify({
        mode: 'INSFORGE_LIVE',
        userId: 'uid-w4',
        role: 'SISWA',
        linkedEntityId: 'SIS-W4',
        displayName: 'Siswa Wave 4',
        kelas: 'XII-A',
        mustChangePassword: false,
        credentialState: 'ACTIVE',
        accessToken: 'jwt-w4',
        emailMasked: true,
        isSyntheticPreview: false,
        activeAttemptSelection: {
          mode: 'OFFICIAL',
          sesiId: 'SES-W4',
          paketId: 'PKT-W4',
          attemptId: ATTEMPT_ID,
          namaPaket: 'Paket Wave 4',
          mapel: 'Matematika',
        },
      })
    );

    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
        const json = (status: number, payload: unknown) =>
          new Response(JSON.stringify(payload), { status, headers: { 'Content-Type': 'application/json' } });

        if (url.endsWith('/rpc/rpc_get_my_auth_context')) {
          return json(200, {
            user_id: 'uid-w4',
            has_role: true,
            role: 'SISWA',
            linked_entity_id: 'SIS-W4',
            display_name: 'Siswa Wave 4',
            must_change_password: false,
            credential_state: 'ACTIVE',
          });
        }
        if (url.endsWith('/rpc/rpc_get_attempt_state')) {
          return json(200, {
            attempt_id: ATTEMPT_ID,
            attempt_code: 'SES-W4:PKT-W4:SIS-W4',
            mode: 'OFFICIAL',
            sesi_id: 'SES-W4',
            paket_id: 'PKT-W4',
            id_siswa: 'SIS-W4',
            ruang_id: 'RNG-1',
            status: 'IN_PROGRESS',
            first_login_at: serverNow,
            started_at: serverNow,
            deadline_at: deadline,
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
          });
        }
        if (url.endsWith('/rpc/rpc_get_attempt_questions')) {
          return json(200, {
            attempt_id: ATTEMPT_ID,
            mode: 'OFFICIAL',
            paket_id: 'PKT-W4',
            started_at: serverNow,
            deadline_at: deadline,
            answer_reset_at: null,
            reset_count: 0,
            presentation_version: 1,
            server_now: serverNow,
            questions: [
              {
                id: Q_UUID,
                id_soal: 'SOAL-W4-01',
                jenis_soal: 'PG',
                pertanyaan_html: '<p>Pilih opsi C asli</p>',
                opsi_a: 'Teks A asli',
                opsi_b: 'Teks B asli',
                opsi_c: 'Teks C asli',
                opsi_d: '',
                opsi_e: '',
                poin: 10,
                option_order: ['C', 'A', 'B'],
                option_shuffle_applied: true,
                stimulus_group_id: 'STIM-WACANA-1',
                stimulus_order: 1,
              },
            ],
            saved_answers: [],
          });
        }
        if (url.endsWith('/rpc/rpc_save_answer_batch')) {
          saveCalls.push(body);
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
            op_id: String(body.p_operation_id ?? 'op-w4'),
            replayed_op: false,
            writer_lease_epoch: typeof body.p_writer_lease_epoch === 'number' ? body.p_writer_lease_epoch : 0,
            reset_count: typeof body.p_expected_reset_count === 'number' ? body.p_expected_reset_count : 0,
            answer_reset_at: (body.p_expected_answer_reset_at as string | null | undefined) ?? null,
            server_now: serverNow,
          });
        }
        if (url.endsWith('/rpc/rpc_fetch_realtime_events')) {
          return json(200, { events: [], last_id: 0, server_now: serverNow });
        }
        return json(200, { server_now: serverNow });
      })
    );

    window.history.pushState({}, '', '/siswa/ujian');
    const { container } = render(
      <AppProviders>
        <MemoryRouter initialEntries={['/siswa/ujian']}>
          <AppRoutes />
        </MemoryRouter>
      </AppProviders>
    );

    await waitFor(() => expect(screen.getByText('Pilih opsi C asli')).toBeInTheDocument());
    expect(screen.getByText('Kelompok Stimulus')).toBeInTheDocument();

    // Slot A (first option label in DOM) must point to canonical C
    const labels = container.querySelectorAll('label[data-canonical-option]');
    expect(labels).toHaveLength(3);
    expect(labels[0]?.getAttribute('data-canonical-option')).toBe('C');
    expect(labels[0]?.textContent).toContain('A');
    expect(labels[0]?.textContent).toContain('Teks C asli');

    fireEvent.click(screen.getByRole('radio', { name: /Teks C asli/i }));
    await waitFor(() => expect(saveCalls.length).toBeGreaterThanOrEqual(1), { timeout: 3000 });
    const answers = saveCalls[0]?.p_answers as Array<{ id_soal: string; legacy_answer?: string; answer_json?: { value?: string } }>;
    expect(answers?.[0]?.id_soal).toBe('SOAL-W4-01');
    expect(answers?.[0]?.legacy_answer).toBe('C');
    expect(answers?.[0]?.answer_json?.value).toBe('C');
  });
});
