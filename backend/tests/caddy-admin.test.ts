import { afterEach, describe, expect, it, vi } from 'vitest';
import { HttpCaddyAdminClient } from '../src/deploy/caddy-admin.js';

describe('HttpCaddyAdminClient', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('creates server via PUT when Caddy GET returns 200 null for missing server', async () => {
    const calls: Array<{ url: string; method: string; body?: string }> = [];
    const fetchMock = vi.fn(async (url: string | URL, init?: RequestInit) => {
      const u = String(url);
      const method = init?.method || 'GET';
      calls.push({ url: u, method, body: init?.body ? String(init.body) : undefined });

      if (method === 'PATCH' && u.includes('/id/')) {
        return new Response('unknown id', { status: 404 });
      }
      if (method === 'GET' && u.endsWith('/config/apps/http/servers/dli_srv_9083')) {
        // Caddy returns 200 OK with `null` when a config path doesn't exist yet
        return new Response('null', { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      if (method === 'PUT' && u.endsWith('/config/apps/http/servers/dli_srv_9083')) {
        return new Response('', { status: 200 });
      }
      return new Response('unexpected', { status: 500 });
    });

    vi.stubGlobal('fetch', fetchMock);

    const client = new HttpCaddyAdminClient('http://caddy:2019');
    await client.upsertRoute({
      routeId: 'dli_crm-b2b-b2c_preprod',
      listenPort: 9083,
      upstreamHost: 'dli-crm-b2b-b2c-blue',
      upstreamPort: 80,
      healthPath: '/up',
    });

    expect(calls.map((c) => `${c.method} ${c.url}`)).toEqual([
      'PATCH http://caddy:2019/id/dli_crm-b2b-b2c_preprod',
      'GET http://caddy:2019/config/apps/http/servers/dli_srv_9083',
      'PUT http://caddy:2019/config/apps/http/servers/dli_srv_9083',
    ]);
  });
});
