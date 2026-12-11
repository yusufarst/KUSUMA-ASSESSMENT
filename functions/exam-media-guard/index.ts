// MAS V4 — Edge Function: `exam-media-guard`
// Fail-closed private exam question media proxy (`exam-media` bucket).
// - Returns HTTP 503 `MEDIA_STORAGE_DISABLED_FAIL_CLOSED` unless `is_exam_media_storage_enabled()` is TRUE.
// - Enforces `can_read_exam_media_object` / `can_write_exam_media_object` with caller JWT before touching storage.
// - Validates PNG/JPEG/WebP magic bytes and blocks SVG/HTML/script payloads on upload.

const EXAM_MEDIA_BUCKET = 'exam-media';
const MAX_EXAM_MEDIA_BYTES = 2 * 1024 * 1024;
const ALLOWED_MIME_TYPES = new Set(['image/png', 'image/jpeg', 'image/webp']);
const EXT_BY_MIME: Record<string, string> = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/webp': 'webp',
};
const VALID_KEY_REGEX =
  /^packages\/([A-Za-z0-9_-]+)\/([A-Za-z0-9_-]+)\/[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}-[A-Za-z0-9._-]+\.(png|jpg|jpeg|webp)$/;

interface MediaGuardDeps {
  baseUrl: string;
  apiKey: string;
  fetchFn: typeof fetch;
  requestTimeoutMs: number;
}

function getRuntimeEnvVar(name: string): string {
  const denoObj = (
    globalThis as { Deno?: { env?: { get?: (key: string) => string | undefined } } }
  ).Deno;
  if (denoObj?.env?.get) {
    return denoObj.env.get(name) ?? '';
  }
  return '';
}

function resolveMediaDeps(customDeps?: Partial<MediaGuardDeps>): MediaGuardDeps {
  return {
    baseUrl: (customDeps?.baseUrl ?? getRuntimeEnvVar('INSFORGE_BASE_URL')).replace(/\/$/, ''),
    apiKey: customDeps?.apiKey ?? getRuntimeEnvVar('API_KEY'),
    fetchFn: customDeps?.fetchFn ?? globalThis.fetch,
    requestTimeoutMs:
      customDeps?.requestTimeoutMs !== undefined
        ? customDeps.requestTimeoutMs
        : customDeps?.fetchFn
          ? 0
          : 6_000,
  };
}

async function fetchWithMediaTimeout(
  url: string,
  init: RequestInit,
  deps: MediaGuardDeps
): Promise<Response> {
  const timeoutMs = deps.requestTimeoutMs ?? 0;
  if (!timeoutMs || timeoutMs <= 0) {
    return await deps.fetchFn(url, init);
  }
  const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
  let timerId: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      deps.fetchFn(url, {
        ...init,
        ...(controller ? { signal: controller.signal } : {}),
      }),
      new Promise<Response>((_, reject) => {
        timerId = setTimeout(() => {
          controller?.abort();
          reject(new Error('MEDIA_UPSTREAM_TIMEOUT'));
        }, timeoutMs);
      }),
    ]);
  } finally {
    if (timerId !== undefined) clearTimeout(timerId);
  }
}

function corsHeaders(): Record<string, string> {
  return {
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET, POST, DELETE, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, Authorization',
    'Access-Control-Expose-Headers': 'X-MAS-Media-Cache, Content-Type, Cache-Control, Vary, Retry-After',
  };
}

// Bounded in-memory L1 cache for immutable binary objects after real-time PostgreSQL authorization succeeds.
// Keys contain random UUIDs and objects are immutable once uploaded; `DELETE` immediately evicts entries.
const L1_CACHE_MAX_ENTRIES = 80;
const L1_CACHE_MAX_BYTES = 24 * 1024 * 1024; // 24 MB soft ceiling inside Deno worker memory
const L1_CACHE_TTL_MS = 5 * 60 * 1000;

interface CachedObjectEntry {
  bytes: Uint8Array;
  contentType: string;
  sizeBytes: number;
  expiresAtMs: number;
}

const l1BinaryCache = new Map<string, CachedObjectEntry>();
let l1CacheBytes = 0;
const inFlightObjectReads = new Map<
  string,
  Promise<{ ok: true; bytes: Uint8Array; contentType: string } | { ok: false; status: number }>
>();

function readL1CachedObject(objectKey: string): CachedObjectEntry | null {
  const entry = l1BinaryCache.get(objectKey);
  if (!entry) return null;
  if (entry.expiresAtMs <= Date.now()) {
    l1BinaryCache.delete(objectKey);
    l1CacheBytes = Math.max(0, l1CacheBytes - entry.sizeBytes);
    return null;
  }
  // Touch LRU order
  l1BinaryCache.delete(objectKey);
  l1BinaryCache.set(objectKey, entry);
  return entry;
}

function writeL1CachedObject(objectKey: string, bytes: Uint8Array, contentType: string): void {
  if (bytes.byteLength === 0 || bytes.byteLength > MAX_EXAM_MEDIA_BYTES) return;
  const existing = l1BinaryCache.get(objectKey);
  if (existing) {
    l1BinaryCache.delete(objectKey);
    l1CacheBytes = Math.max(0, l1CacheBytes - existing.sizeBytes);
  }
  while (
    l1BinaryCache.size > 0 &&
    (l1BinaryCache.size >= L1_CACHE_MAX_ENTRIES || l1CacheBytes + bytes.byteLength > L1_CACHE_MAX_BYTES)
  ) {
    const oldestKey = l1BinaryCache.keys().next().value;
    if (!oldestKey) break;
    const oldestVal = l1BinaryCache.get(oldestKey);
    l1BinaryCache.delete(oldestKey);
    if (oldestVal) {
      l1CacheBytes = Math.max(0, l1CacheBytes - oldestVal.sizeBytes);
    }
  }
  l1BinaryCache.set(objectKey, {
    bytes,
    contentType,
    sizeBytes: bytes.byteLength,
    expiresAtMs: Date.now() + L1_CACHE_TTL_MS,
  });
  l1CacheBytes += bytes.byteLength;
}

function evictL1CachedObject(objectKey: string): void {
  const existing = l1BinaryCache.get(objectKey);
  if (existing) {
    l1BinaryCache.delete(objectKey);
    l1CacheBytes = Math.max(0, l1CacheBytes - existing.sizeBytes);
  }
}

function jsonResp(
  body: Record<string, unknown>,
  status: number,
  extraHeaders: Record<string, string> = {}
): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      ...corsHeaders(),
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'private, no-store, no-cache, must-revalidate',
      Pragma: 'no-cache',
      Vary: 'Authorization',
      ...extraHeaders,
    },
  });
}

function extractBearer(req: Request): string | null {
  const hdr = req.headers.get('Authorization') ?? '';
  if (!hdr.toLowerCase().startsWith('bearer ')) return null;
  const tok = hdr.slice(7).trim();
  return tok.length > 0 ? tok : null;
}

function detectMagicMime(bytes: Uint8Array): string | null {
  if (bytes.length < 12) return null;
  if (
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47 &&
    bytes[4] === 0x0d &&
    bytes[5] === 0x0a &&
    bytes[6] === 0x1a &&
    bytes[7] === 0x0a
  ) {
    return 'image/png';
  }
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return 'image/jpeg';
  }
  if (
    bytes[0] === 0x52 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x46 &&
    bytes[8] === 0x57 &&
    bytes[9] === 0x45 &&
    bytes[10] === 0x42 &&
    bytes[11] === 0x50
  ) {
    return 'image/webp';
  }
  return null;
}

function hasDangerousHead(bytes: Uint8Array): boolean {
  const head = new TextDecoder('utf-8', { fatal: false }).decode(bytes.subarray(0, 256)).trim().toLowerCase();
  return head.includes('<svg') || head.includes('<script') || head.includes('<!doctype') || head.includes('<html');
}

async function sha256Hex(bytes: Uint8Array): Promise<string> {
  const copy = new Uint8Array(bytes.length);
  copy.set(bytes);
  const digest = await crypto.subtle.digest('SHA-256', copy.buffer);
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

async function callRpc(
  baseUrl: string,
  rpc: string,
  token: string,
  body: Record<string, unknown>,
  deps?: MediaGuardDeps
): Promise<Response> {
  const effectiveDeps = deps ?? resolveMediaDeps({ baseUrl });
  return await fetchWithMediaTimeout(
    `${baseUrl}/api/database/rpc/${rpc}`,
    {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify(body),
    },
    effectiveDeps
  );
}

async function checkStorageEnabled(baseUrl: string, jwt: string, deps?: MediaGuardDeps): Promise<boolean> {
  try {
    const res = await callRpc(baseUrl, 'is_exam_media_storage_enabled', jwt, {}, deps);
    if (!res.ok) return false;
    return (await res.json().catch(() => false)) === true;
  } catch {
    return false;
  }
}

async function authorizeExamMediaGet(
  baseUrl: string,
  jwt: string,
  objectKey: string,
  deps: MediaGuardDeps
): Promise<
  | { outcome: 'ALLOW' }
  | { outcome: 'FORBIDDEN' }
  | { outcome: 'UNAUTHORIZED' }
  | { outcome: 'STORAGE_DISABLED' }
  | { outcome: 'UPSTREAM_BUSY' }
> {
  try {
    const authRes = await callRpc(
      baseUrl,
      'rpc_authorize_exam_media_read',
      jwt,
      { p_bucket: EXAM_MEDIA_BUCKET, p_key: objectKey },
      deps
    );
    if (authRes.ok) {
      const payload = (await authRes.json().catch(() => null)) as {
        allowed?: boolean;
        reason?: string;
      } | null;
      if (payload && typeof payload.allowed === 'boolean') {
        if (payload.allowed) return { outcome: 'ALLOW' };
        if (payload.reason === 'STORAGE_DISABLED') return { outcome: 'STORAGE_DISABLED' };
        return { outcome: 'FORBIDDEN' };
      }
      return { outcome: 'UPSTREAM_BUSY' };
    }

    if (authRes.status === 401) {
      return { outcome: 'UNAUTHORIZED' };
    }

    const errJson = (await authRes.clone().json().catch(() => null)) as { code?: string } | null;
    if (authRes.status !== 404 && errJson?.code !== 'PGRST202') {
      return { outcome: 'UPSTREAM_BUSY' };
    }

    // Legacy pre-Migration-20 fallback
    const canReadRes = await callRpc(
      baseUrl,
      'can_read_exam_media_object',
      jwt,
      { p_bucket: EXAM_MEDIA_BUCKET, p_key: objectKey },
      deps
    );
    if (canReadRes.status === 401) return { outcome: 'UNAUTHORIZED' };
    if (!canReadRes.ok) return { outcome: 'UPSTREAM_BUSY' };
    const allowed = (await canReadRes.json().catch(() => false)) === true;
    if (allowed) return { outcome: 'ALLOW' };

    const enabledRes = await callRpc(baseUrl, 'is_exam_media_storage_enabled', jwt, {}, deps);
    if (enabledRes.status === 401) return { outcome: 'UNAUTHORIZED' };
    if (!enabledRes.ok) return { outcome: 'UPSTREAM_BUSY' };
    const enabled = (await enabledRes.json().catch(() => false)) === true;
    return { outcome: enabled ? 'FORBIDDEN' : 'STORAGE_DISABLED' };
  } catch {
    return { outcome: 'UPSTREAM_BUSY' };
  }
}

async function fetchObjectBinaryFromStorage(
  baseUrl: string,
  serviceHeaders: Record<string, string>,
  objectKey: string,
  deps: MediaGuardDeps
): Promise<{ ok: true; bytes: Uint8Array; contentType: string } | { ok: false; status: number }> {
  const encoded = encodeURIComponent(objectKey);
  try {
    // Direct Storage fetch first avoids 2 guaranteed 404 round-trips against unsupported download-strategy probes.
    let objRes = await fetchWithMediaTimeout(
      `${baseUrl}/api/storage/buckets/${EXAM_MEDIA_BUCKET}/objects/${encoded}`,
      { headers: serviceHeaders },
      deps
    );
    if (objRes.status === 404 || objRes.status === 405) {
      const stratRes = await fetchWithMediaTimeout(
        `${baseUrl}/api/storage/buckets/${EXAM_MEDIA_BUCKET}/objects/${encoded}/download-strategy`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', ...serviceHeaders },
          body: '{}',
        },
        deps
      );
      if (stratRes.ok) {
        const strat = (await stratRes.json().catch(() => null)) as { method?: string; url?: string } | null;
        if (strat?.url) {
          const targetUrl = strat.url.startsWith('http') ? strat.url : `${baseUrl}${strat.url}`;
          const fetchHeaders: Record<string, string> = strat.method === 'presigned' ? {} : serviceHeaders;
          objRes = await fetchWithMediaTimeout(targetUrl, { headers: fetchHeaders }, deps);
        }
      }
    }
    if (!objRes.ok) {
      return { ok: false, status: objRes.status === 404 ? 404 : 503 };
    }
    const contentType = objRes.headers.get('content-type') || 'application/octet-stream';
    const bytes = new Uint8Array(await objRes.arrayBuffer());
    writeL1CachedObject(objectKey, bytes, contentType);
    return { ok: true, bytes, contentType };
  } catch {
    return { ok: false, status: 503 };
  }
}

async function handleGet(
  req: Request,
  baseUrl: string,
  apiKey: string,
  jwt: string,
  deps: MediaGuardDeps
): Promise<Response> {
  const url = new URL(req.url);
  const objectKey = (url.searchParams.get('key') ?? '').trim();
  if (!VALID_KEY_REGEX.test(objectKey)) {
    return jsonResp({ error: 'FORBIDDEN', message: 'Akses berkas ujian ditolak.' }, 403);
  }

  const authOutcome = await authorizeExamMediaGet(baseUrl, jwt, objectKey, deps);
  if (authOutcome.outcome === 'UNAUTHORIZED') {
    return jsonResp({ error: 'UNAUTHORIZED', message: 'Sesi autentikasi media tidak valid atau berakhir.' }, 401);
  }
  if (authOutcome.outcome === 'UPSTREAM_BUSY') {
    return jsonResp(
      {
        error: 'MEDIA_UPSTREAM_BUSY',
        retryable: true,
        message: 'Server media sedang melayani banyak peserta. Gambar akan dimuat ulang otomatis.',
      },
      503,
      { 'Retry-After': '2' }
    );
  }
  if (authOutcome.outcome === 'STORAGE_DISABLED') {
    return jsonResp(
      {
        error: 'MEDIA_STORAGE_DISABLED_FAIL_CLOSED',
        message: 'Fitur penyimpanan media soal masih dinonaktifkan secara aman (503 fail-closed).',
      },
      503
    );
  }
  if (authOutcome.outcome === 'FORBIDDEN') {
    return jsonResp({ error: 'FORBIDDEN', message: 'Anda tidak berhak mengakses media soal ini.' }, 403);
  }

  const securityMediaHeaders = (contentType: string, cacheStatus: 'HIT' | 'COALESCED' | 'MISS') => ({
    ...corsHeaders(),
    'Content-Type': contentType,
    'X-Content-Type-Options': 'nosniff',
    'Content-Security-Policy': "default-src 'none'; sandbox",
    'Cache-Control': 'private, no-store, no-cache, must-revalidate',
    Pragma: 'no-cache',
    Vary: 'Authorization',
    'X-MAS-Media-Cache': cacheStatus,
  });

  const cached = readL1CachedObject(objectKey);
  if (cached) {
    const copy = new Uint8Array(cached.bytes.byteLength);
    copy.set(cached.bytes);
    return new Response(copy.buffer, {
      status: 200,
      headers: securityMediaHeaders(cached.contentType, 'HIT'),
    });
  }

  const existingInFlight = inFlightObjectReads.get(objectKey);
  if (existingInFlight) {
    const shared = await existingInFlight;
    if (!shared.ok) {
      if (shared.status === 404) {
        return jsonResp({ error: 'NOT_FOUND', message: 'Media soal tidak ditemukan.' }, 404);
      }
      return jsonResp(
        {
          error: 'MEDIA_UPSTREAM_BUSY',
          retryable: true,
          message: 'Server penyimpanan media sedang sibuk. Silakan coba lagi.',
        },
        503,
        { 'Retry-After': '2' }
      );
    }
    const copy = new Uint8Array(shared.bytes.byteLength);
    copy.set(shared.bytes);
    return new Response(copy.buffer, {
      status: 200,
      headers: securityMediaHeaders(shared.contentType, 'COALESCED'),
    });
  }

  const serviceHeaders = { Authorization: `Bearer ${apiKey}`, 'X-API-Key': apiKey };
  const readPromise = fetchObjectBinaryFromStorage(baseUrl, serviceHeaders, objectKey, deps).finally(() => {
    if (inFlightObjectReads.get(objectKey) === readPromise) {
      inFlightObjectReads.delete(objectKey);
    }
  });
  inFlightObjectReads.set(objectKey, readPromise);

  const fetched = await readPromise;
  if (!fetched.ok) {
    if (fetched.status === 404) {
      return jsonResp({ error: 'NOT_FOUND', message: 'Media soal tidak ditemukan.' }, 404);
    }
    return jsonResp(
      {
        error: 'MEDIA_UPSTREAM_BUSY',
        retryable: true,
        message: 'Server penyimpanan media sedang sibuk. Silakan coba lagi.',
      },
      503,
      { 'Retry-After': '2' }
    );
  }

  const copy = new Uint8Array(fetched.bytes.byteLength);
  copy.set(fetched.bytes);
  return new Response(copy.buffer, {
    status: 200,
    headers: securityMediaHeaders(fetched.contentType, 'MISS'),
  });
}

async function handleUpload(req: Request, baseUrl: string, apiKey: string, jwt: string): Promise<Response> {
  const enabled = await checkStorageEnabled(baseUrl, jwt);
  if (!enabled) {
    return jsonResp(
      {
        error: 'MEDIA_STORAGE_DISABLED_FAIL_CLOSED',
        message: 'Fitur penyimpanan media soal masih dinonaktifkan secara aman (503 fail-closed).',
      },
      503
    );
  }

  const adminRes = await callRpc(baseUrl, 'rpc_verify_admin_caller', jwt, {});
  const adminBody = (await adminRes.json().catch(() => ({}))) as { is_admin?: boolean; admin_user_id?: string };
  if (!adminRes.ok || adminBody?.is_admin !== true) {
    return jsonResp({ error: 'FORBIDDEN', message: 'Hanya Administrator aktif yang dapat mengunggah media.' }, 403);
  }

  const ct = (req.headers.get('content-type') ?? '').toLowerCase();
  let paketId = '';
  let idSoal = '';
  let fileName = 'gambar-soal.png';
  let mimeType = '';
  let bytes: Uint8Array;

  if (ct.includes('multipart/form-data')) {
    let fd: FormData;
    try {
      fd = await req.formData();
    } catch {
      return jsonResp(
        { error: 'INVALID_MULTIPART', message: 'Payload multipart tidak valid atau terpotong proxy.' },
        400
      );
    }
    paketId = String(fd.get('paket_id') ?? '').trim();
    idSoal = String(fd.get('id_soal') ?? '').trim();
    const file = fd.get('file');
    if (!(file instanceof Blob)) {
      return jsonResp({ error: 'MISSING_FILE', message: 'Berkas gambar tidak ditemukan pada permintaan.' }, 400);
    }
    fileName = 'name' in file && typeof (file as File).name === 'string' ? (file as File).name : 'gambar-soal.png';
    mimeType = (file.type || String(fd.get('mime_type') ?? '')).trim().toLowerCase();
    bytes = new Uint8Array(await file.arrayBuffer());
  } else {
    const body = (await req.json().catch(() => null)) as Record<string, unknown> | null;
    if (!body) return jsonResp({ error: 'INVALID_BODY', message: 'Payload JSON tidak valid.' }, 400);
    paketId = String(body.paket_id ?? '').trim();
    idSoal = String(body.id_soal ?? '').trim();
    fileName = String(body.file_name ?? 'gambar-soal.png').trim();
    mimeType = String(body.mime_type ?? '').trim().toLowerCase();
    const b64 = String(body.base64 ?? '').trim();
    if (!b64) return jsonResp({ error: 'MISSING_DATA', message: 'Data gambar kosong.' }, 400);
    let bin: string;
    try {
      bin = atob(b64);
    } catch {
      return jsonResp({ error: 'INVALID_BASE64', message: 'Encoding base64 gambar tidak valid.' }, 400);
    }
    bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i += 1) bytes[i] = bin.charCodeAt(i);
  }

  const safePaket = paketId.replace(/[^A-Za-z0-9_-]/g, '');
  const safeSoal = idSoal.replace(/[^A-Za-z0-9_-]/g, '');
  if (!safePaket || !safeSoal) {
    return jsonResp({ error: 'INVALID_IDS', message: 'paket_id dan id_soal wajib diisi valid.' }, 400);
  }
  if (bytes.length === 0 || bytes.length > MAX_EXAM_MEDIA_BYTES) {
    return jsonResp({ error: 'INVALID_SIZE', message: 'Ukuran berkas harus antara 1 byte hingga 2 MB.' }, 400);
  }
  if (/\.(svg|html?|xhtml|js|mjs|php)$/i.test(fileName) || hasDangerousHead(bytes)) {
    return jsonResp({ error: 'DANGEROUS_PAYLOAD', message: 'Konten SVG/HTML/skrip berbahaya ditolak.' }, 400);
  }
  const detectedMime = detectMagicMime(bytes);
  if (!detectedMime || !ALLOWED_MIME_TYPES.has(detectedMime) || (mimeType && mimeType !== detectedMime)) {
    return jsonResp(
      { error: 'UNSUPPORTED_OR_MISMATCHED_IMAGE', message: 'Hanya PNG, JPEG, atau WebP valid (lolos magic-byte) yang diizinkan.' },
      400
    );
  }

  const digestHex = await sha256Hex(bytes);
  const serviceHeaders = { Authorization: `Bearer ${apiKey}`, 'X-API-Key': apiKey };

  // Deduplicate identical binary uploads within (paket_id, id_soal) before hitting storage
  const existingAssetRes = await fetch(
    `${baseUrl}/api/database/records/exam_media_assets?select=object_key,mime_type,size_bytes,sha256_hex&paket_id=eq.${encodeURIComponent(
      safePaket
    )}&id_soal=eq.${encodeURIComponent(safeSoal)}&sha256_hex=eq.${encodeURIComponent(digestHex)}&limit=1`,
    { headers: serviceHeaders }
  );
  if (existingAssetRes.ok) {
    const existingRows = (await existingAssetRes.json().catch(() => [])) as Array<{
      object_key?: string;
      mime_type?: string;
      size_bytes?: number;
      sha256_hex?: string;
    }>;
    const hit = existingRows[0];
    if (hit?.object_key && VALID_KEY_REGEX.test(hit.object_key)) {
      writeL1CachedObject(hit.object_key, bytes, hit.mime_type || detectedMime);
      const fnOrigin = new URL(req.url).origin;
      return jsonResp(
        {
          ok: true,
          deduplicated: true,
          bucket: EXAM_MEDIA_BUCKET,
          key: hit.object_key,
          url: `${fnOrigin}/functions/exam-media-guard?key=${encodeURIComponent(hit.object_key)}`,
          mime_type: hit.mime_type || detectedMime,
          size_bytes: hit.size_bytes ?? bytes.length,
          sha256_hex: hit.sha256_hex || digestHex,
        },
        200
      );
    }
  }

  const ext = EXT_BY_MIME[detectedMime];
  const stem =
    fileName
      .replace(/\.[^.]+$/, '')
      .toLowerCase()
      .replace(/[^a-z0-9._-]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 48) || 'gambar-soal';
  const objectKey = `packages/${safePaket}/${safeSoal}/${crypto.randomUUID()}-${stem}.${ext}`;

  const canWriteRes = await callRpc(baseUrl, 'can_write_exam_media_object', jwt, {
    p_bucket: EXAM_MEDIA_BUCKET,
    p_key: objectKey,
    p_mime_type: detectedMime,
    p_size: bytes.length,
  });
  const canWrite = canWriteRes.ok ? (await canWriteRes.json().catch(() => false)) === true : false;
  if (!canWrite) {
    return jsonResp({ error: 'FORBIDDEN', message: 'Validasi izin penyimpanan media ditolak server.' }, 403);
  }
  const stratRes = await fetch(`${baseUrl}/api/storage/buckets/${EXAM_MEDIA_BUCKET}/upload-strategy`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...serviceHeaders },
    body: JSON.stringify({ filename: objectKey, contentType: detectedMime, size: bytes.length }),
  });

  const blob = new Blob([bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer], {
    type: detectedMime,
  });
  let storageUploaded = false;
  if (stratRes.ok) {
    const strat = (await stratRes.json().catch(() => null)) as {
      method?: string;
      uploadUrl?: string;
      fields?: Record<string, string>;
      confirmRequired?: boolean;
      confirmUrl?: string;
    } | null;
    if (strat?.method === 'presigned' && strat.uploadUrl) {
      const s3Fd = new FormData();
      if (strat.fields) {
        for (const [k, v] of Object.entries(strat.fields)) s3Fd.append(k, v);
      }
      s3Fd.append('file', blob, fileName);
      const s3Up = await fetch(strat.uploadUrl, { method: 'POST', body: s3Fd });
      if (!s3Up.ok) {
        return jsonResp({ error: 'STORAGE_UPLOAD_FAILED', message: 'Gagal mengunggah media ke storage.' }, 502);
      }
      if (strat.confirmRequired && strat.confirmUrl) {
        const cUrl = strat.confirmUrl.startsWith('http') ? strat.confirmUrl : `${baseUrl}${strat.confirmUrl}`;
        await fetch(cUrl, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', ...serviceHeaders },
          body: JSON.stringify({ size: bytes.length, contentType: detectedMime }),
        });
      }
      storageUploaded = true;
    }
  }

  if (!storageUploaded) {
    const upFd = new FormData();
    upFd.append('file', blob, fileName);
    const dirRes = await fetch(
      `${baseUrl}/api/storage/buckets/${EXAM_MEDIA_BUCKET}/objects/${encodeURIComponent(objectKey)}`,
      {
        method: 'PUT',
        headers: serviceHeaders,
        body: upFd,
      }
    );
    if (!dirRes.ok) {
      return jsonResp({ error: 'STORAGE_UPLOAD_FAILED', message: 'Gagal mengunggah media ke bucket.' }, 502);
    }
  }

  const regRes = await fetch(`${baseUrl}/api/database/records/exam_media_assets`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${jwt}`,
      Prefer: 'return=representation',
    },
    body: JSON.stringify([
      {
        bucket: EXAM_MEDIA_BUCKET,
        object_key: objectKey,
        paket_id: safePaket,
        id_soal: safeSoal,
        mime_type: detectedMime,
        size_bytes: bytes.length,
        sha256_hex: digestHex,
        uploaded_by: adminBody.admin_user_id ?? null,
      },
    ]),
  });

  if (!regRes.ok) {
    await fetch(`${baseUrl}/api/storage/buckets/${EXAM_MEDIA_BUCKET}/objects/${encodeURIComponent(objectKey)}`, {
      method: 'DELETE',
      headers: serviceHeaders,
    }).catch(() => undefined);
    return jsonResp({ error: 'REGISTRY_INSERT_FAILED', message: 'Gagal mencatat aset media ke database.' }, 500);
  }

  // Pre-warm immutable object in L1 binary cache immediately after registry commit
  writeL1CachedObject(objectKey, bytes, detectedMime);

  const fnOrigin = new URL(req.url).origin;
  return jsonResp(
    {
      ok: true,
      bucket: EXAM_MEDIA_BUCKET,
      key: objectKey,
      url: `${fnOrigin}/functions/exam-media-guard?key=${encodeURIComponent(objectKey)}`,
      mime_type: detectedMime,
      size_bytes: bytes.length,
      sha256_hex: digestHex,
    },
    201
  );
}

async function handleDelete(req: Request, baseUrl: string, apiKey: string, jwt: string): Promise<Response> {
  const url = new URL(req.url);
  const objectKey = (url.searchParams.get('key') ?? '').trim();
  if (!VALID_KEY_REGEX.test(objectKey)) {
    return jsonResp({ error: 'INVALID_KEY', message: 'Key objek tidak valid.' }, 400);
  }
  const enabled = await checkStorageEnabled(baseUrl, jwt);
  if (!enabled) {
    return jsonResp({ error: 'MEDIA_STORAGE_DISABLED_FAIL_CLOSED', message: 'Storage media sedang nonaktif.' }, 503);
  }
  const adminRes = await callRpc(baseUrl, 'rpc_verify_admin_caller', jwt, {});
  const adminBody = (await adminRes.json().catch(() => ({}))) as { is_admin?: boolean };
  if (!adminRes.ok || adminBody?.is_admin !== true) {
    return jsonResp({ error: 'FORBIDDEN', message: 'Hanya Administrator aktif yang dapat menghapus media.' }, 403);
  }

  const keyParts = objectKey.split('/');
  const targetPaketId = keyParts[1] ?? '';

  const serviceHeaders = { Authorization: `Bearer ${apiKey}`, 'X-API-Key': apiKey };
  if (targetPaketId) {
    const activeRes = await fetch(
      `${baseUrl}/api/database/records/exam_attempts?select=id&paket_id=eq.${encodeURIComponent(
        targetPaketId
      )}&status=eq.IN_PROGRESS&limit=1`,
      { headers: serviceHeaders }
    );
    if (activeRes.ok) {
      const activeList = (await activeRes.json().catch(() => [])) as Array<{ id: string }>;
      if (activeList.length > 0) {
        return jsonResp(
          {
            error: 'ACTIVE_EXAM_MEDIA_LOCKED',
            message: 'Media tidak dapat dihapus saat paket sedang dipakai ujian aktif (IN_PROGRESS).',
          },
          409
        );
      }
    }

    const qRes = await fetch(
      `${baseUrl}/api/database/records/questions?select=id_soal,media_keys&paket_id=eq.${encodeURIComponent(
        targetPaketId
      )}`,
      { headers: serviceHeaders }
    );
    if (qRes.ok) {
      const qList = (await qRes.json().catch(() => [])) as Array<{
        id_soal?: string;
        media_keys?: string[];
      }>;
      const refQ = qList.find((q) => Array.isArray(q.media_keys) && q.media_keys.includes(objectKey));
      if (refQ) {
        return jsonResp(
          {
            error: 'MEDIA_REFERENCED_BY_QUESTION',
            message: `Media masih terhubung pada butir soal ${refQ.id_soal ?? ''}. Hapus gambar dari soal terlebih dahulu.`,
          },
          409
        );
      }
    }
  }

  evictL1CachedObject(objectKey);
  await fetch(`${baseUrl}/api/database/records/exam_media_assets?object_key=eq.${encodeURIComponent(objectKey)}`, {
    method: 'DELETE',
    headers: { Authorization: `Bearer ${jwt}` },
  });
  await fetch(`${baseUrl}/api/storage/buckets/${EXAM_MEDIA_BUCKET}/objects/${encodeURIComponent(objectKey)}`, {
    method: 'DELETE',
    headers: serviceHeaders,
  });
  return jsonResp({ ok: true, deleted_key: objectKey }, 200);
}

export async function handleExamMediaGuardRequest(
  req: Request,
  customDeps?: Partial<MediaGuardDeps>
): Promise<Response> {
  if (req.method === 'OPTIONS') {
    return new Response(null, { status: 204, headers: corsHeaders() });
  }

  const deps = resolveMediaDeps(customDeps);
  if (!deps.baseUrl || !deps.apiKey) {
    return jsonResp({ error: 'MISCONFIGURED', message: 'Konfigurasi server media belum lengkap.' }, 500);
  }

  const jwt = extractBearer(req);
  if (!jwt) {
    return jsonResp({ error: 'UNAUTHORIZED', message: 'Autentikasi Bearer diperlukan.' }, 401);
  }

  try {
    if (req.method === 'GET') return await handleGet(req, deps.baseUrl, deps.apiKey, jwt, deps);
    if (req.method === 'POST') return await handleUpload(req, deps.baseUrl, deps.apiKey, jwt);
    if (req.method === 'DELETE') return await handleDelete(req, deps.baseUrl, deps.apiKey, jwt);

    return jsonResp({ error: 'METHOD_NOT_ALLOWED', message: 'Metode HTTP tidak diizinkan.' }, 405);
  } catch (err) {
    console.error('EXAM_MEDIA_GUARD_UNHANDLED', err instanceof Error ? err.message : String(err));
    return jsonResp({ error: 'INTERNAL_ERROR', message: 'Gagal memproses permintaan media ujian.' }, 500);
  }
}

export default async function (req: Request): Promise<Response> {
  return await handleExamMediaGuardRequest(req);
}
