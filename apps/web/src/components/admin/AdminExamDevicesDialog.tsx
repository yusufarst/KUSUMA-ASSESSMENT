import { useEffect, useId, useRef, useState } from 'react';
import { NativeDialog } from '@/components/ui/dialog';
import { Button } from '@/components/ui/button';
import { Input, Label, Select } from '@/components/ui/input';
import { extractAdminErrorInfo, transferAdminExamExecution } from '@/lib/adminApi';
import { callInsforgeRpc, InsforgeApiError } from '@/lib/insforge';

type DeviceContext = {
  state: 'ACTIVE_EXAM' | 'NO_ACTIVE_EXAM' | 'STUDENT_UNAVAILABLE' | 'EXAM_STATE_UNVERIFIED';
  attempt: { attempt_id: string; sesi_id: string | null; paket_id: string; deadline_at: string | null; owner_session_id: string | null; generation: number } | null;
  sessions: { session_id: string; client_type: string; created_at: string; last_seen_at: string; eligible_target: boolean }[];
};

const waktu = new Intl.DateTimeFormat('id-ID', { timeZone: 'Asia/Jakarta', dateStyle: 'short', timeStyle: 'short' });

export function AdminExamDevicesDialog({ accessToken, targetUserId, targetName, expectedAttemptId, onClose }: {
  accessToken: string; targetUserId: string; targetName: string; expectedAttemptId?: string; onClose: () => void;
}) {
  const id = useId();
  const [revision, setRevision] = useState(0);
  const [context, setContext] = useState<DeviceContext>();
  const [error, setError] = useState<{ title: string; hint: string }>();
  const [success, setSuccess] = useState(false);
  const [target, setTarget] = useState('');
  const [reason, setReason] = useState('');
  const [password, setPassword] = useState('');
  const [confirmed, setConfirmed] = useState(false);
  const [sending, setSending] = useState(false);
  const idem = useRef<{ signature: string; key: string } | null>(null);

  useEffect(() => {
    let current = true;
    setContext(undefined);
    setError(undefined);
    void callInsforgeRpc<DeviceContext>('rpc_admin_exam_device_context', accessToken, { p_target_user_id: targetUserId })
      .then((result) => { if (current) setContext(result); })
      .catch((err) => { if (current) setError(extractAdminErrorInfo(err)); });
    return () => { current = false; };
  }, [accessToken, targetUserId, revision]);

  const differentAttempt = Boolean(expectedAttemptId && context?.attempt && context.attempt.attempt_id !== expectedAttemptId);
  const attempt = differentAttempt ? null : context?.attempt;
  const destinations = context?.sessions.filter((session) => session.eligible_target && session.session_id !== attempt?.owner_session_id) ?? [];
  const targetExists = destinations.some((session) => session.session_id === target);
  const destinationLoginHelp = 'Di perangkat tujuan, keluar dari sesi biasa lalu masuk kembali dan tekan Periksa Ulang. Biarkan perangkat pemilik ujian tetap masuk sampai Admin mengonfirmasi pemindahan.';

  async function submit() {
    if (!attempt || !targetExists || !confirmed || !reason.trim() || sending) return;
    const payload = {
      attempt_id: attempt.attempt_id,
      target_session_id: target,
      expected_owner_session_id: attempt.owner_session_id,
      expected_generation: attempt.generation,
      reason: reason.trim(),
      confirm_action: true as const,
    };
    const signature = JSON.stringify(payload);
    if (idem.current?.signature !== signature) idem.current = { signature, key: crypto.randomUUID() };
    setSending(true);
    setError(undefined);
    setSuccess(false);
    try {
      await transferAdminExamExecution(accessToken, { ...payload, ...(password ? { reauth_password: password } : {}) }, idem.current.key);
      setSuccess(true);
      setTarget('');
      setReason('');
      setConfirmed(false);
      setRevision((value) => value + 1);
    } catch (err) {
      if (err instanceof InsforgeApiError && ['EXAM_TRANSFER_TARGET_UNAVAILABLE', 'EXAM_TRANSFER_TARGET_REAUTH_REQUIRED', 'EXAM_TRANSFER_TARGET_ALREADY_USED'].includes(err.code)) {
        setError({ title: 'Sesi tujuan perlu diperbarui.', hint: destinationLoginHelp });
      } else {
        setError(extractAdminErrorInfo(err));
      }
    } finally {
      setPassword('');
      setSending(false);
    }
  }

  return (
    <NativeDialog open onOpenChange={(open) => { if (!open && !sending) onClose(); }} title="Sesi & Perangkat"
      description={`Sesi login dan hak pelaksanaan ujian untuk ${targetName}.`}>
      <div className="space-y-3 text-sm">
        {error && <p role="alert">{error.title} {error.hint}</p>}
        {success && <p role="status">Hak pelaksanaan sudah dipindahkan. Buka Persiapan di perangkat tujuan dan lanjutkan ujian yang sama.</p>}
        {!context && !error && <p role="status">Memeriksa sesi dan status ujian…</p>}
        {context?.state === 'NO_ACTIVE_EXAM' && <p>Tidak ada ujian aktif. Siswa dapat masuk dari perangkat lain.</p>}
        {differentAttempt && <p role="alert">Upaya pada pemantauan sudah berubah. Muat ulang pemantauan sebelum memilih perangkat tujuan.</p>}
        {context && ['STUDENT_UNAVAILABLE', 'EXAM_STATE_UNVERIFIED'].includes(context.state) && <p>Status siswa atau ujian belum dapat diverifikasi.</p>}
        {attempt && <p>Ujian aktif · {attempt.sesi_id ?? attempt.paket_id} · {attempt.deadline_at ? `Tenggat ${waktu.format(new Date(attempt.deadline_at))} WIB` : 'Tenggat belum tersedia'}</p>}
        {context?.sessions.length ? <ul className="space-y-1.5">
          {context.sessions.map((session) => <li key={session.session_id} className="border-b pb-1.5">
            {session.client_type} · {session.session_id.slice(-8)} · Aktif {waktu.format(new Date(session.last_seen_at))} WIB
            {session.session_id === attempt?.owner_session_id ? ' · Pemilik ujian' : ' · Sesi login'}
          </li>)}
        </ul> : null}
        {attempt && !destinations.length && <p>{destinationLoginHelp}</p>}
        {attempt && destinations.length > 0 && <form className="space-y-2.5" onSubmit={(event) => { event.preventDefault(); void submit(); }}>
          <Label htmlFor={id + '-target'}>Sesi tujuan</Label>
          <Select id={id + '-target'} value={target} onChange={(event) => setTarget(event.target.value)} required>
            <option value="">Pilih sesi terbaru</option>
            {destinations.map((session) => <option key={session.session_id} value={session.session_id}>
              {session.client_type} · {session.session_id.slice(-8)} · {waktu.format(new Date(session.created_at))} WIB
            </option>)}
          </Select>
          <Label htmlFor={id + '-reason'}>Alasan pemindahan</Label>
          <Input id={id + '-reason'} required minLength={8} maxLength={500} value={reason} onChange={(event) => setReason(event.target.value)} />
          <Label htmlFor={id + '-reauth'}>Kata sandi Admin untuk autentikasi ulang</Label>
          <Input id={id + '-reauth'} type="password" autoComplete="current-password" value={password} onChange={(event) => setPassword(event.target.value)} />
          <p>Jawaban yang sudah diakui server dan tenggat tetap berlaku. Jika memungkinkan, sinkronkan perangkat lama dulu. Draf lokal yang belum tersinkron tidak dijamin pulih.</p>
          <label className="flex items-start gap-2"><input type="checkbox" checked={confirmed} onChange={(event) => setConfirmed(event.target.checked)} />
            Saya sudah memeriksa identitas siswa dan sesi tujuan.
          </label>
          <Button type="submit" disabled={!confirmed || !targetExists || reason.trim().length < 8} loading={sending}>Pindahkan Perangkat Ujian</Button>
        </form>}
        <Button type="button" variant="outline" disabled={sending} onClick={() => { setSuccess(false); setRevision((value) => value + 1); }}>Periksa Ulang</Button>
      </div>
    </NativeDialog>
  );
}
