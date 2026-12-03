import { createHash } from 'node:crypto';
import { createReadStream, existsSync } from 'node:fs';
import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import { basename, extname, join, relative, resolve } from 'node:path';
import { homedir } from 'node:os';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { loadEnv } from '../config/env.js';
import { logger } from '../utils/logger.js';

const execFileAsync = promisify(execFile);
const supportedExtensions = new Set(['.mov', '.mp4', '.m4v', '.mkv', '.webm', '.avi']);
const bundledFfmpegDirectory = resolve('node_modules/@remotion/compositor-win32-x64-msvc');
const projectRoot = resolve('.');
const pythonPath = resolve('.phase3/venv/Scripts/python.exe');
const transcriptHelper = resolve('src/orchestrator/transcribe-audio.py');

type ProbeStream = {
  index: number;
  codec_type: 'video' | 'audio' | string;
  codec_name: string;
  width?: number;
  height?: number;
  r_frame_rate?: string;
  sample_rate?: string;
  channels?: number;
  bit_rate?: string;
  side_data_list?: Array<{ rotation?: number }>;
};

type ProbeResult = {
  streams: ProbeStream[];
  format: { duration: string; format_name: string; size: string };
};

type Transcript = {
  language: string;
  languageProbability: number;
  segments: Array<{
    start: number;
    end: number;
    text: string;
    averageLogProbability: number;
    noSpeechProbability: number;
    words: Array<{ start: number; end: number; text: string; probability: number }>;
  }>;
};

function resolveTool(configured: string, bundledName: string): string {
  if (existsSync(configured)) return resolve(configured);
  const bundled = join(bundledFfmpegDirectory, bundledName);
  return existsSync(bundled) ? bundled : configured;
}

async function runText(command: string, args: string[]): Promise<string> {
  const { stdout } = await execFileAsync(command, args, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  return stdout;
}

async function sha256(path: string): Promise<string> {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  return hash.digest('hex');
}

async function findCachedWhisperModel(modelName: string): Promise<string | null> {
  const snapshots = join(homedir(), '.cache', 'huggingface', 'hub', `models--Systran--faster-whisper-${modelName}`, 'snapshots');
  if (!existsSync(snapshots)) return null;
  const entries = await readdir(snapshots, { withFileTypes: true });
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const candidate = join(snapshots, entry.name);
    if (['config.json', 'model.bin', 'tokenizer.json', 'vocabulary.txt'].every((name) => existsSync(join(candidate, name)))) return candidate;
  }
  return null;
}

function groupSpeechSegments(segments: Transcript['segments']) {
  const groups: Array<{ start: number; end: number; text: string }> = [];
  for (const segment of segments) {
    const previous = groups.at(-1);
    if (previous && segment.start - previous.end <= 1.25) {
      previous.end = segment.end;
      previous.text = `${previous.text} ${segment.text}`.trim();
    } else {
      groups.push({ start: segment.start, end: segment.end, text: segment.text });
    }
  }
  return groups;
}

async function analyzeOne(inputPath: string, env: ReturnType<typeof loadEnv>, outputSlugOverride?: string) {
  const sourcePath = resolve(inputPath);
  const outputSlug = outputSlugOverride ?? basename(sourcePath, extname(sourcePath)).replace(/[^a-zA-Z0-9_-]/g, '_');
  const outputDirectory = resolve('projects/footage_analysis', outputSlug);
  const frameDirectory = join(outputDirectory, 'frames');
  await mkdir(frameDirectory, { recursive: true });
  const sourceHash = await sha256(sourcePath);

  const ffmpeg = resolveTool(env.FFMPEG_PATH, 'ffmpeg.exe');
  const ffprobe = resolveTool(env.FFPROBE_PATH, 'ffprobe.exe');
  const probeText = await runText(ffprobe, ['-v', 'error', '-show_format', '-show_streams', '-of', 'json', sourcePath]);
  const probe = JSON.parse(probeText) as ProbeResult;
  const durationSeconds = Number(probe.format.duration);
  const video = probe.streams.find((stream) => stream.codec_type === 'video');
  const audio = probe.streams.find((stream) => stream.codec_type === 'audio');
  if (!video) throw new Error(`No video stream found in ${sourcePath}`);
  if (!audio) throw new Error(`No audio stream found in ${sourcePath}; Phase 3 requires speech analysis.`);

  const audioPath = join(outputDirectory, 'audio.wav');
  await runText(ffmpeg, [
    '-y', '-hide_banner', '-loglevel', 'error', '-i', sourcePath, '-map', `0:${audio.index}`, '-vn',
    '-ac', '1', '-ar', '16000', '-c:a', 'pcm_s16le', audioPath,
  ]);

  const frameSamples: Array<{ timeSeconds: number; path: string }> = [];
  const lastSafeSampleSeconds = Math.max(0, durationSeconds - 0.5);
  for (let timeSeconds = 0; timeSeconds <= lastSafeSampleSeconds; timeSeconds += 2) {
    const framePath = join(frameDirectory, `frame-${String(timeSeconds).padStart(3, '0')}s.jpg`);
    await runText(ffmpeg, [
      '-y', '-hide_banner', '-loglevel', 'error', '-ss', String(timeSeconds), '-i', sourcePath,
      '-map', `0:${video.index}`, '-frames:v', '1', '-vf', 'scale=540:-2:out_range=pc,format=yuvj420p', '-q:v', '2', '-update', '1', framePath,
    ]);
    frameSamples.push({ timeSeconds, path: relative(projectRoot, framePath).replaceAll('\\', '/') });
  }

  if (!existsSync(pythonPath)) {
    throw new Error('Local transcription is not installed. Run `npm run setup:footage-analyzer` first.');
  }
  const modelDirectory = resolve('.phase3/models');
  const cachedModelPath = await findCachedWhisperModel(env.WHISPER_MODEL);
  const transcriptText = await runText(pythonPath, [transcriptHelper, audioPath, modelDirectory, env.WHISPER_MODEL, cachedModelPath ?? '']);
  const transcript = JSON.parse(transcriptText) as Transcript;
  const speechSegments = transcript.segments.filter((segment) => segment.text.length > 0 && segment.end > segment.start);
  const speechGroups = groupSpeechSegments(speechSegments);
  const firstSpeech = speechSegments[0];
  const lastSpeech = speechSegments.at(-1);
  const recommendedStartSeconds = firstSpeech ? Math.max(0, firstSpeech.start - 0.15) : null;
  const recommendedEndSeconds = lastSpeech ? Math.min(durationSeconds, lastSpeech.end + 0.35) : null;
  const rotation = video.side_data_list?.find((data) => typeof data.rotation === 'number')?.rotation ?? 0;
  const rotated = Math.abs(rotation) % 180 === 90;
  const outputPath = join(outputDirectory, 'footage_analysis.json');
  let retainedSceneReview: unknown;
  let retainedManualReviewNotes: Array<Record<string, unknown>> = [];
  if (existsSync(outputPath)) {
    try {
      const previous = JSON.parse(await readFile(outputPath, 'utf8')) as {
        source?: { sha256?: string };
        sceneReview?: { status?: string };
        manualReviewNotes?: Array<Record<string, unknown>>;
      };
      if (previous.source?.sha256 === sourceHash) {
        if (previous.sceneReview?.status === 'reviewed') retainedSceneReview = previous.sceneReview;
        retainedManualReviewNotes = previous.manualReviewNotes ?? [];
      }
    } catch {
      // Rebuild from media metadata and transcription if a previous report is malformed.
    }
  }

  const analysis = {
    schemaVersion: 1,
    generatedAt: new Date().toISOString(),
    source: {
      path: relative(projectRoot, sourcePath).replaceAll('\\', '/'),
      sha256: sourceHash,
      sizeBytes: Number(probe.format.size),
    },
    media: {
      durationSeconds,
      container: probe.format.format_name,
      video: {
        codec: video.codec_name,
        codedWidth: video.width,
        codedHeight: video.height,
        rotationDegrees: rotation,
        displayWidth: rotated ? video.height : video.width,
        displayHeight: rotated ? video.width : video.height,
        frameRate: video.r_frame_rate,
      },
      audio: { codec: audio.codec_name, sampleRateHz: Number(audio.sample_rate), channels: audio.channels, bitrateBps: Number(audio.bit_rate) },
    },
    transcription: {
      engine: 'faster-whisper',
      model: env.WHISPER_MODEL,
      inference: 'local CPU int8; source audio is not sent to an external transcription service',
      language: transcript.language,
      languageProbability: transcript.languageProbability,
      segments: speechSegments,
      reviewNotes: speechSegments
        .filter((segment) => segment.averageLogProbability < -0.65 || segment.noSpeechProbability > 0.8)
        .map((segment) => ({
          start: segment.start,
          end: segment.end,
          reason: 'Low transcription confidence; review this phrase before using it as a subtitle.',
        })),
    },
    speechActivity: {
      speechGroupCount: speechGroups.length,
      groups: speechGroups,
      firstSpeechSeconds: firstSpeech?.start ?? null,
      lastSpeechEndSeconds: lastSpeech?.end ?? null,
    },
    trimRecommendation: {
      startSeconds: recommendedStartSeconds,
      endSeconds: recommendedEndSeconds,
      durationSeconds: recommendedStartSeconds !== null && recommendedEndSeconds !== null
        ? Number((recommendedEndSeconds - recommendedStartSeconds).toFixed(3))
        : null,
      rationale: 'Start shortly before the first recognized speech and finish 0.35 seconds after the last recognized speech.',
    },
    visualSamples: frameSamples,
    manualReviewNotes: retainedManualReviewNotes,
    sceneReview: retainedSceneReview ?? {
      status: 'needs_visual_review',
      note: 'Review the extracted five-second frame samples and add scene labels before planning the edit.',
    },
  };

  await writeFile(outputPath, `${JSON.stringify(analysis, null, 2)}\n`, 'utf8');
  return { outputPath, analysis };
}

const env = loadEnv();
const target = process.argv[2];
const outputSlug = process.argv[3];
const rawDirectory = resolve('projects/raw');
const candidates = target
  ? [resolve(target)]
  : (await readdir(rawDirectory, { withFileTypes: true }))
    .filter((entry) => entry.isFile() && supportedExtensions.has(extname(entry.name).toLowerCase()))
    .map((entry) => join(rawDirectory, entry.name))
    .sort((a, b) => a.localeCompare(b));

if (candidates.length === 0) throw new Error('No supported raw videos found in projects/raw.');
for (const candidate of candidates) {
  const { outputPath, analysis } = await analyzeOne(candidate, env, outputSlug);
  logger.info({
    source: basename(candidate),
    output: relative(projectRoot, outputPath),
    durationSeconds: analysis.media.durationSeconds,
    transcriptSegments: analysis.transcription.segments.length,
    speechLanguage: analysis.transcription.language,
    trim: analysis.trimRecommendation,
  }, 'Raw footage analyzed');
}
