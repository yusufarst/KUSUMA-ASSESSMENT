// MAS V4 — Fail-Closed Exam Media Storage Guard Module (`exam-media` Private Bucket)
// - Validates image buffers strictly by magic bytes (PNG/JPEG/WebP), blocking SVG/HTML/XSS payloads.
// - Enforces fail-closed asset registry parity with `public.exam_media_assets` & PostgreSQL RLS
//   (`can_write_exam_media_object` / `can_read_exam_media_object`).
// - Provides server-mediated upload/download proxy logic for environments where client-side custom RLS
//   policies on system `storage.objects` cannot be installed by `project_admin`.

import crypto from 'node:crypto';

export const EXAM_MEDIA_BUCKET = 'exam-media';
export const MAX_EXAM_MEDIA_BYTES = 2 * 1024 * 1024; // 2 MB per question image
export const ALLOWED_MEDIA_MIME_TYPES = Object.freeze(['image/png', 'image/jpeg', 'image/webp']);

const EXT_BY_MIME = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/webp': 'webp',
};

const VALID_KEY_REGEX =
  /^packages\/([A-Za-z0-9_-]+)\/([A-Za-z0-9_-]+)\/[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}-[A-Za-z0-9._-]+\.(png|jpg|jpeg|webp)$/;

function detectMagicMimeType(bytes) {
  if (!(bytes instanceof Uint8Array) || bytes.length < 12) return null;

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

function hasDangerousTextSignature(bytes) {
  const head = new TextDecoder('utf-8', { fatal: false }).decode(bytes.subarray(0, 256)).trim().toLowerCase();
  return head.includes('<svg') || head.includes('<script') || head.includes('<!doctype') || head.includes('<html');
}

export function computeSha256Hex(buffer) {
  const bytes = buffer instanceof Uint8Array ? buffer : new Uint8Array(buffer ?? []);
  return crypto.createHash('sha256').update(bytes).digest('hex');
}

export function validateMediaBuffer({ buffer, mimeType, fileName, maxBytes = MAX_EXAM_MEDIA_BYTES }) {
  const bytes = buffer instanceof Uint8Array ? buffer : new Uint8Array(buffer ?? []);
  if (bytes.length === 0) {
    return { valid: false, reason: 'EMPTY_FILE', message: 'Berkas gambar tidak boleh kosong.' };
  }
  if (bytes.length > maxBytes) {
    return {
      valid: false,
      reason: 'FILE_TOO_LARGE',
      message: `Ukuran gambar melebihi batas maksimal ${Math.round(maxBytes / (1024 * 1024))} MB.`,
    };
  }

  const normalizedMime = String(mimeType ?? '').trim().toLowerCase();
  if (!ALLOWED_MEDIA_MIME_TYPES.includes(normalizedMime)) {
    return {
      valid: false,
      reason: 'UNSUPPORTED_MIME',
      message: 'Format gambar harus PNG, JPG/JPEG, atau WebP (SVG/HTML ditolak).',
    };
  }

  if (fileName && /\.(svg|html?|xhtml|js|mjs|php)$/i.test(String(fileName))) {
    return {
      valid: false,
      reason: 'DANGEROUS_EXTENSION',
      message: 'Ekstensi berkas berisiko tinggi tidak diizinkan.',
    };
  }

  if (hasDangerousTextSignature(bytes)) {
    return {
      valid: false,
      reason: 'DANGEROUS_PAYLOAD',
      message: 'Konten berkas mengandung markup berbahaya dan ditolak.',
    };
  }

  const detectedMime = detectMagicMimeType(bytes);
  if (!detectedMime || detectedMime !== normalizedMime) {
    return {
      valid: false,
      reason: 'MAGIC_BYTE_MISMATCH',
      message: 'Tanda tangan biner berkas tidak cocok dengan tipe gambar yang diklaim.',
    };
  }

  return {
    valid: true,
    detectedMime,
    size: bytes.length,
    sha256Hex: computeSha256Hex(bytes),
  };
}

export function buildExamMediaKey({ paketId, idSoal, fileName, mimeType, uuid = crypto.randomUUID() }) {
  const safePaket = String(paketId ?? '').trim().replace(/[^A-Za-z0-9_-]/g, '');
  const safeSoal = String(idSoal ?? '').trim().replace(/[^A-Za-z0-9_-]/g, '');
  if (!safePaket || !safeSoal) {
    throw new Error('paketId dan idSoal wajib valid untuk membuat object key exam-media.');
  }

  const ext = EXT_BY_MIME[String(mimeType ?? '').trim().toLowerCase()];
  if (!ext) {
    throw new Error(`MIME type tidak didukung untuk object key exam-media: ${mimeType}`);
  }

  const rawBase = String(fileName ?? 'image')
    .replace(/\.[^.]+$/, '')
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48);
  const stem = rawBase || 'gambar-soal';

  const key = `packages/${safePaket}/${safeSoal}/${uuid}-${stem}.${ext}`;
  if (!VALID_KEY_REGEX.test(key)) {
    throw new Error(`Generated key failed immutable format validation: ${key}`);
  }
  return key;
}

export function authorizeMediaAccess({
  action,
  actor,
  storageEnabled = false,
  bucket = EXAM_MEDIA_BUCKET,
  objectKey,
  mimeType = null,
  size = 0,
  expectedSha256Hex = null,
  registeredAssets = null,
  activeAttempts = [],
  proctorPackages = [],
  nowMs = Date.now(),
}) {
  if (storageEnabled !== true) {
    return { allowed: false, reason: 'MEDIA_STORAGE_DISABLED_FAIL_CLOSED' };
  }
  if (bucket !== EXAM_MEDIA_BUCKET) {
    return { allowed: false, reason: 'WRONG_BUCKET' };
  }
  if (!actor || !actor.role) {
    return { allowed: false, reason: 'UNAUTHENTICATED' };
  }

  if (action === 'write' || action === 'delete') {
    if (actor.role !== 'ADMIN') {
      return { allowed: false, reason: 'ADMIN_ONLY_WRITE' };
    }
    if (action === 'write') {
      if (!VALID_KEY_REGEX.test(String(objectKey ?? ''))) {
        return { allowed: false, reason: 'INVALID_IMMUTABLE_KEY' };
      }
      if (!ALLOWED_MEDIA_MIME_TYPES.includes(String(mimeType ?? '').toLowerCase())) {
        return { allowed: false, reason: 'UNSUPPORTED_MIME' };
      }
      if (Number(size) <= 0 || Number(size) > MAX_EXAM_MEDIA_BYTES) {
        return { allowed: false, reason: 'INVALID_SIZE' };
      }
    }
    return { allowed: true, reason: 'ADMIN_AUTHORIZED' };
  }

  if (action === 'read') {
    const match = VALID_KEY_REGEX.exec(String(objectKey ?? ''));
    if (!match) {
      return { allowed: false, reason: 'INVALID_KEY_FORMAT' };
    }

    // Fail-closed: asset MUST exist in `public.exam_media_assets` registry
    const asset = Array.isArray(registeredAssets)
      ? registeredAssets.find((a) => a.bucket === bucket && a.object_key === objectKey)
      : null;
    if (!asset) {
      return { allowed: false, reason: 'UNREGISTERED_ASSET_FAIL_CLOSED' };
    }
    if (expectedSha256Hex && asset.sha256_hex && asset.sha256_hex !== expectedSha256Hex) {
      return { allowed: false, reason: 'ASSET_DIGEST_MISMATCH' };
    }

    const keyPaketId = match[1];

    if (actor.role === 'ADMIN') {
      return { allowed: true, reason: 'ADMIN_AUTHORIZED' };
    }

    if (actor.role === 'PENGAWAS') {
      return proctorPackages.includes(keyPaketId)
        ? { allowed: true, reason: 'PROCTOR_ASSIGNED' }
        : { allowed: false, reason: 'PROCTOR_NOT_ASSIGNED_TO_PACKAGE' };
    }

    if (actor.role === 'SISWA') {
      const okAttempt = activeAttempts.find((att) => {
        if (att.id_siswa !== actor.id_siswa || att.paket_id !== keyPaketId) return false;
        if (att.status !== 'IN_PROGRESS' || att.is_blocked || att.is_stopped) return false;
        if (att.deadline_at && nowMs > new Date(att.deadline_at).getTime() + 15_000) return false;
        if (att.pending_grace_until && nowMs > new Date(att.pending_grace_until).getTime() + 3_000) {
          return false;
        }
        return true;
      });
      return okAttempt
        ? { allowed: true, reason: 'STUDENT_ACTIVE_ATTEMPT' }
        : { allowed: false, reason: 'STUDENT_NO_ACTIVE_ATTEMPT_FOR_PACKAGE' };
    }
  }

  return { allowed: false, reason: 'UNKNOWN_ACTION_OR_ROLE' };
}

export function buildMediaKeyRecord({ url, key, mimeType, size, sha256Hex = '', altText = '' }) {
  if (!url || !key) {
    throw new Error('Kedua field `url` dan `key` wajib disimpan sesuai konvensi InsForge Storage.');
  }
  return {
    bucket: EXAM_MEDIA_BUCKET,
    url: String(url),
    key: String(key),
    mime_type: String(mimeType),
    size: Number(size),
    sha256_hex: String(sha256Hex),
    alt_text: String(altText ?? ''),
  };
}

// Fail-closed server proxy evaluator for private `exam-media` reads via Edge Function / PostgreSQL RLS.
// Stays disabled (HTTP 503) unless `storageEnabled` or DB `is_exam_media_storage_enabled` is explicitly TRUE,
// and enforces PostgreSQL `can_read_exam_media_object` check with caller JWT BEFORE fetching binary from private Storage.
export async function serveProtectedMediaDownload({
  callerJwt,
  objectKey,
  baseUrl,
  serviceKey,
  fetchFn,
  storageEnabled = undefined,
}) {
  if (!callerJwt || !VALID_KEY_REGEX.test(String(objectKey ?? ''))) {
    return new Response(JSON.stringify({ error: 'FORBIDDEN', message: 'Akses berkas ujian ditolak.' }), {
      status: 403,
      headers: { 'Content-Type': 'application/json' },
    });
  }

  if (storageEnabled === false) {
    return new Response(
      JSON.stringify({
        error: 'MEDIA_STORAGE_DISABLED_FAIL_CLOSED',
        message: 'Fitur penyimpanan media soal masih dinonaktifkan secara aman hingga isolasi Storage diverifikasi.',
      }),
      {
        status: 503,
        headers: { 'Content-Type': 'application/json' },
      }
    );
  }

  const checkRes = await fetchFn(`${baseUrl}/api/database/rpc/can_read_exam_media_object`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${callerJwt}`,
    },
    body: JSON.stringify({ p_bucket: EXAM_MEDIA_BUCKET, p_key: objectKey }),
  });

  const allowed = checkRes.ok ? await checkRes.json().catch(() => false) : false;
  if (allowed !== true) {
    let enabled = storageEnabled;
    if (enabled === undefined) {
      const gateRes = await fetchFn(`${baseUrl}/api/database/rpc/is_exam_media_storage_enabled`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${callerJwt}`,
        },
        body: '{}',
      });
      enabled = gateRes.ok ? (await gateRes.json().catch(() => false)) === true : false;
    }
    if (enabled !== true) {
      return new Response(
        JSON.stringify({
          error: 'MEDIA_STORAGE_DISABLED_FAIL_CLOSED',
          message: 'Fitur penyimpanan media soal masih dinonaktifkan secara aman hingga isolasi Storage diverifikasi.',
        }),
        {
          status: 503,
          headers: { 'Content-Type': 'application/json' },
        }
      );
    }
    return new Response(JSON.stringify({ error: 'FORBIDDEN', message: 'Anda tidak berhak mengakses media soal ini.' }), {
      status: 403,
      headers: { 'Content-Type': 'application/json' },
    });
  }

  const objRes = await fetchFn(
    `${baseUrl}/api/storage/buckets/${EXAM_MEDIA_BUCKET}/objects/${encodeURIComponent(objectKey)}`,
    {
      method: 'GET',
      headers: { Authorization: `Bearer ${serviceKey}` },
    }
  );
  if (!objRes.ok) {
    return new Response(JSON.stringify({ error: 'NOT_FOUND', message: 'Media soal tidak ditemukan.' }), {
      status: objRes.status === 404 ? 404 : 502,
      headers: { 'Content-Type': 'application/json' },
    });
  }

  const contentType = objRes.headers.get('content-type') || 'application/octet-stream';
  const buf = await objRes.arrayBuffer();
  return new Response(buf, {
    status: 200,
    headers: {
      'Content-Type': contentType,
      'X-Content-Type-Options': 'nosniff',
      'Content-Security-Policy': "default-src 'none'; sandbox",
      'Cache-Control': 'private, no-store, no-cache, must-revalidate',
      Pragma: 'no-cache',
      Vary: 'Authorization',
    },
  });
}

export function evaluateMediaDeletionGuard({
  activeAttemptsCount = 0,
  referencedQuestionsCount = 0,
}) {
  if (Number(activeAttemptsCount) > 0) {
    return {
      allowed: false,
      status: 409,
      error: 'ACTIVE_EXAM_MEDIA_LOCKED',
      message: 'Media tidak dapat dihapus saat paket sedang dipakai ujian aktif (IN_PROGRESS).',
    };
  }
  if (Number(referencedQuestionsCount) > 0) {
    return {
      allowed: false,
      status: 409,
      error: 'MEDIA_REFERENCED_BY_QUESTION',
      message: 'Media masih terhubung pada butir soal aktif.',
    };
  }
  return { allowed: true, status: 200, error: null, message: 'OK' };
}
