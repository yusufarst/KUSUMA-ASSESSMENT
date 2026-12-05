import React, { useEffect, useId, useState } from 'react';
import { CheckCircle2, Eye, EyeOff, KeyRound } from 'lucide-react';
import { useNavigate } from 'react-router-dom';
import { RoleShell } from '@/components/layout/RoleShell';
import { HumanReadableErrorAlert } from '@/components/patterns/HumanReadableErrorAlert';
import { PageHeaderWithContext } from '@/components/patterns/PageHeaderWithContext';
import { Alert } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import { Card, CardContent } from '@/components/ui/card';
import { Input, Label } from '@/components/ui/input';
import { useAuth } from '@/features/auth/AuthContext';
import { useI18n } from '@/i18n/I18nContext';
import { changeOwnPasswordViaInsforge } from '@/lib/insforge';
import { cn } from '@/lib/utils';

export const ForcePasswordChangePage: React.FC = () => {
  const { session, completeMandatoryPasswordChange, logout } = useAuth();
  const { t } = useI18n();
  const navigate = useNavigate();

  const [currentPassword, setCurrentPassword] = useState('');
  const [newPassword, setNewPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [showCurrent, setShowCurrent] = useState(false);
  const [showNew, setShowNew] = useState(false);
  const [saving, setSaving] = useState(false);
  const [successNotice, setSuccessNotice] = useState(false);
  const [err, setErr] = useState<{ title: string; next: string } | null>(null);

  const curId = useId();
  const newId = useId();
  const confId = useId();

  useEffect(() => {
    document.title = `Buat Kata Sandi Pribadi | ${t.appName}`;
  }, [t.appName]);

  if (!session) {
    return null;
  }

  const hasMinLength = newPassword.length >= 8;
  const hasNumber = /[0-9]/.test(newPassword);
  const passwordsMatch = confirmPassword.length > 0 && newPassword === confirmPassword;

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setSuccessNotice(false);

    if (!currentPassword.trim()) {
      setErr({
        title: 'PIN atau kata sandi sementara saat ini belum diisi.',
        next: 'Ketik PIN awal yang tertera di kartu peserta atau akun Anda.',
      });
      return;
    }

    if (!hasMinLength || !hasNumber) {
      setErr({
        title: 'Kata sandi baru belum memenuhi syarat keamanan.',
        next: 'Gunakan minimal 8 karakter dan sertakan sekurang-kurangnya 1 angka.',
      });
      return;
    }

    if (!passwordsMatch) {
      setErr({
        title: 'Konfirmasi kata sandi tidak cocok.',
        next: 'Ketik kata sandi baru yang sama persis di kedua kolom.',
      });
      return;
    }

    const goAfterSave = () => {
      if (session.role === 'ADMIN') navigate('/admin/beranda');
      else if (session.role === 'GURU') navigate('/guru');
      else if (session.role === 'PENGAWAS') navigate('/pengawas/ruang');
      else if (session.role === 'SISWA' && session.pendingSessionToken) navigate('/siswa/persiapan');
      else navigate('/siswa');
    };

    if (!session.accessToken) {
      setErr({
        title: 'Sesi masuk Anda tidak valid atau kedaluwarsa.',
        next: 'Silakan keluar lalu masuk kembali menggunakan identitas sekolah Anda.',
      });
      return;
    }

    setSaving(true);
    setErr(null);
    const res = await changeOwnPasswordViaInsforge({
      accessToken: session.accessToken,
      currentPassword,
      newPassword,
    });
    setSaving(false);

    if (!res.ok) {
      setErr({
        title: res.message,
        next: 'Periksa kembali PIN awal / sandi sementara yang diberikan sekolah lalu coba simpan kembali.',
      });
      return;
    }

    setSuccessNotice(true);
    completeMandatoryPasswordChange(res.accessToken, res.refreshToken, res.userId);
    goAfterSave();
  };

  return (
    <RoleShell>
      <div className="mx-auto max-w-[480px] space-y-4">
        <PageHeaderWithContext
          breadcrumb="Keamanan Akun"
          roleLabel={t.roleLabels[session.role]}
          title="Buat Kata Sandi Pribadi"
          whatCanIDoHere="Ganti PIN sementara dengan kata sandi pribadi sebelum masuk ke halaman ujian."
          backTo={{
            label: 'Keluar ke Halaman Masuk',
            to: '/login',
            onClick: () => {
              logout();
              navigate('/login');
            },
          }}
        />

        <Card className="overflow-hidden border-t-[3px] border-t-[var(--brand-primary)] shadow-sm">
          <CardContent className="space-y-4 p-5">
            <div
              aria-label="Syarat kata sandi baru"
              className="space-y-2 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-subtle)] p-3.5"
            >
              <p className="text-xs font-semibold text-[var(--fg-primary)]">
                Syarat Kata Sandi Baru
              </p>
              <ul className="space-y-1.5 text-xs">
                {[
                  { ok: hasMinLength, text: 'Minimal 8 karakter' },
                  { ok: hasNumber, text: 'Mengandung minimal 1 angka (0–9)' },
                  { ok: passwordsMatch, text: 'Konfirmasi kata sandi cocok' },
                ].map((rule) => (
                  <li
                    key={rule.text}
                    className={cn(
                      'flex items-center gap-2 transition-colors',
                      rule.ok ? 'font-medium text-[var(--status-success)]' : 'text-[var(--fg-secondary)]'
                    )}
                  >
                    {rule.ok ? (
                      <CheckCircle2 className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                    ) : (
                      <span
                        className="mx-[3px] h-2 w-2 shrink-0 rounded-full bg-[var(--border-control)]"
                        aria-hidden="true"
                      />
                    )}
                    <span>{rule.text}</span>
                  </li>
                ))}
              </ul>
            </div>

            <form onSubmit={handleSubmit} noValidate className="space-y-3.5">
              <div className="space-y-1">
                <Label htmlFor={curId} requiredMark>
                  Kata Sandi / PIN Sementara Saat Ini
                </Label>
                <div className="flex gap-2">
                  <Input
                    id={curId}
                    type={showCurrent ? 'text' : 'password'}
                    value={currentPassword}
                    onChange={(e) => {
                      setCurrentPassword(e.target.value);
                      if (err) setErr(null);
                    }}
                    autoComplete="current-password"
                    required
                  />
                  <Button
                    type="button"
                    variant="outline"
                    size="icon"
                    aria-pressed={showCurrent}
                    aria-label={
                      showCurrent
                        ? 'Sembunyikan PIN sementara saat ini'
                        : 'Tampilkan PIN sementara saat ini'
                    }
                    onClick={() => setShowCurrent((prev) => !prev)}
                  >
                    {showCurrent ? (
                      <EyeOff className="h-4 w-4" aria-hidden="true" />
                    ) : (
                      <Eye className="h-4 w-4" aria-hidden="true" />
                    )}
                  </Button>
                </div>
              </div>

              <div className="space-y-1">
                <Label htmlFor={newId} requiredMark>
                  Kata Sandi Baru (Minimal 8 Karakter &amp; Angka)
                </Label>
                <div className="flex gap-2">
                  <Input
                    id={newId}
                    type={showNew ? 'text' : 'password'}
                    value={newPassword}
                    onChange={(e) => {
                      setNewPassword(e.target.value);
                      if (err) setErr(null);
                    }}
                    autoComplete="new-password"
                    required
                  />
                  <Button
                    type="button"
                    variant="outline"
                    size="icon"
                    aria-pressed={showNew}
                    aria-label={showNew ? 'Sembunyikan kata sandi baru' : 'Tampilkan kata sandi baru'}
                    onClick={() => setShowNew((prev) => !prev)}
                  >
                    {showNew ? (
                      <EyeOff className="h-4 w-4" aria-hidden="true" />
                    ) : (
                      <Eye className="h-4 w-4" aria-hidden="true" />
                    )}
                  </Button>
                </div>
              </div>

              <div className="space-y-1">
                <Label htmlFor={confId} requiredMark>
                  Ketik Ulang Kata Sandi Baru
                </Label>
                <Input
                  id={confId}
                  type={showNew ? 'text' : 'password'}
                  value={confirmPassword}
                  onChange={(e) => {
                    setConfirmPassword(e.target.value);
                    if (err) setErr(null);
                  }}
                  autoComplete="new-password"
                  required
                />
              </div>

              {err && <HumanReadableErrorAlert whatHappened={err.title} whatToDoNext={err.next} />}

              {successNotice && (
                <Alert variant="success">
                  Kata sandi pribadi berhasil disimpan. Mengalihkan ke beranda Anda...
                </Alert>
              )}

              <Button type="submit" size="lg" loading={saving} className="w-full">
                <KeyRound className="h-4 w-4" aria-hidden="true" />
                <span>Simpan Kata Sandi Baru &amp; Lanjutkan</span>
              </Button>
            </form>
          </CardContent>
        </Card>
      </div>
    </RoleShell>
  );
};
