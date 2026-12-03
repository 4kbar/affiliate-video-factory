import { execFile } from 'node:child_process';
import { mkdir, readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import type { EditingPlan } from './editing-plan-schema.js';
import { loadEnv } from '../config/env.js';
import { measurePcm16Wav } from '../utils/pcm-gain-compressor.js';

const execFileAsync = promisify(execFile);
const projectRoot = path.resolve('.');
const outputDir = path.resolve('output', 'qa-audio');
const bundledFfmpegDirectory = path.resolve('node_modules', '@remotion', 'compositor-win32-x64-msvc');

type QaCheck = { name: string; passed: boolean; expected: string | number; actual: string | number | null };
type ProbeStream = {
  codec_name: string;
  codec_type: 'video' | 'audio' | string;
  width?: number;
  height?: number;
  avg_frame_rate?: string;
  nb_read_frames?: string;
  sample_rate?: string;
  channels?: number;
};

const resolveTool = (configured: string, bundled: string) =>
  path.isAbsolute(configured) && configured.includes(path.sep) ? configured : path.join(bundledFfmpegDirectory, `${bundled}.exe`);

export async function runRenderQa(options: {
  jobId: string;
  outputPath: string;
  plan: EditingPlan;
  projectSlug: string;
}): Promise<{
  schemaVersion: 1;
  jobId: string;
  projectSlug: string;
  checkedAt: string;
  passed: boolean;
  outputPath: string;
  fileSizeBytes: number;
  checks: QaCheck[];
  warnings: string[];
}> {
  const env = loadEnv();
  const ffmpeg = resolveTool(env.FFMPEG_PATH, 'ffmpeg');
  const ffprobe = resolveTool(env.FFPROBE_PATH, 'ffprobe');
  const checks: QaCheck[] = [];
  let fileSizeBytes = 0;
  let formatDuration: number | null = null;
  let videoStream: ProbeStream | undefined;
  let audioStream: ProbeStream | undefined;
  const file = await stat(options.outputPath).catch(() => null);
  if (file) fileSizeBytes = file.size;
  checks.push({ name: 'file-exists-and-size', passed: Boolean(file && file.size > 1_000_000), expected: '>1 MB', actual: file ? `${file.size} bytes` : null });

  if (file) {
    const probe = await execFileAsync(ffprobe, [
      '-v', 'error', '-count_frames', '-show_entries', 'format=duration:stream=codec_name,codec_type,width,height,avg_frame_rate,nb_read_frames,sample_rate,channels', '-of', 'json', options.outputPath,
    ], { cwd: projectRoot, maxBuffer: 2 * 1024 * 1024 });
    const parsed = JSON.parse(probe.stdout) as { format: { duration?: string }; streams: ProbeStream[] };
    formatDuration = Number(parsed.format.duration);
    videoStream = parsed.streams.find((stream) => stream.codec_type === 'video');
    audioStream = parsed.streams.find((stream) => stream.codec_type === 'audio');

    const [fpsNumerator, fpsDenominator] = (videoStream?.avg_frame_rate ?? '0/1').split('/').map(Number);
    const fps = fpsNumerator && fpsDenominator ? fpsNumerator / fpsDenominator : 0;
    checks.push({ name: 'video-codec', passed: videoStream?.codec_name === 'h264', expected: 'h264', actual: videoStream?.codec_name ?? null });
    checks.push({ name: 'portrait-resolution', passed: videoStream?.width === 1080 && videoStream.height === 1920, expected: '1080x1920', actual: videoStream ? `${videoStream.width}x${videoStream.height}` : null });
    checks.push({ name: 'frame-rate', passed: Math.abs(fps - options.plan.render.fps) < 0.01, expected: options.plan.render.fps, actual: fps });
    checks.push({ name: 'duration', passed: Number.isFinite(formatDuration) && Math.abs(formatDuration - options.plan.timeline.durationSeconds) <= 0.12, expected: options.plan.timeline.durationSeconds, actual: formatDuration });
    checks.push({ name: 'audio-codec', passed: audioStream?.codec_name === 'aac', expected: 'aac', actual: audioStream?.codec_name ?? null });
    checks.push({ name: 'audio-format', passed: audioStream?.sample_rate === '48000' && audioStream.channels === 2, expected: '48000 Hz stereo', actual: audioStream ? `${audioStream.sample_rate} Hz / ${audioStream.channels} channel(s)` : null });

    const decodedFrames = Number(videoStream?.nb_read_frames ?? 0);
    const expectedFrames = Math.ceil(options.plan.timeline.durationSeconds * options.plan.render.fps);
    checks.push({ name: 'video-decode', passed: decodedFrames === expectedFrames, expected: `${expectedFrames} decoded frames`, actual: `${decodedFrames} decoded frames` });

    if (audioStream) {
      await mkdir(outputDir, { recursive: true });
      const audioPath = path.join(outputDir, `${options.jobId}.wav`);
      await execFileAsync(ffmpeg, ['-y', '-v', 'error', '-i', options.outputPath, '-map', '0:a:0', '-c:a', 'pcm_s16le', '-ar', '48000', '-ac', '2', audioPath], {
        cwd: projectRoot,
        maxBuffer: 2 * 1024 * 1024,
      });
      const audioStats = measurePcm16Wav(await readFile(audioPath));
      checks.push({ name: 'audio-peak', passed: audioStats.peakDbfs <= -1, expected: '<=-1 dBFS after AAC decode', actual: `${audioStats.peakDbfs.toFixed(2)} dBFS` });
      checks.push({ name: 'audio-not-silent', passed: audioStats.rmsDbfs > -50, expected: 'RMS > -50 dBFS', actual: `${audioStats.rmsDbfs.toFixed(2)} dBFS` });
    }
  }

  const warnings = options.plan.subtitles.entries.some((entry) => entry.needsManualReview)
    ? [`${options.plan.subtitles.entries.filter((entry) => entry.needsManualReview).length} subtitle card(s) have low-confidence notes; captions are included and should be reviewed.`]
    : [];
  return {
    schemaVersion: 1,
    jobId: options.jobId,
    projectSlug: options.projectSlug,
    checkedAt: new Date().toISOString(),
    passed: checks.every((check) => check.passed),
    outputPath: options.outputPath,
    fileSizeBytes,
    checks,
    warnings,
  };
}
