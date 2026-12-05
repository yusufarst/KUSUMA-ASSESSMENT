import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { SpecialContentRenderer } from '@/components/exam/SpecialContentRenderer';
import { OptionCard } from '@/components/exam/OptionCard';
import { StatementMatrix } from '@/components/exam/StatementMatrix';
import {
  clearAllMediaCache,
  computeSha256Hex,
  evictExamMediaCacheForQuota,
  fetchAuthorizedExamMediaBlob,
  getExamMediaCacheStats,
  MAX_CONCURRENT_IMAGE_DOWNLOADS,
  MAX_MEDIA_CACHE_ENTRIES,
  prepareExamMediaVariants,
  purgeUnauthorizedMediaCache,
  setExamMediaBackgroundPaused,
  storeCachedMediaBlob,
  stripImageBinaryMetadata,
  uploadQuestionMediaVariants,
  validateBinaryImage,
} from '@/lib/examMedia';
import {
  clearAttemptData,
  getAttemptAnswers,
  getAttemptMeta,
  putLocalAnswerEdit,
  reconcileServerAndLocalAnswers,
  saveAttemptMeta,
  updateAttemptPendingSubmit,
} from '@/lib/examStorage';
import { bulkImportQuestionsToPackage } from '@/lib/adminApi';
import { sanitizeQuestionHtml } from '@/lib/questionSanitizer';
import { generateMasterQuestionTemplateDocx, buildSampleTemplateImages } from '@/lib/smartImport/masterDocxTemplate';
import { parseSmartImportFile } from '@/lib/smartImport/parsers';

const originalFetch = globalThis.fetch;

function makePngWithTextChunk(): Uint8Array {
  const { grafikFungsi } = buildSampleTemplateImages();
  // Splice a harmless PNG tEXt chunk before IEND (last 12 bytes) to verify metadata stripping
  const typeAndText = new TextEncoder().encode('tEXtComment\0Camera-EXIF-Secret');
  const chunk = new Uint8Array(12 + typeAndText.length);
  const len = typeAndText.length;
  chunk[0] = (len >>> 24) & 0xff;
  chunk[1] = (len >>> 16) & 0xff;
  chunk[2] = (len >>> 8) & 0xff;
  chunk[3] = len & 0xff;
  chunk.set(typeAndText, 4);
  const out = new Uint8Array(grafikFungsi.length + chunk.length);
  const split = grafikFungsi.length - 12;
  out.set(grafikFungsi.subarray(0, split), 0);
  out.set(chunk, split);
  out.set(grafikFungsi.subarray(split), split + chunk.length);
  return out;
}

describe('Phase 7 — Master DOCX Template, Smart Import Media, Protected Exam Images & Answer Durability', () => {
  beforeEach(async () => {
    setExamMediaBackgroundPaused(false);
    await clearAllMediaCache();
  });

  afterEach(async () => {
    globalThis.fetch = originalFetch;
    setExamMediaBackgroundPaused(false);
    await clearAllMediaCache();
    vi.restoreAllMocks();
  });

  it('generates and parses TEMPLATE-IMPORT-SOAL-LENGKAP-MAS-V4.docx with images across stem, option, BS statement, OMML math, tables, Arabic RTL, and Javanese', async () => {
    const docxBytes = await generateMasterQuestionTemplateDocx();
    expect(docxBytes.byteLength).toBeGreaterThan(3000);

    const docxCopy = new Uint8Array(docxBytes.byteLength);
    docxCopy.set(docxBytes);
    const file = new File([docxCopy.buffer], 'TEMPLATE-IMPORT-SOAL-LENGKAP-MAS-V4.docx', {
      type: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    });

    const res = await parseSmartImportFile({ file });
    expect(res.format).toBe('DOCX');
    expect(res.detectedPackageMetadata).toMatchObject({
      kode_paket: 'FORMATIF-TERPADU-01',
      durasi_menit: 90,
      mode_penggunaan: 'LATIHAN',
    });

    // All 4 sample questions (Q01 PG stem image+OMML, Q02 PG option image, Q03 PGK map+table+Arab+Jawa, Q04 BS statement image)
    expect(res.rows).toHaveLength(4);
    expect(res.rows.every((r) => r.rowStatus === 'VALID')).toBe(true);
    expect(res.quarantinedMediaCount).toBe(0);
    expect(res.totalExtractedMediaCount).toBe(4);
    expect(res.ommlEquationsConverted).toBeGreaterThanOrEqual(1);

    const [q01, q02, q03, q04] = res.rows;
    expect(q01?.id_soal).toBe('Q01');
    expect(q01?.jenis_soal).toBe('PG');
    expect(q01?.mediaAssets[0]?.placement).toBe('STEM');
    expect(q01?.pertanyaan_html).toContain('data-mas-import-media-id');
    expect(q01?.pertanyaan_html).toContain('<math');

    expect(q02?.id_soal).toBe('Q02');
    expect(q02?.opsi_a).toContain('data-mas-import-media-id');
    expect(q02?.mediaAssets[0]?.placement).toBe('OPSI_A');

    expect(q03?.id_soal).toBe('Q03');
    expect(q03?.jenis_soal).toBe('PGK');
    expect(q03?.kunci_jawaban).toBe('A,C');
    expect(q03?.hasRtl).toBe(true);
    expect(q03?.pertanyaan_html).toContain('<table');
    expect(q03?.mediaAssets[0]?.placement).toBe('STEM');

    expect(q04?.id_soal).toBe('Q04');
    expect(q04?.jenis_soal).toBe('BS');
    expect(q04?.kunci_jawaban).toBe('B,S,B');
    expect(q04?.mediaAssets[0]?.placement).toBe('PERNYATAAN_1');
  });

  it('validates magic bytes, rejects SVG/oversized binaries, strips metadata chunks, and preserves sanitization XSS rules', async () => {
    const svgPayload = new TextEncoder().encode('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>');
    const svgCheck = validateBinaryImage(svgPayload, 'image/svg+xml');
    expect(svgCheck.valid).toBe(false);
    expect(svgCheck.reason).toContain('SVG');

    const truncatedPng = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]);
    expect(validateBinaryImage(truncatedPng, 'image/png').valid).toBe(false);

    const oversized = new Uint8Array(2 * 1024 * 1024 + 32);
    oversized.set([137, 80, 78, 71, 13, 10, 26, 10]);
    expect(validateBinaryImage(oversized, 'image/png').valid).toBe(false);

    const withTextChunk = makePngWithTextChunk();
    const { grafikFungsi } = buildSampleTemplateImages();
    const stripped = stripImageBinaryMetadata(withTextChunk, 'image/png');
    expect(stripped.byteLength).toBe(grafikFungsi.byteLength);
    expect(new TextDecoder().decode(stripped)).not.toContain('Camera-EXIF-Secret');

    const prepared = await prepareExamMediaVariants(stripped, 'image/png');
    expect(prepared.originalWidth).toBe(240);
    expect(prepared.originalHeight).toBe(150);
    expect(prepared.variants.mobile.bytes.byteLength).toBeGreaterThan(100);

    // Unsafe raw HTML tags / data URI / event handlers must still be quarantined and wiped
    const dirty = sanitizeQuestionHtml(
      '<p>Uji XSS</p><img src="https://evil.test/x.png" onerror="alert(1)"><img data-mas-media-key="packages/PKT1/Q01/11111111-1111-4111-8111-111111111111-diagram.png" src="javascript:alert(1)" onclick="steal()" alt="Grafik">',
      { allowPendingImportMedia: false }
    );
    expect(dirty.detectedMedia.length).toBe(1);
    expect(dirty.html).not.toContain('https://evil.test');
    expect(dirty.html).not.toContain('onclick');
    expect(dirty.html).not.toContain('javascript:');
    expect(dirty.html).toContain('data-mas-media-key="packages/PKT1/Q01/11111111-1111-4111-8111-111111111111-diagram.png"');
  });

  it('deduplicates identical SHA-256 media uploads within batch, rewrites HTML placeholders to private keys, and fails closed when server Storage is disabled (503)', async () => {
    const { grafikFungsi } = buildSampleTemplateImages();
    const cache = new Map();
    let uploadCalls = 0;

    globalThis.fetch = vi.fn(async (_input, init) => {
      uploadCalls += 1;
      const bodyJson = JSON.parse(String(init?.body ?? '{}')) as {
        paket_id?: string;
        id_soal?: string;
        file_name?: string;
        mime_type?: string;
        base64?: string;
      };
      const bin = atob(String(bodyJson.base64 ?? ''));
      const bytes = Uint8Array.from(bin, (ch) => ch.charCodeAt(0));
      const sha = await computeSha256Hex(bytes);
      const key = `packages/PKT_IMG/Q01/11111111-1111-4111-8111-${String(uploadCalls).padStart(12, '0')}-media.png`;
      return new Response(
        JSON.stringify({
          ok: true,
          bucket: 'exam-media',
          key,
          mime_type: 'image/png',
          size_bytes: bytes.byteLength,
          sha256_hex: sha,
        }),
        { status: 201, headers: { 'Content-Type': 'application/json' } }
      );
    }) as typeof fetch;

    const first = await uploadQuestionMediaVariants({
      accessToken: 'jwt-admin',
      paketId: 'PKT_IMG',
      idSoal: 'Q01',
      rawBytes: grafikFungsi,
      declaredMime: 'image/png',
      batchDedupeCache: cache,
    });
    const second = await uploadQuestionMediaVariants({
      accessToken: 'jwt-admin',
      paketId: 'PKT_IMG',
      idSoal: 'Q01',
      rawBytes: grafikFungsi,
      declaredMime: 'image/png',
      batchDedupeCache: cache,
    });

    expect(uploadCalls).toBe(1); // Only 1 upload needed because thumb/mobile/full fallback + batch dedupe matched
    expect(second.primaryKey).toBe(first.primaryKey);

    // End-to-end bulkImportQuestionsToPackage: 503 storage disabled must abort cleanly without posting broken rows
    let postedQuestions = false;
    globalThis.fetch = vi.fn(async (url, init) => {
      const target = String(url);
      if (target.includes('/question_packages?')) {
        return new Response(JSON.stringify([{ id: 'pkg-uuid-1', paket_id: 'PKT_IMG', status: 'DRAFT' }]), { status: 200 });
      }
      if (target.includes('/exam_attempts?')) {
        return new Response(JSON.stringify([]), { status: 200 });
      }
      if (target.includes('/functions/exam-media-guard')) {
        return new Response(JSON.stringify({ error: 'MEDIA_STORAGE_DISABLED_FAIL_CLOSED' }), { status: 503 });
      }
      if (target.endsWith('/questions') && init?.method === 'POST') {
        postedQuestions = true;
      }
      return new Response('[]', { status: 200 });
    }) as typeof fetch;

    const docxBytes = await generateMasterQuestionTemplateDocx();
    const docxCopy2 = new Uint8Array(docxBytes.byteLength);
    docxCopy2.set(docxBytes);
    const parsed = await parseSmartImportFile({
      file: new File([docxCopy2.buffer], 'TEMPLATE-IMPORT-SOAL-LENGKAP-MAS-V4.docx', {
        type: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      }),
    });

    await expect(
      bulkImportQuestionsToPackage('jwt-admin', {
        paketId: 'PKT_IMG',
        mode: 'MERGE_UPSERT',
        rows: parsed.rows.map((r) => ({
          id_soal: r.id_soal,
          urutan: r.urutan,
          jenis_soal: r.jenis_soal,
          pertanyaan_html: r.pertanyaan_html,
          opsi_a: r.opsi_a,
          opsi_b: r.opsi_b,
          opsi_c: r.opsi_c,
          opsi_d: r.opsi_d,
          opsi_e: r.opsi_e,
          kunci_jawaban: r.kunci_jawaban,
          poin: r.poin,
          status: r.status,
          pendingMediaAssets: r.mediaAssets,
        })),
      })
    ).rejects.toThrow(/belum diaktifkan/i);
    expect(postedQuestions).toBe(false);

    // Now test full enabled upload + rewrite + DB commit with Prefer: return=minimal
    let savedPayload: Array<Record<string, unknown>> = [];
    let preferHeader = '';
    globalThis.fetch = vi.fn(async (url, init) => {
      const target = String(url);
      if (target.includes('/question_packages?')) {
        return new Response(JSON.stringify([{ id: 'pkg-uuid-1', paket_id: 'PKT_IMG', status: 'DRAFT' }]), { status: 200 });
      }
      if (target.includes('/exam_attempts?')) {
        return new Response(JSON.stringify([]), { status: 200 });
      }
      if (target.includes('/questions?select=id,id_soal')) {
        return new Response('[]', { status: 200 });
      }
      if (target.includes('/functions/exam-media-guard')) {
        const bodyJson = JSON.parse(String(init?.body ?? '{}')) as {
          id_soal?: string;
          base64?: string;
        };
        const bin = atob(String(bodyJson.base64 ?? ''));
        const b = Uint8Array.from(bin, (ch) => ch.charCodeAt(0));
        const sha = await computeSha256Hex(b);
        const soalId = String(bodyJson.id_soal ?? 'Q01');
        const key = `packages/PKT_IMG/${soalId}/11111111-1111-4111-8111-111111111111-${soalId.toLowerCase()}.png`;
        return new Response(
          JSON.stringify({ ok: true, bucket: 'exam-media', key, mime_type: 'image/png', size_bytes: b.byteLength, sha256_hex: sha }),
          { status: 201 }
        );
      }
      if (target.endsWith('/questions') && init?.method === 'POST') {
        preferHeader = String((init.headers as Record<string, string>)?.Prefer ?? '');
        savedPayload = JSON.parse(String(init.body)) as Array<Record<string, unknown>>;
        return new Response('', { status: 201 });
      }
      return new Response('[]', { status: 200 });
    }) as typeof fetch;

    const committed = await bulkImportQuestionsToPackage('jwt-admin', {
      paketId: 'PKT_IMG',
      mode: 'MERGE_UPSERT',
      rows: parsed.rows.map((r) => ({
        id_soal: r.id_soal,
        urutan: r.urutan,
        jenis_soal: r.jenis_soal,
        pertanyaan_html: r.pertanyaan_html,
        opsi_a: r.opsi_a,
        opsi_b: r.opsi_b,
        opsi_c: r.opsi_c,
        opsi_d: r.opsi_d,
        opsi_e: r.opsi_e,
        kunci_jawaban: r.kunci_jawaban,
        poin: r.poin,
        status: r.status,
        pendingMediaAssets: r.mediaAssets,
      })),
    });

    expect(committed.committedCount).toBe(4);
    expect(preferHeader).toBe('return=minimal');
    expect(savedPayload).toHaveLength(4);
    expect(String(savedPayload[0]?.pertanyaan_html)).toContain('data-mas-media-key="packages/PKT_IMG/Q01/');
    expect(String(savedPayload[1]?.opsi_a)).toContain('data-mas-media-key="packages/PKT_IMG/Q02/');
    expect(String(savedPayload[3]?.opsi_a)).toContain('data-mas-media-key="packages/PKT_IMG/Q04/');
    expect(Array.isArray(savedPayload[0]?.media_keys)).toBe(true);
    expect((savedPayload[0]?.media_keys as string[]).length).toBeGreaterThanOrEqual(1);
  });

  it('bounds concurrent downloads to 3, deduplicates concurrent fetches, pauses LOW prefetch during save, enforces LRU + account purge, and renders recovery UI on error', async () => {
    const { grafikFungsi } = buildSampleTemplateImages();
    let maxInFlight = 0;
    let curInFlight = 0;
    let totalNetworkGets = 0;

    globalThis.fetch = vi.fn(async () => {
      totalNetworkGets += 1;
      curInFlight += 1;
      maxInFlight = Math.max(maxInFlight, curInFlight);
      await new Promise((r) => setTimeout(r, 25));
      curInFlight -= 1;
      const copy = new Uint8Array(grafikFungsi.byteLength);
      copy.set(grafikFungsi);
      return new Response(new Blob([copy], { type: 'image/png' }), { status: 200 });
    }) as typeof fetch;

    const scopeA = { userId: 'student-A', attemptId: 'att-1' };
    const mkKey = (n: number) =>
      `packages/PKT/Q01/11111111-1111-4111-8111-${String(n).padStart(12, '0')}-test.png`;

    // Two simultaneous requests for identical key must deduplicate into 1 network GET;
    // 6 distinct keys must never exceed MAX_CONCURRENT_IMAGE_DOWNLOADS (3)
    const results = await Promise.all([
      fetchAuthorizedExamMediaBlob({ objectKey: mkKey(1), accessToken: 'tok-A', scope: scopeA, priority: 'HIGH' }),
      fetchAuthorizedExamMediaBlob({ objectKey: mkKey(1), accessToken: 'tok-A', scope: scopeA, priority: 'HIGH' }),
      fetchAuthorizedExamMediaBlob({ objectKey: mkKey(2), accessToken: 'tok-A', scope: scopeA, priority: 'HIGH' }),
      fetchAuthorizedExamMediaBlob({ objectKey: mkKey(3), accessToken: 'tok-A', scope: scopeA, priority: 'HIGH' }),
      fetchAuthorizedExamMediaBlob({ objectKey: mkKey(4), accessToken: 'tok-A', scope: scopeA, priority: 'HIGH' }),
      fetchAuthorizedExamMediaBlob({ objectKey: mkKey(5), accessToken: 'tok-A', scope: scopeA, priority: 'HIGH' }),
    ]);
    expect(results).toHaveLength(6);
    expect(totalNetworkGets).toBe(5);
    expect(maxInFlight).toBeLessThanOrEqual(MAX_CONCURRENT_IMAGE_DOWNLOADS);

    // Pause LOW prefetch while keeping HIGH priority active
    setExamMediaBackgroundPaused(true);
    let lowCompletedWhilePaused = false;
    const lowPromise = fetchAuthorizedExamMediaBlob({
      objectKey: mkKey(6),
      accessToken: 'tok-A',
      scope: scopeA,
      priority: 'LOW',
    }).then(() => {
      lowCompletedWhilePaused = true;
    });
    await new Promise((r) => setTimeout(r, 50));
    expect(lowCompletedWhilePaused).toBe(false);
    setExamMediaBackgroundPaused(false);
    await lowPromise;
    expect(lowCompletedWhilePaused).toBe(true);

    // Bounded LRU cache eviction beyond MAX_MEDIA_CACHE_ENTRIES (40)
    for (let i = 10; i < 10 + MAX_MEDIA_CACHE_ENTRIES + 5; i += 1) {
      await storeCachedMediaBlob(scopeA, mkKey(i), new Blob([new Uint8Array(grafikFungsi)], { type: 'image/png' }));
    }
    const stats = await getExamMediaCacheStats();
    expect(stats.entryCount).toBeLessThanOrEqual(MAX_MEDIA_CACHE_ENTRIES);

    // Account isolation purge wipes student-A cached images when student-B logs in
    const purged = await purgeUnauthorizedMediaCache({ activeUserId: 'student-B', activeAttemptId: 'att-2' });
    expect(purged).toBeGreaterThan(0);
    expect((await getExamMediaCacheStats()).entryCount).toBe(0);

    // Student component renders protected image recovery UI & succeeds cleanly on retry
    if (typeof URL.createObjectURL !== 'function') {
      URL.createObjectURL = vi.fn(() => 'blob:mock-media');
      URL.revokeObjectURL = vi.fn();
    } else {
      vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:mock-media');
      vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => undefined);
    }

    let failPermanent = true;
    globalThis.fetch = vi.fn(async () => {
      if (failPermanent) {
        return new Response('Bad Request', { status: 400 });
      }
      const okCopy = new Uint8Array(grafikFungsi.byteLength);
      okCopy.set(grafikFungsi);
      return new Response(new Blob([okCopy], { type: 'image/png' }), { status: 200 });
    }) as typeof fetch;

    const testKey = 'packages/PKT/Q01/22222222-2222-4222-8222-222222222222-stem.png';
    const scopeC = { userId: 'student-C', attemptId: 'att-C' };
    render(
      <div>
        <SpecialContentRenderer
          question={{
            id: 'q1',
            id_soal: 'Q01',
            urutan: 1,
            jenis_soal: 'PG',
            pertanyaan_html: `<p>Perhatikan gambar:</p><img data-mas-media-key="${testKey}" data-mas-media-w="240" data-mas-media-h="150" alt="Grafik soal Q01" />`,
            opsi_a: `<p>Segitiga</p><img data-mas-media-key="${testKey}" alt="Opsi A gambar" />`,
            opsi_b: 'Garis',
            opsi_c: '',
            opsi_d: '',
            opsi_e: '',
            poin: 1,
            media_keys: [testKey],
          }}
          fontSize="standard"
          script="latin"
          accessToken="tok-student"
          scope={scopeC}
        />
        <OptionCard
          inputId="opt-a"
          groupName="g"
          type="PG"
          letter="A"
          labelText={`<p>Pilih gambar A</p><img data-mas-media-key="${testKey}" alt="Opsi A" />`}
          checked={false}
          onToggle={() => undefined}
          fontSize="standard"
          script="latin"
          lang="id"
          accessToken="tok-student"
          scope={scopeC}
        />
        <StatementMatrix
          questionId="Q04"
          statements={[`<p>Pernyataan bergambar</p><img data-mas-media-key="${testKey}" alt="Stmt 1" />`]}
          values={['-']}
          onChangeRow={() => undefined}
          clearLabel="Reset"
          accessToken="tok-student"
          scope={scopeC}
        />
      </div>
    );

    const retryButtons = await screen.findAllByRole(
      'button',
      { name: /Muat ulang gambar/i },
      { timeout: 4000 }
    );
    expect(retryButtons.length).toBeGreaterThanOrEqual(1);
    failPermanent = false;
    fireEvent.click(retryButtons[0]!);

    await waitFor(() => {
      const imgs = document.querySelectorAll('img[alt="Grafik soal Q01"]');
      expect(imgs.length).toBeGreaterThanOrEqual(1);
    }, { timeout: 6000 });
  });

  it('protects unsynced exam answers across crash reloads, pending final submit persistence, and multi-tab revision conflicts', async () => {
    const attemptId = '00000000-0000-4000-8000-000000009001';
    await clearAttemptData(attemptId);

    await saveAttemptMeta({
      attemptId,
      idSiswa: 'SISWA_TEST_01',
      mode: 'OFFICIAL',
      sesiId: 'SESI_1',
      paketId: 'PKT_TEST',
      mapel: 'Matematika',
      namaPaket: 'Simulasi Tahan Gangguan',
      ruangId: 'R1',
      continuityNonce: 'nonce-1',
      answerResetAt: null,
      resetCount: 0,
      pendingFinalSubmit: null,
      startedAt: '2026-11-23T01:00:00Z',
      deadlineAt: '2026-11-23T02:30:00Z',
      updatedAtMs: Date.now(),
    });

    // Save dirty answer edit locally + persist pendingFinalSubmit during offline timeout
    const savedLocal = await putLocalAnswerEdit({
      attemptId,
      idSoal: 'Q01',
      jenisSoal: 'PG',
      answer: { type: 'PG', value: 'C' },
      isDoubt: false,
      answerResetAt: null,
    });
    expect(savedLocal.revision).toBe(1);
    expect(savedLocal.syncState).toBe('LOCAL_SAVED');

    await updateAttemptPendingSubmit(attemptId, 'TIMEOUT');
    const reloadedMeta = await getAttemptMeta(attemptId);
    expect(reloadedMeta?.pendingFinalSubmit).toBe('TIMEOUT');

    // Advance local edit to revision 2; reconcile against stale server revision 1 must NEVER overwrite newer local edit
    const savedRev2 = await putLocalAnswerEdit({
      attemptId,
      idSoal: 'Q01',
      jenisSoal: 'PG',
      answer: { type: 'PG', value: 'D' },
      isDoubt: true,
      answerResetAt: null,
    });
    expect(savedRev2.revision).toBe(2);

    const recResult = await reconcileServerAndLocalAnswers({
      attemptId,
      questions: [{ id_soal: 'Q01', jenis_soal: 'PG', statementCount: 0 }],
      serverSavedAnswers: [
        {
          id_soal: 'Q01',
          answer_json: { type: 'PG', value: 'A' },
          legacy_answer: 'A',
          is_doubt: false,
          revision: 1,
        },
      ],
      serverAnswerResetAt: null,
      serverResetCount: 0,
    });

    expect(recResult.recordsBySoal['Q01']?.legacyAnswer).toBe('D');
    expect(recResult.recordsBySoal['Q01']?.revision).toBe(2);
    expect(recResult.pendingFlushCount).toBe(1);

    const persistedAnswers = await getAttemptAnswers(attemptId);
    expect(persistedAnswers['Q01']?.legacyAnswer).toBe('D');

    // Verify media-cache quota eviction never touches unsynced exam answers
    const { grafikFungsi } = buildSampleTemplateImages();
    await storeCachedMediaBlob(
      { userId: 'SISWA_TEST_01', attemptId },
      'packages/PKT_TEST/Q01/11111111-1111-4111-8111-111111111111-q01.png',
      new Blob([new Uint8Array(grafikFungsi)], { type: 'image/png' })
    );
    expect((await getExamMediaCacheStats()).entryCount).toBe(1);
    const evictedCount = await evictExamMediaCacheForQuota();
    expect(evictedCount).toBe(1);
    expect((await getExamMediaCacheStats()).entryCount).toBe(0);
    const answersAfterQuotaEviction = await getAttemptAnswers(attemptId);
    expect(answersAfterQuotaEviction['Q01']?.legacyAnswer).toBe('D');
  });
});
