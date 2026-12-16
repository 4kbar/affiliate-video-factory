import { basename, resolve } from 'node:path';
import { analyzeReferenceAssets } from './reference-analyzer.js';
import { findReferenceCandidates, referencePaths } from '../reference/reference-state.ts';
import { logger } from '../utils/logger.js';

async function resolveInput(): Promise<string> {
  if (process.argv[2]) return process.argv[2];
  const candidates = await findReferenceCandidates(referencePaths(resolve('.')));
  if (candidates.length === 0) throw new Error('Tidak ada video referensi di projects/reference.');
  if (candidates.length > 1) throw new Error(`Ada ${candidates.length} video di projects/reference; sisakan satu video referensi aktif.`);
  return candidates[0]!;
}

const result = await analyzeReferenceAssets(await resolveInput());
logger.info({
  reference: basename(result.source.path),
  durationSeconds: result.media.durationSeconds,
  sampledFrames: result.extracted.sampledFrames.length,
  audioExtracted: Boolean(result.extracted.audioWav),
  colorStats: result.colorStats,
}, 'Reference assets extracted');
