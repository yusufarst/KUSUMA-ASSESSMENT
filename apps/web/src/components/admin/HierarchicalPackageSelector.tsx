import React, { useEffect, useId, useMemo, useState } from 'react';
import { BookOpen } from 'lucide-react';
import { Card } from '@/components/ui/card';
import { Label, Select } from '@/components/ui/input';
import type { AdminQuestionPackageRecord } from '@/lib/adminApi';

interface HierarchicalPackageSelectorProps {
  packages: AdminQuestionPackageRecord[];
  activePaketId: string;
  onSelectPaket: (paketId: string) => void;
  packageLabel?: string;
}

const GRADE_ORDER: Array<'ALL' | 'X' | 'XI' | 'XII' | 'UMUM'> = ['ALL', 'X', 'XI', 'XII', 'UMUM'];

export const HierarchicalPackageSelector: React.FC<HierarchicalPackageSelectorProps> = ({
  packages,
  activePaketId,
  onSelectPaket,
  packageLabel = 'Paket Soal',
}) => {
  const gradeSelectId = useId();
  const mapelSelectId = useId();
  const pkgSelectId = useId();

  const [gradeFilter, setGradeFilter] = useState<'ALL' | 'X' | 'XI' | 'XII' | 'UMUM'>('ALL');
  const [mapelFilter, setMapelFilter] = useState<string>('ALL');

  const availableGrades = useMemo(() => {
    const present = new Set(packages.map((p) => (p.grade || 'UMUM') as 'X' | 'XI' | 'XII' | 'UMUM'));
    return GRADE_ORDER.filter((g) => g === 'ALL' || present.has(g));
  }, [packages]);

  const gradeScopedPackages = useMemo(() => {
    if (gradeFilter === 'ALL') return packages;
    return packages.filter((p) => (p.grade || 'UMUM') === gradeFilter);
  }, [packages, gradeFilter]);

  const mapelOptions = useMemo(
    () =>
      Array.from(new Set(gradeScopedPackages.map((p) => p.mapel))).sort((a, b) =>
        a.localeCompare(b, 'id')
      ),
    [gradeScopedPackages]
  );

  const filteredPackages = useMemo(() => {
    if (mapelFilter === 'ALL') return gradeScopedPackages;
    return gradeScopedPackages.filter((p) => p.mapel === mapelFilter);
  }, [gradeScopedPackages, mapelFilter]);

  useEffect(() => {
    if (filteredPackages.length === 0) return;
    if (!filteredPackages.some((p) => p.paket_id === activePaketId)) {
      onSelectPaket(filteredPackages[0]!.paket_id);
    }
  }, [filteredPackages, activePaketId, onSelectPaket]);

  if (packages.length === 0) return null;

  return (
    <Card className="p-3.5 sm:px-5">
      <div className="grid grid-cols-1 gap-3 md:grid-cols-12 md:items-end">
        <div className="space-y-1 md:col-span-3">
          <Label htmlFor={gradeSelectId}>1. Jenjang Kelas</Label>
          <Select
            id={gradeSelectId}
            aria-label="Filter jenjang kelas pada Bank Soal"
            value={gradeFilter}
            onChange={(e) => {
              const nextGrade = e.target.value as 'ALL' | 'X' | 'XI' | 'XII' | 'UMUM';
              setGradeFilter(nextGrade);
              setMapelFilter('ALL');
            }}
          >
            {availableGrades.map((g) => (
              <option key={g} value={g}>
                {g === 'ALL'
                  ? `Semua Jenjang (${packages.length})`
                  : `Kelas ${g} (${packages.filter((p) => (p.grade || 'UMUM') === g).length})`}
              </option>
            ))}
          </Select>
        </div>

        <div className="space-y-1 md:col-span-4">
          <Label htmlFor={mapelSelectId}>2. Mata Pelajaran</Label>
          <Select
            id={mapelSelectId}
            aria-label="Filter mata pelajaran pada Bank Soal"
            value={mapelOptions.includes(mapelFilter) ? mapelFilter : 'ALL'}
            onChange={(e) => {
              const nextMapel = e.target.value;
              setMapelFilter(nextMapel);
              const matches = gradeScopedPackages.filter(
                (p) => nextMapel === 'ALL' || p.mapel === nextMapel
              );
              if (matches.length === 1 || (matches.length > 0 && !matches.some((p) => p.paket_id === activePaketId))) {
                onSelectPaket(matches[0]!.paket_id);
              }
            }}
          >
            <option value="ALL">Semua Mapel ({mapelOptions.length})</option>
            {mapelOptions.map((m) => (
              <option key={m} value={m}>
                {m}
              </option>
            ))}
          </Select>
        </div>

        <div className="space-y-1 md:col-span-5">
          <Label htmlFor={pkgSelectId} className="inline-flex items-center gap-1.5">
            <BookOpen className="h-3.5 w-3.5 text-[var(--brand-primary)]" aria-hidden="true" />
            <span>3. {packageLabel} ({filteredPackages.length})</span>
          </Label>
          <Select
            id={pkgSelectId}
            value={activePaketId}
            onChange={(e) => {
              const next = e.target.value;
              if (next) onSelectPaket(next);
            }}
          >
            {filteredPackages.map((p) => (
              <option key={p.paket_id} value={p.paket_id}>
                {p.nama_paket} ({p.paket_id} · {p.active_question_count} soal)
              </option>
            ))}
          </Select>
        </div>
      </div>
    </Card>
  );
};
