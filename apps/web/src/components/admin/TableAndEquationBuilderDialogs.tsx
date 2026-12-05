import React, { useId, useState } from 'react';
import { Calculator, Table2 } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { NativeDialog } from '@/components/ui/dialog';
import { Input, Label } from '@/components/ui/input';

export interface TableBuilderDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onInsertHtml: (htmlSnippet: string) => void;
}

function sanitizeCellText(raw: string): string {
  return raw
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

/**
 * FD-GRU-06: Clean HTML table builder inserting sanitizer-compatible `<table>` markup without arbitrary attributes.
 */
export const HtmlTableBuilderDialog: React.FC<TableBuilderDialogProps> = ({
  open,
  onOpenChange,
  onInsertHtml,
}) => {
  const [rows, setRows] = useState(3);
  const [cols, setCols] = useState(3);
  const [withHeader, setWithHeader] = useState(true);
  const [cells, setCells] = useState<string[][]>(() =>
    Array.from({ length: 8 }, (_, r) =>
      Array.from({ length: 6 }, (_, c) => (r === 0 ? `Kolom ${c + 1}` : `Data ${r}.${c + 1}`))
    )
  );
  const baseId = useId();

  const updateCell = (rIdx: number, cIdx: number, val: string) => {
    setCells((prev) =>
      prev.map((row, ri) => (ri === rIdx ? row.map((cell, ci) => (ci === cIdx ? val : cell)) : row))
    );
  };

  const handleInsert = () => {
    const rCount = Math.max(1, Math.min(8, rows));
    const cCount = Math.max(1, Math.min(6, cols));
    const parts: string[] = ['<table>'];
    for (let r = 0; r < rCount; r += 1) {
      const isHead = withHeader && r === 0;
      if (isHead) parts.push('<thead>');
      if (!isHead && (r === 1 || (!withHeader && r === 0))) parts.push('<tbody>');
      parts.push('<tr>');
      for (let c = 0; c < cCount; c += 1) {
        const tag = isHead ? 'th' : 'td';
        parts.push(`<${tag}>${sanitizeCellText(cells[r]?.[c] ?? '')}</${tag}>`);
      }
      parts.push('</tr>');
      if (isHead) parts.push('</thead>');
    }
    if (!withHeader || rCount > 1) parts.push('</tbody>');
    parts.push('</table>');
    onInsertHtml(parts.join(''));
    onOpenChange(false);
  };

  return (
    <NativeDialog
      open={open}
      onOpenChange={onOpenChange}
      className="mas-dialog-wide"
      title="Pembuat Tabel Soal"
      description="Susun tabel terstruktur (maks. 8 baris × 6 kolom) yang aman ditampilkan di layar ujian."
      closedBy="any"
    >
      <div className="space-y-3 text-xs">
        <div className="flex flex-wrap items-end gap-3">
          <div className="w-24 space-y-1">
            <Label htmlFor={`${baseId}-rows`}>Baris</Label>
            <Input
              id={`${baseId}-rows`}
              type="number"
              min={1}
              max={8}
              value={rows}
              onChange={(e) => setRows(Math.max(1, Math.min(8, Number(e.target.value) || 1)))}
            />
          </div>
          <div className="w-24 space-y-1">
            <Label htmlFor={`${baseId}-cols`}>Kolom</Label>
            <Input
              id={`${baseId}-cols`}
              type="number"
              min={1}
              max={6}
              value={cols}
              onChange={(e) => setCols(Math.max(1, Math.min(6, Number(e.target.value) || 1)))}
            />
          </div>
          <label className="flex items-center gap-1.5 pb-1.5">
            <input
              type="checkbox"
              checked={withHeader}
              onChange={(e) => setWithHeader(e.target.checked)}
            />
            <span>Baris pertama sebagai judul kolom (header)</span>
          </label>
        </div>

        <div className="overflow-x-auto rounded-lg border border-[var(--border-subtle)] p-2">
          <table className="w-full border-collapse text-xs">
            <tbody>
              {Array.from({ length: rows }).map((_, rIdx) => (
                <tr key={rIdx}>
                  {Array.from({ length: cols }).map((__, cIdx) => (
                    <td key={cIdx} className="p-1">
                      <Input
                        value={cells[rIdx]?.[cIdx] ?? ''}
                        aria-label={`Sel baris ${rIdx + 1} kolom ${cIdx + 1}`}
                        onChange={(e) => updateCell(rIdx, cIdx, e.target.value)}
                        className={withHeader && rIdx === 0 ? 'font-semibold' : undefined}
                      />
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>

        <div className="flex justify-end gap-2">
          <Button type="button" variant="outline" size="sm" onClick={() => onOpenChange(false)}>
            Batal
          </Button>
          <Button type="button" variant="primary" size="sm" onClick={handleInsert}>
            <Table2 className="h-3.5 w-3.5" aria-hidden="true" />
            <span>Sisipkan Tabel ke Soal</span>
          </Button>
        </div>
      </div>
    </NativeDialog>
  );
};

export interface EquationBuilderDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onInsertTex: (texSnippet: string) => void;
}

const TEX_SNIPPETS: ReadonlyArray<{ label: string; tex: string }> = [
  { label: 'Pecahan a/b', tex: '\\frac{a}{b}' },
  { label: 'Akar √x', tex: '\\sqrt{x}' },
  { label: 'Pangkat x^2', tex: 'x^{2}' },
  { label: 'Indeks x_i', tex: 'x_{i}' },
  { label: 'Sigma Σ', tex: '\\sum_{i=1}^{n} x_{i}' },
  { label: 'Integral ∫', tex: '\\int_{a}^{b} f(x)\\,dx' },
  { label: 'Limit lim', tex: '\\lim_{x \\to a} f(x)' },
  { label: 'Matriks 2×2', tex: '\\begin{pmatrix} a & b \\\\ c & d \\end{pmatrix}' },
];

export const EquationBuilderDialog: React.FC<EquationBuilderDialogProps> = ({
  open,
  onOpenChange,
  onInsertTex,
}) => {
  const [texInput, setTexInput] = useState('\\frac{a}{b}');
  const [displayMode, setDisplayMode] = useState(false);
  const inputId = useId();

  const wrapped = displayMode ? `$$${texInput.trim()}$$` : `\\(${texInput.trim()}\\)`;

  const handleInsert = () => {
    if (!texInput.trim()) return;
    onInsertTex(wrapped);
    onOpenChange(false);
  };

  return (
    <NativeDialog
      open={open}
      onOpenChange={onOpenChange}
      title="Pembuat Rumus Matematika / Sains (LaTeX)"
      description="Pilih templat cepat lalu sesuaikan ekspresi TeX untuk disisipkan ke soal atau opsi."
      closedBy="any"
    >
      <div className="space-y-3 text-xs">
        <div className="flex flex-wrap gap-1.5">
          {TEX_SNIPPETS.map((s) => (
            <Button
              key={s.label}
              type="button"
              size="xs"
              variant="outline"
              onClick={() => setTexInput((prev) => (prev ? `${prev} ${s.tex}` : s.tex))}
            >
              {s.label}
            </Button>
          ))}
        </div>

        <div className="space-y-1">
          <Label htmlFor={inputId}>Ekspresi LaTeX</Label>
          <textarea
            id={inputId}
            rows={3}
            value={texInput}
            onChange={(e) => setTexInput(e.target.value)}
            className="w-full rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3 py-2 font-mono text-xs text-[var(--fg-primary)]"
          />
        </div>

        <label className="flex items-center gap-2">
          <input
            type="checkbox"
            checked={displayMode}
            onChange={(e) => setDisplayMode(e.target.checked)}
          />
          <span>Baris tersendiri rata tengah (<code>$$...$$</code>)</span>
        </label>

        <div className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-subtle)] p-2.5">
          <p className="text-[10px] font-semibold uppercase tracking-wide text-[var(--fg-muted)]">Kode disisipkan</p>
          <p className="mt-0.5 break-all font-mono text-xs text-[var(--fg-primary)]">{wrapped}</p>
        </div>

        <div className="flex justify-end gap-2">
          <Button type="button" variant="outline" size="sm" onClick={() => onOpenChange(false)}>
            Batal
          </Button>
          <Button type="button" variant="primary" size="sm" disabled={!texInput.trim()} onClick={handleInsert}>
            <Calculator className="h-3.5 w-3.5" aria-hidden="true" />
            <span>Sisipkan Rumus</span>
          </Button>
        </div>
      </div>
    </NativeDialog>
  );
};
