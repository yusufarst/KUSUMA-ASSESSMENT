import React, { useEffect, useId, useRef, useState } from 'react';
import {
  CheckCircle2,
  Eye,
  EyeOff,
  GraduationCap,
  KeyRound,
  Lock,
  MonitorCheck,
  ShieldCheck,
  WifiOff,
} from 'lucide-react';
import { Navigate, useNavigate } from 'react-router-dom';
import { HumanReadableErrorAlert } from '@/components/patterns/HumanReadableErrorAlert';
import { SkipLink } from '@/components/patterns/SkipLink';
import { PwaInstallControl } from '@/components/pwa/PwaInstallControl';
import { LazyDeviceReadinessPanel as DeviceReadinessPanel, LazyUnlockQrScanner as UnlockQrScanner } from '@/components/sl6/LazySl6';
import { Alert } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import { Card, CardContent } from '@/components/ui/card';
import { Input, Label } from '@/components/ui/input';
import { AccessibleTabs } from '@/components/ui/tabs';
import { useAuth } from '@/features/auth/AuthContext';
import { useI18n } from '@/i18n/I18nContext';
import { checkLocalPendingOriginState, type LocalOriginPendingState } from '@/lib/examStorage';
import {
  CANONICAL_PRODUCTION_SITE_URL,
  LEGACY_PRODUCTION_SITE_HOSTS,
  loginViaInsforgeEdge,
  probeInsforgePublicConfig,
  type BackendPublicConfigStatus,
} from '@/lib/insforge';
import { normalizeTransferTicket } from '@/lib/sl6/recoveryApi';
import { cn } from '@/lib/utils';
import type { UserRole } from '@/types/domain';

const benefits = [
  { icon: ShieldCheck, title: 'Integritas Asesmen', detail: 'Mendukung pelaksanaan asesmen yang objektif, tertib, dan berintegritas.' },
  { icon: CheckCircle2, title: 'Keandalan Sistem', detail: 'Menjaga kesinambungan pelaksanaan asesmen melalui teknologi yang andal dan responsif.' },
  { icon: Lock, title: 'Keamanan dan Privasi', detail: 'Mengutamakan perlindungan data akademik serta keamanan akses setiap pengguna.' },
  { icon: GraduationCap, title: 'Ekosistem Akademik Terpadu', detail: 'Menghubungkan siswa, guru, pengawas, dan administrator dalam satu platform terintegrasi.' },
];
const description = 'Platform asesmen digital terpadu yang mendukung penyelenggaraan evaluasi pembelajaran secara modern, aman, terstruktur, dan berintegritas.';

type LoginDoor = 'student' | 'staff';

function resolvePostLoginHome(role: UserRole, mustChangePassword: boolean): string {
  if (mustChangePassword) return '/ubah-sandi-awal';
  if (role === 'ADMIN') return '/admin/beranda';
  if (role === 'GURU') return '/guru';
  if (role === 'PENGAWAS') return '/pengawas/ruang';
  return '/siswa';
}

export const LoginPage: React.FC = () => {
  const { t } = useI18n();
  const { session, restoringSession, setLiveSession, expiredNotice, clearExpiredNotice } = useAuth();
  const navigate = useNavigate();

  const [door, setDoor] = useState<LoginDoor>('student');
  const [identifier, setIdentifier] = useState('');
  const [password, setPassword] = useState('');
  const [showPass, setShowPass] = useState(false);

  const [transferMode, setTransferMode] = useState(false);
  const [transferInput, setTransferInput] = useState('');

  const [submitting, setSubmitting] = useState(false);
  const [loginStatusText, setLoginStatusText] = useState<string | null>(null);
  const [backendStatus, setBackendStatus] = useState<BackendPublicConfigStatus | null>(null);
  const [authError, setAuthError] = useState<{ title: string; recovery: string } | null>(null);
  const [touchedIdent, setTouchedIdent] = useState(false);
  const [touchedPass, setTouchedPass] = useState(false);
  const [pendingOriginState, setPendingOriginState] = useState<LocalOriginPendingState | null>(null);

  const identId = useId();
  const passId = useId();
  const transferId = useId();
  const submittingRef = useRef(false);

  const currentHostname = typeof window !== 'undefined' ? window.location.hostname.toLowerCase() : '';
  const isLegacyOrigin = LEGACY_PRODUCTION_SITE_HOSTS.includes(
    currentHostname as (typeof LEGACY_PRODUCTION_SITE_HOSTS)[number]
  );

  useEffect(() => {
    document.title = `${t.login.title} | ${t.appName}`;
  }, [t.appName, t.login.title]);

  useEffect(() => {
    let active = true;
    probeInsforgePublicConfig().then((status) => {
      if (active) setBackendStatus(status);
    });
    if (isLegacyOrigin) {
      checkLocalPendingOriginState().then((originState) => {
        if (active) setPendingOriginState(originState);
      });
    }
    return () => {
      active = false;
    };
  }, [isLegacyOrigin]);

  if (!restoringSession && session?.mode === 'INSFORGE_LIVE' && session.accessToken) {
    return <Navigate to={resolvePostLoginHome(session.role, session.mustChangePassword)} replace />;
  }

  const trimmedIdent = identifier.trim();
  const identInvalid = touchedIdent && !trimmedIdent;
  const passInvalid = touchedPass && !password;

  const handleDoorChange = (nextDoor: LoginDoor) => {
    setDoor(nextDoor);
    setAuthError(null);
    setTransferMode(false);
    setTransferInput('');
    setTouchedIdent(false);
    setTouchedPass(false);
    setPassword('');
    clearExpiredNotice();
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (submittingRef.current) return;

    setTouchedIdent(true);
    setTouchedPass(true);
    setAuthError(null);
    clearExpiredNotice();

    if (!trimmedIdent) {
      setAuthError({
        title: door === 'student' ? 'NIS atau Nama Pengguna wajib diisi.' : 'Kode / Nama Pengguna Staf wajib diisi.',
        recovery: door === 'student'
          ? 'Ketik NIS atau nama pengguna akun siswa yang terdaftar di sekolah.'
          : 'Ketik nama pengguna Guru, Pengawas Ruang, atau Administrator resmi.',
      });
      return;
    }

    if (!password) {
      setAuthError({
        title: 'Kata sandi atau PIN wajib diisi.',
        recovery: 'Ketik kata sandi atau PIN awal yang Anda miliki lalu tekan Masuk.',
      });
      return;
    }

    let normalizedTicket: string | null = null;
    if (door === 'student' && transferMode) {
      if (!transferInput.trim()) {
        setAuthError({
          title: 'Kode pindah perangkat belum diisi.',
          recovery: 'Pindai QR atau ketik kode pindah perangkat yang diterbitkan Pengawas Ruang.',
        });
        return;
      }
      normalizedTicket = normalizeTransferTicket(transferInput);
      if (!normalizedTicket) {
        setAuthError({
          title: 'Format kode pindah perangkat tidak valid.',
          recovery: 'Pastikan Anda memindai QR pindah perangkat yang benar atau menyalin kode persis tanpa karakter asing.',
        });
        return;
      }
    }

    submittingRef.current = true;
    setSubmitting(true);
    setLoginStatusText(null);

    try {
      const res = await loginViaInsforgeEdge({
        identifier: trimmedIdent,
        password,
        roleHint: door === 'student' ? 'SISWA' : 'STAFF',
        transferTicket: door === 'student' ? normalizedTicket : null,
        onProgress: (info) => {
          setLoginStatusText(info.phase === 'BACKOFF_WAITING' ? info.message : null);
        },
      });

      if (!res.ok) {
        if (res.code === 'ACTIVE_SESSION_EXISTS' && door === 'student') {
          setTransferMode(true);
          setAuthError({
            title: transferMode && transferInput ? 'Kode pindah perangkat tidak diterima.' : res.message,
            recovery:
              'Minta Pengawas Ruang membuka menu Pindah Perangkat, lalu pindai QR atau ketik kodenya di bawah dan tekan Masuk.',
          });
        } else {
          setAuthError({
            title: res.message,
            recovery:
              res.code === 'INVALID_CREDENTIALS'
                ? 'Periksa penulisan identitas dan kata sandi (huruf besar/kecil berpengaruh), atau hubungi Panitia Ujian.'
                : 'Tunggu beberapa saat lalu coba masuk kembali.',
          });
        }
        return;
      }

      // Clear sensitive credentials before routing into role workspace
      setPassword('');
      setTransferInput('');
      setTransferMode(false);
      setLiveSession({
        ...res.session,
        pendingSessionToken: null,
        activeAttemptSelection: null,
      });

      navigate(resolvePostLoginHome(res.session.role, res.session.mustChangePassword), {
        replace: true,
      });
    } catch {
      setAuthError({
        title: 'Terjadi gangguan koneksi ke server autentikasi.',
        recovery: 'Periksa sambungan jaringan lokal/Wi-Fi sekolah lalu coba kembali.',
      });
    } finally {
      submittingRef.current = false;
      setSubmitting(false);
      setLoginStatusText(null);
    }
  };

  return (
    <div className="flex min-h-[100dvh] flex-col bg-[var(--bg-canvas)] text-[var(--fg-primary)] lg:grid lg:grid-cols-[minmax(0,1.04fr)_minmax(0,1fr)]">
      <SkipLink href="#main-content" label={t.skipToMain} />

      {/* Desktop Left Identity Panel — Solid Nordic Navy, zero gradients */}
      <aside className="hidden flex-col justify-between border-r border-[#293E53] bg-[#344D67] px-10 py-10 text-white lg:flex xl:px-14 xl:py-12">
        <div className="space-y-8">
          <div className="flex items-center gap-3.5">
            <div className="flex h-12 w-12 shrink-0 items-center justify-center rounded-xl border border-[#DCE3EA] bg-white p-1.5 shadow-sm">
              <img
                src="/icons/sman1mlati-logo-original.png"
                alt="Logo SMA Negeri 1 Mlati"
                width={36}
                height={36}
                className="h-9 w-9 object-contain"
              />
            </div>
            <div className="min-w-0">
              <p className="text-lg font-bold tracking-tight text-white">{t.appName}</p>
              <p className="text-xs font-medium text-[#DFE8F1]">{t.schoolName}</p>
            </div>
          </div>

          <div className="space-y-3 border-l-2 border-[#DFE8F1]/60 pl-4">
              <p className="text-xl font-semibold leading-snug tracking-tight text-white">
                &ldquo;{t.motto}&rdquo;
              </p>
            <p className="max-w-md text-xs leading-relaxed text-[#DFE8F1]">
              {description}
            </p>
          </div>

          <ul className="grid max-w-lg gap-3">
            {benefits.map(({ icon: Icon, title, detail }) => (
              <li key={title} className="flex items-start gap-3 rounded-lg border border-white/15 bg-[#293E53] p-3">
                <Icon className="mt-0.5 h-5 w-5 shrink-0" aria-hidden="true" />
                <div><p className="text-sm font-semibold">{title}</p><p className="mt-1 text-xs leading-relaxed text-[#DFE8F1]">{detail}</p></div>
              </li>
            ))}
          </ul>
        </div>
      </aside>

      {/* Right Sign-In Column (Pure White) */}
      <div className="flex flex-1 flex-col justify-center bg-[var(--bg-surface)] px-4 py-5 sm:px-8 sm:py-8 lg:px-10">
        {/* Compact Mobile Identity Header */}
        <header className="mx-auto mb-4 w-full max-w-[420px] rounded-xl border border-[#293E53] bg-[#344D67] px-3.5 py-3 text-white lg:hidden">
          <div className="flex items-center gap-3">
            <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-lg border border-[#DCE3EA] bg-white p-1">
              <img
                src="/icons/sman1mlati-logo-original.png"
                alt="Logo SMA Negeri 1 Mlati"
                width={32}
                height={32}
                className="h-8 w-8 object-contain"
              />
            </div>
            <div className="min-w-0 flex-1">
              <div className="flex flex-wrap items-baseline justify-between gap-x-2">
                <p className="text-sm font-bold tracking-tight text-white">{t.appName}</p>
                <p className="truncate text-[11px] font-medium text-[#DFE8F1]">{t.schoolName}</p>
              </div>
              <p className="mt-0.5 line-clamp-2 text-[11px] leading-snug text-[#DFE8F1]">
                {t.motto}
              </p>
            </div>
          </div>
        </header>

        <main id="main-content" className="mx-auto w-full max-w-[420px] space-y-3.5">
          {isLegacyOrigin && (
            <Alert
              variant={pendingOriginState?.hasPendingUnsyncedAnswers ? 'warning' : 'info'}
              title="Buka dari Domain Resmi Sekolah"
            >
              <p className="text-xs leading-relaxed">
                Alamat resmi layanan ujian kini menggunakan{' '}
                <a href={CANONICAL_PRODUCTION_SITE_URL} className="font-semibold underline">
                  {CANONICAL_PRODUCTION_SITE_URL}
                </a>
                {pendingOriginState?.hasPendingUnsyncedAnswers
                  ? ` (${pendingOriginState.unsyncedAnswerCount} draf lokal terdeteksi di origin lama — selesaikan sinkronisasi terlebih dahulu sebelum beralih).`
                  : '.'}
              </p>
            </Alert>
          )}

          {backendStatus && !backendStatus.reachable && (
            <Alert variant="warning" title="Koneksi ke Server Belum Tersambung">
              <span className="inline-flex items-center gap-1.5 text-xs">
                <WifiOff className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                <span>{backendStatus.errorMessage || 'Pastikan perangkat terhubung ke jaringan Wi-Fi / LAN sekolah.'}</span>
              </span>
            </Alert>
          )}

          {expiredNotice && (
            <HumanReadableErrorAlert
              whatHappened={expiredNotice}
              whatToDoNext="Masukkan identitas dan kata sandi Anda di bawah untuk melanjutkan."
            />
          )}

          <Card className="border-[var(--border-subtle)] bg-[var(--bg-surface)] shadow-sm">
            <CardContent className="space-y-4 p-4 sm:p-6">
              <div className="space-y-1">
                <h1 className="text-lg font-bold tracking-tight text-[var(--fg-primary)] sm:text-xl">
                  {t.login.title}
                </h1>
                <p className="text-xs leading-relaxed text-[var(--fg-secondary)]">
                  {t.login.subtitle}
                </p>
              </div>

              <AccessibleTabs
                equalWidth
                ariaLabel="Pilih pintu masuk peran"
                activeTab={door}
                onTabChange={(id) => handleDoorChange(id as LoginDoor)}
                options={[
                  { id: 'student', label: t.login.studentTab },
                  { id: 'staff', label: t.login.staffTab },
                ]}
              />

              <form onSubmit={handleSubmit} noValidate className="space-y-3.5">
                <div className="space-y-1">
                  <Label htmlFor={identId} requiredMark>
                    {door === 'student' ? t.login.identifierLabel : t.login.staffIdentifierLabel}
                  </Label>
                  <Input
                    id={identId}
                    name="username"
                    type="text"
                    autoComplete="username"
                    autoCapitalize="none"
                    autoCorrect="off"
                    spellCheck={false}
                    value={identifier}
                    onBlur={() => setTouchedIdent(true)}
                    onChange={(e) => {
                      setIdentifier(e.target.value);
                      if (authError) setAuthError(null);
                    }}
                    placeholder={door === 'student' ? 'Contoh: 26011234' : 'Contoh: kode staf, NIP, atau username'}
                    aria-invalid={identInvalid}
                    className={cn(identInvalid && 'border-[var(--status-danger)]')}
                  />
                  <p className="text-[11px] text-[var(--fg-muted)]">
                    {door === 'student' ? t.login.identifierHint : t.login.staffIdentifierHint}
                  </p>
                </div>

                <div className="space-y-1">
                  <Label htmlFor={passId} requiredMark>
                    {t.login.passwordLabel}
                  </Label>
                  <div className="relative flex items-center">
                    <Input
                      id={passId}
                      name="password"
                      type={showPass ? 'text' : 'password'}
                      autoComplete="current-password"
                      value={password}
                      onBlur={() => setTouchedPass(true)}
                      onChange={(e) => {
                        setPassword(e.target.value);
                        if (authError) setAuthError(null);
                      }}
                      placeholder="Masukkan kata sandi atau PIN"
                      aria-invalid={passInvalid}
                      className={cn('pr-10', passInvalid && 'border-[var(--status-danger)]')}
                    />
                    <button
                      type="button"
                      onClick={() => setShowPass((v) => !v)}
                      aria-label={showPass ? t.login.hidePassword : t.login.showPassword}
                      className="absolute right-1 inline-flex h-8 w-8 min-h-[32px] min-w-[32px] items-center justify-center rounded-md text-[var(--fg-muted)] hover:bg-[var(--bg-subtle)] hover:text-[var(--fg-primary)] focus-visible:outline focus-visible:outline-[2px] focus-visible:outline-[var(--ring-focus)]"
                    >
                      {showPass ? <EyeOff className="h-4 w-4" aria-hidden="true" /> : <Eye className="h-4 w-4" aria-hidden="true" />}
                    </button>
                  </div>
                </div>

                {/* Supervised Device Transfer Recovery — strictly triggered only on student 409 ACTIVE_SESSION_EXISTS */}
                {door === 'student' && transferMode && (
                  <div
                    className="space-y-3 rounded-xl border border-[var(--status-warning-border)] bg-[var(--status-warning-bg)] p-3.5"
                    data-testid="student-transfer-recovery"
                  >
                    <div className="space-y-1">
                      <p className="flex items-center gap-1.5 text-xs font-semibold text-[var(--fg-primary)]">
                        <KeyRound className="h-4 w-4 shrink-0 text-[var(--status-warning)]" aria-hidden="true" />
                        <span>Izin Pindah Perangkat dari Pengawas Ruang</span>
                      </p>
                      <p className="text-[11px] leading-relaxed text-[var(--fg-secondary)]">
                        Akun Anda masih aktif di perangkat sebelumnya. Minta Pengawas Ruang mengizinkan perpindahan lalu pindai QR atau ketik kode pindah perangkat di bawah.
                      </p>
                    </div>
                    <UnlockQrScanner
                      disabled={submitting}
                      parsePayload={normalizeTransferTicket}
                      buttonLabel="Pindai QR Pindah Perangkat"
                      wrongCodeMessage="QR Code terbaca, tetapi bukan QR pindah perangkat KUSUMA ASSESSMENT."
                      onPayload={(ticket) => setTransferInput(ticket)}
                    />
                    <div className="space-y-1">
                      <Label htmlFor={transferId} requiredMark>
                        Kode Pindah Perangkat
                      </Label>
                      <Input
                        id={transferId}
                        type="text"
                        autoCapitalize="none"
                        autoCorrect="off"
                        spellCheck={false}
                        value={transferInput}
                        onChange={(e) => setTransferInput(e.target.value)}
                        placeholder="Contoh: MGT1.xxxx atau kode teks"
                      />
                    </div>
                    <Button
                      type="button"
                      size="xs"
                      variant="ghost"
                      onClick={() => {
                        setTransferMode(false);
                        setTransferInput('');
                        setAuthError(null);
                      }}
                    >
                      Batalkan Pindah Perangkat
                    </Button>
                  </div>
                )}

                {door === 'student' && !transferMode && (
                  <p className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-subtle)] px-3 py-2 text-[11px] leading-relaxed text-[var(--fg-secondary)]">
                    Setelah masuk ke Beranda Siswa, pilih jadwal ujian resmi Anda dan masukkan Token Sesi dari Pengawas di ruang ujian.
                  </p>
                )}

                {loginStatusText && (
                  <p role="status" className="text-xs font-medium text-[var(--brand-primary)]">
                    {loginStatusText}
                  </p>
                )}

                {authError && (
                  <HumanReadableErrorAlert
                    whatHappened={authError.title}
                    whatToDoNext={authError.recovery}
                  />
                )}

                <Button type="submit" size="lg" loading={submitting} className="w-full">
                  {t.login.submitLiveButton}
                </Button>
              </form>
            </CardContent>
          </Card>

          <details className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-subtle)]/60 px-3.5 py-2.5 text-xs">
            <summary className="flex cursor-pointer list-none items-center justify-between gap-2 font-medium text-[var(--fg-secondary)] hover:text-[var(--fg-primary)]">
              <span className="inline-flex items-center gap-1.5">
                <MonitorCheck className="h-3.5 w-3.5 text-[var(--brand-primary)]" aria-hidden="true" />
                <span>Periksa Kesiapan Perangkat (Opsional)</span>
              </span>
              <span className="text-[11px] text-[var(--fg-muted)]">Klik untuk melihat</span>
            </summary>
            <div className="pt-2.5">
              <DeviceReadinessPanel />
            </div>
          </details>

          <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3.5 py-2 text-xs">
            <span className="text-[var(--fg-secondary)]">
              Pasang pintasan KUSUMA ASSESSMENT di perangkat agar cepat dibuka saat ujian resmi.
            </span>
            <PwaInstallControl variant="compact" />
          </div>
          <details className="rounded-lg border border-[var(--border)] px-3 text-sm lg:hidden">
            <summary className="cursor-pointer py-3 font-semibold">Tentang platform asesmen</summary>
            <p className="mb-3">{description}</p>
            <ul className="space-y-3 pb-4">{benefits.map(({ title, detail }) => (
              <li key={title}><strong>{title}</strong><p className="text-[var(--fg-secondary)]">{detail}</p></li>
            ))}</ul>
          </details>
        </main>
      </div>
    </div>
  );
};
