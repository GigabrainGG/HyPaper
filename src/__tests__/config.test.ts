import { describe, it, expect, vi, afterEach } from 'vitest';

describe('config flags', () => {
  afterEach(() => vi.unstubAllEnvs());

  it.each([['false', false], ['0', false], ['true', true], [undefined, true]])(
    'reads FEES_ENABLED=%s as %s',
    async (value, expected) => {
      vi.resetModules();
      vi.stubEnv('DATABASE_URL', 'postgres://localhost/test');
      vi.stubEnv('FEES_ENABLED', value);
      const { config } = await import('../config.js');
      expect(config.FEES_ENABLED).toBe(expected);
    },
  );
});
