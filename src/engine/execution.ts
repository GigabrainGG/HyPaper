import type { EventEmitter } from 'node:events';
import { redis } from '../store/redis.js';
import { KEYS } from '../store/keys.js';
import { getAssetInfo } from '../store/meta.js';
import { config } from '../config.js';
import { logger } from '../utils/logger.js';
import { D, sub, mul, add, div, isZero, gt, lt, gte, abs, neg, min } from '../utils/math.js';
import { nextTid } from '../utils/id.js';
import { getLeverage, isolatedMarginOf } from './margin.js';
import type { OrderStatus, PaperFill, PaperOrder } from '../types/order.js';

// Everything here reads and then writes a user's state: call it under withUserLock.

export function parseOrder(data: Record<string, string>): PaperOrder {
  return {
    oid: parseInt(data.oid, 10),
    cloid: data.cloid || undefined,
    userId: data.userId,
    asset: parseInt(data.asset, 10),
    coin: data.coin,
    isBuy: data.isBuy === 'true',
    sz: data.sz,
    limitPx: data.limitPx,
    orderType: data.orderType as PaperOrder['orderType'],
    tif: data.tif as PaperOrder['tif'],
    reduceOnly: data.reduceOnly === 'true',
    triggerPx: data.triggerPx || undefined,
    tpsl: (data.tpsl as PaperOrder['tpsl']) || undefined,
    isMarket: data.isMarket === 'true',
    triggered: data.triggered === 'true',
    parentOid: data.parentOid ? parseInt(data.parentOid, 10) : undefined,
    grouping: data.grouping as PaperOrder['grouping'],
    status: data.status as PaperOrder['status'],
    filledSz: data.filledSz ?? '0',
    avgPx: data.avgPx ?? '0',
    createdAt: parseInt(data.createdAt, 10),
    updatedAt: parseInt(data.updatedAt, 10),
  };
}

export async function getOrder(oid: number): Promise<PaperOrder | null> {
  const data = await redis.hgetall(KEYS.ORDER(oid));
  return data.oid ? parseOrder(data) : null;
}

export async function cancelOrder(eventBus: EventEmitter, order: PaperOrder): Promise<void> {
  order.status = 'cancelled';
  order.updatedAt = Date.now();

  const pipeline = redis.pipeline();
  pipeline.hset(KEYS.ORDER(order.oid), 'status', order.status, 'updatedAt', order.updatedAt.toString());
  pipeline.srem(KEYS.ORDERS_OPEN, order.oid.toString());
  pipeline.srem(KEYS.ORDERS_TRIGGERS, order.oid.toString());
  await pipeline.exec();

  eventBus.emit('orderUpdate', { userId: order.userId, order: { ...order }, status: order.status });
}

export async function getWorkingOrders(userId: string): Promise<PaperOrder[]> {
  const oids = [
    ...(await redis.smembers(KEYS.ORDERS_OPEN)),
    ...(await redis.smembers(KEYS.ORDERS_TRIGGERS)),
  ];
  const orders = await Promise.all(oids.map((oid) => getOrder(parseInt(oid, 10))));
  return orders.filter((o): o is PaperOrder => o?.userId === userId && o.status === 'open');
}

/** Size the order may still trade. A reduce-only order never trades past zero. */
export async function fillableSize(order: PaperOrder): Promise<string> {
  const remaining = sub(order.sz, order.filledSz);
  if (!order.reduceOnly) return remaining;

  const szi = (await redis.hget(KEYS.USER_POS(order.userId, order.asset), 'szi')) ?? '0';
  const reduces = order.isBuy ? lt(szi, '0') : gt(szi, '0');
  return reduces ? min(remaining, abs(szi)) : '0';
}

export interface FillOptions {
  sz: string;
  px: string;
  isTaker: boolean;
  /** What happens to size that did not fill: IOC cancels it, the rest keep working. */
  ifPartial: 'cancel' | 'keep';
  /** Set when the exchange, not the user, closes the position. */
  liquidation?: 'cross' | 'isolated';
  fee?: string;
}

/** Apply one fill to the position, the balance and the order. `order` is updated in place. */
export async function applyFill(
  eventBus: EventEmitter,
  order: PaperOrder,
  { sz, px, isTaker, ifPartial, liquidation, fee }: FillOptions,
): Promise<PaperFill> {
  const { userId, asset } = order;
  const posKey = KEYS.USER_POS(userId, asset);
  const pos = await redis.hgetall(posKey);
  const currentSzi = pos.szi ?? '0';
  const currentEntryPx = pos.entryPx ?? '0';
  const signedSz = order.isBuy ? sz : neg(sz);
  const newSzi = add(currentSzi, signedSz);

  const isOpen = !isZero(currentSzi);
  const isReducing = isOpen && gt(currentSzi, '0') !== order.isBuy;
  const closingSz = isReducing ? min(sz, abs(currentSzi)) : '0';
  const openingSz = sub(sz, closingSz);
  const isFlip = isReducing && gt(openingSz, '0');
  const isNewPosition = !isOpen || isFlip;

  const closedPnl = mul(mul(sub(px, currentEntryPx), closingSz), gt(currentSzi, '0') ? '1' : '-1');

  let entryPx = currentEntryPx;
  if (isNewPosition) {
    entryPx = px;
  } else if (!isReducing) {
    const notional = add(mul(abs(currentSzi), currentEntryPx), mul(sz, px));
    entryPx = div(notional, abs(newSzi));
  }

  const { leverage, isCross } = await getLeverage(userId, asset, await getAssetInfo(asset));
  let isolatedMargin = '';
  if (!isCross) {
    const kept = isNewPosition
      ? '0'
      : mul(isolatedMarginOf(pos, leverage), div(sub(abs(currentSzi), closingSz), abs(currentSzi)));
    isolatedMargin = add(kept, div(mul(openingSz, px), leverage.toString()));
  }

  const feeRate = !config.FEES_ENABLED ? '0' : isTaker ? config.FEE_RATE_TAKER : config.FEE_RATE_MAKER;
  const paidFee = fee ?? mul(mul(sz, px), feeRate);

  // A reduce-only order larger than the position is done once the position is gone.
  const isDone = gte(add(order.filledSz, sz), order.sz) || (order.reduceOnly && isZero(newSzi));
  const status: OrderStatus = isDone ? 'filled' : ifPartial === 'cancel' ? 'cancelled' : 'open';

  const now = Date.now();
  const filledSz = add(order.filledSz, sz);
  order.avgPx = D(mul(order.avgPx, order.filledSz)).plus(D(mul(px, sz))).div(D(filledSz)).toString();
  order.filledSz = filledSz;
  order.status = status;
  order.updatedAt = now;

  const tid = await nextTid();
  const fill: PaperFill = {
    coin: order.coin,
    px,
    sz,
    side: order.isBuy ? 'B' : 'A',
    time: now,
    startPosition: currentSzi,
    dir: liquidation
      ? `Liquidated ${liquidation === 'cross' ? 'Cross' : 'Isolated'} ${gt(currentSzi, '0') ? 'Long' : 'Short'}`
      : getFillDir(currentSzi, signedSz),
    closedPnl,
    hash: `0x${tid.toString(16).padStart(64, '0')}`,
    oid: order.oid,
    crossed: isTaker,
    fee: paidFee,
    tid,
    cloid: order.cloid,
    feeToken: 'USDC',
  };

  const pipeline = redis.pipeline();

  if (isZero(newSzi)) {
    pipeline.del(posKey);
    pipeline.srem(KEYS.USER_POSITIONS(userId), asset.toString());
  } else {
    pipeline.hset(posKey,
      'userId', userId,
      'asset', asset.toString(),
      'coin', order.coin,
      'szi', newSzi,
      'entryPx', entryPx,
      'isolatedMargin', isolatedMargin,
      'cumFunding', pos.cumFunding ?? '0',
      'cumFundingSinceOpen', isNewPosition ? '0' : (pos.cumFundingSinceOpen ?? '0'),
      'cumFundingSinceChange', '0',
    );
    pipeline.sadd(KEYS.USER_POSITIONS(userId), asset.toString());
  }

  pipeline.sadd(KEYS.USERS_ACTIVE, userId);

  const balanceChange = sub(closedPnl, paidFee);
  if (!isZero(balanceChange)) {
    pipeline.hincrbyfloat(KEYS.USER_ACCOUNT(userId), 'balance', D(balanceChange).toFixed());
  }

  pipeline.hset(KEYS.ORDER(order.oid),
    'status', order.status,
    'filledSz', order.filledSz,
    'avgPx', order.avgPx,
    'updatedAt', now.toString(),
  );
  if (order.status !== 'open') {
    pipeline.srem(KEYS.ORDERS_OPEN, order.oid.toString());
    pipeline.srem(KEYS.ORDERS_TRIGGERS, order.oid.toString());
  }

  pipeline.lpush(KEYS.USER_FILLS(userId), JSON.stringify(fill));
  await pipeline.exec();

  logger.info({
    oid: order.oid,
    coin: order.coin,
    side: order.isBuy ? 'buy' : 'sell',
    sz,
    px,
    closedPnl,
    newSzi,
    liquidation,
  }, 'Order filled');

  // The order first: stored fills refer to it.
  eventBus.emit('orderUpdate', { userId, order: { ...order }, status: order.status });
  eventBus.emit('fill', { userId, fill });

  if (isOpen && (isZero(newSzi) || isFlip)) await cancelPositionTpsl(eventBus, order);

  return fill;
}

/**
 * HL cancels a position's TP/SL with the position. Left in place, an old stop
 * could close the next trade. TP/SL for an entry that has not filled yet stays.
 */
async function cancelPositionTpsl(eventBus: EventEmitter, closedBy: PaperOrder): Promise<void> {
  for (const order of await getWorkingOrders(closedBy.userId)) {
    if (order.asset !== closedBy.asset || order.grouping === 'na' || !order.triggerPx) continue;
    if (order.oid === closedBy.oid || order.parentOid === closedBy.oid) continue;
    if (order.parentOid && (await getOrder(order.parentOid))?.status === 'open') continue;
    await cancelOrder(eventBus, order);
  }
}

function getFillDir(startPosition: string, signedSz: string): string {
  const newPos = add(startPosition, signedSz);
  const isBuy = gt(signedSz, '0');
  if (isZero(startPosition)) return isBuy ? 'Open Long' : 'Open Short';
  if (isZero(newPos)) return gt(startPosition, '0') ? 'Close Long' : 'Close Short';
  return isBuy ? 'Buy' : 'Sell';
}
