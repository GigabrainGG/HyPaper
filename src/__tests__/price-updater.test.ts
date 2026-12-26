import { describe, it, expect, vi, beforeEach } from 'vitest';
import { EventEmitter } from 'node:events';
import { deflateRawSync } from 'node:zlib';
import { RedisMock } from './helpers/redis-mock.js';
import { KEYS } from '../store/keys.js';

const redisMock = new RedisMock();

vi.mock('../store/redis.js', () => ({
  redis: redisMock,
}));

const { PriceUpdater } = await import('../worker/price-updater.js');

const encodePac = (dexes: unknown) =>
  deflateRawSync(JSON.stringify(dexes)).toString('base64');

describe('PriceUpdater', () => {
  let eventBus: EventEmitter;
  let onUpdate: ReturnType<typeof vi.fn>;
  let priceUpdater: InstanceType<typeof PriceUpdater>;

  beforeEach(() => {
    redisMock.flushall();
    eventBus = new EventEmitter();
    onUpdate = vi.fn();
    priceUpdater = new PriceUpdater(onUpdate, eventBus);
    priceUpdater.setUniverse(['BTC', 'ETH']);
  });

  it('stores the pac snapshot for the first perp dex by universe position', async () => {
    await priceUpdater.handleMessage('pac', encodePac([
      ['xyz', [{ funding: '0.9', markPx: '1' }]],
      ['', [
        { funding: '0.0000125', markPx: '50000', midPx: '50001' },
        { funding: '-0.000003', markPx: '1600', midPx: null },
        { funding: '0.5', markPx: '7' }, // listed after startup
      ]],
    ]));

    expect(await redisMock.hgetall(KEYS.MARKET_CTX('BTC'))).toEqual({
      funding: '0.0000125', markPx: '50000', midPx: '50001',
    });
    expect(await redisMock.hgetall(KEYS.MARKET_CTX('ETH'))).toEqual({
      funding: '-0.000003', markPx: '1600', midPx: '',
    });
  });

  it('merges pac diffs without clearing unchanged fields', async () => {
    await priceUpdater.handleMessage('pac', encodePac([
      ['', [{ funding: '0.0000125', markPx: '50000' }, { funding: '0.00001', markPx: '1600' }]],
    ]));
    await priceUpdater.handleMessage('pac', encodePac([
      ['', [{ funding: '0.00002' }, {}]],
    ]));

    expect(await redisMock.hgetall(KEYS.MARKET_CTX('BTC'))).toEqual({
      funding: '0.00002', markPx: '50000',
    });
    expect(await redisMock.hgetall(KEYS.MARKET_CTX('ETH'))).toEqual({
      funding: '0.00001', markPx: '1600',
    });
  });

  it('does not touch mids or trigger matching on pac', async () => {
    const onMids = vi.fn();
    eventBus.on('mids', onMids);

    await priceUpdater.handleMessage('pac', encodePac([['', [{ midPx: '50001' }]]]));

    expect(await redisMock.hget(KEYS.MARKET_MIDS, 'BTC')).toBeNull();
    expect(onUpdate).not.toHaveBeenCalled();
    expect(onMids).not.toHaveBeenCalled();
  });

  it('survives an undecodable pac payload', async () => {
    await expect(priceUpdater.handleMessage('pac', 'not-deflate')).resolves.toBeUndefined();
  });
});
