import React from 'react';
import { Download, Printer } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { NativeDialog } from '@/components/ui/dialog';
import { downloadOfficialScheduleIcs } from '@/lib/icsExport';
import type { LiveOfficialAssignment } from '@/types/domain';

export interface StudentExamCardDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  studentName: string;
  studentNisOrId: string;
  kelas?: string | null;
  schoolName: string;
  schoolMotto: string;
  assignments: readonly LiveOfficialAssignment[];
}

const DEFAULT_MOTTO = 'Berakhlak Mulia, Unggul dalam Prestasi, dan Berdaya Juang Tinggi';

/**
 * FD-SIS-01: Printable Student Self-Service Exam Card.
 * Displays official crest, motto, student identity, room/group, and exam schedule ONLY.
 * NEVER renders passwords, temporary PINs, session entry tokens, or unlock codes.
 */
export const StudentExamCardDialog: React.FC<StudentExamCardDialogProps> = ({
  open,
  onOpenChange,
  studentName,
  studentNisOrId,
  kelas,
  schoolName,
  schoolMotto,
  assignments,
}) => {
  const firstRoom = assignments[0];

  return (
    <NativeDialog
      open={open}
      onOpenChange={onOpenChange}
      className="mas-dialog-wide"
      title="Kartu Peserta Ujian Siswa"
      description="Tunjukkan kartu ini kepada Pengawas Ruang saat verifikasi peserta. Kartu ini tidak memuat kata sandi atau token sesi."
      closedBy="any"
    >
      <div className="space-y-4 text-xs">
        <div
          id="student-exam-card-printable"
          className="rounded-xl border-2 border-[var(--brand-primary)] bg-[var(--bg-surface)] p-4 sm:p-5"
        >
          <div className="flex items-center gap-3 border-b border-[var(--border-subtle)] pb-3">
            <img
              src="/icons/sman1mlati-logo-original.png"
              alt="Logo SMA Negeri 1 Mlati"
              className="h-12 w-auto shrink-0 object-contain"
            />
            <div className="min-w-0 flex-1">
              <p className="text-[11px] font-bold uppercase tracking-wide text-[var(--brand-primary)]">
                {schoolName || 'SMA Negeri 1 Mlati'}
              </p>
              <h3 className="text-sm font-extrabold text-[var(--fg-primary)]">
                KARTU PESERTA ASESMEN RESMI (KUSUMA ASSESSMENT)
              </h3>
              <p className="italic text-[11px] text-[var(--fg-secondary)]">
                &ldquo;{schoolMotto || DEFAULT_MOTTO}&rdquo;
              </p>
            </div>
          </div>

          <dl className="mt-3 grid grid-cols-1 gap-x-4 gap-y-2 sm:grid-cols-2">
            <div>
              <dt className="text-[11px] text-[var(--fg-muted)]">Nama Lengkap</dt>
              <dd className="font-semibold text-[var(--fg-primary)]">{studentName}</dd>
            </div>
            <div>
              <dt className="text-[11px] text-[var(--fg-muted)]">NIS / ID Peserta</dt>
              <dd className="font-mono font-semibold text-[var(--fg-primary)]">{studentNisOrId}</dd>
            </div>
            <div>
              <dt className="text-[11px] text-[var(--fg-muted)]">Kelas</dt>
              <dd className="font-semibold text-[var(--fg-primary)]">{kelas || '-'}</dd>
            </div>
            <div>
              <dt className="text-[11px] text-[var(--fg-muted)]">Ruang Ujian &amp; Kelompok Utama</dt>
              <dd className="font-semibold text-[var(--fg-primary)]">
                {firstRoom
                  ? `${firstRoom.ruangFisikNama || firstRoom.ruangNama} · ${firstRoom.ruangNama} (${firstRoom.ruangId})`
                  : 'Menunggu penempatan resmi'}
              </dd>
            </div>
          </dl>

          <div className="mt-4">
            <p className="mb-1.5 text-[11px] font-semibold uppercase tracking-wide text-[var(--fg-secondary)]">
              Jadwal Sesi Terdaftar ({assignments.length})
            </p>
            {assignments.length === 0 ? (
              <p className="rounded border border-[var(--border-subtle)] p-2 text-[var(--fg-muted)]">
                Belum ada penjadwalan ujian resmi pada periode berjalan.
              </p>
            ) : (
              <div className="overflow-x-auto rounded border border-[var(--border-subtle)]">
                <table className="w-full text-left text-[11px]">
                  <thead className="bg-[var(--bg-subtle)] text-[var(--fg-secondary)]">
                    <tr>
                      <th className="px-2.5 py-1.5">Tanggal &amp; Jam (WIB)</th>
                      <th className="px-2.5 py-1.5">Mata Pelajaran</th>
                      <th className="px-2.5 py-1.5">Ruang &amp; Kelompok</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-[var(--border-subtle)]">
                    {assignments.map((a) => (
                      <tr key={a.pesertaId}>
                        <td className="px-2.5 py-1.5 tabular-nums">
                          {a.tanggal || '-'} {a.jamMulai && a.jamSelesai ? `(${a.jamMulai}–${a.jamSelesai})` : ''}
                        </td>
                        <td className="px-2.5 py-1.5 font-medium text-[var(--fg-primary)]">{a.mapel}</td>
                        <td className="px-2.5 py-1.5">
                          {a.ruangFisikNama || a.ruangNama} ({a.ruangId})
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </div>
        </div>

        <div className="no-print flex flex-wrap justify-end gap-2">
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={assignments.length === 0}
            onClick={() =>
              downloadOfficialScheduleIcs(assignments, {
                schoolName,
                studentLabel: `${studentName} (${studentNisOrId})`,
              })
            }
          >
            <Download className="h-3.5 w-3.5" aria-hidden="true" />
            <span>Unduh Jadwal (.ics)</span>
          </Button>
          <Button type="button" variant="outline" size="sm" onClick={() => window.print()}>
            <Printer className="h-3.5 w-3.5" aria-hidden="true" />
            <span>Cetak Kartu</span>
          </Button>
          <Button type="button" variant="primary" size="sm" onClick={() => onOpenChange(false)}>
            Tutup
          </Button>
        </div>
      </div>
    </NativeDialog>
  );
};
