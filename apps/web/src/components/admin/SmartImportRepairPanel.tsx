import React from 'react';
import { CheckCircle2, Eye } from 'lucide-react';
import { RichExamFragment } from '@/components/exam/RichExamFragment';
import { ImageDropInput, type PickedImage } from '@/components/media/ImageDropInput';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Input, Label, Select } from '@/components/ui/input';
import { MEDIA_EXCEPTIONAL_MAX_BYTES, MEDIA_STANDARD_MAX_BYTES } from '@/lib/examMedia';
import { fieldTitle } from '@/lib/smartImport/fieldLabels';
import { FIELD_TO_COLUMN, assetsInField, type ImageField } from '@/lib/smartImport/repairOps';
import type { SmartImportCandidateRow, SmartImportMediaAsset, SmartImportRepairField } from '@/lib/smartImport/types';
import type { QuestionType } from '@/types/domain';

export interface SmartImportRepairPanelProps {
  row: SmartImportCandidateRow;
  onPatch: (patch: Partial<SmartImportCandidateRow>) => void;
  onAttachImage: (field: ImageField, image: PickedImage) => Promise<void>;
  onRemoveImage: (field: ImageField, assetId: string) => void;
  onExceptionalReason: (assetId: string, reason: string) => void;
  onClose: () => void;
}

const OPTION_FIELDS: ImageField[] = ['OPSI_A', 'OPSI_B', 'OPSI_C', 'OPSI_D', 'OPSI_E'];



function useObjectUrl(asset: SmartImportMediaAsset | undefined): string | null {
  const [url, setUrl] = React.useState<string | null>(null);
  React.useEffect(() => {
    if (!asset || typeof URL.createObjectURL !== 'function') {
      setUrl(null);
      return;
    }
    const copy = new Uint8Array(asset.bytes.byteLength);
    copy.set(asset.bytes);
    const u = URL.createObjectURL(new Blob([copy], { type: asset.mimeType }));
    setUrl(u);
    return () => URL.revokeObjectURL(u);
  }, [asset]);
  return url;
}

const FieldImage: React.FC<{
  row: SmartImportCandidateRow;
  field: ImageField;
  label: string;
  onAttach: SmartImportRepairPanelProps['onAttachImage'];
  onRemove: SmartImportRepairPanelProps['onRemoveImage'];
}> = ({ row, field, label, onAttach, onRemove }) => {
  const asset = assetsInField(row, field)[0];
  const url = useObjectUrl(asset);
  return (
    <ImageDropInput
      label={label}
      previewUrl={url}
      previewAlt={asset?.altText}
      onImage={(img) => onAttach(field, img)}
      {...(asset ? { onRemove: () => onRemove(field, asset.id) } : {})}
    />
  );
};

/** Student-view preview: the same fragment renderer the exam uses, with local (not yet uploaded) images. */
export const SmartImportStudentPreview: React.FC<{ row: SmartImportCandidateRow }> = ({ row }) => {
  const options = OPTION_FIELDS.map((f) => row[FIELD_TO_COLUMN[f]]).filter((html) => html && html.trim());
  return (
    <section aria-label="Pratinjau tampilan siswa" className="space-y-3 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-3">
      <p className="flex items-center gap-1.5 text-xs font-semibold text-[var(--brand-primary)]">
        <Eye className="h-3.5 w-3.5" aria-hidden="true" />
        Pratinjau tampilan siswa — Soal nomor {row.displayNumber ?? row.urutan}
      </p>
      <RichExamFragment htmlOrText={row.pertanyaan_html} localImportAssets={row.mediaAssets} allowZoom />
      {row.jenis_soal === 'BS' ? (
        <table className="w-full text-sm">
          <thead>
            <tr>
              <th scope="col" className="text-left">Pernyataan</th>
              <th scope="col">Benar</th>
              <th scope="col">Salah</th>
            </tr>
          </thead>
          <tbody>
            {options.map((html, i) => (
              <tr key={i}>
                <td>
                  <RichExamFragment htmlOrText={html} localImportAssets={row.mediaAssets} compact />
                </td>
                <td className="text-center">○</td>
                <td className="text-center">○</td>
              </tr>
            ))}
          </tbody>
        </table>
      ) : (
        <ol className="space-y-2">
          {options.map((html, i) => (
            <li key={i} className="flex items-start gap-2 rounded-lg border border-[var(--border-control)] bg-[var(--bg-surface)] p-2">
              <span aria-hidden="true" className="inline-flex h-6 w-6 shrink-0 items-center justify-center rounded-full border border-[var(--border-control)] text-xs font-semibold text-[var(--brand-primary)]">
                {'ABCDE'[i]}
              </span>
              <RichExamFragment htmlOrText={html} localImportAssets={row.mediaAssets} compact />
            </li>
          ))}
        </ol>
      )}
      <p className="text-[11px] text-[var(--fg-muted)]">
        {row.jenis_soal === 'PGK' ? 'Siswa dapat memilih lebih dari satu jawaban.' : row.jenis_soal === 'BS' ? 'Siswa memilih Benar atau Salah untuk setiap pernyataan.' : 'Siswa memilih satu jawaban.'} Kunci jawaban tidak ditampilkan kepada siswa.
      </p>
    </section>
  );
};

/** SL6 direct repair of one imported question: text, options, type, key, images, exceptional-media justification. */
export const SmartImportRepairPanel: React.FC<SmartImportRepairPanelProps> = ({ row, onPatch, onAttachImage, onRemoveImage, onExceptionalReason, onClose }) => {
  const issues = row.repairIssues ?? [];
  const issuesFor = (field: SmartImportRepairField) => issues.filter((i) => i.field === field);
  const hasKeyFacts = (row.importIssues ?? []).some((i) => ['MARKER_MISSING', 'MARKER_INVALID', 'KEY_MISSING', 'PG_MULTIPLE_KEYS'].includes(i.code)) && !row.keyReviewed;
  const hasTypeFacts = (row.importIssues ?? []).some((i) => ['TYPE_INFERRED_FROM_LEGACY', 'PGK_SINGLE_KEY_TO_PG', 'ROW_KIND_MISMATCH', 'BS_USES_JAWABAN_ROWS', 'PG_MULTIPLE_KEYS'].includes(i.code)) && !row.typeReviewed;
  const exceptional = row.mediaAssets.filter((a) => a.budgetCheck === 'EXCEPTIONAL_NEEDED');
  const optionSlots = Math.max(2, Math.min(5, Math.max(row.importOptionCount ?? 0, OPTION_FIELDS.filter((f) => (row[FIELD_TO_COLUMN[f]] ?? '').trim()).length + 1)));
  const FieldIssues: React.FC<{ field: SmartImportRepairField }> = ({ field }) => (
    <>
      {issuesFor(field).map((i) => (
        <p key={`${i.code}-${i.message}`} className={`text-[11px] ${i.severity === 'BLOCKING' ? 'text-[var(--status-danger)]' : 'text-[var(--status-warning)]'}`}>
          {i.severity === 'BLOCKING' ? 'Perlu perbaikan: ' : 'Periksa: '}
          {i.message}
        </p>
      ))}
    </>
  );

  return (
    <div className="space-y-3 rounded-lg border border-[var(--brand-tint-border)] bg-[var(--bg-surface)] p-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p className="text-sm font-semibold text-[var(--brand-primary)]">
          Perbaiki Soal {row.displayNumber ?? row.urutan} ({row.id_soal})
        </p>
        <div className="flex items-center gap-2">
          {row.readiness === 'READY' ? (
            <Badge variant="success">
              <CheckCircle2 className="h-3 w-3" aria-hidden="true" />
              <span>Siap</span>
            </Badge>
          ) : (
            <Badge variant="danger">Perlu Perbaikan</Badge>
          )}
          <Button type="button" size="sm" variant="outline" onClick={onClose}>
            Selesai
          </Button>
        </div>
      </div>

      <FieldIssues field="STRUKTUR" />

      <div className="grid grid-cols-1 gap-3 lg:grid-cols-2">
        <div className="space-y-3">
          <div className="flex flex-wrap items-end gap-2">
            <div className="space-y-1">
              <Label htmlFor={`jenis-${row.rowKey}`}>Jenis soal</Label>
              <Select
                id={`jenis-${row.rowKey}`}
                value={row.jenis_soal}
                onChange={(e) => onPatch({ jenis_soal: e.target.value as QuestionType, typeReviewed: true })}
              >
                <option value="PG">PG — satu jawaban</option>
                <option value="PGK">PGK — lebih dari satu jawaban</option>
                <option value="BS">BS — Benar/Salah</option>
              </Select>
            </div>
            {hasTypeFacts && (
              <Button type="button" size="sm" variant="outline" onClick={() => onPatch({ typeReviewed: true })}>
                Jenis sudah benar
              </Button>
            )}
          </div>
          <FieldIssues field="JENIS" />

          <div className="space-y-1">
            <Label htmlFor={`stem-${row.rowKey}`}>Isi soal</Label>
            <textarea
              id={`stem-${row.rowKey}`}
              rows={4}
              value={row.pertanyaan_html}
              onChange={(e) => onPatch({ pertanyaan_html: e.target.value })}
              className="w-full rounded-lg border border-[var(--border-control)] bg-[var(--bg-surface)] px-2.5 py-1.5 font-mono text-xs text-[var(--fg-primary)]"
            />
            <FieldIssues field="STEM" />
            <FieldImage row={row} field="STEM" label="Gambar soal" onAttach={onAttachImage} onRemove={onRemoveImage} />
          </div>

          {OPTION_FIELDS.slice(0, optionSlots).map((field) => (
            <div key={field} className="space-y-1 border-t border-[var(--border-subtle)] pt-2">
              <Label htmlFor={`${field}-${row.rowKey}`}>{fieldTitle(field, row.jenis_soal)}</Label>
              <Input
                id={`${field}-${row.rowKey}`}
                value={row[FIELD_TO_COLUMN[field]]}
                onChange={(e) => onPatch({ [FIELD_TO_COLUMN[field]]: e.target.value } as Partial<SmartImportCandidateRow>)}
                className="text-xs"
              />
              <FieldIssues field={field} />
              <FieldImage row={row} field={field} label={`Gambar ${fieldTitle(field, row.jenis_soal).toLowerCase()}`} onAttach={onAttachImage} onRemove={onRemoveImage} />
            </div>
          ))}

          <div className="flex flex-wrap items-end gap-2 border-t border-[var(--border-subtle)] pt-2">
            <div className="space-y-1">
              <Label htmlFor={`kunci-${row.rowKey}`}>Kunci jawaban</Label>
              <Input
                id={`kunci-${row.rowKey}`}
                value={row.kunci_jawaban}
                placeholder={row.jenis_soal === 'BS' ? 'mis. B, S, B' : row.jenis_soal === 'PGK' ? 'mis. A, C' : 'mis. B'}
                onChange={(e) => onPatch({ kunci_jawaban: e.target.value, keyReviewed: true })}
                className="w-40 font-mono text-xs uppercase"
              />
            </div>
            <div className="space-y-1">
              <Label htmlFor={`poin-${row.rowKey}`}>Poin</Label>
              <Input
                id={`poin-${row.rowKey}`}
                type="number"
                step="0.5"
                min="0.5"
                value={String(row.poin)}
                onChange={(e) => onPatch({ poin: Number.parseFloat(e.target.value) || 1 })}
                className="w-24 text-xs"
              />
            </div>
            {hasKeyFacts && (
              <Button type="button" size="sm" variant="outline" onClick={() => onPatch({ keyReviewed: true })}>
                Kunci sudah benar
              </Button>
            )}
          </div>
          <FieldIssues field="KUNCI" />
          {row.validationErrors.length > 0 && (
            <ul className="list-disc pl-4 text-[11px] text-[var(--status-danger)]">
              {row.validationErrors.map((e) => (
                <li key={e}>{e}</li>
              ))}
            </ul>
          )}

          {exceptional.map((a) => (
            <div key={a.id} className="space-y-1 rounded-lg border border-[var(--status-warning-border)] bg-[var(--status-warning-bg)] p-2">
              <Label htmlFor={`exc-${a.id}`}>
                Alasan media pengecualian untuk {a.fileName} (gambar perlu &gt; {Math.round(MEDIA_STANDARD_MAX_BYTES / 1024)} KiB, maks. {Math.round(MEDIA_EXCEPTIONAL_MAX_BYTES / 1024)} KiB)
              </Label>
              <Input
                id={`exc-${a.id}`}
                value={a.exceptionalReason ?? ''}
                maxLength={300}
                placeholder="mis. Peta detail harus tetap terbaca"
                onChange={(e) => onExceptionalReason(a.id, e.target.value)}
                className="text-xs"
              />
            </div>
          ))}
        </div>

        <SmartImportStudentPreview row={row} />
      </div>
    </div>
  );
};
