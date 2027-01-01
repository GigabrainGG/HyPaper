import { redis } from '../store/redis.js';
import { KEYS } from '../store/keys.js';
import { getAssetInfo } from '../store/meta.js';
import { logger } from '../utils/logger.js';
import { gte, lte, lt, isZero, abs } from '../utils/math.js';
import { nextOid } from '../utils/id.js';
import { getL2Book } from '../utils/l2-cache.js';
import { bbo, bestOpposingPx, quote, take } from '../utils/book.js';
import { withUserLock } from '../utils/user-lock.js';
import { checkMarginForOrder, getLeverage, getMarkPx } from './margin.js';
import { applyFill, cancelOrder, fillableSize, getOrder } from './execution.js';
import { saveOrder } from './order-store.js';
import { isBelowMinNotional, isTriggered, orderFormatError } from './rules.js';
import { eventBus } from '../worker/index.js';
import type { HlOrderWire, HlCancelRequest, HlCancelByCloidRequest, HlOrderResponseStatus } from '../types/hl.js';
import type { PaperOrder } from '../types/order.js';

/**
 * The whole batch runs under one lock. Otherwise the position could close between
 * the entry and its TP/SL, which would then stay behind and hit the next position.
 */
export async function placeOrders(
  userId: string,
  orders: HlOrderWire[],
  grouping: string,
): Promise<HlOrderResponseStatus[]> {
  return withUserLock(userId, () => placeBatch(userId, orders, grouping));
}

async function placeBatch(
  userId: string,
  orders: HlOrderWire[],
  grouping: string,
): Promise<HlOrderResponseStatus[]> {
  const receivedAt = Date.now();
  const results: HlOrderResponseStatus[] = [];
  let parentOid: number | undefined;
  // normalTpsl: the first order is the entry, the others protect it. TP/SL sent
  // without an entry protects an open position, so it must be active at once.
  const hasEntry = grouping === 'normalTpsl' && !orders[0]?.t.trigger;

  for (const [i, wire] of orders.entries()) {
    try {
      const isChild = hasEntry && i > 0;
      if (isChild && parentOid === undefined) {
        results.push({ error: 'Parent order was rejected' });
        continue;
      }

      const result = await placeSingleOrder(userId, wire, grouping, receivedAt, isChild ? parentOid : undefined);
      results.push(result);

      if (i === 0 && typeof result === 'object') {
        if ('resting' in result) parentOid = result.resting.oid;
        if ('filled' in result) parentOid = result.filled.oid;
      }
    } catch (err) {
      logger.error({ err, wire }, 'Error placing order');
      results.push({ error: String(err) });
    }
  }

  return results;
}

async function placeSingleOrder(
  userId: string,
  wire: HlOrderWire,
  grouping: string,
  receivedAt: number,
  parentOid?: number,
): Promise<HlOrderResponseStatus> {
  const { a: asset, b: isBuy, s: sz, p: limitPx, r: reduceOnly } = wire;
  const { trigger, limit } = wire.t;
  const tif = trigger || !limit ? 'Gtc' : limit.tif;

  const info = await getAssetInfo(asset);
  if (!info) return { error: `Unknown asset ${asset}` };

  const formatError = orderFormatError(asset, info, sz, limitPx, trigger?.triggerPx);
  if (formatError) return { error: formatError };

  const order: PaperOrder = {
    oid: 0,
    cloid: wire.c,
    userId,
    asset,
    coin: info.name,
    isBuy,
    sz,
    limitPx,
    orderType: trigger ? 'trigger' : 'limit',
    tif,
    reduceOnly,
    triggerPx: trigger?.triggerPx,
    tpsl: trigger?.tpsl,
    isMarket: trigger?.isMarket,
    parentOid,
    grouping: grouping as PaperOrder['grouping'],
    status: 'open',
    filledSz: '0',
    avgPx: '0',
    createdAt: receivedAt,
    updatedAt: receivedAt,
  };

  // Closing a whole position is allowed below the minimum, so that no dust gets stuck.
  if (isBelowMinNotional(sz, limitPx) && !(reduceOnly && (await closesPosition(order)))) {
    return { error: `Order must have minimum value of $10. asset=${asset}` };
  }

  if (trigger) {
    const markPx = await getMarkPx(order.coin);
    if (!markPx || isTriggered(order, markPx)) return { error: `Invalid TP/SL price. asset=${asset}` };
    return rest(order, KEYS.ORDERS_TRIGGERS);
  }

  const fillable = await fillableSize(order);
  if (isZero(fillable)) {
    return { error: `Reduce only order would increase position. asset=${asset}` };
  }

  const book = await getL2Book(order.coin, receivedAt);
  const bestPx = book && bestOpposingPx(book, isBuy);
  if (!book || !bestPx) {
    // Never guess a price: a fill made up here would count as a real result.
    return { error: `Order book unavailable, order not placed. asset=${asset}` };
  }

  const crosses = isBuy ? lte(bestPx, limitPx) : gte(bestPx, limitPx);

  if (tif === 'Alo' && crosses) {
    return { error: `Post only order would have immediately matched, bbo was ${bbo(book)}. asset=${asset}` };
  }

  const offer = crosses ? quote(book, userId, isBuy, fillable, limitPx) : null;
  const hasOffer = offer !== null && !isZero(offer.sz);

  if (tif === 'Ioc' && !hasOffer) {
    return { error: `Order could not immediately match against any resting orders. asset=${asset}` };
  }

  // IOC needs margin for what it gets now; anything else for the whole order.
  const needed = tif === 'Ioc' && hasOffer ? offer : { sz, px: limitPx };
  if (!reduceOnly && !(await checkMarginForOrder(userId, asset, isBuy, needed.sz, needed.px))) {
    return { error: `Insufficient margin to place order. asset=${asset}` };
  }

  if (!hasOffer) return rest(order, KEYS.ORDERS_OPEN);

  order.oid = await nextOid();
  await saveOrder(order);
  take(book, userId, isBuy, offer.sz);
  await applyFill(eventBus, order, {
    ...offer,
    isTaker: true,
    ifPartial: tif === 'Ioc' ? 'cancel' : 'keep',
  });
  // What is left of a GTC order waits on the book under the same oid.
  if (order.status === 'open') await addToWorkingSet(order, KEYS.ORDERS_OPEN);

  return { filled: { totalSz: order.filledSz, avgPx: order.avgPx, oid: order.oid, cloid: order.cloid } };
}

async function closesPosition(order: PaperOrder): Promise<boolean> {
  const szi = (await redis.hget(KEYS.USER_POS(order.userId, order.asset), 'szi')) ?? '0';
  return !isZero(szi) && !lt(order.sz, abs(szi));
}

async function rest(order: PaperOrder, set: string): Promise<HlOrderResponseStatus> {
  order.oid = await nextOid();
  await saveOrder(order);
  await addToWorkingSet(order, set);
  eventBus.emit('orderUpdate', { userId: order.userId, order: { ...order }, status: 'open' });
  return { resting: { oid: order.oid, cloid: order.cloid } };
}

async function addToWorkingSet(order: PaperOrder, set: string): Promise<void> {
  const pipeline = redis.pipeline();
  pipeline.sadd(set, order.oid.toString());
  pipeline.zadd(KEYS.USER_ORDERS(order.userId), order.createdAt, order.oid.toString());
  await pipeline.exec();
}

export async function cancelOrders(
  userId: string,
  cancels: HlCancelRequest[],
): Promise<HlOrderResponseStatus[]> {
  const results: HlOrderResponseStatus[] = [];

  for (const { o: oid } of cancels) {
    results.push(await withUserLock(userId, async () => {
      const order = await getOrder(oid);
      if (!order || order.userId !== userId) return { error: `Order ${oid} not found` };
      if (order.status !== 'open') return { error: `Order ${oid} is not open (status: ${order.status})` };
      await cancelOrder(eventBus, order);
      return 'success';
    }));
  }

  return results;
}

export async function cancelByCloid(
  userId: string,
  cancels: HlCancelByCloidRequest[],
): Promise<HlOrderResponseStatus[]> {
  const results: HlOrderResponseStatus[] = [];

  for (const cancel of cancels) {
    const oidStr = await redis.hget(KEYS.USER_CLOIDS(userId), cancel.cloid);
    if (!oidStr) {
      results.push({ error: `cloid ${cancel.cloid} not found` });
      continue;
    }

    const oid = parseInt(oidStr, 10);
    const [result] = await cancelOrders(userId, [{ a: cancel.asset, o: oid }]);
    results.push(result);
  }

  return results;
}

/** Returns the reason HL would refuse, or null once the leverage is set. */
export async function updateLeverage(
  userId: string,
  asset: number,
  isCross: boolean,
  leverage: number,
): Promise<string | null> {
  const info = await getAssetInfo(asset);
  if (!info) return `Unknown asset ${asset}`;
  if (!Number.isInteger(leverage) || leverage < 1 || leverage > info.maxLeverage) {
    return `Invalid leverage value. ${info.name} allows 1 to ${info.maxLeverage}`;
  }
  if (isCross && info.onlyIsolated) return `${info.name} only allows isolated margin`;

  return withUserLock(userId, async () => {
    const isOpen = await redis.exists(KEYS.USER_POS(userId, asset));
    const current = await getLeverage(userId, asset, info);
    if (isOpen && current.isCross !== isCross) return 'Cannot switch leverage type with open position';

    await redis.hset(KEYS.USER_LEV(userId, asset),
      'leverage', leverage.toString(),
      'isCross', isCross.toString(),
    );
    return null;
  });
}
