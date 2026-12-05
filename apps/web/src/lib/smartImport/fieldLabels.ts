import type { SmartImportRepairField } from './types';
import type { QuestionType } from '@/types/domain';

const OPTION_FIELDS: SmartImportRepairField[] = ['OPSI_A', 'OPSI_B', 'OPSI_C', 'OPSI_D', 'OPSI_E'];

/** Indonesian label of a repairable field (statements for BS, lettered options for PG/PGK). */
export function fieldTitle(field: SmartImportRepairField, jenis: QuestionType): string {
  if (field === 'STEM') return 'Isi soal';
  if (field === 'KUNCI') return 'Kunci jawaban';
  if (field === 'JENIS') return 'Jenis soal';
  if (field === 'STRUKTUR') return 'Struktur';
  const idx = OPTION_FIELDS.indexOf(field);
  return jenis === 'BS' ? `Pernyataan ${idx + 1}` : `Opsi ${'ABCDE'[idx]}`;
}