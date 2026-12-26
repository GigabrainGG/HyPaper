import { EventEmitter } from 'node:events';
import { inflateRawSync } from 'node:zlib';
import { redis } from '../store/redis.js';
import { KEYS } from '../store/keys.js';
import { logger } from '../utils/logger.js';
import type { HlAllMids, HlL2Book, HlPerpAssetCtxs } from '../types/hl.js';

export type PriceUpdateCallback = () => void;

const CTX_FIELDS = [
  'markPx',
  'midPx',
  'oraclePx',
  'funding',
  'openInterest',
  'prevDayPx',
  'dayNtlVlm',
] as const;

export class PriceUpdater {
  private onUpdate: PriceUpdateCallback;
  private eventBus: EventEmitter;
  private universe: string[] = [];

  constructor(onUpdate: PriceUpdateCallback, eventBus: EventEmitter) {
    this.onUpdate = onUpdate;
    this.eventBus = eventBus;
  }

  /** Coin names in HL universe order. `pac` identifies assets by position only. */
  setUniverse(coins: string[]): void {
    this.universe = coins;
  }

  async handleMessage(channel: string, data: unknown): Promise<void> {
    switch (channel) {
      case 'allMids':
        await this.handleAllMids(data as HlAllMids);
        break;
      case 'pac':
        await this.handlePerpAssetCtxs(data as string);
        break;
      case 'l2Book':
        await this.handleL2Book(data as HlL2Book);
        break;
    }
  }

  private async handleAllMids(data: HlAllMids): Promise<void> {
    const mids = data.mids;
    if (!mids || typeof mids !== 'object') return;

    const entries = Object.entries(mids);
    if (entries.length === 0) return;

    const pipeline = redis.pipeline();
    const args: string[] = [];
    for (const [coin, px] of entries) {
      args.push(coin, px);
    }
    pipeline.hset(KEYS.MARKET_MIDS, ...args);
    await pipeline.exec();

    this.eventBus.emit('mids', { mids });
    this.onUpdate();
  }

  /**
   * `pac` is base64 + raw DEFLATE JSON: a full snapshot on subscribe, then only
   * the fields that changed. Mids are left to `allMids`, which drives matching.
   */
  private async handlePerpAssetCtxs(data: string): Promise<void> {
    try {
      const dexes = JSON.parse(
        inflateRawSync(Buffer.from(data, 'base64')).toString('utf8'),
      ) as HlPerpAssetCtxs;
      const ctxs = dexes.find(([dex]) => dex === '')?.[1] ?? [];

      const pipeline = redis.pipeline();
      ctxs.forEach((ctx, i) => {
        const coin = this.universe[i];
        if (!coin) return; // listed after startup

        const args: string[] = [];
        for (const field of CTX_FIELDS) {
          const value = ctx[field];
          if (value !== undefined) args.push(field, value ?? '');
        }
        if (args.length > 0) pipeline.hset(KEYS.MARKET_CTX(coin), ...args);
      });
      await pipeline.exec();
    } catch (err) {
      logger.error({ err }, 'Failed to apply perp asset contexts');
    }
  }

  private async handleL2Book(data: HlL2Book): Promise<void> {
    if (!data.coin) return;
    await redis.set(KEYS.MARKET_L2(data.coin), JSON.stringify(data));
    this.eventBus.emit('l2book', { coin: data.coin, levels: data.levels, time: data.time });
  }

  async seedMids(mids: Record<string, string>): Promise<void> {
    const entries = Object.entries(mids);
    if (entries.length === 0) return;

    const args: string[] = [];
    for (const [coin, px] of entries) {
      args.push(coin, px);
    }
    await redis.hset(KEYS.MARKET_MIDS, ...args);
    logger.info({ count: entries.length }, 'Seeded mids');
  }
}
