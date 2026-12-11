import { useEffect, useState, type FormEvent, type ReactNode } from 'react';
import { Link, useLocation } from 'react-router-dom';
import { HumanReadableErrorAlert } from '@/components/patterns/HumanReadableErrorAlert';
import { Button } from '@/components/ui/button';
import { Input, Select } from '@/components/ui/input';
import { runWithStaffConfirmation } from '@/lib/acx/acxClient';
import {
  createAdminPhysicalRoom, createOfficialProctorAssignment, extractAdminErrorInfo,
  listAdminProctors, listAdminStudents, placeSingleExamParticipant, saveAdminPackageMetadata,
} from '@/lib/adminApi';
import { callInsforgeRpc, fetchAllInsforgeRecords } from '@/lib/insforge';

type Package = {
  paket_id: string; nama_paket: string; mapel: string; status: 'AKTIF' | 'NONAKTIF' | 'DRAFT';
  deskripsi: string | null; durasi_menit: number; mode_default: 'OFFICIAL' | 'PRACTICE' | 'BOTH';
  show_score_after_submit: boolean;
};
type Option = { id: string; label: string };
type Setup = {
  sessions: Option[]; packages: Package[]; rooms: Option[];
  requirements: { requirement_key: string; sesi_id: string; rombel: string; subject_label: string; expected_student_count: number }[];
};

const formValue = (form: FormData, key: string) => String(form.get(key) ?? '').trim();

function SetupChoice({ name, label, options }: { name: string; label: string; options: Option[] }) {
  return <label className="grid gap-1 text-sm">{label}
    <Select name={name} required defaultValue=""><option value="">Pilih {label.toLowerCase()}</option>
      {options.map(({ id, label: text }) => <option key={id} value={id}>{text}</option>)}
    </Select>
  </label>;
}

function SetupSection({ section, title, children }: { section: string; title: string; children: ReactNode }) {
  return <section id={'persiapan-' + section} className="scroll-mt-20 space-y-2 border-t border-[var(--border-subtle)] pt-4">
    <h2 className="font-semibold">{title}</h2>
    {children}
  </section>;
}

export function SelectedExamPreparation({ periodId, accessToken, onChanged }: {
  periodId: string; accessToken: string; onChanged: () => void;
}) {
  const [open, setOpen] = useState(false);
  const [data, setData] = useState<Setup>();
  const [revision, setRevision] = useState(0);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<{ title: string; hint: string }>();
  const [message, setMessage] = useState('');
  const [students, setStudents] = useState<Option[]>([]);
  const [proctors, setProctors] = useState<Option[]>([]);
  const { hash } = useLocation();
  const selected = 'period_id=eq.' + encodeURIComponent(periodId);

  useEffect(() => {
    if (hash.startsWith('#persiapan-')) setOpen(true);
  }, [hash]);
  useEffect(() => {
    if (open && data && hash.startsWith('#persiapan-')) document.getElementById(hash.slice(1))?.scrollIntoView?.();
  }, [data, hash, open]);

  useEffect(() => {
    if (!open) return;
    let ignore = false;
    async function load() {
      const [sessions, packages, rooms, requirements] = await Promise.all([
        fetchAllInsforgeRecords<{ sesi_id: string; nama_sesi: string }>(
          'exam_sessions?select=sesi_id,nama_sesi&archived_at=is.null&status=in.(DRAFT,AKTIF)&order=sesi_id.asc&' + selected, accessToken, 100),
        fetchAllInsforgeRecords<Package>(
          'question_packages?select=paket_id,nama_paket,mapel,status,deskripsi,durasi_menit,mode_default,show_score_after_submit&archived_at=is.null&order=paket_id.asc&' + selected, accessToken, 100),
        fetchAllInsforgeRecords<{ ruang_id: string; nama_ruang: string }>(
          'rooms?select=ruang_id,nama_ruang&archived_at=is.null&status=eq.AKTIF&order=ruang_id.asc&' + selected, accessToken, 100),
        fetchAllInsforgeRecords<Setup['requirements'][number]>(
          'expected_exam_requirements?select=requirement_key,sesi_id,rombel,subject_label,expected_student_count&order=id.asc&' + selected, accessToken, 100),
      ]);
      if (!ignore) setData({ sessions: sessions.map((s) => ({ id: s.sesi_id, label: s.nama_sesi })),
        packages, rooms: rooms.map((r) => ({ id: r.ruang_id, label: r.nama_ruang })), requirements });
    }
    void load().catch((err) => { if (!ignore) setError(extractAdminErrorInfo(err)); });
    return () => { ignore = true; };
  }, [accessToken, open, revision, selected]);

  async function save(action: string, perform: () => Promise<unknown>) {
    if (busy) return;
    setBusy(true);
    setError(undefined);
    setMessage('');
    try {
      const result = await runWithStaffConfirmation({ kind: 'EDIT', action, target: periodId,
        consequences: ['Perubahan berlaku pada ujian yang dipilih.'] }, perform);
      if (result.ran) {
        onChanged();
        setRevision((n) => n + 1);
        setMessage('Perubahan tersimpan.');
      }
    } catch (err) {
      setError(extractAdminErrorInfo(err));
    } finally { setBusy(false); }
  }
  function submit(action: string, perform: (form: FormData) => Promise<unknown>) {
    return (event: FormEvent<HTMLFormElement>) => {
      event.preventDefault();
      const form = new FormData(event.currentTarget);
      void save(action, () => perform(form));
    };
  }
  async function searchAccounts(event: FormEvent<HTMLFormElement>, type: 'students' | 'proctors') {
    event.preventDefault();
    const search = formValue(new FormData(event.currentTarget), 'search');
    setError(undefined);
    try {
      if (type === 'students') {
        const results = await listAdminStudents(accessToken, { search, status: 'AKTIF' });
        setStudents(results.rows.map((s) => ({ id: s.id_siswa, label: s.nama + ' · ' + s.kelas })));
      } else {
        const rows = await listAdminProctors(accessToken, { search, status: 'AKTIF', capability: 'PENGAWAS' });
        setProctors(rows.map((s) => ({ id: s.id_pengawas, label: s.nama })));
      }
    } catch (err) { setError(extractAdminErrorInfo(err)); }
  }

  const packageOptions = data?.packages.map((p) => ({ id: p.paket_id, label: p.nama_paket })) ?? [];
  return <div className="space-y-3">
    <Button variant="outline" aria-expanded={open} onClick={() => setOpen(!open)}>{open ? 'Tutup Persiapan Ujian' : 'Buka Persiapan Ujian'}</Button>
    {error && <HumanReadableErrorAlert whatHappened={error.title} whatToDoNext={error.hint} />}
    {message && <p role="status">{message}</p>}
    {open && !data && !error && <p role="status">Memuat persiapan ujian…</p>}
    {open && data && <div className="grid gap-4">
      <SetupSection section="packages" title="Paket Soal">
        <form className="flex flex-wrap gap-2" onSubmit={submit('Buat paket ujian', (form) =>
          saveAdminPackageMetadata(accessToken, 'create', { period_id: periodId, paket_id: formValue(form,'code'),
            nama_paket: formValue(form,'name'), mapel: formValue(form,'subject'), durasi_menit: Number(formValue(form,'duration')),
            deskripsi: '', mode_default: 'OFFICIAL', status: 'DRAFT', show_score_after_submit: false }))}>
          <Input name="code" aria-label="Kode paket" placeholder="Kode paket" required />
          <Input name="name" aria-label="Nama paket" placeholder="Nama paket" required />
          <Input name="subject" aria-label="Mata pelajaran paket" placeholder="Mata pelajaran" required />
          <Input name="duration" aria-label="Durasi paket dalam menit" type="number" min="1" max="600" defaultValue="90" required />
          <Button type="submit" disabled={busy}>Buat Paket Draf</Button>
        </form>
        <ul className="space-y-2">{data.packages.map((pkg) => <li key={pkg.paket_id} className="flex flex-wrap items-center gap-2 text-sm">
          <Link className="underline" to={'/admin/bank-soal?ujian=' + encodeURIComponent(periodId) + '&paket=' + encodeURIComponent(pkg.paket_id)}>{pkg.nama_paket} · Bank Soal</Link>
          <span>{pkg.status}</span>
          {pkg.status !== 'AKTIF' && <Button variant="outline" disabled={busy} onClick={() => void save('Aktifkan paket', () =>
            saveAdminPackageMetadata(accessToken, 'edit', { ...pkg, deskripsi: pkg.deskripsi ?? '', period_id: periodId, status: 'AKTIF' }))}>Aktifkan Paket</Button>}
        </li>)}</ul>
      </SetupSection>
      <SetupSection section="academic" title="Persyaratan Akademik">
        <form className="grid gap-2 sm:grid-cols-2" onSubmit={submit('Tambahkan persyaratan akademik', (form) =>
          callInsforgeRpc('rpc_admin_add_exam_requirement', accessToken, { p_period_id: periodId, p_sesi_id: formValue(form,'session'),
            p_paket_id: formValue(form,'package'), p_grade: formValue(form,'grade'), p_rombel: formValue(form,'class') }))}>
          <SetupChoice name="session" label="Sesi" options={data.sessions} />
          <SetupChoice name="package" label="Paket" options={packageOptions} />
          <SetupChoice name="grade" label="Tingkat" options={['X','XI','XII'].map((s) => ({ id: s, label: s }))} />
          <label className="grid gap-1 text-sm">Nama rombel sesuai data siswa<Input name="class" required /></label>
          <Button type="submit" disabled={busy || !data.sessions.length || !packageOptions.length}>Tambahkan Rombel</Button>
        </form>
        <ul className="list-disc pl-5 text-sm">{data.requirements.map((r) => <li key={r.requirement_key}>{r.sesi_id} · {r.rombel} · {r.subject_label} · {r.expected_student_count} siswa</li>)}</ul>
        <Link className="text-sm underline" to="/admin/pengguna/guru-pengawas">Kelola guru dan cakupan mata pelajaran sekolah</Link>
      </SetupSection>
      <SetupSection section="rooms" title="Ruang Ujian">
        <form className="grid gap-2 sm:grid-cols-2" onSubmit={submit('Buat ruang ujian', (form) =>
          createAdminPhysicalRoom(accessToken, { period_id: periodId, physical_room_id: periodId + '-' + formValue(form,'code'),
            kode_ruang_fisik: formValue(form,'code'), nama_ruang_fisik: formValue(form,'name'),
            room_number: Number(formValue(form,'number')), kapasitas_fisik: Number(formValue(form,'capacity')), group_count: 1 }))}>
          <label className="grid gap-1 text-sm">Kode ruang<Input name="code" required /></label>
          <label className="grid gap-1 text-sm">Nama ruang<Input name="name" required /></label>
          <label className="grid gap-1 text-sm">Nomor ruang<Input name="number" type="number" min="1" required /></label>
          <label className="grid gap-1 text-sm">Kapasitas ruang<Input name="capacity" type="number" min="1" required /></label>
          <Button type="submit" disabled={busy}>Buat Ruang</Button>
        </form>
        <ul className="list-disc pl-5 text-sm">{data.rooms.map((room) => <li key={room.id}>{room.label}</li>)}</ul>
      </SetupSection>
      <SetupSection section="participants" title="Penempatan Peserta">
        <form className="flex gap-2" onSubmit={(event) => void searchAccounts(event,'students')}>
          <Input aria-label="Cari siswa aktif" placeholder="Nama, NIS atau rombel" name="search" required />
          <Button type="submit" variant="outline">Cari Siswa</Button>
        </form>
        <form className="grid gap-2 sm:grid-cols-2" onSubmit={submit('Tempatkan peserta', (form) =>
          placeSingleExamParticipant(accessToken, { period_id: periodId, sesi_id: formValue(form,'session'),
            paket_id: formValue(form,'package'), ruang_id: formValue(form,'room'), id_siswa: formValue(form,'student') }))}>
          <SetupChoice name="student" label="Siswa" options={students} />
          <SetupChoice name="session" label="Sesi" options={data.sessions} />
          <SetupChoice name="package" label="Paket aktif" options={data.packages.filter((p) => p.status === 'AKTIF').map((p) => ({ id: p.paket_id, label: p.nama_paket }))} />
          <SetupChoice name="room" label="Ruang" options={data.rooms} />
          <Button type="submit" disabled={busy || !students.length}>Tempatkan Peserta</Button>
        </form>
      </SetupSection>
      <SetupSection section="proctors" title="Penugasan Pengawas">
        <form className="flex gap-2" onSubmit={(event) => void searchAccounts(event,'proctors')}>
          <Input aria-label="Cari pengawas aktif" placeholder="Nama atau kode pengawas" name="search" required />
          <Button type="submit" variant="outline">Cari Pengawas</Button>
        </form>
        <form className="grid gap-2 sm:grid-cols-2" onSubmit={submit('Tugaskan pengawas', (form) =>
          createOfficialProctorAssignment(accessToken, { period_id: periodId, sesi_id: formValue(form,'session'),
            ruang_id: formValue(form,'room'), id_pengawas: formValue(form,'proctor') }))}>
          <SetupChoice name="proctor" label="Pengawas" options={proctors} />
          <SetupChoice name="session" label="Sesi" options={data.sessions} />
          <SetupChoice name="room" label="Ruang" options={data.rooms} />
          <Button type="submit" disabled={busy || !proctors.length}>Tugaskan Pengawas</Button>
        </form>
      </SetupSection>
    </div>}
  </div>;
}
