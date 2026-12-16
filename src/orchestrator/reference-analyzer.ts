import { createHash } from 'node:crypto';
import { createReadStream, existsSync } from 'node:fs';
import { mkdir, readdir, rm, writeFile } from 'node:fs/promises';
import { dirname, join, relative, resolve } from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { loadEnv } from '../config/env.js';

const execFileAsync = promisify(execFile);
const bundledFfmpegDirectory = resolve('node_modules/@remotion/compositor-win32-x64-msvc');

export type ReferenceAssets = {
  schemaVersion: 1;
  generatedAt: string;
  source: { path: string; sha256: string; sizeBytes: number };
  media: { durationSeconds: number; container: string; video: Record<string, unknown>; audio: Record<string, unknown> | null };
  extracted: { audioWav: string | null; sampledFrames: Array<{ timeSeconds: number; path: string }> };
  colorStats: ColorStats | null;
};

export type ColorStats = { meanLuma: number; lumaStdDev: number; meanSaturation: number; frameCount: number };

/** Statistik warna sederhana (0..1) dari frame sampel, diukur lokal lewat FFmpeg tanpa AI. */
async function measureColorStats(ffmpegPath: string, framePaths: string[]): Promise<ColorStats | null> {
  let count = 0;
  let lumaSum = 0;
  let lumaSquaredSum = 0;
  let saturationSum = 0;
  let frameCount = 0;
  for (const framePath of framePaths) {
    const { stdout } = await execFileAsync(ffmpegPath, [
      '-v', 'error', '-i', framePath, // FFmpeg bawaan Remotion tidak punya muxer rawvideo; image2pipe + codec rawvideo menghasilkan byte RGB yang sama.
      '-vf', 'scale=96:-2', '-f', 'image2pipe', '-c:v', 'rawvideo', '-pix_fmt', 'rgb24', 'pipe:1',
    ], { encoding: 'buffer', maxBuffer: 16 * 1024 * 1024 });
    const pixels = stdout as Buffer;
    if (pixels.length < 3) continue;
    frameCount += 1;
    for (let index = 0; index + 2 < pixels.length; index += 3) {
      const red = pixels[index]! / 255;
      const green = pixels[index + 1]! / 255;
      const blue = pixels[index + 2]! / 255;
      const luma = 0.2126 * red + 0.7152 * green + 0.0722 * blue;
      const max = Math.max(red, green, blue);
      const min = Math.min(red, green, blue);
      lumaSum += luma;
      lumaSquaredSum += luma * luma;
      saturationSum += max === 0 ? 0 : (max - min) / max;
      count += 1;
    }
  }
  if (count === 0) return null;
  const meanLuma = lumaSum / count;
  const round = (value: number) => Math.round(value * 1000) / 1000;
  return {
    meanLuma: round(meanLuma),
    lumaStdDev: round(Math.sqrt(Math.max(0, lumaSquaredSum / count - meanLuma * meanLuma))),
    meanSaturation: round(saturationSum / count),
    frameCount,
  };
}

function findTool(configuredPath: string, bundledName: string): string {
  if (configuredPath !== bundledName && existsSync(configuredPath)) return resolve(configuredPath);
  const bundledPath = join(bundledFfmpegDirectory, bundledName);
  return existsSync(bundledPath) ? bundledPath : configuredPath;
}

async function hashFile(path: string): Promise<string> {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  return hash.digest('hex');
}

async function runText(command: string, args: string[]): Promise<string> {
  const { stdout } = await execFileAsync(command, args, { encoding: 'utf8', maxBuffer: 32 * 1024 * 1024 });
  return stdout;
}

/** Extracts reproducible assets from a reference video. The source is only read. */
export async function analyzeReferenceAssets(input: string): Promise<ReferenceAssets> {
  const env = loadEnv();
  const sourcePath = resolve(input);
  if (!existsSync(sourcePath)) throw new Error(`Reference video not found: ${sourcePath}`);

  const ffmpegPath = findTool(env.FFMPEG_PATH, 'ffmpeg.exe');
  const ffprobePath = findTool(env.FFPROBE_PATH, 'ffprobe.exe');
  const analysisDirectory = join(dirname(sourcePath), 'analysis');
  const frameDirectory = join(analysisDirectory, 'frames');
  await mkdir(frameDirectory, { recursive: true });
  // Hapus frame dari referensi sebelumnya agar daftar sampel hanya berisi video yang sekarang.
  for (const name of await readdir(frameDirectory)) if (/^frame-\d+s\.jpg$/.test(name)) await rm(join(frameDirectory, name), { force: true });

  const probeText = await runText(ffprobePath, [
    '-v', 'error', '-show_format', '-show_streams', '-of', 'json', sourcePath,
  ]);
  const probe = JSON.parse(probeText) as {
    format: { duration: string; format_name: string; size: string };
    streams: Array<Record<string, unknown> & { codec_type?: string }>;
  };
  const durationSeconds = Number(probe.format.duration);
  if (!Number.isFinite(durationSeconds) || durationSeconds <= 0) throw new Error('Could not read reference duration');

  const frameTimes: number[] = [];
  const lastSafeSampleSeconds = Math.max(0, durationSeconds - 0.5);
  for (let time = 0; time <= lastSafeSampleSeconds; time += 10) frameTimes.push(time);
  const sampledFrames: ReferenceAssets['extracted']['sampledFrames'] = [];
  const absoluteFramePaths: string[] = [];
  for (const timeSeconds of frameTimes) {
    const framePath = join(frameDirectory, `frame-${String(timeSeconds).padStart(3, '0')}s.jpg`);
    await runText(ffmpegPath, [
      '-y', '-hide_banner', '-loglevel', 'error', '-ss', String(timeSeconds), '-i', sourcePath,
      '-map', '0:v:0', '-frames:v', '1', '-vf', 'scale=540:-2:out_range=pc,format=yuvj420p', '-q:v', '2', '-update', '1', framePath,
    ]);
    sampledFrames.push({ timeSeconds, path: relative(process.cwd(), framePath).replaceAll('\\', '/') });
    absoluteFramePaths.push(framePath);
  }

  const audioStream = probe.streams.find((stream) => stream.codec_type === 'audio');
  let audioWav: string | null = null;
  if (audioStream) {
    const audioPath = join(analysisDirectory, 'reference-audio.wav');
    await runText(ffmpegPath, [
      '-y', '-hide_banner', '-loglevel', 'error', '-i', sourcePath, '-map', '0:a:0', '-vn',
      '-ac', '1', '-ar', '16000', '-c:a', 'pcm_s16le', audioPath,
    ]);
    audioWav = relative(process.cwd(), audioPath).replaceAll('\\', '/');
  }

  const videoStream = probe.streams.find((stream) => stream.codec_type === 'video');
  if (!videoStream) throw new Error('Reference video has no video stream');
  const profile: ReferenceAssets = {
    schemaVersion: 1,
    generatedAt: new Date().toISOString(),
    source: {
      path: relative(process.cwd(), sourcePath).replaceAll('\\', '/'),
      sha256: await hashFile(sourcePath),
      sizeBytes: Number(probe.format.size),
    },
    media: {
      durationSeconds,
      container: probe.format.format_name,
      video: videoStream,
      audio: audioStream ?? null,
    },
    extracted: { audioWav, sampledFrames },
    colorStats: await measureColorStats(ffmpegPath, absoluteFramePaths),
  };

  await writeFile(join(analysisDirectory, 'reference_assets.json'), `${JSON.stringify(profile, null, 2)}\n`, 'utf8');
  return profile;
}

export function defaultReferencePath(): string {
  return resolve('projects/reference/reference.MP4');
}
