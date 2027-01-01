import { config } from '../config.js';
import { logger } from './logger.js';
import type { HlL2Book } from '../types/hl.js';

const FETCH_TIMEOUT_MS = 5000;

interface Snapshot {
  book: HlL2Book;
  /** When the request was sent, so the book is at least this recent. */
  requestedAt: number;
}

const latest = new Map<string, Snapshot>();
const inflight = new Map<string, Promise<void>>();

async function fetchL2Book(coin: string): Promise<void> {
  const requestedAt = Date.now();
  try {
    const res = await fetch(`${config.HL_API_URL}/info`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ type: 'l2Book', coin }),
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    });
    if (!res.ok) {
      logger.warn({ coin, status: res.status }, 'L2 book fetch failed');
      return;
    }
    const data = (await res.json()) as HlL2Book | null;
    if (!Array.isArray(data?.levels)) return;
    latest.set(coin, { book: { coin, levels: data.levels, time: data.time }, requestedAt });
  } catch (err) {
    logger.warn({ err, coin }, 'L2 book fetch error');
  }
}

/**
 * The order book as of `notBefore` or later, or null if HL did not provide one.
 *
 * A taker order must pass the time it arrived: with an older book it could trade
 * at prices that had already gone. At most one request per coin runs at a time.
 */
export async function getL2Book(coin: string, notBefore: number): Promise<HlL2Book | null> {
  const isFresh = () => (latest.get(coin)?.requestedAt ?? -1) >= notBefore;

  // A request already under way may have been sent too early to count.
  if (!isFresh()) await inflight.get(coin);

  if (!isFresh()) {
    let request = inflight.get(coin);
    if (!request) {
      request = fetchL2Book(coin).finally(() => inflight.delete(coin));
      inflight.set(coin, request);
    }
    await request;
  }

  return isFresh() ? latest.get(coin)!.book : null;
}
