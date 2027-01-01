import { redis } from '../store/redis.js';
import { KEYS } from '../store/keys.js';
import { availableMargin, calculateLiquidationPrice, getAccountState } from './margin.js';
import { add, div, isZero, sub } from '../utils/math.js';
import type { HlClearinghouseState, HlAssetPosition } from '../types/hl.js';

export async function getClearinghouseState(userId: string): Promise<HlClearinghouseState> {
  const account = await getAccountState(userId);

  let accountValue = account.balance;
  let totalNtlPos = '0';
  let totalMarginUsed = '0';
  const assetPositions: HlAssetPosition[] = [];

  for (const p of account.positions) {
    const marginUsed = p.isCross
      ? div(p.notional, p.leverage.toString())
      : add(p.isolatedMargin, p.unrealizedPnl);

    accountValue = add(accountValue, p.unrealizedPnl);
    totalNtlPos = add(totalNtlPos, p.notional);
    totalMarginUsed = add(totalMarginUsed, marginUsed);

    assetPositions.push({
      type: 'oneWay',
      position: {
        coin: p.coin,
        szi: p.szi,
        entryPx: p.entryPx,
        positionValue: p.notional,
        unrealizedPnl: p.unrealizedPnl,
        returnOnEquity: isZero(marginUsed) ? '0' : div(p.unrealizedPnl, marginUsed),
        liquidationPx: calculateLiquidationPrice(p, account),
        leverage: { type: p.isCross ? 'cross' : 'isolated', value: p.leverage },
        cumFunding: p.cumFunding,
        maxLeverage: p.maxLeverage,
        marginUsed,
      },
    });
  }

  const summary = { accountValue, totalNtlPos, totalRawUsd: account.balance, totalMarginUsed };
  return {
    assetPositions,
    crossMarginSummary: {
      accountValue: account.cross.equity,
      totalNtlPos: account.positions.filter((p) => p.isCross).reduce((t, p) => add(t, p.notional), '0'),
      totalRawUsd: account.cross.collateral,
      totalMarginUsed: account.cross.initialMargin,
    },
    marginSummary: summary,
    crossMaintenanceMarginUsed: account.cross.maintenanceMargin,
    withdrawable: availableMargin(account),
    time: Date.now(),
  };
}

export async function getOpenOrders(userId: string) {
  const oids = await redis.zrange(KEYS.USER_ORDERS(userId), 0, -1);
  const orders = [];

  for (const oidStr of oids) {
    const oid = parseInt(oidStr, 10);
    const data = await redis.hgetall(KEYS.ORDER(oid));
    if (!data.oid || data.status !== 'open') continue;

    orders.push({
      coin: data.coin,
      side: data.isBuy === 'true' ? 'B' : 'A',
      limitPx: data.limitPx,
      sz: sub(data.sz, data.filledSz ?? '0'),
      oid,
      timestamp: parseInt(data.createdAt, 10),
      origSz: data.sz,
      cloid: data.cloid || undefined,
    });
  }

  return orders;
}

export async function getFrontendOpenOrders(userId: string) {
  const oids = await redis.zrange(KEYS.USER_ORDERS(userId), 0, -1);
  const orders = [];

  for (const oidStr of oids) {
    const oid = parseInt(oidStr, 10);
    const data = await redis.hgetall(KEYS.ORDER(oid));
    if (!data.oid || data.status !== 'open') continue;

    orders.push({
      coin: data.coin,
      side: data.isBuy === 'true' ? 'B' : 'A',
      limitPx: data.limitPx,
      sz: sub(data.sz, data.filledSz ?? '0'),
      oid,
      timestamp: parseInt(data.createdAt, 10),
      origSz: data.sz,
      cloid: data.cloid || undefined,
      tif: data.tif,
      orderType: data.orderType === 'trigger' ? 'Stop' : 'Limit',
      triggerPx: data.triggerPx || undefined,
      triggerCondition: data.tpsl || undefined,
      isPositionTpsl: data.grouping === 'positionTpsl',
      reduceOnly: data.reduceOnly === 'true',
    });
  }

  return orders;
}

export async function getOrderStatus(oid: number) {
  const data = await redis.hgetall(KEYS.ORDER(oid));
  if (!data.oid) {
    return { status: 'unknownOid' };
  }

  return {
    status: 'order',
    order: {
      coin: data.coin,
      side: data.isBuy === 'true' ? 'B' : 'A',
      limitPx: data.limitPx,
      sz: sub(data.sz, data.filledSz ?? '0'),
      oid: parseInt(data.oid, 10),
      timestamp: parseInt(data.createdAt, 10),
      origSz: data.sz,
      cloid: data.cloid || undefined,
      tif: data.tif,
      orderType: data.orderType === 'trigger' ? 'Stop' : 'Limit',
      triggerPx: data.triggerPx || undefined,
      triggerCondition: data.tpsl || undefined,
      isPositionTpsl: data.grouping === 'positionTpsl',
      reduceOnly: data.reduceOnly === 'true',
      status: data.status,
      statusTimestamp: parseInt(data.updatedAt, 10),
    },
  };
}
