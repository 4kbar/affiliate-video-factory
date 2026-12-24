import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { spawn, type ChildProcess } from 'node:child_process';
import { createWriteStream } from 'node:fs';
import { existsSync } from 'node:fs';
import { createReadStream } from 'node:fs';
import { mkdir, readFile, readdir, rename, rm, stat, unlink, writeFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { basename, extname, isAbsolute, relative, resolve, sep, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { loadEnv } from '../config/env.js';
import { initializeDatabase } from '../storage/database.js';
import { JobStore } from '../storage/job-store.js';
import { logger } from '../utils/logger.js';
import {
  archiveCurrentProfile, buildConfirmedProfile, findReferenceCandidates, getReferenceStatus, readJson, referencePaths, renderStyleFromProfile, restoreArchivedProfile,
  suggestGrade, writeJsonAtomic, type ReferenceAssetsFile, type ReferenceProfileFile,
} from '../reference/reference-state.ts';
import { captionFonts, renderStyleSchema } from '../../remotion/src/render-style.ts';
import { mediaKindFromName, rawExtensions, videoExtensions } from '../utils/media-kind.ts';

const root = resolve(dirnameFromUrl(import.meta.url), '..', '..');
const staticDirectory = join(root, 'ui');
const rawDirectory = join(root, 'projects', 'raw');
const referenceDirectory = join(root, 'projects', 'reference');
const outputDirectory = join(root, 'projects', 'done');
const productionOutputDirectory = join(root, 'output');
const qaDirectory = join(root, 'projects', 'qa');
const footageAnalysisDirectory = join(root, 'projects', 'footage_analysis');
const editingPlansDirectory = join(root, 'projects', 'editing_plans');
const logsPath = join(root, 'logs', 'affiliate-video-factory.jsonl');
const tempDirectory = join(root, 'output', 'render-temp');
const tsxCliPath = join(root, 'node_modules', 'tsx', 'dist', 'cli.mjs');
const maxUploadBytes = 8 * 1024 * 1024 * 1024;
const env = loadEnv();
const database = initializeDatabase();
const jobs = new JobStore(database);
const childProcesses = new Map<string, ChildProcess>();
const activity: Array<{ timestamp: string; level: string; message: string }> = [];
const referenceLocations = referencePaths(root);
const productionDirectories = [rawDirectory, outputDirectory, qaDirectory, footageAnalysisDirectory, editingPlansDirectory, productionOutputDirectory];

function dirnameFromUrl(url: string): string {
  return resolve(url.startsWith('file:') ? fileURLToPath(url) : url, '..');
}

function sendJson(response: ServerResponse, statusCode: number, data: unknown): void {
  response.writeHead(statusCode, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  response.end(JSON.stringify(data));
}

function addActivity(level: string, message: string): void {
  activity.unshift({ timestamp: new Date().toISOString(), level, message });
  if (activity.length > 100) activity.length = 100;
}

function isRunning(name: string): boolean {
  const child = childProcesses.get(name);
  return Boolean(child && child.exitCode === null && child.signalCode === null);
}

function spawnTask(name: string, script: string, args: string[] = []): boolean {
  if (isRunning(name)) return false;
  const child = spawn(process.execPath, [tsxCliPath, script, ...args], {
    cwd: root,
    env: { ...process.env, TEMP: tempDirectory, TMP: tempDirectory },
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });
  childProcesses.set(name, child);
  let pending = '';
  const handleOutput = (stream: NodeJS.ReadableStream, level: string) => {
    stream.setEncoding('utf8');
    stream.on('data', (chunk: string) => {
      pending += chunk;
      const lines = pending.split(/\r?\n/);
      pending = lines.pop() ?? '';
      for (const line of lines) if (line.trim()) addActivity(level, line.trim().slice(0, 2000));
    });
  };
  if (child.stdout) handleOutput(child.stdout, 'info');
  if (child.stderr) handleOutput(child.stderr, 'error');
  child.once('error', (error) => {
    addActivity('error', `${name}: ${error.message}`);
    logger.error({ err: error, task: name }, 'Dashboard worker failed to start');
  });
  child.once('exit', (code, signal) => {
    addActivity(code === 0 ? 'success' : 'warn', `${name} ended (${signal ?? `code ${code}`})`);
    logger.info({ task: name, code, signal }, 'Dashboard worker exited');
  });
  addActivity('info', `${name} started`);
  logger.info({ task: name }, 'Dashboard worker started');
  return true;
}

function safeWithin(parent: string, candidate: string): string | null {
  const absolute = resolve(candidate);
  const pathRelative = relative(parent, absolute);
  if (pathRelative === '' || (!pathRelative.startsWith(`..${sep}`) && pathRelative !== '..' && !isAbsolute(pathRelative))) return absolute;
  return null;
}

async function clearDirectoryContents(directory: string): Promise<void> {
  const safeDirectory = safeWithin(root, directory);
  if (!safeDirectory || safeDirectory === root || safeDirectory === referenceDirectory) {
    throw new Error('Refusing to clear a directory outside the production allowlist.');
  }
  await mkdir(safeDirectory, { recursive: true });
  const entries = await readdir(safeDirectory, { withFileTypes: true });
  for (const entry of entries) {
    if (entry.name === '.gitkeep') continue;
    await rm(join(safeDirectory, entry.name), { recursive: true, force: true });
  }
}

function contentType(filePath: string): string {
  const extension = extname(filePath).toLowerCase();
  if (extension === '.html') return 'text/html; charset=utf-8';
  if (extension === '.css') return 'text/css; charset=utf-8';
  if (extension === '.js') return 'text/javascript; charset=utf-8';
  if (extension === '.json') return 'application/json; charset=utf-8';
  if (extension === '.mp4' || extension === '.m4v') return 'video/mp4';
  if (extension === '.mov') return 'video/quicktime';
  if (extension === '.webm') return 'video/webm';
  if (extension === '.mkv') return 'video/x-matroska';
  if (extension === '.avi') return 'video/x-msvideo';
  if (extension === '.png') return 'image/png';
  if (extension === '.svg') return 'image/svg+xml';
  if (extension === '.jpg' || extension === '.jpeg') return 'image/jpeg';
  return 'application/octet-stream';
}

async function streamVideo(request: IncomingMessage, response: ServerResponse, filePath: string): Promise<void> {
  const fileStat = await stat(filePath);
  const range = request.headers.range;
  response.setHeader('Accept-Ranges', 'bytes');
  response.setHeader('Content-Type', contentType(filePath));
  response.setHeader('Cache-Control', 'private, max-age=60');
  if (range) {
    const match = /^bytes=(\d*)-(\d*)$/.exec(range);
    if (!match) {
      response.writeHead(416, { 'Content-Range': `bytes */${fileStat.size}` });
      response.end();
      return;
    }
    const start = match[1] ? Number(match[1]) : 0;
    const end = match[2] ? Math.min(Number(match[2]), fileStat.size - 1) : fileStat.size - 1;
    if (start > end || start >= fileStat.size) {
      response.writeHead(416, { 'Content-Range': `bytes */${fileStat.size}` });
      response.end();
      return;
    }
    response.writeHead(206, {
      'Content-Length': end - start + 1,
      'Content-Range': `bytes ${start}-${end}/${fileStat.size}`,
    });
    createReadStream(filePath, { start, end }).pipe(response);
    return;
  }
  response.writeHead(200, { 'Content-Length': fileStat.size });
  createReadStream(filePath).pipe(response);
}

async function getReferenceInfo() {
  let status = await getReferenceStatus(referenceLocations);
  // Watcher memulihkan gaya yang pernah dikonfirmasi; tanpa watcher, dashboard melakukannya sendiri.
  if (status.state === 'needs-profile' && status.archivedProfileAvailable && status.sha256 && status.activeFile && !isRunning('watch') && !isRunning('reference')) {
    if (await restoreArchivedProfile(referenceLocations, status.sha256, status.activeFile)) {
      addActivity('success', 'Gaya referensi yang pernah dikonfirmasi dipakai lagi');
      status = await getReferenceStatus(referenceLocations);
    }
  }
  const profile = await readJson<ReferenceProfileFile>(referenceLocations.profilePath);
  const assets = await readJson<ReferenceAssetsFile>(referenceLocations.assetsPath);
  const profileMatches = status.state === 'ready';
  const waitingJobs = jobs.list().filter((job) => job.status === 'queued' && job.stage === 'awaiting-reference-profile').length;
  return {
    state: status.state,
    candidates: status.candidates,
    profileAvailable: Boolean(profile),
    profileMatches,
    assetsAvailable: Boolean(assets),
    assetsMatch: status.state === 'ready' || status.state === 'needs-profile',
    sourcePath: status.activeFile ?? status.candidates[0] ?? null,
    sourceExists: Boolean(status.activeFile),
    durationSeconds: (profileMatches ? profile?.source?.durationSeconds : null) ?? assets?.media?.durationSeconds ?? null,
    styleSummary: profileMatches ? (profile?.visualStyle?.colorGrade?.matchGuidance ?? profile?.visualStyle?.colorGrade?.description ?? null) : null,
    captionStyle: profileMatches ? (profile?.textStyle?.spokenCaptions?.fontStyle ?? null) : null,
    titleStyle: profileMatches ? (profile?.textStyle?.openingTitle?.headlineStyle ?? null) : null,
    hash: status.sha256,
    confirmedAt: profileMatches ? (profile?.analysis?.confirmedAt ?? null) : null,
    waitingJobs,
  };
}

async function readRequestJson(request: IncomingMessage, limitBytes = 64 * 1024): Promise<unknown> {
  let size = 0;
  const chunks: Buffer[] = [];
  for await (const chunk of request) {
    size += (chunk as Buffer).length;
    if (size > limitBytes) throw new Error('Request body is too large.');
    chunks.push(chunk as Buffer);
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
}

/** Data untuk form gaya: nilai awal, saran warna terukur, dan frame sampel untuk pratinjau. */
async function getReferenceStyleForm() {
  const status = await getReferenceStatus(referenceLocations);
  const profile = await readJson<ReferenceProfileFile>(referenceLocations.profilePath);
  const assets = await readJson<ReferenceAssetsFile>(referenceLocations.assetsPath);
  const assetsMatch = status.state === 'ready' || status.state === 'needs-profile';
  return {
    state: status.state,
    // Untuk referensi baru, nilai awal diambil dari profil sebelumnya agar operator cukup menyesuaikan.
    renderStyle: renderStyleFromProfile(profile),
    suggestion: assetsMatch ? suggestGrade(assets?.colorStats) : null,
    colorStats: assetsMatch ? (assets?.colorStats ?? null) : null,
    frames: assetsMatch
      ? (assets?.extracted?.sampledFrames ?? []).map((frame) => ({ timeSeconds: frame.timeSeconds, url: `/media/reference-frame/${encodeURIComponent(frame.path.split('/').at(-1) ?? '')}` }))
      : [],
    fonts: captionFonts,
  };
}

async function saveReferenceProfile(request: IncomingMessage, response: ServerResponse): Promise<void> {
  const status = await getReferenceStatus(referenceLocations);
  if (!status.activeFile || !status.sha256 || (status.state !== 'needs-profile' && status.state !== 'ready')) {
    sendJson(response, 409, { error: status.state === 'needs-assets'
      ? 'Aset referensi belum diekstrak. Tunggu watcher selesai atau klik Ekstrak ulang aset.'
      : 'Belum ada tepat satu video referensi aktif di projects/reference.' });
    return;
  }
  const body = await readRequestJson(request) as { renderStyle?: unknown };
  const parsed = renderStyleSchema.safeParse(body.renderStyle ?? {});
  if (!parsed.success) {
    sendJson(response, 400, { error: 'Nilai gaya tidak valid.', issues: parsed.error.issues.map((issue) => `${issue.path.join('.')}: ${issue.message}`) });
    return;
  }
  const previous = await readJson<ReferenceProfileFile>(referenceLocations.profilePath);
  const assets = await readJson<ReferenceAssetsFile>(referenceLocations.assetsPath);
  await archiveCurrentProfile(referenceLocations);
  const profile = buildConfirmedProfile({
    activeFile: status.activeFile,
    sha256: status.sha256,
    assets,
    previous,
    renderStyle: parsed.data,
    confirmedAt: new Date().toISOString(),
  });
  await writeJsonAtomic(referenceLocations.profilePath, profile);
  await archiveCurrentProfile(referenceLocations);
  addActivity('success', 'Profil gaya referensi dikonfirmasi; job yang menunggu akan dilanjutkan');
  logger.info({ reference: status.activeFile }, 'Reference style profile confirmed in dashboard');
  sendJson(response, 200, { saved: true, renderStyle: parsed.data });
}

async function getDashboardStatus() {
  await mkdir(rawDirectory, { recursive: true });
  await mkdir(outputDirectory, { recursive: true });
  const [rawNames, outputNames] = await Promise.all([readdir(rawDirectory), readdir(outputDirectory)]);
  const jobRows = jobs.list();
  const qaPassedOutputs = new Set(jobRows
    .filter((job) => job.status === 'completed' && typeof job.output_path === 'string')
    .map((job) => String(job.output_path).replaceAll('\\', '/')));
  const jobsBySource = new Map(jobRows.filter((job) => typeof job.source_path === 'string').map((job) => [String(job.source_path), job]));
  const rawFiles = await Promise.all(rawNames.filter((name) => rawExtensions.has(extname(name).toLowerCase())).map(async (name) => {
    const filePath = join(rawDirectory, name);
    const fileStat = await stat(filePath).catch(() => null);
    if (!fileStat?.isFile()) return null;
    const sourcePath = relative(root, filePath).replaceAll('\\', '/');
    const job = jobsBySource.get(sourcePath);
    return { name, kind: mediaKindFromName(name), sourcePath, sizeBytes: fileStat.size, modifiedAt: fileStat.mtime.toISOString(), status: job?.status ?? 'new', stage: job?.stage ?? 'awaiting-ingest' };
  }));
  const outputs = await Promise.all(outputNames.filter((name) => rawExtensions.has(extname(name).toLowerCase())).map(async (name) => {
    const filePath = join(outputDirectory, name);
    const fileStat = await stat(filePath).catch(() => null);
    if (!fileStat?.isFile()) return null;
    const path = relative(root, filePath).replaceAll('\\', '/');
    return { name, kind: mediaKindFromName(name), sizeBytes: fileStat.size, modifiedAt: fileStat.mtime.toISOString(), path, qaPassed: qaPassedOutputs.has(path) };
  }));
  const counts = {
    queued: jobRows.filter((job) => job.status === 'queued').length,
    active: jobRows.filter((job) => job.status === 'rendering').length,
    completed: jobRows.filter((job) => job.status === 'completed').length,
    failed: jobRows.filter((job) => job.status === 'failed').length,
  };
  return {
    localOnly: true,
    watcherRunning: isRunning('watch'),
    queueWorkerRunning: isRunning('run') || isRunning('retry-failed'),
    referenceWorkerRunning: isRunning('reference'),
    counts,
    jobs: jobRows,
    rawFiles: rawFiles.filter(Boolean),
    outputs: outputs.filter(Boolean).sort((a, b) => b!.modifiedAt.localeCompare(a!.modifiedAt)),
    reference: await getReferenceInfo(),
    updatedAt: new Date().toISOString(),
  };
}

/** Menulis body request ke file baru dengan batas ukuran; file dihapus lagi bila gagal. */
async function receiveUpload(request: IncomingMessage, destination: string): Promise<number> {
  let sizeBytes = 0;
  const sizeGuard = new Transform({
    transform(chunk: Buffer, _encoding, callback) {
      sizeBytes += chunk.length;
      if (sizeBytes > maxUploadBytes) callback(new Error('UPLOAD_LIMIT'));
      else callback(null, chunk);
    },
  });
  try {
    await pipeline(request, sizeGuard, createWriteStream(destination, { flags: 'wx' }));
    if (sizeBytes === 0) throw new Error('The uploaded file was empty.');
    return sizeBytes;
  } catch (error) {
    await unlink(destination).catch(() => undefined);
    throw error;
  }
}

function sendUploadError(response: ServerResponse, error: unknown, fallback: string): void {
  if (error instanceof Error && error.message === 'UPLOAD_LIMIT') sendJson(response, 413, { error: 'Maximum upload size is 8 GB per file.' });
  else sendJson(response, 500, { error: error instanceof Error ? error.message : fallback });
}

function validateUploadName(requestedName: string, response: ServerResponse, request: IncomingMessage, allowed: Set<string>): boolean {
  if (!requestedName || requestedName !== basename(requestedName) || /[\\/\0]/.test(requestedName)) {
    sendJson(response, 400, { error: 'Invalid filename.' });
    return false;
  }
  if (!allowed.has(extname(requestedName).toLowerCase())) {
    sendJson(response, 415, { error: allowed === videoExtensions
      ? 'Format tidak didukung. Video referensi harus MOV, MP4, M4V, MKV, WEBM, atau AVI.'
      : 'Format tidak didukung. Unggah video (MOV, MP4, M4V, MKV, WEBM, AVI) atau foto (JPG, JPEG, PNG). Foto HEIC perlu diekspor ke JPG dulu.' });
    return false;
  }
  if (Number(request.headers['content-length'] ?? 0) > maxUploadBytes) {
    sendJson(response, 413, { error: 'Maximum upload size is 8 GB per file.' });
    return false;
  }
  return true;
}

/**
 * Mengganti video referensi: file diunggah dulu ke folder analysis/incoming (diabaikan watcher),
 * video lama dipindah ke projects/reference/previous, lalu file baru dipindah masuk dalam satu rename.
 */
async function uploadReference(request: IncomingMessage, response: ServerResponse, url: URL): Promise<void> {
  const requestedName = url.searchParams.get('name') ?? '';
  if (!validateUploadName(requestedName, response, request, videoExtensions)) return;
  if (isRunning('reference')) {
    sendJson(response, 409, { error: 'Ekstraksi referensi sedang berjalan; tunggu selesai sebelum mengganti video.' });
    return;
  }
  const incomingDirectory = join(referenceLocations.analysisDirectory, 'incoming');
  const previousDirectory = join(referenceLocations.referenceDirectory, 'previous');
  await mkdir(incomingDirectory, { recursive: true });
  const incomingPath = join(incomingDirectory, `${randomUUID()}.part`);
  let sizeBytes: number;
  try {
    sizeBytes = await receiveUpload(request, incomingPath);
  } catch (error) {
    sendUploadError(response, error, 'Upload failed.');
    return;
  }
  try {
    const previous = await findReferenceCandidates(referenceLocations);
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    if (previous.length) await mkdir(previousDirectory, { recursive: true });
    for (const oldPath of previous) await rename(oldPath, join(previousDirectory, `${stamp}_${basename(oldPath)}`));
    const destination = join(referenceLocations.referenceDirectory, requestedName);
    await rename(incomingPath, destination);
    const moved = previous.map((oldPath) => basename(oldPath));
    addActivity('success', `Video referensi diganti dengan ${requestedName}`);
    logger.info({ file: relative(root, destination), sizeBytes, archived: moved }, 'Reference video uploaded through dashboard');
    // Watcher menyiapkan referensi sendiri; tanpa watcher, dashboard langsung mengekstrak aset.
    const extracting = !isRunning('watch') && spawnTask('reference', join(root, 'src', 'orchestrator', 'analyze-reference.ts'), [destination]);
    sendJson(response, 201, { name: requestedName, sizeBytes, archived: moved, extracting });
  } catch (error) {
    await unlink(incomingPath).catch(() => undefined);
    sendUploadError(response, error, 'Gagal memasang video referensi baru.');
  }
}

async function uploadRaw(request: IncomingMessage, response: ServerResponse, url: URL): Promise<void> {
  const requestedName = url.searchParams.get('name') ?? '';
  if (!validateUploadName(requestedName, response, request, rawExtensions)) return;
  await mkdir(rawDirectory, { recursive: true });
  const safePath = safeWithin(rawDirectory, join(rawDirectory, requestedName));
  if (!safePath) {
    sendJson(response, 400, { error: 'Filename is outside the raw folder.' });
    return;
  }
  const parsedName = basename(requestedName, extname(requestedName));
  const extension = extname(requestedName);
  let destination = safePath;
  let suffix = 1;
  while (existsSync(destination)) {
    destination = join(rawDirectory, `${parsedName} (${suffix})${extension}`);
    suffix += 1;
  }
  try {
    const sizeBytes = await receiveUpload(request, destination);
    sendJson(response, 201, { name: basename(destination), sizeBytes, message: 'Uploaded to projects/raw.' });
    addActivity('success', `Uploaded ${basename(destination)} to the raw folder`);
    logger.info({ file: relative(root, destination), sizeBytes, kind: mediaKindFromName(destination) }, 'Raw file uploaded through dashboard');
  } catch (error) {
    sendUploadError(response, error, 'Upload failed.');
  }
}

async function serveStatic(urlPath: string, response: ServerResponse): Promise<void> {
  const relativeName = decodeURIComponent(urlPath === '/' ? 'index.html' : urlPath.slice(1));
  const filePath = safeWithin(staticDirectory, join(staticDirectory, relativeName));
  if (!filePath) {
    response.writeHead(403);
    response.end('Forbidden');
    return;
  }
  const fileStat = await stat(filePath).catch(() => null);
  if (!fileStat?.isFile()) {
    response.writeHead(404);
    response.end('Not found');
    return;
  }
  response.writeHead(200, { 'Content-Type': contentType(filePath), 'Content-Length': fileStat.size, 'Cache-Control': 'no-cache' });
  createReadStream(filePath).pipe(response);
}

const server = createServer(async (request, response) => {
  try {
    const url = new URL(request.url ?? '/', 'http://127.0.0.1');
    if (request.method === 'GET' && url.pathname === '/api/status') {
      sendJson(response, 200, await getDashboardStatus());
      return;
    }
    if (request.method === 'POST' && url.pathname === '/api/workspace/clear') {
      const workerRunning = ['watch', 'run', 'retry-failed', 'reference'].some(isRunning);
      const activeJobs = database.prepare("SELECT COUNT(*) AS count FROM video_jobs WHERE status = 'rendering'").get() as { count: number };
      if (workerRunning || activeJobs.count > 0) {
        sendJson(response, 409, { error: 'Hentikan watcher dan tunggu semua job aktif selesai sebelum mengosongkan workspace.' });
        return;
      }

      for (const directory of productionDirectories) await clearDirectoryContents(directory);
      jobs.clearHistory();
      activity.length = 0;
      await writeFile(logsPath, '', 'utf8');
      sendJson(response, 200, { cleared: true, preserved: ['projects/reference'] });
      return;
    }
    if (request.method === 'GET' && url.pathname === '/api/activity') {
      const fileLog = await readFile(logsPath, 'utf8').catch(() => '');
      const persisted = fileLog.split(/\r?\n/).filter(Boolean).slice(-80).map((line) => {
        try {
          const event = JSON.parse(line) as { time?: number; level?: number; msg?: string; task?: string };
          return { timestamp: event.time ? new Date(event.time).toISOString() : '', level: event.level && event.level >= 50 ? 'error' : 'info', message: event.msg ?? event.task ?? line };
        } catch {
          return { timestamp: '', level: 'info', message: line };
        }
      });
      sendJson(response, 200, [...activity, ...persisted].slice(0, 100));
      return;
    }
    if (request.method === 'GET' && url.pathname.startsWith('/api/qa/')) {
      const jobId = decodeURIComponent(url.pathname.slice('/api/qa/'.length));
      const job = jobs.list().find((row) => row.id === jobId);
      if (typeof job?.qa_report_path !== 'string') {
        sendJson(response, 404, { error: 'QA report not found.' });
        return;
      }
      const reportPath = safeWithin(qaDirectory, join(root, job.qa_report_path));
      if (!reportPath) {
        sendJson(response, 403, { error: 'Invalid QA report path.' });
        return;
      }
      const report = await readFile(reportPath, 'utf8').then((raw) => JSON.parse(raw)).catch(() => null);
      if (!report) sendJson(response, 404, { error: 'QA report not found.' });
      else sendJson(response, 200, report);
      return;
    }
    if (request.method === 'GET' && url.pathname === '/api/reference/style') {
      sendJson(response, 200, await getReferenceStyleForm());
      return;
    }
    if (request.method === 'POST' && url.pathname === '/api/reference/profile') {
      await saveReferenceProfile(request, response);
      return;
    }
    if (request.method === 'GET' && url.pathname.startsWith('/media/reference-frame/')) {
      const name = decodeURIComponent(url.pathname.slice('/media/reference-frame/'.length));
      const framePath = /^frame-\d+s\.jpg$/.test(name) ? safeWithin(referenceLocations.analysisDirectory, join(referenceLocations.analysisDirectory, 'frames', name)) : null;
      if (!framePath || !existsSync(framePath)) {
        response.writeHead(404);
        response.end();
        return;
      }
      response.writeHead(200, { 'Content-Type': 'image/jpeg', 'Cache-Control': 'no-cache' });
      createReadStream(framePath).pipe(response);
      return;
    }
    if (request.method === 'GET' && url.pathname === '/media/reference') {
      const reference = await getReferenceInfo();
      const filePath = reference.sourcePath ? safeWithin(referenceDirectory, join(root, reference.sourcePath)) : null;
      if (!filePath || !reference.sourceExists) {
        response.writeHead(404);
        response.end();
        return;
      }
      await streamVideo(request, response, filePath);
      return;
    }
    if (request.method === 'GET' && url.pathname.startsWith('/media/output/')) {
      const name = decodeURIComponent(url.pathname.slice('/media/output/'.length));
      if (!name || name !== basename(name) || /[\\/\0]/.test(name)) {
        response.writeHead(400);
        response.end();
        return;
      }
      const filePath = safeWithin(outputDirectory, join(outputDirectory, name));
      if (!filePath || !existsSync(filePath)) {
        response.writeHead(404);
        response.end();
        return;
      }
      await streamVideo(request, response, filePath);
      return;
    }
    if (request.method === 'POST' && url.pathname === '/api/upload/reference') {
      await uploadReference(request, response, url);
      return;
    }
    if (request.method === 'POST' && url.pathname === '/api/upload/raw') {
      await uploadRaw(request, response, url);
      return;
    }
    if (request.method === 'POST' && url.pathname === '/api/pipeline/watch/start') {
      if (isRunning('run') || isRunning('retry-failed')) {
        sendJson(response, 409, { error: 'Queue processing is already running.' });
        return;
      }
      const started = spawnTask('watch', join(root, 'src', 'orchestrator', 'automation.ts'), ['watch']);
      sendJson(response, started ? 202 : 200, { started, watcherRunning: true });
      return;
    }
    if (request.method === 'POST' && url.pathname === '/api/pipeline/watch/stop') {
      const child = childProcesses.get('watch');
      const stopped = Boolean(child && child.exitCode === null && child.kill('SIGTERM'));
      sendJson(response, stopped ? 202 : 200, { stopped, watcherRunning: false });
      return;
    }
    if (request.method === 'POST' && url.pathname === '/api/queue/run') {
      if (isRunning('watch')) {
        sendJson(response, 409, { error: 'The watcher is already processing the queue.' });
        return;
      }
      const started = spawnTask('run', join(root, 'src', 'orchestrator', 'automation.ts'), ['run']);
      sendJson(response, started ? 202 : 409, { started, message: started ? 'Queue run started.' : 'Queue run is already active.' });
      return;
    }
    if (request.method === 'POST' && url.pathname === '/api/queue/retry-failed') {
      if (isRunning('watch')) {
        sendJson(response, 409, { error: 'Stop the watcher before manually retrying failed jobs.' });
        return;
      }
      const started = spawnTask('retry-failed', join(root, 'src', 'orchestrator', 'automation.ts'), ['retry-failed']);
      sendJson(response, started ? 202 : 409, { started, message: started ? 'Failed jobs were returned to the queue.' : 'Retry task is already active.' });
      return;
    }
    if (request.method === 'POST' && url.pathname === '/api/reference/extract-assets') {
      const reference = await getReferenceInfo();
      if (!reference.sourceExists) {
        sendJson(response, 404, { error: 'Belum ada tepat satu video referensi aktif di projects/reference.' });
        return;
      }
      const started = spawnTask('reference', join(root, 'src', 'orchestrator', 'analyze-reference.ts'), [String(reference.sourcePath)]);
      sendJson(response, started ? 202 : 409, {
        started,
        message: 'Mengekstrak metadata, frame sampel, audio, dan statistik warna referensi. Gaya render tetap dikonfirmasi di form.',
      });
      return;
    }
    if (request.method === 'GET' && !url.pathname.startsWith('/api/') && !url.pathname.startsWith('/media/')) {
      await serveStatic(url.pathname, response);
      return;
    }
    sendJson(response, 404, { error: 'Not found.' });
  } catch (error) {
    logger.error({ err: error, path: request.url }, 'Dashboard request failed');
    if (!response.headersSent) sendJson(response, 500, { error: error instanceof Error ? error.message : 'Request failed.' });
    else response.destroy();
  }
});

await mkdir(rawDirectory, { recursive: true });
await mkdir(outputDirectory, { recursive: true });
await mkdir(tempDirectory, { recursive: true });
server.listen(env.UI_PORT, '127.0.0.1', () => {
  logger.info({ host: '127.0.0.1', port: env.UI_PORT }, 'Local dashboard listening');
  console.log(`Affiliate Video Factory UI: http://127.0.0.1:${env.UI_PORT}`);
});

const shutdown = () => {
  for (const child of childProcesses.values()) if (child.exitCode === null) child.kill('SIGTERM');
  server.close(() => {
    database.close();
    logger.flush();
  });
};
process.once('SIGINT', shutdown);
process.once('SIGTERM', shutdown);
