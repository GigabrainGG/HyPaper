import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('../store/redis.js', () => ({ redis: {} }));
vi.mock('../api/middleware/auth.js', () => ({ ensureAccount: vi.fn() }));
vi.mock('../store/pg-queries.js', () => ({}));
vi.mock('../config.js', () => ({ config: { HL_API_URL: 'http://hl', LOG_LEVEL: 'silent' } }));

const { infoRouter } = await import('../api/routes/info.js');
const ask = () => infoRouter.request('/', { method: 'POST', body: JSON.stringify({ type: 'l2Book', coin: 'BTC' }) });

describe('answers passed on from HL', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('reports a rate limit as an error and does not remember it', async () => {
    const fetch = vi.fn()
      .mockResolvedValueOnce(new Response('null', { status: 429 }))
      .mockResolvedValueOnce(new Response('{"levels":[[],[]]}'));
    vi.stubGlobal('fetch', fetch);

    expect((await ask()).status).toBe(429);
    const second = await ask();
    expect(second.status).toBe(200);
    expect(await second.json()).toEqual({ levels: [[], []] });
  });
});
