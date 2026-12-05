import { generateMasterQuestionTemplateDocx } from './masterDocxTemplate';

export const MASTER_DOCX_TEMPLATE_FILENAME = 'TEMPLATE-IMPORT-SOAL-LENGKAP-MAS-V4.docx';

export async function generateQuestionBankTemplateMasterDocx(): Promise<Blob> {
  const bytes = await generateMasterQuestionTemplateDocx();
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  return new Blob([copy], {
    type: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  });
}

export async function generateQuestionBankTemplateCsv(): Promise<Blob> {
  const rows = [
    ['id_soal', 'jenis_soal', 'pertanyaan_html', 'opsi_a', 'opsi_b', 'opsi_c', 'opsi_d', 'opsi_e', 'kunci_jawaban', 'poin', 'status'],
    [
      'Q01',
      'PG',
      '<p>Hitunglah nilai dari $$\\frac{3}{4} + \\frac{1}{2}$$ dalam bentuk pecahan sederhana!</p>',
      '5/4',
      '4/6',
      '3/8',
      '1/4',
      '2/3',
      'A',
      '1',
      'AKTIF',
    ],
    [
      'Q02',
      'PGK',
      '<p>Pilih <strong>semua</strong> bilangan prima di bawah ini:</p>',
      '2',
      '4',
      '5',
      '9',
      '11',
      'A,C,E',
      '2',
      'AKTIF',
    ],
    [
      'Q03',
      'BS',
      '<p>Tentukan benar atau salah pernyataan tentang protokol keamanan web berikut:</p>',
      'HTTPS mengenkripsi lalu lintas data antara browser dan server.',
      'Menyimpan kata sandi dalam teks biasa aman jika tabel diberi indeks.',
      'Sanitasi HTML diperlukan untuk mencegah serangan XSS.',
      '',
      '',
      'B,S,B',
      '1.5',
      'AKTIF',
    ],
  ];

  const escapeCsvCell = (val: string) => {
    if (/[",\n\r;]/.test(val)) {
      return `"${val.replaceAll('"', '""')}"`;
    }
    return val;
  };

  const csvBody = '\uFEFF' + rows.map((r) => r.map(escapeCsvCell).join(',')).join('\r\n');
  return new Blob([csvBody], { type: 'text/csv;charset=utf-8' });
}

export function generateQuestionBankTemplateTxt(): Blob {
  const txt = [
    'ID: Q01',
    'JENIS: PG',
    'SOAL: Contoh soal Pilihan Ganda dengan penulisan arab: <span dir="rtl" lang="ar">بِسْمِ اللَّهِ</span>',
    'A. Pilihan A pertama',
    'B. Pilihan B kedua',
    'C. Pilihan C ketiga',
    'D. Pilihan D keempat',
    'E. Pilihan E kelima',
    'KUNCI: A',
    'POIN: 1',
    '---',
    'ID: Q02',
    'JENIS: PGK',
    'SOAL: Pilih dua pernyataan yang benar terkait aksara Jawa ꦧꦱꦗꦮ:',
    'A. Aksara legena berjumlah 20 huruf dasar',
    'B. Pasangan dipakai untuk menandai angka tahun',
    'C. Sandhangan swara mengubah bunyi vokal dasar',
    'D. Semua huruf ditulis kanan ke kiri',
    'KUNCI: A,C',
    'POIN: 2',
    '---',
    'ID: Q03',
    'JENIS: BS',
    'SOAL: Tentukan kebenaran 3 pernyataan berikut:',
    'A. Pernyataan pertama bernilai benar',
    'B. Pernyataan kedua bernilai salah',
    'C. Pernyataan ketiga bernilai benar',
    'KUNCI: B,S,B',
    'POIN: 1',
  ].join('\n');
  return new Blob([txt], { type: 'text/plain;charset=utf-8' });
}

export async function generateQuestionBankTemplateXlsx(): Promise<Blob> {
  const { default: writeXlsxFile } = await import('write-excel-file/universal');
  const data = [
    [
      { value: 'id_soal', fontWeight: 'bold' as const },
      { value: 'jenis_soal', fontWeight: 'bold' as const },
      { value: 'pertanyaan_html', fontWeight: 'bold' as const },
      { value: 'opsi_a', fontWeight: 'bold' as const },
      { value: 'opsi_b', fontWeight: 'bold' as const },
      { value: 'opsi_c', fontWeight: 'bold' as const },
      { value: 'opsi_d', fontWeight: 'bold' as const },
      { value: 'opsi_e', fontWeight: 'bold' as const },
      { value: 'kunci_jawaban', fontWeight: 'bold' as const },
      { value: 'poin', fontWeight: 'bold' as const },
      { value: 'status', fontWeight: 'bold' as const },
    ],
    [
      { value: 'Q01' },
      { value: 'PG' },
      { value: '<p>Contoh soal PG dari Excel template.</p>' },
      { value: 'Opsi A' },
      { value: 'Opsi B' },
      { value: 'Opsi C' },
      { value: 'Opsi D' },
      { value: 'Opsi E' },
      { value: 'A' },
      { value: 1 },
      { value: 'AKTIF' },
    ],
    [
      { value: 'Q02' },
      { value: 'PGK' },
      { value: '<p>Contoh soal PGK (jawaban ganda A dan C).</p>' },
      { value: 'Benar A' },
      { value: 'Salah B' },
      { value: 'Benar C' },
      { value: 'Salah D' },
      { value: '' },
      { value: 'A,C' },
      { value: 2 },
      { value: 'AKTIF' },
    ],
    [
      { value: 'Q03' },
      { value: 'BS' },
      { value: '<p>Contoh soal Benar/Salah (3 pernyataan).</p>' },
      { value: 'Pernyataan 1 (Benar)' },
      { value: 'Pernyataan 2 (Salah)' },
      { value: 'Pernyataan 3 (Benar)' },
      { value: '' },
      { value: '' },
      { value: 'B,S,B' },
      { value: 1.5 },
      { value: 'AKTIF' },
    ],
  ];

  const ret = await writeXlsxFile(data, { sheet: 'SOAL' });
  return ret.toBlob();
}
