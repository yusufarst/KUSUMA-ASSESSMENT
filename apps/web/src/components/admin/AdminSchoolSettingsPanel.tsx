import React, { useCallback, useEffect, useId, useState } from 'react';
import { LazyPeriodDuplicateCard as PeriodDuplicateCard } from '@/components/sl6/LazySl6';
import { confirmedStaffHandler } from '@/lib/acx/acxClient';
import { CalendarRange, Lock, Plus, Save, Settings } from 'lucide-react';
import {
  AdminFeedbackBanner,
  LiveRefreshButton,
} from '@/components/admin/AdminSharedHelpers';
import { Alert } from '@/components/ui/alert';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import { NativeDialog } from '@/components/ui/dialog';
import { Input, Label, Select } from '@/components/ui/input';
import {
  ALLOWED_SCHOOL_SETTING_KEYS,
  createAdminExamPeriod,
  extractAdminErrorInfo,
  fetchAdminSchoolSettings,
  saveAdminSchoolSettings,
  updateAdminExamPeriod,
  type AllowedSchoolSettingKey,
} from '@/lib/adminApi';
import { fetchAllExamPeriods, type ActiveExamPeriodMeta } from '@/lib/periodScope';

interface AdminSchoolSettingsPanelProps {
  accessToken: string;
}

const SETTING_FIELD_META: Array<{
  key: AllowedSchoolSettingKey;
  label: string;
  placeholder: string;
  required?: boolean;
  fullWidth?: boolean;
}> = [
  {
    key: 'nama_sekolah',
    label: 'Nama Sekolah',
    placeholder: 'SMA NEGERI 1 MLATI',
    required: true,
  },
  {
    key: 'npsn',
    label: 'NPSN',
    placeholder: '20301140',
  },
  {
    key: 'tahun',
    label: 'Tahun Pelajaran',
    placeholder: '2026/2027',
    required: true,
  },
  {
    key: 'alamat',
    label: 'Alamat Lengkap Sekolah',
    placeholder: 'Cebongan, Tlogoadi, Mlati, Sleman',
    fullWidth: true,
  },
  {
    key: 'kepala',
    label: 'Nama Kepala Sekolah',
    placeholder: 'Eko Yuliyanto, S.Pd., M.Pd.',
  },
  {
    key: 'nip_kepala',
    label: 'NIP Kepala Sekolah',
    placeholder: '197507312005011007',
  },
  {
    key: 'waka',
    label: 'Nama Waka Kurikulum / Ketua Panitia',
    placeholder: 'Suryanto, S.Pd.',
  },
  {
    key: 'nip_waka',
    label: 'NIP Waka Kurikulum / Ketua Panitia',
    placeholder: '197512112006041014',
  },
  {
    key: 'school_motto',
    label: 'Semboyan / Motto Resmi Sekolah',
    placeholder: 'Berakhlak Mulia, Unggul dalam Prestasi, dan Berdaya Juang Tinggi',
    fullWidth: true,
  },
  {
    key: 'exam_checkin_lead_minutes',
    label: 'Waktu Check-In Persiapan (Menit Sebelum Mulai)',
    placeholder: '15',
  },
  {
    key: 'min_proctors_per_physical_room',
    label: 'Minimal Pengawas per Ruang Fisik',
    placeholder: '1',
  },
];

const OPERATIONAL_POLICY_FIELDS: ReadonlyArray<{
  key:
    | 'allow_teacher_results_during_active_period'
    | 'allow_student_self_print_exam_card'
    | 'school_announcements_enabled';
  label: string;
  trueLabel: string;
  falseLabel: string;
}> = [
  {
    key: 'allow_teacher_results_during_active_period',
    label: 'Akses Hasil & Analisis oleh Guru saat Ujian Berjalan',
    trueLabel: 'Diizinkan (true)',
    falseLabel: 'Tunda Hingga Ujian Berakhir (false)',
  },
  {
    key: 'allow_student_self_print_exam_card',
    label: 'Cetak Kartu Ujian Mandiri di Beranda Siswa',
    trueLabel: 'Diizinkan (true)',
    falseLabel: 'Hanya Dicetak Admin (false)',
  },
  {
    key: 'school_announcements_enabled',
    label: 'Tayangan Pengumuman Resmi Sekolah di Dasbor Non-Ujian',
    trueLabel: 'Aktif (true)',
    falseLabel: 'Nonaktif Sementara (false)',
  },
];

export const AdminSchoolSettingsPanel: React.FC<AdminSchoolSettingsPanelProps> = ({ accessToken }) => {
  const [values, setValues] = useState<Record<string, string>>({});
  const [periods, setPeriods] = useState<ActiveExamPeriodMeta[]>([]);
  const [periodModalOpen, setPeriodModalOpen] = useState(false);
  const [pId, setPId] = useState('');
  const [pNama, setPNama] = useState('');
  const [pYear, setPYear] = useState('2026/2027');
  const [pSemester, setPSemester] = useState('GANJIL');
  const [pType, setPType] = useState('ASAS');
  const [pStart, setPStart] = useState('2026-11-26');
  const [pEnd, setPEnd] = useState('2026-12-04');
  const [pSetCurrent, setPSetCurrent] = useState(false);
  const [lastUpdated, setLastUpdated] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [feedbackSuccess, setFeedbackSuccess] = useState<string | null>(null);
  const [feedbackError, setFeedbackError] = useState<{ title: string; hint: string } | null>(null);
  const baseId = useId();

  const loadSettings = useCallback(async () => {
    setLoading(true);
    try {
      const [rows, periodRows] = await Promise.all([
        fetchAdminSchoolSettings(accessToken),
        fetchAllExamPeriods(accessToken),
      ]);
      const next: Record<string, string> = {};
      let latestIso = '';
      for (const k of ALLOWED_SCHOOL_SETTING_KEYS) {
        next[k] = '';
      }
      for (const r of rows) {
        next[r.key] = r.value;
        if (r.updated_at && r.updated_at > latestIso) latestIso = r.updated_at;
      }
      setValues(next);
      setPeriods(periodRows);
      setLastUpdated(latestIso || null);
    } catch (err) {
      setFeedbackError(extractAdminErrorInfo(err));
    } finally {
      setLoading(false);
    }
  }, [accessToken]);

  useEffect(() => {
    void loadSettings();
  }, [loadSettings]);

  const handleSave = async (e: React.FormEvent) => {
    e.preventDefault();
    if (saving) return;
    setSaving(true);
    setFeedbackError(null);
    setFeedbackSuccess(null);
    try {
      const entries = ALLOWED_SCHOOL_SETTING_KEYS.map((key) => ({
        key,
        value: values[key] ?? '',
      }));
      await saveAdminSchoolSettings(
        accessToken,
        entries,
        lastUpdated ? { expectedUpdatedAt: lastUpdated } : undefined
      );
      setFeedbackSuccess('Pengaturan identitas sekolah berhasil disimpan.');
      await loadSettings();
    } catch (err) {
      setFeedbackError(extractAdminErrorInfo(err));
    } finally {
      setSaving(false);
    }
  };

  const handleCreatePeriod = async (e: React.FormEvent) => {
    e.preventDefault();
    if (saving) return;
    setSaving(true);
    setFeedbackError(null);
    try {
      await createAdminExamPeriod(accessToken, {
        period_id: pId.trim().toUpperCase(),
        nama_periode: pNama.trim(),
        academic_year: pYear.trim(),
        semester: pSemester,
        exam_type: pType.trim(),
        start_date: pStart,
        end_date: pEnd,
        set_current: pSetCurrent,
      });
      setFeedbackSuccess(`Periode ujian "${pNama.trim()}" berhasil dibuat.`);
      setPeriodModalOpen(false);
      await loadSettings();
    } catch (err) {
      setFeedbackError(extractAdminErrorInfo(err));
    } finally {
      setSaving(false);
    }
  };

  const handleUpdatePeriodAction = async (
    period: ActiveExamPeriodMeta,
    patch: { status?: 'DRAFT' | 'AKTIF' | 'ARSIP'; set_current?: boolean },
    successLabel: string
  ) => {
    if (saving) return;
    setSaving(true);
    setFeedbackError(null);
    try {
      await updateAdminExamPeriod(accessToken, {
        period_id: period.period_id,
        status: patch.status ?? null,
        set_current: patch.set_current,
      });
      setFeedbackSuccess(successLabel);
      await loadSettings();
    } catch (err) {
      setFeedbackError(extractAdminErrorInfo(err));
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="space-y-4">
      <AdminFeedbackBanner
        successMessage={feedbackSuccess}
        errorInfo={feedbackError}
        onDismiss={() => {
          setFeedbackSuccess(null);
          setFeedbackError(null);
        }}
      />

      <Card className="p-4 sm:p-5">
        <div className="mb-4 flex flex-wrap items-center justify-between gap-2 border-b border-[var(--border-subtle)] pb-3">
          <div className="flex items-center gap-2">
            <Settings className="h-4 w-4 text-[var(--brand-primary)]" aria-hidden="true" />
            <div>
              <h2 className="text-[15px] font-semibold text-[var(--fg-primary)]">
                Pengaturan Identitas Sekolah &amp; Penanda Tangan Resmi
              </h2>
              {lastUpdated && (
                <p className="text-[11px] text-[var(--fg-muted)]">
                  Pembaruan terakhir: {new Date(lastUpdated).toLocaleString('id-ID')}
                </p>
              )}
            </div>
          </div>
          <LiveRefreshButton loading={loading} onClick={() => void loadSettings()} label="Muat Ulang" />
        </div>

        <form onSubmit={confirmedStaffHandler({ kind: 'EDIT', action: 'Simpan identitas dan pengaturan sekolah', target: 'Kop resmi dokumen cetak', consequences: ['Identitas ini dipakai pada kop Kartu Peserta, Daftar Hadir, dan Berita Acara yang dicetak berikutnya.', 'Dokumen yang sudah dicetak tidak berubah.', 'Tindakan dicatat di log audit atas nama Anda.'] }, handleSave)} className="space-y-4">
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            {SETTING_FIELD_META.map((field) => (
              <div key={field.key} className={field.fullWidth ? 'space-y-1 sm:col-span-2' : 'space-y-1'}>
                <Label htmlFor={`${baseId}-${field.key}`} requiredMark={field.required}>
                  {field.label}
                </Label>
                <Input
                  id={`${baseId}-${field.key}`}
                  required={field.required}
                  disabled={loading || saving}
                  placeholder={field.placeholder}
                  value={values[field.key] ?? ''}
                  onChange={(e) =>
                    setValues((prev) => ({
                      ...prev,
                      [field.key]: e.target.value,
                    }))
                  }
                />
              </div>
            ))}

            {OPERATIONAL_POLICY_FIELDS.map((policy) => {
              const rawVal = (values[policy.key] ?? 'true').trim().toLowerCase();
              const normalized = rawVal === 'false' || rawVal === '0' || rawVal === 'nonaktif' ? 'false' : 'true';
              return (
                <div key={policy.key} className="space-y-1">
                  <Label htmlFor={`${baseId}-${policy.key}`}>{policy.label}</Label>
                  <Select
                    id={`${baseId}-${policy.key}`}
                    disabled={loading || saving}
                    value={normalized}
                    onChange={(e) =>
                      setValues((prev) => ({
                        ...prev,
                        [policy.key]: e.target.value,
                      }))
                    }
                  >
                    <option value="true">{policy.trueLabel}</option>
                    <option value="false">{policy.falseLabel}</option>
                  </Select>
                </div>
              );
            })}

            <div className="space-y-1">
              <Label htmlFor={`${baseId}-default_kkm_threshold`}>
                Batas Default Ketuntasan Belajar (KKM / KKTP 0–100)
              </Label>
              <Input
                id={`${baseId}-default_kkm_threshold`}
                type="number"
                min={0}
                max={100}
                step={1}
                disabled={loading || saving}
                placeholder="75"
                value={values.default_kkm_threshold || '75'}
                onChange={(e) =>
                  setValues((prev) => ({
                    ...prev,
                    default_kkm_threshold: e.target.value,
                  }))
                }
              />
            </div>
          </div>

          <Alert variant="info">
            <div className="flex items-start gap-2 text-xs text-[var(--fg-secondary)]">
              <Lock className="mt-0.5 h-3.5 w-3.5 shrink-0 text-[var(--status-info)]" aria-hidden="true" />
              <span>
                Identitas sekolah ini otomatis dipakai sebagai kop resmi Kartu Peserta, Daftar Hadir, dan
                Berita Acara Ujian.
              </span>
            </div>
          </Alert>

          <div className="flex justify-end">
            <Button type="submit" variant="primary" loading={saving || loading}>
              <Save className="h-4 w-4" aria-hidden="true" />
              <span>Simpan Pengaturan Sekolah</span>
            </Button>
          </div>
        </form>
      </Card>

      {periods.length > 0 && (
        <Card className="p-4 sm:p-5">
          <div className="mb-3 flex flex-wrap items-center justify-between gap-2 border-b border-[var(--border-subtle)] pb-3">
            <div className="flex items-center gap-2">
              <CalendarRange className="h-4 w-4 text-[var(--brand-primary)]" aria-hidden="true" />
              <div>
                <h2 className="text-[15px] font-semibold text-[var(--fg-primary)]">
                  Manajemen Siklus Periode Ujian ({periods.length})
                </h2>
                <p className="text-[11px] text-[var(--fg-muted)]">
                  Buat periode baru, tentukan periode aktif berjalan, atau arsipkan periode yang sudah selesai.
                </p>
              </div>
            </div>
            <Button
              type="button"
              size="xs"
              variant="outline"
              onClick={() => {
                setPId('');
                setPNama('');
                setPSetCurrent(false);
                setPeriodModalOpen(true);
              }}
            >
              <Plus className="h-3.5 w-3.5" aria-hidden="true" />
              <span>Buat Periode Baru</span>
            </Button>
          </div>
          <div className="divide-y divide-[var(--border-subtle)]">
            {periods.map((p) => (
              <div key={p.period_id} className="flex flex-wrap items-center justify-between gap-2 py-2.5 text-xs">
                <div className="min-w-0 space-y-0.5">
                  <div className="flex flex-wrap items-center gap-1.5">
                    <span className="font-semibold text-[var(--fg-primary)]">{p.nama_periode}</span>
                    <span className="font-mono text-[11px] text-[var(--fg-muted)]">({p.period_id})</span>
                    {p.is_current && <Badge variant="brand">Periode Aktif Sekarang</Badge>}
                    <Badge variant={p.status === 'AKTIF' ? 'success' : p.status === 'DRAFT' ? 'warning' : 'neutral'}>
                      {p.status}
                    </Badge>
                  </div>
                  <p className="text-[11px] text-[var(--fg-muted)]">
                    T.P. {p.academic_year} · {p.semester} · {p.exam_type} · {p.start_date} s.d. {p.end_date}
                  </p>
                </div>
                <div className="flex flex-wrap items-center gap-1.5">
                  {!p.is_current && p.status !== 'ARSIP' && (
                    <Button
                      type="button"
                      size="xs"
                      variant="outline"
                      disabled={saving}
                      onClick={confirmedStaffHandler(
                        { kind: 'STATUS', action: 'Jadikan periode ujian aktif berjalan', target: p.period_id },
                        () =>
                          handleUpdatePeriodAction(
                            p,
                            { status: 'AKTIF', set_current: true },
                            `Periode "${p.nama_periode}" diaktifkan sebagai periode berjalan.`
                          )
                      )}
                    >
                      Aktifkan Periode
                    </Button>
                  )}
                  {!p.is_current && p.status !== 'ARSIP' && (
                    <Button
                      type="button"
                      size="xs"
                      variant="ghost"
                      disabled={saving}
                      onClick={confirmedStaffHandler(
                        { kind: 'STATUS', action: 'Arsipkan periode ujian', target: p.period_id },
                        () =>
                          handleUpdatePeriodAction(
                            p,
                            { status: 'ARSIP', set_current: false },
                            `Periode "${p.nama_periode}" diarsipkan.`
                          )
                      )}
                    >
                      Arsipkan
                    </Button>
                  )}
                </div>
              </div>
            ))}
          </div>
        </Card>
      )}

      <PeriodDuplicateCard accessToken={accessToken} />

      <NativeDialog
        open={periodModalOpen}
        onOpenChange={setPeriodModalOpen}
        title="Buat Periode Ujian Baru"
        description="Tambahkan periode asesmen baru secara dinamis (UTS/PTS/ASAS/US) tanpa mengubah riwayat periode lain."
      >
        <form
          onSubmit={confirmedStaffHandler({ kind: 'EDIT', action: 'Buat periode ujian baru', target: pId.trim() || 'Periode baru' }, handleCreatePeriod)}
          className="space-y-3"
        >
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <div className="space-y-1">
              <Label htmlFor={`${baseId}-new-pid`} requiredMark>Kode Periode</Label>
              <Input id={`${baseId}-new-pid`} required placeholder="Contoh: PSAT-2027-GENAP" value={pId} onChange={(e) => setPId(e.target.value)} />
            </div>
            <div className="space-y-1">
              <Label htmlFor={`${baseId}-new-ptype`} requiredMark>Jenis Asesmen</Label>
              <Input id={`${baseId}-new-ptype`} required placeholder="ASAS / PSAT / PTS" value={pType} onChange={(e) => setPType(e.target.value)} />
            </div>
          </div>
          <div className="space-y-1">
            <Label htmlFor={`${baseId}-new-pnama`} requiredMark>Nama Periode</Label>
            <Input id={`${baseId}-new-pnama`} required placeholder="Penilaian Sumatif Akhir Tahun 2026/2027" value={pNama} onChange={(e) => setPNama(e.target.value)} />
          </div>
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <div className="space-y-1">
              <Label htmlFor={`${baseId}-new-pyear`} requiredMark>Tahun Pelajaran</Label>
              <Input id={`${baseId}-new-pyear`} required value={pYear} onChange={(e) => setPYear(e.target.value)} />
            </div>
            <div className="space-y-1">
              <Label htmlFor={`${baseId}-new-psem`} requiredMark>Semester</Label>
              <Select id={`${baseId}-new-psem`} value={pSemester} onChange={(e) => setPSemester(e.target.value)}>
                <option value="GANJIL">GANJIL</option>
                <option value="GENAP">GENAP</option>
                <option value="LAINNYA">LAINNYA</option>
              </Select>
            </div>
          </div>
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <div className="space-y-1">
              <Label htmlFor={`${baseId}-new-pstart`} requiredMark>Tanggal Mulai</Label>
              <Input id={`${baseId}-new-pstart`} type="date" required value={pStart} onChange={(e) => setPStart(e.target.value)} />
            </div>
            <div className="space-y-1">
              <Label htmlFor={`${baseId}-new-pend`} requiredMark>Tanggal Selesai</Label>
              <Input id={`${baseId}-new-pend`} type="date" required value={pEnd} onChange={(e) => setPEnd(e.target.value)} />
            </div>
          </div>
          <label className="flex items-center gap-2 text-xs text-[var(--fg-secondary)]">
            <input type="checkbox" checked={pSetCurrent} onChange={(e) => setPSetCurrent(e.target.checked)} />
            <span>Jadikan sebagai periode aktif berjalan sekarang.</span>
          </label>
          <div className="flex justify-end gap-2 pt-2">
            <Button type="button" variant="outline" onClick={() => setPeriodModalOpen(false)}>Batal</Button>
            <Button type="submit" variant="primary" loading={saving}>Simpan Periode</Button>
          </div>
        </form>
      </NativeDialog>
    </div>
  );
};
