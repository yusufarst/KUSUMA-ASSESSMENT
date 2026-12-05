import React from 'react';
import { CalendarClock } from 'lucide-react';
import { GuidedEmptyState } from '@/components/patterns/GuidedEmptyState';
import { ResponsiveDataTable } from '@/components/patterns/ResponsiveDataTable';
import { Badge } from '@/components/ui/badge';
import { Card } from '@/components/ui/card';
import type { ProctorOfficialAssignment } from '@/lib/proctorApi';

export interface ProctorScheduleHistoryPanelProps {
  assignments: readonly ProctorOfficialAssignment[];
  activeSesiId: string;
  activeRoomId: string;
  onSelectSlot?: (sesiId: string, ruangId: string) => void;
}

/**
 * FD-PGW-05: Personal Proctor Assignment Schedule & History table.
 * Shows only the sessions/rooms assigned to the signed-in proctor without cross-room leakage.
 */
export const ProctorScheduleHistoryPanel: React.FC<ProctorScheduleHistoryPanelProps> = ({
  assignments,
  activeSesiId,
  activeRoomId,
  onSelectSlot,
}) => {
  return (
    <Card className="overflow-hidden">
      <div className="flex items-center gap-2 border-b border-[var(--border-subtle)] px-4 py-3 sm:px-5">
        <CalendarClock className="h-4 w-4 text-[var(--brand-primary)]" aria-hidden="true" />
        <div>
          <h2 className="text-[15px] font-semibold text-[var(--fg-primary)]">
            Jadwal &amp; Riwayat Tugas Mengawas Saya ({assignments.length})
          </h2>
          <p className="text-xs text-[var(--fg-muted)]">
            Daftar seluruh penugasan ruang fisik Anda pada periode aktif (berurutan secara kronologis).
          </p>
        </div>
      </div>

      {assignments.length === 0 ? (
        <div className="p-4">
          <GuidedEmptyState
            title="Belum ada jadwal penugasan pengawas"
            explanation="Penugasan ruang oleh Administrator akan muncul di daftar ini."
          />
        </div>
      ) : (
        <ResponsiveDataTable
          caption="Jadwal penugasan pribadi pengawas ruang"
          rows={[...assignments]}
          getRowKey={(a) => a.id_penugasan}
          enableSorting
          columns={[
            {
              key: 'sesi',
              header: 'Sesi & Tanggal',
              isRowHeader: true,
              sortValue: (a) => `${a.tanggal ?? ''} ${a.jam_mulai ?? ''}`,
              render: (a) => (
                <div className="text-xs">
                  <p className="font-semibold text-[var(--fg-primary)]">{a.nama_sesi}</p>
                  <p className="text-[11px] text-[var(--fg-muted)]">
                    {a.tanggal || 'Tanggal belum diatur'}
                    {a.jam_mulai && a.jam_selesai ? ` · ${a.jam_mulai}–${a.jam_selesai} WIB` : ''}
                  </p>
                </div>
              ),
            },
            {
              key: 'ruang',
              header: 'Ruang Fisik & Kelompok',
              sortValue: (a) => a.nama_ruang_fisik || a.nama_ruang,
              render: (a) => (
                <span className="text-xs text-[var(--fg-secondary)]">
                  {a.nama_ruang_fisik
                    ? `${a.nama_ruang_fisik} (${(a.companion_group_labels ?? [a.nama_ruang]).join(' + ')})`
                    : `${a.nama_ruang} (${a.ruang_id})`}
                </span>
              ),
            },
            {
              key: 'status',
              header: 'Status Sesi',
              sortValue: (a) => a.session_status,
              render: (a) => (
                <div className="flex flex-wrap items-center gap-1.5">
                  <Badge
                    variant={
                      a.session_status === 'AKTIF'
                        ? 'success'
                        : a.session_status === 'SELESAI'
                          ? 'neutral'
                          : 'warning'
                    }
                  >
                    {a.session_status}
                  </Badge>
                  {a.sesi_id === activeSesiId && a.ruang_id === activeRoomId && (
                    <Badge variant="brand">Dipantau Saat Ini</Badge>
                  )}
                </div>
              ),
            },
            ...(onSelectSlot
              ? [
                  {
                    key: 'open',
                    header: 'Pantau',
                    headerClassName: 'text-right',
                    cellClassName: 'text-right',
                    render: (a: ProctorOfficialAssignment) => (
                      <button
                        type="button"
                        onClick={() => onSelectSlot(a.sesi_id, a.ruang_id)}
                        className="text-xs font-medium text-[var(--brand-primary)] hover:underline"
                      >
                        Buka Ruang
                      </button>
                    ),
                  },
                ]
              : []),
          ]}
        />
      )}
    </Card>
  );
};
