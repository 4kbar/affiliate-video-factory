import { crc32, deflateSync } from 'node:zlib';

/** Bagian gaya render yang mengatur warna; sama dengan RenderStyle['grade'] tanpa shade. */
export type ColorGrade = { contrast: number; saturation: number; brightness: number };

/** Piksel RGBA 8-bit, baris demi baris, tanpa padding. */
export type RgbaImage = { width: number; height: number; data: Buffer };

const clamp01 = (value: number) => (value < 0 ? 0 : value > 1 ? 1 : value);

/**
 * Menerapkan grade dengan rumus filter CSS yang dipakai komposisi Remotion
 * (`contrast(k) saturate(s) brightness(b)`, dalam urutan itu), sehingga foto mendapat warna yang
 * sama dengan video. Rumus mengikuti spesifikasi W3C Filter Effects: tiap fungsi dihitung di ruang
 * sRGB dan hasilnya dipotong ke 0..1 sebelum fungsi berikutnya. Alpha tidak diubah.
 */
export function applyColorGrade(image: RgbaImage, grade: ColorGrade): RgbaImage {
  const { contrast: k, saturation: s, brightness: b } = grade;
  const contrastLut = new Float64Array(256);
  for (let value = 0; value < 256; value += 1) contrastLut[value] = clamp01((value / 255 - 0.5) * k + 0.5);
  // Matriks saturate() dari spesifikasi (koefisien luminans 0.213 / 0.715 / 0.072).
  const rr = 0.213 + 0.787 * s, rg = 0.715 - 0.715 * s, rb = 0.072 - 0.072 * s;
  const gr = 0.213 - 0.213 * s, gg = 0.715 + 0.285 * s, gb = 0.072 - 0.072 * s;
  const br = 0.213 - 0.213 * s, bg = 0.715 - 0.715 * s, bb = 0.072 + 0.928 * s;
  const source = image.data;
  const output = Buffer.allocUnsafe(source.length);
  for (let index = 0; index < source.length; index += 4) {
    const red = contrastLut[source[index]!]!;
    const green = contrastLut[source[index + 1]!]!;
    const blue = contrastLut[source[index + 2]!]!;
    output[index] = Math.round(clamp01(clamp01(rr * red + rg * green + rb * blue) * b) * 255);
    output[index + 1] = Math.round(clamp01(clamp01(gr * red + gg * green + gb * blue) * b) * 255);
    output[index + 2] = Math.round(clamp01(clamp01(br * red + bg * green + bb * blue) * b) * 255);
    output[index + 3] = source[index + 3]!;
  }
  return { width: image.width, height: image.height, data: output };
}

/**
 * Nilai tag EXIF Orientation (1..8) dari file JPEG, atau 1 bila tidak ada. Foto ponsel sering disimpan
 * miring dengan tag ini; FFmpeg tidak memutarnya, jadi orientasi diterapkan sendiri lewat orientImage.
 */
export function readJpegOrientation(file: Buffer): number {
  if (file.length < 4 || file[0] !== 0xff || file[1] !== 0xd8) return 1;
  let offset = 2;
  while (offset + 4 <= file.length) {
    if (file[offset] !== 0xff) return 1;
    const marker = file[offset + 1]!;
    // SOS atau EOI: data gambar dimulai, tidak ada segmen APP lagi.
    if (marker === 0xda || marker === 0xd9) return 1;
    const segmentLength = file.readUInt16BE(offset + 2);
    const segmentStart = offset + 4;
    if (marker === 0xe1 && file.toString('latin1', segmentStart, segmentStart + 6) === 'Exif\0\0') {
      return orientationFromTiff(file.subarray(segmentStart + 6, offset + 2 + segmentLength));
    }
    offset += 2 + segmentLength;
  }
  return 1;
}

function orientationFromTiff(tiff: Buffer): number {
  if (tiff.length < 8) return 1;
  const byteOrder = tiff.toString('latin1', 0, 2);
  if (byteOrder !== 'II' && byteOrder !== 'MM') return 1;
  const little = byteOrder === 'II';
  const u16 = (at: number) => (little ? tiff.readUInt16LE(at) : tiff.readUInt16BE(at));
  const u32 = (at: number) => (little ? tiff.readUInt32LE(at) : tiff.readUInt32BE(at));
  const ifd = u32(4);
  if (ifd + 2 > tiff.length) return 1;
  const entries = u16(ifd);
  for (let entry = 0; entry < entries; entry += 1) {
    const at = ifd + 2 + entry * 12;
    if (at + 12 > tiff.length) return 1;
    if (u16(at) === 0x0112) {
      const value = u16(at + 8);
      return value >= 1 && value <= 8 ? value : 1;
    }
  }
  return 1;
}

/** Memutar/membalik piksel sesuai nilai EXIF Orientation sehingga hasilnya tegak tanpa metadata. */
export function orientImage(image: RgbaImage, orientation: number): RgbaImage {
  if (orientation <= 1 || orientation > 8) return image;
  const { width: w, height: h, data } = image;
  const swap = orientation >= 5;
  const width = swap ? h : w;
  const height = swap ? w : h;
  const output = Buffer.allocUnsafe(data.length);
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      let sx: number;
      let sy: number;
      switch (orientation) {
        case 2: sx = w - 1 - x; sy = y; break;
        case 3: sx = w - 1 - x; sy = h - 1 - y; break;
        case 4: sx = x; sy = h - 1 - y; break;
        case 5: sx = y; sy = x; break;
        case 6: sx = y; sy = h - 1 - x; break;
        case 7: sx = w - 1 - y; sy = h - 1 - x; break;
        default: sx = w - 1 - y; sy = x; break; // 8
      }
      data.copy(output, (y * width + x) * 4, (sy * w + sx) * 4, (sy * w + sx) * 4 + 4);
    }
  }
  return { width, height, data: output };
}

const pngChunk = (type: string, body: Buffer) => {
  const typeAndBody = Buffer.concat([Buffer.from(type, 'latin1'), body]);
  const length = Buffer.alloc(4);
  length.writeUInt32BE(body.length);
  const checksum = Buffer.alloc(4);
  checksum.writeUInt32BE(crc32(typeAndBody));
  return Buffer.concat([length, typeAndBody, checksum]);
};

/** Menyandikan RGBA 8-bit ke PNG (tanpa filter baris). FFmpeg bawaan Remotion tidak bisa membaca raw RGB. */
export function encodePng(image: RgbaImage, compressionLevel = 6): Buffer {
  const header = Buffer.alloc(13);
  header.writeUInt32BE(image.width, 0);
  header.writeUInt32BE(image.height, 4);
  header[8] = 8; // bit depth
  header[9] = 6; // RGBA
  const stride = image.width * 4;
  const scanlines = Buffer.alloc((stride + 1) * image.height);
  for (let y = 0; y < image.height; y += 1) image.data.copy(scanlines, y * (stride + 1) + 1, y * stride, (y + 1) * stride);
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    pngChunk('IHDR', header),
    pngChunk('IDAT', deflateSync(scanlines, { level: compressionLevel })),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}
