import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { initializeDatabase } from '../src/storage/database.js';

const temporaryDirectories: string[] = [];

afterEach(() => {
  for (const directory of temporaryDirectories.splice(0)) rmSync(directory, { recursive: true, force: true });
});

describe('SQLite initialization', () => {
  it('creates video_jobs and accepts a queued job', () => {
    const directory = mkdtempSync(join(tmpdir(), 'affiliate-video-factory-'));
    temporaryDirectories.push(directory);
    const database = initializeDatabase(join(directory, 'test.sqlite'));
    database.prepare('INSERT INTO video_jobs (id, status, config_json) VALUES (?, ?, ?)').run('job-1', 'queued', '{}');
    const job = database.prepare('SELECT id, status FROM video_jobs WHERE id = ?').get('job-1') as { id: string; status: string };
    database.close();
    expect(job).toEqual({ id: 'job-1', status: 'queued' });
  });
});
