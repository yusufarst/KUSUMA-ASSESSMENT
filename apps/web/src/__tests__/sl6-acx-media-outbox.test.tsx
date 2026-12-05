import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  ACX_HEADER_CONFIRM,
  ACX_HEADER_IDEMPOTENCY,
  ACX_HEADER_REAUTH,
  AcxCancelledError,
  __resetAcxStateForTests,
  acxHeadersForRequest,
  registerAcxConfirmer,
  runConfirmedStaffAction,
} from '@/lib/acx/acxClient';
import {
  MEDIA_EXCEPTIONAL_MAX_BYTES,
  MEDIA_STANDARD_MAX_BYTES,
  encodeWithinBudget,
  uploadQuestionMediaVariants,
  validateSourceImage,
  type MediaCanvasEncoder,
} from '@/lib/examMedia';
import { evaluateOutboxBatch, evaluateProctorOutboxBatch } from '@/lib/examOutbox';
import { mutateInsforgeRecords } from '@/lib/insforge';
import { buildSampleTemplateImages } from '@/lib/smartImport/masterDocxTemplate';

const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
  __resetAcxStateForTests();
  vi.restoreAllMocks();
});

type Call = { url: string; headers: Record<string, string>; body: string };
function recordingFetch(responder: (call: Call, n: number) => Response): { calls: Call[] } {
  const calls: Call[] = [];
  globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const call = {
      url: String(input),
      headers: Object.fromEntries(Object.entries((init?.headers ?? {}) as Record<string, string>).map(([k, v]) => [k.toLowerCase(), v])),
      body: String(init?.body ?? ''),
    };
    calls.push(call);
    return responder(call, calls.length);
  }) as typeof fetch;
  return { calls };
}
const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

describe('SL6A ACX client adaptor (server-enforced confirmation, idempotency, reauth)', () => {
  it('adds no ACX headers outside a confirmed scope and deterministic keys inside one', async () => {
    expect(acxHeadersForRequest('POST', 'questions', '{}')).toEqual({});
    await runConfirmedStaffAction({ action: 'Simpan soal' }, async () => {
      const a = acxHeadersForRequest('POST', 'questions', '{"x":1}');
      const b = acxHeadersForRequest('POST', 'questions', '{"x":1}');
      const c = acxHeadersForRequest('POST', 'questions', '{"x":2}');
      expect(a[ACX_HEADER_CONFIRM.toLowerCase() as never] ?? a[ACX_HEADER_CONFIRM]).toBe('true');
      expect(a[ACX_HEADER_IDEMPOTENCY]).toBe(b[ACX_HEADER_IDEMPOTENCY]);
      expect(a[ACX_HEADER_IDEMPOTENCY]).not.toBe(c[ACX_HEADER_IDEMPOTENCY]);
      expect(a[ACX_HEADER_IDEMPOTENCY]!.length).toBeLessThanOrEqual(128);
    });
    expect(acxHeadersForRequest('POST', 'questions', '{"x":1}')).toEqual({});
  });

  it('a mutation retried inside the same confirmed action carries X-Action-Confirmed and the SAME key (server replay, no duplicate)', async () => {
    const { calls } = recordingFetch((_c, n) => (n === 1 ? json(503, { code: 'UPSTREAM_BUSY' }) : json(201, [{ id: 1 }])));
    await runConfirmedStaffAction({ action: 'Simpan soal' }, async () => {
      await expect(mutateInsforgeRecords('questions', 'POST', 'tok', [{ a: 1 }])).rejects.toBeTruthy();
      await mutateInsforgeRecords('questions', 'POST', 'tok', [{ a: 1 }]);
    });
    const posts = calls.filter((c) => c.url.includes('/records/questions'));
    expect(posts.length).toBeGreaterThanOrEqual(1);
    expect(posts.every((c) => c.headers['x-action-confirmed'] === 'true')).toBe(true);
    expect(new Set(posts.map((c) => c.headers['idempotency-key'])).size).toBe(1);
  });

  it('answers a 428 challenge through the host; Cancel re-sends nothing; confirmation re-sends once with headers', async () => {
    let n = 0;
    const { calls } = recordingFetch(() => {
      n += 1;
      return n === 1 ? json(428, { code: 'CONFIRMATION_REQUIRED', message: 'perlu konfirmasi' }) : json(200, [{ ok: true }]);
    });
    const prompts: string[] = [];
    const off = registerAcxConfirmer(async (req) => {
      prompts.push(req.title);
      return { confirmed: false };
    });
    await expect(mutateInsforgeRecords('questions?id=eq.1', 'PATCH', 'tok', { a: 1 })).rejects.toBeInstanceOf(AcxCancelledError);
    expect(calls).toHaveLength(1);
    expect(prompts[0]).toContain('Soal');
    off();
    n = 0;
    calls.length = 0;
    registerAcxConfirmer(async () => ({ confirmed: true }));
    await mutateInsforgeRecords('questions?id=eq.1', 'PATCH', 'tok', { a: 1 });
    expect(calls).toHaveLength(2);
    expect(calls[0]!.headers['x-action-confirmed']).toBeUndefined();
    expect(calls[1]!.headers['x-action-confirmed']).toBe('true');
    expect(calls[1]!.headers['idempotency-key']).toMatch(/^mg6\./);
  });

  it('collects a reauthentication password only when the server asks and never keeps it in the scope', async () => {
    let n = 0;
    const { calls } = recordingFetch(() => {
      n += 1;
      return n === 1 ? json(428, { code: 'REAUTH_REQUIRED' }) : json(200, []);
    });
    const seen: boolean[] = [];
    registerAcxConfirmer(async (req) => {
      seen.push(req.requiresReauth);
      return { confirmed: true, reauthPassword: 'Sandi-Uji-1' };
    });
    await mutateInsforgeRecords('questions?id=eq.9', 'DELETE', 'tok');
    expect(seen).toEqual([true]);
    expect(calls[1]!.headers[ACX_HEADER_REAUTH.toLowerCase()]).toBe('Sandi-Uji-1');
    expect(acxHeadersForRequest('DELETE', 'questions', '')).toEqual({});
  });
});

describe('SL6 client media budget (adaptive, bounded, readability floor)', () => {
  const fakeEncoder = (sizeFor: (w: number, mime: string, q: number) => number): { encoder: MediaCanvasEncoder; calls: string[] } => {
    const calls: string[] = [];
    return {
      calls,
      encoder: async ({ width, height, mime, quality }) => {
        calls.push(`${width}x${height}:${mime}:${quality}`);
        return { bytes: new Uint8Array(sizeFor(width, mime, quality)), mimeType: mime, width, height };
      },
    };
  };

  it('keeps the largest size and highest quality that fits 300 KiB', async () => {
    const { encoder, calls } = fakeEncoder((w, _m, q) => Math.round(w * 300 * q));
    const r = await encodeWithinBudget({ encoder, srcWidth: 3000, srcHeight: 2000, targetLongestPx: 1600, minLongestPx: 1024, budgetBytes: MEDIA_STANDARD_MAX_BYTES, flatOrTransparent: false, hasTransparency: false });
    expect(r.withinBudget?.width).toBe(1600);
    expect(r.withinBudget!.bytes.byteLength).toBeLessThanOrEqual(307_200);
    expect(calls[0]).toBe('1600x1067:image/webp:0.86');
  });

  it('never shrinks below the readability floor and reports when nothing fits', async () => {
    const { encoder, calls } = fakeEncoder(() => 400_000);
    const r = await encodeWithinBudget({ encoder, srcWidth: 2000, srcHeight: 1000, targetLongestPx: 1600, minLongestPx: 1024, budgetBytes: MEDIA_STANDARD_MAX_BYTES, flatOrTransparent: true, hasTransparency: true });
    expect(r.withinBudget).toBeNull();
    expect(r.smallest?.bytes.byteLength).toBe(400_000);
    expect(calls.every((c) => Number(c.split('x')[0]) >= 1024)).toBe(true);
    expect(calls.some((c) => c.includes('image/jpeg'))).toBe(false); // transparency is preserved
    expect(r.attempts).toBeLessThanOrEqual(24);
  });

  it('bounds original inputs (bytes, pixels) before any decoding', () => {
    expect(validateSourceImage(new Uint8Array(13 * 1024 * 1024)).valid).toBe(false);
    const huge = buildSampleTemplateImages().grafikFungsi.slice();
    // IHDR width/height -> 10000 x 10000 (100 MP) must be refused.
    const dv = new DataView(huge.buffer);
    dv.setUint32(16, 10_000);
    dv.setUint32(20, 10_000);
    expect(validateSourceImage(huge).valid).toBe(false);
    expect(validateSourceImage(buildSampleTemplateImages().grafikFungsi).valid).toBe(true);
    expect(MEDIA_EXCEPTIONAL_MAX_BYTES).toBe(512_000);
  });

  it('uploads with ACX headers inside a confirmed action and sends the STANDARD budget implicitly', async () => {
    const { calls } = recordingFetch((call, n) =>
      json(201, {
        key: `packages/PKT/Q01/11111111-1111-4111-8111-${String(n).padStart(12, '0')}-m.png`,
        mime_type: 'image/png',
        size_bytes: 10,
        sha256_hex: 'a'.repeat(64),
        echo: call.url,
      })
    );
    await runConfirmedStaffAction({ action: 'Unggah gambar soal' }, () =>
      uploadQuestionMediaVariants({ accessToken: 'tok', paketId: 'PKT', idSoal: 'Q01', rawBytes: buildSampleTemplateImages().grafikFungsi, declaredMime: 'image/png' })
    );
    expect(calls.length).toBeGreaterThanOrEqual(1);
    expect(calls.every((c) => c.headers['x-action-confirmed'] === 'true' && /^mg6\./.test(c.headers['idempotency-key'] ?? ''))).toBe(true);
    expect(calls.every((c) => !('media_budget' in JSON.parse(c.body)))).toBe(true);
  });
});

describe('SL6 outbox cursor never stalls on informational revision events', () => {
  const snapshot = { attemptId: 'att-1', status: 'IN_PROGRESS' as const, resetCount: 0, answerResetAt: null, deadlineAt: null, isBlocked: false, isStopped: false };
  it('student channel: question_revised advances the cursor without a refresh; control events still apply', () => {
    const events = Array.from({ length: 50 }, (_, i) => ({ id: i + 1, channel_name: 'attempt_control:att-1', event_name: 'question_revised', payload: { notice_id: `n${i}` }, created_at: '' }));
    const r1 = evaluateOutboxBatch({ events, expectedChannel: 'attempt_control:att-1', currentCursorId: 0, seenEventIds: new Set(), currentSnapshot: snapshot });
    expect(r1).toMatchObject({ nextCursorId: 50, acceptedEventIds: [], needsAuthoritativeRefresh: false });
    const r2 = evaluateOutboxBatch({
      events: [{ id: 51, channel_name: 'attempt_control:att-1', event_name: 'attempt_updated', payload: { attempt_id: 'att-1', is_stopped: true }, created_at: '' }],
      expectedChannel: 'attempt_control:att-1',
      currentCursorId: r1.nextCursorId,
      seenEventIds: new Set(),
      currentSnapshot: snapshot,
    });
    expect(r2.detectedReasons).toContain('FINALIZED');
    // Events on another channel are still rejected (no cross-channel cursor movement).
    const r3 = evaluateOutboxBatch({ events: [{ id: 99, channel_name: 'attempt_control:other', event_name: 'question_revised', payload: {}, created_at: '' }], expectedChannel: 'attempt_control:att-1', currentCursorId: 51, seenEventIds: new Set(), currentSnapshot: snapshot });
    expect(r3).toMatchObject({ nextCursorId: 51, rejectedCount: 1 });
  });

  it('proctor channel: question_revised_staff advances the cursor without a refresh', () => {
    const r = evaluateProctorOutboxBatch({
      events: [{ id: 7, channel_name: 'exam_session:S1:R1', event_name: 'question_revised_staff', payload: { revision_id: 'r' }, created_at: '' }],
      expectedChannel: 'exam_session:S1:R1',
      expectedSesiId: 'S1',
      expectedRuangId: 'R1',
      currentCursorId: 3,
      seenEventIds: new Set(),
    });
    expect(r).toMatchObject({ nextCursorId: 7, acceptedEventIds: [], needsAuthoritativeRefresh: false });
  });
});
