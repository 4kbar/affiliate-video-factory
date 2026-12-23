import { DatabaseSync } from 'node:sqlite';

export type VideoJob = {
  id: string;
  status: 'queued' | 'rendering' | 'completed' | 'failed';
  config_json: string;
  source_path: string;
  source_hash: string;
  project_slug: string;
  stage: string;
  progress_percent: number;
  attempt_count: number;
  max_attempts: number;
  next_attempt_at: string | null;
  error_message: string | null;
};

export class JobStore {
  constructor(private readonly database: DatabaseSync) {}

  enqueue(job: {
    id: string;
    configJson: string;
    sourcePath: string;
    sourceHash: string;
    projectSlug: string;
    maxAttempts: number;
  }): boolean {
    const result = this.database.prepare(`
      INSERT OR IGNORE INTO video_jobs
        (id, status, config_json, source_path, source_hash, project_slug, stage, max_attempts)
      VALUES (?, 'queued', ?, ?, ?, ?, 'queued', ?)
    `).run(job.id, job.configJson, job.sourcePath, job.sourceHash, job.projectSlug, job.maxAttempts);
    return result.changes === 1;
  }

  recoverInterruptedJobs(): void {
    this.database.prepare(`
      UPDATE video_jobs
        SET status = CASE WHEN attempt_count >= max_attempts THEN 'failed' ELSE 'queued' END,
          stage = 'recovered-after-restart',
          progress_percent = 0,
          error_message = 'Worker stopped before this job completed; recovered on startup.',
          next_attempt_at = NULL,
          updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
      WHERE status = 'rendering'
    `).run();
  }

  claimNext(): VideoJob | undefined {
    this.database.exec('BEGIN IMMEDIATE');
    try {
      const candidate = this.database.prepare(`
        SELECT id FROM video_jobs
        WHERE status = 'queued'
          AND (next_attempt_at IS NULL OR next_attempt_at <= strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
        ORDER BY created_at, id LIMIT 1
      `).get() as { id: string } | undefined;
      if (!candidate) {
        this.database.exec('COMMIT');
        return undefined;
      }
      this.database.prepare(`
        UPDATE video_jobs
        SET status = 'rendering', stage = 'claimed', progress_percent = 2, attempt_count = attempt_count + 1,
            started_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), next_attempt_at = NULL,
            updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
        WHERE id = ? AND status = 'queued'
      `).run(candidate.id);
      const job = this.database.prepare('SELECT * FROM video_jobs WHERE id = ?').get(candidate.id) as VideoJob | undefined;
      this.database.exec('COMMIT');
      return job;
    } catch (error) {
      this.database.exec('ROLLBACK');
      throw error;
    }
  }

  setStage(id: string, stage: string): void {
    this.database.prepare(`
      UPDATE video_jobs SET stage = ?, updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE id = ?
    `).run(stage, id);
  }

  setProgress(id: string, progressPercent: number): void {
    const safeProgress = Math.max(0, Math.min(100, Math.round(progressPercent)));
    this.database.prepare(`
      UPDATE video_jobs
      SET progress_percent = MAX(progress_percent, ?), updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
      WHERE id = ? AND progress_percent < ?
    `).run(safeProgress, id, safeProgress);
  }

  setQaReport(id: string, reportPath: string): void {
    this.database.prepare(`
      UPDATE video_jobs SET qa_report_path = ?, updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE id = ?
    `).run(reportPath, id);
  }

  complete(id: string, outputPath: string, reportPath: string): void {
    this.database.prepare(`
      UPDATE video_jobs
      SET status = 'completed', stage = 'completed', progress_percent = 100, output_path = ?, qa_report_path = ?,
          error_message = NULL, completed_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now'),
          updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
      WHERE id = ?
    `).run(outputPath, reportPath, id);
  }

  retryOrFail(job: VideoJob, errorMessage: string, retryDelayMs: number): { retrying: boolean; nextAttemptAt: string | null } {
    if (job.attempt_count >= job.max_attempts) {
      this.database.prepare(`
        UPDATE video_jobs
        SET status = 'failed', stage = 'failed', error_message = ?,
            updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
        WHERE id = ?
      `).run(errorMessage, job.id);
      return { retrying: false, nextAttemptAt: null };
    }
    const nextAttemptAt = new Date(Date.now() + retryDelayMs).toISOString();
    this.database.prepare(`
      UPDATE video_jobs
        SET status = 'queued', stage = 'retry-wait', progress_percent = 0, error_message = ?, next_attempt_at = ?,
          updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
      WHERE id = ?
    `).run(errorMessage, nextAttemptAt, job.id);
    return { retrying: true, nextAttemptAt };
  }

  nextQueuedAt(): string | null {
    const row = this.database.prepare(`
      SELECT MIN(next_attempt_at) AS next_at FROM video_jobs WHERE status = 'queued'
    `).get() as { next_at: string | null };
    return row.next_at;
  }

  list(): Array<Record<string, unknown>> {
    return this.database.prepare(`
      SELECT id, status, stage, progress_percent, attempt_count, max_attempts, source_path,
             output_path, qa_report_path, error_message, created_at, updated_at, next_attempt_at
      FROM video_jobs
      ORDER BY
        CASE
          WHEN status = 'rendering' THEN 0
          WHEN status = 'queued' AND (next_attempt_at IS NULL OR next_attempt_at <= strftime('%Y-%m-%dT%H:%M:%fZ', 'now')) THEN 1
          WHEN status = 'queued' THEN 2
          ELSE 3
        END,
        CASE WHEN status = 'rendering' THEN created_at END ASC,
        CASE WHEN status = 'rendering' THEN id END ASC,
        CASE WHEN status = 'queued' AND (next_attempt_at IS NULL OR next_attempt_at <= strftime('%Y-%m-%dT%H:%M:%fZ', 'now')) THEN created_at END ASC,
        CASE WHEN status = 'queued' AND next_attempt_at > strftime('%Y-%m-%dT%H:%M:%fZ', 'now') THEN next_attempt_at END ASC,
        CASE WHEN status = 'queued' THEN created_at END ASC,
        CASE WHEN status = 'queued' THEN id END ASC,
        CASE WHEN status NOT IN ('rendering', 'queued') THEN created_at END DESC,
        id DESC
    `).all() as Array<Record<string, unknown>>;
  }

  /** Ubah label stage job yang sedang antre tanpa memakan percobaan; dipakai saat menunggu profil referensi. */
  relabelQueued(fromStage: string | null, toStage: string): number {
    return this.database.prepare(`
      UPDATE video_jobs
      SET stage = ?, updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
      WHERE status = 'queued' AND stage != ? AND (? IS NULL OR stage = ?)
    `).run(toStage, toStage, fromStage, fromStage).changes.valueOf() as number;
  }

  requeueFailed(): number {
    return this.database.prepare(`
      UPDATE video_jobs
      SET status = 'queued', stage = 'manual-retry', progress_percent = 0, attempt_count = 0,
          max_attempts = MAX(max_attempts, 3), error_message = NULL, next_attempt_at = NULL,
          completed_at = NULL, updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
      WHERE status = 'failed'
    `).run().changes.valueOf() as number;
  }

  clearHistory(): number {
    return this.database.prepare('DELETE FROM video_jobs').run().changes.valueOf() as number;
  }
}
