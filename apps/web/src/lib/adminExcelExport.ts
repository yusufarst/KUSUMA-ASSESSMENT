import type { Cell, Row, SheetData } from 'write-excel-file/universal';
import {
  compareGroupRoomsNumerically,
  compareSessionsChronologically,
  compareStudentsCanonically,
} from '@/lib/canonicalSort';
import { sanitizeSpreadsheetTextCell, yieldToMainThread } from '@/lib/excelSecurity';
import { callInsforgeRpc, fetchAllInsforgeRecords } from '@/lib/insforge';
import {
  normalizeAnswerKeyClient,
  stripHtmlToPlainText,
} from '@/lib/questionSanitizer';
import type { AdminQuestionRecord } from '@/lib/adminApi';
import type { QuestionType } from '@/types/domain';

export interface ExportableExamResultRow {
  id_hasil: string;
  attempt_id: string;
  mode: 'OFFICIAL' | 'PRACTICE';
  sesi_id: string | null;
  paket_id: string;
  id_siswa: string;
  nis: string;
  nama: string;
  kelas: string;
  mapel: string;
  ruang_id: string | null;
  period_id?: string | null;
  waktu_mulai: string;
  waktu_selesai: string;
  jumlah_benar: number;
  jumlah_salah: number;
  tidak_dijawab: number;
  nilai: number;
  status: 'SELESAI' | 'DIBERHENTIKAN';
}

export interface ExportableViolationLogRow {
  id_pelanggaran: string;
  created_at: string;
  sesi_id: string | null;
  paket_id: string;
  id_siswa: string;
  nama: string;
  kelas: string;
  mapel: string;
  ruang_id: string | null;
  period_id?: string | null;
  jenis: string;
  tingkat: string;
  keterangan: string;
  tindakan: string;
}

export interface RawExportExamAnswerRow {
  attempt_id: string;
  id_soal: string;
  answer_json: { value?: string; values?: string[] } | null;
  legacy_answer: string | null;
}

export interface SixSheetExportProgress {
  stage: 'FETCHING' | 'BUILDING' | 'WRITING' | 'DONE';
  processed: number;
  total: number;
  message: string;
}

function formatWibDateTime(iso: string | null | undefined): string {
  if (!iso) return '';
  const dt = new Date(iso);
  if (Number.isNaN(dt.getTime())) return String(iso);
  try {
    return new Intl.DateTimeFormat('id-ID', {
      timeZone: 'Asia/Jakarta',
      day: '2-digit',
      month: '2-digit',
      year: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hour12: false,
    })
      .format(dt)
      .replaceAll('.', ':');
  } catch {
    return iso;
  }
}

function formatIsoTimestampWib(iso: string | null | undefined): string {
  if (!iso) return '';
  const dt = new Date(iso);
  if (Number.isNaN(dt.getTime())) return String(iso);
  try {
    const parts = new Intl.DateTimeFormat('en-CA', {
      timeZone: 'Asia/Jakarta',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hour12: false,
    }).formatToParts(dt);
    const get = (t: string) => parts.find((p) => p.type === t)?.value ?? '00';
    return `${get('year')}-${get('month')}-${get('day')} ${get('hour')}:${get('minute')}:${get('second')}`;
  } catch {
    return iso;
  }
}

/**
 * Mirrors PostgreSQL `normalize_student_answer` + `is_answer_blank` (HIGH-04 BS blank = KOSONG).
 */
export function normalizeStudentAnswerForExport(
  jenis: QuestionType,
  answerJson: { value?: string; values?: string[] } | null | undefined,
  legacyAnswer: string | null | undefined
): string {
  if (answerJson && typeof answerJson === 'object') {
    if (jenis === 'PG' && typeof answerJson.value === 'string') {
      return normalizeAnswerKeyClient('PG', answerJson.value);
    }
    if (jenis === 'PGK') {
      if (Array.isArray(answerJson.values)) {
        return Array.from(
          new Set(
            answerJson.values
              .map((v) => String(v ?? '').trim().toUpperCase())
              .filter((v) => v && v !== '-')
          )
        )
          .sort()
          .join(',');
      }
      if (typeof answerJson.value === 'string') {
        return normalizeAnswerKeyClient('PGK', answerJson.value);
      }
    }
    if (jenis === 'BS') {
      if (Array.isArray(answerJson.values)) {
        return answerJson.values
          .map((raw) => {
            const up = String(raw ?? '').trim().toUpperCase();
            if (up === 'B' || up === 'BENAR' || up === 'T' || up === 'TRUE') return 'B';
            if (up === 'S' || up === 'SALAH' || up === 'F' || up === 'FALSE') return 'S';
            return '-';
          })
          .join(',');
      }
      if (typeof answerJson.value === 'string') {
        return normalizeAnswerKeyClient('BS', answerJson.value);
      }
    }
  }
  return normalizeAnswerKeyClient(jenis, legacyAnswer ?? '');
}

export function isNormalizedAnswerBlank(jenis: QuestionType, normalized: string): boolean {
  const val = normalized.trim();
  if (!val || val === '-') return true;
  if (jenis === 'BS' || jenis === 'PGK') {
    return val.split(',').every((part) => {
      const clean = part.trim();
      return !clean || clean === '-';
    });
  }
  return false;
}

export function evaluateAnswerComparisonForExport(
  jenis: QuestionType,
  normalizedAnswer: string,
  normalizedKey: string
): 'BENAR' | 'SALAH' | 'KOSONG' {
  if (isNormalizedAnswerBlank(jenis, normalizedAnswer)) {
    return 'KOSONG';
  }
  if (jenis === 'BS') {
    const aParts = normalizedAnswer.split(',');
    const kParts = normalizedKey.split(',');
    if (
      kParts.length > 0 &&
      aParts.length > kParts.length &&
      aParts.slice(kParts.length).every((part) => part === '-')
    ) {
      return aParts.slice(0, kParts.length).join(',') === normalizedKey ? 'BENAR' : 'SALAH';
    }
  }
  return normalizedAnswer === normalizedKey ? 'BENAR' : 'SALAH';
}

const strCell = (val: unknown): Cell => ({
  value: sanitizeSpreadsheetTextCell(val),
  type: String,
});

const hdrCell = (val: string): Cell => ({
  value: sanitizeSpreadsheetTextCell(val),
  type: String,
  fontWeight: 'bold',
});

const numCell = (val: number): Cell => ({
  value: Number.isFinite(val) ? val : 0,
  type: Number,
});

export async function exportPackageQuestionsXlsx(
  questions: AdminQuestionRecord[],
  paketId: string
): Promise<Blob> {
  const { default: writeXlsxFile } = await import('write-excel-file/universal');
  const rows: SheetData = [
    [
      hdrCell('paket_id'),
      hdrCell('id_soal'),
      hdrCell('jenis_soal'),
      hdrCell('pertanyaan'),
      hdrCell('opsi_a'),
      hdrCell('opsi_b'),
      hdrCell('opsi_c'),
      hdrCell('opsi_d'),
      hdrCell('opsi_e'),
      hdrCell('kunci_jawaban'),
      hdrCell('poin'),
      hdrCell('status'),
    ],
    ...questions.map((q) => [
      strCell(q.paket_id || paketId),
      strCell(q.id_soal),
      strCell(q.jenis_soal),
      strCell(q.pertanyaan_html),
      strCell(q.opsi_a),
      strCell(q.opsi_b),
      strCell(q.opsi_c),
      strCell(q.opsi_d),
      strCell(q.opsi_e),
      strCell(q.kunci_jawaban),
      numCell(Number(q.poin) || 1),
      strCell(q.status),
    ]),
  ];

  const ret = await writeXlsxFile(rows, { sheet: 'SOAL' });
  return ret.toBlob();
}

export async function buildSixSheetAnalysisWorkbook(args: {
  accessToken: string;
  results: ExportableExamResultRow[];
  violations: ExportableViolationLogRow[];
  periodId?: string;
  signal?: AbortSignal;
  onProgress?: (p: SixSheetExportProgress) => void;
}): Promise<{ blob: Blob; sheetNames: string[]; excludedViolationCount: number }> {
  const { accessToken, results: rawResults, violations, periodId, signal, onProgress } = args;
  if (rawResults.length === 0) {
    throw new Error('Tidak ada data hasil ujian yang sesuai dengan filter untuk diekspor.');
  }
  if (periodId !== undefined && rawResults.some((row) => row.period_id !== periodId)) {
    throw new Error('Cakupan hasil tidak cocok dengan ujian yang dipilih. Periksa kembali hasil sebelum mengekspor.');
  }
  const resultScope = new Set(rawResults.map((row) => JSON.stringify([row.sesi_id, row.paket_id, row.id_siswa, row.ruang_id])));
  const applicableViolations = periodId === undefined ? violations : violations.filter((row) =>
    row.period_id === periodId && resultScope.has(JSON.stringify([row.sesi_id, row.paket_id, row.id_siswa, row.ruang_id]))
  );
  const results = [...rawResults].sort(
    (a, b) =>
      compareSessionsChronologically({ sesi_id: a.sesi_id }, { sesi_id: b.sesi_id }) ||
      compareGroupRoomsNumerically({ ruang_id: a.ruang_id }, { ruang_id: b.ruang_id }) ||
      compareStudentsCanonically(a, b)
  );

  onProgress?.({
    stage: 'FETCHING',
    processed: 0,
    total: results.length,
    message: 'Memuat bank soal resmi dan rekaman jawaban peserta...',
  });

  const packageIds = Array.from(new Set(results.map((r) => r.paket_id).filter(Boolean)));
  const allQuestions: AdminQuestionRecord[] = [];
  for (const pid of packageIds) {
    await yieldToMainThread(signal);
    const qRows = await callInsforgeRpc<AdminQuestionRecord[]>('rpc_admin_list_questions', accessToken, {
      p_paket_id: pid,
    });
    if (Array.isArray(qRows)) {
      allQuestions.push(
        ...qRows
          .filter((q) => q.paket_id === pid && q.status === 'AKTIF')
          .sort((a, b) => a.urutan - b.urutan || a.id_soal.localeCompare(b.id_soal, 'id'))
      );
    }
  }

  const questionsByPackage = new Map<string, AdminQuestionRecord[]>();
  for (const q of allQuestions) {
    const arr = questionsByPackage.get(q.paket_id) ?? [];
    arr.push(q);
    questionsByPackage.set(q.paket_id, arr);
  }

  // Fetch answers per attempt batch
  const attemptIds = Array.from(new Set(results.map((r) => r.attempt_id).filter(Boolean)));
  const answersByAttemptQuestion = new Map<string, RawExportExamAnswerRow>();
  const BATCH_SIZE = 40;
  for (let i = 0; i < attemptIds.length; i += BATCH_SIZE) {
    await yieldToMainThread(signal);
    const slice = attemptIds.slice(i, i + BATCH_SIZE);
    const inList = slice.map((id) => `"${id.replace(/"/g, '')}"`).join(',');
    const rows = await fetchAllInsforgeRecords<RawExportExamAnswerRow>(
      `exam_answers?select=attempt_id,id_soal,answer_json,legacy_answer&attempt_id=in.(${encodeURIComponent(inList)})&order=attempt_id.asc,id_soal.asc`,
      accessToken,
      500
    );
    const selectedAttempts = new Set(slice);
    for (const row of rows) {
      if (!selectedAttempts.has(row.attempt_id)) continue;
      answersByAttemptQuestion.set(`${row.attempt_id}::${row.id_soal}`, row);
    }
  }

  // Sheet 1: Rekap Nilai (15 exact V3.12 columns)
  const rekapRows: SheetData = [
    [
      hdrCell('sesi_id'),
      hdrCell('paket_id'),
      hdrCell('id_siswa'),
      hdrCell('nis'),
      hdrCell('nama'),
      hdrCell('kelas'),
      hdrCell('mapel'),
      hdrCell('ruang_id'),
      hdrCell('jumlah_benar'),
      hdrCell('jumlah_salah'),
      hdrCell('tidak_dijawab'),
      hdrCell('nilai'),
      hdrCell('waktu_mulai'),
      hdrCell('waktu_selesai'),
      hdrCell('status'),
    ],
  ];

  // Sheet 2: Jawaban Detail (21 exact V3.12 columns)
  const detailRows: SheetData = [
    [
      hdrCell('sesi_id'),
      hdrCell('paket_id'),
      hdrCell('id_siswa'),
      hdrCell('nis'),
      hdrCell('nama'),
      hdrCell('kelas'),
      hdrCell('mapel'),
      hdrCell('ruang_id'),
      hdrCell('id_soal'),
      hdrCell('jenis_soal'),
      hdrCell('pertanyaan'),
      hdrCell('opsi_a'),
      hdrCell('opsi_b'),
      hdrCell('opsi_c'),
      hdrCell('opsi_d'),
      hdrCell('opsi_e'),
      hdrCell('jawaban_siswa'),
      hdrCell('kunci_jawaban'),
      hdrCell('status_jawaban'),
      hdrCell('poin_maksimal'),
      hdrCell('poin_diperoleh'),
    ],
  ];

  // Sheet 3: Matriks Jawaban
  const colKeys: string[] = [];
  for (const pid of packageIds) {
    for (const q of questionsByPackage.get(pid) ?? []) {
      colKeys.push(`${pid}::${q.id_soal}`);
    }
  }
  const matriksRows: SheetData = [
    [
      hdrCell('sesi_id'),
      hdrCell('paket_id'),
      hdrCell('id_siswa'),
      hdrCell('nis'),
      hdrCell('nama'),
      hdrCell('kelas'),
      hdrCell('mapel'),
      hdrCell('ruang_id'),
      ...colKeys.map((ck) => hdrCell(ck)),
    ],
  ];

  const statsMap = new Map<
    string,
    {
      paket_id: string;
      id_soal: string;
      jenis_soal: QuestionType;
      pertanyaan: string;
      answered: number;
      correct: number;
      wrong: number;
      blank: number;
      maxPoints: number;
    }
  >();

  for (let rIdx = 0; rIdx < results.length; rIdx += 1) {
    if (rIdx % 25 === 0) {
      onProgress?.({
        stage: 'BUILDING',
        processed: rIdx,
        total: results.length,
        message: `Menyusun analisis butir (${rIdx}/${results.length} peserta)...`,
      });
      await yieldToMainThread(signal);
    }

    const r = results[rIdx];
    const sesiCell = r.sesi_id || 'LATIHAN';
    const ruangCell = r.ruang_id || '-';
    const baseMeta: Row = [
      strCell(sesiCell),
      strCell(r.paket_id),
      strCell(r.id_siswa),
      strCell(r.nis || ''),
      strCell(r.nama),
      strCell(r.kelas),
      strCell(r.mapel),
      strCell(ruangCell),
    ];

    rekapRows.push([
      ...baseMeta,
      numCell(Number(r.jumlah_benar) || 0),
      numCell(Number(r.jumlah_salah) || 0),
      numCell(Number(r.tidak_dijawab) || 0),
      numCell(Number(r.nilai) || 0),
      strCell(formatWibDateTime(r.waktu_mulai)),
      strCell(formatWibDateTime(r.waktu_selesai)),
      strCell(r.status),
    ]);

    const pkgQuestions = questionsByPackage.get(r.paket_id) ?? [];
    const matrixMap = new Map<string, string>();

    for (const q of pkgQuestions) {
      const ansRow = answersByAttemptQuestion.get(`${r.attempt_id}::${q.id_soal}`);
      const normAns = ansRow
        ? normalizeStudentAnswerForExport(q.jenis_soal, ansRow.answer_json, ansRow.legacy_answer)
        : '';
      const normKey = normalizeAnswerKeyClient(q.jenis_soal, q.kunci_jawaban);
      const statusJawaban = evaluateAnswerComparisonForExport(q.jenis_soal, normAns, normKey);
      const poinMaks = Number(q.poin) || 1;
      const poinDidapat = statusJawaban === 'BENAR' ? poinMaks : 0;
      const displayedAnswer = statusJawaban === 'KOSONG' ? '' : normAns;

      detailRows.push([
        ...baseMeta,
        strCell(q.id_soal),
        strCell(q.jenis_soal),
        strCell(stripHtmlToPlainText(q.pertanyaan_html) || q.pertanyaan_html),
        strCell(q.opsi_a),
        strCell(q.opsi_b),
        strCell(q.opsi_c),
        strCell(q.opsi_d),
        strCell(q.opsi_e),
        strCell(displayedAnswer),
        strCell(normKey),
        strCell(statusJawaban),
        numCell(poinMaks),
        numCell(poinDidapat),
      ]);

      matrixMap.set(`${q.paket_id}::${q.id_soal}`, displayedAnswer);

      const statKey = `${q.paket_id}::${q.id_soal}`;
      let stat = statsMap.get(statKey);
      if (!stat) {
        stat = {
          paket_id: q.paket_id,
          id_soal: q.id_soal,
          jenis_soal: q.jenis_soal,
          pertanyaan: stripHtmlToPlainText(q.pertanyaan_html) || q.pertanyaan_html,
          answered: 0,
          correct: 0,
          wrong: 0,
          blank: 0,
          maxPoints: poinMaks,
        };
        statsMap.set(statKey, stat);
      }
      if (statusJawaban === 'KOSONG') {
        stat.blank += 1;
      } else {
        stat.answered += 1;
        if (statusJawaban === 'BENAR') stat.correct += 1;
        else stat.wrong += 1;
      }
    }

    matriksRows.push([
      ...baseMeta,
      ...colKeys.map((ck) => strCell(matrixMap.get(ck) ?? '')),
    ]);
  }

  // Sheet 4: Analisis Butir (11 exact V3.12 columns)
  const analisisRows: SheetData = [
    [
      hdrCell('paket_id'),
      hdrCell('id_soal'),
      hdrCell('jenis_soal'),
      hdrCell('pertanyaan'),
      hdrCell('jumlah_peserta'),
      hdrCell('menjawab'),
      hdrCell('benar'),
      hdrCell('salah'),
      hdrCell('kosong'),
      hdrCell('indeks_kesukaran_p (benar/jumlah peserta)'),
      hdrCell('poin_maksimal'),
    ],
  ];
  for (const stat of statsMap.values()) {
    const totalPeserta = results.filter((r) => r.paket_id === stat.paket_id).length;
    const difficultyP = totalPeserta > 0 ? Number((stat.correct / totalPeserta).toFixed(4)) : 0;
    analisisRows.push([
      strCell(stat.paket_id),
      strCell(stat.id_soal),
      strCell(stat.jenis_soal),
      strCell(stat.pertanyaan),
      numCell(totalPeserta),
      numCell(stat.answered),
      numCell(stat.correct),
      numCell(stat.wrong),
      numCell(stat.blank),
      numCell(difficultyP),
      numCell(stat.maxPoints),
    ]);
  }

  // Sheet 5: Bank Soal (12 exact V3.12 columns)
  const bankSoalRows: SheetData = [
    [
      hdrCell('paket_id'),
      hdrCell('id_soal'),
      hdrCell('jenis_soal'),
      hdrCell('pertanyaan'),
      hdrCell('opsi_a'),
      hdrCell('opsi_b'),
      hdrCell('opsi_c'),
      hdrCell('opsi_d'),
      hdrCell('opsi_e'),
      hdrCell('kunci_jawaban'),
      hdrCell('poin'),
      hdrCell('status'),
    ],
    ...allQuestions.map((q) => [
      strCell(q.paket_id),
      strCell(q.id_soal),
      strCell(q.jenis_soal),
      strCell(q.pertanyaan_html),
      strCell(q.opsi_a),
      strCell(q.opsi_b),
      strCell(q.opsi_c),
      strCell(q.opsi_d),
      strCell(q.opsi_e),
      strCell(q.kunci_jawaban),
      numCell(Number(q.poin) || 1),
      strCell(q.status),
    ]),
  ];

  // Sheet 6: Riwayat Pelanggaran (12 exact V3.12 columns)
  const riwayatRows: SheetData = [
    [
      hdrCell('timestamp'),
      hdrCell('sesi_id'),
      hdrCell('paket_id'),
      hdrCell('id_siswa'),
      hdrCell('nama'),
      hdrCell('kelas'),
      hdrCell('mapel'),
      hdrCell('ruang_id'),
      hdrCell('jenis'),
      hdrCell('tingkat'),
      hdrCell('keterangan'),
      hdrCell('tindakan'),
    ],
    ...applicableViolations.map((v) => [
      strCell(formatIsoTimestampWib(v.created_at)),
      strCell(v.sesi_id || 'LATIHAN'),
      strCell(v.paket_id),
      strCell(v.id_siswa),
      strCell(v.nama),
      strCell(v.kelas),
      strCell(v.mapel),
      strCell(v.ruang_id || '-'),
      strCell(v.jenis),
      strCell(v.tingkat),
      strCell(v.keterangan),
      strCell(v.tindakan),
    ]),
  ];

  onProgress?.({
    stage: 'WRITING',
    processed: results.length,
    total: results.length,
    message: 'Membuat berkas workbook .xlsx 6 sheet...',
  });
  await yieldToMainThread(signal);

  const { default: writeXlsxFile } = await import('write-excel-file/universal');
  const sheets = [
    { sheet: 'Rekap Nilai', data: rekapRows },
    { sheet: 'Jawaban Detail', data: detailRows },
    { sheet: 'Matriks Jawaban', data: matriksRows },
    { sheet: 'Analisis Butir', data: analisisRows },
    { sheet: 'Bank Soal', data: bankSoalRows },
    { sheet: 'Riwayat Pelanggaran', data: riwayatRows },
  ];

  const ret = await writeXlsxFile(sheets);
  const blob = await ret.toBlob();

  onProgress?.({
    stage: 'DONE',
    processed: results.length,
    total: results.length,
    message: 'Ekspor Excel 6 sheet siap diunduh.',
  });

  return {
    blob,
    sheetNames: sheets.map((s) => s.sheet),
    excludedViolationCount: violations.length - applicableViolations.length,
  };
}
