import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { access, mkdir, readFile, readdir, rename, stat, unlink, writeFile } from 'node:fs/promises';
import { watch, type FSWatcher } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';
import { loadEnv } from '../config/env.js';
import { logger } from '../utils/logger.js';
import { initializeDatabase } from '../storage/database.js';
import { JobStore, type VideoJob } from '../storage/job-store.js';
import { editingPlanSchema } from './editing-plan-schema.js';
import { runRenderQa } from './render-qa.js';
import { findReferenceCandidates, getReferenceStatus, readJson, referencePaths, renderStyleFromProfile, restoreArchivedProfile, type ReferenceProfileFile, type ReferenceStatus } from '../reference/reference-state.ts';
import { mediaKindFromName, rawExtensions, type MediaKind } from '../utils/media-kind.ts';
import { gradeImageFile, runImageQa } from './grade-image.ts';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const rawDirectory = path.join(root, 'projects', 'raw');
const outputDirectory = path.join(root, 'output');
const localTempDirectory = path.join(outputDirectory, 'render-temp');
const doneDirectory = path.join(root, 'projects', 'done');
const qaRoot = path.join(root, 'projects', 'qa');
const txsCliPath = path.join(root, 'node_modules', 'tsx', 'dist', 'cli.mjs');
const env = loadEnv();
const database = initializeDatabase();
const jobs = new JobStore(database);
const stableFiles = new Map<string, { signature: string; unchangedSamples: number; nextSampleAt: number }>();
const acceptedFiles = new Map<string, string>();
const sleep = (milliseconds: number) => new Promise((resolveSleep) => setTimeout(resolveSleep, milliseconds));

const sha256File = async (filePath: string): Promise<string> => {
  const digest = createHash('sha256');
  for await (const chunk of createReadStream(filePath)) digest.update(chunk);
  return digest.digest('hex');
};

const safeSlug = (filePath: string) => path.basename(filePath, path.extname(filePath))
  .replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 48) || 'video';

const runProcess = (args: string[], label: string, onProgress?: (progressPercent: number) => void): Promise<void> => new Promise((resolveRun, rejectRun) => {
  const child = spawn(process.execPath, [txsCliPath, ...args], {
    cwd: root,
    env: {
      ...process.env,
      TEMP: localTempDirectory,
      TMP: localTempDirectory,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let outputTail = '';
  const capture = (chunk: Buffer) => {
    const text = chunk.toString();
    process.stdout.write(text);
    outputTail = `${outputTail}${text}`.slice(-6000);
    const encoded = [...outputTail.matchAll(/Encoded\s+(\d+)\s*\/\s*(\d+)/g)].at(-1);
    const rendered = [...outputTail.matchAll(/Rendered\s+(\d+)\s*\/\s*(\d+)/g)].at(-1);
    const bundling = [...outputTail.matchAll(/Bundling\s+(\d+)%/g)].at(-1);
    if (encoded && Number(encoded[2]) > 0) {
      onProgress?.(80 + (Number(encoded[1]) / Number(encoded[2])) * 10);
    } else if (rendered && Number(rendered[2]) > 0) {
      onProgress?.(22 + (Number(rendered[1]) / Number(rendered[2])) * 58);
    } else if (bundling) {
      onProgress?.(18 + (Number(bundling[1]) / 100) * 4);
    }
  };
  child.stdout?.on('data', capture);
  child.stderr?.on('data', capture);
  child.once('error', rejectRun);
  child.once('exit', (code, signal) => {
    if (code === 0) resolveRun();
    else {
      const details = outputTail.trim();
      rejectRun(new Error(`${label} exited with ${signal ?? `code ${code}`}${details ? `\n\nDetail proses (bagian akhir):\n${details}` : ''}`));
    }
  });
});

const fileSignature = (info: Awaited<ReturnType<typeof stat>>) => `${info.size}:${info.mtimeMs}`;

const referenceLocations = referencePaths(root);
const awaitingReferenceStage = 'awaiting-reference-profile';
let referenceStability: { signature: string; stableSince: number } | undefined;
let lastReferenceNotice = '';

const noticeReference = (key: string, message: string, details: Record<string, unknown> = {}) => {
  if (key === lastReferenceNotice) return;
  lastReferenceNotice = key;
  logger.info(details, message);
};

/**
 * Menyiapkan referensi aktif untuk job berikutnya: menunggu file selesai disalin, mengekstrak aset
 * (frame, audio, statistik warna) bila videonya baru, dan memulihkan profil dari history bila referensi
 * itu pernah dikonfirmasi. Mengembalikan true hanya bila profil cocok dengan video referensi aktif.
 */
async function prepareReference(): Promise<boolean> {
  const candidates = await findReferenceCandidates(referenceLocations);
  if (candidates.length !== 1) {
    referenceStability = undefined;
    noticeReference(`count:${candidates.length}`, candidates.length === 0
      ? 'Tidak ada video referensi di projects/reference; antrean ditahan.'
      : 'Ada lebih dari satu video di projects/reference; sisakan satu referensi aktif. Antrean ditahan.', { candidates: candidates.length });
    return false;
  }
  const info = await stat(candidates[0]!).catch(() => null);
  if (!info || info.size === 0) return false;
  const signature = `${candidates[0]}:${fileSignature(info)}`;
  if (referenceStability?.signature !== signature) {
    // File yang ukuran dan mtime-nya sudah pernah di-hash tidak sedang disalin; tidak perlu menunggu lagi.
    const known = JSON.parse(await readFile(referenceLocations.fingerprintPath, 'utf8').catch(() => '{}')) as { path?: string; sizeBytes?: number; mtimeMs?: number };
    const alreadyHashed = known.path === path.relative(root, candidates[0]!).replaceAll('\\', '/') && known.sizeBytes === info.size && known.mtimeMs === info.mtimeMs;
    referenceStability = { signature, stableSince: alreadyHashed ? 0 : Date.now() };
  }
  // Jangan hash atau analisis file yang mungkin masih disalin.
  const requiredStableMs = env.FILE_STABILITY_MS * env.FILE_STABLE_SAMPLES;
  if (Date.now() - referenceStability.stableSince < requiredStableMs) {
    noticeReference(`copying:${signature}`, 'Video referensi berubah; menunggu file stabil sebelum dianalisis.');
    return false;
  }

  let status: ReferenceStatus = await getReferenceStatus(referenceLocations);
  if (status.state === 'needs-assets') {
    logger.info({ reference: status.activeFile }, 'Video referensi baru terdeteksi; mengekstrak frame, audio, dan statistik warna');
    await runProcess([path.join(root, 'src', 'orchestrator', 'analyze-reference.ts'), path.join(root, status.activeFile!)], 'Reference asset extraction');
    status = await getReferenceStatus(referenceLocations);
  }
  if (status.state === 'needs-profile' && status.archivedProfileAvailable && status.sha256 && status.activeFile) {
    if (await restoreArchivedProfile(referenceLocations, status.sha256, status.activeFile)) {
      logger.info({ reference: status.activeFile }, 'Profil referensi yang pernah dikonfirmasi dipulihkan dari history');
      status = await getReferenceStatus(referenceLocations);
    }
  }
  if (status.state !== 'ready') {
    noticeReference(`state:${status.state}:${status.sha256}`, status.state === 'needs-profile'
      ? 'Profil gaya referensi perlu dikonfirmasi di dashboard (Video Referensi); antrean ditahan.'
      : `Referensi belum siap (${status.state}); antrean ditahan.`, { reference: status.activeFile });
    return false;
  }
  noticeReference(`ready:${status.sha256}`, 'Profil referensi siap dipakai', { reference: status.activeFile });
  return true;
}

async function scanRawDirectory(): Promise<void> {
  await mkdir(rawDirectory, { recursive: true });
  const entries = await readdir(rawDirectory, { withFileTypes: true });
  const visible = new Set<string>();
  const now = Date.now();

  for (const entry of entries) {
    if (!entry.isFile() || !rawExtensions.has(path.extname(entry.name).toLowerCase())) continue;
    const absolutePath = path.join(rawDirectory, entry.name);
    visible.add(absolutePath);
    const info = await stat(absolutePath).catch(() => null);
    if (!info || info.size === 0) continue;
    const signature = fileSignature(info);
    const acceptedSignature = acceptedFiles.get(absolutePath);
    if (acceptedSignature === signature) continue;

    const stability = stableFiles.get(absolutePath);
    if (!stability || stability.signature !== signature) {
      stableFiles.set(absolutePath, { signature, unchangedSamples: 0, nextSampleAt: now + env.FILE_STABILITY_MS });
      continue;
    }
    if (now < stability.nextSampleAt) continue;
    stability.unchangedSamples += 1;
    stability.nextSampleAt = now + env.FILE_STABILITY_MS;
    if (stability.unchangedSamples < env.FILE_STABLE_SAMPLES) continue;

    const sourceHash = await sha256File(absolutePath);
    const afterHash = await stat(absolutePath).catch(() => null);
    if (!afterHash || fileSignature(afterHash) !== signature) {
      stableFiles.delete(absolutePath);
      continue;
    }
    const sourceRelativePath = path.relative(root, absolutePath).replaceAll('\\', '/');
    const baseSlug = safeSlug(absolutePath);
    const candidateAnalysisPath = path.join(root, 'projects', 'footage_analysis', baseSlug, 'footage_analysis.json');
    let reuseExistingSlug = false;
    try {
      const analysis = JSON.parse(await readFile(candidateAnalysisPath, 'utf8')) as { source?: { path?: string; sha256?: string } };
      reuseExistingSlug = analysis.source?.path === sourceRelativePath && analysis.source.sha256 === sourceHash;
    } catch {
      // A new clip gets a hash-qualified workspace slug so other clips with the same name cannot collide.
    }
    const identity = createHash('sha256').update(`${sourceRelativePath}\0${sourceHash}`).digest('hex');
    const projectSlug = reuseExistingSlug ? baseSlug : `${baseSlug}-${identity.slice(0, 10)}`;
    const jobId = `job-${identity.slice(0, 24)}`;
    const inserted = jobs.enqueue({
      id: jobId,
      configJson: JSON.stringify({ sourcePath: sourceRelativePath, sourceHash, projectSlug, mediaKind: mediaKindFromName(entry.name) ?? 'video' }),
      sourcePath: sourceRelativePath,
      sourceHash,
      projectSlug,
      maxAttempts: env.QUEUE_MAX_ATTEMPTS,
    });
    acceptedFiles.set(absolutePath, signature);
    stableFiles.delete(absolutePath);
    if (inserted) logger.info({ jobId, source: sourceRelativePath, projectSlug }, 'Stable raw video added to the queue');
  }

  for (const filePath of stableFiles.keys()) if (!visible.has(filePath)) stableFiles.delete(filePath);
}

type JobConfiguration = { sourcePath: string; sourceHash: string; projectSlug: string; mediaKind?: MediaKind };

/**
 * Foto tidak dianalisis atau dirender: hanya di-color grade dengan grade dari profil referensi aktif
 * (nilai yang sama dengan yang dipakai render video), lalu diperiksa QA dan dipindah ke Done.
 */
async function runImageJob(job: VideoJob, configuration: JobConfiguration): Promise<void> {
  const sourcePath = path.resolve(root, configuration.sourcePath);
  const projectSlug = job.project_slug || configuration.projectSlug;
  const extension = path.extname(sourcePath).toLowerCase() === '.png' ? '.png' : '.jpg';
  const stagingDirectory = path.join(outputDirectory, 'queue-staging');
  const stagedOutputPath = path.join(stagingDirectory, `${job.id}${extension}`);
  const finalOutputPath = path.join(doneDirectory, `${projectSlug}-${job.id.slice(-8)}-graded${extension}`);
  const qaDirectory = path.join(qaRoot, projectSlug);
  const attemptReportPath = path.join(qaDirectory, `qa_report.attempt-${job.attempt_count}.json`);
  const reportPath = path.join(qaDirectory, 'qa_report.json');
  const toRelative = (filePath: string) => path.relative(root, filePath).replaceAll('\\', '/');

  const actualHash = await sha256File(sourcePath);
  if (actualHash !== job.source_hash) throw new Error('Raw source changed after it entered the queue; refusing to process it.');

  const referenceStatus = await getReferenceStatus(referenceLocations);
  const profile = await readJson<ReferenceProfileFile>(referenceLocations.profilePath);
  if (referenceStatus.state !== 'ready' || !profile) throw new Error('Profil referensi belum siap; foto akan di-grade setelah gaya referensi dikonfirmasi.');
  const { contrast, saturation, brightness } = renderStyleFromProfile(profile).grade;

  jobs.setStage(job.id, 'grading');
  jobs.setProgress(job.id, 20);
  await mkdir(stagingDirectory, { recursive: true });
  const result = await gradeImageFile({ sourcePath, outputPath: stagedOutputPath, grade: { contrast, saturation, brightness }, tempDirectory: localTempDirectory });

  jobs.setStage(job.id, 'qa');
  jobs.setProgress(job.id, 90);
  await mkdir(qaDirectory, { recursive: true });
  const qaReport = await runImageQa({ jobId: job.id, projectSlug, outputPath: stagedOutputPath, expected: result });
  const reportWithTarget = {
    ...qaReport,
    outputPath: toRelative(finalOutputPath),
    grade: { contrast, saturation, brightness, referenceSha256: referenceStatus.sha256 },
  };
  await writeFile(attemptReportPath, `${JSON.stringify(reportWithTarget, null, 2)}\n`, 'utf8');
  jobs.setQaReport(job.id, toRelative(attemptReportPath));
  if (!qaReport.passed) {
    await unlink(stagedOutputPath).catch(() => undefined);
    const details = qaReport.checks.filter((check) => !check.passed)
      .map((check) => `${check.name}: diharapkan ${check.expected}, hasil ${check.actual ?? 'tidak tersedia'}`);
    throw new Error(`Image QA gagal pada ${details.join('; ')}`);
  }
  await rename(stagedOutputPath, finalOutputPath);
  await writeFile(reportPath, `${JSON.stringify(reportWithTarget, null, 2)}\n`, 'utf8');
  jobs.complete(job.id, toRelative(finalOutputPath), toRelative(reportPath));
  logger.info({ jobId: job.id, output: toRelative(finalOutputPath), grade: { contrast, saturation, brightness } }, 'Image job graded and passed QA');
}

async function runJob(job: VideoJob): Promise<void> {
  const configuration = JSON.parse(job.config_json) as JobConfiguration;
  // Job lama tanpa mediaKind adalah video; job baru menentukan jenisnya dari ekstensi saat masuk antrean.
  if ((configuration.mediaKind ?? mediaKindFromName(configuration.sourcePath)) === 'image') {
    await mkdir(localTempDirectory, { recursive: true });
    await runImageJob(job, configuration);
    return;
  }
  const sourcePath = path.resolve(root, configuration.sourcePath);
  const projectSlug = job.project_slug || configuration.projectSlug;
  const analysisPath = path.join(root, 'projects', 'footage_analysis', projectSlug, 'footage_analysis.json');
  const planPath = path.join(root, 'projects', 'editing_plans', projectSlug, 'editing_plan.json');
  const stagingDirectory = path.join(outputDirectory, 'queue-staging');
  const stagedOutputPath = path.join(stagingDirectory, `${job.id}.mp4`);
  const finalOutputPath = path.join(doneDirectory, `${projectSlug}-${job.id.slice(-8)}-final.mp4`);
  const qaDirectory = path.join(qaRoot, projectSlug);
  const attemptReportPath = path.join(qaDirectory, `qa_report.attempt-${job.attempt_count}.json`);
  const reportPath = path.join(qaDirectory, 'qa_report.json');
  await mkdir(localTempDirectory, { recursive: true });
  await mkdir(stagingDirectory, { recursive: true });

  const actualHash = await sha256File(sourcePath);
  if (actualHash !== job.source_hash) throw new Error('Raw source changed after it entered the queue; refusing to process it.');

  jobs.setStage(job.id, 'analyzing');
  jobs.setProgress(job.id, 4);
  let useCachedAnalysis = false;
  try {
    const currentAnalysis = JSON.parse(await readFile(analysisPath, 'utf8')) as { source?: { path?: string; sha256?: string } };
    useCachedAnalysis = currentAnalysis.source?.path === configuration.sourcePath && currentAnalysis.source.sha256 === job.source_hash;
  } catch {
    // No valid report for this exact source. The local analyzer will create one.
  }
  if (useCachedAnalysis) {
    logger.info({ jobId: job.id, projectSlug }, 'Using matching footage analysis already on disk');
  } else {
    await runProcess([path.join(root, 'src', 'orchestrator', 'analyze-footage.ts'), sourcePath, projectSlug], 'Footage analysis');
  }
  jobs.setProgress(job.id, 12);

  jobs.setStage(job.id, 'planning');
  jobs.setProgress(job.id, 14);
  await runProcess([path.join(root, 'src', 'orchestrator', 'plan-edit.ts'), projectSlug], 'Editing plan generation');
  jobs.setProgress(job.id, 20);
  const plan = editingPlanSchema.parse(JSON.parse(await readFile(planPath, 'utf8')));
  if (plan.source.footageSha256 !== job.source_hash) throw new Error('Editing plan source fingerprint does not match the queued footage.');
  // Plan menyimpan salinan gaya referensi, jadi render tetap konsisten walau referensi diganti setelah ini.
  // Yang dicegah hanya plan yang dibuat dari profil yang tidak cocok dengan referensi aktif.
  const referenceStatus = await getReferenceStatus(referenceLocations);
  if (referenceStatus.state !== 'ready' || referenceStatus.sha256?.toLowerCase() !== plan.source.referenceSha256.toLowerCase()) {
    throw new Error('Video referensi berubah saat editing plan dibuat; job akan dicoba lagi setelah profil referensi dikonfirmasi.');
  }

  jobs.setStage(job.id, 'rendering');
  jobs.setProgress(job.id, 22);
  const existingStage = await access(stagedOutputPath).then(() => true).catch(() => false);
  if (existingStage) {
    logger.info({ jobId: job.id, stagedOutputPath }, 'Reusing the staged render to resume its QA step');
  } else {
    await runProcess([
      path.join(root, 'src', 'orchestrator', 'render-footage.ts'),
      `--clip=${projectSlug}`,
      `--output=${path.relative(root, stagedOutputPath).replaceAll('\\', '/')}`,
    ], 'Planned render', (progressPercent) => jobs.setProgress(job.id, progressPercent));
  }

  jobs.setStage(job.id, 'qa');
  jobs.setProgress(job.id, 94);
  await mkdir(qaDirectory, { recursive: true });
  let qaReport: Awaited<ReturnType<typeof runRenderQa>>;
  try {
    qaReport = await runRenderQa({ jobId: job.id, outputPath: stagedOutputPath, plan, projectSlug });
  } catch (error) {
    await unlink(stagedOutputPath).catch(() => undefined);
    throw error;
  }
  const reportWithTarget = { ...qaReport, outputPath: path.relative(root, finalOutputPath).replaceAll('\\', '/') };
  await writeFile(attemptReportPath, `${JSON.stringify(reportWithTarget, null, 2)}\n`, 'utf8');
  jobs.setQaReport(job.id, path.relative(root, attemptReportPath).replaceAll('\\', '/'));
  if (!qaReport.passed) {
    const failedChecks = qaReport.checks.filter((check) => !check.passed).map((check) => check.name);
    await unlink(stagedOutputPath).catch(() => undefined);
    const details = qaReport.checks.filter((check) => !check.passed)
      .map((check) => `${check.name}: diharapkan ${check.expected}, hasil ${check.actual ?? 'tidak tersedia'}`);
    throw new Error(`Render QA gagal pada ${details.join('; ') || failedChecks.join(', ')}`);
  }

  await rename(stagedOutputPath, finalOutputPath);
  await writeFile(reportPath, `${JSON.stringify({ ...reportWithTarget, passed: true }, null, 2)}\n`, 'utf8');
  jobs.complete(job.id, path.relative(root, finalOutputPath).replaceAll('\\', '/'), path.relative(root, reportPath).replaceAll('\\', '/'));
  logger.info({ jobId: job.id, output: path.relative(root, finalOutputPath), qaReport: path.relative(root, reportPath), warningCount: qaReport.warnings.length }, 'Video job passed QA');
}

/** Tahan job antre (tanpa memakan percobaan) selama referensi belum siap. */
async function referenceGate(): Promise<boolean> {
  let ready = false;
  try {
    ready = await prepareReference();
  } catch (error) {
    logger.error({ err: error }, 'Persiapan video referensi gagal; antrean ditahan');
  }
  if (ready) jobs.relabelQueued(awaitingReferenceStage, 'queued');
  else jobs.relabelQueued(null, awaitingReferenceStage);
  return ready;
}

let queueBlockedByReference = false;

async function pumpQueue(): Promise<boolean> {
  let handled = false;
  let job: VideoJob | undefined;
  for (;;) {
    queueBlockedByReference = !(await referenceGate());
    if (queueBlockedByReference) break;
    job = jobs.claimNext();
    if (!job) break;
    handled = true;
    logger.info({ jobId: job.id, source: job.source_path, attempt: job.attempt_count, maxAttempts: job.max_attempts }, 'Video job started');
    try {
      await runJob(job);
    } catch (error) {
      const message = (error instanceof Error ? error.message : String(error)).slice(0, 4000);
      const retryDelayMs = env.QUEUE_RETRY_BASE_MS * 2 ** Math.max(0, job.attempt_count - 1);
      const outcome = jobs.retryOrFail(job, message, retryDelayMs);
      if (outcome.retrying) {
        logger.error({ err: error, jobId: job.id, attempt: job.attempt_count, nextAttemptAt: outcome.nextAttemptAt }, 'Video job failed and was scheduled for retry');
      } else {
        logger.error({ err: error, jobId: job.id, attempt: job.attempt_count }, 'Video job exhausted its retry attempts');
      }
    }
  }
  return handled;
}

async function runQueueOnce(): Promise<void> {
  jobs.recoverInterruptedJobs();
  do {
    await scanRawDirectory();
    if (stableFiles.size > 0) await sleep(env.FILE_STABILITY_MS);
  } while (stableFiles.size > 0);
  for (;;) {
    const didWork = await pumpQueue();
    if (didWork) continue;
    if (queueBlockedByReference) {
      logger.warn('Antrean ditahan sampai profil referensi siap; jalankan lagi setelah dikonfirmasi di dashboard.');
      break;
    }
    const next = jobs.nextQueuedAt();
    if (!next) break;
    const delay = Date.parse(next) - Date.now();
    if (delay > 0) await sleep(Math.min(delay, env.QUEUE_POLL_INTERVAL_MS));
  }
  logger.info({ jobs: jobs.list() }, 'Queue run finished');
}

async function watchQueue(): Promise<void> {
  jobs.recoverInterruptedJobs();
  await mkdir(rawDirectory, { recursive: true });
  await mkdir(outputDirectory, { recursive: true });
  await mkdir(doneDirectory, { recursive: true });
  await scanRawDirectory();
  let scanRunning = false;
  let stopped = false;
  let debounce: NodeJS.Timeout | undefined;
  let pumpPromise: Promise<boolean> | undefined;
  let scanAndPumpPromise: Promise<void> | undefined;
  const runScanAndPump = async () => {
    if (scanRunning || stopped) return;
    scanRunning = true;
    scanAndPumpPromise = (async () => {
      try {
      await scanRawDirectory();
      pumpPromise ??= pumpQueue().finally(() => { pumpPromise = undefined; });
      await pumpPromise;
      } catch (error) {
        logger.error({ err: error }, 'Automation scan failed');
      } finally {
        scanRunning = false;
      }
    })();
    await scanAndPumpPromise;
  };
  const watcher: FSWatcher = watch(rawDirectory, { persistent: true }, () => {
    if (debounce) clearTimeout(debounce);
    debounce = setTimeout(() => { void runScanAndPump(); }, 500);
  });
  watcher.on('error', (error) => logger.error({ err: error }, 'Raw folder watcher error; periodic scans will continue'));
  await mkdir(referenceLocations.referenceDirectory, { recursive: true });
  const referenceWatcher: FSWatcher = watch(referenceLocations.referenceDirectory, { persistent: true }, (_event, fileName) => {
    // Perubahan di folder analysis ditulis oleh pipeline sendiri; yang memicu hanya file di folder referensi.
    if (fileName && String(fileName).startsWith('analysis')) return;
    if (debounce) clearTimeout(debounce);
    debounce = setTimeout(() => { void runScanAndPump(); }, 500);
  });
  referenceWatcher.on('error', (error) => logger.error({ err: error }, 'Reference folder watcher error; periodic scans will continue'));
  const poll = setInterval(() => { void runScanAndPump(); }, env.QUEUE_POLL_INTERVAL_MS);
  logger.info({ rawDirectory, pollIntervalMs: env.QUEUE_POLL_INTERVAL_MS, maxAttempts: env.QUEUE_MAX_ATTEMPTS }, 'Automation watcher started');

  const shutdown = async (signal: NodeJS.Signals) => {
    if (stopped) return;
    stopped = true;
    logger.info({ signal }, 'Automation watcher stopping after the active job');
    watcher.close();
    referenceWatcher.close();
    clearInterval(poll);
    if (debounce) clearTimeout(debounce);
    await scanAndPumpPromise;
    await pumpPromise;
    database.close();
    logger.flush();
  };
  process.once('SIGINT', () => { void shutdown('SIGINT'); });
  process.once('SIGTERM', () => { void shutdown('SIGTERM'); });
}

const mode = process.argv[2] ?? 'watch';
if (mode === 'status') {
  console.log(JSON.stringify(jobs.list(), null, 2));
  database.close();
} else if (mode === 'run') {
  await runQueueOnce();
  database.close();
} else if (mode === 'retry-failed') {
  const requeued = jobs.requeueFailed();
  logger.info({ requeued }, 'Failed video jobs returned to the queue');
  await runQueueOnce();
  database.close();
} else if (mode === 'watch') {
  await watchQueue();
} else {
  database.close();
  throw new Error(`Unknown automation mode "${mode}". Use watch, run, or status.`);
}
