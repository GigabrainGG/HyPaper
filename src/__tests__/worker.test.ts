import { describe, it, expect, vi, afterEach } from 'vitest';
import { RedisMock } from './helpers/redis-mock.js';

vi.mock('../store/redis.js', () => ({ redis: new RedisMock() }));

const subscribe = vi.fn();
vi.mock('../worker/ws-client.js', () => ({
  HlWebSocketClient: class {
    connect() {}
    close() {}
    subscribe = subscribe;
  },
}));

vi.stubEnv('DATABASE_URL', 'postgresql://unused');
vi.stubEnv('FUNDING_INTERVAL_MS', undefined);

const { config } = await import('../config.js');
const { Worker } = await import('../worker/index.js');

describe('Worker', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('defaults to hourly funding, matching HL', () => {
    expect(config.FUNDING_INTERVAL_MS).toBe(60 * 60 * 1000);
  });

  it('subscribes to mids and to asset contexts for every perp', async () => {
    const meta = { universe: [{ name: 'BTC', szDecimals: 5, maxLeverage: 40 }] };
    const responses: Record<string, unknown> = {
      meta,
      metaAndAssetCtxs: [meta, [{ markPx: '50000', funding: '0.0000125' }]],
      allMids: { BTC: '50000' },
    };
    vi.stubGlobal('fetch', vi.fn(async (_url: string, init: { body: string }) =>
      Response.json(responses[JSON.parse(init.body).type])));

    const worker = new Worker();
    await worker.start();
    worker.stop();

    // HL rejects activeAssetCtx without a coin; pac covers all perps in one subscription.
    expect(subscribe.mock.calls.map(([sub]) => sub)).toEqual([
      { type: 'allMids' },
      { type: 'pac' },
    ]);
  });
});
