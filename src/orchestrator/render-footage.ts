import { createHash } from 'node:crypto';
import { execFile, spawn } from 'node:child_process';
import { access, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { editingPlanSchema } from './editing-plan-schema.ts';
import { defaultRenderStyle } from '../../remotion/src/render-style.ts';
import { applyPcm16WavGainWithPeakCompression } from '../utils/pcm-gain-compressor.ts';

const execFileAsync = promisify(execFile);
const readOption = (name: string) => process.argv.find((argument) => argument.startsWith(`--${name}=`))?.slice(name.length + 3);
const clipSlug = readOption('clip') ?? 'IMG_3536';
if (!/^[a-zA-Z0-9_-]+$/.test(clipSlug)) throw new Error('Clip name must contain only letters, numbers, underscores, and dashes.');
const outputOption = readOption('output');
const runProcess = (executable: string, args: string[], options: { cwd: string; env?: NodeJS.ProcessEnv }) => new Promise<void>((resolve, reject) => {
  const child = spawn(executable, args, { ...options, stdio: 'inherit' });
  child.once('error', reject);
  child.once('exit', (code, signal) => {
    if (code === 0) resolve();
    else reject(new Error(`${path.basename(executable)} exited with ${signal ?? `code ${code}`}`));
  });
});
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const planPath = path.join(root, 'projects', 'editing_plans', clipSlug, 'editing_plan.json');
const outputDir = path.join(root, 'output');
const doneDir = path.join(root, 'projects', 'done');
const renderAssetsDir = path.join(outputDir, 'render-assets');
const ffmpeg = path.join(root, 'node_modules', '@remotion', 'compositor-win32-x64-msvc', 'ffmpeg.exe');
const ffprobe = path.join(root, 'node_modules', '@remotion', 'compositor-win32-x64-msvc', 'ffprobe.exe');
const remotionCli = path.join(root, 'node_modules', '@remotion', 'cli', 'remotion-cli.js');
const videoOnlyPath = path.join(outputDir, `${clipSlug}-phase5-video-only.mp4`);
// Remotion menyalin seluruh public dir ke setiap bundle; folder per-klip menjaga salinan itu hanya satu video.
const clipPublicDir = path.join(renderAssetsDir, clipSlug);
const trimmedVideoPath = path.join(clipPublicDir, `${clipSlug}-trimmed.mp4`);
const sourceAudioPath = path.join(outputDir, `${clipSlug}-source-audio.wav`);
const gainedAudioPath = path.join(outputDir, `${clipSlug}-gained-audio.wav`);
const propsPath = path.join(outputDir, `${clipSlug}-phase5-props.json`);
const finalPath = outputOption ? path.resolve(root, outputOption) : path.join(doneDir, `${clipSlug}-final.mp4`);
const audioOnly = process.argv.includes('--audio-only');

const main = async () => {
  await mkdir(outputDir, { recursive: true });
  await mkdir(doneDir, { recursive: true });
  await mkdir(clipPublicDir, { recursive: true });

  const plan = editingPlanSchema.parse(JSON.parse(await readFile(planPath, 'utf8')));
  const sourcePath = path.resolve(root, plan.source.footagePath);
  const sourceBytes = await readFile(sourcePath);
  const sourceHash = createHash('sha256').update(sourceBytes).digest('hex');
  if (sourceHash !== plan.source.footageSha256) {
    throw new Error('Raw footage SHA-256 differs from the approved editing plan. Refusing to render a different source.');
  }

  const probe = await execFileAsync(ffprobe, [
    '-v', 'error', '-select_streams', 'v:0', '-show_entries', 'stream=avg_frame_rate,duration', '-of', 'json', sourcePath,
  ], { maxBuffer: 2 * 1024 * 1024 });
  const videoStream = (JSON.parse(probe.stdout) as { streams: Array<{ avg_frame_rate: string; duration?: string }> }).streams[0];
  if (!videoStream) throw new Error('FFprobe could not find a video stream in the source footage.');
  const [fpsNumerator, fpsDenominator] = videoStream.avg_frame_rate.split('/').map(Number);
  if (fpsNumerator === undefined || fpsDenominator === undefined || fpsDenominator === 0) {
    throw new Error(`Source frame rate is invalid: ${videoStream.avg_frame_rate}`);
  }
  const sourceFps = fpsNumerator / fpsDenominator;
  const sourceDurationSeconds = Number(videoStream.duration);
  if (!Number.isFinite(sourceFps) || !Number.isFinite(sourceDurationSeconds)) throw new Error('Source video timing metadata is invalid.');
  if (plan.sourceRange.endSeconds > sourceDurationSeconds) throw new Error('The editing plan ends after the source footage.');

  // Tampilkan semua subtitle; confidence rendah tetap ditandai di editing plan dan QA.
  const captions = plan.subtitles.entries
    .map((entry) => ({ startSeconds: entry.timelineStartSeconds, endSeconds: entry.timelineEndSeconds, text: entry.text }));
  const props = {
    title: 'Affiliate Video Factory',
    subtitle: 'Automated Video Production',
    backgroundColor: '#111827',
    accentColor: '#ffe12b',
    videoFile: path.basename(trimmedVideoPath),
    durationSeconds: plan.timeline.durationSeconds,
    sourceFps: plan.render.fps,
    sourceDurationSeconds: plan.timeline.durationSeconds,
    sourceStartSeconds: 0,
    sourceEndSeconds: plan.timeline.durationSeconds,
    captions,
    // Gaya dari plan (disalin dari profil referensi saat planning); plan lama memakai tampilan default.
    style: plan.style ?? defaultRenderStyle(),
    openingTitleText: plan.productTitle,
  };
  await writeFile(propsPath, JSON.stringify(props, null, 2), 'utf8');

  if (audioOnly) {
    await access(videoOnlyPath);
    console.log('Reusing the existing video render and refreshing the protected audio mix...');
  } else {
    console.log(`Preparing ${plan.sourceRange.startSeconds.toFixed(2)}s–${plan.sourceRange.endSeconds.toFixed(2)}s source range as a temporary portrait clip...`);
    await execFileAsync(ffmpeg, [
      '-y', '-hide_banner', '-ss', startSeconds(plan.sourceRange.startSeconds), '-i', sourcePath,
      '-t', plan.timeline.durationSeconds.toFixed(3), '-map', '0:v:0', '-vf', 'scale=1080:1920',
      '-an', '-c:v', 'libx264', '-preset', 'fast', '-crf', '18', '-pix_fmt', 'yuv420p', '-r', String(plan.render.fps), '-movflags', '+faststart', trimmedVideoPath,
    ], { cwd: root, maxBuffer: 8 * 1024 * 1024 });

    console.log(`Rendering ${plan.timeline.durationSeconds.toFixed(2)}s silent picture with timed title, captions, and grading...`);
    await runProcess(process.execPath, [
      remotionCli,
      'render', path.join('remotion', 'src', 'index.ts'), 'AffiliateProductVideo', videoOnlyPath,
      `--props=${propsPath}`, `--public-dir=${clipPublicDir}`, '--codec=h264', '--concurrency=2',
    ], { cwd: root, env: process.env });
    // Klip trimmed hanya dipakai Remotion; mode --audio-only memakai video-only, jadi aman dihapus.
    await rm(clipPublicDir, { recursive: true, force: true });
  }

  console.log('Extracting the original audio segment and applying +8 dB gain with peak-only compression...');
  await execFileAsync(ffmpeg, [
    '-y', '-hide_banner', '-i', sourcePath,
    '-filter_complex', `[0:a:0]atrim=start=${plan.sourceRange.startSeconds.toFixed(3)}:end=${plan.sourceRange.endSeconds.toFixed(3)},asetpts=PTS-STARTPTS[a]`,
    '-map', '[a]', '-c:a', 'pcm_s16le', '-ar', '48000', '-ac', '2', sourceAudioPath,
  ], { cwd: root, maxBuffer: 8 * 1024 * 1024 });
  const sourceAudio = await readFile(sourceAudioPath);
  const audioStats = applyPcm16WavGainWithPeakCompression(sourceAudio, { gainDb: plan.audio.gainDb, sampleRate: 48000, channels: 2 });
  await writeFile(gainedAudioPath, audioStats.wav);
  console.log(`Processed audio peak=${audioStats.peakDbfs.toFixed(2)} dBFS, RMS=${audioStats.rmsDbfs.toFixed(2)} dBFS.`);

  console.log('Muxing protected +8 dB audio with the rendered video...');
  // Encoder AAC bawaan ffmpeg dengan PNS/intensity stereo aktif kadang menghasilkan burst full-scale (0 dBFS)
  // dari input yang puncaknya hanya -8 dBFS, sehingga Render QA audio-peak gagal. Matikan kedua fitur itu.
  await execFileAsync(ffmpeg, [
    '-y', '-hide_banner', '-i', videoOnlyPath, '-i', gainedAudioPath,
    '-map', '0:v:0', '-map', '1:a:0', '-c:v', 'copy', '-c:a', 'aac', '-aac_pns', '0', '-aac_is', '0', '-b:a', '192k', '-ar', '48000', '-ac', '2', '-movflags', '+faststart', finalPath,
  ], { cwd: root, maxBuffer: 8 * 1024 * 1024 });

  const finalProbe = await execFileAsync(ffprobe, [
    '-v', 'error', '-show_entries', 'format=duration,size:stream=codec_name,codec_type,width,height,r_frame_rate,sample_rate,channels', '-of', 'json', finalPath,
  ], { maxBuffer: 2 * 1024 * 1024 });
  console.log(`Rendered ${finalPath}`);
  console.log(finalProbe.stdout.trim());
  const reviewCaptionCount = plan.subtitles.entries.filter((entry) => entry.needsManualReview).length;
  console.log(`Captions rendered: ${captions.length}; flagged for manual review: ${reviewCaptionCount}`);
};

const startSeconds = (seconds: number) => seconds.toFixed(3);

main().catch((error: unknown) => {
  console.error(error);
  process.exitCode = 1;
});
