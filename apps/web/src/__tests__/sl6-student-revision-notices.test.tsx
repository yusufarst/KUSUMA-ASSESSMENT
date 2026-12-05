import { INSFORGE_PUBLIC_CONFIG } from '@/lib/insforge';
import type { ComponentProps } from 'react';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { RevisionNoticeToast } from '@/components/exam/RevisionNoticeToast';
import { LiveAnnouncerProvider } from '@/components/patterns/LiveAnnouncer';
import { RevisionNoticeDeliveryPanel } from '@/components/proctor/RevisionNoticeDeliveryPanel';
import { AuthProvider } from '@/features/auth/AuthContext';
import { I18nProvider } from '@/i18n/I18nContext';
import { resetInMemoryExamStorageForTest } from '@/lib/examStorage';
import { resetServerClockForTest } from '@/lib/serverClock';
import {
  __resetStaffRevisionsForTests,
  getKnownStaffRevisions,
  parseRevisionDeliveryTotals,
  recordStaffRevisionEvents,
} from '@/lib/sl5/revisionNoticeDelivery';
import {
  EMPTY_NOTICE_QUEUE_STATE,
  __resetRevisionNoticeHintsForTests,
  applyLocalResolution,
  applyResolveFailure,
  applyServerNoticeList,
  computeFallbackPollDelayMs,
  computeResolveRetryDelayMs,
  parseNoticeListResponse,
  resolveDisplayNumber,
  selectVisibleNotices,
  signalRevisionNoticeEvents,
} from '@/lib/sl5/studentNotices';
import { ThemeProvider } from '@/lib/theme';
import { RepresentativeExamPage } from '@/pages/student/RepresentativeExamPage';

const BASE = INSFORGE_PUBLIC_CONFIG.baseUrl;
const ATTEMPT = '3f1c2d4e-5a6b-4c7d-8e9f-0a1b2c3d4e5f';
const N1 = '11111111-1111-4111-8111-111111111111';
const N2 = '22222222-2222-4222-8222-222222222222';
const N3 = '33333333-3333-4333-8333-333333333333';
const TITLE = 'Pembaruan soal';
const body = (n: number) => `Terdapat pembaruan pada soal nomor ${n}. Jawaban Anda tetap tersimpan.`;
const ACK = 'Baik, saya mengerti';
const CLOSE = 'Tutup pemberitahuan pembaruan soal';

/** Displayed order on the student's screen: SOAL-010 is "1", SOAL-003 is "2", SOAL-007 is "3". */
const QUESTIONS = [{ id_soal: 'SOAL-010' }, { id_soal: 'SOAL-003' }, { id_soal: 'SOAL-007' }];

type Resolution = 'ACKNOWLEDGED' | 'DISMISSED';
interface ServerNotice {
  notice_id: string;
  id_soal: string;
  display_number: number;
  created_at: string;
  state: 'UNRESOLVED' | Resolution;
}
interface ResolveItem {
  notice_id: string;
  resolution: Resolution;
  client_resolved_at?: string;
  channel?: string;
}

function json(status: number, payload: unknown): Response {
  return new Response(JSON.stringify(payload), { status, headers: { 'Content-Type': 'application/json' } });
}

function notice(id: string, idSoal: string, displayNumber: number, minute: number): ServerNotice {
  return {
    notice_id: id,
    id_soal: idSoal,
    display_number: displayNumber,
    created_at: `2026-11-30T08:${String(minute).padStart(2, '0')}:00.000Z`,
    state: 'UNRESOLVED',
  };
}

/** Boundary mock of the school-local server's LCR notice endpoints (first resolution wins, like the SQL). */
function createNoticeServer(initial: ServerNotice[]) {
  const store = new Map(initial.map((n) => [n.notice_id, { ...n }]));
  const resolveCalls: ResolveItem[][] = [];
  const ctl = {
    getCalls: 0,
    failNextResolves: 0,
    legacy404: false,
    resolveCalls,
    store,
  };
  const toJson = (n: ServerNotice) => ({
    notice_id: n.notice_id,
    id_soal: n.id_soal,
    display_number: n.display_number,
    created_at: n.created_at,
    state: n.state,
    resolved: n.state !== 'UNRESOLVED',
    acknowledged: n.state === 'ACKNOWLEDGED',
    // Server-provided text and staff-only fields must never be rendered by the client.
    title: 'JUDUL SERVER',
    body: 'Terdapat pembaruan pada soal nomor 99. Jawaban Anda tetap tersimpan.',
    change_kind: 'ANSWER_KEY_ONLY',
    reason: 'Kunci jawaban salah, seharusnya C',
    kunci_jawaban: 'C',
    answers_preserved: true,
  });
  const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input));
    const method = (init?.method ?? 'GET').toUpperCase();
    if (url.pathname === `/api/lcr/attempts/${ATTEMPT}/notices` && method === 'GET') {
      ctl.getCalls += 1;
      if (ctl.legacy404) {
        return json(404, { message: `Route GET:${url.pathname} not found`, error: 'Not Found', statusCode: 404 });
      }
      const list = [...store.values()];
      return json(200, {
        attempt_id: ATTEMPT,
        notices: list.map(toJson),
        total: list.length,
        unresolved_count: list.filter((n) => n.state === 'UNRESOLVED').length,
        truncated: false,
        answers_preserved: true,
      });
    }
    if (url.pathname === `/api/lcr/attempts/${ATTEMPT}/notices/resolve` && method === 'POST') {
      const parsed = JSON.parse(String(init?.body ?? '{}')) as { items: ResolveItem[] };
      resolveCalls.push(parsed.items);
      if (ctl.failNextResolves > 0) {
        ctl.failNextResolves -= 1;
        return json(503, { code: 'UPSTREAM_BUSY', message: 'Server sibuk' });
      }
      const results = parsed.items.map((it) => {
        const n = store.get(it.notice_id)!;
        const prev = n.state;
        if (n.state === 'UNRESOLVED') n.state = it.resolution;
        return { ...toJson(n), requested_resolution: it.resolution, idempotent_replay: prev !== 'UNRESOLVED' };
      });
      return json(200, { attempt_id: ATTEMPT, results, applied: results.length });
    }
    return json(200, {});
  });
  return { ctl, fetchMock };
}

function resolutionsFor(calls: ResolveItem[][], id: string): Resolution[] {
  return calls.flat().filter((i) => i.notice_id === id).map((i) => i.resolution);
}

let online = true;

function setOnline(next: boolean) {
  online = next;
  window.dispatchEvent(new Event(next ? 'online' : 'offline'));
}

function renderToast(extra?: Partial<ComponentProps<typeof RevisionNoticeToast>>) {
  return render(
    <div>
      <button type="button">Jawaban A</button>
      <RevisionNoticeToast
        attemptId={ATTEMPT}
        accessToken="jwt-student-notices"
        questions={QUESTIONS}
        controllerOptions={{ random: () => 0 }}
        // Transport isolation: these tests pin the polling/queue behavior; realtime delivery is covered in sl6-web-closure.test.tsx.
        realtimeOpener={null}
        {...extra}
      />
    </div>
  );
}

describe('SL6 F30 — student "Pembaruan soal" notices', () => {
  beforeEach(() => {
    online = true;
    Object.defineProperty(window.navigator, 'onLine', { configurable: true, get: () => online });
    window.sessionStorage.clear();
    __resetRevisionNoticeHintsForTests();
    __resetStaffRevisionsForTests();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    Reflect.deleteProperty(window.navigator, 'onLine');
  });

  it('renders the exact title/body with the number the student SEES (not the server number or server text)', async () => {
    const { fetchMock } = createNoticeServer([notice(N1, 'SOAL-007', 12, 1)]);
    vi.stubGlobal('fetch', fetchMock);
    renderToast();

    const toast = await screen.findByTestId('revision-notice-toast');
    expect(within(toast).getByText(TITLE)).toBeInTheDocument();
    expect(within(toast).getByText(body(3))).toBeInTheDocument();
    expect(toast.textContent).not.toMatch(/nomor 12|nomor 99|JUDUL SERVER|ANSWER_KEY|Kunci|kunci_jawaban/);
    expect(within(toast).getByRole('status')).toHaveAttribute('aria-live', 'polite');
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(screen.queryByRole('alertdialog')).toBeNull();
    // No queue counter for a single notice; no animation classes; no extra glyphs besides the close control.
    expect(toast.textContent).not.toMatch(/dari/);
    expect(toast.innerHTML).not.toMatch(/animate-/);
    expect(toast.querySelectorAll('svg')).toHaveLength(1);
    expect(screen.getByRole('button', { name: CLOSE }).querySelector('svg')).not.toBeNull();

    const [url, init] = fetchMock.mock.calls[0]!;
    expect(String(url)).toBe(`${BASE}/api/lcr/attempts/${ATTEMPT}/notices`);
    expect((init?.method ?? 'GET').toUpperCase()).toBe('GET');
  });

  it('maps display numbers locally and falls back to the server number only when the question is unknown', () => {
    expect(resolveDisplayNumber({ idSoal: 'SOAL-003', serverDisplayNumber: 9 }, QUESTIONS)).toBe(2);
    expect(resolveDisplayNumber({ idSoal: 'SOAL-404', serverDisplayNumber: 2 }, [])).toBe(2);
    expect(resolveDisplayNumber({ idSoal: null, serverDisplayNumber: 3 }, QUESTIONS)).toBe(3);
    // A server number that cannot exist on this screen is never shown.
    expect(resolveDisplayNumber({ idSoal: 'SOAL-404', serverDisplayNumber: 40 }, QUESTIONS)).toBeNull();
    expect(resolveDisplayNumber({ idSoal: null, serverDisplayNumber: null }, QUESTIONS)).toBeNull();

    const parsed = parseNoticeListResponse({
      notices: [
        { notice_id: N1, id_soal: 'SOAL-003', display_number: 2, state: 'UNRESOLVED', reason: 'x', change_kind: 'y' },
        { notice_id: 'not-a-uuid', id_soal: 'SOAL-1', display_number: 1 },
      ],
    });
    expect(parsed.notices).toEqual([
      { noticeId: N1, idSoal: 'SOAL-003', serverDisplayNumber: 2, createdAt: null, resolved: false },
    ]);
  });

  it('"Baik, saya mengerti" persists ACKNOWLEDGED and X persists DISMISSED (distinct, never conflated)', async () => {
    const user = userEvent.setup();
    const { ctl, fetchMock } = createNoticeServer([notice(N1, 'SOAL-010', 1, 1), notice(N2, 'SOAL-003', 2, 2)]);
    vi.stubGlobal('fetch', fetchMock);
    renderToast();

    await screen.findByText(body(1));
    await user.click(screen.getByRole('button', { name: ACK }));
    await screen.findByText(body(2));
    await user.click(screen.getByRole('button', { name: CLOSE }));
    await waitFor(() => expect(screen.queryByTestId('revision-notice-toast')).toBeNull());

    expect(resolutionsFor(ctl.resolveCalls, N1)).toEqual(['ACKNOWLEDGED']);
    expect(resolutionsFor(ctl.resolveCalls, N2)).toEqual(['DISMISSED']);
    const first = ctl.resolveCalls[0]![0]!;
    expect(first.channel).toBe('ONLINE');
    expect(first.client_resolved_at).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
    expect(Object.keys(first).sort()).toEqual(['channel', 'client_resolved_at', 'notice_id', 'resolution']);
    const postUrls = fetchMock.mock.calls
      .filter(([, init]) => (init?.method ?? 'GET').toUpperCase() === 'POST')
      .map(([u]) => String(u));
    expect(new Set(postUrls)).toEqual(new Set([`${BASE}/api/lcr/attempts/${ATTEMPT}/notices/resolve`]));
    expect(ctl.store.get(N1)!.state).toBe('ACKNOWLEDGED');
    expect(ctl.store.get(N2)!.state).toBe('DISMISSED');
  });

  it('never auto-dismisses: the toast stays after many minutes of fake time (polls included)', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const { ctl, fetchMock } = createNoticeServer([notice(N1, 'SOAL-003', 2, 1)]);
    vi.stubGlobal('fetch', fetchMock);
    renderToast();
    await screen.findByText(body(2));

    await act(async () => {
      await vi.advanceTimersByTimeAsync(20 * 60_000);
    });
    expect(screen.getByText(body(2))).toBeInTheDocument();
    expect(ctl.resolveCalls).toHaveLength(0);
    // Bounded fallback poll ran (45–90 s cadence): at most 20 min / 45 s ≈ 26 extra fetches.
    expect(ctl.getCalls).toBeGreaterThan(1);
    expect(ctl.getCalls).toBeLessThanOrEqual(1 + Math.ceil((20 * 60_000) / 45_000));
  });

  it('queues several notices one at a time ("1 dari N") and resolves every durable identity', async () => {
    const user = userEvent.setup();
    const { ctl, fetchMock } = createNoticeServer([
      notice(N3, 'SOAL-007', 3, 3),
      notice(N1, 'SOAL-010', 1, 1),
      notice(N2, 'SOAL-003', 2, 2),
    ]);
    vi.stubGlobal('fetch', fetchMock);
    renderToast();

    const toast = await screen.findByTestId('revision-notice-toast');
    expect(within(toast).getByText('1 dari 3')).toBeInTheDocument();
    expect(within(toast).getByText(body(1))).toBeInTheDocument(); // chronological
    await user.click(screen.getByRole('button', { name: ACK }));
    await screen.findByText('1 dari 2');
    expect(screen.getByText(body(2))).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: CLOSE }));
    await screen.findByText(body(3));
    expect(screen.queryByText(/dari/)).toBeNull();
    await user.click(screen.getByRole('button', { name: ACK }));
    await waitFor(() => expect(screen.queryByTestId('revision-notice-toast')).toBeNull());

    expect(resolutionsFor(ctl.resolveCalls, N1)).toEqual(['ACKNOWLEDGED']);
    expect(resolutionsFor(ctl.resolveCalls, N2)).toEqual(['DISMISSED']);
    expect(resolutionsFor(ctl.resolveCalls, N3)).toEqual(['ACKNOWLEDGED']);
    expect([...ctl.store.values()].every((n) => n.state !== 'UNRESOLVED')).toBe(true);
  });

  it('resolved notices do not reappear after refetch, a stale list response, or a page refresh', async () => {
    const user = userEvent.setup();
    const { ctl, fetchMock } = createNoticeServer([notice(N1, 'SOAL-003', 2, 1)]);
    vi.stubGlobal('fetch', fetchMock);
    const view = renderToast();
    await screen.findByText(body(2));
    await user.click(screen.getByRole('button', { name: ACK }));
    await waitFor(() => expect(screen.queryByTestId('revision-notice-toast')).toBeNull());

    // Reconnect catch-up refetch: server says ACKNOWLEDGED -> stays hidden.
    const before = ctl.getCalls;
    act(() => setOnline(true));
    await waitFor(() => expect(ctl.getCalls).toBeGreaterThan(before));
    expect(screen.queryByTestId('revision-notice-toast')).toBeNull();

    // Pure guard: a stale list (fetched before the confirmation) cannot resurrect a confirmed notice.
    let s = applyServerNoticeList(EMPTY_NOTICE_QUEUE_STATE, {
      notices: [{ noticeId: N1, idSoal: 'SOAL-003', serverDisplayNumber: 2, createdAt: null, resolved: true }],
      truncated: false,
    });
    s = applyServerNoticeList(s, {
      notices: [{ noticeId: N1, idSoal: 'SOAL-003', serverDisplayNumber: 2, createdAt: null, resolved: false }],
      truncated: false,
    });
    expect(selectVisibleNotices(s)).toHaveLength(0);

    // Simulated refresh (unmount + fresh mount): server state is authoritative.
    view.unmount();
    renderToast();
    await waitFor(() => expect(ctl.getCalls).toBeGreaterThan(before + 1));
    expect(screen.queryByTestId('revision-notice-toast')).toBeNull();
    expect(resolutionsFor(ctl.resolveCalls, N1)).toEqual(['ACKNOWLEDGED']);
  });

  it('offline -> online triggers a catch-up fetch, and an offline choice is replayed with OFFLINE_QUEUE', async () => {
    const user = userEvent.setup();
    const { ctl, fetchMock } = createNoticeServer([notice(N1, 'SOAL-010', 1, 1)]);
    vi.stubGlobal('fetch', fetchMock);
    renderToast();
    await screen.findByText(body(1));

    act(() => setOnline(false));
    await user.click(screen.getByRole('button', { name: CLOSE }));
    // Queued locally (hidden optimistically), nothing sent while offline.
    expect(screen.queryByTestId('revision-notice-toast')).toBeNull();
    expect(ctl.resolveCalls).toHaveLength(0);

    // A new revision arrives server-side while the device is offline.
    ctl.store.set(N2, notice(N2, 'SOAL-007', 3, 2));
    const getsBefore = ctl.getCalls;
    act(() => setOnline(true));

    await waitFor(() => expect(ctl.getCalls).toBeGreaterThan(getsBefore));
    await screen.findByText(body(3));
    await waitFor(() => expect(resolutionsFor(ctl.resolveCalls, N1)).toEqual(['DISMISSED']));
    expect(ctl.resolveCalls.flat().find((i) => i.notice_id === N1)!.channel).toBe('OFFLINE_QUEUE');
    expect(screen.queryByText(body(1))).toBeNull();
  });

  it('on a failed resolve the toast is kept and the same choice is retried with bounded backoff', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
    const { ctl, fetchMock } = createNoticeServer([notice(N1, 'SOAL-003', 2, 1)]);
    ctl.failNextResolves = 1;
    vi.stubGlobal('fetch', fetchMock);
    renderToast();
    await screen.findByText(body(2));

    await user.click(screen.getByRole('button', { name: ACK }));
    await waitFor(() => expect(ctl.resolveCalls).toHaveLength(1));
    // Server did not confirm -> the notice is shown again.
    await screen.findByText(body(2));

    await act(async () => {
      await vi.advanceTimersByTimeAsync(2_500);
    });
    await waitFor(() => expect(ctl.resolveCalls).toHaveLength(2));
    await waitFor(() => expect(screen.queryByTestId('revision-notice-toast')).toBeNull());
    expect(resolutionsFor(ctl.resolveCalls, N1)).toEqual(['ACKNOWLEDGED', 'ACKNOWLEDGED']);

    // Backoff is bounded (2 s doubling, capped at 60 s) and the fallback poll stays within 45–90 s.
    expect(computeResolveRetryDelayMs(1, () => 0.5)).toBe(2_000);
    expect(computeResolveRetryDelayMs(30, () => 1)).toBeLessThanOrEqual(72_000);
    expect(computeFallbackPollDelayMs(() => 0)).toBe(45_000);
    expect(computeFallbackPollDelayMs(() => 1)).toBe(90_000);
    let st = applyServerNoticeList(EMPTY_NOTICE_QUEUE_STATE, {
      notices: [{ noticeId: N1, idSoal: 'S', serverDisplayNumber: 1, createdAt: null, resolved: false }],
      truncated: false,
    });
    st = applyLocalResolution(st, N1, 'DISMISSED', { nowMs: 0, online: true });
    for (let i = 0; i < 20; i += 1) st = applyResolveFailure(st, [N1], 0, () => 0.5);
    expect(st.pending[N1]!.nextAttemptAtMs).toBe(Number.POSITIVE_INFINITY); // no unbounded auto-retry storm
    expect(selectVisibleNotices(st)).toHaveLength(1);
  });

  it('legacy backend 404 renders nothing, throws nothing and stops requesting', async () => {
    const errSpy = vi.spyOn(console, 'error');
    const { ctl, fetchMock } = createNoticeServer([notice(N1, 'SOAL-003', 2, 1)]);
    ctl.legacy404 = true;
    vi.stubGlobal('fetch', fetchMock);
    renderToast();
    await waitFor(() => expect(ctl.getCalls).toBe(1));
    await act(async () => {
      await Promise.resolve();
    });
    expect(screen.queryByTestId('revision-notice-toast')).toBeNull();
    act(() => setOnline(true));
    act(() => {
      document.dispatchEvent(new Event('visibilitychange'));
    });
    await act(async () => {
      await Promise.resolve();
    });
    expect(ctl.getCalls).toBe(1);
    expect(screen.getByText('Jawaban A')).toBeInTheDocument();
    expect(errSpy).not.toHaveBeenCalled();
  });

  it('does not take focus when it appears', async () => {
    const { fetchMock } = createNoticeServer([notice(N1, 'SOAL-003', 2, 1)]);
    vi.stubGlobal('fetch', fetchMock);
    renderToast();
    const answer = screen.getByText('Jawaban A');
    answer.focus();
    expect(document.activeElement).toBe(answer);
    const toast = await screen.findByTestId('revision-notice-toast');
    expect(document.activeElement).toBe(answer);
    expect(toast.contains(document.activeElement)).toBe(false);
    expect(toast.querySelector('[autofocus]')).toBeNull();
  });

  it('is keyboard operable: Tab reaches X and "Baik, saya mengerti"; Enter and Space activate them', async () => {
    const user = userEvent.setup();
    const { ctl, fetchMock } = createNoticeServer([notice(N1, 'SOAL-010', 1, 1), notice(N2, 'SOAL-007', 3, 2)]);
    vi.stubGlobal('fetch', fetchMock);
    renderToast();
    await screen.findByText(body(1));
    const answer = screen.getByText('Jawaban A');
    answer.focus();

    await user.tab();
    expect(document.activeElement).toBe(screen.getByRole('button', { name: CLOSE }));
    await user.tab();
    expect(document.activeElement).toBe(screen.getByRole('button', { name: ACK }));
    await user.keyboard('{Enter}');
    await screen.findByText(body(3));
    expect(resolutionsFor(ctl.resolveCalls, N1)).toEqual(['ACKNOWLEDGED']);

    screen.getByRole('button', { name: CLOSE }).focus();
    await user.keyboard(' ');
    await waitFor(() => expect(screen.queryByTestId('revision-notice-toast')).toBeNull());
    expect(resolutionsFor(ctl.resolveCalls, N2)).toEqual(['DISMISSED']);
  });

  it('realtime hints from the outbox trigger one catch-up fetch per new question_revised event', async () => {
    const { ctl, fetchMock } = createNoticeServer([]);
    vi.stubGlobal('fetch', fetchMock);
    renderToast();
    await waitFor(() => expect(ctl.getCalls).toBe(1));
    await new Promise((r) => setTimeout(r, 1_050)); // hint spacing (>= 1 s since the last fetch)

    ctl.store.set(N1, notice(N1, 'SOAL-003', 2, 1));
    const ev = { id: 41, event_name: 'question_revised', payload: { notice_id: N1, display_number: 2 } };
    act(() => {
      expect(signalRevisionNoticeEvents(ATTEMPT, [ev])).toBe(true);
    });
    await screen.findByText(body(2));
    expect(ctl.getCalls).toBe(2);
    // The same event re-delivered by the outbox poll does not cause another fetch.
    expect(signalRevisionNoticeEvents(ATTEMPT, [ev])).toBe(false);
    expect(signalRevisionNoticeEvents(ATTEMPT, [{ id: 42, event_name: 'heartbeat', payload: {} }])).toBe(false);
  });

  it('realtime stream (SSE) is the primary delivery path: its event triggers the catch-up fetch and relaxes polling', async () => {
    const { ctl, fetchMock } = createNoticeServer([]);
    vi.stubGlobal('fetch', fetchMock);
    const opened: Array<{ channel: string; onEvent: (e: { event: string; id: string | null; data: unknown }) => void; onStatus?: (s: string) => void }> = [];
    const close = vi.fn();
    const nudge = vi.fn();
    const realtimeOpener = vi.fn((opts: (typeof opened)[number]) => {
      opened.push(opts);
      return { close, nudge };
    });
    const view = renderToast({ realtimeOpener: realtimeOpener as never });
    await waitFor(() => expect(ctl.getCalls).toBe(1));
    expect(realtimeOpener).toHaveBeenCalledTimes(1);
    expect(opened[0]!.channel).toBe('attempt_control:' + ATTEMPT);

    await new Promise((r) => setTimeout(r, 1_050)); // hint spacing (>= 1 s since the last fetch)
    ctl.store.set(N1, notice(N1, 'SOAL-003', 2, 1));
    act(() => {
      opened[0]!.onStatus?.('OPEN');
    });
    // An event pushed by the server — NOT the 45–90 s poll — makes the toast appear within a couple of seconds.
    await screen.findByText(body(2), undefined, { timeout: 4_000 });
    expect(ctl.getCalls).toBeLessThanOrEqual(3);
    act(() => {
      opened[0]!.onEvent({ event: 'question_revised', id: '1:7', data: { notice_id: N1 } });
    });
    view.unmount();
    expect(close).toHaveBeenCalledTimes(1);
  });

  it('interacting with the toast never fires window blur / visibility events (anti-cheat untouched)', async () => {
    const user = userEvent.setup();
    const { fetchMock } = createNoticeServer([notice(N1, 'SOAL-003', 2, 1)]);
    vi.stubGlobal('fetch', fetchMock);
    const onBlur = vi.fn();
    const onVis = vi.fn();
    window.addEventListener('blur', onBlur);
    document.addEventListener('visibilitychange', onVis);
    try {
      renderToast();
      await screen.findByText(body(2));
      await user.click(screen.getByRole('button', { name: CLOSE }));
      await waitFor(() => expect(screen.queryByTestId('revision-notice-toast')).toBeNull());
      expect(onBlur).not.toHaveBeenCalled();
      expect(onVis).not.toHaveBeenCalled();
    } finally {
      window.removeEventListener('blur', onBlur);
      document.removeEventListener('visibilitychange', onVis);
    }
  });
});

describe('SL6 F30 — notice toast inside the real exam page', () => {
  beforeEach(() => {
    online = true;
    Object.defineProperty(window.navigator, 'onLine', { configurable: true, get: () => online });
    window.sessionStorage.clear();
    resetInMemoryExamStorageForTest();
    resetServerClockForTest();
    __resetRevisionNoticeHintsForTests();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    Reflect.deleteProperty(window.navigator, 'onLine');
  });

  it('shows the student-visible number, acknowledges, and never reports a violation', async () => {
    const user = userEvent.setup();
    const serverNow = new Date().toISOString();
    const deadline = new Date(Date.now() + 30 * 60_000).toISOString();
    let violationReports = 0;
    const resolveCalls: ResolveItem[][] = [];
    let resolved = false;

    window.sessionStorage.setItem(
      'mas-v4-auth-session-v1',
      JSON.stringify({
        mode: 'INSFORGE_LIVE',
        userId: 'uid-f30',
        role: 'SISWA',
        linkedEntityId: 'SIS-F30',
        displayName: 'Siswa F30',
        kelas: 'XI/A',
        mustChangePassword: false,
        credentialState: 'ACTIVE',
        accessToken: 'jwt-f30',
        emailMasked: true,
        isSyntheticPreview: false,
        activeAttemptSelection: {
          mode: 'OFFICIAL',
          sesiId: 'SES-F30',
          paketId: 'PKT-F30',
          attemptId: ATTEMPT,
          namaPaket: 'Paket F30',
          mapel: 'Ekonomi',
        },
      })
    );

    const q = (id: string, text: string) => ({
      id: `id-${id}`,
      id_soal: id,
      jenis_soal: 'PG',
      pertanyaan_html: `<p>${text}</p>`,
      opsi_a: `${text} A`,
      opsi_b: `${text} B`,
      opsi_c: '',
      opsi_d: '',
      opsi_e: '',
      poin: 1,
    });

    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        const method = (init?.method ?? 'GET').toUpperCase();
        if (url.endsWith('/rpc/rpc_get_my_auth_context')) {
          return json(200, {
            user_id: 'uid-f30',
            has_role: true,
            role: 'SISWA',
            linked_entity_id: 'SIS-F30',
            display_name: 'Siswa F30',
            must_change_password: false,
            credential_state: 'ACTIVE',
          });
        }
        if (url.endsWith('/rpc/rpc_get_attempt_state')) {
          return json(200, {
            attempt_id: ATTEMPT,
            mode: 'OFFICIAL',
            sesi_id: 'SES-F30',
            paket_id: 'PKT-F30',
            id_siswa: 'SIS-F30',
            ruang_id: 'R1',
            status: 'IN_PROGRESS',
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
              pending_grace_until: null,
              pending_reason: null,
              is_blocked: false,
              is_stopped: false,
            },
          });
        }
        if (url.endsWith('/rpc/rpc_get_attempt_questions')) {
          return json(200, {
            attempt_id: ATTEMPT,
            mode: 'OFFICIAL',
            paket_id: 'PKT-F30',
            started_at: serverNow,
            deadline_at: deadline,
            answer_reset_at: null,
            reset_count: 0,
            server_now: serverNow,
            // Shuffled order as displayed: SOAL-C is "1", SOAL-A is "2", SOAL-B is "3".
            questions: [q('SOAL-C', 'Gamma'), q('SOAL-A', 'Alpha'), q('SOAL-B', 'Beta')],
            saved_answers: [],
          });
        }
        if (url.endsWith('/rpc/rpc_report_violation_pending')) {
          violationReports += 1;
          return json(200, { pending: false, mode: 'OFFICIAL', server_now: serverNow });
        }
        if (url.endsWith(`/api/lcr/attempts/${ATTEMPT}/notices`) && method === 'GET') {
          return json(200, {
            attempt_id: ATTEMPT,
            notices: [
              {
                notice_id: N1,
                id_soal: 'SOAL-A',
                display_number: 7,
                created_at: serverNow,
                state: resolved ? 'ACKNOWLEDGED' : 'UNRESOLVED',
                resolved,
              },
            ],
            truncated: false,
          });
        }
        if (url.endsWith(`/api/lcr/attempts/${ATTEMPT}/notices/resolve`) && method === 'POST') {
          const items = (JSON.parse(String(init?.body)) as { items: ResolveItem[] }).items;
          resolveCalls.push(items);
          resolved = true;
          return json(200, {
            results: items.map((i) => ({ notice_id: i.notice_id, resolved: true, state: i.resolution })),
          });
        }
        return json(200, {});
      })
    );

    render(
      <ThemeProvider>
        <I18nProvider>
          <LiveAnnouncerProvider>
            <AuthProvider>
              <MemoryRouter initialEntries={['/siswa/ujian']}>
                <RepresentativeExamPage armingDelayMs={0} />
              </MemoryRouter>
            </AuthProvider>
          </LiveAnnouncerProvider>
        </I18nProvider>
      </ThemeProvider>
    );

    await screen.findByRole('heading', { name: /Soal Nomor 1 dari 3/i });
    const toast = await screen.findByTestId('revision-notice-toast');
    expect(within(toast).getByText(body(2))).toBeInTheDocument();
    expect(toast.textContent).not.toMatch(/nomor 7/);
    // Answer selection and navigation remain usable while the toast is shown.
    await user.click(screen.getByLabelText(/Gamma B/i));
    expect(screen.getByRole('heading', { name: /Soal Nomor 1 dari 3/i })).toBeInTheDocument();

    await user.click(within(toast).getByRole('button', { name: ACK }));
    await waitFor(() => expect(screen.queryByTestId('revision-notice-toast')).toBeNull());
    expect(resolveCalls.flat()).toEqual([
      expect.objectContaining({ notice_id: N1, resolution: 'ACKNOWLEDGED', channel: 'ONLINE' }),
    ]);
    expect(violationReports).toBe(0);
    expect(screen.queryByRole('heading', { name: /Peringatan Fokus Layar Ujian/i })).toBeNull();
    fireEvent.click(document.body);
    expect(violationReports).toBe(0);
  });
});

describe('SL6 F30 — staff "Status pemberitahuan" (read-only delivery counts)', () => {
  const REV = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';

  beforeEach(() => {
    window.sessionStorage.clear();
    __resetStaffRevisionsForTests();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  const staffEvent = {
    id: 7,
    event_name: 'question_revised_staff',
    created_at: '2026-11-30T08:00:00.000Z',
    payload: { revision_id: REV, paket_id: 'EKO-11-ASAS26', id_soal: 'SOAL-031', revision_no: 2, affected_in_room: 30 },
  };

  it('records revision ids from staff events (deduplicated) and shows only neutral counts', async () => {
    expect(recordStaffRevisionEvents([staffEvent, { ...staffEvent, id: 8 }])).toBe(true);
    expect(recordStaffRevisionEvents([staffEvent])).toBe(false);
    expect(recordStaffRevisionEvents([{ event_name: 'question_revised_staff', payload: { revision_id: 'x' } }])).toBe(false);
    expect(getKnownStaffRevisions()).toHaveLength(1);

    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = new URL(String(input));
      if (url.pathname === `/api/lcr/revisions/${REV}/delivery`) {
        return json(200, {
          ok: true,
          revision_id: REV,
          scope: 'PROCTOR_ASSIGNED_ROOMS',
          change_kind: 'ANSWER_KEY_ONLY',
          totals: {
            notices: 30,
            retrieved_by_client: 28,
            acknowledged_by_student: 20,
            dismissed_by_student: 5,
            unresolved: 5,
            pending_acknowledgement: 10,
          },
          rows: [{ id_siswa: 'SIS-SECRET-1', state: 'ACKNOWLEDGED' }],
        });
      }
      return json(200, {});
    });
    vi.stubGlobal('fetch', fetchMock);
    render(<RevisionNoticeDeliveryPanel accessToken="jwt-proctor" />);

    const region = await screen.findByRole('region', { name: 'Status pemberitahuan' });
    await within(region).findByText('28');
    const text = region.textContent ?? '';
    expect(text).toMatch(/Terkirim\s*30/);
    expect(text).toMatch(/Diterima perangkat\s*28/);
    expect(text).toMatch(/Dipahami\s*20/);
    expect(text).toMatch(/Ditutup \(X\)\s*5/);
    expect(text).toMatch(/Belum ditanggapi\s*5/);
    expect(text).not.toMatch(/ANSWER_KEY|SIS-SECRET/);
    expect(parseRevisionDeliveryTotals({ ok: false, error_code: 'LCR_SUBJECT_FORBIDDEN' })).toBeNull();
  });

  it('renders nothing on a legacy backend (404) or when the revision is outside the proctor rooms (403)', async () => {
    recordStaffRevisionEvents([staffEvent]);
    let status = 404;
    const fetchMock = vi.fn(async () =>
      status === 404
        ? json(404, { message: 'Route not found', error: 'Not Found', statusCode: 404 })
        : json(403, { code: 'LCR_SUBJECT_FORBIDDEN', message: 'Status pengiriman revisi ditolak.' })
    );
    vi.stubGlobal('fetch', fetchMock);
    // Count only this panel's delivery requests: unrelated late requests from earlier tests' unmounted pages share the
    // global fetch stub and made the raw call count timing-dependent under load.
    const deliveryCalls = () => (fetchMock.mock.calls as unknown as unknown[][]).filter((call) => String(call[0]).includes('/delivery')).length;
    const first = render(<RevisionNoticeDeliveryPanel accessToken="jwt-proctor" />);
    await waitFor(() => expect(deliveryCalls()).toBe(1));
    await waitFor(() => expect(first.container).toBeEmptyDOMElement());
    first.unmount();

    status = 403;
    const second = render(<RevisionNoticeDeliveryPanel accessToken="jwt-proctor" />);
    await waitFor(() => expect(deliveryCalls()).toBe(2));
    await waitFor(() => expect(second.container).toBeEmptyDOMElement());
  });
});
