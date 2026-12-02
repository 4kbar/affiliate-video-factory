import { existsSync } from 'node:fs';
import { loadEnvFile } from 'node:process';
import { z } from 'zod';

if (existsSync('.env')) loadEnvFile('.env');

const envSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent']).default('info'),
  DATABASE_PATH: z.string().min(1).default('./projects/affiliate-video-factory.sqlite'),
  FFMPEG_PATH: z.string().min(1).default('ffmpeg'),
  FFPROBE_PATH: z.string().min(1).default('ffprobe'),
  WHISPER_MODEL: z.enum(['base', 'small', 'medium']).default('small'),
  QUEUE_MAX_ATTEMPTS: z.coerce.number().int().min(1).max(10).default(3),
  QUEUE_POLL_INTERVAL_MS: z.coerce.number().int().min(500).max(60000).default(2000),
  FILE_STABILITY_MS: z.coerce.number().int().min(500).max(30000).default(2000),
  FILE_STABLE_SAMPLES: z.coerce.number().int().min(2).max(10).default(3),
  QUEUE_RETRY_BASE_MS: z.coerce.number().int().min(1000).max(300000).default(10000),
  UI_PORT: z.coerce.number().int().min(1024).max(65535).default(4173),
});

export type AppEnv = z.infer<typeof envSchema>;

export function loadEnv(source: NodeJS.ProcessEnv = process.env): AppEnv {
  return envSchema.parse(source);
}
