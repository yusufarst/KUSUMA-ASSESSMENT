import React, { useId, useState } from 'react';
import { CheckCircle2, Eye, EyeOff, KeyRound } from 'lucide-react';
import { HumanReadableErrorAlert } from '@/components/patterns/HumanReadableErrorAlert';
import { Alert } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import { NativeDialog } from '@/components/ui/dialog';
import { Input, Label } from '@/components/ui/input';
import { useAuth } from '@/features/auth/AuthContext';
import { changeOwnPasswordViaInsforge } from '@/lib/insforge';
import { cn } from '@/lib/utils';

interface ChangeOwnPasswordDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
}

export const ChangeOwnPasswordDialog: React.FC<ChangeOwnPasswordDialogProps> = ({
  open,
  onOpenChange,
}) => {
  const { session, completeMandatoryPasswordChange } = useAuth();
  const [currentPassword, setCurrentPassword] = useState('');
  const [newPassword, setNewPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [showCurrent, setShowCurrent] = useState(false);
  const [showNew, setShowNew] = useState(false);
  const [showConfirm, setShowConfirm] = useState(false);
  const [saving, setSaving] = useState(false);
  const [successMessage, setSuccessMessage] = useState<string | null>(null);
  const [err, setErr] = useState<{ title: string; next: string } | null>(null);

  const curId = useId();
  const newId = useId();
  const confId = useId();

  const hasMinLength = newPassword.length >= 8;
  const hasNumber = /[0-9]/.test(newPassword);
  const differsFromCurrent = newPassword.length > 0 && newPassword !== currentPassword;
  const passwordsMatch = confirmPassword.length > 0 && newPassword === confirmPassword;

  const resetFormState = () => {
    setCurrentPassword('');
    setNewPassword('');
    setConfirmPassword('');
    setShowCurrent(false);
    setShowNew(false);
    setShowConfirm(false);
    setErr(null);
    setSuccessMessage(null);
  };

  const handleOpenChange = (next: boolean) => {
    if (!next && !saving) {
      resetFormState();
    }
    if (!saving) {
      onOpenChange(next);
    }
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (saving) return;
    setSuccessMessage(null);

    if (!currentPassword.trim()) {
      setErr({
        title: 'Kata sandi saat ini belum diisi.',
        next: 'Masukkan kata sandi yang sedang Anda gunakan untuk verifikasi keamanan.',
      });
      return;
    }

    if (!hasMinLength || !hasNumber) {
      setErr({
        title: 'Kata sandi baru belum memenuhi ketentuan keamanan.',
        next: 'Gunakan minimal 8 karakter dan sertakan minimal 1 angka (0–9).',
      });
      return;
    }

    if (!differsFromCurrent) {
      setErr({
        title: 'Kata sandi baru harus berbeda dari kata sandi saat ini.',
        next: 'Pilih kombinasi baru yang belum digunakan sebelumnya.',
      });
      return;
    }

    if (!passwordsMatch) {
      setErr({
        title: 'Konfirmasi kata sandi baru tidak cocok.',
        next: 'Ketik ulang kata sandi baru secara persis di kolom konfirmasi.',
      });
      return;
    }

    if (!session?.accessToken) {
      setErr({
        title: 'Sesi masuk Anda tidak tersedia.',
        next: 'Silakan masuk ulang terlebih dahulu sebelum mengubah kata sandi.',
      });
      return;
    }

    setSaving(true);
    setErr(null);
    try {
      const res = await changeOwnPasswordViaInsforge({
        accessToken: session.accessToken,
        currentPassword,
        newPassword,
      });

      if (!res.ok) {
        setErr({
          title: res.message,
          next:
            res.code === 'INVALID_CURRENT_PASSWORD'
              ? 'Periksa kembali penulisan huruf besar/kecil pada kata sandi saat ini lalu coba lagi.'
              : 'Pastikan koneksi stabil serta syarat minimal 8 karakter dan 1 angka terpenuhi.',
        });
        return;
      }

      completeMandatoryPasswordChange(res.accessToken, res.refreshToken, res.userId);
      setCurrentPassword('');
      setNewPassword('');
      setConfirmPassword('');
      setSuccessMessage(
        'Kata sandi Anda berhasil diperbarui. Gunakan kata sandi baru pada sesi masuk berikutnya.'
      );
    } finally {
      setSaving(false);
    }
  };

  return (
    <NativeDialog
      open={open}
      onOpenChange={handleOpenChange}
      title="Ubah Kata Sandi"
      description="Perbarui kata sandi akun Anda secara mandiri. Kata sandi baru bebas ditentukan sendiri tanpa harus diawali Mlati atau Guru."
      closedBy={saving ? 'none' : 'any'}
    >
      <div className="space-y-4">
        <div
          aria-label="Ketentuan kata sandi baru"
          className="space-y-2 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-subtle)] p-3"
        >
          <p className="text-xs font-semibold text-[var(--fg-primary)]">
            Ketentuan Kata Sandi Baru
          </p>
          <ul className="space-y-1 text-xs">
            {[
              { ok: hasMinLength, text: 'Minimal 8 karakter' },
              { ok: hasNumber, text: 'Mengandung minimal 1 angka (0–9)' },
              { ok: differsFromCurrent, text: 'Berbeda dari kata sandi saat ini' },
              { ok: passwordsMatch, text: 'Konfirmasi kata sandi baru cocok' },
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
              Kata Sandi Saat Ini
            </Label>
            <div className="flex gap-2">
              <Input
                id={curId}
                type={showCurrent ? 'text' : 'password'}
                value={currentPassword}
                onChange={(e) => {
                  setCurrentPassword(e.target.value);
                  if (err) setErr(null);
                  if (successMessage) setSuccessMessage(null);
                }}
                autoComplete="current-password"
                required
              />
              <Button
                type="button"
                variant="outline"
                size="icon"
                aria-pressed={showCurrent}
                aria-label={showCurrent ? 'Sembunyikan kata sandi saat ini' : 'Tampilkan kata sandi saat ini'}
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
              Kata Sandi Baru
            </Label>
            <div className="flex gap-2">
              <Input
                id={newId}
                type={showNew ? 'text' : 'password'}
                value={newPassword}
                onChange={(e) => {
                  setNewPassword(e.target.value);
                  if (err) setErr(null);
                  if (successMessage) setSuccessMessage(null);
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
              Konfirmasi Kata Sandi Baru
            </Label>
            <div className="flex gap-2">
              <Input
                id={confId}
                type={showConfirm ? 'text' : 'password'}
                value={confirmPassword}
                onChange={(e) => {
                  setConfirmPassword(e.target.value);
                  if (err) setErr(null);
                  if (successMessage) setSuccessMessage(null);
                }}
                autoComplete="new-password"
                required
              />
              <Button
                type="button"
                variant="outline"
                size="icon"
                aria-pressed={showConfirm}
                aria-label={
                  showConfirm ? 'Sembunyikan konfirmasi kata sandi baru' : 'Tampilkan konfirmasi kata sandi baru'
                }
                onClick={() => setShowConfirm((prev) => !prev)}
              >
                {showConfirm ? (
                  <EyeOff className="h-4 w-4" aria-hidden="true" />
                ) : (
                  <Eye className="h-4 w-4" aria-hidden="true" />
                )}
              </Button>
            </div>
          </div>

          {err && <HumanReadableErrorAlert whatHappened={err.title} whatToDoNext={err.next} />}

          {successMessage && (
            <Alert variant="success" role="status">
              {successMessage}
            </Alert>
          )}

          <div className="flex flex-wrap justify-end gap-2 pt-1">
            <Button
              type="button"
              variant="outline"
              disabled={saving}
              onClick={() => handleOpenChange(false)}
            >
              Tutup
            </Button>
            <Button type="submit" variant="primary" loading={saving}>
              <KeyRound className="h-4 w-4" aria-hidden="true" />
              <span>Simpan Kata Sandi Baru</span>
            </Button>
          </div>
        </form>
      </div>
    </NativeDialog>
  );
};
