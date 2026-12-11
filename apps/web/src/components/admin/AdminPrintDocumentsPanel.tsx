import React, { useCallback, useEffect, useId, useMemo, useState } from 'react';
import { describeRoomEvents, summarizeRoomEvents } from '@/lib/sl6/beritaAcaraEvents';
import { FileText, Printer } from 'lucide-react';
import {
  AdminFeedbackBanner,
  LiveRefreshButton,
} from '@/components/admin/AdminSharedHelpers';
import { GuidedEmptyState } from '@/components/patterns/GuidedEmptyState';
import { Alert } from '@/components/ui/alert';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import { Input, Label, Select } from '@/components/ui/input';
import { extractAdminErrorInfo } from '@/lib/adminApi';
import {
  fetchAdminOfficialPrintBundle,
  type OfficialPrintBundle,
} from '@/lib/adminOperationsApi';
import {
  compareClassesCanonically,
  compareGroupRoomsNumerically,
  comparePhysicalRoomsNumerically,
  compareStudentsCanonically,
} from '@/lib/canonicalSort';
import { CANONICAL_PRODUCTION_SITE_URL } from '@/lib/insforge';
import { formatViolationPolicyDisplay } from '@/lib/violationPolicy';

interface AdminPrintDocumentsPanelProps {
  accessToken: string;
  periodId?: string;
}

type DocType = 'KARTU_PESERTA' | 'KARTU_PENGAWAS' | 'DAFTAR_HADIR' | 'BERITA_ACARA';

function chunkArray<T>(items: T[], size: number): T[][] {
  if (size <= 0) return [items];
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) {
    out.push(items.slice(i, i + size));
  }
  return out;
}

function formatCredentialStatusLabel(state: string): string {
  switch (state) {
    case 'ACTIVE':
      return 'Aktif (Siap Login Langsung)';
    case 'PIN_PRINTED':
    case 'PROVISIONED':
      return 'PIN Aktivasi Awal Terkelola (Wajib Ubah Sandi)';
    case 'LOCKED':
      return 'Terkunci Sementara';
    default:
      return 'Menunggu Aktivasi Akun';
  }
}

export const AdminPrintDocumentsPanel: React.FC<AdminPrintDocumentsPanelProps> = ({ accessToken, periodId }) => {
  const [bundle, setBundle] = useState<OfficialPrintBundle | null>(null);
  const [loading, setLoading] = useState(true);
  const [feedbackError, setFeedbackError] = useState<{ title: string; hint: string } | null>(null);

  const [docType, setDocType] = useState<DocType>('KARTU_PESERTA');
  const [cardsPerPage, setCardsPerPage] = useState<'4' | '6' | '8'>('6');
  const [kelasFilter, setKelasFilter] = useState<string>('ALL');
  const [studentFilter, setStudentFilter] = useState<string>('ALL');
  const [proctorFilter, setProctorFilter] = useState<string>('ALL');
  const [sesiFilter, setSesiFilter] = useState<string>('');
  const [printRoomScope, setPrintRoomScope] = useState<'PHYSICAL' | 'GROUP'>('PHYSICAL');
  const [physicalRoomFilter, setPhysicalRoomFilter] = useState<string>('ALL');
  const [ruangFilter, setRuangFilter] = useState<string>('ALL');
  const [beritaCatatan, setBeritaCatatan] = useState<string>(
    'Pelaksanaan asesmen berlangsung dengan tertib dan lancar sesuai tata tertib sekolah.'
  );

  const docTypeId = useId();
  const perPageId = useId();
  const kelasFilterId = useId();
  const studentFilterId = useId();
  const proctorFilterId = useId();
  const sesiFilterId = useId();
  const ruangFilterId = useId();
  const notesInputId = useId();

  const loadBundle = useCallback(async () => {
    setLoading(true);
    setFeedbackError(null);
    try {
      const data = await fetchAdminOfficialPrintBundle(accessToken, periodId);
      setBundle(data);
      setSesiFilter((selected) => data.sessions.some((s) => s.sesi_id === selected) ? selected : data.sessions[0]?.sesi_id ?? '');
    } catch (err) {
      setFeedbackError(extractAdminErrorInfo(err));
    } finally {
      setLoading(false);
    }
  }, [accessToken, periodId]);

  useEffect(() => {
    void loadBundle();
  }, [loadBundle]);

  const school = useMemo(() => {
    const s = bundle?.schoolSettings ?? {};
    return {
      nama: s.nama_sekolah || 'SMA NEGERI 1 MLATI',
      npsn: s.npsn || '-',
      alamat: s.alamat || '',
      tahun: s.tahun || '-',
      kepala: s.kepala || 'Kepala Sekolah',
      nipKepala: s.nip_kepala || '-',
      waka: s.waka || 'Ketua Panitia Asesmen',
      nipWaka: s.nip_waka || '-',
    };
  }, [bundle]);

  const distinctClasses = useMemo(
    () =>
      Array.from(new Set((bundle?.students ?? []).map((st) => st.kelas).filter(Boolean))).sort(
        compareClassesCanonically
      ),
    [bundle]
  );

  const studentCards = useMemo(() => {
    if (!bundle) return [];
    const sessMap = new Map(bundle.sessions.map((s) => [s.sesi_id, s]));
    const roomMap = new Map(bundle.rooms.map((r) => [r.ruang_id, r]));

    const scheduleByStudent = new Map<
      string,
      Array<{
        tanggal: string;
        waktu: string;
        durasi: number;
        ruang: string;
        mapel: string;
      }>
    >();
    for (const ep of bundle.participants) {
      const ses = sessMap.get(ep.sesi_id);
      const rm = roomMap.get(ep.ruang_id);
      const list = scheduleByStudent.get(ep.id_siswa) ?? [];
      list.push({
        tanggal: ses?.tanggal || '-',
        waktu: ses ? `${String(ses.jam_mulai).slice(0, 5)}–${String(ses.jam_selesai).slice(0, 5)}` : '-',
        durasi: ses?.durasi_menit ?? 90,
        ruang: rm?.nama_ruang_fisik
          ? `${rm.nama_ruang_fisik} (${rm.nama_ruang})`
          : rm?.nama_ruang || ep.ruang_id,
        mapel: ep.mapel,
      });
      scheduleByStudent.set(ep.id_siswa, list);
    }

    return bundle.students
      .filter((st) => (scheduleByStudent.get(st.id_siswa)?.length ?? 0) > 0)
      .filter((st) => kelasFilter === 'ALL' || st.kelas === kelasFilter)
      .filter((st) => studentFilter === 'ALL' || st.id_siswa === studentFilter)
      .map((st) => ({
        ...st,
        jadwal: (scheduleByStudent.get(st.id_siswa) ?? []).sort((a, b) =>
          `${a.tanggal} ${a.waktu}`.localeCompare(`${b.tanggal} ${b.waktu}`)
        ),
      }));
  }, [bundle, kelasFilter, studentFilter]);

  const proctorCards = useMemo(() => {
    if (!bundle) return [];
    const sessMap = new Map(bundle.sessions.map((s) => [s.sesi_id, s]));
    const roomMap = new Map(bundle.rooms.map((r) => [r.ruang_id, r]));

    const scheduleByProctor = new Map<
      string,
      Array<{ tanggal: string; waktu: string; sesi: string; ruang: string }>
    >();
    for (const a of bundle.proctorAssignments) {
      const ses = sessMap.get(a.sesi_id);
      const rm = roomMap.get(a.ruang_id);
      const list = scheduleByProctor.get(a.id_pengawas) ?? [];
      list.push({
        tanggal: ses?.tanggal || '-',
        waktu: ses ? `${String(ses.jam_mulai).slice(0, 5)}–${String(ses.jam_selesai).slice(0, 5)}` : '-',
        sesi: ses?.nama_sesi || a.sesi_id,
        ruang: rm?.nama_ruang_fisik
          ? `${rm.nama_ruang_fisik} (${rm.nama_ruang})`
          : rm?.nama_ruang || a.ruang_id,
      });
      scheduleByProctor.set(a.id_pengawas, list);
    }

    return bundle.proctors
      .filter((p) => (scheduleByProctor.get(p.id_pengawas)?.length ?? 0) > 0)
      .filter((p) => proctorFilter === 'ALL' || p.id_pengawas === proctorFilter)
      .map((p) => ({
        ...p,
        jadwal: (scheduleByProctor.get(p.id_pengawas) ?? []).sort((a, b) =>
          `${a.tanggal} ${a.waktu}`.localeCompare(`${b.tanggal} ${b.waktu}`)
        ),
      }));
  }, [bundle, proctorFilter]);

  const roomExecutionPages = useMemo(() => {
    if (!bundle || !sesiFilter) return [];
    const session = bundle.sessions.find((s) => s.sesi_id === sesiFilter);
    if (!session) return [];

    const studentMap = new Map(bundle.students.map((st) => [st.id_siswa, st]));
    const proctorMap = new Map(bundle.proctors.map((p) => [p.id_pengawas, p]));
    const roomMap = new Map(bundle.rooms.map((r) => [r.ruang_id, r]));
    const physMap = new Map((bundle.physicalRooms ?? []).map((pr) => [pr.physical_room_id, pr]));
    const vsMap = new Map(bundle.violationStates.map((v) => [v.attempt_id, v]));
    const resMap = new Map(bundle.results.map((r) => [r.attempt_id, r]));
    const attMap = new Map(
      bundle.attempts
        .filter((a) => a.sesi_id === sesiFilter)
        .map((a) => [`${a.id_siswa}::${a.paket_id}`, a])
    );

    const hasPhysicalMode =
      printRoomScope === 'PHYSICAL' && (bundle.physicalRooms?.length ?? 0) > 0;

    if (hasPhysicalMode) {
      const participantsInSession = bundle.participants.filter((p) => {
        if (p.sesi_id !== sesiFilter) return false;
        if (physicalRoomFilter !== 'ALL') {
          const rm = roomMap.get(p.ruang_id);
          return rm?.physical_room_id === physicalRoomFilter;
        }
        return true;
      });
      const physIds = Array.from(
        new Set(
          participantsInSession
            .map((p) => roomMap.get(p.ruang_id)?.physical_room_id)
            .filter((id): id is string => Boolean(id))
        )
      ).sort((a, b) =>
        comparePhysicalRoomsNumerically(
          physMap.get(a) ?? { physical_room_id: a },
          physMap.get(b) ?? { physical_room_id: b }
        )
      );

      return physIds.map((pid) => {
        const phys = physMap.get(pid);
        const memberGroupIds = Array.from(
          new Set(
            [phys?.group_a_ruang_id, phys?.group_b_ruang_id].filter((g): g is string => Boolean(g))
          )
        );
        const groupSet = new Set(memberGroupIds);
        const groupLabels = memberGroupIds.map((gid) => roomMap.get(gid)?.nama_ruang || gid);
        const physParticipants = participantsInSession
          .filter((p) => groupSet.has(p.ruang_id))
          .map((p) => {
            const st = studentMap.get(p.id_siswa);
            const att = attMap.get(`${p.id_siswa}::${p.paket_id}`);
            const vs = att ? vsMap.get(att.id) : undefined;
            const res = att ? resMap.get(att.id) : undefined;

            let statusLabel = 'BELUM MULAI';
            if (res?.status === 'DIBERHENTIKAN' || vs?.is_stopped || att?.status === 'STOPPED') {
              statusLabel = 'DIBERHENTIKAN';
            } else if (res?.status === 'SELESAI' || att?.status === 'SUBMITTED' || att?.status === 'TIMED_OUT') {
              statusLabel = 'SELESAI';
            } else if (att && att.status === 'IN_PROGRESS') {
              statusLabel = 'SEDANG UJIAN';
            }

            return {
              nis: st?.nis || '-',
              nama: st?.nama || p.id_siswa,
              kelas: st?.kelas || '-',
              paket_id: p.paket_id,
              mapel: `${p.mapel} (${roomMap.get(p.ruang_id)?.nama_ruang || p.ruang_id})`,
              statusLabel,
              hadir: statusLabel !== 'BELUM MULAI',
              violations: vs?.violation_count ?? 0,
            };
          })
          .sort(compareStudentsCanonically);

        const assignedProctors = Array.from(
          new Set(
            bundle.proctorAssignments
              .filter((a) => a.sesi_id === sesiFilter && groupSet.has(a.ruang_id))
              .map((a) => proctorMap.get(a.id_pengawas)?.nama || a.id_pengawas)
          )
        );

        const roomViolations = bundle.violationLogs.filter(
          (v) => v.sesi_id === sesiFilter && v.ruang_id && groupSet.has(v.ruang_id)
        );

        return {
          session,
          ruang_id: pid,
          nama_ruang: `${phys?.nama_ruang_fisik || pid} (${groupLabels.join(' + ')})`,
          proctorNames: assignedProctors,
          rows: physParticipants,
          hadirCount: physParticipants.filter((r) => r.hadir).length,
          selesaiCount: physParticipants.filter((r) => r.statusLabel === 'SELESAI').length,
          stoppedCount: physParticipants.filter((r) => r.statusLabel === 'DIBERHENTIKAN').length,
          violationTotal: summarizeRoomEvents(roomViolations).violations,
          eventText: describeRoomEvents(summarizeRoomEvents(roomViolations)),
        };
      });
    }

    const participantsInSession = bundle.participants.filter(
      (p) => p.sesi_id === sesiFilter && (ruangFilter === 'ALL' || p.ruang_id === ruangFilter)
    );

    const roomIds = Array.from(new Set(participantsInSession.map((p) => p.ruang_id))).sort((a, b) =>
      compareGroupRoomsNumerically(
        roomMap.get(a) ?? { ruang_id: a },
        roomMap.get(b) ?? { ruang_id: b }
      )
    );

    return roomIds.map((rid) => {
      const room = roomMap.get(rid);
      const roomParticipants = participantsInSession
        .filter((p) => p.ruang_id === rid)
        .map((p) => {
          const st = studentMap.get(p.id_siswa);
          const att = attMap.get(`${p.id_siswa}::${p.paket_id}`);
          const vs = att ? vsMap.get(att.id) : undefined;
          const res = att ? resMap.get(att.id) : undefined;

          let statusLabel = 'BELUM MULAI';
          if (res?.status === 'DIBERHENTIKAN' || vs?.is_stopped || att?.status === 'STOPPED') {
            statusLabel = 'DIBERHENTIKAN';
          } else if (res?.status === 'SELESAI' || att?.status === 'SUBMITTED' || att?.status === 'TIMED_OUT') {
            statusLabel = 'SELESAI';
          } else if (att && att.status === 'IN_PROGRESS') {
            statusLabel = 'SEDANG UJIAN';
          }

          return {
            nis: st?.nis || '-',
            nama: st?.nama || p.id_siswa,
            kelas: st?.kelas || '-',
            paket_id: p.paket_id,
            mapel: p.mapel,
            statusLabel,
            hadir: statusLabel !== 'BELUM MULAI',
            violations: vs?.violation_count ?? 0,
          };
        })
        .sort(compareStudentsCanonically);

      const assignedProctors = bundle.proctorAssignments
        .filter((a) => a.sesi_id === sesiFilter && a.ruang_id === rid)
        .map((a) => proctorMap.get(a.id_pengawas)?.nama || a.id_pengawas);

      const roomViolations = bundle.violationLogs.filter(
        (v) => v.sesi_id === sesiFilter && v.ruang_id === rid
      );

      return {
        session,
        ruang_id: rid,
        nama_ruang: room?.nama_ruang_fisik
          ? `${room.nama_ruang_fisik} — ${room.nama_ruang}`
          : room?.nama_ruang || rid,
        proctorNames: assignedProctors,
        rows: roomParticipants,
        hadirCount: roomParticipants.filter((r) => r.hadir).length,
        selesaiCount: roomParticipants.filter((r) => r.statusLabel === 'SELESAI').length,
        stoppedCount: roomParticipants.filter((r) => r.statusLabel === 'DIBERHENTIKAN').length,
        violationTotal: summarizeRoomEvents(roomViolations).violations,
        eventText: describeRoomEvents(summarizeRoomEvents(roomViolations)),
      };
    });
  }, [bundle, physicalRoomFilter, printRoomScope, ruangFilter, sesiFilter]);

  const studentCardPages = useMemo(
    () => chunkArray(studentCards, Number(cardsPerPage) || 6),
    [cardsPerPage, studentCards]
  );

  const proctorCardPages = useMemo(() => chunkArray(proctorCards, 8), [proctorCards]);

  const totalPageCount = (() => {
    if (docType === 'KARTU_PESERTA') return studentCardPages.length;
    if (docType === 'KARTU_PENGAWAS') return proctorCardPages.length;
    return roomExecutionPages.length;
  })();

  return (
    <div className="space-y-4">
      {feedbackError && (
        <div className="no-print">
          <AdminFeedbackBanner
            successMessage={null}
            errorInfo={feedbackError}
            onDismiss={() => setFeedbackError(null)}
          />
        </div>
      )}

      {/* Controls Card (Hidden cleanly on A4 Print) */}
      <Card className="no-print overflow-hidden">
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--border-subtle)] px-4 py-3.5 sm:px-5">
          <div className="flex items-center gap-2">
            <FileText className="h-4 w-4 text-[var(--brand-primary)]" aria-hidden="true" />
            <div>
              <h2 className="text-[15px] font-semibold text-[var(--fg-primary)]">
                Cetak Administrasi Resmi A4
              </h2>
              <p className="text-xs text-[var(--fg-muted)]">
                Tampilan siap cetak A4 standar dengan identitas sekolah resmi tanpa memaparkan kata sandi mentah.
              </p>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <Badge variant={totalPageCount > 0 ? 'success' : 'neutral'} dot>
              {totalPageCount} Halaman A4
            </Badge>
            <LiveRefreshButton loading={loading} onClick={() => void loadBundle()} />
            <Button
              type="button"
              variant="primary"
              disabled={totalPageCount === 0}
              onClick={() => window.print()}
            >
              <Printer className="h-4 w-4" aria-hidden="true" />
              <span>Cetak / Simpan PDF A4</span>
            </Button>
          </div>
        </div>

        <div className="grid grid-cols-1 gap-3 px-4 py-4 sm:grid-cols-12 sm:px-5">
          <div className="space-y-1 sm:col-span-4">
            <Label htmlFor={docTypeId}>Jenis Dokumen Resmi</Label>
            <Select
              id={docTypeId}
              value={docType}
              onChange={(e) => setDocType(e.target.value as DocType)}
            >
              <option value="KARTU_PESERTA">Kartu Peserta Asesmen (4/6/8 per A4)</option>
              <option value="KARTU_PENGAWAS">Kartu Pengawas Asesmen (8 per A4)</option>
              <option value="DAFTAR_HADIR">Daftar Hadir Peserta per Sesi &amp; Ruang</option>
              <option value="BERITA_ACARA">Berita Acara Pelaksanaan Asesmen</option>
            </Select>
          </div>

          {docType === 'KARTU_PESERTA' && (
            <>
              <div className="space-y-1 sm:col-span-2">
                <Label htmlFor={perPageId}>Kepadatan A4</Label>
                <Select
                  id={perPageId}
                  value={cardsPerPage}
                  onChange={(e) => setCardsPerPage(e.target.value as '4' | '6' | '8')}
                >
                  <option value="4">4 Kartu / A4</option>
                  <option value="6">6 Kartu / A4</option>
                  <option value="8">8 Kartu / A4</option>
                </Select>
              </div>
              <div className="space-y-1 sm:col-span-3">
                <Label htmlFor={kelasFilterId}>Filter Kelas</Label>
                <Select
                  id={kelasFilterId}
                  value={kelasFilter}
                  onChange={(e) => {
                    setKelasFilter(e.target.value);
                    setStudentFilter('ALL');
                  }}
                >
                  <option value="ALL">Semua Kelas ({distinctClasses.length})</option>
                  {distinctClasses.map((k) => (
                    <option key={k} value={k}>
                      {k}
                    </option>
                  ))}
                </Select>
              </div>
              <div className="space-y-1 sm:col-span-3">
                <Label htmlFor={studentFilterId}>Pilih Peserta</Label>
                <Select
                  id={studentFilterId}
                  value={studentFilter}
                  onChange={(e) => setStudentFilter(e.target.value)}
                >
                  <option value="ALL">Semua Peserta Terjadwal</option>
                  {(bundle?.students ?? [])
                    .filter((s) => kelasFilter === 'ALL' || s.kelas === kelasFilter)
                    .map((s) => (
                      <option key={s.id_siswa} value={s.id_siswa}>
                        {s.nama} ({s.kelas})
                      </option>
                    ))}
                </Select>
              </div>
            </>
          )}

          {docType === 'KARTU_PENGAWAS' && (
            <div className="space-y-1 sm:col-span-8">
              <Label htmlFor={proctorFilterId}>Pilih Pengawas Ruang</Label>
              <Select
                id={proctorFilterId}
                value={proctorFilter}
                onChange={(e) => setProctorFilter(e.target.value)}
              >
                <option value="ALL">Semua Pengawas Bertugas (8 Kartu / Halaman A4)</option>
                {(bundle?.proctors ?? []).map((p) => (
                  <option key={p.id_pengawas} value={p.id_pengawas}>
                    {p.nama} ({p.username})
                  </option>
                ))}
              </Select>
            </div>
          )}

          {(docType === 'DAFTAR_HADIR' || docType === 'BERITA_ACARA') && (
            <>
              <div className="space-y-1 sm:col-span-3">
                <Label htmlFor={sesiFilterId}>Pilih Sesi Ujian</Label>
                <Select
                  id={sesiFilterId}
                  value={sesiFilter}
                  onChange={(e) => setSesiFilter(e.target.value)}
                >
                  {(bundle?.sessions ?? []).map((s) => (
                    <option key={s.sesi_id} value={s.sesi_id}>
                      {s.nama_sesi} ({s.tanggal})
                    </option>
                  ))}
                </Select>
              </div>
              {(bundle?.physicalRooms?.length ?? 0) > 0 && (
                <div className="space-y-1 sm:col-span-2">
                  <Label>Cakupan Halaman</Label>
                  <Select
                    aria-label="Cakupan halaman cetak"
                    value={printRoomScope}
                    onChange={(e) => setPrintRoomScope(e.target.value as 'PHYSICAL' | 'GROUP')}
                  >
                    <option value="PHYSICAL">Per Ruang Fisik (A+B)</option>
                    <option value="GROUP">Per Kelompok (A/B)</option>
                  </Select>
                </div>
              )}
              <div className="space-y-1 sm:col-span-3">
                <Label htmlFor={ruangFilterId}>
                  {printRoomScope === 'PHYSICAL' && (bundle?.physicalRooms?.length ?? 0) > 0
                    ? 'Filter Ruang Fisik'
                    : 'Filter Kelompok'}
                </Label>
                {printRoomScope === 'PHYSICAL' && (bundle?.physicalRooms?.length ?? 0) > 0 ? (
                  <Select
                    id={ruangFilterId}
                    value={physicalRoomFilter}
                    onChange={(e) => setPhysicalRoomFilter(e.target.value)}
                  >
                    <option value="ALL">Semua Ruang Fisik (1 Halaman/Ruang)</option>
                    {(bundle?.physicalRooms ?? []).map((pr) => (
                      <option key={pr.physical_room_id} value={pr.physical_room_id}>
                        {pr.nama_ruang_fisik} ({pr.group_a_ruang_id}+{pr.group_b_ruang_id})
                      </option>
                    ))}
                  </Select>
                ) : (
                  <Select
                    id={ruangFilterId}
                    value={ruangFilter}
                    onChange={(e) => setRuangFilter(e.target.value)}
                  >
                    <option value="ALL">Semua Kelompok</option>
                    {(bundle?.rooms ?? []).map((r) => (
                      <option key={r.ruang_id} value={r.ruang_id}>
                        {r.nama_ruang_fisik ? `${r.nama_ruang_fisik} · ` : ''}{r.nama_ruang} ({r.ruang_id})
                      </option>
                    ))}
                  </Select>
                )}
              </div>
            </>
          )}

          {docType === 'BERITA_ACARA' && (
            <div className="space-y-1 sm:col-span-12">
              <Label htmlFor={notesInputId}>Catatan Tambahan / Kejadian Khusus pada Berita Acara</Label>
              <Input
                id={notesInputId}
                value={beritaCatatan}
                onChange={(e) => setBeritaCatatan(e.target.value)}
                placeholder="Isi catatan pelaksanaan ujian..."
              />
            </div>
          )}
        </div>
      </Card>

      {totalPageCount === 0 && !loading ? (
        <Alert variant="info" className="no-print" title="Belum ada jadwal peserta/pengawas yang sesuai untuk dicetak">
          <p className="text-xs text-[var(--fg-secondary)]">
            Pastikan peserta telah ditempatkan ke sesi/ruang pada menu Persiapan Ujian › Penugasan Pengawas &amp; Penempatan Peserta terlebih dahulu.
          </p>
        </Alert>
      ) : null}

      {/* On-Screen & Print A4 Stage */}
      {totalPageCount > 0 && (
        <div className="a4-preview-stage" data-testid="a4-print-preview">
          {docType === 'KARTU_PESERTA' &&
            studentCardPages.map((pageItems, pIdx) => (
              <section key={`sp-${pIdx}`} className="a4-page" aria-label={`Halaman A4 Kartu Peserta ${pIdx + 1}`}>
                <div className="a4-card-grid">
                  {pageItems.map((st) => (
                    <article key={st.id_siswa} className="a4-exam-card">
                      <div className="mb-1.5 flex items-center gap-2 border-b border-[#cbd5e1] pb-1.5">
                        <img
                          src="/icons/sman1mlati-logo-original.png"
                          alt="Logo SMA Negeri 1 Mlati"
                          className="h-8 w-auto shrink-0 object-contain"
                        />
                        <div className="min-w-0 flex-1 text-center">
                          <p className="text-[9px] font-semibold uppercase tracking-wide text-[#475569]">
                            {school.nama} {school.npsn !== '-' ? `· NPSN ${school.npsn}` : ''}
                          </p>
                          <h3 className="text-[11.5px] font-extrabold tracking-tight text-[#0f172a]">
                            KARTU PESERTA ASESMEN ({school.tahun})
                          </h3>
                          <p className="text-[8px] font-medium text-[#344D67]">
                            {CANONICAL_PRODUCTION_SITE_URL}
                          </p>
                        </div>
                      </div>

                      <dl className="mb-2 grid grid-cols-[22mm_1fr] gap-y-0.5 text-[10px]">
                        <dt className="font-bold">Nama</dt>
                        <dd>: {st.nama}</dd>
                        <dt className="font-bold">NIS / ID</dt>
                        <dd className="tabular-nums">: {st.nis || '-'} / {st.id_siswa}</dd>
                        <dt className="font-bold">Username</dt>
                        <dd className="font-mono">: {st.username}</dd>
                        <dt className="font-bold">Kelas</dt>
                        <dd>: {st.kelas}</dd>
                        <dt className="font-bold">Akses PIN</dt>
                        <dd>: {formatCredentialStatusLabel(st.credential_state)}</dd>
                      </dl>

                      <table className="a4-official-table">
                        <thead>
                          <tr>
                            <th style={{ width: '7%' }}>No</th>
                            <th style={{ width: '22%' }}>Tanggal</th>
                            <th style={{ width: '21%' }}>Waktu</th>
                            <th style={{ width: '13%' }}>Durasi</th>
                            <th style={{ width: '14%' }}>Ruang</th>
                            <th>Mapel</th>
                          </tr>
                        </thead>
                        <tbody>
                          {st.jadwal.map((j, idx) => (
                            <tr key={`${st.id_siswa}-${idx}`}>
                              <td className="text-center">{idx + 1}</td>
                              <td>{j.tanggal}</td>
                              <td className="tabular-nums">{j.waktu}</td>
                              <td>{j.durasi} mnt</td>
                              <td>{j.ruang}</td>
                              <td>{j.mapel}</td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </article>
                  ))}
                </div>
              </section>
            ))}

          {docType === 'KARTU_PENGAWAS' &&
            proctorCardPages.map((pageItems, pIdx) => (
              <section key={`gp-${pIdx}`} className="a4-page" aria-label={`Halaman A4 Kartu Pengawas ${pIdx + 1}`}>
                <div className="a4-card-grid">
                  {pageItems.map((pgw) => (
                    <article key={pgw.id_pengawas} className="a4-exam-card">
                      <div className="mb-1.5 flex items-center gap-2 border-b border-[#cbd5e1] pb-1.5">
                        <img
                          src="/icons/sman1mlati-logo-original.png"
                          alt="Logo SMA Negeri 1 Mlati"
                          className="h-8 w-auto shrink-0 object-contain"
                        />
                        <div className="min-w-0 flex-1 text-center">
                          <p className="text-[9px] font-semibold uppercase tracking-wide text-[#475569]">
                            {school.nama} · T.P. {school.tahun}
                          </p>
                          <h3 className="text-[11.5px] font-extrabold tracking-tight text-[#0f172a]">
                            KARTU PENGAWAS ASESMEN
                          </h3>
                          <p className="text-[8px] font-medium text-[#344D67]">
                            {CANONICAL_PRODUCTION_SITE_URL}
                          </p>
                        </div>
                      </div>

                      <dl className="mb-2 grid grid-cols-[24mm_1fr] gap-y-0.5 text-[10px]">
                        <dt className="font-bold">Pengawas</dt>
                        <dd>: {pgw.nama}</dd>
                        <dt className="font-bold">Kode / User</dt>
                        <dd className="font-mono">: {pgw.id_pengawas} / {pgw.username}</dd>
                        <dt className="font-bold">Akses PIN</dt>
                        <dd>: {formatCredentialStatusLabel(pgw.credential_state)}</dd>
                      </dl>

                      <table className="a4-official-table">
                        <thead>
                          <tr>
                            <th style={{ width: '9%' }}>No</th>
                            <th style={{ width: '24%' }}>Tanggal</th>
                            <th style={{ width: '25%' }}>Waktu</th>
                            <th style={{ width: '22%' }}>Sesi</th>
                            <th>Ruang</th>
                          </tr>
                        </thead>
                        <tbody>
                          {pgw.jadwal.map((j, idx) => (
                            <tr key={`${pgw.id_pengawas}-${idx}`}>
                              <td className="text-center">{idx + 1}</td>
                              <td>{j.tanggal}</td>
                              <td className="tabular-nums">{j.waktu}</td>
                              <td>{j.sesi}</td>
                              <td>{j.ruang}</td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </article>
                  ))}
                </div>
              </section>
            ))}

          {(docType === 'DAFTAR_HADIR' || docType === 'BERITA_ACARA') &&
            roomExecutionPages.map((pg) => (
              <section key={`${pg.session.sesi_id}-${pg.ruang_id}`} className="a4-page">
                {/* School Formal Header */}
                <header className="mb-4 border-b-2 border-[#0f172a] pb-2">
                  <div className="flex items-center gap-3">
                    <img
                      src="/icons/sman1mlati-logo-original.png"
                      alt="Logo SMA Negeri 1 Mlati"
                      className="h-12 w-auto shrink-0 object-contain"
                    />
                    <div className="min-w-0 flex-1 text-center">
                      <p className="text-sm font-bold uppercase tracking-wide">{school.nama}</p>
                      {school.alamat && <p className="text-[10px] text-[#334155]">{school.alamat}</p>}
                      <p className="text-[10px] text-[#475569]">
                        NPSN: {school.npsn} · Tahun Pelajaran {school.tahun} · Portal: {CANONICAL_PRODUCTION_SITE_URL}
                      </p>
                      <h3 className="mt-1.5 text-[14px] font-extrabold uppercase tracking-wide">
                        {docType === 'DAFTAR_HADIR'
                          ? 'DAFTAR HADIR PESERTA ASESMEN'
                          : 'BERITA ACARA PELAKSANAAN ASESMEN'}
                      </h3>
                    </div>
                  </div>
                </header>

                {/* Session & Room Metadata */}
                <div className="mb-3 grid grid-cols-2 gap-x-6 gap-y-1 text-[11px]">
                  <p>
                    <strong>Sesi Ujian:</strong> {pg.session.nama_sesi} ({pg.session.sesi_id})
                  </p>
                  <p>
                    <strong>Ruang:</strong> {pg.nama_ruang} ({pg.ruang_id})
                  </p>
                  <p>
                    <strong>Hari / Tanggal:</strong> {pg.session.tanggal}
                  </p>
                  <p>
                    <strong>Waktu &amp; Durasi:</strong> {String(pg.session.jam_mulai).slice(0, 5)}–
                    {String(pg.session.jam_selesai).slice(0, 5)} WIB ({pg.session.durasi_menit} menit)
                  </p>
                  <p className="col-span-2">
                    <strong>Pengawas Bertugas:</strong>{' '}
                    {pg.proctorNames.length > 0 ? pg.proctorNames.join(', ') : '-'}
                  </p>
                </div>

                {docType === 'BERITA_ACARA' && (
                  <div className="mb-3 space-y-2 rounded border border-[#334155] bg-[#f8fafc] p-2.5 text-[11px]">
                    <p>
                      Pada hari ini, tanggal <strong>{pg.session.tanggal}</strong>, bertempat di ruang{' '}
                      <strong>{pg.nama_ruang}</strong>, telah dilaksanakan asesmen berbasis komputer dengan rincian:
                    </p>
                    <div className="grid grid-cols-5 gap-2 text-center">
                      <div className="rounded border border-[#cbd5e1] bg-white p-1.5">
                        <p className="text-[9px] text-[#475569]">Terdaftar</p>
                        <p className="text-sm font-bold tabular-nums">{pg.rows.length}</p>
                      </div>
                      <div className="rounded border border-[#cbd5e1] bg-white p-1.5">
                        <p className="text-[9px] text-[#475569]">Hadir</p>
                        <p className="text-sm font-bold tabular-nums">{pg.hadirCount}</p>
                      </div>
                      <div className="rounded border border-[#cbd5e1] bg-white p-1.5">
                        <p className="text-[9px] text-[#475569]">Selesai</p>
                        <p className="text-sm font-bold tabular-nums">{pg.selesaiCount}</p>
                      </div>
                      <div className="rounded border border-[#cbd5e1] bg-white p-1.5">
                        <p className="text-[9px] text-[#475569]">Dihentikan</p>
                        <p className="text-sm font-bold tabular-nums">{pg.stoppedCount}</p>
                      </div>
                      <div className="rounded border border-[#cbd5e1] bg-white p-1.5">
                        <p className="text-[9px] text-[#475569]">Pelanggaran</p>
                        <p className="text-sm font-bold tabular-nums">{pg.violationTotal}</p>
                      </div>
                    </div>
                    <p>
                      <strong>Kejadian tercatat sistem:</strong> {pg.eventText}
                    </p>
                    <p>
                      <strong>Catatan Kejadian Khusus:</strong> {beritaCatatan || '-'}
                    </p>
                  </div>
                )}

                <table className="a4-official-table mb-5">
                  <thead>
                    <tr>
                      <th style={{ width: '6%' }}>No</th>
                      <th style={{ width: '14%' }}>NIS</th>
                      <th>Nama Peserta</th>
                      <th style={{ width: '11%' }}>Kelas</th>
                      <th style={{ width: '20%' }}>Mata Pelajaran</th>
                      <th style={{ width: '15%' }}>
                        {docType === 'DAFTAR_HADIR' ? 'Kehadiran' : 'Status Akhir'}
                      </th>
                      <th style={{ width: '16%' }}>
                        {docType === 'DAFTAR_HADIR' ? 'Tanda Tangan' : 'Pelanggaran'}
                      </th>
                    </tr>
                  </thead>
                  <tbody>
                    {pg.rows.map((r, idx) => (
                      <tr key={`${r.nis}-${r.paket_id}-${idx}`}>
                        <td className="text-center">{idx + 1}</td>
                        <td className="tabular-nums">{r.nis}</td>
                        <td>{r.nama}</td>
                        <td>{r.kelas}</td>
                        <td>{r.mapel}</td>
                        <td className="text-center">
                          {docType === 'DAFTAR_HADIR'
                            ? r.hadir
                              ? 'HADIR'
                              : 'BELUM MASUK'
                            : r.statusLabel}
                        </td>
                        <td className={docType === 'DAFTAR_HADIR' ? 'h-7' : 'text-center tabular-nums'}>
                          {docType === 'DAFTAR_HADIR' ? `${idx + 1}.` : formatViolationPolicyDisplay(r.violations).thresholdBadge}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>

                {/* Official Signature Footer */}
                <footer
                  className={
                    pg.proctorNames.length > 1
                      ? 'mt-6 grid grid-cols-4 gap-3 pt-2 text-[11px]'
                      : 'mt-6 grid grid-cols-3 gap-4 pt-2 text-[11px]'
                  }
                >
                  {pg.proctorNames.length > 1 ? (
                    <>
                      <div className="text-center">
                        <p>Pengawas Ruang 1,</p>
                        <div className="h-14" />
                        <p className="font-bold underline">{pg.proctorNames[0]}</p>
                        <p className="text-[10px] text-[#475569]">NIP / Kode Pengawas</p>
                      </div>
                      <div className="text-center">
                        <p>Pengawas Ruang 2,</p>
                        <div className="h-14" />
                        <p className="font-bold underline">{pg.proctorNames[1]}</p>
                        <p className="text-[10px] text-[#475569]">NIP / Kode Pengawas</p>
                      </div>
                    </>
                  ) : (
                    <div className="text-center">
                      <p>Pengawas Ruang,</p>
                      <div className="h-14" />
                      <p className="font-bold underline">{pg.proctorNames[0] || '........................'}</p>
                      <p className="text-[10px] text-[#475569]">NIP / Kode Pengawas</p>
                    </div>
                  )}
                  <div className="text-center">
                    <p>Waka Kurikulum / Panitia,</p>
                    <div className="h-14" />
                    <p className="font-bold underline">{school.waka}</p>
                    <p className="text-[10px] text-[#475569]">NIP. {school.nipWaka}</p>
                  </div>
                  <div className="text-center">
                    <p>Kepala Sekolah,</p>
                    <div className="h-14" />
                    <p className="font-bold underline">{school.kepala}</p>
                    <p className="text-[10px] text-[#475569]">NIP. {school.nipKepala}</p>
                  </div>
                </footer>
              </section>
            ))}
        </div>
      )}

      {!bundle && !loading && (
        <GuidedEmptyState
          title="Gagal memuat dokumen administrasi"
          explanation="Periksa koneksi jaringan Anda lalu muat ulang."
          actionLabel="Muat Ulang"
          onAction={() => void loadBundle()}
        />
      )}
    </div>
  );
};
