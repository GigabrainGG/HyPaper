import { redis } from './redis.js';
import { KEYS } from './keys.js';
import type { HlAssetInfo, HlMeta } from '../types/hl.js';

let cached: { raw: string; meta: HlMeta } | null = null;

export async function getMeta(): Promise<HlMeta | null> {
  const raw = await redis.get(KEYS.MARKET_META);
  if (!raw) return null;
  if (cached?.raw !== raw) cached = { raw, meta: JSON.parse(raw) as HlMeta };
  return cached!.meta;
}

export async function getAssetInfo(asset: number): Promise<HlAssetInfo | null> {
  return (await getMeta())?.universe[asset] ?? null;
}
