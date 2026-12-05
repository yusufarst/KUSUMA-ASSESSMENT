import type {
  ItemAnalysisParticipantRow,
  ItemAnalysisQuestionMeta,
  PackageItemAnalysisPayload,
} from '@/lib/l41Api';
import type { QuestionType } from '@/types/domain';

export interface OptionSelectionStat {
  option: 'A' | 'B' | 'C' | 'D' | 'E' | 'KOSONG';
  count: number;
  ratePct: number;
}

export interface StatementAccuracyStat {
  statementNo: number;
  expected: string;
  correctCount: number;
  totalCount: number;
  accuracyPct: number;
}

export interface QuestionItemAnalysisResult {
  questionId: string;
  idSoal: string;
  urutan: number;
  jenisSoal: QuestionType;
  poin: number;
  bonusActive: boolean;
  revisionCount: number;
  sampleSize: number;
  difficultyP: number | null;
  discriminationD: number | null;
  itemTotalR: number | null;
  difficultyLabel: 'MUDAH' | 'SEDANG' | 'SUKAR' | 'BELUM CUKUP';
  qualityFlag: 'BAIK' | 'CUKUP' | 'PERLU TINJAUAN' | 'SAMPEL MINIM';
  optionRates: OptionSelectionStat[];
  pgkBreakdown?: {
    fullPct: number;
    partialPct: number;
    zeroPct: number;
    optionSelectionPct: Record<'A' | 'B' | 'C' | 'D' | 'E', number>;
  };
  statementRates?: StatementAccuracyStat[];
}

export interface PackageItemAnalysisSummary {
  totalFinalized: number;
  inProgressCount: number;
  smallSample: boolean;
  smallSampleMessage: string | null;
  items: QuestionItemAnalysisResult[];
}

function pearsonCorrelation(xs: readonly number[], ys: readonly number[]): number | null {
  const n = xs.length;
  if (n < 3 || ys.length !== n) return null;
  let sumX = 0;
  let sumY = 0;
  for (let i = 0; i < n; i += 1) {
    sumX += xs[i]!;
    sumY += ys[i]!;
  }
  const meanX = sumX / n;
  const meanY = sumY / n;
  let num = 0;
  let denX = 0;
  let denY = 0;
  for (let i = 0; i < n; i += 1) {
    const dx = xs[i]! - meanX;
    const dy = ys[i]! - meanY;
    num += dx * dy;
    denX += dx * dx;
    denY += dy * dy;
  }
  const den = Math.sqrt(denX * denY);
  if (!Number.isFinite(den) || den <= 1e-12) return null;
  const r = num / den;
  if (!Number.isFinite(r)) return null;
  return Number(Math.max(-1, Math.min(1, r)).toFixed(3));
}

function splitPgkTokens(raw: string | null | undefined): string[] {
  if (!raw) return [];
  const trimmed = raw.trim().toUpperCase();
  if (!trimmed) return [];
  if (trimmed.startsWith('[')) {
    try {
      const parsed: unknown = JSON.parse(trimmed);
      if (Array.isArray(parsed)) {
        return parsed.map((x) => String(x ?? '').trim().toUpperCase()).filter((x) => /^[A-E]$/.test(x));
      }
    } catch {
      // fallback below
    }
  }
  return trimmed
    .split(/[^A-E]+/)
    .map((x) => x.trim())
    .filter((x) => /^[A-E]$/.test(x));
}

function splitBsTokens(raw: string | null | undefined): string[] {
  if (!raw) return [];
  const trimmed = raw.trim().toUpperCase();
  if (!trimmed) return [];
  if (trimmed.startsWith('[')) {
    try {
      const parsed: unknown = JSON.parse(trimmed);
      if (Array.isArray(parsed)) {
        return parsed.map((x) => String(x ?? '').trim().toUpperCase());
      }
    } catch {
      // fallback below
    }
  }
  return trimmed
    .split(/[;|,\s]+/)
    .map((x) => x.trim())
    .filter(Boolean);
}

function computeUnitCredit(
  q: ItemAnalysisQuestionMeta,
  p: ItemAnalysisParticipantRow
): number {
  const entry = p.items?.[q.id_soal];
  if (!entry) return 0;
  const maxPts = Number(entry.mp || q.poin || 1);
  if (maxPts <= 0) return 0;
  const earned = Number(entry.ep || 0);
  return Math.max(0, Math.min(1, earned / maxPts));
}

/**
 * FD-GRU-03: Pure classical test theory (CTT) item analysis helper.
 * Read-only over fetched finalized attempts (zero mutation), safe for small samples and zero variance.
 */
export function computePackageItemAnalysis(
  payload: Pick<PackageItemAnalysisPayload, 'questions' | 'participants' | 'in_progress_count'>
): PackageItemAnalysisSummary {
  const sortedParticipants = [...payload.participants].sort(
    (a, b) => Number(b.nilai) - Number(a.nilai) || a.attempt_id.localeCompare(b.attempt_id)
  );
  const n = sortedParticipants.length;
  const smallSample = n < 15;
  const k = n >= 4 ? Math.max(1, Math.round(n * 0.27)) : 0;
  const upperGroup = k > 0 ? sortedParticipants.slice(0, k) : [];
  const lowerGroup = k > 0 ? sortedParticipants.slice(n - k) : [];
  const totalScores = sortedParticipants.map((p) => Number(p.nilai) || 0);

  const items: QuestionItemAnalysisResult[] = [...payload.questions]
    .sort((a, b) => a.urutan - b.urutan || a.id_soal.localeCompare(b.id_soal, 'id'))
    .map((q) => {
      const unitScores = sortedParticipants.map((p) => computeUnitCredit(q, p));
      const difficultyP =
        n > 0 ? Number((unitScores.reduce((acc, s) => acc + s, 0) / n).toFixed(3)) : null;

      let discriminationD: number | null = null;
      if (k > 0) {
        const uMean =
          upperGroup.reduce((acc, p) => acc + computeUnitCredit(q, p), 0) / upperGroup.length;
        const lMean =
          lowerGroup.reduce((acc, p) => acc + computeUnitCredit(q, p), 0) / lowerGroup.length;
        discriminationD = Number((uMean - lMean).toFixed(3));
      }

      const itemTotalR = n >= 3 ? pearsonCorrelation(unitScores, totalScores) : null;

      const difficultyLabel: QuestionItemAnalysisResult['difficultyLabel'] =
        difficultyP === null
          ? 'BELUM CUKUP'
          : difficultyP > 0.8
            ? 'MUDAH'
            : difficultyP < 0.3
              ? 'SUKAR'
              : 'SEDANG';

      let qualityFlag: QuestionItemAnalysisResult['qualityFlag'] = 'SAMPEL MINIM';
      if (n >= 15) {
        const disc = itemTotalR ?? discriminationD ?? 0;
        qualityFlag = disc < 0.15 ? 'PERLU TINJAUAN' : disc >= 0.3 ? 'BAIK' : 'CUKUP';
      }

      const optionCounts: Record<'A' | 'B' | 'C' | 'D' | 'E' | 'KOSONG', number> = {
        A: 0,
        B: 0,
        C: 0,
        D: 0,
        E: 0,
        KOSONG: 0,
      };
      let pgkFull = 0;
      let pgkPartial = 0;
      let pgkZero = 0;

      const keyTokensBs = q.jenis_soal === 'BS' ? splitBsTokens(q.kunci_jawaban) : [];
      const bsCorrectCounts = keyTokensBs.map(() => 0);

      for (const p of sortedParticipants) {
        const entry = p.items?.[q.id_soal];
        const rawAns = entry?.ans ?? '';
        if (q.jenis_soal === 'PG') {
          const clean = rawAns.trim().toUpperCase();
          if (clean === 'A' || clean === 'B' || clean === 'C' || clean === 'D' || clean === 'E') {
            optionCounts[clean] += 1;
          } else {
            optionCounts.KOSONG += 1;
          }
        } else if (q.jenis_soal === 'PGK') {
          const picked = new Set(splitPgkTokens(rawAns));
          for (const opt of picked) {
            if (opt === 'A' || opt === 'B' || opt === 'C' || opt === 'D' || opt === 'E') {
              optionCounts[opt] += 1;
            }
          }
          if (picked.size === 0) optionCounts.KOSONG += 1;
          const uc = computeUnitCredit(q, p);
          if (uc >= 0.999) pgkFull += 1;
          else if (uc > 0) pgkPartial += 1;
          else pgkZero += 1;
        } else if (q.jenis_soal === 'BS') {
          const studentTokens = splitBsTokens(rawAns);
          if (studentTokens.length === 0) optionCounts.KOSONG += 1;
          keyTokensBs.forEach((expected, idx) => {
            if ((studentTokens[idx] ?? '') === expected) {
              bsCorrectCounts[idx] = (bsCorrectCounts[idx] ?? 0) + 1;
            }
          });
        }
      }

      const pct = (count: number) => (n > 0 ? Number(((count / n) * 100).toFixed(1)) : 0);
      const optionRates: OptionSelectionStat[] = (['A', 'B', 'C', 'D', 'E', 'KOSONG'] as const).map(
        (option) => ({
          option,
          count: optionCounts[option],
          ratePct: pct(optionCounts[option]),
        })
      );

      const pgkBreakdown =
        q.jenis_soal === 'PGK'
          ? {
              fullPct: pct(pgkFull),
              partialPct: pct(pgkPartial),
              zeroPct: pct(pgkZero),
              optionSelectionPct: {
                A: pct(optionCounts.A),
                B: pct(optionCounts.B),
                C: pct(optionCounts.C),
                D: pct(optionCounts.D),
                E: pct(optionCounts.E),
              },
            }
          : undefined;

      const statementRates: StatementAccuracyStat[] | undefined =
        q.jenis_soal === 'BS' && keyTokensBs.length > 0
          ? keyTokensBs.map((expected, idx) => ({
              statementNo: idx + 1,
              expected,
              correctCount: bsCorrectCounts[idx] ?? 0,
              totalCount: n,
              accuracyPct: pct(bsCorrectCounts[idx] ?? 0),
            }))
          : undefined;

      return {
        questionId: q.question_id,
        idSoal: q.id_soal,
        urutan: q.urutan,
        jenisSoal: q.jenis_soal,
        poin: Number(q.poin) || 1,
        bonusActive: Boolean(q.bonus_active),
        revisionCount: Number(q.revision_count) || 0,
        sampleSize: n,
        difficultyP,
        discriminationD,
        itemTotalR,
        difficultyLabel,
        qualityFlag,
        optionRates,
        pgkBreakdown,
        statementRates,
      };
    });

  return {
    totalFinalized: n,
    inProgressCount: payload.in_progress_count,
    smallSample,
    smallSampleMessage: smallSample
      ? `Sampel masih kecil (N = ${n}, disarankan minimal 15 peserta selesai). Indeks daya pembeda dan korelasi butir-total bersifat indikatif.`
      : null,
    items,
  };
}
