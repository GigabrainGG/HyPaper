import { D, gt, lt } from './math.js';
import type { HlL2Book } from '../types/hl.js';

export interface Quote {
  /** Size available, at most the size asked for. '0' if nothing is. */
  sz: string;
  /** Average price over that size. */
  px: string;
}

/**
 * What each user already took from a snapshot, so that splitting one order into
 * many cannot trade the same resting size twice.
 */
const taken = new WeakMap<HlL2Book, Map<string, string>>();

const takenKey = (userId: string, isBuy: boolean) => `${userId}:${isBuy}`;

/** Best price on the side this order would trade against. */
export function bestOpposingPx(book: HlL2Book, isBuy: boolean): string | null {
  return book.levels[isBuy ? 1 : 0][0]?.px ?? null;
}

export function bbo(book: HlL2Book): string {
  return `${book.levels[0][0]?.px ?? '-'}@${book.levels[1][0]?.px ?? '-'}`;
}

/**
 * What `sz` would get from the book right now, never worse than `limitPx`.
 * Returns only size that is really on offer; the caller decides what happens to
 * the rest. HL returns 20 levels a side, so size beyond those does not count.
 */
export function quote(
  book: HlL2Book,
  userId: string,
  isBuy: boolean,
  sz: string,
  limitPx: string | null,
): Quote {
  let skip = D(taken.get(book)?.get(takenKey(userId, isBuy)) ?? '0');
  let remaining = D(sz);
  let filled = D('0');
  let notional = D('0');

  for (const level of book.levels[isBuy ? 1 : 0]) {
    if (remaining.lte(0)) break;
    if (limitPx !== null && (isBuy ? gt(level.px, limitPx) : lt(level.px, limitPx))) break;

    let available = D(level.sz);
    if (skip.gt(0)) {
      const skipped = available.lt(skip) ? available : skip;
      available = available.minus(skipped);
      skip = skip.minus(skipped);
    }

    const take = available.lt(remaining) ? available : remaining;
    filled = filled.plus(take);
    notional = notional.plus(take.times(D(level.px)));
    remaining = remaining.minus(take);
  }

  if (filled.isZero()) return { sz: '0', px: '0' };
  return { sz: filled.toString(), px: notional.div(filled).toString() };
}

/** Record that a quoted size was really traded. */
export function take(book: HlL2Book, userId: string, isBuy: boolean, sz: string): void {
  let users = taken.get(book);
  if (!users) taken.set(book, (users = new Map()));
  const key = takenKey(userId, isBuy);
  users.set(key, D(users.get(key) ?? '0').plus(D(sz)).toString());
}
