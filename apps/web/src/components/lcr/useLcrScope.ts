import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { listAdminPackages, listAdminQuestions } from '@/lib/adminApi';
import { normalizeQuestionTypeClient, stripHtmlToPlainText } from '@/lib/questionSanitizer';
import { sl5ErrorMessage } from '@/lib/sl5/sl5Http';
import {
  packagesForSubject,
  resolveAllowedSubjects,
  type LcrDataSource,
  type LcrPackageOption,
  type LcrQuestionOption,
  type StaffScoringRole,
  type SubjectOption,
} from './lcrModel';

/**
 * Default catalog loader: the same staff package/question listing the Bank Soal pages use (read-only). The token is
 * read at call time so a background token refresh never resets the caller's selection or draft.
 */
export function createDefaultLcrDataSource(getAccessToken: () => string, role: StaffScoringRole): LcrDataSource {
  const teacherMode = role === 'GURU';
  return {
    listPackages: async () => {
      const list = await listAdminPackages(getAccessToken(), { teacherMode });
      return list.map(
        (p): LcrPackageOption => ({
          paket_id: p.paket_id,
          nama_paket: p.nama_paket,
          mapel: p.mapel,
          status: p.status,
          show_score_after_submit: Boolean(p.show_score_after_submit),
          active_attempt_count: Number(p.active_attempt_count) || 0,
          total_question_count: Number(p.total_question_count) || 0,
        })
      );
    },
    listQuestions: async (paketId: string) => {
      const payload = await listAdminQuestions(getAccessToken(), paketId, { teacherMode });
      return payload.questions.map(
        (q): LcrQuestionOption => ({
          id_soal: q.id_soal,
          urutan: Number(q.urutan) || 0,
          jenis_soal: normalizeQuestionTypeClient(q.jenis_soal),
          status: q.status,
          snippet: stripHtmlToPlainText(q.pertanyaan_html || '').slice(0, 90),
        })
      );
    },
  };
}

export interface ScopedSelection {
  loading: boolean;
  error: string | null;
  reload: () => void;
  subjects: SubjectOption[];
  subject: string;
  setSubject: (key: string) => void;
  packages: LcrPackageOption[];
  paketId: string;
  setPaketId: (paketId: string) => void;
  selectedPackage: LcrPackageOption | null;
}

/**
 * Loads the package catalog once and exposes a subject → package selection limited to the caller's scope
 * (ADMIN: all subjects; GURU: officially assigned subjects only).
 */
export function useScopedSelection(params: {
  role: StaffScoringRole;
  assignedMapel: readonly string[];
  dataSource: LcrDataSource;
}): ScopedSelection {
  const { role, assignedMapel, dataSource } = params;
  const [catalog, setCatalog] = useState<LcrPackageOption[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [subject, setSubjectState] = useState('');
  const [paketId, setPaketId] = useState('');
  const [reloadSeq, setReloadSeq] = useState(0);

  useEffect(() => {
    let active = true;
    setLoading(true);
    setError(null);
    dataSource
      .listPackages()
      .then((list) => {
        if (active) setCatalog(list);
      })
      .catch((err: unknown) => {
        if (active) {
          setCatalog([]);
          setError(sl5ErrorMessage(err, 'Daftar paket soal gagal dimuat.'));
        }
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
    };
  }, [dataSource, reloadSeq]);

  const assignedKey = assignedMapel.join('|');
  const subjects = useMemo(
    () => resolveAllowedSubjects(role, assignedKey ? assignedKey.split('|') : [], catalog),
    [role, assignedKey, catalog]
  );

  const effectiveSubject = subjects.some((s) => s.key === subject) ? subject : (subjects[0]?.key ?? '');
  const packages = useMemo(
    () => (effectiveSubject ? packagesForSubject(catalog, effectiveSubject) : []),
    [catalog, effectiveSubject]
  );
  const effectivePaket = packages.some((p) => p.paket_id === paketId) ? paketId : '';
  const selectedPackage = packages.find((p) => p.paket_id === effectivePaket) ?? null;

  const setSubject = useCallback((key: string) => {
    setSubjectState(key);
    setPaketId('');
  }, []);

  return {
    loading,
    error,
    reload: () => setReloadSeq((n) => n + 1),
    subjects,
    subject: effectiveSubject,
    setSubject,
    packages,
    paketId: effectivePaket,
    setPaketId,
    selectedPackage,
  };
}

export function usePackageQuestions(
  dataSource: LcrDataSource,
  paketId: string
): { questions: LcrQuestionOption[]; loading: boolean; error: string | null; reload: () => void } {
  const [questions, setQuestions] = useState<LcrQuestionOption[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [seq, setSeq] = useState(0);

  useEffect(() => {
    if (!paketId) {
      setQuestions([]);
      setError(null);
      return;
    }
    let active = true;
    setLoading(true);
    setError(null);
    dataSource
      .listQuestions(paketId)
      .then((list) => {
        if (active) setQuestions([...list].sort((a, b) => a.urutan - b.urutan || a.id_soal.localeCompare(b.id_soal, 'id')));
      })
      .catch((err: unknown) => {
        if (active) {
          setQuestions([]);
          setError(sl5ErrorMessage(err, 'Daftar soal gagal dimuat.'));
        }
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
    };
  }, [dataSource, paketId, seq]);

  return { questions, loading, error, reload: () => setSeq((n) => n + 1) };
}

/** Latest access token without making it a dependency of loaders (token refresh must not reset the UI). */
export function useLatestToken(accessToken: string): () => string {
  const ref = useRef(accessToken);
  useEffect(() => {
    ref.current = accessToken;
  }, [accessToken]);
  return useCallback(() => ref.current, []);
}

/** Synchronous re-entrancy guard for operational actions (duplicate-click protection beyond `disabled`). */
export function useSingleFlight(): <T>(fn: () => Promise<T>) => Promise<T | undefined> {
  const busyRef = useRef(false);
  return useCallback(async <T,>(fn: () => Promise<T>): Promise<T | undefined> => {
    if (busyRef.current) return undefined;
    busyRef.current = true;
    try {
      return await fn();
    } finally {
      busyRef.current = false;
    }
  }, []);
}
