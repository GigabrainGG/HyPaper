import { describe, it, expect, vi, beforeEach, afterAll } from 'vitest';
import { RedisMock } from './helpers/redis-mock.js';
import { KEYS } from '../store/keys.js';
import type { HlL2Book } from '../types/hl.js';

// Runs against a real Redis too: TEST_REDIS_URL=redis://localhost:6399 npx vitest run engine
// It empties that database.
const url = process.env.TEST_REDIS_URL;
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const redis: any = url ? new (await import('ioredis')).Redis(url) : new RedisMock();
afterAll(() => url && redis.quit());

vi.mock('../store/redis.js', () => ({ get redis() { return redis; } }));

const config = {
  FEES_ENABLED: false, FEE_RATE_TAKER: '0.00045', FEE_RATE_MAKER: '0.00015',
  FUNDING_ENABLED: true, FUNDING_INTERVAL_MS: 3_600_000, LOG_LEVEL: 'silent',
};
vi.mock('../config.js', () => ({ get config() { return config; } }));

const books: Record<string, HlL2Book | null> = {};
vi.mock('../utils/l2-cache.js', () => ({ getL2Book: async (coin: string) => books[coin] ?? null }));

const { placeOrders, cancelOrders, updateLeverage } = await import('../engine/order.js');
const { getClearinghouseState } = await import('../engine/position.js');
const { eventBus } = await import('../worker/index.js');
const { OrderMatcher } = await import('../worker/order-matcher.js');
const { FundingWorker } = await import('../worker/funding-worker.js');

const USER = '0xengine';
const matcher = new OrderMatcher(eventBus);

type Level = [px: string, sz: string];
/** Best level first on each side. The mid and mark price follow from it. */
async function market(coin: string, bids: Level[], asks: Level[], markPx?: string) {
  const side = (levels: Level[]) => levels.map(([px, sz]) => ({ px, sz, n: 1 }));
  books[coin] = { coin, levels: [side(bids), side(asks)], time: 0 };
  const mid = ((Number(bids[0][0]) + Number(asks[0][0])) / 2).toString();
  await redis.hset(KEYS.MARKET_MIDS, coin, mid);
  await redis.hset(KEYS.MARKET_CTX(coin), 'markPx', markPx ?? mid);
}
const btc = (px: number, sz = '100') => market('BTC', [[`${px}`, sz]], [[`${px}`, sz]]);
const eth = (px: number) => market('ETH', [[`${px}`, '10000']], [[`${px}`, '10000']]);

interface Opts { asset?: number; tif?: 'Ioc' | 'Gtc' | 'Alo'; reduceOnly?: boolean }
const wire = (isBuy: boolean, s: string, p: string, o: Opts = {}) => ({
  a: o.asset ?? 0, b: isBuy, p, s, r: o.reduceOnly ?? false, t: { limit: { tif: o.tif ?? 'Ioc' } },
});
const stop = (isBuy: boolean, s: string, triggerPx: string, tpsl: 'tp' | 'sl' = 'sl', limit?: string) => ({
  a: 0, b: isBuy, p: limit ?? triggerPx, s, r: true,
  t: { trigger: { isMarket: limit === undefined, triggerPx, tpsl } },
});
const send = async (...wires: Array<ReturnType<typeof wire> | ReturnType<typeof stop>>) =>
  (await placeOrders(USER, wires, 'na'))[0];
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const order = (isBuy: boolean, s: string, p: string, o?: Opts): Promise<any> => send(wire(isBuy, s, p, o));

const fills = async () => (await redis.lrange(KEYS.USER_FILLS(USER), 0, -1)).map((f: string) => JSON.parse(f)).reverse();
const state = async () => {
  const s = await getClearinghouseState(USER);
  return {
    equity: Number(s.marginSummary.accountValue),
    size: (coin: string) => Number(s.assetPositions.find((p) => p.position.coin === coin)?.position.szi ?? 0),
    liqPx: (coin: string) => Number(s.assetPositions.find((p) => p.position.coin === coin)?.position.liquidationPx),
  };
};
const status = async (oid: number) => (await redis.hget(KEYS.ORDER(oid), 'status'));
const setBalance = (balance: string) => redis.hset(KEYS.USER_ACCOUNT(USER), 'userId', USER, 'balance', balance);

beforeEach(async () => {
  await redis.flushall();
  for (const coin of Object.keys(books)) delete books[coin];
  config.FEES_ENABLED = false;
  await redis.set(KEYS.MARKET_META, JSON.stringify({
    universe: [
      { name: 'BTC', szDecimals: 5, maxLeverage: 40, marginTableId: 56 },
      { name: 'ETH', szDecimals: 4, maxLeverage: 25, marginTableId: 55 },
      { name: 'OLD', szDecimals: 0, maxLeverage: 3, isDelisted: true },
    ],
    marginTables: [
      [55, { marginTiers: [{ lowerBound: '0.0', maxLeverage: 25 }, { lowerBound: '100000000.0', maxLeverage: 15 }] }],
      [56, { marginTiers: [{ lowerBound: '0.0', maxLeverage: 40 }, { lowerBound: '150000000.0', maxLeverage: 20 }] }],
    ],
  }));
  await setBalance('100000');
});

describe('prices and sizes are ones the book really offers', () => {
  it('does not fill between bid and ask', async () => {
    await market('BTC', [['99900', '5']], [['100100', '5']]);
    expect(await order(true, '0.01', '100050')).toEqual({
      error: 'Order could not immediately match against any resting orders. asset=0',
    });
    expect(await fills()).toHaveLength(0);
  });

  it('pays the average price of the levels it takes', async () => {
    await market('BTC', [['99900', '5']], [['100000', '1'], ['100200', '5']]);
    expect((await order(true, '2', '101000')).filled).toMatchObject({ totalSz: '2', avgPx: '100100' });
  });

  it('cancels the part of an IOC order that is not on offer', async () => {
    await market('BTC', [['99900', '5']], [['100000', '0.01']]);
    const { filled } = await order(true, '1', '101000');
    expect(filled).toMatchObject({ totalSz: '0.01', avgPx: '100000' });
    expect(await status(filled.oid)).toBe('cancelled');
    expect((await state()).size('BTC')).toBe(0.01);
  });

  it('rests the part of a GTC order that is not on offer', async () => {
    await market('BTC', [['99900', '5']], [['100000', '0.25']]);
    const { filled } = await order(true, '1', '100000', { tif: 'Gtc' });
    expect(filled.totalSz).toBe('0.25');
    expect(await status(filled.oid)).toBe('open');

    await market('BTC', [['99000', '5']], [['99900', '5']]);
    await matcher.matchAll();
    expect(await status(filled.oid)).toBe('filled');
    expect((await fills()).map((f: { sz: string }) => f.sz)).toEqual(['0.25', '0.75']);
  });

  it('does not sell the same resting size twice', async () => {
    await market('BTC', [['99900', '5']], [['100000', '1']]);
    expect((await order(true, '0.75', '100000')).filled.totalSz).toBe('0.75');
    expect((await order(true, '0.75', '100000')).filled.totalSz).toBe('0.25');
    expect((await order(true, '0.75', '100000')).error).toContain('could not immediately match');
  });

  it('refuses to trade without an order book', async () => {
    await redis.hset(KEYS.MARKET_MIDS, 'BTC', '100000');
    expect((await order(true, '1', '101000')).error).toContain('Order book unavailable');
    expect((await state()).size('BTC')).toBe(0);
  });

  it('judges post-only by the other side of the book, not by the mid', async () => {
    await market('BTC', [['99900', '5']], [['100100', '5']]);
    expect(await order(true, '0.01', '100050', { tif: 'Alo' })).toHaveProperty('resting');
    expect((await order(true, '0.01', '100100', { tif: 'Alo' })).error)
      .toBe('Post only order would have immediately matched, bbo was 99900@100100. asset=0');
  });

  it('fills a resting order only once the market trades through it, at its own price', async () => {
    await market('BTC', [['99900', '5']], [['100100', '5']]);
    const { resting } = await order(true, '0.01', '100000', { tif: 'Gtc' });

    await market('BTC', [['99880', '5']], [['100020', '5']]); // Mid is below the limit, the ask is not.
    await matcher.matchAll();
    expect(await status(resting.oid)).toBe('open');

    await market('BTC', [['99800', '5']], [['99950', '5']]);
    await matcher.matchAll();
    expect(await fills()).toMatchObject([{ px: '100000', sz: '0.01', crossed: false }]);
  });
});

describe('orders HL would reject', () => {
  beforeEach(() => btc(100000));

  it.each([
    ['too many size decimals', '0.0000001', '100000', 'Order has invalid size'],
    ['too many price digits', '0.01', '100000.5', 'Price must be divisible by tick size'],
    ['under $10', '0.00009', '100000', 'Order must have minimum value of $10'],
    ['more than the margin allows', '21', '100000', 'Insufficient margin to place order'],
  ])('%s', async (_name, sz, px, error) => {
    expect((await order(true, sz, px)).error).toContain(error);
    expect(await fills()).toHaveLength(0);
  });

  it('delisted coins', async () => {
    expect((await order(true, '10', '100', { asset: 2 })).error).toContain('delisted');
  });

  it('a stop that would trigger at once', async () => {
    await order(true, '1', '100000');
    expect(await send(stop(false, '1', '100500'))).toEqual({ error: 'Invalid TP/SL price. asset=0' });
  });

  it('leverage above the limit of the coin', async () => {
    expect(await updateLeverage(USER, 0, true, 41)).toContain('Invalid leverage');
    expect(await updateLeverage(USER, 0, true, 40)).toBeNull();
  });

  it('switching margin mode with an open position', async () => {
    await order(true, '1', '100000');
    expect(await updateLeverage(USER, 0, false, 10)).toContain('Cannot switch');
  });
});

describe('reduce-only', () => {
  beforeEach(() => btc(100000));

  it('is rejected with nothing to reduce', async () => {
    const error = 'Reduce only order would increase position. asset=0';
    expect(await order(false, '1', '99000', { reduceOnly: true })).toEqual({ error });
    await order(true, '1', '100000');
    expect(await order(true, '1', '100000', { reduceOnly: true })).toEqual({ error });
  });

  it('reports the size that closed, not the size asked for', async () => {
    await order(true, '0.5', '100000');
    const { filled } = await order(false, '2', '99000', { reduceOnly: true });
    expect(filled.totalSz).toBe('0.5');
    expect((await state()).size('BTC')).toBe(0);
  });

  it('may close a position worth less than $10', async () => {
    await order(true, '0.0001', '100000');
    await btc(90000);
    expect(await order(false, '0.0001', '90000', { reduceOnly: true })).toHaveProperty('filled');
  });
});

describe('two things at once', () => {
  beforeEach(() => btc(100000));

  it('pays the profit of a position once', async () => {
    await order(true, '1', '100000');
    await btc(101000);
    await Promise.all([1, 2].map(() => order(false, '1', '90000', { reduceOnly: true })));
    expect((await state()).equity).toBe(101000);
    expect(await fills()).toHaveLength(2);
  });

  it('spends the same margin once', async () => {
    const results = await Promise.all([1, 2, 3].map(() => order(true, '15', '100000')));
    expect(results.filter((r) => r.filled)).toHaveLength(1);
  });

  it('does not leave a stop behind when the position closes while it is being placed', async () => {
    await Promise.all([
      placeOrders(USER, [wire(true, '1', '100000'), stop(false, '1', '98000')], 'normalTpsl'),
      order(false, '1', '99000', { reduceOnly: true }),
    ]);
    expect((await state()).size('BTC')).toBe(0);
    expect(await redis.smembers(KEYS.ORDERS_TRIGGERS)).toEqual([]);
  });

  it('fills an order once when a second matcher runs', async () => {
    const { resting } = await order(true, '1', '99000', { tif: 'Gtc' });
    await btc(98000);
    await Promise.all([matcher.matchAll(), new OrderMatcher(eventBus).matchAll()]);
    expect(await fills()).toHaveLength(1);
    expect(await status(resting.oid)).toBe('filled');
  });

  it('either cancels or fills an order, never both', async () => {
    const { resting } = await order(true, '1', '99000', { tif: 'Gtc' });
    await btc(98000);
    const [, [cancelled]] = await Promise.all([
      matcher.matchAll(), cancelOrders(USER, [{ a: 0, o: resting.oid }]),
    ]);
    expect(await fills()).toHaveLength(cancelled === 'success' ? 0 : 1);
  });
});

describe('stop-loss and take-profit', () => {
  beforeEach(async () => {
    await btc(100000);
    await order(true, '1', '100000');
  });

  it('triggers on the mark price, not the mid', async () => {
    await send(stop(false, '1', '98000'));
    await market('BTC', [['97000', '5']], [['97000', '5']], '99000');
    await matcher.matchAll();
    expect(await fills()).toHaveLength(1);

    await market('BTC', [['97000', '5']], [['97000', '5']], '97900');
    await matcher.matchAll();
    expect((await fills())[1]).toMatchObject({ px: '97000', dir: 'Close Long', crossed: true });
  });

  it('keeps closing when the book is too thin for one fill', async () => {
    await send(stop(false, '1', '98000'));
    await btc(97000, '0.4');
    await matcher.matchAll();
    expect((await state()).size('BTC')).toBe(0.6);
    await btc(99000); // Back above the trigger: it stays triggered.
    await matcher.matchAll();
    expect((await state()).size('BTC')).toBe(0);
  });

  it('is cancelled with the position, so it cannot hit the next one', async () => {
    const [result] = await placeOrders(USER, [stop(false, '1', '98000')], 'positionTpsl');
    await order(false, '1', '100000', { reduceOnly: true });
    expect(await status((result as { resting: { oid: number } }).resting.oid)).toBe('cancelled');
  });

  it('is active at once when sent without an entry order', async () => {
    await placeOrders(USER, [stop(false, '1', '105000', 'tp'), stop(false, '1', '98000')], 'normalTpsl');
    await btc(97000);
    await matcher.matchAll();
    expect((await state()).size('BTC')).toBe(0);
    expect(await redis.smembers(KEYS.ORDERS_TRIGGERS)).toEqual([]);
  });

  it('waits for its entry order to fill', async () => {
    await order(false, '1', '100000', { reduceOnly: true });
    const results = await placeOrders(USER, [
      wire(true, '1', '97000', { tif: 'Gtc' }), stop(false, '1', '96000'),
    ], 'normalTpsl');
    const [entry, child] = results.map((r) => (r as { resting: { oid: number } }).resting.oid);
    await cancelOrders(USER, [{ a: 0, o: entry }]);
    await matcher.matchAll();
    expect(await status(child)).toBe('cancelled');
  });
});

describe('liquidation', () => {
  it('happens at the liquidation price it showed', async () => {
    await setBalance('10000');
    await btc(100000);
    await order(true, '1', '100000');
    // HL: 100000 - (10000 - 1250) / 1 / (1 - 0.0125)
    const { liqPx } = await state();
    expect(liqPx('BTC')).toBeCloseTo(91139.24, 2);

    await btc(91140);
    await matcher.matchAll();
    expect((await state()).size('BTC')).toBe(1);

    await btc(91139);
    await matcher.matchAll();
    expect(await state()).toMatchObject({ equity: 1139 });
    expect((await fills())[1]).toMatchObject({ dir: 'Liquidated Cross Long', fee: '0' });
  });

  it('works for shorts', async () => {
    await setBalance('10000');
    await btc(100000);
    await order(false, '1', '100000');
    const { liqPx } = await state();
    await btc(Math.ceil(liqPx('BTC')) + 1);
    await matcher.matchAll();
    expect((await fills())[1].dir).toBe('Liquidated Cross Short');
  });

  it('takes everything after a gap, and a rebound does not bring it back', async () => {
    await setBalance('10000');
    await btc(100000);
    await order(true, '2', '100000');
    await btc(90000);
    await matcher.matchAll();
    await btc(105000);
    await matcher.matchAll();
    const after = await state();
    expect(after.size('BTC')).toBe(0);
    expect(after.equity).toBeCloseTo(0, 6);
  });

  it('closes only as much as it must', async () => {
    await setBalance('20000');
    await btc(100000);
    await eth(1000);
    await order(true, '1.5', '100000');
    await order(true, '100', '1000', { asset: 1 });
    await btc(90000); // equity 5000, needs 1687.5 + 2000
    await matcher.matchAll();
    expect((await state()).size('BTC')).toBe(1.5);
    await btc(89000); // equity 3500, needs 1668.75 + 2000
    await matcher.matchAll();
    const after = await state();
    expect([after.size('BTC'), after.size('ETH')]).toEqual([0, 100]);
  });

  it('of an isolated position costs its own margin only', async () => {
    await btc(100000);
    await updateLeverage(USER, 0, false, 10);
    await order(true, '1', '100000');
    await btc(80000);
    await matcher.matchAll();
    const after = await state();
    expect(after.size('BTC')).toBe(0);
    expect(after.equity).toBeCloseTo(90000, 6);
  });

  it('goes by the mark price, not a single bad trade', async () => {
    await setBalance('10000');
    await btc(100000);
    await order(true, '1', '100000');
    await market('BTC', [['80000', '5']], [['80000', '5']], '99000');
    await matcher.matchAll();
    expect((await state()).size('BTC')).toBe(1);
  });
});

describe('costs', () => {
  it('charges taker and maker fees', async () => {
    config.FEES_ENABLED = true;
    await btc(100000);
    await order(true, '1', '100000');
    await order(false, '1', '101000', { tif: 'Gtc' });
    await btc(102000);
    await matcher.matchAll();
    expect((await fills()).map((f: { fee: string }) => f.fee)).toEqual(['45', '15.15']);
    expect((await state()).equity).toBeCloseTo(100000 + 1000 - 45 - 15.15, 6);
  });

  it('charges funding at the oracle price', async () => {
    await btc(100000);
    await order(true, '1', '100000');
    await redis.hset(KEYS.MARKET_CTX('BTC'), 'funding', '0.0001', 'oraclePx', '90000');
    await new FundingWorker().applyFunding();
    expect((await state()).equity).toBeCloseTo(100000 - 9, 6);
  });
});
