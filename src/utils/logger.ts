import pino from 'pino';
import { mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { loadEnv } from '../config/env.js';

const env = loadEnv();

const logPath = resolve('logs', 'affiliate-video-factory.jsonl');
mkdirSync(dirname(logPath), { recursive: true });
const streams = pino.multistream([
  { stream: process.stdout },
  { stream: pino.destination({ dest: logPath, sync: false }) },
]);

export const logger = pino({
  name: 'affiliate-video-factory',
  level: env.LOG_LEVEL,
  redact: { paths: ['*.apiKey', '*.token', '*.secret', 'password'], censor: '[REDACTED]' },
}, streams);
