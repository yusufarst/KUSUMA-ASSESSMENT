import { useEffect, useId, useMemo, useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import { PageHeaderWithContext } from '@/components/patterns/PageHeaderWithContext';
import { HumanReadableErrorAlert } from '@/components/patterns/HumanReadableErrorAlert';
import { LazyPeriodDuplicateCard } from '@/components/sl6/LazySl6';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import { Input, Label, Select } from '@/components/ui/input';
import { useAuth } from '@/features/auth/AuthContext';
import { runWithStaffConfirmation } from '@/lib/acx/acxClient';
import { createAdminExamPeriod, extractAdminErrorInfo, updateAdminExamPeriod } from '@/lib/adminApi';
import { callInsforgeRpc, decodeJwtSessionId, queryInsforgeRecordsWithCount } from '@/lib/insforge';
import type { ActiveExamPeriodMeta, AuthoritativeReadinessReport } from '@/lib/periodScope';
import { SelectedExamPreparation } from './SelectedExamPreparation';

type Exam = ActiveExamPeriodMeta & { updated_at: string; metadata?: { notes?: string } };
type View = 'list' | 'create' | 'detail';
type ExamForm = { code: string; name: string; year: string; semester: Exam['semester']; kind: string; start: string; end: string; notes: string };
const fields = 'period_id,nama_periode,academic_year,semester,exam_type,start_date,end_date,is_current,status,updated_at';
const pageSize = 20;
type PublicationCheck = {
  period_id: string;
  valid: boolean;
  issues: Array<{ section: string; code: string; affected: number; example: string | null }>;
};
const publicationIssues: Record<string, string> = {
  NO_PUBLISHED_SESSION: 'Jadwalkan dan aktifkan minimal satu sesi.',
  SESSION_CODE_MISSING: 'Lengkapi kode masuk sesi.',
  SESSION_WITHOUT_PLACEMENTS: 'Tempatkan peserta pada sesi.',
  PLACEMENT_PERIOD_UNVERIFIED: 'Periksa periode penempatan peserta.',
  ACCOUNT_UNAVAILABLE: 'Periksa akses akun peserta.',
  PACKAGE_NOT_READY: 'Aktifkan paket resmi dengan butir soal aktif.',
  TEACHER_SUBJECT_UNCOVERED: 'Tetapkan guru untuk mata pelajaran paket.',
  ROOM_OUTSIDE_EXAM: 'Gunakan ruang aktif yang sesuai dengan ujian.',
  OCCUPIED_ROOM_WITHOUT_PROCTOR: 'Tetapkan pengawas aktif untuk ruang yang digunakan.',
};
const readinessSections: Record<string, string> = {
  '/admin/pengaturan': 'academic',
  '/admin/bank-soal': 'packages',
  '/admin/paket-soal': 'packages',
  '/admin/peserta': 'participants',
  '/admin/ruang': 'rooms',
  '/admin/penugasan-pengawas': 'proctors',
};

function ExamEditor({ exam, accessToken, onSaved }: { exam?: Exam; accessToken: string; onSaved: (code: string) => void }) {
  const id = useId();
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<{ title: string; hint: string }>();
  const [form, setForm] = useState<ExamForm>(() => ({
    code: exam?.period_id ?? '', name: exam?.nama_periode ?? '', year: exam?.academic_year ?? '',
    semester: exam?.semester ?? 'GENAP', kind: exam?.exam_type ?? '', start: exam?.start_date ?? '',
    end: exam?.end_date ?? '', notes: exam?.metadata?.notes ?? '',
  }));
  function field(key: keyof ExamForm, value: string) {
    setForm((previous) => ({ ...previous, [key]: value }));
  }
  async function save() {
    if (saving) return;
    setError(undefined);
    const code = form.code.trim().toUpperCase();
    if (form.end < form.start || !/^[A-Z0-9._-]{3,64}$/.test(code)) {
      setError({ title: 'Periksa kode dan tanggal ujian', hint: 'Gunakan kode 3–64 karakter dan tanggal selesai pada atau sesudah tanggal mulai.' });
      return;
    }
    setSaving(true);
    const body = {
      period_id: code, nama_periode: form.name.trim(), academic_year: form.year.trim(), semester: form.semester,
      exam_type: form.kind.trim(), start_date: form.start, end_date: form.end, notes: form.notes.trim() || null,
      set_current: false,
    };
    try {
      const result = await runWithStaffConfirmation({
        kind: 'EDIT', action: exam ? 'Perbarui draf ujian' : 'Simpan draf ujian', target: form.name,
        consequences: ['Draf tersimpan tanpa mengganti periode berjalan.'],
      }, async () => exam
        ? updateAdminExamPeriod(accessToken, { ...body, status: 'DRAFT', expected_updated_at: exam.updated_at })
        : createAdminExamPeriod(accessToken, body));
      if (result.ran) onSaved(code);
    } catch (err) {
      setError(extractAdminErrorInfo(err));
    } finally {
      setSaving(false);
    }
  }
  return <Card className="p-4">
    {error && <HumanReadableErrorAlert whatHappened={error.title} whatToDoNext={error.hint} />}
    <form className="space-y-3" onSubmit={(event) => { event.preventDefault(); void save(); }}>
      <div className="grid gap-3 sm:grid-cols-2">
        {([
          ['code','Kode ujian','text',64], ['name','Nama ujian','text',180], ['year','Tahun pelajaran','text',30],
          ['kind','Jenis ujian','text',60], ['start','Tanggal mulai','date',undefined], ['end','Tanggal selesai','date',undefined],
        ] as const).map(([key,label,type,maxLength]) => <div className="space-y-1" key={key}>
          <Label htmlFor={id+key} requiredMark>{label}</Label>
          <Input id={id+key} type={type} maxLength={maxLength} required value={form[key]} disabled={key === 'code' && Boolean(exam)}
            placeholder={key === 'kind' ? 'SAS, STS, Ujian Sekolah' : undefined} onChange={(event) => field(key,event.target.value)} />
        </div>)}
        <div className="space-y-1"><Label htmlFor={id+'semester'}>Semester</Label>
          <Select id={id+'semester'} value={form.semester} onChange={(event) => field('semester',event.target.value)}>
            <option value="GANJIL">Ganjil</option><option value="GENAP">Genap</option><option value="LAINNYA">Lainnya</option>
          </Select>
        </div>
        <div className="space-y-1"><Label htmlFor={id+'notes'}>Catatan opsional</Label>
          <Input id={id+'notes'} value={form.notes} maxLength={600} onChange={(event) => field('notes',event.target.value)} />
        </div>
      </div>
      <Button type="submit" loading={saving}>Simpan Draf</Button>
    </form>
  </Card>;
}

export function AdminExamManagementPage({ view = 'list' }: { view?: View }) {
  const { session } = useAuth();
  const { periodId } = useParams();
  const accessToken = session?.role === 'ADMIN' ? session.accessToken ?? '' : '';
  if (!accessToken) return null;
  return <ExamManagementView key={JSON.stringify([session?.userId, decodeJwtSessionId(accessToken), view, periodId])}
    view={view} periodId={periodId} accessToken={accessToken} />;
}

function ExamManagementView({ view, periodId, accessToken }: { view: View; periodId?: string; accessToken: string }) {
  const navigate = useNavigate();
  const [searchInput, setSearchInput] = useState('');
  const [search, setSearch] = useState('');
  const [semester, setSemester] = useState('');
  const [status, setStatus] = useState('');
  const [year, setYear] = useState('');
  const [kind, setKind] = useState('');
  const [page, setPage] = useState(0);
  const [revision,setRevision] = useState(0);
  const [list, setList] = useState<{ rows: Exam[]; totalCount: number }>();
  const [report,setReport] = useState<AuthoritativeReadinessReport | null>();
  const [publication, setPublication] = useState<PublicationCheck>();
  const [error,setError] = useState<{ title: string; hint: string }>();
  const [editing,setEditing] = useState(false);
  const [duplicating,setDuplicating] = useState(false);
  const [changingStatus, setChangingStatus] = useState(false);
  const [message,setMessage] = useState('');
  const exam = view === 'detail' ? list?.rows[0] : undefined;
  const title = view === 'create' ? 'Buat Ujian' : view === 'detail' ? exam?.nama_periode ?? 'Informasi Ujian' : 'Daftar Ujian';

  useEffect(() => {
    const timeout = window.setTimeout(() => {
      setPage(0);
      setSearch(searchInput.trim().replace(/[^A-Za-z0-9._-]/g,''));
    }, 240);
    return () => window.clearTimeout(timeout);
  }, [searchInput]);

  const query = useMemo(() => {
    if (view === 'detail') return `exam_periods?select=${fields},metadata&period_id=eq.${encodeURIComponent(periodId ?? '')}&limit=1`;
    const filters = [`select=${fields}`, 'order=start_date.desc,period_id.asc', `limit=${pageSize}`, `offset=${page * pageSize}`];
    if (search) filters.push(`period_id=ilike.*${search}*`);
    if (semester) filters.push(`semester=eq.${semester}`);
    if (status) filters.push(`status=eq.${status}`);
    if (year) filters.push(`academic_year=eq.${encodeURIComponent(year.trim())}`);
    if (kind) filters.push(`exam_type=eq.${encodeURIComponent(kind.trim())}`);
    return 'exam_periods?' + filters.join('&');
  }, [view,periodId,page,search,semester,status,year,kind]);

  useEffect(() => {
    if (!accessToken || view === 'create') return;
    let cancelled = false;
    setList(undefined);
    setError(undefined);
    void queryInsforgeRecordsWithCount<Exam>(query, accessToken)
      .then((value) => { if (!cancelled) setList(value); })
      .catch((err) => { if (!cancelled) setError(extractAdminErrorInfo(err)); });
    return () => { cancelled = true; };
  }, [query,view,accessToken,revision]);

  useEffect(() => { document.title = title + ' | KUSUMA ASSESSMENT'; }, [title]);
  async function loadReadiness() {
    if (!exam) return;
    setError(undefined);
    setPublication(undefined);
    setReport(null);
    try {
      const scope = { p_period_id: exam.period_id };
      const [readiness, checks] = await Promise.all([
        callInsforgeRpc<AuthoritativeReadinessReport>('rpc_admin_exam_readiness', accessToken, scope),
        callInsforgeRpc<PublicationCheck>('rpc_admin_exam_publication_issues', accessToken, scope),
      ]);
      setReport(readiness);
      if (checks?.period_id === exam.period_id && Array.isArray(checks.issues)) setPublication(checks);
    } catch (err) {
      setReport(undefined);
      setError(extractAdminErrorInfo(err));
    }
  }
  const canPublish = Boolean(exam && publication?.period_id === exam.period_id && publication.valid &&
    report?.available && report.period?.period_id === exam.period_id && report.overall.is_fully_ready);
  async function changeStatus(status: 'AKTIF' | 'ARSIP') {
    if (!exam || exam.status === 'ARSIP' || changingStatus || (status === 'AKTIF' && (!canPublish || exam.is_current))) return;
    setChangingStatus(true);
    setError(undefined);
    const publish = status === 'AKTIF';
    try {
      const result = await runWithStaffConfirmation({
        kind: 'STATUS', action: publish ? 'Jadikan ujian berjalan' : 'Arsipkan ujian', target: exam.nama_periode,
        consequences: publish
          ? ['Pilihan ujian berjalan berubah setelah server memastikan tidak ada ujian yang perlu dilindungi.']
          : ['Ujian tetap tersedia di daftar arsip. Selesaikan seluruh sesi sebelum mengarsipkan ujian aktif.'],
      }, () => updateAdminExamPeriod(accessToken,{
        period_id: exam.period_id,nama_periode: exam.nama_periode,academic_year: exam.academic_year,semester: exam.semester,
        exam_type: exam.exam_type,start_date: exam.start_date,end_date: exam.end_date,notes: exam.metadata?.notes,
        status,set_current: publish,expected_updated_at: exam.updated_at,
      }));
      if (result.ran) {
        setMessage(publish ? 'Ujian menjadi ujian berjalan.' : 'Ujian diarsipkan.');
        invalidateReadiness();
        setRevision((n) => n + 1);
      }
    } catch (err) {
      setError(extractAdminErrorInfo(err));
    } finally { setChangingStatus(false); }
  }

  function invalidateReadiness() {
    setReport(undefined);
    setPublication(undefined);
  }
  const scopeQuery = '?ujian=' + encodeURIComponent(exam?.period_id ?? '');
  const setupLink = (section: string) => '/admin/ujian/' + encodeURIComponent(exam?.period_id ?? '') + '#persiapan-' + section;
  return <div className="space-y-4">
    <PageHeaderWithContext breadcrumb="Manajemen Ujian" roleLabel="Administrator Sekolah" title={title}
      whatCanIDoHere={view === 'create' ? 'Simpan informasi ujian sebagai draf.' : view === 'detail' ? 'Periksa informasi dan kesiapan ujian ini.' : 'Temukan ujian berjalan, draf, dan arsip.'}
      secondaryActions={view === 'list' ? <Link to="/admin/ujian/buat"><Button>Buat Ujian</Button></Link> : <Link to="/admin/ujian">Kembali ke Daftar Ujian</Link>} />
    {error && <HumanReadableErrorAlert whatHappened={error.title} whatToDoNext={error.hint} />}
    {message && <p role="status">{message}</p>}
    {view === 'create' && <ExamEditor accessToken={accessToken} onSaved={(code) => navigate('/admin/ujian/' + encodeURIComponent(code))} />}
    {view === 'list' && <Card className="space-y-3 p-4">
      <div className="grid gap-2 md:grid-cols-5">
        <Input aria-label="Cari kode ujian" placeholder="Kode ujian" value={searchInput} onChange={(e) => setSearchInput(e.target.value)} />
        <Input aria-label="Tahun pelajaran" placeholder="Tahun pelajaran" onBlur={(e) => { setYear(e.target.value); setPage(0); }} />
        <Input aria-label="Jenis ujian" placeholder="Jenis ujian" onBlur={(e) => { setKind(e.target.value); setPage(0); }} />
        <Select aria-label="Semester" value={semester} onChange={(e) => { setSemester(e.target.value); setPage(0); }}>
          <option value="">Semua semester</option><option value="GANJIL">Ganjil</option><option value="GENAP">Genap</option><option value="LAINNYA">Lainnya</option>
        </Select>
        <Select aria-label="Status ujian" value={status} onChange={(e) => { setStatus(e.target.value); setPage(0); }}>
          <option value="">Semua status</option><option value="DRAFT">Draf</option><option value="AKTIF">Aktif</option><option value="ARSIP">Arsip</option>
        </Select>
      </div>
      {!list && !error && <p role="status">Memuat daftar ujian…</p>}
      {list?.rows.length === 0 && <p>Belum ada ujian yang cocok dengan filter.</p>}
      <ul className="divide-y divide-[var(--border-subtle)]">
        {list?.rows.map((row) => <li key={row.period_id} className="flex flex-wrap items-center justify-between gap-2 py-3">
          <div><Link className="font-semibold underline-offset-2 hover:underline" to={'/admin/ujian/' + encodeURIComponent(row.period_id)}>{row.nama_periode}</Link>
          <p className="text-xs text-[var(--fg-secondary)]">{row.period_id} · {row.academic_year} · {row.semester} · {row.exam_type}</p></div>
          <Badge variant={row.status === 'AKTIF' ? 'success' : 'neutral'}>{row.is_current ? 'Periode berjalan' : row.status === 'DRAFT' ? 'Draf' : row.status === 'ARSIP' ? 'Diarsipkan' : 'Aktif'}</Badge>
        </li>)}
      </ul>
      <div className="flex items-center gap-2">
        <Button variant="outline" disabled={page===0 || !list} onClick={() => setPage((n) => n-1)}>Sebelumnya</Button>
        <Button variant="outline" disabled={!list || (page+1)*pageSize >= list.totalCount} onClick={() => setPage((n) => n+1)}>Berikutnya</Button>
        {list && <span className="text-sm">{list.totalCount} ujian</span>}
      </div>
    </Card>}
    {view === 'detail' && !list && !error && <p role="status">Memuat informasi ujian…</p>}
    {view === 'detail' && list && !exam && <p>Ujian ini tidak ditemukan.</p>}
    {exam && <Card className="space-y-3 p-4">
      <p className="text-sm">{exam.academic_year} · {exam.semester} · {exam.exam_type} · {exam.status}</p>
      <p className="text-sm">{exam.start_date ?? 'Tanggal mulai belum tercatat'} sampai {exam.end_date ?? 'tanggal selesai belum tercatat'}</p>
      {exam.metadata?.notes && <p className="text-sm">{exam.metadata.notes}</p>}
      <div className="flex flex-wrap gap-2">
        {exam.status === 'DRAFT' && !exam.is_current && <Button variant="outline" onClick={() => setEditing(!editing)}>{editing ? 'Tutup Formulir' : 'Lanjutkan Draf'}</Button>}
        <Button variant="outline" onClick={() => setDuplicating(!duplicating)}>{duplicating ? 'Tutup Duplikasi' : 'Duplikat sebagai Draf'}</Button>
        <Button variant="outline" onClick={() => void loadReadiness()} loading={report === null}>Periksa Kesiapan</Button>
        {!exam.is_current && exam.status !== 'ARSIP' && <Button disabled={!canPublish} loading={changingStatus} onClick={() => void changeStatus('AKTIF')}>Jadikan Ujian Berjalan</Button>}
        {exam.status !== 'ARSIP' && <Button variant="outline" onClick={() => void changeStatus('ARSIP')} loading={changingStatus}>{exam.status === 'DRAFT' ? 'Arsipkan Draf' : 'Arsipkan Ujian'}</Button>}
      </div>
      {editing && <ExamEditor key={exam.updated_at} exam={exam} accessToken={accessToken} onSaved={() => { setEditing(false); invalidateReadiness(); setRevision((n) => n+1); setMessage('Draf tersimpan.'); }} />}
      {duplicating && <LazyPeriodDuplicateCard accessToken={accessToken} source={exam} />}
      {report && <div aria-live="polite">
        <p className="font-semibold">{canPublish || (exam.is_current && publication?.valid && report.available && report.overall.is_fully_ready) ? 'Kesiapan terverifikasi' : report.available && publication ? 'Persiapan perlu dilengkapi' : 'Kesiapan belum terverifikasi'}</p>
        {publication && <ul className="list-disc pl-5 text-sm">{publication.issues.map((issue) => <li key={issue.code}>
          <Link className="underline" to={issue.section === 'SCHEDULE' ? '/admin/sesi' + scopeQuery : setupLink(issue.section.toLowerCase())}>
            {publicationIssues[issue.code] ?? issue.code} ({issue.affected})
          </Link>{issue.example && <> · {issue.example}</>}
        </li>)}</ul>}
        {report.available && <ul className="list-disc pl-5 text-sm">{report.issues.map((issue) => {
          const link = issue.issue_type === 'ACCOUNT_NOT_READY' ? '/admin/pengguna/siswa'
            : issue.route === '/admin/sesi' ? '/admin/sesi' + scopeQuery
            : setupLink(readinessSections[issue.route] ?? 'academic');
          return <li key={issue.issue_id}><Link className="underline" to={link}>{issue.message_id}</Link></li>;
        })}</ul>}
      </div>}
      <ul className="grid gap-2 sm:grid-cols-2">
        <li><Link className="text-sm underline" to={'/admin/sesi' + scopeQuery}>{exam.status === 'DRAFT' ? 'Jadwal ujian ini' : 'Jadwal dan penyelesaian sesi'}</Link></li>
        <li><Link className="text-sm underline" to={'/admin/monitoring' + scopeQuery}>Monitoring ujian ini</Link></li>
        {exam.status !== 'ARSIP' && <>
          <li><Link className="text-sm underline" to={'/admin/ruang' + scopeQuery}>Alokasi ruang</Link></li>
          <li><Link className="text-sm underline" to={'/admin/peserta' + scopeQuery}>Penempatan peserta</Link></li>
        </>}
        <li><Link className="text-sm underline" to={'/admin/dokumen' + scopeQuery}>Cetak dokumen ujian ini</Link></li>
        <li><Link className="text-sm underline" to={'/admin/hasil' + scopeQuery}>Hasil ujian</Link></li>
        <li><Link className="text-sm underline" to={'/admin/ekspor' + scopeQuery}>Ekspor hasil ujian ini</Link></li>
      </ul>
      {exam.status !== 'ARSIP' && <SelectedExamPreparation periodId={exam.period_id} accessToken={accessToken} onChanged={invalidateReadiness} />}
    </Card>}
  </div>;
}
