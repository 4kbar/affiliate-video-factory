import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { spawn, type ChildProcess } from 'node:child_process';
import { createWriteStream } from 'node:fs';
import { existsSync } from 'node:fs';
import { createReadStream } from 'node:fs';
import { mkdir, readFile, readdir, rm, stat, unlink, writeFile } from 'node:fs/promises';
import { basename, extname, isAbsolute, relative, resolve, sep, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { loadEnv } from '../config/env.js';
import { initializeDatabase } from '../storage/database.js';
import { JobStore } from '../storage/job-store.js';
import { logger } from '../utils/logger.js';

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
const allowedExtensions = new Set(['.mov', '.mp4', '.m4v', '.mkv', '.webm', '.avi']);
const maxUploadBytes = 8 * 1024 * 1024 * 1024;
const env = loadEnv();
const database = initializeDatabase();
const jobs = new JobStore(database);
const childProcesses = new Map<string, ChildProcess>();
const activity: Array<{ timestamp: string; level: string; message: string }> = [];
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
  const profilePath = join(referenceDirectory, 'analysis', 'reference_profile.json');
  const assetsPath = join(referenceDirectory, 'analysis', 'reference_assets.json');
  const profile = await readFile(profilePath, 'utf8').then((raw) => JSON.parse(raw) as Record<string, any>).catch(() => null);
  const assets = await readFile(assetsPath, 'utf8').then((raw) => JSON.parse(raw) as Record<string, any>).catch(() => null);
  const sourceRelativePath = typeof profile?.source?.path === 'string' ? profile.source.path : 'projects/reference/reference.MP4';
  const sourcePath = safeWithin(root, join(root, sourceRelativePath));
  const sourceExists = Boolean(sourcePath && existsSync(sourcePath));
  return {
    profileAvailable: Boolean(profile),
    assetsAvailable: Boolean(assets),
    sourcePath: sourceRelativePath,
    sourceExists,
    durationSeconds: profile?.source?.durationSeconds ?? assets?.media?.durationSeconds ?? null,
    styleSummary: profile?.visualStyle?.colorGrade?.matchGuidance ?? profile?.visualStyle?.colorGrade?.description ?? null,
    captionStyle: profile?.textStyle?.spokenCaptions?.fontStyle ?? null,
    titleStyle: profile?.textStyle?.openingTitle?.headlineStyle ?? null,
    hash: profile?.source?.sha256 ?? null,
  };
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
  const rawFiles = await Promise.all(rawNames.filter((name) => allowedExtensions.has(extname(name).toLowerCase())).map(async (name) => {
    const filePath = join(rawDirectory, name);
    const fileStat = await stat(filePath).catch(() => null);
    if (!fileStat?.isFile()) return null;
    const sourcePath = relative(root, filePath).replaceAll('\\', '/');
    const job = jobsBySource.get(sourcePath);
    return { name, sourcePath, sizeBytes: fileStat.size, modifiedAt: fileStat.mtime.toISOString(), status: job?.status ?? 'new', stage: job?.stage ?? 'awaiting-ingest' };
  }));
  const outputs = await Promise.all(outputNames.filter((name) => allowedExtensions.has(extname(name).toLowerCase())).map(async (name) => {
    const filePath = join(outputDirectory, name);
    const fileStat = await stat(filePath).catch(() => null);
    if (!fileStat?.isFile()) return null;
    const path = relative(root, filePath).replaceAll('\\', '/');
    const coverName = name.replace(/-final\.mp4$/i, '-cover.png');
    const coverStat = coverName === name ? null : await stat(join(outputDirectory, coverName)).catch(() => null);
    return { name, sizeBytes: fileStat.size, modifiedAt: fileStat.mtime.toISOString(), path, qaPassed: qaPassedOutputs.has(path), coverName: coverStat?.isFile() ? coverName : null };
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

async function uploadRaw(request: IncomingMessage, response: ServerResponse, url: URL): Promise<void> {
  const requestedName = url.searchParams.get('name') ?? '';
  if (!requestedName || requestedName !== basename(requestedName) || /[\\/\0]/.test(requestedName)) {
    sendJson(response, 400, { error: 'Invalid filename.' });
    return;
  }
  if (!allowedExtensions.has(extname(requestedName).toLowerCase())) {
    sendJson(response, 415, { error: 'Unsupported video type.' });
    return;
  }
  const contentLength = Number(request.headers['content-length'] ?? 0);
  if (contentLength > maxUploadBytes) {
    sendJson(response, 413, { error: 'Maximum upload size is 8 GB per video.' });
    return;
  }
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
    sendJson(response, 201, { name: basename(destination), sizeBytes, message: 'Uploaded to projects/raw.' });
    addActivity('success', `Uploaded ${basename(destination)} to the raw folder`);
    logger.info({ file: relative(root, destination), sizeBytes }, 'Raw video uploaded through dashboard');
  } catch (error) {
    await unlink(destination).catch(() => undefined);
    if (error instanceof Error && error.message === 'UPLOAD_LIMIT') sendJson(response, 413, { error: 'Maximum upload size is 8 GB per video.' });
    else sendJson(response, 500, { error: error instanceof Error ? error.message : 'Upload failed.' });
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
    if (request.method === 'GET' && url.pathname === '/media/reference') {
      const reference = await getReferenceInfo();
      const filePath = safeWithin(referenceDirectory, join(root, reference.sourcePath));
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
        sendJson(response, 404, { error: 'No analyzed reference video is available.' });
        return;
      }
      const started = spawnTask('reference', join(root, 'src', 'orchestrator', 'analyze-reference.ts'), [String(reference.sourcePath)]);
      sendJson(response, started ? 202 : 409, {
        started,
        message: 'Extracting reference metadata, frames, and audio. This does not generate a new vision profile.',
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
