import { redis } from '../store/redis.js';
import { KEYS } from '../store/keys.js';
import { getAssetInfo } from '../store/meta.js';
import { config } from '../config.js';
import { logger } from '../utils/logger.js';
import { withUserLock } from '../utils/user-lock.js';
import { getLeverage, isolatedMarginOf } from '../engine/margin.js';
import { D, mul, add, sub, neg, isZero } from '../utils/math.js';

export class FundingWorker {
  private timer: ReturnType<typeof setTimeout> | null = null;

  start(): void {
    if (this.timer) return;
    this.scheduleNext();
    logger.info({ intervalMs: config.FUNDING_INTERVAL_MS }, 'Funding worker started');
  }

  stop(): void {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
      logger.info('Funding worker stopped');
    }
  }

  /** On the hour, like HL. Counting from startup would skip funding at every restart. */
  private scheduleNext(): void {
    const interval = config.FUNDING_INTERVAL_MS;
    this.timer = setTimeout(() => {
      this.scheduleNext();
      this.applyFunding().catch((err) => {
        logger.error({ err }, 'Funding worker error');
      });
    }, interval - (Date.now() % interval));
  }

  async applyFunding(): Promise<void> {
    if (!config.FUNDING_ENABLED) return;
    for (const userId of await redis.smembers(KEYS.USERS_ACTIVE)) {
      await withUserLock(userId, () => this.applyFundingToUser(userId));
    }
  }

  private async applyFundingToUser(userId: string): Promise<void> {
    const assets = await redis.smembers(KEYS.USER_POSITIONS(userId));
    if (assets.length === 0) {
      // No positions — lazy cleanup
      await redis.srem(KEYS.USERS_ACTIVE, userId);
      return;
    }

    for (const assetStr of assets) {
      const asset = parseInt(assetStr, 10);
      const posKey = KEYS.USER_POS(userId, asset);
      const pos = await redis.hgetall(posKey);
      if (!pos.coin || isZero(pos.szi ?? '0')) continue;

      const ctx = await redis.hgetall(KEYS.MARKET_CTX(pos.coin));
      const fundingRate = ctx.funding;
      // HL values the position at the oracle price for funding, not the mark price.
      const px = ctx.oraclePx || ctx.markPx;
      if (!fundingRate || isZero(fundingRate) || !px || isZero(px)) continue;

      // Longs pay when the rate is positive, shorts when it is negative.
      const charge = mul(mul(pos.szi, px), fundingRate);

      const pipeline = redis.pipeline();
      pipeline.hincrbyfloat(KEYS.USER_ACCOUNT(userId), 'balance', D(neg(charge)).toFixed());
      pipeline.hset(posKey,
        'cumFunding', add(pos.cumFunding ?? '0', charge),
        'cumFundingSinceOpen', add(pos.cumFundingSinceOpen ?? '0', charge),
        'cumFundingSinceChange', add(pos.cumFundingSinceChange ?? '0', charge),
      );

      const { leverage, isCross } = await getLeverage(userId, asset, await getAssetInfo(asset));
      if (!isCross) {
        pipeline.hset(posKey, 'isolatedMargin', sub(isolatedMarginOf(pos, leverage), charge));
      }
      await pipeline.exec();

      logger.debug({ userId, coin: pos.coin, szi: pos.szi, fundingRate, charge }, 'Applied funding');
    }
  }
}
