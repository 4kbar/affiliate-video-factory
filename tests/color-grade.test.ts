import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { applyColorGrade, encodePng, orientImage, readJpegOrientation, type RgbaImage } from '../src/image/color-grade.ts';
import { gradeImageFile } from '../src/orchestrator/grade-image.ts';
import { imageFormatFromSignature, mediaKindFromName } from '../src/utils/media-kind.ts';

const directories: string[] = [];
afterEach(() => {
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
});
const scratch = () => {
  const directory = mkdtempSync(join(tmpdir(), 'avf-grade-'));
  directories.push(directory);
  return directory;
};

const pixel = (r: number, g: number, b: number, a = 255): RgbaImage => ({ width: 1, height: 1, data: Buffer.from([r, g, b, a]) });
const rgba = (image: RgbaImage) => [...image.data];

/** Gambar w×h yang tiap pikselnya unik: R = x, G = y. */
const labelled = (width: number, height: number): RgbaImage => {
  const data = Buffer.alloc(width * height * 4);
  for (let y = 0; y < height; y += 1) for (let x = 0; x < width; x += 1) data.set([x, y, 0, 255], (y * width + x) * 4);
  return { width, height, data };
};
const at = (image: RgbaImage, x: number, y: number) => [...image.data.subarray((y * image.width + x) * 4, (y * image.width + x) * 4 + 2)];

/** JPEG minimal (SOI + APP1 Exif dengan satu tag Orientation + EOI). */
const exifJpeg = (orientation: number, byteOrder: 'II' | 'MM') => {
  const little = byteOrder === 'II';
  const tiff = Buffer.alloc(26);
  tiff.write(byteOrder, 0, 'latin1');
  const u16 = (value: number, at: number) => (little ? tiff.writeUInt16LE(value, at) : tiff.writeUInt16BE(value, at));
  const u32 = (value: number, at: number) => (little ? tiff.writeUInt32LE(value, at) : tiff.writeUInt32BE(value, at));
  u16(42, 2); u32(8, 4); u16(1, 8);
  u16(0x0112, 10); u16(3, 12); u32(1, 14); u16(orientation, 18);
  const body = Buffer.concat([Buffer.from('Exif\0\0', 'latin1'), tiff]);
  const length = Buffer.alloc(2);
  length.writeUInt16BE(body.length + 2);
  return Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe1]), length, body, Buffer.from([0xff, 0xd9])]);
};

describe('applyColorGrade', () => {
  it('leaves pixels unchanged with a neutral grade', () => {
    expect(rgba(applyColorGrade(pixel(200, 100, 50, 77), { contrast: 1, saturation: 1, brightness: 1 }))).toEqual([200, 100, 50, 77]);
  });

  it('matches the CSS saturate(0) luminance and keeps alpha', () => {
    // 0.213·200 + 0.715·100 + 0.072·50 = 117.7
    expect(rgba(applyColorGrade(pixel(200, 100, 50, 10), { contrast: 1, saturation: 0, brightness: 1 }))).toEqual([118, 118, 118, 10]);
  });

  it('applies contrast around mid-grey and brightness as a multiplier, clamped to 0..255', () => {
    expect(rgba(applyColorGrade(pixel(255, 0, 100), { contrast: 1.5, saturation: 1, brightness: 1 }))).toEqual([255, 0, 86, 255]);
    expect(rgba(applyColorGrade(pixel(200, 100, 50), { contrast: 1, saturation: 1, brightness: 0.5 }))).toEqual([100, 50, 25, 255]);
  });
});

describe('EXIF orientation', () => {
  it('reads the orientation tag in both byte orders', () => {
    expect(readJpegOrientation(exifJpeg(6, 'II'))).toBe(6);
    expect(readJpegOrientation(exifJpeg(8, 'MM'))).toBe(8);
  });

  it('defaults to upright without EXIF or for non-JPEG data', () => {
    expect(readJpegOrientation(Buffer.from([0xff, 0xd8, 0xff, 0xd9]))).toBe(1);
    expect(readJpegOrientation(Buffer.from('not a jpeg'))).toBe(1);
  });

  it('rotates pixels so the displayed image is upright', () => {
    const source = labelled(3, 2);
    const cw = orientImage(source, 6);
    expect([cw.width, cw.height]).toEqual([2, 3]);
    expect(at(cw, 0, 0)).toEqual([0, 1]); // bottom-left moves to top-left
    expect(at(cw, 1, 0)).toEqual([0, 0]);
    const ccw = orientImage(source, 8);
    expect(at(ccw, 0, 0)).toEqual([2, 0]); // top-right moves to top-left
    const half = orientImage(source, 3);
    expect(at(half, 0, 0)).toEqual([2, 1]);
    expect(orientImage(source, 1)).toBe(source);
  });
});

describe('media kind', () => {
  it('routes by extension and verifies image signatures', () => {
    expect(mediaKindFromName('IMG_1.MOV')).toBe('video');
    expect(mediaKindFromName('foto.JPEG')).toBe('image');
    expect(mediaKindFromName('foto.heic')).toBeNull();
    expect(imageFormatFromSignature(Buffer.from([0xff, 0xd8, 0xff, 0xe0]))).toBe('jpeg');
    expect(imageFormatFromSignature(encodePng(pixel(1, 2, 3)).subarray(0, 8))).toBe('png');
    expect(imageFormatFromSignature(Buffer.from('ftypheic'))).toBeNull();
  });
});

const ffmpeg = resolve('node_modules/@remotion/compositor-win32-x64-msvc/ffmpeg.exe');
const decodeRgba = (filePath: string) => execFileSync(ffmpeg, ['-v', 'error', '-i', filePath, '-f', 'image2pipe', '-c:v', 'rawvideo', '-pix_fmt', 'rgba', 'pipe:1']);

describe.runIf(existsSync(ffmpeg))('gradeImageFile with the bundled FFmpeg', () => {
  const grade = { contrast: 1.08, saturation: 1.1, brightness: 1 };

  it('keeps PNG as PNG at the same size with the CSS grade applied', async () => {
    const directory = scratch();
    const source = labelled(4, 3);
    writeFileSync(join(directory, 'in.png'), encodePng(source));
    const result = await gradeImageFile({ sourcePath: join(directory, 'in.png'), outputPath: join(directory, 'out.png'), grade, tempDirectory: directory });
    expect(result).toEqual({ format: 'png', width: 4, height: 3, orientation: 1 });
    expect(decodeRgba(join(directory, 'out.png')).equals(applyColorGrade(source, grade).data)).toBe(true);
  });

  it('writes an upright JPEG from a sideways phone photo and leaves the source untouched', async () => {
    const directory = scratch();
    writeFileSync(join(directory, 'plain.png'), encodePng(labelled(40, 20)));
    execFileSync(ffmpeg, ['-v', 'error', '-i', join(directory, 'plain.png'), '-c:v', 'mjpeg', '-pix_fmt', 'yuvj420p', join(directory, 'plain.jpg')]);
    // Sisipkan APP1 Exif dengan Orientation 6 tepat setelah SOI, seperti foto ponsel yang diambil tegak.
    const exif = exifJpeg(6, 'MM');
    const jpeg = readFileSync(join(directory, 'plain.jpg'));
    const sideways = Buffer.concat([jpeg.subarray(0, 2), exif.subarray(2, exif.length - 2), jpeg.subarray(2)]);
    writeFileSync(join(directory, 'phone.jpg'), sideways);
    const result = await gradeImageFile({ sourcePath: join(directory, 'phone.jpg'), outputPath: join(directory, 'graded.jpg'), grade, tempDirectory: directory });
    expect(result).toEqual({ format: 'jpeg', width: 20, height: 40, orientation: 6 });
    expect(readFileSync(join(directory, 'phone.jpg')).equals(sideways)).toBe(true);
    expect(imageFormatFromSignature(readFileSync(join(directory, 'graded.jpg')))).toBe('jpeg');
  });

  it('rejects a file whose content is not JPEG or PNG', async () => {
    const directory = scratch();
    writeFileSync(join(directory, 'fake.jpg'), 'not an image');
    await expect(gradeImageFile({ sourcePath: join(directory, 'fake.jpg'), outputPath: join(directory, 'x.jpg'), grade, tempDirectory: directory }))
      .rejects.toThrow(/bukan file JPEG atau PNG/);
  });
});
