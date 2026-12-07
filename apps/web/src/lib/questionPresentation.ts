import type { RenderableQuestion } from '@/types/domain';

export type CanonicalOptionLetter = 'A' | 'B' | 'C' | 'D' | 'E';

export const CANONICAL_OPTION_LETTERS: readonly CanonicalOptionLetter[] = ['A', 'B', 'C', 'D', 'E'] as const;

export interface DisplayedOptionEntry {
  readonly displayLetter: CanonicalOptionLetter;
  readonly canonicalLetter: CanonicalOptionLetter;
  readonly text: string;
}

type OptionPresentationInput = Pick<
  RenderableQuestion,
  'jenis_soal' | 'opsi_a' | 'opsi_b' | 'opsi_c' | 'opsi_d' | 'opsi_e'
> & {
  option_order?: readonly string[] | null;
};

function isCanonicalLetter(v: string): v is CanonicalOptionLetter {
  return v === 'A' || v === 'B' || v === 'C' || v === 'D' || v === 'E';
}

export function buildDisplayedOptionEntries(q: OptionPresentationInput): DisplayedOptionEntry[] {
  const byLetter: Record<CanonicalOptionLetter, string> = {
    A: q.opsi_a ?? '',
    B: q.opsi_b ?? '',
    C: q.opsi_c ?? '',
    D: q.opsi_d ?? '',
    E: q.opsi_e ?? '',
  };

  const presentCanonical = CANONICAL_OPTION_LETTERS.filter((letter) => byLetter[letter].trim() !== '');
  if (presentCanonical.length === 0) {
    return [];
  }

  const jenis = String(q.jenis_soal ?? '').toUpperCase();
  const rawOrder = Array.isArray(q.option_order) ? q.option_order : null;
  if ((jenis !== 'PG' && jenis !== 'PGK') || !rawOrder || rawOrder.length === 0) {
    return presentCanonical.map((canonicalLetter) => ({
      displayLetter: canonicalLetter,
      canonicalLetter,
      text: byLetter[canonicalLetter],
    }));
  }

  const seen = new Set<CanonicalOptionLetter>();
  const orderedCanonical: CanonicalOptionLetter[] = [];
  const presentSet = new Set<CanonicalOptionLetter>(presentCanonical);

  for (const item of rawOrder) {
    const norm = String(item ?? '').trim().toUpperCase();
    if (isCanonicalLetter(norm) && presentSet.has(norm) && !seen.has(norm)) {
      seen.add(norm);
      orderedCanonical.push(norm);
    }
  }

  for (const canonical of presentCanonical) {
    if (!seen.has(canonical)) {
      seen.add(canonical);
      orderedCanonical.push(canonical);
    }
  }

  return orderedCanonical.map((canonicalLetter, index) => ({
    displayLetter: CANONICAL_OPTION_LETTERS[index] ?? canonicalLetter,
    canonicalLetter,
    text: byLetter[canonicalLetter],
  }));
}

export function resolveCanonicalOptionForDisplayKey(
  entries: readonly DisplayedOptionEntry[],
  rawKey: string
): CanonicalOptionLetter | null {
  const lower = String(rawKey ?? '').trim().toLowerCase();
  if (!lower) return null;

  let targetDisplay: CanonicalOptionLetter | undefined;
  const idxByNum = ['1', '2', '3', '4', '5'].indexOf(lower);
  if (idxByNum >= 0) {
    targetDisplay = CANONICAL_OPTION_LETTERS[idxByNum];
  } else {
    const upper = lower.toUpperCase();
    if (isCanonicalLetter(upper)) {
      targetDisplay = upper;
    }
  }
  if (!targetDisplay) return null;

  const matched = entries.find((e) => e.displayLetter === targetDisplay);
  return matched ? matched.canonicalLetter : null;
}
