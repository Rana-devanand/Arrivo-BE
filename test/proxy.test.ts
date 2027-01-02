import request from 'supertest';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { createApp } from '../src/app.js';
import { MemoryDb } from '../src/db/memoryDb.js';

const cfg = { CORS_ORIGINS: '', WATCH_BASE_URL: 'https://arrivo.test/w', ENABLE_DEV_ROUTES: 'true' as const, DB_DRIVER: 'memory' as const };

/** What is left of the /v1 limit after a call that came through Google's proxy from `ip`. */
async function remaining(api: ReturnType<typeof request>, forwardedFor: string) {
  const res = await api.get('/v1/contacts').set({
    Authorization: 'Bearer dev:carol',
    'X-Forwarded-For': forwardedFor,
    Forwarded: `for="${forwardedFor}";proto=https`,
  });
  expect(res.status).toBe(200);
  return Number(/remaining=(\d+)/.exec(String(res.headers.ratelimit))![1]);
}

describe('rate limits behind the Cloud Run proxy', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  it('counts each caller alone, and logs no proxy errors', async () => {
    vi.stubEnv('K_SERVICE', 'arrivo-be');
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    const api = request(createApp(new MemoryDb(), cfg));
    expect(await remaining(api, '203.0.113.1')).toBe(599);
    expect(await remaining(api, '203.0.113.1')).toBe(598);
    expect(await remaining(api, '203.0.113.2')).toBe(599);
    expect(errors).not.toHaveBeenCalled();
  });

  it('an address the caller made up does not reset their count', async () => {
    vi.stubEnv('K_SERVICE', 'arrivo-be');
    const api = request(createApp(new MemoryDb(), cfg));
    expect(await remaining(api, '1.1.1.1, 203.0.113.1')).toBe(599);
    expect(await remaining(api, '2.2.2.2, 203.0.113.1')).toBe(598);
  });

  it('the watch link limit holds for watch links only', async () => {
    vi.stubEnv('K_SERVICE', 'arrivo-be');
    const api = request(createApp(new MemoryDb(), cfg));
    const watch = () => api.get('/v1/watch/unknown-token-000000').set('X-Forwarded-For', '203.0.113.1');
    for (let i = 0; i < 60; i++) expect((await watch()).status).toBe(404);
    expect((await watch()).status).toBe(429);
    expect(await remaining(api, '203.0.113.1')).toBeGreaterThan(500);
  });
});
