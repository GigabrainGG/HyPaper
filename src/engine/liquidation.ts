import type { EventEmitter } from 'node:events';
import { logger } from '../utils/logger.js';
import { add, sub, mul, div, abs, gt, lt, isZero } from '../utils/math.js';
import { nextOid } from '../utils/id.js';
import { getL2Book } from '../utils/l2-cache.js';
import { quote, take } from '../utils/book.js';
import { applyFill, cancelOrder, getWorkingOrders } from './execution.js';
import { saveOrder } from './order-store.js';
import { getAccountState } from './margin.js';
import type { AccountState, PositionState } from './margin.js';
import type { PaperOrder } from '../types/order.js';

/** Positions that share collateral: all cross positions, or one isolated position. */
interface MarginGroup {
  kind: 'cross' | 'isolated';
  positions: PositionState[];
  collateral: string;
  equity: string;
  maintenanceMargin: string;
}

function marginGroups({ positions, cross }: AccountState): MarginGroup[] {
  const isolated = positions.filter((p) => !p.isCross).map((p): MarginGroup => ({
    kind: 'isolated',
    positions: [p],
    collateral: p.isolatedMargin,
    equity: add(p.isolatedMargin, p.unrealizedPnl),
    maintenanceMargin: p.maintenanceMargin,
  }));
  return [
    ...isolated,
    {
      kind: 'cross',
      positions: positions.filter((p) => p.isCross),
      collateral: cross.collateral,
      equity: cross.equity,
      maintenanceMargin: cross.maintenanceMargin,
    },
  ].filter((g): g is MarginGroup => g.positions.length > 0);
}

const isUnsafe = (g: MarginGroup) => lt(g.equity, g.maintenanceMargin);

/** HL hands the position to its liquidator vault below 2/3 of maintenance margin. */
const needsBackstop = (g: MarginGroup) => lt(mul(g.equity, '3'), mul(g.maintenanceMargin, '2'));

/** Call under withUserLock. */
export async function liquidateIfNeeded(eventBus: EventEmitter, userId: string): Promise<void> {
  for (const group of marginGroups(await getAccountState(userId)).filter(isUnsafe)) {
    logger.warn({
      userId,
      kind: group.kind,
      coins: group.positions.map((p) => p.coin),
      equity: group.equity,
      maintenanceMargin: group.maintenanceMargin,
    }, 'Liquidating');
    await liquidate(eventBus, userId, group);
  }
}

async function liquidate(eventBus: EventEmitter, userId: string, group: MarginGroup): Promise<void> {
  const assets = new Set(group.positions.map((p) => p.asset));
  for (const order of await getWorkingOrders(userId)) {
    if (group.kind === 'cross' || assets.has(order.asset)) await cancelOrder(eventBus, order);
  }

  // First through the book, biggest position first, for as long as that keeps the account solvent.
  let current: MarginGroup | undefined = group;
  const bySize = [...group.positions].sort((a, b) => (gt(a.notional, b.notional) ? -1 : 1));
  for (const { asset, coin } of bySize) {
    if (!current || !isUnsafe(current) || needsBackstop(current)) break;
    const position = current.positions.find((p) => p.asset === asset);
    if (!position) continue;

    const isBuy = lt(position.szi, '0');
    const book = await getL2Book(coin, Date.now());
    if (!book) continue; // Tried again on the next price update.
    const offer = quote(book, userId, isBuy, abs(position.szi), null);
    if (isZero(offer.sz)) continue;

    const slippage = mul(abs(sub(offer.px, position.markPx)), offer.sz);
    if (!gt(current.equity, slippage)) {
      await backstop(eventBus, userId, current);
      return;
    }

    take(book, userId, isBuy, offer.sz);
    const order = await liquidationOrder(userId, position);
    await applyFill(eventBus, order, {
      ...offer, isTaker: true, ifPartial: 'cancel', liquidation: group.kind, fee: '0',
    });
    current = marginGroups(await getAccountState(userId)).find((g) =>
      g.kind === group.kind && (g.kind === 'cross' || g.positions[0].asset === asset));
  }

  if (current && needsBackstop(current)) await backstop(eventBus, userId, current);
}

/**
 * The exchange takes the positions and all collateral behind them. Equity is
 * spread over the fills by size, so that together they lose exactly that collateral.
 */
async function backstop(eventBus: EventEmitter, userId: string, group: MarginGroup): Promise<void> {
  const total = group.positions.map((p) => p.notional).reduce(add, '0');
  for (const position of group.positions) {
    const share = div(mul(group.equity, position.notional), total);
    const sz = abs(position.szi);
    const perUnit = div(share, sz);
    const px = gt(position.szi, '0')
      ? sub(position.markPx, perUnit)
      : add(position.markPx, perUnit);
    await applyFill(eventBus, await liquidationOrder(userId, position), {
      sz, px, isTaker: true, ifPartial: 'cancel', liquidation: group.kind, fee: '0',
    });
  }
}

/** Fills need an order to belong to. */
async function liquidationOrder(userId: string, position: PositionState): Promise<PaperOrder> {
  const now = Date.now();
  const order: PaperOrder = {
    oid: await nextOid(),
    userId,
    asset: position.asset,
    coin: position.coin,
    isBuy: lt(position.szi, '0'),
    sz: abs(position.szi),
    limitPx: position.markPx,
    orderType: 'limit',
    tif: 'Ioc',
    reduceOnly: true,
    grouping: 'na',
    status: 'open',
    filledSz: '0',
    avgPx: '0',
    createdAt: now,
    updatedAt: now,
  };
  await saveOrder(order);
  return order;
}
