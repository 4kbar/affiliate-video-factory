import { basename } from 'node:path';
import { analyzeReferenceAssets, defaultReferencePath } from './reference-analyzer.js';
import { logger } from '../utils/logger.js';

const input = process.argv[2] ?? defaultReferencePath();
const result = await analyzeReferenceAssets(input);
logger.info({
  reference: basename(result.source.path),
  durationSeconds: result.media.durationSeconds,
  sampledFrames: result.extracted.sampledFrames.length,
  audioExtracted: Boolean(result.extracted.audioWav),
}, 'Reference assets extracted');
