export type PackageTemplateExamMode = 'OFFICIAL' | 'PRACTICE' | 'BOTH';

export interface PackageStructuralTemplate {
  readonly id: string;
  readonly name: string;
  readonly description: string;
  readonly source: 'BUILT_IN' | 'CUSTOM';
  readonly durasi_menit: number;
  readonly mode_default: PackageTemplateExamMode;
  readonly show_score_after_submit: boolean;
  readonly allow_practice_review: boolean;
  readonly grade: 'X' | 'XI' | 'XII' | 'UMUM';
  readonly semester: 'GANJIL' | 'GENAP' | 'LAINNYA';
  readonly exam_type: string;
  readonly package_variant: string;
}

const STORAGE_PREFIX = 'kusuma_pkg_templates_v1:';
const MAX_CUSTOM_TEMPLATES = 24;

export const BUILT_IN_PACKAGE_TEMPLATES: readonly PackageStructuralTemplate[] = Object.freeze([
  {
    id: 'TPL_ASAS_RESMI_90',
    name: 'Ujian Resmi ASAS / Sumatif (90 Menit)',
    description: 'Mode OFFICIAL terkunci, skor & pembahasan disembunyikan dari siswa.',
    source: 'BUILT_IN',
    durasi_menit: 90,
    mode_default: 'OFFICIAL',
    show_score_after_submit: false,
    allow_practice_review: false,
    grade: 'UMUM',
    semester: 'GANJIL',
    exam_type: 'ASAS',
    package_variant: 'UTAMA',
  },
  {
    id: 'TPL_PTS_RESMI_60',
    name: 'Penilaian Tengah Semester / PTS (60 Menit)',
    description: 'Durasi 60 menit mode OFFICIAL dengan pengamanan ketat.',
    source: 'BUILT_IN',
    durasi_menit: 60,
    mode_default: 'OFFICIAL',
    show_score_after_submit: false,
    allow_practice_review: false,
    grade: 'UMUM',
    semester: 'GANJIL',
    exam_type: 'PTS',
    package_variant: 'UTAMA',
  },
  {
    id: 'TPL_TRYOUT_120',
    name: 'Try Out & Simulasi Ujian (120 Menit)',
    description: 'Mode BOTH untuk ujian maupun latihan kelas XII dengan tinjau pembahasan.',
    source: 'BUILT_IN',
    durasi_menit: 120,
    mode_default: 'BOTH',
    show_score_after_submit: true,
    allow_practice_review: true,
    grade: 'XII',
    semester: 'GENAP',
    exam_type: 'TRYOUT',
    package_variant: 'UTAMA',
  },
  {
    id: 'TPL_LATIHAN_30',
    name: 'Kuis / Latihan Mandiri Cepat (30 Menit)',
    description: 'Mode PRACTICE dengan skor dan pembahasan langsung setelah selesai.',
    source: 'BUILT_IN',
    durasi_menit: 30,
    mode_default: 'PRACTICE',
    show_score_after_submit: true,
    allow_practice_review: true,
    grade: 'UMUM',
    semester: 'GANJIL',
    exam_type: 'LATIHAN',
    package_variant: 'MANDIRI',
  },
  {
    id: 'TPL_SUSULAN_90',
    name: 'Ujian Susulan / Remedial Resmi (90 Menit)',
    description: 'Varian SUSULAN mode OFFICIAL standar sekolah (90 menit).',
    source: 'BUILT_IN',
    durasi_menit: 90,
    mode_default: 'OFFICIAL',
    show_score_after_submit: false,
    allow_practice_review: false,
    grade: 'UMUM',
    semester: 'GANJIL',
    exam_type: 'ASAS',
    package_variant: 'SUSULAN',
  },
]);

function getStorageKey(scopeKey = 'default'): string {
  const safeScope = scopeKey.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 48) || 'default';
  return `${STORAGE_PREFIX}${safeScope}`;
}

function sanitizeTemplate(raw: unknown): PackageStructuralTemplate | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const r = raw as Record<string, unknown>;
  const id = typeof r.id === 'string' ? r.id.trim().slice(0, 64) : '';
  const name = typeof r.name === 'string' ? r.name.trim().slice(0, 80) : '';
  if (!id || !name) return null;
  const durasi = typeof r.durasi_menit === 'number' && Number.isFinite(r.durasi_menit)
    ? Math.max(1, Math.min(600, Math.round(r.durasi_menit)))
    : 90;
  const modeDefault: PackageTemplateExamMode =
    r.mode_default === 'OFFICIAL' || r.mode_default === 'PRACTICE' || r.mode_default === 'BOTH'
      ? r.mode_default
      : 'BOTH';
  const grade =
    r.grade === 'X' || r.grade === 'XI' || r.grade === 'XII' || r.grade === 'UMUM'
      ? r.grade
      : 'UMUM';
  const semester =
    r.semester === 'GANJIL' || r.semester === 'GENAP' || r.semester === 'LAINNYA'
      ? r.semester
      : 'GANJIL';

  return {
    id,
    name,
    description: typeof r.description === 'string' ? r.description.trim().slice(0, 140) : 'Templat tersimpan',
    source: 'CUSTOM',
    durasi_menit: durasi,
    mode_default: modeDefault,
    show_score_after_submit: Boolean(r.show_score_after_submit),
    allow_practice_review: modeDefault === 'OFFICIAL' ? false : Boolean(r.allow_practice_review),
    grade,
    semester,
    exam_type: typeof r.exam_type === 'string' && r.exam_type.trim() ? r.exam_type.trim().slice(0, 32) : 'ASAS',
    package_variant:
      typeof r.package_variant === 'string' && r.package_variant.trim()
        ? r.package_variant.trim().slice(0, 32)
        : 'UTAMA',
  };
}

export function loadCustomPackageTemplates(scopeKey = 'default'): PackageStructuralTemplate[] {
  if (typeof window === 'undefined' || !window.localStorage) return [];
  try {
    const raw = window.localStorage.getItem(getStorageKey(scopeKey));
    if (!raw) return [];
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    const items: PackageStructuralTemplate[] = [];
    for (const entry of parsed) {
      const clean = sanitizeTemplate(entry);
      if (clean) items.push(clean);
      if (items.length >= MAX_CUSTOM_TEMPLATES) break;
    }
    return items;
  } catch {
    return [];
  }
}

export function saveCustomPackageTemplate(
  input: Omit<PackageStructuralTemplate, 'id' | 'source' | 'description'> & { description?: string },
  scopeKey = 'default'
): PackageStructuralTemplate | null {
  if (typeof window === 'undefined' || !window.localStorage) return null;
  const cleanName = input.name.trim().slice(0, 80);
  if (!cleanName) return null;

  const existing = loadCustomPackageTemplates(scopeKey);
  const id = `CUSTOM_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
  const nextItem = sanitizeTemplate({
    ...input,
    id,
    name: cleanName,
    description:
      input.description?.trim() ||
      `${input.durasi_menit} menit · Mode ${input.mode_default} · Kelas ${input.grade}`,
    source: 'CUSTOM',
  });
  if (!nextItem) return null;

  const deduplicated = existing.filter((t) => t.name.toLowerCase() !== cleanName.toLowerCase());
  const nextList = [nextItem, ...deduplicated].slice(0, MAX_CUSTOM_TEMPLATES);
  try {
    window.localStorage.setItem(getStorageKey(scopeKey), JSON.stringify(nextList));
    return nextItem;
  } catch {
    return null;
  }
}

export function deleteCustomPackageTemplate(templateId: string, scopeKey = 'default'): PackageStructuralTemplate[] {
  const remaining = loadCustomPackageTemplates(scopeKey).filter((t) => t.id !== templateId);
  if (typeof window !== 'undefined' && window.localStorage) {
    try {
      window.localStorage.setItem(getStorageKey(scopeKey), JSON.stringify(remaining));
    } catch {
      // ignore quota failure
    }
  }
  return remaining;
}

export function listAvailablePackageTemplates(scopeKey = 'default'): PackageStructuralTemplate[] {
  return [...loadCustomPackageTemplates(scopeKey), ...BUILT_IN_PACKAGE_TEMPLATES];
}
