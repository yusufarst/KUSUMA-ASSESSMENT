/**
 * Shared deterministic canonical sorting helpers for MAS V4.
 *
 * Ordering guarantees:
 * - Sessions: chronological (`tanggal ASC`, `jam_mulai ASC`), then natural session number (`Sesi1..Sesi16`)
 * - Physical rooms: numeric `room_number` (`RUANG 1..RUANG 12`), never lexicographical (`RUANG 1, RUANG 10`)
 * - Placement groups: parent physical room number -> group slot (`A` -> `B`) -> natural group code (`R1..R24`)
 * - Academic classes: grade level (`X` -> `XI` -> `XII`) -> natural sub-class (`A..D`)
 * - Students: academic class -> Indonesian name (`id-ID`) -> numeric/natural NIS -> `id_siswa`
 *
 * Note: Sorting is strictly for presentation, pagination, and exports — never for exam authorization.
 */

const ID_COLLATOR = new Intl.Collator('id', { numeric: true, sensitivity: 'base' });

export function compareNaturalText(a: string | null | undefined, b: string | null | undefined): number {
  return ID_COLLATOR.compare(String(a ?? '').trim(), String(b ?? '').trim());
}

export function extractNaturalNumber(value: string | null | undefined): number {
  const match = String(value ?? '').match(/(\d+)/);
  if (!match?.[1]) return Number.MAX_SAFE_INTEGER;
  const parsed = Number.parseInt(match[1], 10);
  return Number.isFinite(parsed) ? parsed : Number.MAX_SAFE_INTEGER;
}

export interface SortableSessionLike {
  sesi_id?: string | null;
  sesiId?: string | null;
  kode_sesi?: string | null;
  kodeSesi?: string | null;
  tanggal?: string | null;
  exam_date?: string | null;
  jam_mulai?: string | null;
  jamMulai?: string | null;
}

export function compareSessionsChronologically(a: SortableSessionLike, b: SortableSessionLike): number {
  const dateA = String(a.tanggal ?? a.exam_date ?? '').trim();
  const dateB = String(b.tanggal ?? b.exam_date ?? '').trim();
  if (dateA && dateB && dateA !== dateB) {
    return dateA.localeCompare(dateB);
  }
  if (dateA && !dateB) return -1;
  if (!dateA && dateB) return 1;

  const startA = String(a.jam_mulai ?? a.jamMulai ?? '').trim().slice(0, 5);
  const startB = String(b.jam_mulai ?? b.jamMulai ?? '').trim().slice(0, 5);
  if (startA && startB && startA !== startB) {
    return startA.localeCompare(startB);
  }

  const codeA = String(a.kode_sesi ?? a.kodeSesi ?? a.sesi_id ?? a.sesiId ?? '').trim();
  const codeB = String(b.kode_sesi ?? b.kodeSesi ?? b.sesi_id ?? b.sesiId ?? '').trim();
  const numA = extractNaturalNumber(codeA);
  const numB = extractNaturalNumber(codeB);
  if (numA !== numB) return numA - numB;

  return compareNaturalText(
    String(a.sesi_id ?? a.sesiId ?? codeA),
    String(b.sesi_id ?? b.sesiId ?? codeB)
  );
}

export interface SortablePhysicalRoomLike {
  room_number?: number | null;
  physical_room_id?: string | null;
  kode_ruang_fisik?: string | null;
  nama_ruang_fisik?: string | null;
}

export function comparePhysicalRoomsNumerically(
  a: SortablePhysicalRoomLike,
  b: SortablePhysicalRoomLike
): number {
  const numA =
    typeof a.room_number === 'number' && Number.isFinite(a.room_number)
      ? a.room_number
      : extractNaturalNumber(a.nama_ruang_fisik || a.physical_room_id || a.kode_ruang_fisik);
  const numB =
    typeof b.room_number === 'number' && Number.isFinite(b.room_number)
      ? b.room_number
      : extractNaturalNumber(b.nama_ruang_fisik || b.physical_room_id || b.kode_ruang_fisik);
  if (numA !== numB) return numA - numB;
  return compareNaturalText(
    a.nama_ruang_fisik || a.physical_room_id,
    b.nama_ruang_fisik || b.physical_room_id
  );
}

export interface SortableGroupRoomLike {
  ruang_id?: string | null;
  nama_ruang?: string | null;
  physical_room_id?: string | null;
  nama_ruang_fisik?: string | null;
  room_number?: number | null;
  group_slot?: string | null;
}

export function compareGroupRoomsNumerically(
  a: SortableGroupRoomLike,
  b: SortableGroupRoomLike
): number {
  const physNumA =
    typeof a.room_number === 'number' && Number.isFinite(a.room_number)
      ? a.room_number
      : a.physical_room_id || a.nama_ruang_fisik
        ? extractNaturalNumber(a.nama_ruang_fisik || a.physical_room_id)
        : Number.MAX_SAFE_INTEGER;
  const physNumB =
    typeof b.room_number === 'number' && Number.isFinite(b.room_number)
      ? b.room_number
      : b.physical_room_id || b.nama_ruang_fisik
        ? extractNaturalNumber(b.nama_ruang_fisik || b.physical_room_id)
        : Number.MAX_SAFE_INTEGER;

  if (physNumA !== physNumB) return physNumA - physNumB;

  const slotA = String(a.group_slot ?? '').trim().toUpperCase();
  const slotB = String(b.group_slot ?? '').trim().toUpperCase();
  if (slotA && slotB && slotA !== slotB) {
    return slotA.localeCompare(slotB);
  }

  const rNumA = extractNaturalNumber(a.ruang_id || a.nama_ruang);
  const rNumB = extractNaturalNumber(b.ruang_id || b.nama_ruang);
  if (rNumA !== rNumB) return rNumA - rNumB;

  return compareNaturalText(a.ruang_id || a.nama_ruang, b.ruang_id || b.nama_ruang);
}

export function getGradeOrderRank(gradeOrClass: string | null | undefined): number {
  const raw = String(gradeOrClass ?? '').trim().toUpperCase();
  const token = raw.split(/[/\s-]+/)[0] ?? '';
  if (token === 'X' || token === '10') return 1;
  if (token === 'XI' || token === '11') return 2;
  if (token === 'XII' || token === '12') return 3;
  return 9;
}

export function compareClassesCanonically(a: string | null | undefined, b: string | null | undefined): number {
  const rankA = getGradeOrderRank(a);
  const rankB = getGradeOrderRank(b);
  if (rankA !== rankB) return rankA - rankB;
  return compareNaturalText(a, b);
}

export interface SortableStudentLike {
  kelas?: string | null;
  student_kelas?: string | null;
  nama?: string | null;
  student_nama?: string | null;
  nis?: string | null;
  student_nis?: string | null;
  id_siswa?: string | null;
}

export function compareStudentsCanonically(a: SortableStudentLike, b: SortableStudentLike): number {
  const clsCmp = compareClassesCanonically(a.kelas ?? a.student_kelas, b.kelas ?? b.student_kelas);
  if (clsCmp !== 0) return clsCmp;
  const nameCmp = compareNaturalText(a.nama ?? a.student_nama, b.nama ?? b.student_nama);
  if (nameCmp !== 0) return nameCmp;
  const nisCmp = compareNaturalText(a.nis ?? a.student_nis, b.nis ?? b.student_nis);
  if (nisCmp !== 0) return nisCmp;
  return compareNaturalText(a.id_siswa, b.id_siswa);
}

export function formatCanonicalRoomOptionLabel(room: {
  ruang_id: string;
  nama_ruang: string;
  nama_ruang_fisik?: string | null;
}): string {
  const phys = room.nama_ruang_fisik?.trim();
  if (phys && !room.nama_ruang.toUpperCase().startsWith(phys.toUpperCase())) {
    return `${phys} — ${room.nama_ruang} (${room.ruang_id})`;
  }
  if (phys) {
    return `${phys} · Kelompok ${room.nama_ruang} (${room.ruang_id})`;
  }
  return `${room.nama_ruang} (${room.ruang_id})`;
}
