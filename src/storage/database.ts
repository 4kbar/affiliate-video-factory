import { mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { loadEnv } from '../config/env.js';

export function initializeDatabase(path = loadEnv().DATABASE_PATH): DatabaseSync {
  const absolutePath = resolve(path);
  mkdirSync(dirname(absolutePath), { recursive: true });
  const database = new DatabaseSync(absolutePath);
  database.exec(`
    PRAGMA journal_mode = WAL;
    CREATE TABLE IF NOT EXISTS video_jobs (
      id TEXT PRIMARY KEY,
      status TEXT NOT NULL CHECK (status IN ('queued', 'rendering', 'completed', 'failed')),
      config_json TEXT NOT NULL,
      output_path TEXT,
      error_message TEXT,
      created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
      updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
    );
  `);

  const columns = new Set(
    (database.prepare('PRAGMA table_info(video_jobs)').all() as Array<{ name: string }>).map((column) => column.name),
  );
  const migrations: Array<[string, string]> = [
    ['source_path', 'TEXT'],
    ['source_hash', 'TEXT'],
    ['project_slug', 'TEXT'],
    ['stage', "TEXT NOT NULL DEFAULT 'queued'"],
    ['attempt_count', 'INTEGER NOT NULL DEFAULT 0'],
    ['max_attempts', 'INTEGER NOT NULL DEFAULT 3'],
    ['next_attempt_at', 'TEXT'],
    ['started_at', 'TEXT'],
    ['completed_at', 'TEXT'],
    ['qa_report_path', 'TEXT'],
    ['progress_percent', 'INTEGER NOT NULL DEFAULT 0'],
  ];
  for (const [name, definition] of migrations) {
    if (!columns.has(name)) database.exec(`ALTER TABLE video_jobs ADD COLUMN ${name} ${definition}`);
  }
  database.exec(`
    CREATE UNIQUE INDEX IF NOT EXISTS video_jobs_source_identity
      ON video_jobs(source_path, source_hash);
    CREATE INDEX IF NOT EXISTS video_jobs_queue_order
      ON video_jobs(status, next_attempt_at, created_at);
  `);
  return database;
}
