/**
 * SL6A — client-side ACX (Universal Action Confirmation) adaptor for the school-local server.
 *
 * Server contract (apps/server/src/gateway/acxGuard.ts, `SL6_ACX_CLIENT_CONTRACT`): every manual staff mutation must
 * carry `X-Action-Confirmed: true` and an `Idempotency-Key`; some also need `X-Reauth-Password`. Missing elements are
 * rejected with HTTP 428 BEFORE any side effect (`CONFIRMATION_REQUIRED`, `IDEMPOTENCY_KEY_REQUIRED`,
 * `REAUTH_REQUIRED`).
 *
 * This module never replaces server enforcement. It only:
 *  1. Attaches confirmation + a deterministic idempotency key to requests issued inside an explicitly confirmed
 *     staff action (`runConfirmedStaffAction`, used by `ConsequenceConfirmDialog` and dedicated workflows).
 *  2. Answers a server 428 challenge for requests issued OUTSIDE such a scope by asking the user through the
 *     registered confirmation host (a meaningful dialog with action, object, consequences, Cancel and an explicit
 *     affirmative button). Cancel throws `AcxCancelledError` and the request is never re-sent (no mutation).
 *  3. Retries an ambiguous request with the SAME idempotency key so the server replays instead of duplicating.
 *
 * Student requests never hit a 428 challenge (no student operation requires staff confirmation), so the host is
 * never shown to students.
 */

export const ACX_HEADER_CONFIRM = 'X-Action-Confirmed';
export const ACX_HEADER_IDEMPOTENCY = 'Idempotency-Key';
export const ACX_HEADER_REAUTH = 'X-Reauth-Password';
export const ACX_CHALLENGE_STATUS = 428;
export const ACX_CHALLENGE_CODES = Object.freeze([
  'CONFIRMATION_REQUIRED',
  'IDEMPOTENCY_KEY_REQUIRED',
  'REAUTH_REQUIRED',
] as const);
/** Server rejects keys longer than 128 characters. */
export const ACX_MAX_IDEMPOTENCY_KEY_LENGTH = 128;
/** Safety stop: a confirmed scope never outlives this window even if its promise never settles. */
export const ACX_SCOPE_MAX_AGE_MS = 10 * 60_000;

export type AcxRequestKind = 'REST' | 'RPC' | 'MEDIA';

export interface AcxRequestDescriptor {
  kind: AcxRequestKind;
  method: string;
  /** Table name, RPC name or media endpoint. */
  target: string;
  rowCount?: number;
}

export interface AcxActionMeta {
  /** Short Indonesian action label, e.g. "Simpan 12 soal hasil impor". */
  action: string;
  /** Affected object, e.g. "Paket EKO-10 — Ekonomi". */
  target?: string;
}

export interface AcxConfirmationRequest {
  title: string;
  summary: string;
  consequences: string[];
  requiresReauth: boolean;
  /** Error message from the previous attempt (e.g. wrong password); never contains secrets. */
  previousError?: string;
  /** Explicit affirmative button text (defaults to "Ya, lanjutkan"). */
  confirmLabel?: string;
  tone?: 'primary' | 'destructive' | 'warning';
}

export interface AcxConfirmationResult {
  confirmed: boolean;
  reauthPassword?: string;
}

export type AcxConfirmer = (req: AcxConfirmationRequest) => Promise<AcxConfirmationResult>;

export class AcxCancelledError extends Error {
  readonly code = 'ACX_CANCELLED';
  constructor(message = 'Tindakan dibatalkan. Tidak ada perubahan yang dikirim ke server.') {
    super(message);
    this.name = 'AcxCancelledError';
  }
}

interface AcxScope {
  readonly id: string;
  readonly meta: AcxActionMeta;
  readonly startedAt: number;
  reauthPassword?: string;
  ended: boolean;
}

const scopeStack: AcxScope[] = [];
let registeredConfirmer: AcxConfirmer | null = null;

function randomId(): string {
  const c = globalThis.crypto as Crypto | undefined;
  if (c && typeof c.randomUUID === 'function') return c.randomUUID();
  const bytes = new Uint8Array(16);
  if (c && typeof c.getRandomValues === 'function') c.getRandomValues(bytes);
  else for (let i = 0; i < bytes.length; i += 1) bytes[i] = Math.floor(Math.random() * 256);
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}

/** Two independent 32-bit FNV-1a passes → 16 hex chars; deterministic, synchronous, dependency-free. */
export function fingerprintRequest(method: string, target: string, body: string): string {
  const input = `${method.toUpperCase()}\n${target}\n${body}`;
  let h1 = 0x811c9dc5;
  let h2 = 0x01000193 ^ 0x5bd1e995;
  for (let i = 0; i < input.length; i += 1) {
    const ch = input.charCodeAt(i);
    h1 ^= ch;
    h1 = Math.imul(h1, 0x01000193) >>> 0;
    h2 ^= ch + 0x9e3779b9;
    h2 = Math.imul(h2, 0x01000193) >>> 0;
  }
  return `${h1.toString(16).padStart(8, '0')}${h2.toString(16).padStart(8, '0')}`;
}

export function registerAcxConfirmer(confirmer: AcxConfirmer): () => void {
  registeredConfirmer = confirmer;
  return () => {
    if (registeredConfirmer === confirmer) registeredConfirmer = null;
  };
}

export function hasAcxConfirmer(): boolean {
  return registeredConfirmer !== null;
}

function activeScope(now = Date.now()): AcxScope | null {
  for (let i = scopeStack.length - 1; i >= 0; i -= 1) {
    const s = scopeStack[i]!;
    if (!s.ended && now - s.startedAt <= ACX_SCOPE_MAX_AGE_MS) return s;
  }
  return null;
}

export function getActiveAcxAction(): AcxActionMeta | null {
  return activeScope()?.meta ?? null;
}

/**
 * Runs `fn` as ONE explicitly confirmed staff action. Every mutation issued while `fn` is pending carries the
 * confirmation header and an idempotency key derived from (scope id, method, target, body), so transport retries
 * of the same request replay on the server instead of executing twice.
 */
export async function runConfirmedStaffAction<T>(
  meta: AcxActionMeta,
  fn: () => T | Promise<T>,
  options?: { reauthPassword?: string }
): Promise<T> {
  const scope: AcxScope = {
    id: randomId(),
    meta,
    startedAt: Date.now(),
    ...(options?.reauthPassword ? { reauthPassword: options.reauthPassword } : {}),
    ended: false,
  };
  scopeStack.push(scope);
  try {
    return await fn();
  } finally {
    scope.ended = true;
    scope.reauthPassword = undefined;
    const idx = scopeStack.indexOf(scope);
    if (idx >= 0) scopeStack.splice(idx, 1);
  }
}

function buildKey(scopeId: string, method: string, target: string, body: string): string {
  return `mg6.${scopeId}.${fingerprintRequest(method, target, body)}`.slice(0, ACX_MAX_IDEMPOTENCY_KEY_LENGTH);
}

/** Headers for a request issued inside a confirmed scope; `{}` outside any scope. */
export function acxHeadersForRequest(method: string, target: string, body: string): Record<string, string> {
  const scope = activeScope();
  if (!scope) return {};
  const headers: Record<string, string> = {
    [ACX_HEADER_CONFIRM]: 'true',
    [ACX_HEADER_IDEMPOTENCY]: buildKey(scope.id, method, target, body),
  };
  if (scope.reauthPassword) headers[ACX_HEADER_REAUTH] = scope.reauthPassword;
  return headers;
}

export interface AcxChallenge {
  code: (typeof ACX_CHALLENGE_CODES)[number];
  message: string;
}

export function readAcxChallenge(status: number, body: unknown): AcxChallenge | null {
  if (status !== ACX_CHALLENGE_STATUS || !body || typeof body !== 'object') return null;
  const obj = body as Record<string, unknown>;
  const code = String(obj.code ?? obj.error ?? '');
  if (!(ACX_CHALLENGE_CODES as readonly string[]).includes(code)) return null;
  return {
    code: code as AcxChallenge['code'],
    message: typeof obj.message === 'string' ? obj.message.slice(0, 300) : '',
  };
}

const TARGET_LABELS: Readonly<Record<string, string>> = Object.freeze({
  questions: 'Soal',
  question_packages: 'Paket soal',
  students: 'Data siswa',
  staff_accounts: 'Akun staf',
  proctors: 'Data guru & pengawas',
  rooms: 'Ruang ujian',
  physical_rooms: 'Ruang fisik ujian',
  exam_sessions: 'Sesi ujian',
  exam_periods: 'Periode ujian',
  exam_participants: 'Peserta ujian',
  proctor_assignments: 'Penugasan pengawas',
  proctor_session_assignments: 'Penugasan pengawas ruang',
  practice_package_assignments: 'Penugasan latihan siswa',
  practice_proctor_assignments: 'Penugasan pengawas latihan',
  school_settings: 'Pengaturan sekolah',
  '/functions/exam-media-guard': 'Gambar soal',
  rpc_switch_my_staff_role: 'Ganti peran staf aktif',
  rpc_issue_proctor_token: 'Terbitkan kode buka blokir',
  rpc_sl6_issue_exam_unlock: 'Terbitkan izin buka blokir (kode/QR)',
  rpc_sl6_cancel_exam_unlock: 'Batalkan izin buka blokir',
  rpc_reset_participant_attempt: 'Reset percobaan peserta',
  rpc_stop_participant_attempt: 'Hentikan paksa ujian peserta',
  rpc_admin_set_staff_capabilities: 'Atur hak akses Guru/Pengawas',
  rpc_admin_set_admin_account_status: 'Ubah status akun Admin',
  rpc_admin_update_exam_participant: 'Ubah penempatan peserta ujian',
  rpc_admin_move_student_stable_placement: 'Pindahkan ruang tetap siswa',
  rpc_admin_update_physical_room: 'Ubah ruang fisik ujian',
  rpc_admin_set_physical_room_session_allocation: 'Atur alokasi kursi ruang fisik',
  rpc_admin_set_room_session_allocation: 'Atur alokasi kursi kelompok ruang',
  rpc_admin_archive_operational_exam_data: 'Arsipkan data operasional ujian',
  rpc_admin_restore_archived_exam_item: 'Pulihkan arsip data ujian',
  rpc_sl6_admin_duplicate_exam_period: 'Duplikasi periode ujian',
  rpc_admin_link_provisioned_account: 'Tautkan akun pengguna',
  rpc_admin_record_credential_reset: 'Catat reset kredensial',
  rpc_record_exam_integrity_event: 'Catat kejadian integritas ujian',
  rpc_admin_assign_physical_room_proctor: 'Tugaskan pengawas ruang fisik',
  rpc_upsert_room_attendance: 'Catat kehadiran peserta ruang',
  rpc_upsert_room_minutes: 'Simpan atau finalisasi berita acara ruang',
  rpc_upsert_room_incident: 'Catat insiden pelaksanaan ruang',
  rpc_append_room_minutes_addendum: 'Tambahkan adendum berita acara ruang',
  rpc_send_directed_warning: 'Kirim peringatan tertib ke peserta/ruang',
  rpc_staff_acknowledge_help_request: 'Tanggapi permintaan bantuan peserta',
  rpc_staff_set_inspection_hold: 'Tahan sementara pemeriksaan peserta',
  rpc_staff_record_flag_review: 'Catat tinjauan pelanggaran atau eskalasi',
  rpc_staff_manage_accommodation: 'Atur akomodasi aksesibilitas peserta',
  rpc_admin_create_audit_checkpoint: 'Buat checkpoint integritas log audit',
  rpc_staff_issue_attendance_qr: 'Terbitkan QR kehadiran peserta',
  rpc_staff_verify_attendance_qr: 'Verifikasi QR kehadiran peserta',
  rpc_admin_rotate_session_token_v2: 'Rotasi Kode Masuk Ujian terjadwal',
  rpc_staff_set_question_presentation: 'Atur pengacakan opsi & kelompok stimulus soal',
});

function describeTarget(d: AcxRequestDescriptor): string {
  const label = TARGET_LABELS[d.target];
  if (label) return label;
  if (d.kind === 'RPC') return d.target.replace(/^rpc_/, '').replace(/_/g, ' ');
  return d.target;
}

function describeVerb(d: AcxRequestDescriptor): string {
  const m = d.method.toUpperCase();
  if (d.kind === 'MEDIA') return m === 'DELETE' ? 'Pensiunkan gambar' : 'Unggah gambar';
  if (d.kind === 'RPC') return 'Jalankan tindakan';
  if (m === 'POST') return 'Simpan data baru';
  if (m === 'PATCH') return 'Ubah data';
  if (m === 'DELETE') return 'Hapus data';
  return 'Ubah data';
}

/** Builds the meaningful confirmation text for a request that the server challenged. */
export function describeAcxRequest(d: AcxRequestDescriptor, challenge: AcxChallenge): AcxConfirmationRequest {
  const object = describeTarget(d);
  const verb = describeVerb(d);
  const rows = typeof d.rowCount === 'number' && d.rowCount > 0 ? ` (${d.rowCount} baris)` : '';
  const consequences = [
    `${verb} pada ${object}${rows}. Perubahan diterapkan di server sekolah dan dicatat di log audit atas nama Anda.`,
    d.method.toUpperCase() === 'DELETE'
      ? 'Data terpilih dihapus atau dinonaktifkan sesuai aturan server; riwayat ujian resmi tetap dilindungi.'
      : 'Pemeriksaan hak akses, mata pelajaran, dan status ujian tetap dilakukan oleh server.',
    'Pilih Batal bila belum yakin. Tidak ada perubahan yang dikirim sebelum Anda mengonfirmasi.',
  ];
  return {
    title: `Konfirmasi: ${verb} — ${object}`,
    summary: challenge.code === 'REAUTH_REQUIRED'
      ? 'Tindakan sensitif ini memerlukan konfirmasi ulang kata sandi Anda.'
      : 'Server meminta konfirmasi eksplisit sebelum tindakan ini dijalankan.',
    consequences,
    requiresReauth: challenge.code === 'REAUTH_REQUIRED',
  };
}

/**
 * Executes `send(headers)` and answers ACX challenges through the registered host. `send` must be side-effect free
 * until the server accepts the request (the server rejects challenged requests before any mutation).
 * Returns the final response. Throws `AcxCancelledError` when the user cancels.
 */
export interface AcxSendAttempt {
  status: number;
  /** Must be idempotent (cache the parsed body). */
  readBody: () => Promise<unknown>;
}

export async function sendWithAcx<R extends AcxSendAttempt>(
  descriptor: AcxRequestDescriptor,
  bodyForFingerprint: string,
  send: (headers: Record<string, string>) => Promise<R>
): Promise<R & { acxHeaders: Record<string, string> }> {
  let headers = acxHeadersForRequest(descriptor.method, descriptor.target, bodyForFingerprint);
  let attempt = await send(headers);
  let previousError: string | undefined;
  const stripSecret = (h: Record<string, string>): Record<string, string> => {
    const { [ACX_HEADER_REAUTH]: _secret, ...rest } = h;
    void _secret;
    return rest;
  };
  // Bounded: at most one confirmation and two reauthentication prompts per request.
  for (let round = 0; round < 3; round += 1) {
    if (attempt.status !== ACX_CHALLENGE_STATUS) break;
    const body = await attempt.readBody();
    const challenge = readAcxChallenge(attempt.status, body);
    if (!challenge || !registeredConfirmer) {
      return { ...attempt, acxHeaders: stripSecret(headers) };
    }
    const request = describeAcxRequest(descriptor, challenge);
    const scopeMeta = getActiveAcxAction();
    if (scopeMeta) {
      request.title = `Konfirmasi: ${scopeMeta.action}`;
      if (scopeMeta.target) request.summary = `${request.summary} Objek: ${scopeMeta.target}.`;
    }
    if (previousError) request.previousError = previousError;
    const result = await registeredConfirmer(request);
    if (!result.confirmed) throw new AcxCancelledError();
    const scopeKey = headers[ACX_HEADER_IDEMPOTENCY];
    headers = {
      [ACX_HEADER_CONFIRM]: 'true',
      // Keep the key of an already confirmed scope; otherwise mint one bound to this single confirmed request.
      [ACX_HEADER_IDEMPOTENCY]:
        scopeKey ?? buildKey(randomId(), descriptor.method, descriptor.target, bodyForFingerprint),
      ...(result.reauthPassword ? { [ACX_HEADER_REAUTH]: result.reauthPassword } : {}),
    };
    attempt = await send(headers);
    previousError = challenge.code === 'REAUTH_REQUIRED' ? 'Kata sandi belum benar atau sesi konfirmasi kedaluwarsa.' : undefined;
  }
  return { ...attempt, acxHeaders: stripSecret(headers) };
}

// ---------------------------------------------------------------------------------------------------------------
// ACX-GATE-01: explicit pre-confirmation for operational staff actions that are NOT already behind a
// ConsequenceConfirmDialog (record forms, direct row buttons). The confirmation names the action and the affected
// object, explains consequences, defaults focus to Cancel, and only on "Ya" opens the confirmed ACX scope. The generic
// server-428 fallback above stays in place as defense in depth.
// ---------------------------------------------------------------------------------------------------------------

export type StaffActionKind =
  | 'CREATE'
  | 'EDIT'
  | 'STATUS'
  | 'DELETE'
  | 'ASSIGN'
  | 'BULK'
  | 'TOKEN'
  | 'REORDER'
  | 'DUPLICATE'
  | 'RESOLVE';

export interface StaffConfirmSpec {
  /** Short Indonesian action label, e.g. "Simpan perubahan ruang ujian". */
  action: string;
  /** Affected object (name/code/count); shown in the confirmation. */
  target?: string;
  kind: StaffActionKind;
  /** Overrides the default consequences for the kind. */
  consequences?: string[];
  confirmLabel?: string;
  tone?: 'primary' | 'destructive' | 'warning';
}

const AUDIT_LINE = 'Tindakan dicatat di log audit atas nama Anda.';
const KIND_DEFAULTS: Readonly<
  Record<StaffActionKind, { consequences: string[]; confirmLabel: string; tone: 'primary' | 'destructive' | 'warning' }>
> = Object.freeze({
  CREATE: {
    consequences: ['Data baru disimpan di server sekolah.', AUDIT_LINE, 'Anda dapat mengubahnya lagi setelah disimpan.'],
    confirmLabel: 'Ya, simpan',
    tone: 'primary',
  },
  EDIT: {
    consequences: [
      'Perubahan disimpan di server sekolah dan langsung berlaku.',
      'Pemeriksaan hak akses dan status ujian tetap dilakukan server; riwayat ujian resmi dilindungi.',
      AUDIT_LINE,
    ],
    confirmLabel: 'Ya, simpan perubahan',
    tone: 'primary',
  },
  STATUS: {
    consequences: [
      'Status berubah segera di server sekolah.',
      'Data yang dinonaktifkan tidak dapat dipakai sampai diaktifkan kembali; riwayat ujian tetap tersimpan.',
      AUDIT_LINE,
    ],
    confirmLabel: 'Ya, ubah status',
    tone: 'warning',
  },
  DELETE: {
    consequences: [
      'Data dihapus atau dinonaktifkan sesuai aturan server.',
      'Riwayat ujian resmi dan jawaban siswa yang sudah tersimpan tidak dihapus.',
      AUDIT_LINE,
    ],
    confirmLabel: 'Ya, lanjutkan',
    tone: 'destructive',
  },
  ASSIGN: {
    consequences: [
      'Penugasan atau penempatan disimpan di server sekolah.',
      'Server memeriksa bentrok jadwal, kapasitas, dan hak akses sebelum menyimpan.',
      AUDIT_LINE,
    ],
    confirmLabel: 'Ya, simpan penugasan',
    tone: 'primary',
  },
  BULK: {
    consequences: [
      'Perubahan diterapkan sekaligus pada semua baris terpilih.',
      'Baris yang tidak memenuhi aturan server dilaporkan dan tidak diubah.',
      AUDIT_LINE,
    ],
    confirmLabel: 'Ya, terapkan',
    tone: 'warning',
  },
  TOKEN: {
    consequences: [
      'Kode sekali pakai diterbitkan untuk peserta ini dan ditampilkan sekali kepada Anda.',
      'Kode sebelumnya untuk peserta yang sama dapat tidak berlaku lagi.',
      AUDIT_LINE,
    ],
    confirmLabel: 'Ya, terbitkan kode',
    tone: 'primary',
  },
  REORDER: {
    consequences: [
      'Urutan soal berubah di bank soal dan langsung berlaku pada ujian berikutnya.',
      'Jawaban dan nilai yang sudah tersimpan tidak berubah.',
      AUDIT_LINE,
    ],
    confirmLabel: 'Ya, ubah urutan',
    tone: 'primary',
  },
  DUPLICATE: {
    consequences: ['Salinan soal dibuat di paket yang sama dengan status awal yang aman.', 'Soal asli tidak berubah.', AUDIT_LINE],
    confirmLabel: 'Ya, duplikasi',
    tone: 'primary',
  },
  RESOLVE: {
    consequences: [
      'Antrean rekonsiliasi ditandai sesuai pilihan Anda dan tidak muncul lagi di daftar aktif.',
      'Akun dan data ujian tidak dihapus.',
      AUDIT_LINE,
    ],
    confirmLabel: 'Ya, selesaikan',
    tone: 'primary',
  },
});

export function buildStaffConfirmation(spec: StaffConfirmSpec): AcxConfirmationRequest {
  const defaults = KIND_DEFAULTS[spec.kind];
  return {
    title: `Konfirmasi: ${spec.action}`,
    summary: `${spec.action}${spec.target ? ` — ${spec.target}` : ''}. Periksa kembali sebelum melanjutkan; tidak ada perubahan yang dikirim sebelum Anda mengonfirmasi.`,
    consequences: spec.consequences?.length ? spec.consequences : defaults.consequences,
    requiresReauth: false,
    confirmLabel: spec.confirmLabel ?? defaults.confirmLabel,
    tone: spec.tone ?? defaults.tone,
  };
}

const pendingStaffActions = new Set<string>();

/**
 * Asks the registered host for an explicit confirmation and, only on "Ya", runs `fn` inside ONE confirmed ACX scope.
 * Cancel: `fn` is never called and nothing is sent (resolves to `{ ran: false }`). Without a registered host (the host is
 * always mounted in the staff app) `fn` runs UNSCOPED, so the server's own ACX check still applies. A second request for
 * the same action+object while one is pending is ignored (duplicate submission guard).
 */
export async function runWithStaffConfirmation<T>(
  spec: StaffConfirmSpec,
  fn: () => T | Promise<T>
): Promise<{ ran: boolean; value?: T }> {
  const guardKey = `${spec.kind}|${spec.action}|${spec.target ?? ''}`;
  if (pendingStaffActions.has(guardKey)) return { ran: false };
  pendingStaffActions.add(guardKey);
  try {
    if (!registeredConfirmer) return { ran: true, value: await fn() };
    const result = await registeredConfirmer(buildStaffConfirmation(spec));
    if (!result.confirmed) return { ran: false };
    const value = await runConfirmedStaffAction(
      { action: spec.action, ...(spec.target ? { target: spec.target } : {}) },
      fn,
      result.reauthPassword ? { reauthPassword: result.reauthPassword } : undefined
    );
    return { ran: true, value };
  } finally {
    pendingStaffActions.delete(guardKey);
  }
}

type PreventableEvent = { preventDefault?: () => void } | undefined;

function preventDefaultOf(args: unknown[]): void {
  const first = args[0] as PreventableEvent;
  if (first && typeof first === 'object' && typeof first.preventDefault === 'function') first.preventDefault();
}

/**
 * JSX adaptor: `onSubmit={confirmedStaffHandler({ kind, action, target }, handleSave)}` /
 * `onClick={confirmedStaffHandler(spec, () => handleToggle(row))}`. Calls `preventDefault` synchronously, shows the
 * explicit confirmation, then runs the handler inside the confirmed ACX scope.
 */
export function confirmedStaffHandler<A extends unknown[]>(
  spec: StaffConfirmSpec,
  handler: (...args: A) => unknown
): (...args: A) => Promise<void> {
  return async (...args: A) => {
    preventDefaultOf(args);
    await runWithStaffConfirmation(spec, () => handler(...args));
  };
}

/**
 * For dedicated confirmation forms that already show the action, the affected object, the consequences and an explicit
 * affirmative button (e.g. "Konfirmasi Reset Sandi"): the submit itself is the confirmation, so only the ACX scope is
 * opened (no second dialog). Server enforcement is unchanged.
 */
export function scopedFormHandler<A extends unknown[]>(
  meta: AcxActionMeta,
  handler: (...args: A) => unknown
): (...args: A) => Promise<void> {
  return async (...args: A) => {
    preventDefaultOf(args);
    await runConfirmedStaffAction(meta, () => handler(...args));
  };
}

/** Test-only reset of module state. */
export function __resetAcxStateForTests(): void {
  scopeStack.length = 0;
  registeredConfirmer = null;
  pendingStaffActions.clear();
}
