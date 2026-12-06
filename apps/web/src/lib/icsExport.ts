import { triggerBlobDownload } from '@/lib/excelSecurity';
import type { LiveOfficialAssignment } from '@/types/domain';

function escapeIcsText(value: string): string {
  return value
    .replace(/\\/g, '\\\\')
    .replace(/\r?\n/g, '\\n')
    .replace(/,/g, '\\,')
    .replace(/;/g, '\\;');
}

function foldIcsLine(line: string): string {
  if (line.length <= 74) return line;
  const parts: string[] = [];
  let rest = line;
  parts.push(rest.slice(0, 74));
  rest = rest.slice(74);
  while (rest.length > 0) {
    parts.push(' ' + rest.slice(0, 73));
    rest = rest.slice(73);
  }
  return parts.join('\r\n');
}

function toIcsUtcStamp(date: Date): string {
  const pad = (n: number) => String(n).padStart(2, '0');
  return (
    String(date.getUTCFullYear()) +
    pad(date.getUTCMonth() + 1) +
    pad(date.getUTCDate()) +
    'T' +
    pad(date.getUTCHours()) +
    pad(date.getUTCMinutes()) +
    pad(date.getUTCSeconds()) +
    'Z'
  );
}

function parseWibDateTime(isoOrNull: string | null | undefined, tanggal?: string | null, jam?: string | null): Date | null {
  if (isoOrNull) {
    const parsed = new Date(isoOrNull);
    if (!Number.isNaN(parsed.getTime())) return parsed;
  }
  if (tanggal && /^\d{4}-\d{2}-\d{2}$/.test(tanggal) && jam && /^\d{2}:\d{2}/.test(jam)) {
    const hhmmss = jam.length === 5 ? `${jam}:00` : jam.slice(0, 8);
    const parsed = new Date(`${tanggal}T${hhmmss}+07:00`);
    if (!Number.isNaN(parsed.getTime())) return parsed;
  }
  return null;
}

/**
 * Generates an RFC 5545 `.ics` calendar string for official student exam schedules.
 * Strictly excludes passwords, temporary PINs, session entry tokens, and unlock codes.
 */
export function buildOfficialScheduleIcs(
  assignments: readonly LiveOfficialAssignment[],
  options: { schoolName?: string; studentLabel?: string; now?: Date } = {}
): string {
  const schoolName = options.schoolName?.trim() || 'SMA Negeri 1 Mlati';
  const dtStamp = toIcsUtcStamp(options.now ?? new Date());
  const lines: string[] = [
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    'PRODID:-//SMA Negeri 1 Mlati//KUSUMA ASSESSMENT//ID',
    'CALSCALE:GREGORIAN',
    'METHOD:PUBLISH',
    `X-WR-CALNAME:${escapeIcsText(`Jadwal Ujian — ${schoolName}`)}`,
    'X-WR-TIMEZONE:Asia/Jakarta',
  ];

  for (const item of assignments) {
    const start = parseWibDateTime(item.officialStartAt, item.tanggal, item.jamMulai);
    if (!start) continue;
    const durationMin = Math.max(15, Number(item.durasiMenit) || 60);
    const end =
      parseWibDateTime(item.officialEndAt, item.tanggal, item.jamSelesai) ??
      new Date(start.getTime() + durationMin * 60_000);

    const safeRoom = `${item.ruangFisikNama || item.ruangNama} (${item.ruangNama})`;
    const safeSession = item.namaSesi || item.kodeSesi || item.sesiId;
    const uid = `kusuma-${item.pesertaId.replace(/[^a-zA-Z0-9_-]/g, '')}@assessment.sman1mlati.local`;
    const descParts = [
      `Mata Pelajaran: ${item.mapel}`,
      `Paket: ${item.namaPaket}`,
      `Sesi: ${safeSession}`,
      `Ruang: ${safeRoom}`,
      `Durasi: ${durationMin} menit`,
      options.studentLabel ? `Peserta: ${options.studentLabel}` : '',
      'Catatan: Token sesi hanya dibagikan Pengawas di ruang ujian.',
    ].filter(Boolean);

    lines.push('BEGIN:VEVENT');
    lines.push(foldIcsLine(`UID:${uid}`));
    lines.push(`DTSTAMP:${dtStamp}`);
    lines.push(`DTSTART:${toIcsUtcStamp(start)}`);
    lines.push(`DTEND:${toIcsUtcStamp(end)}`);
    lines.push(foldIcsLine(`SUMMARY:${escapeIcsText(`Ujian ${item.mapel} — ${item.namaPaket}`)}`));
    lines.push(foldIcsLine(`LOCATION:${escapeIcsText(`${safeRoom} · ${schoolName}`)}`));
    lines.push(foldIcsLine(`DESCRIPTION:${escapeIcsText(descParts.join('\n'))}`));
    lines.push('END:VEVENT');
  }

  lines.push('END:VCALENDAR');
  return lines.join('\r\n') + '\r\n';
}

export function downloadOfficialScheduleIcs(
  assignments: readonly LiveOfficialAssignment[],
  options: { schoolName?: string; studentLabel?: string; fileName?: string } = {}
): number {
  const ics = buildOfficialScheduleIcs(assignments, options);
  const scheduledCount = (ics.match(/BEGIN:VEVENT/g) ?? []).length;
  if (scheduledCount === 0) return 0;
  const blob = new Blob([ics], { type: 'text/calendar;charset=utf-8' });
  triggerBlobDownload(blob, options.fileName || 'jadwal-ujian-kusuma.ics');
  return scheduledCount;
}
