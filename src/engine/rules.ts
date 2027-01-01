import { D, gte, lt, lte, mul } from '../utils/math.js';
import type { HlAssetInfo } from '../types/hl.js';
import type { PaperOrder } from '../types/order.js';

const MAX_PX_DECIMALS = 6;
const MAX_PX_SIGNIFICANT_DIGITS = 5;
const MIN_ORDER_NOTIONAL = '10';

/** HL: at most 5 significant digits and 6 - szDecimals decimals. Integers are always fine. */
export function isValidPx(px: string, szDecimals: number): boolean {
  const value = D(px);
  if (value.isInteger()) return true;
  return (
    value.decimalPlaces() <= MAX_PX_DECIMALS - szDecimals &&
    value.precision() <= MAX_PX_SIGNIFICANT_DIGITS
  );
}

/**
 * The reason HL would reject this order, or null. Same wording as HL, so that a
 * bot's error handling is exercised on paper too.
 */
export function orderFormatError(
  asset: number,
  info: HlAssetInfo,
  sz: string,
  limitPx: string,
  triggerPx?: string,
): string | null {
  if (info.isDelisted) return `Asset is delisted. asset=${asset}`;
  if (D(sz).decimalPlaces() > info.szDecimals) return `Order has invalid size. asset=${asset}`;
  for (const px of triggerPx === undefined ? [limitPx] : [limitPx, triggerPx]) {
    if (!isValidPx(px, info.szDecimals)) return `Price must be divisible by tick size. asset=${asset}`;
  }
  return null;
}

export function isBelowMinNotional(sz: string, px: string): boolean {
  return lt(mul(sz, px), MIN_ORDER_NOTIONAL);
}

export function isTriggered(
  { tpsl, isBuy, triggerPx }: Pick<PaperOrder, 'tpsl' | 'isBuy' | 'triggerPx'>,
  markPx: string,
): boolean {
  if (!triggerPx || !tpsl) return false;
  // A stop sells on the way down and buys on the way up; a take-profit the reverse.
  const onRise = (tpsl === 'sl') === isBuy;
  return onRise ? gte(markPx, triggerPx) : lte(markPx, triggerPx);
}
