import { useEffect, useState } from 'react';
import { HumanReadableErrorAlert } from '@/components/patterns/HumanReadableErrorAlert';
import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import { Input, Label, Select } from '@/components/ui/input';
import { runWithStaffConfirmation } from '@/lib/acx/acxClient';
import { extractAdminErrorInfo } from '@/lib/adminApi';
import { fetchCurrentExamPeriod, type ActiveExamPeriodMeta } from '@/lib/periodScope';
import { createExamPeriodDuplicateRpc, previewExamPeriodDuplicateRpc, type PeriodDuplicateResult } from '@/lib/sl6/periodApi';

/**
 * SL6 F17 — duplicate an exam period as a DRAFT (Admin only). Always previews first; the confirmed run copies the
 * period configuration and DRAFT sessions with fresh entrance tokens. Participants, proctor assignments, attempts,
 * answers, results, packages and incidents are never copied, and the new period is never made current.
 */
export function PeriodDuplicateCard({ accessToken, source }: { accessToken: string; source?: ActiveExamPeriodMeta }) {
  const [sourceId, setSourceId] = useState<string | null>(null);
  const [sourceName, setSourceName] = useState('');
  const [newId, setNewId] = useState('');
  const [nama, setNama] = useState('');
  const [year, setYear] = useState('');
  const [semester, setSemester] = useState<'GANJIL' | 'GENAP' | 'LAINNYA'>('GENAP');
  const [examType, setExamType] = useState('');
  const [offset, setOffset] = useState('0');
  const [copySessions, setCopySessions] = useState(true);
  const [preview, setPreview] = useState<PeriodDuplicateResult | null>(null);
  const [done, setDone] = useState<PeriodDuplicateResult | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<{ title: string; hint: string } | null>(null);

  useEffect(() => {
    let alive = true;
    void (source ? Promise.resolve(source) : fetchCurrentExamPeriod(accessToken)).then((p) => {
      if (!alive || !p) return;
      setSourceId(p.period_id);
      setSourceName(p.nama_periode ?? p.period_id);
      setYear(p.academic_year ?? '');
      setExamType(p.exam_type ?? '');
    });
    return () => {
      alive = false;
    };
  }, [accessToken, source]);

  const args = () => ({
    sourcePeriodId: sourceId ?? '',
    newPeriodId: newId.trim(),
    namaPeriode: nama.trim(),
    academicYear: year.trim(),
    semester,
    examType: examType.trim(),
    dayOffset: Number.parseInt(offset, 10) || 0,
    copySessions,
  });
  const valid = Boolean(sourceId) && /^[A-Za-z0-9_-]{3,40}$/.test(newId.trim()) && nama.trim() && year.trim() && examType.trim();

  const runPreview = async () => {
    setBusy(true);
    setError(null);
    setDone(null);
    try {
      setPreview(await previewExamPeriodDuplicateRpc(accessToken, args()));
    } catch (err) {
      setError(extractAdminErrorInfo(err));
    } finally {
      setBusy(false);
    }
  };

  const runCreate = async () => {
    if (!preview) return;
    setBusy(true);
    setError(null);
    try {
      const out = await runWithStaffConfirmation(
        {
          kind: 'DUPLICATE',
          action: 'Duplikat periode ujian',
          target: `${sourceId} → ${newId.trim()}`,
          consequences: [
            `Periode ${newId.trim()} dibuat berstatus DRAFT dan tidak dijadikan periode aktif.`,
            `${preview.will_copy.sessions} sesi disalin sebagai DRAFT dengan kode masuk baru.`,
            'Peserta, penugasan pengawas, hasil, paket soal, dan riwayat tidak disalin.',
          ],
          confirmLabel: 'Buat Periode DRAFT',
        },
        () => createExamPeriodDuplicateRpc(accessToken, args())
      );
      if (out.ran && out.value) {
        setDone(out.value);
        setPreview(null);
      }
    } catch (err) {
      setError(extractAdminErrorInfo(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Card className="space-y-3 p-4" data-testid="period-duplicate">
      <div>
        <h3 className="text-sm font-semibold text-[var(--fg-primary)]">Duplikat Periode Ujian</h3>
        <p className="text-xs text-[var(--fg-secondary)]">
          Sumber: {sourceId ? `${sourceName} (${sourceId})` : 'periode aktif belum terbaca'}. Hasilnya berupa periode DRAFT untuk disiapkan ulang.
        </p>
      </div>
      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
        <div className="space-y-1">
          <Label htmlFor="sl6-period-id">ID periode baru</Label>
          <Input id="sl6-period-id" value={newId} onChange={(e) => { setNewId(e.target.value); setPreview(null); }} placeholder="ASAT-2027-GENAP" />
        </div>
        <div className="space-y-1">
          <Label htmlFor="sl6-period-name">Nama periode</Label>
          <Input id="sl6-period-name" value={nama} onChange={(e) => { setNama(e.target.value); setPreview(null); }} />
        </div>
        <div className="space-y-1">
          <Label htmlFor="sl6-period-year">Tahun ajaran</Label>
          <Input id="sl6-period-year" value={year} onChange={(e) => { setYear(e.target.value); setPreview(null); }} placeholder="2026/2027" />
        </div>
        <div className="space-y-1">
          <Label htmlFor="sl6-period-semester">Semester</Label>
          <Select id="sl6-period-semester" value={semester} onChange={(e) => { setSemester(e.target.value as typeof semester); setPreview(null); }}>
            <option value="GANJIL">Ganjil</option>
            <option value="GENAP">Genap</option>
            <option value="LAINNYA">Lainnya</option>
          </Select>
        </div>
        <div className="space-y-1">
          <Label htmlFor="sl6-period-type">Jenis ujian</Label>
          <Input id="sl6-period-type" value={examType} onChange={(e) => { setExamType(e.target.value); setPreview(null); }} />
        </div>
        <div className="space-y-1">
          <Label htmlFor="sl6-period-offset">Geser tanggal sesi (hari)</Label>
          <Input id="sl6-period-offset" type="number" inputMode="numeric" value={offset} onChange={(e) => { setOffset(e.target.value); setPreview(null); }} />
        </div>
      </div>
      <label className="flex items-center gap-2 text-xs">
        <input type="checkbox" checked={copySessions} onChange={(event) => { setCopySessions(event.target.checked); setPreview(null); }} />
        Salin jadwal sebagai sesi draf
      </label>
      {preview ? (
        <div className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-subtle)] p-3 text-xs" role="status">
          <p className="font-semibold text-[var(--fg-primary)]">Pratinjau (belum ada perubahan)</p>
          <p>Konfigurasi periode akan disalin. Jumlah sesi draf yang akan dibuat {preview.will_copy.sessions}.</p>
          <p>
            Tidak disalin: {preview.not_copied.participants} peserta, {preview.not_copied.proctor_assignments} penugasan pengawas,{' '}
            {preview.not_copied.attempts} pengerjaan, {preview.not_copied.results} hasil, {preview.not_copied.question_packages} paket soal.
          </p>
          {preview.session_id_conflicts > 0 ? <p className="text-[var(--status-danger)]">{preview.session_id_conflicts} ID sesi bentrok; gunakan ID periode lain.</p> : null}
        </div>
      ) : null}
      {done ? (
        <p className="text-xs text-[var(--status-success)]" role="status">
          Periode {done.new_period_id} (DRAFT) dibuat dengan {done.created_sessions.length} sesi. Periode aktif tidak berubah.
        </p>
      ) : null}
      {error ? <HumanReadableErrorAlert whatHappened={error.title} whatToDoNext={error.hint} /> : null}
      <div className="flex flex-wrap justify-end gap-2">
        <Button variant="outline" onClick={() => void runPreview()} disabled={!valid || busy}>
          Pratinjau
        </Button>
        <Button onClick={() => void runCreate()} disabled={!preview || busy || preview.session_id_conflicts > 0} loading={busy}>
          Buat Periode DRAFT
        </Button>
      </div>
    </Card>
  );
}
