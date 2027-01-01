import { redis } from '../store/redis.js';
import { KEYS } from '../store/keys.js';
import { getMeta } from '../store/meta.js';
import { D, add, sub, mul, div, abs, gt, lt, isZero, max } from '../utils/math.js';
import type { HlAssetInfo, HlMarginTier, HlMeta } from '../types/hl.js';

const DEFAULT_LEVERAGE = 20;

export interface Leverage {
  leverage: number;
  isCross: boolean;
}

export interface PositionState {
  asset: number;
  coin: string;
  szi: string;
  entryPx: string;
  markPx: string;
  /** At the mark price. */
  notional: string;
  unrealizedPnl: string;
  leverage: number;
  isCross: boolean;
  /** Collateral set aside for an isolated position, before unrealized PnL. '0' for cross. */
  isolatedMargin: string;
  maintenanceMargin: string;
  maintenanceRate: string;
  maxLeverage: number;
  cumFunding: { allTime: string; sinceOpen: string; sinceChange: string };
}

export interface AccountState {
  /** All collateral, including what isolated positions hold. */
  balance: string;
  positions: PositionState[];
  cross: {
    /** Collateral shared by cross positions, before unrealized PnL. */
    collateral: string;
    equity: string;
    initialMargin: string;
    maintenanceMargin: string;
  };
}

// === Prices ===

/** Mark price, which HL uses for margin, liquidation and TP/SL. Mid if there is none. */
export async function getMarkPx(coin: string): Promise<string | null> {
  const markPx = await redis.hget(KEYS.MARKET_CTX(coin), 'markPx');
  return markPx || (await redis.hget(KEYS.MARKET_MIDS, coin)) || null;
}

// === Leverage ===

export async function getLeverage(
  userId: string,
  asset: number,
  info: HlAssetInfo | null,
): Promise<Leverage> {
  const stored = await redis.hgetall(KEYS.USER_LEV(userId, asset));
  const wanted = stored.leverage ? parseInt(stored.leverage, 10) : DEFAULT_LEVERAGE;
  return {
    leverage: info ? Math.min(wanted, info.maxLeverage) : wanted,
    isCross: !info?.onlyIsolated && stored.isCross !== 'false',
  };
}

// === Maintenance margin ===

function marginTiers(meta: HlMeta | null, info: HlAssetInfo | null): HlMarginTier[] {
  const table = meta?.marginTables?.find(([id]) => id === info?.marginTableId);
  return table?.[1].marginTiers ?? [{ lowerBound: '0', maxLeverage: info?.maxLeverage ?? DEFAULT_LEVERAGE }];
}

/**
 * Half the initial margin at max leverage, applied tier by tier like tax
 * brackets. This equals HL's `notional * rate - deduction`.
 */
export function calculateMaintenanceMargin(
  notional: string,
  tiers: HlMarginTier[],
): { margin: string; rate: string } {
  let margin = '0';
  let rate = '0';
  tiers.forEach((tier, i) => {
    if (i > 0 && !gt(notional, tier.lowerBound)) return;
    rate = div('1', (tier.maxLeverage * 2).toString());
    const next = tiers[i + 1]?.lowerBound;
    const upper = next !== undefined && gt(notional, next) ? next : notional;
    margin = add(margin, mul(sub(upper, tier.lowerBound), rate));
  });
  return { margin, rate };
}

// === Account ===

export function calculatePositionUnrealizedPnl(szi: string, entryPx: string, markPx: string): string {
  return mul(sub(markPx, entryPx), szi);
}

const sum = (values: string[]) => values.reduce(add, '0');

export async function getAccountState(userId: string): Promise<AccountState> {
  const meta = await getMeta();
  const balance = await getBalance(userId);
  const positions: PositionState[] = [];

  for (const assetStr of await redis.smembers(KEYS.USER_POSITIONS(userId))) {
    const asset = parseInt(assetStr, 10);
    const pos = await redis.hgetall(KEYS.USER_POS(userId, asset));
    if (!pos.szi || isZero(pos.szi)) continue;

    const markPx = await getMarkPx(pos.coin);
    if (!markPx) continue;

    const info = meta?.universe[asset] ?? null;
    const { leverage, isCross } = await getLeverage(userId, asset, info);
    const notional = mul(abs(pos.szi), markPx);
    const maintenance = calculateMaintenanceMargin(notional, marginTiers(meta, info));

    positions.push({
      asset,
      coin: pos.coin,
      szi: pos.szi,
      entryPx: pos.entryPx,
      markPx,
      notional,
      unrealizedPnl: calculatePositionUnrealizedPnl(pos.szi, pos.entryPx, markPx),
      leverage,
      isCross,
      isolatedMargin: isCross ? '0' : isolatedMarginOf(pos, leverage),
      maintenanceMargin: maintenance.margin,
      maintenanceRate: maintenance.rate,
      maxLeverage: info?.maxLeverage ?? 50,
      cumFunding: {
        allTime: pos.cumFunding ?? '0',
        sinceOpen: pos.cumFundingSinceOpen ?? '0',
        sinceChange: pos.cumFundingSinceChange ?? '0',
      },
    });
  }

  const cross = positions.filter((p) => p.isCross);
  const collateral = sub(balance, sum(positions.map((p) => p.isolatedMargin)));
  return {
    balance,
    positions,
    cross: {
      collateral,
      equity: add(collateral, sum(cross.map((p) => p.unrealizedPnl))),
      initialMargin: sum(cross.map((p) => div(p.notional, p.leverage.toString()))),
      maintenanceMargin: sum(cross.map((p) => p.maintenanceMargin)),
    },
  };
}

/** Positions opened before isolated margin was stored fall back to entry notional / leverage. */
export function isolatedMarginOf(pos: Record<string, string>, leverage: number): string {
  return pos.isolatedMargin || div(mul(abs(pos.szi), pos.entryPx), leverage.toString());
}

export async function getBalance(userId: string): Promise<string> {
  const balance = await redis.hget(KEYS.USER_ACCOUNT(userId), 'balance');
  return balance ?? '0';
}

export async function calculateAccountValue(userId: string): Promise<string> {
  const { balance, positions } = await getAccountState(userId);
  return add(balance, sum(positions.map((p) => p.unrealizedPnl)));
}

/** Collateral free for new positions. An isolated position's gains back only that position. */
export function availableMargin({ cross }: AccountState): string {
  return max('0', sub(cross.equity, cross.initialMargin));
}

/** Margin is needed only for the part of an order that grows the position, including past zero. */
export async function checkMarginForOrder(
  userId: string,
  asset: number,
  isBuy: boolean,
  sz: string,
  px: string,
): Promise<boolean> {
  const current = (await redis.hget(KEYS.USER_POS(userId, asset), 'szi')) ?? '0';
  const after = isBuy ? add(current, sz) : sub(current, sz);
  const isFlip = D(current).times(D(after)).lt(0);
  const growth = isFlip ? abs(after) : sub(abs(after), abs(current));
  if (!gt(growth, '0')) return true;

  const meta = await getMeta();
  const { leverage } = await getLeverage(userId, asset, meta?.universe[asset] ?? null);
  const needed = div(mul(growth, px), leverage.toString());
  return !lt(availableMargin(await getAccountState(userId)), needed);
}

/** HL: price - side * margin_available / size / (1 - maintenance_rate * side) */
export function calculateLiquidationPrice(position: PositionState, account: AccountState): string | null {
  const side = gt(position.szi, '0') ? '1' : '-1';
  const spare = position.isCross
    ? sub(account.cross.equity, account.cross.maintenanceMargin)
    : sub(add(position.isolatedMargin, position.unrealizedPnl), position.maintenanceMargin);
  const perUnit = div(
    div(spare, abs(position.szi)),
    sub('1', mul(position.maintenanceRate, side)),
  );
  const px = sub(position.markPx, mul(side, perUnit));
  return gt(px, '0') ? px : null;
}
