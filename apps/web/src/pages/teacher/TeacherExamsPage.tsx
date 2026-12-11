import { useEffect, useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { RoleShell } from '@/components/layout/RoleShell';
import { PageHeaderWithContext } from '@/components/patterns/PageHeaderWithContext';
import { Card } from '@/components/ui/card';
import { useAuth } from '@/features/auth/AuthContext';
import { extractAdminErrorInfo } from '@/lib/adminApi';
import { callInsforgeRpc } from '@/lib/insforge';

type ExamRow = { period_id: string; nama_periode: string; academic_year: string; semester: string; status: string; package_count: number };
type PackageRow = { paket_id: string; nama_paket: string; mapel: string; grade: string | null; status: string; active_questions: number };
type Catalog = { rows: (ExamRow | PackageRow)[]; has_more: boolean };

export function TeacherExamsPage() {
  const { session } = useAuth();
  const [params] = useSearchParams();
  const period = params.get('ujian');
  const page = Math.max(1, Math.min(2501, Number.parseInt(params.get('hal') ?? '1', 10) || 1));
  const offset = (page - 1) * 20;
  const token = session?.role === 'GURU' ? session.accessToken : null;
  const invalid = period !== null && !/^[A-Z0-9._-]{3,64}$/.test(period);
  const [result, setResult] = useState<{ period: string | null; offset: number; userId: string; value?: Catalog; error?: string }>();
  const userId = session?.userId ?? '';

  useEffect(() => {
    if (!token || invalid) return;
    let current = true;
    const scope = { period, offset, userId };
    void callInsforgeRpc<Catalog>('rpc_teacher_exam_workspace', token, { p_period_id: period, p_offset: offset })
      .then((value) => { if (current) setResult({ ...scope, value }); })
      .catch((err) => { if (current) setResult({ ...scope, error: extractAdminErrorInfo(err).title }); });
    return () => { current = false; };
  }, [invalid, offset, period, token, userId]);

  useEffect(() => { document.title = 'Ujian Saya | KUSUMA ASSESSMENT'; }, []);
  const scopedResult = result?.userId === userId && result.period === period && result.offset === offset ? result : undefined;
  const toPage = (n: number) => '/guru/ujian?' + new URLSearchParams({ ...(period ? { ujian: period } : {}), hal: String(n) });

  return <RoleShell>
    <div className="space-y-4">
      <PageHeaderWithContext breadcrumb="Beranda Guru" roleLabel="Guru" title="Ujian Saya"
        whatCanIDoHere={period ? `Siapkan paket soal untuk ujian ${period}.` : 'Pilih ujian berdasarkan paket mata pelajaran yang menjadi kewenangan Anda.'}
        secondaryActions={period ? <Link className="text-sm underline" to="/guru/ujian">Semua ujian saya</Link> : undefined} />
      <Card className="p-4">
        {invalid && <p role="alert">Kode ujian tidak valid.</p>}
        {scopedResult?.error && <p role="alert">{scopedResult.error}</p>}
        {token && !invalid && !scopedResult && <p role="status">Memuat ujian…</p>}
        {scopedResult?.value && <>
          {!scopedResult.value.rows.length && <p className="text-sm">Belum ada paket ujian dalam cakupan Anda.</p>}
          <ul className="divide-y">
            {scopedResult.value.rows.map((row) => 'package_count' in row ? (
              <li className="py-3" key={row.period_id}>
                <Link className="font-medium underline" to={'/guru/ujian?ujian=' + encodeURIComponent(row.period_id)}>{row.nama_periode}</Link>
                <p className="text-sm">{row.academic_year} · {row.semester} · {row.status} · {row.package_count} paket</p>
              </li>
            ) : (
              <li className="py-3" key={row.paket_id}>
                <Link className="font-medium underline" to={'/guru/bank-soal?paket=' + encodeURIComponent(row.paket_id)}>{row.nama_paket}</Link>
                <p className="text-sm">{row.mapel}{row.grade ? ` · ${row.grade}` : ''} · {row.status} · {row.active_questions} soal aktif</p>
              </li>
            ))}
          </ul>
          {(page > 1 || scopedResult.value.has_more) && <nav aria-label="Halaman ujian" className="flex gap-4 pt-3 text-sm">
            {page > 1 && <Link className="underline" to={toPage(page - 1)}>Sebelumnya</Link>}
            {scopedResult.value.has_more && <Link className="underline" to={toPage(page + 1)}>Berikutnya</Link>}
          </nav>}
        </>}
      </Card>
    </div>
  </RoleShell>;
}
