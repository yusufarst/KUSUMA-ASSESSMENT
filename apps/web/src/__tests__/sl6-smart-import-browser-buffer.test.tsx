import JSZip from 'jszip';
import { describe, expect, it, vi } from 'vitest';
import { parseSmartImportFile } from '@/lib/smartImport/parsers';
import { buildSampleTemplateImages } from '@/lib/smartImport/masterDocxTemplate';

/**
 * Regression for a defect that ONLY a real browser exposed (jsdom/Node always have a global Buffer):
 * mammoth's legacy `image.read()` builds a Node `Buffer`, which does not exist in browsers, so every embedded DOCX image
 * was silently reported as "unreadable". The parser must use `readAsArrayBuffer()`. This test fakes mammoth's image
 * object so that `read()` fails exactly like it does in a browser (`ReferenceError: Buffer is not defined`).
 */
const png = buildSampleTemplateImages().grafikFungsi;
const imageApi = {
  contentType: 'image/png',
  altText: 'gambar uji',
  read: () => Promise.reject(new ReferenceError('Buffer is not defined')),
  readAsArrayBuffer: () => Promise.resolve(png.buffer.slice(png.byteOffset, png.byteOffset + png.byteLength) as ArrayBuffer),
};

vi.mock('mammoth', () => {
  const images = {
    imgElement: (fn: (image: unknown) => Promise<{ src: string; alt?: string }>) => (image: unknown) => fn(image),
  };
  const convertToHtml = async (_input: unknown, options: { convertImage: (image: unknown) => Promise<{ src: string; alt?: string }> }) => {
    const attrs = await options.convertImage(imageApi);
    const cell = (c: string) => `<td>${c}</td>`;
    const row = (cells: string[]) => `<tr>${cells.map(cell).join('')}</tr>`;
    const html = `<table>${[
      row(['<p>No</p>', '<p>Jenis</p>', '<p>Isi</p>', '<p>Jawaban</p>']),
      row(['<p>1</p>', '<p>SOAL PG</p>', `<p>Perhatikan gambar.</p><p><img src="${attrs.src}" alt="gambar uji" /></p>`, '']),
      row(['', '<p>JAWABAN</p>', '<p>Opsi satu</p>', '<p>0</p>']),
      row(['', '<p>JAWABAN</p>', '<p>Opsi dua</p>', '<p>1</p>']),
    ].join('')}</table>`;
    return { value: html, messages: [] };
  };
  return { default: { images, convertToHtml }, images, convertToHtml };
});

async function minimalDocx(): Promise<File> {
  const zip = new JSZip();
  zip.file('[Content_Types].xml', '<?xml version="1.0" encoding="UTF-8"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/></Types>');
  zip.file('_rels/.rels', '<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>');
  zip.file('word/document.xml', '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:r><w:t>x</w:t></w:r></w:p></w:body></w:document>');
  const bytes = (await zip.generateAsync({ type: 'uint8array' })) as Uint8Array<ArrayBuffer>;
  return new File([bytes], 'uji-gambar.docx');
}

describe('SL6 Smart Import — embedded DOCX images must not depend on a Node Buffer (browser regression)', () => {
  it('extracts a valid embedded image although mammoth read() would throw "Buffer is not defined"', async () => {
    const res = await parseSmartImportFile({ file: await minimalDocx(), existingQuestionIds: [] });
    expect(res.rows).toHaveLength(1);
    const row = res.rows[0]!;
    expect(row.pertanyaan_html).not.toMatch(/GAMBAR TIDAK TERBACA/);
    expect(row.pertanyaan_html).toMatch(/data-mas-import-media-id=/);
    expect(row.mediaAssets).toHaveLength(1);
    expect(row.readiness).toBe('READY');
  });
});
