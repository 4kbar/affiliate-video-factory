import { execFile } from 'node:child_process';
import { mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { applyColorGrade, encodePng, orientImage, readJpegOrientation, type ColorGrade } from '../image/color-grade.ts';
import { readImageFormat } from '../utils/media-kind.ts';

const execFileAsync = promisify(execFile);
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
// FFmpeg yang sama dengan render video, supaya decode foto tidak bergantung pada instalasi sistem.
const toolDirectory = path.join(root, 'node_modules', '@remotion', 'compositor-win32-x64-msvc');
const ffmpeg = path.join(toolDirectory, 'ffmpeg.exe');
const ffprobe = path.join(toolDirectory, 'ffprobe.exe');

type ImageProbe = { codec: string; width: number; height: number };

async function probeImage(filePath: string): Promise<ImageProbe> {
  const { stdout } = await execFileAsync(ffprobe, [
    '-v', 'error', '-select_streams', 'v:0', '-show_entries', 'stream=codec_name,width,height', '-of', 'json', filePath,
  ], { maxBuffer: 1024 * 1024 });
  const stream = (JSON.parse(stdout) as { streams?: Array<{ codec_name?: string; width?: number; height?: number }> }).streams?.[0];
  if (!stream?.width || !stream.height) throw new Error(`FFprobe tidak bisa membaca ukuran foto ${path.basename(filePath)}.`);
  return { codec: String(stream.codec_name), width: stream.width, height: stream.height };
}

export type GradeImageResult = {
  format: 'jpeg' | 'png';
  width: number;
  height: number;
  orientation: number;
};

/**
 * Color grade satu foto dengan grade dari profil referensi. Sumber hanya dibaca; hasil ditulis ke outputPath
 * dengan format yang sama (JPEG atau PNG), sudah diputar tegak sesuai EXIF, pada resolusi aslinya.
 */
export async function gradeImageFile(options: { sourcePath: string; outputPath: string; grade: ColorGrade; tempDirectory: string }): Promise<GradeImageResult> {
  const format = await readImageFormat(options.sourcePath);
  if (!format) throw new Error(`${path.basename(options.sourcePath)} bukan file JPEG atau PNG yang valid.`);
  const { width, height } = await probeImage(options.sourcePath);
  const orientation = format === 'jpeg' ? readJpegOrientation(await readFile(options.sourcePath)) : 1;

  // -noautorotate: orientasi diterapkan di orientImage agar hasilnya sama di semua build FFmpeg.
  const { stdout } = await execFileAsync(ffmpeg, [
    '-v', 'error', '-noautorotate', '-i', options.sourcePath, '-frames:v', '1',
    '-f', 'image2pipe', '-c:v', 'rawvideo', '-pix_fmt', 'rgba', 'pipe:1',
  ], { encoding: 'buffer', maxBuffer: width * height * 4 + 1024 * 1024 });
  const pixels = stdout as Buffer;
  if (pixels.length !== width * height * 4) throw new Error(`Decode foto menghasilkan ${pixels.length} byte, diharapkan ${width * height * 4}.`);

  const graded = orientImage(applyColorGrade({ width, height, data: pixels }, options.grade), orientation);
  await mkdir(path.dirname(options.outputPath), { recursive: true });
  if (format === 'png') {
    await writeFile(options.outputPath, encodePng(graded));
  } else {
    await mkdir(options.tempDirectory, { recursive: true });
    const intermediate = path.join(options.tempDirectory, `${path.basename(options.outputPath)}.grade.png`);
    try {
      await writeFile(intermediate, encodePng(graded, 1));
      await execFileAsync(ffmpeg, [
        '-y', '-v', 'error', '-i', intermediate, '-frames:v', '1', '-update', '1',
        '-c:v', 'mjpeg', '-q:v', '2', '-pix_fmt', 'yuvj420p', options.outputPath,
      ], { maxBuffer: 1024 * 1024 });
    } finally {
      await rm(intermediate, { force: true });
    }
  }
  return { format, width: graded.width, height: graded.height, orientation };
}

type QaCheck = { name: string; passed: boolean; expected: string | number; actual: string | number | null };

/** QA foto: hasil bisa dibaca, formatnya sama dengan sumber, dan resolusinya tidak berubah. */
export async function runImageQa(options: { jobId: string; projectSlug: string; outputPath: string; expected: GradeImageResult }) {
  const fileSizeBytes = (await stat(options.outputPath)).size;
  const probe = await probeImage(options.outputPath).catch(() => null);
  const expectedCodec = options.expected.format === 'png' ? 'png' : 'mjpeg';
  const checks: QaCheck[] = [
    { name: 'file-not-empty', passed: fileSizeBytes > 0, expected: '> 0 bytes', actual: fileSizeBytes },
    { name: 'image-codec', passed: probe?.codec === expectedCodec, expected: expectedCodec, actual: probe?.codec ?? null },
    { name: 'image-width', passed: probe?.width === options.expected.width, expected: options.expected.width, actual: probe?.width ?? null },
    { name: 'image-height', passed: probe?.height === options.expected.height, expected: options.expected.height, actual: probe?.height ?? null },
  ];
  const warnings = options.expected.orientation > 1
    ? [`Foto diputar tegak sesuai EXIF orientation ${options.expected.orientation}; metadata EXIF tidak disalin ke hasil.`]
    : [];
  return {
    schemaVersion: 1 as const,
    mediaKind: 'image' as const,
    jobId: options.jobId,
    projectSlug: options.projectSlug,
    checkedAt: new Date().toISOString(),
    passed: checks.every((check) => check.passed),
    outputPath: path.relative(root, options.outputPath).replaceAll('\\', '/'),
    fileSizeBytes,
    checks,
    warnings,
  };
}
