export interface ProxyRouteTarget {
  routeId: string;
  listenPort: number;
  hostMatch?: string | null;
  upstreamHost: string;
  upstreamPort: number;
  healthPath?: string;
}

export interface CaddyAdminClient {
  upsertRoute(target: ProxyRouteTarget): Promise<void>;
  removeRoute(routeId: string): Promise<void>;
}

export class HttpCaddyAdminClient implements CaddyAdminClient {
  constructor(private adminUrl: string) {}

  private buildServerName(target: ProxyRouteTarget): string {
    return `dli_srv_${target.listenPort}`;
  }

  private buildRouteConfig(target: ProxyRouteTarget) {
    const match: Array<Record<string, unknown>> = [];
    if (target.hostMatch) {
      match.push({ host: [target.hostMatch] });
    }
    return {
      '@id': target.routeId,
      ...(match.length > 0 ? { match } : {}),
      handle: [
        {
          handler: 'reverse_proxy',
          upstreams: [{ dial: `${target.upstreamHost}:${target.upstreamPort}` }],
          flush_interval: -1,
        },
      ],
    };
  }

  async upsertRoute(target: ProxyRouteTarget): Promise<void> {
    if (!this.adminUrl) return;
    const base = this.adminUrl.replace(/\/+$/, '');
    const routeConfig = this.buildRouteConfig(target);

    // 1. Atomic in-place PATCH if route @id already exists
    const patchRes = await fetch(`${base}/id/${encodeURIComponent(target.routeId)}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(routeConfig),
    });
    if (patchRes.ok) return;

    // 2. Check if HTTP server exists (Caddy returns HTTP 200 with `null` body when key is missing!)
    const serverName = this.buildServerName(target);
    const srvUrl = `${base}/config/apps/http/servers/${encodeURIComponent(serverName)}`;
    const srvRes = await fetch(srvUrl);
    const srvBody = srvRes.ok ? ((await srvRes.json().catch(() => null)) as Record<string, unknown> | null) : null;

    if (!srvRes.ok || !srvBody || typeof srvBody !== 'object') {
      const createSrv = await fetch(srvUrl, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          listen: [`:${target.listenPort}`],
          routes: [routeConfig],
        }),
      });
      if (!createSrv.ok) {
        throw new Error(`Caddy server create failed (${createSrv.status}): ${await createSrv.text()}`);
      }
      return;
    }

    // 3. Server exists; ensure routes array exists and append route
    if (!Array.isArray(srvBody.routes)) {
      const putRoutes = await fetch(`${srvUrl}/routes`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify([routeConfig]),
      });
      if (!putRoutes.ok) {
        throw new Error(`Caddy routes init failed (${putRoutes.status}): ${await putRoutes.text()}`);
      }
      return;
    }

    const postRes = await fetch(`${srvUrl}/routes`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(routeConfig),
    });
    if (!postRes.ok) {
      throw new Error(`Caddy route upsert failed (${postRes.status}): ${await postRes.text()}`);
    }
  }

  async removeRoute(routeId: string): Promise<void> {
    if (!this.adminUrl) return;
    const base = this.adminUrl.replace(/\/+$/, '');
    await fetch(`${base}/id/${encodeURIComponent(routeId)}`, { method: 'DELETE' }).catch(() => {});
  }
}
