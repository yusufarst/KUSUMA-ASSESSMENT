import {
  readBlobAsArrayBuffer,
  readBlobAsText,
  yieldToMainThread,
} from '@/lib/excelSecurity';
import { generateCompliantTemporaryPassword, validatePasswordStrengthClient } from '@/lib/adminApi';
import type {
  MasterEntityKind,
  MasterImportCommitStrategy,
  MasterImportParsePlan,
  MasterImportProgress,
  MasterImportSheetSummary,
  MasterRowDisposition,
  StagedMasterRow,
  StagedParticipantRow,
  StagedProctorAssignmentRow,
  StagedProctorRow,
  StagedRoomRow,
  StagedSessionRow,
  StagedStudentRow,
} from '@/lib/masterImport/types';

export interface MasterServerSnapshot {
  roomIds: Set<string>;
  sessionStatuses: Map<string, 'DRAFT' | 'AKTIF' | 'NONAKTIF' | 'SELESAI'>;
  sessionHasActiveAttempts: Set<string>;
  proctorIds: Set<string>;
  proctorByUsernameLower: Map<string, string>;
  studentIds: Set<string>;
  studentByNis: Map<string, string>;
  studentByUsernameLower: Map<string, string>;
  packagesById: Map<string, { mapel: string; status: 'AKTIF' | 'DRAFT' | 'NONAKTIF' }>;
  assignmentIds: Set<string>;
  assignmentTriples: Set<string>;
  activeProctorSessionRooms: Map<string, string>;
  participantIds: Set<string>;
  participantTriples: Set<string>;
  roomCapacities: Map<string, number>;
  roomOccupanciesBySession: Map<string, number>;
}

const SHEET_ORDER: MasterEntityKind[] = [
  'RUANG',
  'SESI_UJIAN',
  'PENGAWAS',
  'SISWA',
  'PENUGASAN_PENGAWAS',
  'PESERTA_UJIAN',
];

const ENTITY_LABELS: Record<MasterEntityKind, string> = {
  RUANG: 'Ruang Ujian',
  SESI_UJIAN: 'Sesi Ujian',
  PENGAWAS: 'Pengawas',
  SISWA: 'Siswa',
  PENUGASAN_PENGAWAS: 'Penugasan Pengawas',
  PESERTA_UJIAN: 'Peserta Ujian',
};

export function getMasterEntityLabel(kind: MasterEntityKind): string {
  return ENTITY_LABELS[kind];
}

function normalizeToken(raw: unknown): string {
  return String(raw ?? '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '');
}

function cellToString(val: unknown): string {
  if (val === null || val === undefined) return '';
  if (val instanceof Date) {
    if (Number.isNaN(val.getTime())) return '';
    return val.toISOString();
  }
  return String(val).trim();
}

export function detectEntityKindFromSheetName(name: string): MasterEntityKind | null {
  const norm = normalizeToken(name);
  if (norm === 'ruang' || norm === 'data_ruang' || norm === 'rooms') return 'RUANG';
  if (norm === 'sesi_ujian' || norm === 'sesi' || norm === 'jadwal_sesi' || norm === 'exam_sessions') {
    return 'SESI_UJIAN';
  }
  if (norm === 'pengawas' || norm === 'data_pengawas' || norm === 'proctors') return 'PENGAWAS';
  if (norm === 'siswa' || norm === 'data_siswa' || norm === 'students') return 'SISWA';
  if (
    norm === 'penugasan_pengawas' ||
    norm === 'penugasan' ||
    norm === 'proctor_session_assignments' ||
    norm === 'proctor_assignments'
  ) {
    return 'PENUGASAN_PENGAWAS';
  }
  if (norm === 'peserta_ujian' || norm === 'peserta' || norm === 'exam_participants') {
    return 'PESERTA_UJIAN';
  }
  return null;
}

const ALIAS_MAP: Record<MasterEntityKind, Record<string, string[]>> = {
  RUANG: {
    ruang_id: ['ruang_id', 'id_ruang', 'kode_ruang', 'id', 'kode'],
    nama_ruang: ['nama_ruang', 'ruang', 'nama'],
    kapasitas: ['kapasitas', 'kapasitas_kursi', 'kursi'],
    status: ['status'],
  },
  SESI_UJIAN: {
    sesi_id: ['sesi_id', 'id_sesi', 'kode_sesi', 'id'],
    nama_sesi: ['nama_sesi', 'sesi', 'nama'],
    tanggal: ['tanggal', 'tgl'],
    jam_mulai: ['jam_mulai', 'mulai', 'waktu_mulai'],
    jam_selesai: ['jam_selesai', 'selesai', 'waktu_selesai'],
    durasi_menit: ['durasi_menit', 'durasi', 'durasi_menit_ujian', 'menit'],
    token: ['token', 'kode', 'token_ujian', 'kode_masuk'],
    show_score_after_submit: ['show_score_after_submit', 'tampilkan_nilai', 'lihat_nilai'],
    status: ['status'],
  },
  PENGAWAS: {
    id_pengawas: ['id_pengawas', 'kode_pengawas', 'id'],
    nama: ['nama', 'nama_pengawas', 'nama_lengkap'],
    username: ['username', 'user', 'nama_pengguna'],
    initial_password: ['initial_password', 'pin_awal', 'password_awal', 'password', 'kata_sandi', 'pin'],
    status: ['status'],
  },
  SISWA: {
    id_siswa: ['id_siswa', 'id', 'kode_siswa'],
    nis: ['nis', 'nomor_induk', 'no_induk'],
    nama: ['nama', 'nama_siswa', 'nama_lengkap'],
    kelas: ['kelas', 'rombel'],
    username: ['username', 'user', 'nama_pengguna'],
    initial_password: ['initial_password', 'pin_awal', 'password_awal', 'password', 'kata_sandi', 'pin'],
    status: ['status'],
  },
  PENUGASAN_PENGAWAS: {
    id_penugasan: ['id_penugasan', 'id', 'kode_penugasan'],
    sesi_id: ['sesi_id', 'id_sesi', 'sesi'],
    id_pengawas: ['id_pengawas', 'pengawas', 'kode_pengawas'],
    ruang_id: ['ruang_id', 'id_ruang', 'ruang'],
    status: ['status'],
  },
  PESERTA_UJIAN: {
    peserta_id: ['peserta_id', 'id_peserta', 'id'],
    sesi_id: ['sesi_id', 'id_sesi', 'sesi'],
    id_siswa: ['id_siswa', 'nis', 'siswa', 'kode_siswa'],
    paket_id: ['paket_id', 'paket', 'kode_paket'],
    mapel: ['mapel', 'mata_pelajaran'],
    ruang_id: ['ruang_id', 'id_ruang', 'ruang'],
    status: ['status'],
    pilihan_status: ['pilihan_status', 'pilihan', 'status_pilihan'],
  },
};

function mapHeaderIndices(headerRow: unknown[], kind: MasterEntityKind): Record<string, number> {
  const normalized = headerRow.map(normalizeToken);
  const aliases = ALIAS_MAP[kind];
  const indices: Record<string, number> = {};
  for (const [field, candidates] of Object.entries(aliases)) {
    const idx = candidates.map((c) => normalized.indexOf(normalizeToken(c))).find((i) => i >= 0);
    if (idx !== undefined && idx >= 0) {
      indices[field] = idx;
    }
  }
  return indices;
}

function normalizeDateCell(raw: unknown): string | null {
  if (raw instanceof Date && !Number.isNaN(raw.getTime())) {
    const yyyy = raw.getUTCFullYear();
    const mm = raw.getUTCMonth() + 1;
    const dd = raw.getUTCDate();
    return `${String(yyyy).padStart(4, '0')}-${String(mm).padStart(2, '0')}-${String(dd).padStart(2, '0')}`;
  }
  const s = cellToString(raw);
  if (!s) return null;
  const iso = s.match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (iso) return `${iso[1]}-${iso[2]}-${iso[3]}`;

  const dmy = s.match(/^(\d{1,2})[/-](\d{1,2})[/-](\d{4})$/);
  if (dmy) {
    const dd = Number.parseInt(dmy[1], 10);
    const mm = Number.parseInt(dmy[2], 10);
    const yyyy = Number.parseInt(dmy[3], 10);
    const dt = new Date(Date.UTC(yyyy, mm - 1, dd));
    if (dt.getUTCFullYear() === yyyy && dt.getUTCMonth() === mm - 1 && dt.getUTCDate() === dd) {
      return `${String(yyyy).padStart(4, '0')}-${String(mm).padStart(2, '0')}-${String(dd).padStart(2, '0')}`;
    }
  }

  if (/^\d+(?:\.\d+)?$/.test(s)) {
    const serial = Number(s);
    if (Number.isFinite(serial) && serial > 1000) {
      const dt = new Date(Date.UTC(1899, 11, 30) + Math.floor(serial) * 86_400_000);
      return dt.toISOString().slice(0, 10);
    }
  }
  return null;
}

function normalizeTimeCell(raw: unknown): string | null {
  if (raw instanceof Date && !Number.isNaN(raw.getTime())) {
    const hh = String(raw.getUTCHours()).padStart(2, '0');
    const mm = String(raw.getUTCMinutes()).padStart(2, '0');
    const ss = String(raw.getUTCSeconds()).padStart(2, '0');
    return `${hh}:${mm}:${ss}`;
  }
  const s = cellToString(raw);
  if (!s) return null;
  const match = s.match(/^(\d{1,2})[.:](\d{2})(?:[.:](\d{2}))?$/);
  if (match) {
    const hh = Number.parseInt(match[1], 10);
    const mm = Number.parseInt(match[2], 10);
    const ss = match[3] ? Number.parseInt(match[3], 10) : 0;
    if (hh >= 0 && hh <= 23 && mm >= 0 && mm <= 59 && ss >= 0 && ss <= 59) {
      return `${String(hh).padStart(2, '0')}:${String(mm).padStart(2, '0')}:${String(ss).padStart(2, '0')}`;
    }
    return null;
  }
  if (/^(?:0?\.\d+|1(?:\.0+)?)$/.test(s)) {
    const frac = Number(s);
    const totalSec = Math.min(86399, Math.max(0, Math.round((frac % 1) * 86400)));
    const hh = Math.floor(totalSec / 3600);
    const mm = Math.floor((totalSec % 3600) / 60);
    const ss = totalSec % 60;
    return `${String(hh).padStart(2, '0')}:${String(mm).padStart(2, '0')}:${String(ss).padStart(2, '0')}`;
  }
  return null;
}

function parseBoolCell(raw: unknown, fallback = false): boolean {
  const up = cellToString(raw).toUpperCase();
  if (!up) return fallback;
  return up === 'TRUE' || up === 'YA' || up === 'YES' || up === '1' || up === 'AKTIF';
}

function parseActiveInactive(raw: unknown): 'AKTIF' | 'NONAKTIF' {
  return cellToString(raw).toUpperCase() === 'NONAKTIF' ? 'NONAKTIF' : 'AKTIF';
}

function parseCsvMatrix(csvText: string): string[][] {
  const clean = csvText.replace(/^\uFEFF/, '');
  const firstLine = clean.split(/\r?\n/)[0] ?? '';
  const delimiter =
    firstLine.split(';').length > firstLine.split(',').length ? ';' : ',';

  const rows: string[][] = [];
  let row: string[] = [];
  let cell = '';
  let inQuotes = false;

  for (let i = 0; i < clean.length; i += 1) {
    const ch = clean[i];
    if (inQuotes) {
      if (ch === '"') {
        if (clean[i + 1] === '"') {
          cell += '"';
          i += 1;
        } else {
          inQuotes = false;
        }
      } else {
        cell += ch;
      }
      continue;
    }

    if (ch === '"') {
      inQuotes = true;
    } else if (ch === delimiter) {
      row.push(cell);
      cell = '';
    } else if (ch === '\r') {
      if (clean[i + 1] === '\n') i += 1;
      row.push(cell);
      rows.push(row);
      row = [];
      cell = '';
    } else if (ch === '\n') {
      row.push(cell);
      rows.push(row);
      row = [];
      cell = '';
    } else {
      cell += ch;
    }
  }
  if (cell.length > 0 || row.length > 0) {
    row.push(cell);
    rows.push(row);
  }
  return rows;
}

function canonicalSlug(val: string, prefix: string, rowNum: number): string {
  const clean = val.trim().replace(/\s+/g, '-');
  return clean || `${prefix}-${String(rowNum).padStart(3, '0')}`;
}

export function revalidateMasterImportPlan(
  rawRows: StagedMasterRow[],
  snapshot: MasterServerSnapshot,
  strategy: MasterImportCommitStrategy,
  meta: Pick<MasterImportParsePlan, 'fileName' | 'detectedSheets' | 'ignoredSheets'>
): MasterImportParsePlan {
  const rows = [...rawRows].sort(
    (a, b) => SHEET_ORDER.indexOf(a.entityKind) - SHEET_ORDER.indexOf(b.entityKind) || a.sourceRowNumber - b.sourceRowNumber
  );

  // Track staged valid keys in topological order so PESERTA_UJIAN can reference newly imported SISWA/RUANG/SESI_UJIAN.
  const stagedRooms = new Set<string>(snapshot.roomIds);
  const stagedSessions = new Set<string>(snapshot.sessionStatuses.keys());
  const stagedProctors = new Set<string>(snapshot.proctorIds);
  const stagedStudents = new Set<string>(snapshot.studentIds);
  const stagedStudentByNis = new Map<string, string>(snapshot.studentByNis);

  const seenKeysByEntity = new Map<MasterEntityKind, Set<string>>();
  for (const kind of SHEET_ORDER) seenKeysByEntity.set(kind, new Set());
  const seenStudentNis = new Map<string, number>();
  const seenStudentUsername = new Map<string, number>();
  const seenProctorUsername = new Map<string, number>();
  const seenParticipantTriples = new Set<string>();
  const seenProctorSessionRooms = new Map<string, string>();
  const stagedRoomOccupancy = new Map<string, number>(snapshot.roomOccupanciesBySession);

  const ambiguousNotes = new Set<string>();

  const nextRows: StagedMasterRow[] = rows.map((orig) => {
    const issues: string[] = [];
    const warnings: string[] = [];
    let existingAction: 'NONE' | 'EXISTS_IN_DB' = 'NONE';
    const seenKeys = seenKeysByEntity.get(orig.entityKind)!;

    if (orig.entityKind === 'RUANG') {
      const p = orig.payload;
      if (!p.ruang_id) issues.push('ruang_id wajib diisi.');
      if (!p.nama_ruang) issues.push('nama_ruang wajib diisi.');
      if (!Number.isFinite(p.kapasitas) || p.kapasitas < 0) issues.push('Kapasitas harus angka >= 0.');
      if (p.ruang_id && seenKeys.has(p.ruang_id.toUpperCase())) {
        issues.push(`Duplikat ruang_id "${p.ruang_id}" di dalam berkas.`);
      } else if (p.ruang_id) {
        seenKeys.add(p.ruang_id.toUpperCase());
      }
      if (snapshot.roomIds.has(p.ruang_id)) existingAction = 'EXISTS_IN_DB';
      if (issues.length === 0 && p.status === 'AKTIF') stagedRooms.add(p.ruang_id);
      else if (issues.length === 0) stagedRooms.add(p.ruang_id);
    } else if (orig.entityKind === 'SESI_UJIAN') {
      const p = orig.payload;
      if (!p.sesi_id) issues.push('sesi_id wajib diisi.');
      if (!p.nama_sesi) issues.push('nama_sesi wajib diisi.');
      if (!p.tanggal) issues.push('Tanggal tidak valid (gunakan dd/mm/yyyy atau yyyy-mm-dd).');
      if (!p.jam_mulai || !p.jam_selesai) {
        issues.push('jam_mulai dan jam_selesai harus berformat 24 jam (HH:mm).');
      } else if (p.jam_selesai < p.jam_mulai) {
        issues.push('jam_selesai tidak boleh lebih awal dari jam_mulai.');
      }
      if (!Number.isFinite(p.durasi_menit) || p.durasi_menit < 1 || p.durasi_menit > 600) {
        issues.push('durasi harus antara 1 sampai 600 menit.');
      }
      if (!p.token) issues.push('token sesi wajib diisi.');
      if (p.sesi_id && seenKeys.has(p.sesi_id.toUpperCase())) {
        issues.push(`Duplikat sesi_id "${p.sesi_id}" di dalam berkas.`);
      } else if (p.sesi_id) {
        seenKeys.add(p.sesi_id.toUpperCase());
      }
      const existingStatus = snapshot.sessionStatuses.get(p.sesi_id);
      if (existingStatus) {
        existingAction = 'EXISTS_IN_DB';
        if (strategy === 'UPSERT_SAFE') {
          if (existingStatus === 'SELESAI') {
            issues.push('Sesi di server sudah SELESAI dan terkunci oleh trigger Migration 5.');
          } else if (snapshot.sessionHasActiveAttempts.has(p.sesi_id)) {
            issues.push('Sesi sedang berlangsung (IN_PROGRESS) sehingga jadwal tidak boleh ditimpa.');
          }
        }
      }
      if (issues.length === 0) stagedSessions.add(p.sesi_id);
    } else if (orig.entityKind === 'PENGAWAS') {
      const p = orig.payload;
      if (!p.id_pengawas) issues.push('id_pengawas wajib diisi.');
      if (!p.nama) issues.push('nama pengawas wajib diisi.');
      if (!p.username) issues.push('username pengawas wajib diisi.');

      const idUpper = p.id_pengawas.toUpperCase();
      const userLower = p.username.toLowerCase();
      if (p.id_pengawas && seenKeys.has(idUpper)) {
        issues.push(`Duplikat id_pengawas "${p.id_pengawas}" di dalam berkas.`);
      } else if (p.id_pengawas) {
        seenKeys.add(idUpper);
      }

      if (p.username) {
        const prevRow = seenProctorUsername.get(userLower);
        if (prevRow !== undefined) {
          issues.push(`Username "${p.username}" duplikat dengan baris ${prevRow}.`);
        } else {
          seenProctorUsername.set(userLower, orig.sourceRowNumber);
        }
      }

      if (snapshot.proctorIds.has(p.id_pengawas)) {
        existingAction = 'EXISTS_IN_DB';
        const ownerByUser = snapshot.proctorByUsernameLower.get(userLower);
        if (ownerByUser && ownerByUser !== p.id_pengawas) {
          issues.push(`Username "${p.username}" sudah dipakai id_pengawas lain (${ownerByUser}).`);
        }
      } else if (snapshot.proctorByUsernameLower.has(userLower)) {
        issues.push(`Username "${p.username}" sudah terdaftar pada pengawas lain di server.`);
      }

      if (issues.length === 0) {
        stagedProctors.add(p.id_pengawas);
      }
    } else if (orig.entityKind === 'SISWA') {
      const p = orig.payload;
      if (!p.id_siswa) issues.push('id_siswa wajib diisi.');
      if (!p.nis) issues.push('NIS wajib diisi (angka nol di depan tetap dijaga).');
      if (!p.nama) issues.push('Nama siswa wajib diisi.');
      if (!p.kelas) issues.push('Kelas wajib diisi.');
      if (!p.username) issues.push('Username siswa wajib diisi.');
      if (p.kelas.trim().toLowerCase() === 'sekolah') {
        issues.push('Baris non-siswa (kelas "sekolah") dikecualikan otomatis dari direktori siswa.');
      }

      const idUpper = p.id_siswa.toUpperCase();
      const userLower = p.username.toLowerCase();
      if (p.id_siswa && seenKeys.has(idUpper)) {
        issues.push(`Duplikat id_siswa "${p.id_siswa}" di dalam berkas.`);
      } else if (p.id_siswa) {
        seenKeys.add(idUpper);
      }

      if (p.nis) {
        const prevNis = seenStudentNis.get(p.nis);
        if (prevNis !== undefined) {
          issues.push(`NIS "${p.nis}" duplikat dengan baris ${prevNis}.`);
        } else {
          seenStudentNis.set(p.nis, orig.sourceRowNumber);
        }
      }

      if (p.username) {
        const prevUser = seenStudentUsername.get(userLower);
        if (prevUser !== undefined) {
          issues.push(`Username "${p.username}" duplikat dengan baris ${prevUser}.`);
        } else {
          seenStudentUsername.set(userLower, orig.sourceRowNumber);
        }
      }

      const ownerByNis = p.nis ? snapshot.studentByNis.get(p.nis) : undefined;
      if (snapshot.studentIds.has(p.id_siswa)) {
        existingAction = 'EXISTS_IN_DB';
        if (ownerByNis && ownerByNis !== p.id_siswa) {
          issues.push(`NIS "${p.nis}" sudah dipakai siswa lain (${ownerByNis}).`);
        }
        const ownerByUser = snapshot.studentByUsernameLower.get(userLower);
        if (ownerByUser && ownerByUser !== p.id_siswa) {
          issues.push(`Username "${p.username}" sudah dipakai siswa lain (${ownerByUser}).`);
        }
      } else if (ownerByNis) {
        existingAction = 'EXISTS_IN_DB';
        p.id_siswa = ownerByNis;
        warnings.push(
          `Siswa cocok lewat NIS (${p.nis}); ID utama "${ownerByNis}" dan akun Auth yang ada tetap dipertahankan.`
        );
      } else if (p.username && snapshot.studentByUsernameLower.has(userLower)) {
        issues.push(`Username "${p.username}" sudah terdaftar di server.`);
      }

      if (issues.length === 0) {
        stagedStudents.add(p.id_siswa);
        if (p.nis) stagedStudentByNis.set(p.nis, p.id_siswa);
      }
    } else if (orig.entityKind === 'PENUGASAN_PENGAWAS') {
      const p = orig.payload;
      if (!p.id_penugasan) issues.push('id_penugasan wajib diisi.');
      if (!p.sesi_id) issues.push('sesi_id wajib diisi.');
      if (!p.id_pengawas) issues.push('id_pengawas wajib diisi.');
      if (!p.ruang_id) issues.push('ruang_id wajib diisi.');

      if (p.sesi_id && !stagedSessions.has(p.sesi_id)) {
        issues.push(`Sesi "${p.sesi_id}" belum terdaftar (tambahkan di sheet SESI_UJIAN atau server).`);
      }
      if (p.id_pengawas && !stagedProctors.has(p.id_pengawas)) {
        issues.push(`Pengawas "${p.id_pengawas}" belum terdaftar.`);
      }
      if (p.ruang_id && !stagedRooms.has(p.ruang_id)) {
        issues.push(`Ruang "${p.ruang_id}" belum terdaftar.`);
      }

      const tripleKey = `${p.sesi_id}::${p.id_pengawas}::${p.ruang_id}`;
      const sessionProctorKey = `${p.sesi_id}::${p.id_pengawas}`;
      if (seenKeys.has(p.id_penugasan.toUpperCase())) {
        issues.push(`Duplikat id_penugasan "${p.id_penugasan}" dalam berkas.`);
      } else if (p.id_penugasan) {
        seenKeys.add(p.id_penugasan.toUpperCase());
      }

      const existingRoom =
        seenProctorSessionRooms.get(sessionProctorKey) ??
        snapshot.activeProctorSessionRooms.get(sessionProctorKey);
      if (p.status === 'AKTIF' && existingRoom && existingRoom !== p.ruang_id) {
        issues.push(
          `Konflik tugas pengawas: "${p.id_pengawas}" sudah aktif di ruang "${existingRoom}" pada sesi "${p.sesi_id}".`
        );
      } else if (p.status === 'AKTIF' && p.sesi_id && p.id_pengawas && p.ruang_id) {
        seenProctorSessionRooms.set(sessionProctorKey, p.ruang_id);
      }

      if (snapshot.assignmentIds.has(p.id_penugasan) || snapshot.assignmentTriples.has(tripleKey)) {
        existingAction = 'EXISTS_IN_DB';
      }
    } else if (orig.entityKind === 'PESERTA_UJIAN') {
      const p = orig.payload;
      let resolvedIdSiswa = p.student_ref_input;
      if (resolvedIdSiswa && !stagedStudents.has(resolvedIdSiswa)) {
        const byNis = stagedStudentByNis.get(resolvedIdSiswa);
        if (byNis) resolvedIdSiswa = byNis;
      }
      p.id_siswa = resolvedIdSiswa;

      if (!p.peserta_id) issues.push('peserta_id wajib diisi.');
      if (!p.sesi_id) issues.push('sesi_id wajib diisi.');
      if (!resolvedIdSiswa) issues.push('id_siswa atau NIS wajib diisi.');
      if (!p.paket_id) issues.push('paket_id wajib diisi.');
      if (!p.ruang_id) issues.push('ruang_id wajib diisi.');

      if (p.sesi_id && !stagedSessions.has(p.sesi_id)) {
        issues.push(`Sesi "${p.sesi_id}" belum ditemukan.`);
      }
      if (resolvedIdSiswa && !stagedStudents.has(resolvedIdSiswa)) {
        issues.push(`Siswa/NIS "${p.student_ref_input}" tidak ditemukan di sheet SISWA maupun server.`);
      }
      if (p.ruang_id && !stagedRooms.has(p.ruang_id)) {
        issues.push(`Ruang "${p.ruang_id}" belum ditemukan.`);
      }

      const pkg = snapshot.packagesById.get(p.paket_id);
      if (p.paket_id && !pkg) {
        const msg = `Paket "${p.paket_id}" tidak ditemukan/ambigu (tidak dipetakan otomatis ke kode paket lain).`;
        issues.push(msg);
        ambiguousNotes.add(msg);
      } else if (pkg && pkg.status !== 'AKTIF') {
        issues.push(`Paket "${p.paket_id}" berstatus ${pkg.status} (harus AKTIF ber-soal sebelum penempatan).`);
      }

      const triple = `${p.sesi_id}::${resolvedIdSiswa}::${p.paket_id}`;
      if (seenParticipantTriples.has(triple)) {
        issues.push(`Duplikat penempatan peserta (${p.sesi_id} · ${resolvedIdSiswa} · ${p.paket_id}) dalam berkas.`);
      } else if (p.sesi_id && resolvedIdSiswa && p.paket_id) {
        seenParticipantTriples.add(triple);
      }

      if (seenKeys.has(p.peserta_id.toUpperCase())) {
        issues.push(`Duplikat peserta_id "${p.peserta_id}" di dalam berkas.`);
      } else if (p.peserta_id) {
        seenKeys.add(p.peserta_id.toUpperCase());
      }

      if (snapshot.participantIds.has(p.peserta_id) || snapshot.participantTriples.has(triple)) {
        existingAction = 'EXISTS_IN_DB';
      } else if (p.sesi_id && p.ruang_id && p.status === 'AKTIF') {
        const occKey = `${p.sesi_id}::${p.ruang_id}`;
        const nextOcc = (stagedRoomOccupancy.get(occKey) ?? 0) + 1;
        stagedRoomOccupancy.set(occKey, nextOcc);
        const cap = snapshot.roomCapacities.get(p.ruang_id);
        if (cap !== undefined && nextOcc > cap) {
          warnings.push(`Kapasitas ruang "${p.ruang_id}" pada sesi "${p.sesi_id}" melampaui ${cap} kursi (${nextOcc}/${cap}).`);
        }
      }
    }

    // Inherit any immutable parser-stage warnings (like auto-generated initial PINs)
    const mergedWarnings = Array.from(new Set([...orig.warnings, ...warnings]));

    let disposition: MasterRowDisposition;
    let includeInCommit = true;

    if (issues.length > 0) {
      disposition = 'ERROR';
      includeInCommit = false;
    } else if (existingAction === 'EXISTS_IN_DB') {
      if (strategy === 'INSERT_ONLY') {
        disposition = 'SKIP_EXISTING';
        includeInCommit = false;
      } else {
        disposition = 'UPDATE';
      }
    } else if (mergedWarnings.length > 0) {
      disposition = 'WARNING';
    } else {
      disposition = 'NEW';
    }

    return {
      ...orig,
      issues,
      warnings: mergedWarnings,
      existingAction,
      disposition,
      includeInCommit,
    };
  });

  const summaryBySheet = new Map<string, MasterImportSheetSummary>();
  for (const r of nextRows) {
    const key = `${r.entityKind}::${r.sheetName}`;
    let sum = summaryBySheet.get(key);
    if (!sum) {
      sum = {
        entityKind: r.entityKind,
        sheetName: r.sheetName,
        totalRows: 0,
        newCount: 0,
        updateCount: 0,
        skipCount: 0,
        warningCount: 0,
        errorCount: 0,
      };
      summaryBySheet.set(key, sum);
    }
    sum.totalRows += 1;
    if (r.disposition === 'NEW') sum.newCount += 1;
    else if (r.disposition === 'UPDATE') sum.updateCount += 1;
    else if (r.disposition === 'SKIP_EXISTING') sum.skipCount += 1;
    else if (r.disposition === 'WARNING') sum.warningCount += 1;
    else if (r.disposition === 'ERROR') sum.errorCount += 1;
  }

  return {
    fileName: meta.fileName,
    strategy,
    detectedSheets: meta.detectedSheets,
    ignoredSheets: meta.ignoredSheets,
    rows: nextRows,
    sheetSummaries: Array.from(summaryBySheet.values()),
    ambiguousPackageNotes: Array.from(ambiguousNotes),
  };
}

export async function parseMasterWorkbookFile(options: {
  file: File;
  snapshot: MasterServerSnapshot;
  strategy: MasterImportCommitStrategy;
  entityOverride?: MasterEntityKind | 'AUTO';
  signal?: AbortSignal;
  onProgress?: (progress: MasterImportProgress) => void;
}): Promise<MasterImportParsePlan> {
  const { file, snapshot, strategy, entityOverride = 'AUTO', signal, onProgress } = options;
  const lower = file.name.trim().toLowerCase();
  const sheetInputs: Array<{ sheetName: string; kind: MasterEntityKind; matrix: unknown[][] }> = [];
  const ignoredSheets: string[] = [];

  if (lower.endsWith('.csv')) {
    if (entityOverride === 'AUTO') {
      throw new Error('Berkas CSV hanya memiliki 1 tabel. Pilih jenis data target (mis. Siswa atau Peserta Ujian) sebelum mengunggah.');
    }
    onProgress?.({
      phase: 'PARSING',
      entityLabel: ENTITY_LABELS[entityOverride],
      processed: 0,
      total: 1,
      message: `Membaca berkas CSV (${ENTITY_LABELS[entityOverride]})...`,
    });
    const text = await readBlobAsText(file);
    const matrix = parseCsvMatrix(text);
    sheetInputs.push({ sheetName: 'CSV', kind: entityOverride, matrix });
  } else if (lower.endsWith('.xlsx')) {
    const buffer = await readBlobAsArrayBuffer(file);
    const { default: readXlsxFile } = await import('read-excel-file/universal');
    const sheets = await readXlsxFile(buffer);

    for (let sIdx = 0; sIdx < sheets.length; sIdx += 1) {
      const { sheet: sheetName, data: matrix } = sheets[sIdx]!;
      await yieldToMainThread(signal);

      let resolvedKind: MasterEntityKind | null = null;
      if (entityOverride !== 'AUTO') {
        if (sIdx === 0 || detectEntityKindFromSheetName(sheetName) === entityOverride) {
          resolvedKind = entityOverride;
        }
      } else {
        resolvedKind = detectEntityKindFromSheetName(sheetName);
      }

      if (!resolvedKind) {
        ignoredSheets.push(sheetName);
        continue;
      }

      onProgress?.({
        phase: 'PARSING',
        entityLabel: ENTITY_LABELS[resolvedKind],
        processed: sIdx + 1,
        total: sheets.length,
        message: `Membaca sheet "${sheetName}" (${ENTITY_LABELS[resolvedKind]})...`,
      });

      sheetInputs.push({ sheetName, kind: resolvedKind, matrix });
    }
  } else {
    throw new Error('Format berkas belum didukung. Gunakan berkas Microsoft Excel (.xlsx) atau CSV (.csv).');
  }

  if (sheetInputs.length === 0) {
    throw new Error(
      ignoredSheets.length > 0
        ? `Tidak ditemukan sheet master data yang dikenali (${ignoredSheets.join(', ')} dilewati). Gunakan nama sheet RUANG, SESI_UJIAN, PENGAWAS, SISWA, PENUGASAN_PENGAWAS, atau PESERTA_UJIAN, atau pilih jenis data spesifik.`
        : 'Workbook kosong atau tidak memiliki lembar data yang dapat dibaca.'
    );
  }

  const rawRows: StagedMasterRow[] = [];
  for (const sheet of sheetInputs) {
    const nonEmptyRows = sheet.matrix.filter((row) =>
      Array.isArray(row) && row.some((c) => cellToString(c) !== '')
    );
    if (nonEmptyRows.length < 2) continue;

    const headerIdxMap = mapHeaderIndices(nonEmptyRows[0], sheet.kind);
    const totalDataRows = nonEmptyRows.length - 1;

    for (let i = 1; i < nonEmptyRows.length; i += 1) {
      if (i % 40 === 0) {
        onProgress?.({
          phase: 'VALIDATING',
          entityLabel: ENTITY_LABELS[sheet.kind],
          processed: i,
          total: totalDataRows,
          message: `Memvalidasi ${ENTITY_LABELS[sheet.kind]} (${i}/${totalDataRows})...`,
        });
        await yieldToMainThread(signal);
      }

      const raw = nonEmptyRows[i];
      const getField = (field: string): unknown => {
        const idx = headerIdxMap[field];
        return idx !== undefined && idx >= 0 ? raw[idx] : '';
      };
      const rowNum = i + 1;
      const baseWarnings: string[] = [];

      if (sheet.kind === 'RUANG') {
        const ruangId = canonicalSlug(cellToString(getField('ruang_id')), 'RNG', rowNum);
        const namaRuang = cellToString(getField('nama_ruang')) || ruangId;
        const capRaw = cellToString(getField('kapasitas'));
        const kapasitas = capRaw === '' ? 36 : Number.parseInt(capRaw, 10);
        const status = parseActiveInactive(getField('status'));
        const staged: StagedRoomRow = {
          rowKey: `RUANG::${sheet.sheetName}::${rowNum}`,
          entityKind: 'RUANG',
          sheetName: sheet.sheetName,
          sourceRowNumber: rowNum,
          logicalKey: ruangId,
          summaryTitle: `${namaRuang} (${ruangId})`,
          summaryDetail: `Kapasitas ${Number.isFinite(kapasitas) ? kapasitas : '-'} · ${status}`,
          disposition: 'NEW',
          issues: [],
          warnings: baseWarnings,
          existingAction: 'NONE',
          includeInCommit: true,
          payload: { ruang_id: ruangId, nama_ruang: namaRuang, kapasitas, status },
        };
        rawRows.push(staged);
      } else if (sheet.kind === 'SESI_UJIAN') {
        const sesiId = canonicalSlug(cellToString(getField('sesi_id')), 'SES', rowNum);
        const namaSesi = cellToString(getField('nama_sesi')) || sesiId;
        const tanggal = normalizeDateCell(getField('tanggal')) ?? '';
        const jamMulai = normalizeTimeCell(getField('jam_mulai')) ?? '';
        const jamSelesai = normalizeTimeCell(getField('jam_selesai')) ?? jamMulai;
        const durasi = Number.parseInt(cellToString(getField('durasi_menit')), 10) || 90;
        const token = cellToString(getField('token')).toUpperCase();
        const showScore = parseBoolCell(getField('show_score_after_submit'), false);
        const rawStatus = cellToString(getField('status')).toUpperCase();
        const status: StagedSessionRow['payload']['status'] =
          rawStatus === 'AKTIF' || rawStatus === 'NONAKTIF' || rawStatus === 'SELESAI'
            ? rawStatus
            : 'DRAFT';
        const staged: StagedSessionRow = {
          rowKey: `SESI::${sheet.sheetName}::${rowNum}`,
          entityKind: 'SESI_UJIAN',
          sheetName: sheet.sheetName,
          sourceRowNumber: rowNum,
          logicalKey: sesiId,
          summaryTitle: `${namaSesi} (${sesiId})`,
          summaryDetail: `${tanggal || 'Tanggal invalid'} · ${jamMulai.slice(0, 5)}–${jamSelesai.slice(0, 5)} · Token ${token || '-'} · ${status}`,
          disposition: 'NEW',
          issues: [],
          warnings: baseWarnings,
          existingAction: 'NONE',
          includeInCommit: true,
          payload: {
            sesi_id: sesiId,
            nama_sesi: namaSesi,
            tanggal,
            jam_mulai: jamMulai,
            jam_selesai: jamSelesai,
            durasi_menit: durasi,
            token,
            show_score_after_submit: showScore,
            status,
          },
        };
        rawRows.push(staged);
      } else if (sheet.kind === 'PENGAWAS') {
        const idPengawas = canonicalSlug(cellToString(getField('id_pengawas')), 'PGW', rowNum);
        const nama = cellToString(getField('nama'));
        const username = cellToString(getField('username')) || idPengawas.toLowerCase();
        const rawPin = cellToString(getField('initial_password'));
        const useProvided = validatePasswordStrengthClient(rawPin);
        const initialPassword = useProvided
          ? rawPin
          : generateCompliantTemporaryPassword('PgwV4');
        if (!useProvided) {
          baseWarnings.push(
            rawPin
              ? 'Kata sandi berkas lemah/legacy diganti otomatis dengan PIN awal acak aman.'
              : 'PIN awal aktivasi aman dibuat otomatis setelah impor.'
          );
        }
        const status = parseActiveInactive(getField('status'));
        const staged: StagedProctorRow = {
          rowKey: `PENGAWAS::${sheet.sheetName}::${rowNum}`,
          entityKind: 'PENGAWAS',
          sheetName: sheet.sheetName,
          sourceRowNumber: rowNum,
          logicalKey: idPengawas,
          summaryTitle: `${nama || '(Tanpa Nama)'} (${idPengawas})`,
          summaryDetail: `Username: ${username} · ${status}`,
          disposition: 'NEW',
          issues: [],
          warnings: baseWarnings,
          existingAction: 'NONE',
          includeInCommit: true,
          payload: {
            id_pengawas: idPengawas,
            nama,
            username,
            initial_password: initialPassword,
            status,
          },
        };
        rawRows.push(staged);
      } else if (sheet.kind === 'SISWA') {
        const nis = cellToString(getField('nis'));
        const idSiswa = canonicalSlug(cellToString(getField('id_siswa')) || nis, 'SIS', rowNum);
        const nama = cellToString(getField('nama'));
        const kelas = cellToString(getField('kelas'));
        const username = cellToString(getField('username')) || nis || idSiswa.toLowerCase();
        const rawPin = cellToString(getField('initial_password'));
        const useProvided = validatePasswordStrengthClient(rawPin);
        const initialPassword = useProvided
          ? rawPin
          : generateCompliantTemporaryPassword('SisV4');
        if (!useProvided) {
          baseWarnings.push(
            rawPin
              ? 'Kata sandi berkas lemah/legacy diganti otomatis dengan PIN aktivasi aman (disposable slip).'
              : 'PIN aktivasi aman dibuat otomatis untuk didistribusikan once-only.'
          );
        }
        const status = parseActiveInactive(getField('status'));
        const staged: StagedStudentRow = {
          rowKey: `SISWA::${sheet.sheetName}::${rowNum}`,
          entityKind: 'SISWA',
          sheetName: sheet.sheetName,
          sourceRowNumber: rowNum,
          logicalKey: idSiswa,
          summaryTitle: `${nama || '(Tanpa Nama)'} (${idSiswa})`,
          summaryDetail: `NIS ${nis || '-'} · Kelas ${kelas || '-'} · User ${username}`,
          disposition: 'NEW',
          issues: [],
          warnings: baseWarnings,
          existingAction: 'NONE',
          includeInCommit: true,
          payload: {
            id_siswa: idSiswa,
            nis,
            nama,
            kelas,
            username,
            initial_password: initialPassword,
            status,
          },
        };
        rawRows.push(staged);
      } else if (sheet.kind === 'PENUGASAN_PENGAWAS') {
        const sesiId = cellToString(getField('sesi_id'));
        const idPengawas = cellToString(getField('id_pengawas'));
        const ruangId = cellToString(getField('ruang_id'));
        const idPenugasan =
          cellToString(getField('id_penugasan')) ||
          `TGS-${sesiId || 'SES'}-${ruangId || 'RNG'}-${idPengawas || rowNum}`;
        const status = parseActiveInactive(getField('status'));
        const staged: StagedProctorAssignmentRow = {
          rowKey: `TGS::${sheet.sheetName}::${rowNum}`,
          entityKind: 'PENUGASAN_PENGAWAS',
          sheetName: sheet.sheetName,
          sourceRowNumber: rowNum,
          logicalKey: idPenugasan,
          summaryTitle: `${idPengawas || '-'} → ${sesiId || '-'} / ${ruangId || '-'}`,
          summaryDetail: `ID ${idPenugasan} · ${status}`,
          disposition: 'NEW',
          issues: [],
          warnings: baseWarnings,
          existingAction: 'NONE',
          includeInCommit: true,
          payload: {
            id_penugasan: idPenugasan,
            sesi_id: sesiId,
            id_pengawas: idPengawas,
            ruang_id: ruangId,
            status,
          },
        };
        rawRows.push(staged);
      } else if (sheet.kind === 'PESERTA_UJIAN') {
        const sesiId = cellToString(getField('sesi_id'));
        const refSiswa = cellToString(getField('id_siswa'));
        const paketId = cellToString(getField('paket_id'));
        const pkg = snapshot.packagesById.get(paketId);
        const mapel = cellToString(getField('mapel')) || pkg?.mapel || paketId;
        const ruangId = cellToString(getField('ruang_id'));
        const pesertaId =
          cellToString(getField('peserta_id')) ||
          `PST-${sesiId || 'SES'}-${refSiswa || rowNum}-${paketId || 'PKG'}`;
        const status = parseActiveInactive(getField('status'));
        const pilihanStatus = cellToString(getField('pilihan_status')) || 'AKTIF';
        const staged: StagedParticipantRow = {
          rowKey: `PESERTA::${sheet.sheetName}::${rowNum}`,
          entityKind: 'PESERTA_UJIAN',
          sheetName: sheet.sheetName,
          sourceRowNumber: rowNum,
          logicalKey: pesertaId,
          summaryTitle: `${refSiswa || '-'} → ${sesiId || '-'} (${paketId || '-'})`,
          summaryDetail: `Ruang ${ruangId || '-'} · ${mapel} · ${status}`,
          disposition: 'NEW',
          issues: [],
          warnings: baseWarnings,
          existingAction: 'NONE',
          includeInCommit: true,
          payload: {
            peserta_id: pesertaId,
            sesi_id: sesiId,
            id_siswa: refSiswa,
            student_ref_input: refSiswa,
            paket_id: paketId,
            mapel,
            ruang_id: ruangId,
            status,
            pilihan_status: pilihanStatus,
          },
        };
        rawRows.push(staged);
      }
    }
  }

  onProgress?.({
    phase: 'DONE',
    entityLabel: 'Selesai',
    processed: rawRows.length,
    total: rawRows.length,
    message: `Ringkasan ${rawRows.length} baris master selesai disiapkan.`,
  });

  return revalidateMasterImportPlan(rawRows, snapshot, strategy, {
    fileName: file.name,
    detectedSheets: sheetInputs.map((s) => `${s.sheetName} (${ENTITY_LABELS[s.kind]})`),
    ignoredSheets,
  });
}
