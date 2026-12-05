import JSZip from 'jszip';

const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i += 1) {
    let c = i;
    for (let k = 0; k < 8; k += 1) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[i] = c >>> 0;
  }
  return table;
})();

function crc32(bytes: Uint8Array): number {
  let crc = 0xffffffff;
  for (let i = 0; i < bytes.length; i += 1) {
    crc = CRC32_TABLE[(crc ^ bytes[i]) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function adler32(bytes: Uint8Array): number {
  let s1 = 1;
  let s2 = 0;
  const MOD = 65521;
  for (let i = 0; i < bytes.length; i += 1) {
    s1 = (s1 + bytes[i]) % MOD;
    s2 = (s2 + s1) % MOD;
  }
  return ((s2 << 16) | s1) >>> 0;
}

function writeU32BE(buf: Uint8Array, offset: number, val: number): void {
  buf[offset] = (val >>> 24) & 0xff;
  buf[offset + 1] = (val >>> 16) & 0xff;
  buf[offset + 2] = (val >>> 8) & 0xff;
  buf[offset + 3] = val & 0xff;
}

function buildPngChunk(type: string, data: Uint8Array): Uint8Array {
  const chunk = new Uint8Array(12 + data.length);
  writeU32BE(chunk, 0, data.length);
  chunk[4] = type.charCodeAt(0);
  chunk[5] = type.charCodeAt(1);
  chunk[6] = type.charCodeAt(2);
  chunk[7] = type.charCodeAt(3);
  chunk.set(data, 8);
  const crc = crc32(chunk.subarray(4, 8 + data.length));
  writeU32BE(chunk, 8 + data.length, crc);
  return chunk;
}

/**
 * Encodes an RGBA canvas buffer into a standards-compliant RGB PNG binary
 * using uncompressed DEFLATE stored blocks (zero native dependencies).
 */
export function encodeRgbaToPng(width: number, height: number, rgba: Uint8Array): Uint8Array {
  const rowSize = 1 + width * 3;
  const raw = new Uint8Array(rowSize * height);
  for (let y = 0; y < height; y += 1) {
    const rawRowStart = y * rowSize;
    raw[rawRowStart] = 0; // filter None
    for (let x = 0; x < width; x += 1) {
      const src = (y * width + x) * 4;
      const dst = rawRowStart + 1 + x * 3;
      raw[dst] = rgba[src];
      raw[dst + 1] = rgba[src + 1];
      raw[dst + 2] = rgba[src + 2];
    }
  }

  // Wrap raw scanlines in zlib stored blocks (max 65535 per block)
  const MAX_BLOCK = 65535;
  const blocks: Uint8Array[] = [new Uint8Array([0x78, 0x01])];
  let pos = 0;
  while (pos < raw.length) {
    const len = Math.min(MAX_BLOCK, raw.length - pos);
    const isFinal = pos + len >= raw.length ? 1 : 0;
    const header = new Uint8Array(5);
    header[0] = isFinal;
    header[1] = len & 0xff;
    header[2] = (len >>> 8) & 0xff;
    const nlen = (~len) & 0xffff;
    header[3] = nlen & 0xff;
    header[4] = (nlen >>> 8) & 0xff;
    blocks.push(header);
    blocks.push(raw.subarray(pos, pos + len));
    pos += len;
  }
  const adlerBuf = new Uint8Array(4);
  writeU32BE(adlerBuf, 0, adler32(raw));
  blocks.push(adlerBuf);

  const idatLen = blocks.reduce((acc, b) => acc + b.length, 0);
  const idatPayload = new Uint8Array(idatLen);
  let idatCursor = 0;
  for (const b of blocks) {
    idatPayload.set(b, idatCursor);
    idatCursor += b.length;
  }

  const ihdr = new Uint8Array(13);
  writeU32BE(ihdr, 0, width);
  writeU32BE(ihdr, 4, height);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 2; // RGB
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  const sig = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const ihdrChunk = buildPngChunk('IHDR', ihdr);
  const idatChunk = buildPngChunk('IDAT', idatPayload);
  const iendChunk = buildPngChunk('IEND', new Uint8Array(0));

  const out = new Uint8Array(sig.length + ihdrChunk.length + idatChunk.length + iendChunk.length);
  let cursor = 0;
  for (const part of [sig, ihdrChunk, idatChunk, iendChunk]) {
    out.set(part, cursor);
    cursor += part.length;
  }
  return out;
}

class PixelCanvas {
  readonly width: number;
  readonly height: number;
  readonly rgba: Uint8Array;

  constructor(width: number, height: number, bg: [number, number, number] = [255, 255, 255]) {
    this.width = width;
    this.height = height;
    this.rgba = new Uint8Array(width * height * 4);
    for (let i = 0; i < width * height; i += 1) {
      this.rgba[i * 4] = bg[0];
      this.rgba[i * 4 + 1] = bg[1];
      this.rgba[i * 4 + 2] = bg[2];
      this.rgba[i * 4 + 3] = 255;
    }
  }

  setPixel(x: number, y: number, color: [number, number, number]): void {
    const px = Math.round(x);
    const py = Math.round(y);
    if (px < 0 || px >= this.width || py < 0 || py >= this.height) return;
    const idx = (py * this.width + px) * 4;
    this.rgba[idx] = color[0];
    this.rgba[idx + 1] = color[1];
    this.rgba[idx + 2] = color[2];
    this.rgba[idx + 3] = 255;
  }

  fillRect(x0: number, y0: number, w: number, h: number, color: [number, number, number]): void {
    for (let y = y0; y < y0 + h; y += 1) {
      for (let x = x0; x < x0 + w; x += 1) {
        this.setPixel(x, y, color);
      }
    }
  }

  drawLine(
    x0: number,
    y0: number,
    x1: number,
    y1: number,
    color: [number, number, number],
    thickness = 1
  ): void {
    const steps = Math.max(Math.abs(x1 - x0), Math.abs(y1 - y0), 1) * 2;
    const half = Math.floor(thickness / 2);
    for (let i = 0; i <= steps; i += 1) {
      const t = i / steps;
      const x = x0 + (x1 - x0) * t;
      const y = y0 + (y1 - y0) * t;
      for (let dy = -half; dy <= half; dy += 1) {
        for (let dx = -half; dx <= half; dx += 1) {
          this.setPixel(x + dx, y + dy, color);
        }
      }
    }
  }

  drawCircle(cx: number, cy: number, r: number, color: [number, number, number]): void {
    for (let dy = -r; dy <= r; dy += 1) {
      for (let dx = -r; dx <= r; dx += 1) {
        if (dx * dx + dy * dy <= r * r) {
          this.setPixel(cx + dx, cy + dy, color);
        }
      }
    }
  }
}

export function buildSampleTemplateImages(): {
  grafikFungsi: Uint8Array;
  segitigaSiku: Uint8Array;
  petaWilayah: Uint8Array;
  diagramBatang: Uint8Array;
} {
  // 1. Parabolic graph diagram (240x150)
  const g = new PixelCanvas(240, 150, [248, 250, 252]);
  for (let gx = 20; gx <= 220; gx += 25) g.drawLine(gx, 15, gx, 135, [226, 232, 240], 1);
  for (let gy = 15; gy <= 135; gy += 24) g.drawLine(20, gy, 220, gy, [226, 232, 240], 1);
  g.drawLine(20, 111, 220, 111, [30, 41, 59], 2); // X axis
  g.drawLine(70, 15, 70, 135, [30, 41, 59], 2); // Y axis
  for (let px = 35; px <= 205; px += 1) {
    const xVal = (px - 120) / 35;
    const py = 111 - (xVal * xVal - 0.8) * 32;
    if (py >= 18 && py <= 132) {
      g.drawCircle(px, py, 1, [37, 99, 235]);
    }
  }
  g.drawCircle(89, 111, 3, [220, 38, 38]);
  g.drawCircle(151, 111, 3, [220, 38, 38]);

  // 2. Right triangle option image (180x110)
  const tri = new PixelCanvas(180, 110, [255, 255, 255]);
  tri.drawLine(1, 1, 178, 1, [203, 213, 225], 1);
  tri.drawLine(1, 108, 178, 108, [203, 213, 225], 1);
  tri.drawLine(30, 90, 145, 90, [15, 23, 42], 2);
  tri.drawLine(30, 90, 30, 22, [15, 23, 42], 2);
  tri.drawLine(30, 22, 145, 90, [37, 99, 235], 2);
  tri.drawLine(30, 76, 44, 76, [220, 38, 38], 1);
  tri.drawLine(44, 76, 44, 90, [220, 38, 38], 1);

  // 3. Map / zoning illustration (220x130)
  const map = new PixelCanvas(220, 130, [240, 249, 255]);
  map.fillRect(24, 24, 78, 42, [187, 247, 208]);
  map.fillRect(108, 22, 84, 52, [254, 240, 138]);
  map.fillRect(36, 72, 148, 36, [191, 219, 254]);
  map.drawLine(24, 24, 102, 24, [22, 101, 52], 2);
  map.drawLine(108, 22, 192, 74, [180, 83, 9], 2);
  map.drawCircle(72, 48, 4, [220, 38, 38]);
  map.drawCircle(148, 48, 4, [37, 99, 235]);

  // 4. Bar comparison diagram for BS statement (200x120)
  const bar = new PixelCanvas(200, 120, [255, 255, 255]);
  bar.drawLine(25, 100, 185, 100, [30, 41, 59], 2);
  bar.drawLine(25, 15, 25, 100, [30, 41, 59], 2);
  bar.fillRect(42, 60, 28, 39, [59, 130, 246]);
  bar.fillRect(88, 35, 28, 64, [16, 185, 129]);
  bar.fillRect(134, 48, 28, 51, [245, 158, 11]);

  return {
    grafikFungsi: encodeRgbaToPng(g.width, g.height, g.rgba),
    segitigaSiku: encodeRgbaToPng(tri.width, tri.height, tri.rgba),
    petaWilayah: encodeRgbaToPng(map.width, map.height, map.rgba),
    diagramBatang: encodeRgbaToPng(bar.width, bar.height, bar.rgba),
  };
}

function escapeXml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function wPara(text: string, opts?: { bold?: boolean; rtl?: boolean; extraXml?: string; sizeHalfPt?: number }): string {
  const rPrParts: string[] = [];
  if (opts?.bold) rPrParts.push('<w:b/>');
  if (opts?.sizeHalfPt) rPrParts.push(`<w:sz w:val="${opts.sizeHalfPt}"/><w:szCs w:val="${opts.sizeHalfPt}"/>`);
  if (opts?.rtl) rPrParts.push('<w:rtl/>');
  const rPr = rPrParts.length > 0 ? `<w:rPr>${rPrParts.join('')}</w:rPr>` : '';
  const pPr = opts?.rtl ? '<w:pPr><w:bidi/></w:pPr>' : '';
  return `<w:p>${pPr}${
    text
      ? `<w:r>${rPr}<w:t xml:space="preserve">${escapeXml(text)}</w:t></w:r>`
      : ''
  }${opts?.extraXml || ''}</w:p>`;
}

function wDrawingPara(params: {
  relId: string;
  docPrId: number;
  name: string;
  alt: string;
  widthPx: number;
  heightPx: number;
}): string {
  const emuW = Math.round(params.widthPx * 9525);
  const emuH = Math.round(params.heightPx * 9525);
  return `<w:p><w:r><w:drawing><wp:inline distT="0" distB="0" distL="0" distR="0"><wp:extent cx="${emuW}" cy="${emuH}"/><wp:docPr id="${params.docPrId}" name="${escapeXml(
    params.name
  )}" descr="${escapeXml(params.alt)}"/><a:graphic xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"><a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/picture"><pic:pic xmlns:pic="http://schemas.openxmlformats.org/drawingml/2006/picture"><pic:nvPicPr><pic:cNvPr id="${params.docPrId}" name="${escapeXml(
    params.name
  )}" descr="${escapeXml(
    params.alt
  )}"/><pic:cNvPicPr/></pic:nvPicPr><pic:blipFill><a:blip r:embed="${params.relId}"/><a:stretch><a:fillRect/></a:stretch></pic:blipFill><pic:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="${emuW}" cy="${emuH}"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom></pic:spPr></pic:pic></a:graphicData></a:graphic></wp:inline></w:drawing></w:r></w:p>`;
}

function wCell(innerXml: string, widthTwips = 1600, shadeHex?: string): string {
  const shd = shadeHex ? `<w:shd w:val="clear" w:color="auto" w:fill="${shadeHex}"/>` : '';
  return `<w:tc><w:tcPr><w:tcW w:w="${widthTwips}" w:type="dxa"/>${shd}</w:tcPr>${innerXml}</w:tc>`;
}

function wTable(rowsXml: string[]): string {
  return `<w:tbl><w:tblPr><w:tblBorders><w:top w:val="single" w:sz="6" w:space="0" w:color="94A3B8"/><w:left w:val="single" w:sz="6" w:space="0" w:color="94A3B8"/><w:bottom w:val="single" w:sz="6" w:space="0" w:color="94A3B8"/><w:right w:val="single" w:sz="6" w:space="0" w:color="94A3B8"/><w:insideH w:val="single" w:sz="4" w:space="0" w:color="CBD5E1"/><w:insideV w:val="single" w:sz="4" w:space="0" w:color="CBD5E1"/></w:tblBorders></w:tblPr>${rowsXml.join('')}</w:tbl>`;
}

/**
 * Generates the official single master DOCX import template
 * `TEMPLATE-IMPORT-SOAL-LENGKAP-MAS-V4.docx` containing:
 * - Package metadata block
 * - PG with stem image + Word OMML formula
 * - PG with option-level embedded images
 * - PGK with map image + nested table + Arabic RTL + Bahasa Jawa
 * - BS with statement-level embedded image
 */
export async function generateMasterQuestionTemplateDocx(): Promise<Uint8Array> {
  const images = buildSampleTemplateImages();
  const zip = new JSZip();

  zip.file(
    '[Content_Types].xml',
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/contenttypes">
  <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
  <Default Extension="xml" ContentType="application/xml"/>
  <Default Extension="png" ContentType="image/png"/>
  <Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>
</Types>`
  );

  zip.file(
    '_rels/.rels',
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>
</Relationships>`
  );

  zip.file(
    'word/_rels/document.xml.rels',
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rIdImg1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="media/img-grafik-q01.png"/>
  <Relationship Id="rIdImg2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="media/img-segitiga-q02.png"/>
  <Relationship Id="rIdImg3" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="media/img-peta-q03.png"/>
  <Relationship Id="rIdImg4" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="media/img-batang-q04.png"/>
</Relationships>`
  );

  zip.file('word/media/img-grafik-q01.png', images.grafikFungsi);
  zip.file('word/media/img-segitiga-q02.png', images.segitigaSiku);
  zip.file('word/media/img-peta-q03.png', images.petaWilayah);
  zip.file('word/media/img-batang-q04.png', images.diagramBatang);

  const metaRows = [
    ['ATRIBUT_PAKET', 'NILAI_METADATA_PAKET'],
    ['KODE_PAKET', 'FORMATIF-TERPADU-01'],
    ['NAMA_PAKET', 'Asesmen Terpadu Gambar, Rumus & Multibahasa'],
    ['MATA_PELAJARAN', 'Matematika & Lintas Mapel'],
    ['DURASI_MENIT', '90'],
    ['MODE_PENGGUNAAN', 'LATIHAN'],
    ['TAMPILKAN_SKOR', 'TIDAK'],
  ].map(([k, v], idx) =>
    `<w:tr>${wCell(wPara(k, { bold: idx === 0 || true, sizeHalfPt: 18 }), 2800, idx === 0 ? 'E2E8F0' : 'F8FAFC')}${wCell(
      wPara(v, { bold: idx === 0, sizeHalfPt: 18 }),
      6800,
      idx === 0 ? 'E2E8F0' : undefined
    )}</w:tr>`
  );

  // Word OMML equation f(x) = (x^2 - 4)/(x - 2)
  const ommlPara = `<w:p><w:r><w:t xml:space="preserve">Perhatikan fungsi berikut: </w:t></w:r><m:oMathPara><m:oMath><m:r><m:t>f</m:t></m:r><m:r><m:t>(x)=</m:t></m:r><m:f><m:num><m:sSup><m:e><m:r><m:t>x</m:t></m:r></m:e><m:sup><m:r><m:t>2</m:t></m:r></m:sup></m:sSup><m:r><m:t>-4</m:t></m:r></m:num><m:den><m:r><m:t>x-2</m:t></m:r></m:den></m:f></m:oMath></m:oMathPara></w:p>`;

  const nestedMiniTable = wTable([
    `<w:tr>${wCell(wPara('Zona', { bold: true, sizeHalfPt: 16 }), 1400, 'EEF2FF')}${wCell(
      wPara('Nilai', { bold: true, sizeHalfPt: 16 }),
      1400,
      'EEF2FF'
    )}</w:tr>`,
    `<w:tr>${wCell(wPara('Zona A', { sizeHalfPt: 16 }), 1400)}${wCell(wPara('85', { sizeHalfPt: 16 }), 1400)}</w:tr>`,
    `<w:tr>${wCell(wPara('Zona B', { sizeHalfPt: 16 }), 1400)}${wCell(wPara('92', { sizeHalfPt: 16 }), 1400)}</w:tr>`,
  ]);

  const headerRow = `<w:tr>${[
    ['ID_SOAL', 900],
    ['JENIS', 700],
    ['SOAL', 2800],
    ['OPSI_A', 1200],
    ['OPSI_B', 1100],
    ['OPSI_C', 1100],
    ['OPSI_D', 1100],
    ['OPSI_E', 1000],
    ['KUNCI', 900],
    ['BOBOT', 700],
  ]
    .map(([label, w]) =>
      wCell(wPara(String(label), { bold: true, sizeHalfPt: 16 }), Number(w), '1E3A8A')
    )
    .join('')}</w:tr>`.replace(/<w:rPr><w:b\/>/g, '<w:rPr><w:b/><w:color w:val="FFFFFF"/>');

  const rowQ01 = `<w:tr>${wCell(wPara('Q01', { bold: true }), 900)}${wCell(wPara('PG'), 700)}${wCell(
    wPara('Perhatikan grafik fungsi kuadrat pada gambar di bawah ini.') +
      wDrawingPara({
        relId: 'rIdImg1',
        docPrId: 101,
        name: 'grafik-fungsi-q01.png',
        alt: 'Grafik fungsi kuadrat memotong sumbu X',
        widthPx: 240,
        heightPx: 150,
      }) +
      ommlPara +
      wPara('Nilai fungsi saat x = 3 adalah ...'),
    2800
  )}${wCell(wPara('3'), 1200)}${wCell(wPara('5'), 1100)}${wCell(wPara('7'), 1100)}${wCell(
    wPara('9'),
    1100
  )}${wCell(wPara('11'), 1000)}${wCell(wPara('B', { bold: true }), 900)}${wCell(
    wPara('2'),
    700
  )}</w:tr>`;

  const rowQ02 = `<w:tr>${wCell(wPara('Q02', { bold: true }), 900)}${wCell(wPara('PG'), 700)}${wCell(
    wPara('Manakah gambar segitiga siku-siku yang memiliki sudut siku-siku di titik asal serta sisi tegak sesuai ilustrasi?'),
    2800
  )}${wCell(
    wPara('Segitiga siku-siku tepat pada titik asal') +
      wDrawingPara({
        relId: 'rIdImg2',
        docPrId: 102,
        name: 'segitiga-opsi-a.png',
        alt: 'Opsi A diagram segitiga siku-siku',
        widthPx: 180,
        heightPx: 110,
      }),
    1200
  )}${wCell(wPara('Segitiga sama sisi tanpa sudut 90 derajat'), 1100)}${wCell(
    wPara('Segitiga tumpul bersudut 120 derajat'),
    1100
  )}${wCell(wPara('Segitiga sembarang tumpul'), 1100)}${wCell(
    wPara('Garis sejajar tidak berpotongan'),
    1000
  )}${wCell(wPara('A', { bold: true }), 900)}${wCell(wPara('2'), 700)}</w:tr>`;

  const rowQ03 = `<w:tr>${wCell(wPara('Q03', { bold: true }), 900)}${wCell(wPara('PGK'), 700)}${wCell(
    wPara('Perhatikan peta zona wilayah dan tabel ringkasan berikut:') +
      wDrawingPara({
        relId: 'rIdImg3',
        docPrId: 103,
        name: 'peta-wilayah-q03.png',
        alt: 'Peta zona pengamatan wilayah sekolah',
        widthPx: 220,
        heightPx: 130,
      }) +
      nestedMiniTable +
      wPara('اقْرَأْ هٰذَا النَّصَّ بِعِنَايَةٍ ثُمَّ اخْتَرِ الإِجَابَاتِ الصَّحِيحَةَ', { rtl: true }) +
      wPara('Gatekna dhawuh: Pilih rong pranyatan kang trep karo tabel ing ndhuwur!'),
    2800
  )}${wCell(wPara('Zona B memiliki nilai pengamatan lebih tinggi daripada Zona A'), 1200)}${wCell(
    wPara('Nilai Zona A lebih besar daripada Zona B'),
    1100
  )}${wCell(wPara('Peta menampilkan pembagian tiga wilayah pengamatan'), 1100)}${wCell(
    wPara('Seluruh zona memiliki nilai di bawah 50'),
    1100
  )}${wCell(wPara('Data tidak dapat dibaca'), 1000)}${wCell(
    wPara('A,C', { bold: true }),
    900
  )}${wCell(wPara('3'), 700)}</w:tr>`;

  const rowQ04 = `<w:tr>${wCell(wPara('Q04', { bold: true }), 900)}${wCell(wPara('BS'), 700)}${wCell(
    wPara('Evaluasi pernyataan Benar (B) atau Salah (S) berdasarkan grafik perbandingan berikut.'),
    2800
  )}${wCell(
    wPara('Batang kedua memiliki tinggi paling besar pada diagram.') +
      wDrawingPara({
        relId: 'rIdImg4',
        docPrId: 104,
        name: 'diagram-batang-q04.png',
        alt: 'Diagram batang perbandingan tiga data',
        widthPx: 200,
        heightPx: 120,
      }),
    1200
  )}${wCell(wPara('Batang pertama lebih tinggi dibandingkan batang ketiga.'), 1100)}${wCell(
    wPara('Ketiga batang memiliki sumbu horizontal yang sama.'),
    1100
  )}${wCell(wPara(''), 1100)}${wCell(wPara(''), 1000)}${wCell(
    wPara('B,S,B', { bold: true }),
    900
  )}${wCell(wPara('3'), 700)}</w:tr>`;

  const questionsTable = wTable([headerRow, rowQ01, rowQ02, rowQ03, rowQ04]);

  const docXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"
  xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"
  xmlns:wp="http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing"
  xmlns:m="http://schemas.openxmlformats.org/officeDocument/2006/math">
  <w:body>
    ${wPara('TEMPLATE MASTER IMPORT SOAL LENGKAP — KUSUMA ASSESSMENT (SMA NEGERI 1 MLATI)', { bold: true, sizeHalfPt: 26 })}
    ${wPara('Panduan Singkat: (1) Isi metadata paket pada Tabel 1 opsional. (2) Isi atau tambah baris pada Tabel 2 untuk soal PG, PGK (kunci contoh: A,C), atau BS (kunci contoh: B,S,B; pernyataan diisi pada OPSI_A dst.). (3) Sisipkan gambar PNG/JPEG/WebP langsung ke sel Soal, Opsi, atau Pernyataan melalui menu Insert -> Pictures di Microsoft Word. (4) Unggah 1 file .docx ini di menu Admin > Bank Soal > Import Cerdas.', { sizeHalfPt: 18 })}
    ${wPara('TABEL 1 — METADATA PAKET SOAL (OPSIONAL)', { bold: true, sizeHalfPt: 20 })}
    ${wTable(metaRows)}
    ${wPara('')}
    ${wPara('TABEL 2 — DAFTAR BUTIR SOAL (GANTI ATAU TAMBAHKAN BARIS DI BAWAH HEADER)', { bold: true, sizeHalfPt: 20 })}
    ${questionsTable}
    <w:sectPr><w:pgSz w:w="16838" w:h="11906" w:orient="landscape"/></w:sectPr>
  </w:body>
</w:document>`;

  zip.file('word/document.xml', docXml);

  return zip.generateAsync({
    type: 'uint8array',
    compression: 'DEFLATE',
    compressionOptions: { level: 6 },
  });
}
