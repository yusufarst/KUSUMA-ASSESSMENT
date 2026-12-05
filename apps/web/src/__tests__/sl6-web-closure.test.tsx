import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { AdminSchoolSettingsPanel } from '@/components/admin/AdminSchoolSettingsPanel';
import { AcxConfirmationHost } from '@/components/patterns/AcxConfirmationHost';
import {
  ACX_HEADER_CONFIRM,
  ACX_HEADER_REAUTH,
  __resetAcxStateForTests,
  acxHeadersForRequest,
  buildStaffConfirmation,
  confirmedStaffHandler,
  registerAcxConfirmer,
  runWithStaffConfirmation,
  scopedFormHandler,
  type AcxConfirmationRequest,
  type StaffActionKind,
} from '@/lib/acx/acxClient';
import { SseFrameParser, computeStreamBackoffMs, openRealtimeStream, type RealtimeStreamStatus } from '@/lib/sl5/realtimeStream';
import {
  RevisionNoticeController,
  computeFallbackPollDelayMs,
  computeSafetyNetPollDelayMs,
} from '@/lib/sl5/studentNotices';

afterEach(() => {
  __resetAcxStateForTests();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('SL6 ACX-GATE-01 — explicit pre-confirmation for operational staff actions', () => {
  it('names the action and the affected object, explains consequences and offers an explicit confirm label for every kind', () => {
    const kinds: StaffActionKind[] = ['CREATE', 'EDIT', 'STATUS', 'DELETE', 'ASSIGN', 'BULK', 'TOKEN', 'REORDER', 'DUPLICATE', 'RESOLVE'];
    for (const kind of kinds) {
      const req = buildStaffConfirmation({ kind, action: 'Simpan ruang ujian baru', target: 'R5-ASAS26' });
      expect(req.title).toContain('Simpan ruang ujian baru');
      expect(req.summary).toContain('R5-ASAS26');
      expect(req.consequences.length).toBeGreaterThanOrEqual(2);
      expect(req.consequences.join(' ')).toMatch(/log audit|server/i);
      expect(req.confirmLabel).toBeTruthy();
      expect(req.requiresReauth).toBe(false);
    }
    expect(buildStaffConfirmation({ kind: 'DELETE', action: 'Hapus', target: 'X' }).tone).toBe('destructive');
    expect(buildStaffConfirmation({ kind: 'CREATE', action: 'Simpan', consequences: ['Khusus A.'] }).consequences).toEqual(['Khusus A.']);
  });

  it('Cancel performs no mutation: the handler is never called and no confirmation scope is opened', async () => {
    const seen: AcxConfirmationRequest[] = [];
    registerAcxConfirmer(async (req) => {
      seen.push(req);
      return { confirmed: false };
    });
    const handler = vi.fn();
    await confirmedStaffHandler({ kind: 'DELETE', action: 'Hapus penugasan pengawas', target: 'PEN-1' }, handler)();
    expect(handler).not.toHaveBeenCalled();
    expect(seen).toHaveLength(1);
    expect(seen[0]!.summary).toContain('PEN-1');
    expect(acxHeadersForRequest('POST', 'proctor_assignments', '{}')).toEqual({});
  });

  it('Confirm runs the handler inside ONE confirmed ACX scope bound to that action, and closes the scope afterwards', async () => {
    registerAcxConfirmer(async () => ({ confirmed: true }));
    const headers: Array<Record<string, string>> = [];
    await confirmedStaffHandler({ kind: 'EDIT', action: 'Simpan perubahan ruang ujian', target: 'R5' }, async () => {
      headers.push(acxHeadersForRequest('PATCH', 'rooms', '{"a":1}'));
      headers.push(acxHeadersForRequest('PATCH', 'rooms', '{"a":1}'));
    })();
    expect(headers[0]![ACX_HEADER_CONFIRM]).toBe('true');
    expect(headers[0]!['Idempotency-Key']).toBe(headers[1]!['Idempotency-Key']);
    expect(acxHeadersForRequest('PATCH', 'rooms', '{"a":1}')).toEqual({});
  });

  it('carries a reauthentication password given in the confirmation only for the duration of the scope', async () => {
    registerAcxConfirmer(async () => ({ confirmed: true, reauthPassword: 'rahasia-uji' }));
    let inside: Record<string, string> = {};
    await runWithStaffConfirmation({ kind: 'TOKEN', action: 'Terbitkan kode', target: 'Siswa A' }, () => {
      inside = acxHeadersForRequest('POST', 'rpc', '{}');
    });
    expect(inside[ACX_HEADER_REAUTH]).toBe('rahasia-uji');
    expect(acxHeadersForRequest('POST', 'rpc', '{}')).toEqual({});
  });

  it('prevents duplicate submissions: a second trigger while one confirmation is pending is ignored', async () => {
    let release: (v: { confirmed: boolean }) => void = () => undefined;
    const confirmer = vi.fn(
      () =>
        new Promise<{ confirmed: boolean }>((resolve) => {
          release = resolve;
        })
    );
    registerAcxConfirmer(confirmer);
    const handler = vi.fn();
    const onSubmit = confirmedStaffHandler({ kind: 'CREATE', action: 'Simpan siswa', target: 'S1' }, handler);
    const first = onSubmit();
    const second = onSubmit();
    await second;
    expect(confirmer).toHaveBeenCalledTimes(1);
    release({ confirmed: true });
    await first;
    expect(handler).toHaveBeenCalledTimes(1);
    // Once settled, the same action can be performed again deliberately.
    await Promise.resolve();
    const again = onSubmit();
    release({ confirmed: false });
    await again;
    expect(confirmer).toHaveBeenCalledTimes(2);
    expect(handler).toHaveBeenCalledTimes(1);
  });

  it('calls preventDefault synchronously on form events and passes the event to the handler', async () => {
    registerAcxConfirmer(async () => ({ confirmed: true }));
    const preventDefault = vi.fn();
    const handler = vi.fn((event?: unknown) => {
      void event;
    });
    const p = confirmedStaffHandler({ kind: 'EDIT', action: 'Simpan', target: 'T' }, handler)({ preventDefault } as never);
    expect(preventDefault).toHaveBeenCalledTimes(1);
    await p;
    expect(handler).toHaveBeenCalledWith({ preventDefault });
  });

  it('without a registered host the handler still runs UNSCOPED, so server-side ACX remains the enforcement', async () => {
    let inside: Record<string, string> = { sentinel: 'x' };
    await confirmedStaffHandler({ kind: 'EDIT', action: 'Simpan', target: 'T' }, () => {
      inside = acxHeadersForRequest('PATCH', 'rooms', '{}');
    })();
    expect(inside).toEqual({});
  });

  it('dedicated confirmation forms open the ACX scope without a second dialog (the form itself is the confirmation)', async () => {
    const confirmer = vi.fn(async () => ({ confirmed: true }));
    registerAcxConfirmer(confirmer);
    let inside: Record<string, string> = {};
    await scopedFormHandler({ action: 'Reset sandi Administrator', target: 'ADM-1' }, (event?: unknown) => {
      void event;
      inside = acxHeadersForRequest('POST', 'rpc', '{}');
    })({ preventDefault: () => undefined });
    expect(confirmer).not.toHaveBeenCalled();
    expect(inside[ACX_HEADER_CONFIRM]).toBe('true');
  });
});

describe('SL6 realtime — fetch-based SSE client', () => {
  it('parses frames split across chunks, CRLF, keepalive comments, resync and bad JSON', () => {
    const parser = new SseFrameParser();
    expect(parser.push(': ping\n\nid: 5:1\nevent: question_rev')).toEqual([]);
    const frames = parser.push('ised\r\ndata: {"notice_id":"n1"}\r\n\r\nevent: resync\ndata: {"action":"RELOAD_SNAPSHOT"}\n\nevent: x\ndata: {not json}\n\n');
    expect(frames).toEqual([
      { event: 'question_revised', id: '5:1', data: { notice_id: 'n1' } },
      { event: 'resync', id: null, data: { action: 'RELOAD_SNAPSHOT' } },
      { event: 'x', id: null, data: null },
    ]);
  });

  it('backs off with bounded jitter (1 s … 30 s)', () => {
    for (let i = 0; i < 20; i += 1) {
      const first = computeStreamBackoffMs(1, () => i / 20);
      expect(first).toBeGreaterThanOrEqual(800);
      expect(first).toBeLessThanOrEqual(1200);
    }
    expect(computeStreamBackoffMs(40, () => 1)).toBeLessThanOrEqual(36_000);
    expect(computeStreamBackoffMs(3, () => 0.5)).toBe(4_000);
  });

  function sseResponse(chunks: string[]): Response {
    const enc = new TextEncoder();
    return new Response(
      new ReadableStream({
        start(controller) {
          for (const c of chunks) controller.enqueue(enc.encode(c));
          controller.close();
        },
      }),
      { status: 200, headers: { 'Content-Type': 'text/event-stream' } }
    );
  }

  it('sends the token only in the Authorization header, delivers events and resumes with Last-Event-ID', async () => {
    const requests: Array<{ url: string; headers: Record<string, string> }> = [];
    const events: Array<{ event: string; id: string | null }> = [];
    const statuses: RealtimeStreamStatus[] = [];
    let handle: { close: () => void } | null = null;
    const fetchImpl = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      requests.push({ url: String(input), headers: { ...(init?.headers as Record<string, string>) } });
      if (requests.length === 2) queueMicrotask(() => handle?.close());
      return requests.length === 1
        ? sseResponse([': ok\n\n', 'id: 9:3\nevent: question_revised\ndata: {"notice_id":"n"}\n\n'])
        : sseResponse([': ok\n\n']);
    }) as unknown as typeof fetch;
    handle = openRealtimeStream({
      channel: 'attempt_control:3f1c2d4e-5a6b-4c7d-8e9f-0a1b2c3d4e5f',
      getAccessToken: () => 'jwt-siswa-uji',
      onEvent: (e) => events.push({ event: e.event, id: e.id }),
      onStatus: (s) => statuses.push(s),
      fetchImpl,
      sleep: async () => undefined,
      isOnline: () => true,
    });
    await vi.waitFor(() => expect(requests.length).toBeGreaterThanOrEqual(2));
    expect(requests[0]!.url).toContain('/api/realtime/stream?channel=attempt_control%3A3f1c2d4e');
    expect(requests[0]!.url).not.toContain('jwt-siswa-uji');
    expect(requests[0]!.headers.Authorization).toBe('Bearer jwt-siswa-uji');
    expect(requests[0]!.headers['Last-Event-ID']).toBeUndefined();
    expect(requests[1]!.headers['Last-Event-ID']).toBe('9:3');
    expect(events).toEqual([{ event: 'question_revised', id: '9:3' }]);
    expect(statuses).toContain('OPEN');
    expect(statuses).toContain('RECONNECTING');
  });

  it('stops for good on 404 (legacy backend), 403 (channel not allowed) and an invalid channel', async () => {
    for (const status of [404, 403]) {
      const fetchImpl = vi.fn(async () => new Response('{}', { status })) as unknown as typeof fetch;
      const statuses: RealtimeStreamStatus[] = [];
      openRealtimeStream({
        channel: 'attempt_control:3f1c2d4e-5a6b-4c7d-8e9f-0a1b2c3d4e5f',
        getAccessToken: () => 'jwt',
        onEvent: () => undefined,
        onStatus: (s) => statuses.push(s),
        fetchImpl,
        sleep: async () => undefined,
        isOnline: () => true,
      });
      await vi.waitFor(() => expect(statuses).toContain('UNAVAILABLE'));
      expect(fetchImpl).toHaveBeenCalledTimes(1);
    }
    const never = vi.fn() as unknown as typeof fetch;
    const bad: RealtimeStreamStatus[] = [];
    openRealtimeStream({ channel: 'rahasia:../x', getAccessToken: () => 'jwt', onEvent: () => undefined, onStatus: (s) => bad.push(s), fetchImpl: never });
    await vi.waitFor(() => expect(bad).toContain('UNAVAILABLE'));
    expect(never).not.toHaveBeenCalled();
  });
});

describe('SL6 realtime — healthy stream relaxes polling; unhealthy stream restores the 45–90 s fallback', () => {
  const ATTEMPT = '3f1c2d4e-5a6b-4c7d-8e9f-0a1b2c3d4e5f';

  beforeEach(() => {
    vi.useFakeTimers();
  });

  it('exposes bounded delays: fallback 45–90 s, safety net 180–300 s', () => {
    expect(computeFallbackPollDelayMs(() => 0)).toBe(45_000);
    expect(computeFallbackPollDelayMs(() => 1)).toBe(90_000);
    expect(computeSafetyNetPollDelayMs(() => 0)).toBe(180_000);
    expect(computeSafetyNetPollDelayMs(() => 1)).toBe(300_000);
  });

  it('does not poll every 45–90 s while the stream is healthy, and polls again soon after it degrades', async () => {
    const request = vi.fn(async () => ({ attempt_id: ATTEMPT, notices: [], total: 0, unresolved_count: 0, truncated: false, answers_preserved: true }));
    const controller = new RevisionNoticeController({
      attemptId: ATTEMPT,
      getAccessToken: () => 'jwt',
      request: request as never,
      random: () => 0,
      isOnline: () => true,
      isHidden: () => false,
      storage: null,
    });
    controller.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(request).toHaveBeenCalledTimes(1);

    controller.setRealtimeHealthy(true);
    expect(controller.isRealtimeHealthy()).toBe(true);
    await vi.advanceTimersByTimeAsync(170_000); // would have polled ~3 times under the 45 s fallback
    expect(request).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(20_000); // safety net (180 s) fires
    expect(request).toHaveBeenCalledTimes(2);

    controller.setRealtimeHealthy(false);
    await vi.advanceTimersByTimeAsync(46_000); // fallback restored (45 s)
    expect(request).toHaveBeenCalledTimes(3);
    controller.stop();
  });
});

describe('SL6 — realtimeStream is the only network transport wired for student notices', () => {
  it('uses the dedicated attempt_control channel and never puts the token in the URL', async () => {
    const urls: string[] = [];
    const fetchImpl = vi.fn(async (input: RequestInfo | URL) => {
      urls.push(String(input));
      return new Response('{}', { status: 404 });
    }) as unknown as typeof fetch;
    openRealtimeStream({
      channel: 'attempt_control:3f1c2d4e-5a6b-4c7d-8e9f-0a1b2c3d4e5f',
      getAccessToken: () => 'bearer-secret-value',
      onEvent: () => undefined,
      fetchImpl,
      isOnline: () => true,
    });
    await vi.waitFor(() => expect(urls).toHaveLength(1));
    expect(urls[0]).not.toContain('bearer-secret-value');
    expect(urls[0]).not.toMatch(/[?&](token|access_token|authorization)=/i);
  });
});

describe('SL6 ACX-GATE-01 — a real operational form is wired to the explicit confirmation (not only to the server 428 fallback)', () => {
  const ROWS = [
    { key: 'nama_sekolah', value: 'SMA NEGERI 1 MLATI', description: 'x', updated_at: '2026-11-30T00:00:00Z' },
    { key: 'tahun', value: '2026/2027', description: 'x', updated_at: '2026-11-30T00:00:00Z' },
  ];
  type Rec = { method: string; url: string; headers: Record<string, string> };

  function installSettingsServer(): { mutations: () => Rec[] } {
    const calls: Rec[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init: RequestInit = {}) => {
        const method = String(init.method ?? 'GET').toUpperCase();
        calls.push({ method, url: String(input), headers: { ...((init.headers ?? {}) as Record<string, string>) } });
        return new Response(JSON.stringify(method === 'GET' ? ROWS : []), { status: 200, headers: { 'Content-Type': 'application/json' } });
      })
    );
    return { mutations: () => calls.filter((c) => c.method !== 'GET') };
  }

  it('shows action, object and consequences first; Cancel sends nothing; Confirm sends X-Action-Confirmed with an Idempotency-Key', async () => {
    const server = installSettingsServer();
    render(
      <>
        <AcxConfirmationHost />
        <AdminSchoolSettingsPanel accessToken={'jwt-admin-uji'} />
      </>
    );
    const nama = (await screen.findByLabelText(/Nama Sekolah/)) as HTMLInputElement;
    await waitFor(() => expect(nama.value).toBe('SMA NEGERI 1 MLATI'));
    fireEvent.change(nama, { target: { value: 'SMA NEGERI 1 MLATI (uji)' } });

    const submit = () => fireEvent.submit(nama.closest('form')!);
    submit();
    const dialog = await screen.findByRole('dialog');
    expect(dialog.textContent).toContain('Konfirmasi: Simpan identitas dan pengaturan sekolah');
    expect(dialog.textContent).toContain('Kop resmi dokumen cetak');
    expect(dialog.textContent).toMatch(/Kartu Peserta, Daftar Hadir, dan Berita Acara/);
    expect(server.mutations()).toHaveLength(0); // no side effect before the user decides

    fireEvent.click(screen.getByRole('button', { name: 'Batal' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(server.mutations()).toHaveLength(0); // Cancel performs no mutation

    submit();
    await screen.findByRole('dialog');
    fireEvent.click(screen.getByRole('button', { name: 'Ya, simpan perubahan' }));
    await waitFor(() => expect(server.mutations().length).toBeGreaterThanOrEqual(1));
    const sent = server.mutations()[0]!;
    expect(sent.headers['X-Action-Confirmed']).toBe('true');
    expect(sent.headers['Idempotency-Key']).toBeTruthy();
    expect(sent.headers.Authorization).toBe('Bearer jwt-admin-uji');
  });
});
