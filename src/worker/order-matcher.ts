import type { EventEmitter } from 'node:events';
import { redis } from '../store/redis.js';
import { KEYS } from '../store/keys.js';
import { logger } from '../utils/logger.js';
import { gte, lte, isZero, mul } from '../utils/math.js';
import { getL2Book } from '../utils/l2-cache.js';
import { quote, take } from '../utils/book.js';
import { withUserLock } from '../utils/user-lock.js';
import { checkMarginForOrder, getMarkPx } from '../engine/margin.js';
import { applyFill, cancelOrder, fillableSize, getOrder } from '../engine/execution.js';
import { liquidateIfNeeded } from '../engine/liquidation.js';
import { isTriggered } from '../engine/rules.js';
import type { PaperOrder } from '../types/order.js';

/** A resting order fills at its own price, so its book may be slightly old. */
const RESTING_BOOK_MAX_AGE_MS = 1000;

/** HL: TP/SL market orders accept prices up to 10% from the mark price. */
const TRIGGER_MARKET_SLIPPAGE = { buy: '1.1', sell: '0.9' };

export class OrderMatcher {
  private isRunning = false;
  private eventBus: EventEmitter;

  constructor(eventBus: EventEmitter) {
    this.eventBus = eventBus;
  }

  async matchAll(): Promise<void> {
    if (this.isRunning) return;
    this.isRunning = true;
    try {
      await this.forEachOrder(KEYS.ORDERS_OPEN, (order) => this.matchRestingOrder(order));
      await this.forEachOrder(KEYS.ORDERS_TRIGGERS, (order) => this.matchTriggerOrder(order));
      await this.liquidateAccounts();
    } catch (err) {
      logger.error({ err }, 'Order matcher error');
    } finally {
      this.isRunning = false;
    }
  }

  /** Users run side by side, so one waiting for a book does not hold up the others. */
  private async forEachOrder(
    set: string,
    handle: (order: PaperOrder) => Promise<void>,
  ): Promise<void> {
    const byUser = new Map<string, number[]>();
    for (const oidStr of await redis.smembers(set)) {
      const order = await getOrder(parseInt(oidStr, 10));
      if (!order) continue;
      byUser.set(order.userId, [...(byUser.get(order.userId) ?? []), order.oid]);
    }

    await Promise.all([...byUser].map(async ([userId, oids]) => {
      for (const oid of oids.sort((a, b) => a - b)) {
        await this.guard(userId, async () => {
          // Read again: it may have been cancelled or filled while we waited.
          const order = await getOrder(oid);
          if (order?.status === 'open') await handle(order);
          else await redis.srem(set, oid.toString());
        });
      }
    }));
  }

  private async liquidateAccounts(): Promise<void> {
    const userIds: string[] = await redis.smembers(KEYS.USERS_ACTIVE);
    await Promise.all(userIds.map((userId) =>
      this.guard(userId, async () => {
        // The next fill adds the user again.
        const positions = await redis.smembers(KEYS.USER_POSITIONS(userId));
        if (positions.length === 0) await redis.srem(KEYS.USERS_ACTIVE, userId);
        else await liquidateIfNeeded(this.eventBus, userId);
      })));
  }

  /** One user's failure must not stop matching or liquidation for the rest. */
  private async guard(userId: string, task: () => Promise<void>): Promise<void> {
    try {
      await withUserLock(userId, task);
    } catch (err) {
      logger.error({ err, userId }, 'Order matcher error for user');
    }
  }

  private async matchRestingOrder(order: PaperOrder): Promise<void> {
    // The mid lies between bid and ask, so until it passes the limit the other
    // side cannot have reached it. This saves asking for a book every time.
    const midPx = await redis.hget(KEYS.MARKET_MIDS, order.coin);
    if (!midPx) return;
    if (order.isBuy ? !lte(midPx, order.limitPx) : !gte(midPx, order.limitPx)) return;

    // Our place in the queue is unknown, so it fills only once the market trades
    // through: the other side now offers our price or better. As the resting side
    // it gets its own price, not the better one.
    const notBefore = Math.max(order.createdAt, Date.now() - RESTING_BOOK_MAX_AGE_MS);
    await this.fillFromBook(order, order.limitPx, notBefore, { isTaker: false });
  }

  private async matchTriggerOrder(order: PaperOrder): Promise<void> {
    if (order.parentOid) {
      const parent = await getOrder(order.parentOid);
      if (parent?.status === 'open') return; // Not active until the entry has filled.
      if (parent?.status === 'cancelled') return cancelOrder(this.eventBus, order);
    }

    const markPx = await getMarkPx(order.coin);
    if (!markPx) return;
    if (!order.triggered) {
      if (!isTriggered(order, markPx)) return;
      order.triggered = true;
      await redis.hset(KEYS.ORDER(order.oid), 'triggered', 'true');
    }

    if (order.isMarket) {
      // If the book is too thin, the rest keeps trying on the next price updates.
      const worstPx = mul(markPx, TRIGGER_MARKET_SLIPPAGE[order.isBuy ? 'buy' : 'sell']);
      return this.fillFromBook(order, worstPx, Date.now(), { isTaker: true });
    }

    // From here on it is an ordinary limit order: take what is there, rest what is not.
    const pipeline = redis.pipeline();
    pipeline.srem(KEYS.ORDERS_TRIGGERS, order.oid.toString());
    pipeline.sadd(KEYS.ORDERS_OPEN, order.oid.toString());
    await pipeline.exec();
    await this.fillFromBook(order, order.limitPx, Date.now(), { isTaker: true });
  }

  private async fillFromBook(
    order: PaperOrder,
    limitPx: string,
    notBefore: number,
    { isTaker }: { isTaker: boolean },
  ): Promise<void> {
    const size = await fillableSize(order);
    if (isZero(size)) return cancelOrder(this.eventBus, order); // Reduce-only, nothing to reduce.

    const book = await getL2Book(order.coin, notBefore);
    if (!book) return; // Tried again on the next price update.
    const offer = quote(book, order.userId, order.isBuy, size, limitPx);
    if (isZero(offer.sz)) return;
    const px = isTaker ? offer.px : limitPx;

    // HL checks margin again when an order trades, and cancels it if there is too little.
    const { userId, asset, isBuy } = order;
    if (!order.reduceOnly && !(await checkMarginForOrder(userId, asset, isBuy, offer.sz, px))) {
      return cancelOrder(this.eventBus, order);
    }

    take(book, userId, isBuy, offer.sz);
    await applyFill(this.eventBus, order, { sz: offer.sz, px, isTaker, ifPartial: 'keep' });
  }
}
