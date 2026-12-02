import { describe, expect, it } from 'vitest';
import { loadEnv } from '../src/config/env.js';

describe('loadEnv', () => {
  it('applies safe defaults', () => {
    expect(loadEnv({}).NODE_ENV).toBe('development');
    expect(loadEnv({}).DATABASE_PATH).toBe('./projects/affiliate-video-factory.sqlite');
  });

  it('rejects unsupported log levels', () => {
    expect(() => loadEnv({ LOG_LEVEL: 'verbose' })).toThrow();
  });
});
