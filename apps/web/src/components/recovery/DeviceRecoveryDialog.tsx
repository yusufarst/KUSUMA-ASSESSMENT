import { useEffect, useState } from 'react';
import { AdminExamDevicesDialog } from '@/components/admin/AdminExamDevicesDialog';
import { NativeDialog } from '@/components/ui/dialog';
import { InsforgeApiError } from '@/lib/insforge';
import { fetchAttemptRecoveryContext } from '@/lib/sl6/recoveryApi';

interface DeviceRecoveryDialogProps {
  open: boolean;
  accessToken: string;
  attemptId: string | null;
  participantName: string;
  onClose: () => void;
}

export function DeviceRecoveryDialog({ open, accessToken, attemptId, participantName, onClose }: DeviceRecoveryDialogProps) {
  const [lookup, setLookup] = useState<{ attemptId: string; userId?: string; error?: string }>();

  useEffect(() => {
    if (!open || !attemptId) {
      setLookup(undefined);
      return;
    }
    let current = true;
    void fetchAttemptRecoveryContext(accessToken, attemptId)
      .then((context) => {
        if (!current) return;
        setLookup(context.student_user_id ? { attemptId, userId: context.student_user_id } : {
          attemptId, error: 'Akun peserta belum dapat dipastikan untuk upaya ini.',
        });
      })
      .catch((err) => {
        if (current) setLookup({ attemptId, error: err instanceof InsforgeApiError ? err.userMessage : 'Upaya peserta tidak dapat dimuat.' });
      });
    return () => { current = false; };
  }, [open, attemptId, accessToken]);

  const selected = lookup?.attemptId === attemptId && open ? lookup : undefined;
  if (selected?.userId && attemptId) {
    return <AdminExamDevicesDialog key={attemptId} accessToken={accessToken} targetUserId={selected.userId}
      targetName={participantName} expectedAttemptId={attemptId} onClose={onClose} />;
  }
  return <NativeDialog open={open} onOpenChange={(value) => { if (!value) onClose(); }}
    title="Sesi & Perangkat" description={participantName}>
    {selected?.error ? <p role="alert">{selected.error}</p> : <p role="status">Memeriksa akun dan upaya ujian…</p>}
  </NativeDialog>;
}
