import { callInsforgeRpc } from '@/lib/insforge';

/** SL6 F17 — exam-period duplication (server step 31; preview by default, DRAFT only). */
export interface PeriodDuplicateResult {
  dry_run: boolean;
  source_period_id: string;
  new_period_id: string;
  new_status: 'DRAFT';
  will_copy: { period_configuration: number; sessions: number; session_day_offset: number; fresh_entrance_tokens: boolean };
  not_copied: { participants: number; proctor_assignments: number; attempts: number; results: number; question_packages: number; incidents: number };
  session_id_conflicts: number;
  created_sessions: Array<{ sesi_id: string; tanggal: string; jam_mulai: string }>;
  activated: false;
  server_now: string;
}

async function duplicateExamPeriodRpc(
  accessToken: string,
  args: {
    sourcePeriodId: string;
    newPeriodId: string;
    namaPeriode: string;
    academicYear: string;
    semester: 'GANJIL' | 'GENAP' | 'LAINNYA';
    examType: string;
    dayOffset: number;
    copySessions?: boolean;
    dryRun: boolean;
  }
): Promise<PeriodDuplicateResult> {
  return callInsforgeRpc<PeriodDuplicateResult>('rpc_sl6_admin_duplicate_exam_period', accessToken, {
    p_source_period_id: args.sourcePeriodId,
    p_new_period_id: args.newPeriodId,
    p_nama_periode: args.namaPeriode,
    p_academic_year: args.academicYear,
    p_semester: args.semester,
    p_exam_type: args.examType,
    p_day_offset: Math.max(-730, Math.min(730, Math.round(args.dayOffset))),
    p_copy_sessions: args.copySessions ?? true,
    p_dry_run: args.dryRun,
  });
}

/** Read-only preview through the dedicated server entry point (forces a dry run; no ACX/idempotency). */
export function previewExamPeriodDuplicateRpc(accessToken: string, args: Omit<Parameters<typeof duplicateExamPeriodRpc>[1], 'dryRun'>) {
  return callInsforgeRpc<PeriodDuplicateResult>('rpc_sl6_admin_preview_exam_period_duplicate', accessToken, {
    p_source_period_id: args.sourcePeriodId,
    p_new_period_id: args.newPeriodId,
    p_nama_periode: args.namaPeriode,
    p_academic_year: args.academicYear,
    p_semester: args.semester,
    p_exam_type: args.examType,
    p_day_offset: Math.max(-730, Math.min(730, Math.round(args.dayOffset))),
    p_copy_sessions: args.copySessions ?? true,
  });
}

/** Confirmed staff mutation: creates the DRAFT period (+ DRAFT sessions). Must run inside an ACX confirmation scope. */
export function createExamPeriodDuplicateRpc(accessToken: string, args: Omit<Parameters<typeof duplicateExamPeriodRpc>[1], 'dryRun'>) {
  return duplicateExamPeriodRpc(accessToken, { ...args, dryRun: false });
}
