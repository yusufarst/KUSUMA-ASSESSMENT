import React from 'react';
import { BrowserRouter, Navigate, Outlet, Route, Routes, useLocation } from 'react-router-dom';
import { RoleShell } from '@/components/layout/RoleShell';
import { AcxConfirmationHost } from '@/components/patterns/AcxConfirmationHost';
import { LiveAnnouncerProvider } from '@/components/patterns/LiveAnnouncer';
import { PageHeaderWithContext } from '@/components/patterns/PageHeaderWithContext';
import { AuthProvider, useAuth } from '@/features/auth/AuthContext';
import { type RumRoleLabel, useLocalRumObserver } from '@/lib/localRum';
import { I18nProvider } from '@/i18n/I18nContext';
import { ThemeProvider } from '@/lib/theme';
import { AccessDeniedPage } from '@/pages/AccessDeniedPage';
import { ForcePasswordChangePage } from '@/pages/ForcePasswordChangePage';
import { LoginPage } from '@/pages/LoginPage';

import type { UserRole } from '@/types/domain';

// The dashboard loads the exam code too, so subsequent student navigation needs no new route chunk.
const loadStudentWorkspace = () => import('@/pages/student/studentWorkspace');
const PreExamReadinessPage = React.lazy(() => loadStudentWorkspace().then((m) => ({ default: m.PreExamReadinessPage })));
const RepresentativeExamPage = React.lazy(() => loadStudentWorkspace().then((m) => ({ default: m.RepresentativeExamPage })));
const StudentDashboardPage = React.lazy(() => loadStudentWorkspace().then((m) => ({ default: m.StudentDashboardPage })));
const AdminMaterialsPage = React.lazy(() => import('@/pages/admin/AdminMaterialsPage').then((m) => ({ default: m.AdminMaterialsPage })));
const AdminAnnouncementsPanel = React.lazy(() => import('@/components/admin/AdminAnnouncementsPanel').then((m) => ({ default: m.AdminAnnouncementsPanel })));
const AdminPrepPage = React.lazy(() => import('@/pages/admin/AdminPrepPage').then((m) => ({ default: m.AdminPrepPage })));
const AdminExamManagementPage = React.lazy(() => import('@/pages/admin/AdminExamManagementPage').then((m) => ({ default: m.AdminExamManagementPage })));
const AdminResultsSettingsPage = React.lazy(() => import('@/pages/admin/AdminResultsSettingsPage').then((m) => ({ default: m.AdminResultsSettingsPage })));
const AdminSchoolSettingsPanel = React.lazy(() => import('@/components/admin/AdminSchoolSettingsPanel').then((m) => ({ default: m.AdminSchoolSettingsPanel })));
const AdminServerHealthPanel = React.lazy(() => import('@/components/admin/AdminServerHealthPanel'));
const AdminSupervisionPage = React.lazy(() => import('@/pages/admin/AdminSupervisionPage').then((m) => ({ default: m.AdminSupervisionPage })));
const AdminUsersAccessPage = React.lazy(() => import('@/pages/admin/AdminUsersAccessPage').then((m) => ({ default: m.AdminUsersAccessPage })));
const ProctorDashboardPage = React.lazy(() => import('@/pages/proctor/ProctorDashboardPage').then((m) => ({ default: m.ProctorDashboardPage })));
const TeacherWorkspacePage = React.lazy(() => import('@/pages/teacher/TeacherWorkspacePage').then((m) => ({ default: m.TeacherWorkspacePage })));
const TeacherExamsPage = React.lazy(() => import('@/pages/teacher/TeacherExamsPage').then((m) => ({ default: m.TeacherExamsPage })));

class RouteContentBoundary extends React.Component<{ children: React.ReactNode }, { failed: boolean }> {
  state = { failed: false };
  static getDerivedStateFromError() { return { failed: true }; }
  render() {
    if (!this.state.failed) return this.props.children;
    return <section role="alert" className="space-y-3 rounded-lg border p-4">
      <h2 className="font-semibold">Halaman belum dapat dibuka</h2>
      <p>Periksa koneksi, lalu muat ulang halaman ini.</p>
      <button className="rounded-md border px-4 py-2" onClick={() => window.location.reload()}>Muat ulang halaman</button>
    </section>;
  }
}

const RouteLoading: React.FC = () => (
  <div role="status" aria-live="polite" className="space-y-4 p-4 text-sm text-[var(--fg-secondary)]">
    <span>Memuat halaman…</span>
    <div aria-hidden="true" className="space-y-3 motion-safe:animate-pulse">
      <div className="h-5 w-1/3 rounded bg-[var(--secondary)]" /><div className="h-24 rounded-lg bg-[var(--bg-subtle)]" />
    </div>
  </div>
);

const RoleRoute: React.FC<{
  allowedRoles: UserRole[];
  children: React.ReactNode;
}> = ({ allowedRoles, children }) => {
  const { session, restoringSession } = useAuth();

  if (!session && restoringSession) {
    return (
      <div
        role="status"
        aria-live="polite"
        className="flex min-h-[100dvh] items-center justify-center bg-[var(--bg-canvas)] px-4 text-sm text-[var(--text-secondary)]"
      >
        Memulihkan sesi aktif...
      </div>
    );
  }
  if (!session || session.mode !== 'INSFORGE_LIVE' || !session.accessToken) {
    return <Navigate to="/login" replace />;
  }
  if (session.mustChangePassword) {
    return <Navigate to="/ubah-sandi-awal" replace />;
  }
  if (!allowedRoles.includes(session.role)) {
    return <AccessDeniedPage />;
  }
  return <>{children}</>;
};

const ForcePasswordRoute: React.FC = () => {
  const { session, restoringSession } = useAuth();
  if (!session && restoringSession) {
    return (
      <div
        role="status"
        aria-live="polite"
        className="flex min-h-[100dvh] items-center justify-center bg-[var(--bg-canvas)] px-4 text-sm text-[var(--text-secondary)]"
      >
        Memulihkan sesi aktif...
      </div>
    );
  }
  if (!session || session.mode !== 'INSFORGE_LIVE' || !session.accessToken) {
    return <Navigate to="/login" replace />;
  }
  if (!session.mustChangePassword) {
    if (session.role === 'ADMIN') return <Navigate to="/admin/beranda" replace />;
    if (session.role === 'GURU') return <Navigate to="/guru" replace />;
    if (session.role === 'PENGAWAS') return <Navigate to="/pengawas/ruang" replace />;
    return <Navigate to="/siswa" replace />;
  }
  return <ForcePasswordChangePage />;
};

const AdminDirectSettingsRoute: React.FC = () => {
  const { session, restoringSession } = useAuth();
  if (!session && restoringSession) {
    return (
      <div
        role="status"
        aria-live="polite"
        className="flex min-h-[100dvh] items-center justify-center bg-[var(--bg-canvas)] px-4 text-sm text-[var(--text-secondary)]"
      >
        Memulihkan sesi aktif...
      </div>
    );
  }
  if (!session || session.mode !== 'INSFORGE_LIVE' || session.role !== 'ADMIN' || !session.accessToken) {
    return <Navigate to="/akses-ditolak" replace />;
  }
  return (
    <RoleShell>
      <div className="space-y-4">
        <PageHeaderWithContext
          breadcrumb="Beranda Admin › Identitas Sekolah"
          roleLabel="Administrator Sekolah"
          title="Identitas Sekolah"
          whatCanIDoHere="Atur nama sekolah, NPSN, tahun pelajaran, kebijakan hasil/pengumuman, serta pejabat penanda tangan dokumen resmi."
        />
        <AdminSchoolSettingsPanel accessToken={session.accessToken} />
        <AdminAnnouncementsPanel accessToken={session.accessToken} />
      </div>
    </RoleShell>
  );
};

const AdminServerHealthRoute: React.FC = () => {
  const { session, restoringSession } = useAuth();
  if (!session && restoringSession) {
    return (
      <div
        role="status"
        aria-live="polite"
        className="flex min-h-[100dvh] items-center justify-center bg-[var(--bg-canvas)] px-4 text-sm text-[var(--text-secondary)]"
      >
        Memulihkan sesi aktif...
      </div>
    );
  }
  if (!session || session.mode !== 'INSFORGE_LIVE' || session.role !== 'ADMIN' || !session.accessToken) {
    return <Navigate to="/akses-ditolak" replace />;
  }
  return (
    <RoleShell>
      <div className="space-y-4">
        <PageHeaderWithContext
          breadcrumb="Sistem & Pengaturan › Kesehatan Server"
          roleLabel="Administrator Sekolah"
          title="Kesehatan Layanan Ujian"
          whatCanIDoHere="Periksa ketersediaan layanan ujian dan ruang penyimpanan sekolah."
        />
        <AdminServerHealthPanel key={session.userId} accessToken={session.accessToken} />
      </div>
    </RoleShell>
  );
};

const StaffWorkspace: React.FC = () => {
  const { pathname } = useLocation();
  return (
    <RoleShell>
      <RouteContentBoundary key={pathname}>
        <React.Suspense fallback={<RouteLoading />}><Outlet /></React.Suspense>
      </RouteContentBoundary>
    </RoleShell>
  );
};

export const AppRoutes: React.FC = () => (
  <React.Suspense fallback={<RouteLoading />}>
  <Routes>
    <Route path="/" element={<Navigate to="/login" replace />} />
    <Route path="/login" element={<LoginPage />} />
    <Route path="/ubah-sandi-awal" element={<ForcePasswordRoute />} />

    {/* Approved distraction-free student views (NO application sidebar) */}
    <Route
      path="/siswa"
      element={
        <RoleRoute allowedRoles={['SISWA', 'STUDENT_PORTAL']}>
          <StudentDashboardPage />
        </RoleRoute>
      }
    />
    <Route
      path="/siswa/persiapan"
      element={
        <RoleRoute allowedRoles={['SISWA', 'STUDENT_PORTAL']}>
          <PreExamReadinessPage />
        </RoleRoute>
      }
    />
    <Route
      path="/siswa/ujian"
      element={
        <RoleRoute allowedRoles={['SISWA', 'STUDENT_PORTAL']}>
          <RepresentativeExamPage />
        </RoleRoute>
      }
    />

    <Route element={
      <RoleRoute allowedRoles={['ADMIN', 'GURU', 'PENGAWAS']}>
        <StaffWorkspace />
      </RoleRoute>
    }>
    {/* Canonical Proctor single-purpose routes */}
    <Route
      path="/pengawas"
      element={
        <RoleRoute allowedRoles={['PENGAWAS', 'ADMIN']}>
          <ProctorDashboardPage section="monitoring" />
        </RoleRoute>
      }
    />
    <Route
      path="/pengawas/ruang"
      element={
        <RoleRoute allowedRoles={['PENGAWAS', 'ADMIN']}>
          <ProctorDashboardPage section="monitoring" />
        </RoleRoute>
      }
    />
    <Route
      path="/pengawas/token"
      element={
        <RoleRoute allowedRoles={['PENGAWAS', 'ADMIN']}>
          <ProctorDashboardPage section="tokens" />
        </RoleRoute>
      }
    />

    {/* Canonical Teacher single-purpose routes */}
    <Route
      path="/guru"
      element={
        <RoleRoute allowedRoles={['GURU']}>
          <TeacherWorkspacePage viewMode="home" />
        </RoleRoute>
      }
    />
    <Route
      path="/guru/beranda"
      element={
        <RoleRoute allowedRoles={['GURU']}>
          <TeacherWorkspacePage viewMode="home" />
        </RoleRoute>
      }
    />
    <Route path="/guru/ujian" element={<RoleRoute allowedRoles={['GURU']}><TeacherExamsPage /></RoleRoute>} />
    <Route
      path="/guru/paket-soal"
      element={
        <RoleRoute allowedRoles={['GURU']}>
          <TeacherWorkspacePage viewMode="packages" />
        </RoleRoute>
      }
    />
    <Route
      path="/guru/bank-soal"
      element={
        <RoleRoute allowedRoles={['GURU']}>
          <TeacherWorkspacePage viewMode="questions" />
        </RoleRoute>
      }
    />
    <Route
      path="/guru/hasil"
      element={
        <RoleRoute allowedRoles={['GURU']}>
          <TeacherWorkspacePage viewMode="results" />
        </RoleRoute>
      }
    />

    {/* Canonical Admin single-purpose routes */}
    <Route path="/admin" element={<Navigate to="/admin/beranda" replace />} />
    <Route path="/admin/ujian" element={<RoleRoute allowedRoles={['ADMIN']}><AdminExamManagementPage /></RoleRoute>} />
    <Route path="/admin/ujian/buat" element={<RoleRoute allowedRoles={['ADMIN']}><AdminExamManagementPage view="create" /></RoleRoute>} />
    <Route path="/admin/ujian/:periodId" element={<RoleRoute allowedRoles={['ADMIN']}><AdminExamManagementPage view="detail" /></RoleRoute>} />
    <Route
      path="/admin/beranda"
      element={
        <RoleRoute allowedRoles={['ADMIN']}>
          <AdminPrepPage section="dashboard" />
        </RoleRoute>
      }
    />
    <Route path="/admin/kesiapan" element={<RoleRoute allowedRoles={['ADMIN']}><AdminPrepPage section="readiness" /></RoleRoute>} />
    <Route
      path="/admin/persiapan"
      element={
        <RoleRoute allowedRoles={['ADMIN']}>
          <AdminPrepPage section="dashboard" />
        </RoleRoute>
      }
    />

    <Route
      path="/admin/pengguna"
      element={
        <RoleRoute allowedRoles={['ADMIN']}>
          <Navigate to="/admin/pengguna/siswa" replace />
        </RoleRoute>
      }
    />
    <Route
      path="/admin/pengguna/siswa"
      element={
        <RoleRoute allowedRoles={['ADMIN']}>
          <AdminUsersAccessPage defaultTab="students" singlePurpose />
        </RoleRoute>
      }
    />
    <Route
      path="/admin/pengguna/guru-pengawas"
      element={
        <RoleRoute allowedRoles={['ADMIN']}>
          <AdminUsersAccessPage defaultTab="staff" singlePurpose />
        </RoleRoute>
      }
    />
    <Route
      path="/admin/pengguna/admin"
      element={
        <RoleRoute allowedRoles={['ADMIN']}>
          <AdminUsersAccessPage defaultTab="admins" singlePurpose />
        </RoleRoute>
      }
    />
    <Route
      path="/admin/pengguna/aktivasi"
      element={
        <RoleRoute allowedRoles={['ADMIN']}>
          <AdminUsersAccessPage defaultTab="activation" singlePurpose />
        </RoleRoute>
      }
    />
    <Route
      path="/admin/pengguna/impor"
      element={
        <RoleRoute allowedRoles={['ADMIN']}>
          <AdminUsersAccessPage defaultTab="import" singlePurpose />
        </RoleRoute>
      }
    />

    <Route
      path="/admin/materi"
      element={
        <RoleRoute allowedRoles={['ADMIN']}>
          <Navigate to="/admin/paket-soal" replace />
        </RoleRoute>
      }
    />
    <Route
      path="/admin/paket-soal"
      element={
        <RoleRoute allowedRoles={['ADMIN']}>
          <AdminMaterialsPage viewMode="packages" />
        </RoleRoute>
      }
    />
    <Route
      path="/admin/bank-soal"
      element={
        <RoleRoute allowedRoles={['ADMIN']}>
          <AdminMaterialsPage viewMode="questions" />
        </RoleRoute>
      }
    />

    <Route
      path="/admin/ruang"
      element={
        <RoleRoute allowedRoles={['ADMIN']}>
          <AdminPrepPage section="rooms" />
        </RoleRoute>
      }
    />
    <Route
      path="/admin/sesi"
      element={
        <RoleRoute allowedRoles={['ADMIN']}>
          <AdminPrepPage section="sessions" />
        </RoleRoute>
      }
    />
    <Route
      path="/admin/peserta"
      element={
        <RoleRoute allowedRoles={['ADMIN']}>
          <AdminPrepPage section="participants" />
        </RoleRoute>
      }
    />
    <Route
      path="/admin/penugasan-pengawas"
      element={
        <RoleRoute allowedRoles={['ADMIN']}>
          <AdminPrepPage section="proctors" />
        </RoleRoute>
      }
    />
    <Route
      path="/admin/pengawas"
      element={
        <RoleRoute allowedRoles={['ADMIN']}>
          <AdminPrepPage section="proctors" />
        </RoleRoute>
      }
    />

    <Route
      path="/admin/pelaksanaan"
      element={
        <RoleRoute allowedRoles={['ADMIN']}>
          <AdminSupervisionPage section="monitoring" />
        </RoleRoute>
      }
    />
    <Route
      path="/admin/monitoring"
      element={
        <RoleRoute allowedRoles={['ADMIN']}>
          <AdminSupervisionPage section="monitoring" />
        </RoleRoute>
      }
    />
    <Route
      path="/admin/dokumen"
      element={
        <RoleRoute allowedRoles={['ADMIN']}>
          <AdminSupervisionPage section="documents" />
        </RoleRoute>
      }
    />

    <Route
      path="/admin/hasil"
      element={
        <RoleRoute allowedRoles={['ADMIN']}>
          <AdminResultsSettingsPage section="results" />
        </RoleRoute>
      }
    />
    <Route
      path="/admin/ekspor"
      element={
        <RoleRoute allowedRoles={['ADMIN']}>
          <AdminResultsSettingsPage section="exports" />
        </RoleRoute>
      }
    />
    <Route
      path="/admin/audit"
      element={
        <RoleRoute allowedRoles={['ADMIN']}>
          <AdminSupervisionPage section="audit" />
        </RoleRoute>
      }
    />
    <Route
      path="/admin/kesehatan"
      element={
        <RoleRoute allowedRoles={['ADMIN']}>
          <AdminServerHealthRoute />
        </RoleRoute>
      }
    />

    <Route
      path="/admin/pengaturan"
      element={
        <RoleRoute allowedRoles={['ADMIN']}>
          <AdminDirectSettingsRoute />
        </RoleRoute>
      }
    />

    </Route>

    <Route path="/akses-ditolak" element={<AccessDeniedPage />} />
    <Route path="*" element={<AccessDeniedPage />} />
  </Routes>
  </React.Suspense>
);

export const AppProviders: React.FC<{ children: React.ReactNode }> = ({ children }) => (
    <ThemeProvider>
      <I18nProvider>
        <LiveAnnouncerProvider>
          <AuthProvider>
          {children}
          <AcxConfirmationHost />
        </AuthProvider>
        </LiveAnnouncerProvider>
      </I18nProvider>
    </ThemeProvider>
);

function toRumRoleLabel(role: string | null | undefined): RumRoleLabel {
  if (role === 'ADMIN' || role === 'GURU' || role === 'PENGAWAS' || role === 'SISWA') return role;
  if (role === 'STUDENT_PORTAL') return 'SISWA';
  return 'ANON';
}

const RumTelemetryObserver: React.FC = () => {
  const { session } = useAuth();
  const { pathname } = useLocation();
  useLocalRumObserver({
    pathname,
    accessToken: session?.accessToken ?? null,
    role: toRumRoleLabel(session?.role),
  });
  return null;
};

export const App: React.FC = () => (
  <AppProviders>
    <BrowserRouter>
      <RumTelemetryObserver />
      <AppRoutes />
    </BrowserRouter>
  </AppProviders>
);

export default App;
