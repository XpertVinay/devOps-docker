import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Duplex, PassThrough } from 'node:stream';
import zlib from 'node:zlib';
import tar from 'tar-stream';
import { afterEach, describe, expect, it } from 'vitest';
import type Docker from 'dockerode';
import { buildApp, type AppContext } from '../src/app.js';
import { buildCanonicalHmacPayload, computeHmacSignature } from '../src/auth/hmac.js';
import type { CaddyAdminClient, ProxyRouteTarget } from '../src/deploy/caddy-admin.js';
import { defaultProbeRunner } from '../src/deploy/deployment-engine.js';

function extractCookie(setCookie: string | string[] | undefined, name: string): string {
  const list = Array.isArray(setCookie) ? setCookie : setCookie ? [setCookie] : [];
  const found = list.find((c) => c.startsWith(`${name}=`));
  if (!found) throw new Error(`Cookie ${name} not found`);
  return found.split(';')[0];
}

class MockCaddyClient implements CaddyAdminClient {
  public routes = new Map<string, ProxyRouteTarget>();
  public history: ProxyRouteTarget[] = [];

  async upsertRoute(target: ProxyRouteTarget): Promise<void> {
    this.routes.set(target.routeId, target);
    this.history.push(target);
  }
  async removeRoute(routeId: string): Promise<void> {
    this.routes.delete(routeId);
  }
}

function createMockDocker(createdConfigs: Array<Record<string, unknown>> = []): Docker {
  const containers = new Map<
    string,
    { id: string; name: string; image: string; running: boolean; labels: Record<string, string> }
  >();

  return {
    listNetworks: async () => [{ Name: 'apps_proxy_net' }],
    createNetwork: async () => ({}),
    getImage: () => ({ inspect: async () => ({ Id: 'sha256:mockimg' }) }),
    createContainer: async (opts: {
      name?: string;
      Image: string;
      Labels?: Record<string, string>;
      HostConfig?: Record<string, unknown>;
    }) => {
      createdConfigs.push(opts);
      const id = `cid_${crypto.randomBytes(6).toString('hex')}`;
      const name = opts.name || id;
      containers.set(id, {
        id,
        name,
        image: opts.Image,
        running: false,
        labels: opts.Labels || {},
      });
      return {
        id,
        start: async () => {
          const c = containers.get(id)!;
          c.running = true;
        },
        wait: async () => ({ StatusCode: 0 }),
        logs: async () => Buffer.from('smoke test passed\n'),
        remove: async () => {
          containers.delete(id);
        },
      };
    },
    getContainer: (idOrName: string) => {
      const found =
        containers.get(idOrName) ||
        Array.from(containers.values()).find((c) => c.name === idOrName);
      return {
        inspect: async () => {
          if (!found) throw new Error('404 no such container');
          return {
            Id: found.id,
            Name: `/${found.name}`,
            Config: { Image: found.image, Tty: true },
            State: { Running: found.running, Status: found.running ? 'running' : 'exited', ExitCode: 0 },
          };
        },
        start: async () => {
          if (found) found.running = true;
        },
        logs: async () => {
          const s = new PassThrough();
          setTimeout(() => s.end(), 10);
          return s;
        },
        remove: async () => {
          if (found) containers.delete(found.id);
        },
      };
    },
  } as unknown as Docker;
}

describe('Zero-Downtime Preprod -> Approval -> Prod & Quick Rollback + TCP/SSE', () => {
  let ctx: AppContext;

  afterEach(async () => {
    if (ctx) await ctx.shutdown();
  });

  it('provisions preprod, streams SSE events, promotes on approval, and performs 1-click rollback', async () => {
    const caddy = new MockCaddyClient();
    const createdConfigs: Array<{ HostConfig?: Record<string, unknown> }> = [];
    const docker = createMockDocker(createdConfigs);

    ctx = await buildApp({
      config: {
        nodeEnv: 'test',
        dbPath: ':memory:',
        bootstrapAdminEmail: 'admin@test.local',
        bootstrapAdminPassword: 'SuperStrongPassword!1',
        caddyAdminUrl: 'http://caddy:2019',
        preprodSoakSeconds: 0,
        tcpTriggerEnabled: false,
      },
      docker,
      caddy,
      probeRunner: {
        probeHttp: async () => ({ ok: true, status: 200, body: 'OK' }),
      },
      startBackgroundWorkers: false,
    });

    const loginRes = await ctx.app.inject({
      method: 'POST',
      url: '/api/v1/auth/login',
      payload: { email: 'admin@test.local', password: 'SuperStrongPassword!1' },
    });
    const adminCookie = extractCookie(loginRes.headers['set-cookie'], 'dli_access');

    // Register Blue/Green Project
    const projRes = await ctx.app.inject({
      method: 'POST',
      url: '/api/v1/projects',
      headers: { cookie: adminCookie },
      payload: {
        slug: 'crm-web',
        name: 'CRM Web',
        prodPort: 8080,
        preprodPort: 9080,
        containerPort: 80,
        healthcheckPath: '/health',
        smokeCmd: 'echo smoke ok',
      },
    });
    expect(projRes.statusCode).toBe(201);
    const { id: projectId } = projRes.json() as { id: string };

    // Create CI Token
    const tokRes = await ctx.app.inject({
      method: 'POST',
      url: '/api/v1/tokens',
      headers: { cookie: adminCookie },
      payload: { name: 'ci', scopes: ['deploy:trigger', 'deploy:read'] },
    });
    const { token } = tokRes.json() as { token: { id: string; secret: string } };

    // 1. Trigger Deployment #1 (v1) via HMAC HTTPS
    const body1 = JSON.stringify({ projectSlug: 'crm-web', imageRef: 'crm:v1', gitSha: 'sha111' });
    const ts1 = String(Math.floor(Date.now() / 1000));
    const nonce1 = crypto.randomBytes(16).toString('hex');
    const sig1 = computeHmacSignature(
      token.secret,
      buildCanonicalHmacPayload('POST', '/api/v1/deployments', ts1, nonce1, body1),
    );

    const trigger1 = await ctx.app.inject({
      method: 'POST',
      url: '/api/v1/deployments',
      headers: {
        'content-type': 'application/json',
        'x-api-key-id': token.id,
        'x-timestamp': ts1,
        'x-nonce': nonce1,
        'x-signature': sig1,
      },
      payload: body1,
    });
    expect(trigger1.statusCode).toBe(202);
    const { deploymentId: dep1Id } = trigger1.json() as { deploymentId: string };

    // Wait for Preprod pipeline to reach awaiting_approval
    await new Promise((r) => setTimeout(r, 150));
    const dep1Check = ctx.engine.getDeployment(dep1Id)!;
    expect(dep1Check.status).toBe('awaiting_approval');
    expect(dep1Check.target_slot).toBe('blue');
    expect(createdConfigs[0]?.HostConfig?.PortBindings).toBeUndefined();
    expect(caddy.routes.get('dli_crm-web_preprod')?.upstreamHost).toBe('dli-crm-web-blue');

    // Approve & Promote v1 -> Blue becomes Active Prod
    const approve1 = await ctx.app.inject({
      method: 'POST',
      url: `/api/v1/deployments/${dep1Id}/approve`,
      headers: { cookie: adminCookie },
      payload: {},
    });
    expect(approve1.statusCode).toBe(200);
    expect(caddy.routes.get('dli_crm-web_prod')?.upstreamHost).toBe('dli-crm-web-blue');

    // 2. Trigger Deployment #2 (v2) over authenticated TCP Trigger Server
    const ts2 = String(Math.floor(Date.now() / 1000));
    const nonce2 = crypto.randomBytes(16).toString('hex');
    const canonicalTcpBody = JSON.stringify({
      action: 'deploy',
      projectSlug: 'crm-web',
      imageRef: 'crm:v2',
      gitSha: 'sha222',
      smokeCmd: null,
    });
    const sig2 = computeHmacSignature(
      token.secret,
      buildCanonicalHmacPayload('TCP', '/tcp/v1/deployments', ts2, nonce2, canonicalTcpBody),
    );

    const tcpMessages = await new Promise<Array<Record<string, unknown>>>((resolve, reject) => {
      const clientToServer = new PassThrough();
      const serverToClient = new PassThrough();
      const serverSideDuplex = new Duplex({
        read() {},
        write(chunk, _enc, cb) {
          serverToClient.write(chunk, cb);
        },
      });
      clientToServer.on('data', (chunk) => serverSideDuplex.push(chunk));
      clientToServer.on('end', () => serverSideDuplex.push(null));

      ctx.tcpServer.handleConnection(serverSideDuplex, '10.0.0.5');

      const msgs: Array<Record<string, unknown>> = [];
      let buf = '';
      serverToClient.on('data', (chunk) => {
        buf += chunk.toString('utf8');
        const lines = buf.split('\n');
        buf = lines.pop() ?? '';
        for (const l of lines) {
          if (!l.trim()) continue;
          const parsed = JSON.parse(l) as Record<string, unknown>;
          msgs.push(parsed);
          if (parsed.eventType === 'deployment.awaiting_approval') {
            clientToServer.end();
            resolve(msgs);
          }
        }
      });
      serverToClient.on('error', reject);

      clientToServer.write(
        JSON.stringify({
          apiKeyId: token.id,
          timestamp: ts2,
          nonce: nonce2,
          signature: sig2,
          action: 'deploy',
          projectSlug: 'crm-web',
          imageRef: 'crm:v2',
          gitSha: 'sha222',
        }) + '\n',
      );
    });

    const acceptedFrame = tcpMessages.find((m) => m.type === 'accepted');
    expect(acceptedFrame).toBeDefined();
    const dep2Id = String(acceptedFrame!.deploymentId);
    expect(tcpMessages.some((m) => m.eventType === 'preprod.healthcheck')).toBe(true);
    expect(tcpMessages.some((m) => m.eventType === 'deployment.awaiting_approval')).toBe(true);

    // Approve & Promote v2 -> Green becomes Active Prod, Blue remains Warm Rollback
    const approve2 = await ctx.app.inject({
      method: 'POST',
      url: `/api/v1/deployments/${dep2Id}/approve`,
      headers: { cookie: adminCookie },
      payload: {},
    });
    expect(approve2.statusCode).toBe(200);
    expect(caddy.routes.get('dli_crm-web_prod')?.upstreamHost).toBe('dli-crm-web-green');

    // 3. Instant 1-Click Rollback -> Prod switches back atomically to Blue (v1)
    const rollbackRes = await ctx.app.inject({
      method: 'POST',
      url: `/api/v1/projects/${projectId}/rollback`,
      headers: { cookie: adminCookie },
      payload: { reason: 'Regression detected in prod' },
    });
    expect(rollbackRes.statusCode).toBe(200);
    expect(caddy.routes.get('dli_crm-web_prod')?.upstreamHost).toBe('dli-crm-web-blue');
    expect(ctx.engine.getDeployment(dep2Id)!.status).toBe('rolled_back');

    // Verify SSE event history replay contains all lifecycle stages
    const events = ctx.engine.getEventsSince(dep2Id, 0);
    const eventNames = events.map((e) => e.eventType);
    expect(eventNames).toContain('deployment.queued');
    expect(eventNames).toContain('preprod.healthcheck');
    expect(eventNames).toContain('deployment.awaiting_approval');
    expect(eventNames).toContain('prod.healthy');
    expect(eventNames).toContain('deployment.rolled_back');
  });

  it('rejects HTTP 200 responses that contain PHP/runtime Fatal errors during preprod health probing', async () => {
    const origFetch = globalThis.fetch;
    globalThis.fetch = (async () =>
      new Response(
        'Fatal error: Uncaught Error: Failed opening required \'/var/www/html/public/../vendor/autoload.php\'',
        { status: 200 },
      )) as typeof fetch;

    try {
      const probe = await defaultProbeRunner.probeHttp('http://preprod.local/up');
      expect(probe.ok).toBe(false);
      expect(probe.error).toContain('Runtime fatal error in HTTP 200 response');
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  it('builds image from project docker-compose build config before starting preprod', async () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'dli-build-'));
    const appDir = path.join(tmpRoot, 'my-compose-app');
    fs.mkdirSync(appDir);
    fs.writeFileSync(path.join(appDir, 'Dockerfile'), 'FROM nginx:alpine\nEXPOSE 80\n');
    fs.writeFileSync(
      path.join(appDir, 'docker-compose.yml'),
      `services:
  web:
    build:
      context: .
      dockerfile: Dockerfile
    ports:
      - "8085:80"
`,
    );

    const buildCalls: Array<{ tag: string; dockerfile: string }> = [];
    const mockDocker = createMockDocker() as unknown as Record<string, unknown>;
    mockDocker.buildImage = async (
      stream: NodeJS.ReadableStream,
      opts: { t: string; dockerfile: string },
    ) => {
      // Drain tar stream
      for await (const _chunk of stream) {
        // consumed
      }
      buildCalls.push({ tag: opts.t, dockerfile: opts.dockerfile });
      const s = new PassThrough();
      s.end(JSON.stringify({ stream: 'Step 1/2 : FROM nginx:alpine\n' }) + '\n');
      return s;
    };
    mockDocker.modem = {
      followProgress: (
        stream: NodeJS.ReadableStream,
        onFinished: (err: Error | null) => void,
        onProgress?: (ev: Record<string, unknown>) => void,
      ) => {
        stream.on('data', (chunk) => {
          for (const line of chunk.toString('utf8').split('\n')) {
            if (line.trim() && onProgress) onProgress(JSON.parse(line));
          }
        });
        stream.on('end', () => onFinished(null));
      },
    };

    const caddy = new MockCaddyClient();
    ctx = await buildApp({
      config: {
        nodeEnv: 'test',
        dbPath: ':memory:',
        projectsRoot: tmpRoot,
        bootstrapAdminEmail: 'admin@test.local',
        bootstrapAdminPassword: 'SuperStrongPassword!1',
        caddyAdminUrl: 'http://caddy:2019',
        preprodSoakSeconds: 0,
        tcpTriggerEnabled: false,
      },
      docker: mockDocker as unknown as Docker,
      caddy,
      probeRunner: {
        probeHttp: async () => ({ ok: true, status: 200, body: 'OK' }),
      },
      startBackgroundWorkers: false,
    });

    try {
      await ctx.discovery.syncProjects();
      const dep = await ctx.engine.triggerDeployment({
        projectSlug: 'my-compose-app',
        imageRef: 'my-compose-app:preprod',
        buildFromWorkspace: true,
        triggeredBy: 'user:admin@test.local',
        triggerChannel: 'ui',
      });

      await new Promise((r) => setTimeout(r, 200));

      expect(buildCalls).toEqual([{ tag: 'my-compose-app:preprod', dockerfile: 'Dockerfile' }]);
      const updated = ctx.engine.getDeployment(dep.id)!;
      expect(updated.status).toBe('awaiting_approval');
      const rawEvents = ctx.engine.getEventsSince(dep.id, 0);
      const events = rawEvents.map((e) => e.eventType);
      expect(events).toContain('preprod.building');
      const buildEvents = rawEvents.filter((e) => e.eventType === 'preprod.building');
      expect(buildEvents.every((e) => !('line' in (e.payload as Record<string, unknown>)))).toBe(true);
      expect(buildEvents.some((e) => (e.payload as Record<string, unknown>).status === 'succeeded')).toBe(true);
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it('builds on the server without calling docker.pull when buildFromWorkspace is omitted for workspace projects', async () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'dli-nobuildflag-'));
    const appDir = path.join(tmpRoot, 'local-app');
    fs.mkdirSync(appDir);
    fs.writeFileSync(path.join(appDir, 'Dockerfile'), 'FROM nginx:alpine\nEXPOSE 80\n');

    let pullCalled = false;
    const buildCalls: string[] = [];
    const mockDocker = createMockDocker() as unknown as Record<string, unknown>;
    mockDocker.pull = async () => {
      pullCalled = true;
      throw new Error('Should not pull from registry');
    };
    mockDocker.buildImage = async (stream: NodeJS.ReadableStream, opts: { t: string }) => {
      for await (const _chunk of stream) {
        // consumed
      }
      buildCalls.push(opts.t);
      const s = new PassThrough();
      s.end(JSON.stringify({ stream: 'Successfully built\n' }) + '\n');
      return s;
    };
    mockDocker.modem = {
      followProgress: (stream: NodeJS.ReadableStream, onFinished: (err: Error | null) => void) => {
        stream.on('data', () => {});
        stream.on('end', () => onFinished(null));
      },
    };

    const caddy = new MockCaddyClient();
    ctx = await buildApp({
      config: {
        nodeEnv: 'test',
        dbPath: ':memory:',
        projectsRoot: tmpRoot,
        bootstrapAdminEmail: 'admin@test.local',
        bootstrapAdminPassword: 'SuperStrongPassword!1',
        caddyAdminUrl: 'http://caddy:2019',
        preprodSoakSeconds: 0,
        tcpTriggerEnabled: false,
      },
      docker: mockDocker as unknown as Docker,
      caddy,
      probeRunner: { probeHttp: async () => ({ ok: true, status: 200, body: 'OK' }) },
      startBackgroundWorkers: false,
    });

    try {
      await ctx.discovery.syncProjects();
      const dep = await ctx.engine.triggerDeployment({
        projectSlug: 'local-app',
        imageRef: 'local-app:sha123',
        triggeredBy: 'ci:test',
        triggerChannel: 'https',
      });

      await new Promise((r) => setTimeout(r, 150));

      expect(pullCalled).toBe(false);
      expect(buildCalls).toEqual(['local-app:sha123']);
      expect(ctx.engine.getDeployment(dep.id)!.status).toBe('awaiting_approval');
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it('fails fast without pulling from registry when buildFromWorkspace=true and build context is missing', async () => {
    let pullCalled = false;
    const mockDocker = createMockDocker() as unknown as Record<string, unknown>;
    mockDocker.pull = async () => {
      pullCalled = true;
      throw new Error('Should not pull');
    };
    mockDocker.getImage = () => ({
      inspect: async () => {
        throw new Error('404 no such image');
      },
    });

    ctx = await buildApp({
      config: {
        nodeEnv: 'test',
        dbPath: ':memory:',
        projectsRoot: '/nonexistent-dli-projects-root',
        bootstrapAdminEmail: 'admin@test.local',
        bootstrapAdminPassword: 'SuperStrongPassword!1',
        caddyAdminUrl: 'http://caddy:2019',
        preprodSoakSeconds: 0,
        tcpTriggerEnabled: false,
      },
      docker: mockDocker as unknown as Docker,
      caddy: new MockCaddyClient(),
      probeRunner: { probeHttp: async () => ({ ok: true, status: 200, body: 'OK' }) },
      startBackgroundWorkers: false,
    });

    const loginRes = await ctx.app.inject({
      method: 'POST',
      url: '/api/v1/auth/login',
      payload: { email: 'admin@test.local', password: 'SuperStrongPassword!1' },
    });
    const adminCookie = extractCookie(loginRes.headers['set-cookie'], 'dli_access');

    await ctx.app.inject({
      method: 'POST',
      url: '/api/v1/projects',
      headers: { cookie: adminCookie },
      payload: {
        slug: 'missing-ctx',
        name: 'Missing Context App',
        prodPort: 8081,
        preprodPort: 9081,
      },
    });

    const dep = await ctx.engine.triggerDeployment({
      projectSlug: 'missing-ctx',
      imageRef: 'missing-ctx:v1',
      buildFromWorkspace: true,
      triggeredBy: 'user:admin@test.local',
      triggerChannel: 'ui',
    });

    await new Promise((r) => setTimeout(r, 150));

    expect(pullCalled).toBe(false);
    const updated = ctx.engine.getDeployment(dep.id)!;
    expect(updated.status).toBe('failed');
    expect(updated.error_message).toContain('Build context not found');
  });

  it('uses discovered local defaultImage instead of pulling when placeholder imageRef is passed for auto-docker project', async () => {
    let pullCalled = false;
    const createdConfigs: Array<{ Image?: string }> = [];
    const baseMock = createMockDocker(createdConfigs as Array<Record<string, unknown>>) as unknown as Record<
      string,
      unknown
    >;
    baseMock.listContainers = async () => [
      {
        Id: 'cccc333333333333',
        Names: ['/rag-pipe-web-1'],
        Image: 'rag-pipe-local:v1',
        ImageID: 'sha256:rag',
        State: 'running',
        Status: 'Up 10 minutes',
        Created: 1700000000,
        Ports: [{ PrivatePort: 8000, PublicPort: 8084, Type: 'tcp' }],
        Labels: { 'com.docker.compose.project': 'rag-pipe' },
        Mounts: [],
        NetworkSettings: { Networks: {} },
      },
    ];
    baseMock.getImage = (ref: string) => ({
      inspect: async () => {
        if (ref === 'rag-pipe-local:v1') return { Id: 'sha256:rag' };
        throw new Error(`404 no such image: ${ref}`);
      },
    });
    baseMock.pull = async () => {
      pullCalled = true;
      throw new Error('Should not pull when default local image exists');
    };

    ctx = await buildApp({
      config: {
        nodeEnv: 'test',
        dbPath: ':memory:',
        projectsRoot: '/nonexistent-dli-projects-root',
        bootstrapAdminEmail: 'admin@test.local',
        bootstrapAdminPassword: 'SuperStrongPassword!1',
        caddyAdminUrl: 'http://caddy:2019',
        preprodSoakSeconds: 0,
        tcpTriggerEnabled: false,
      },
      docker: baseMock as unknown as Docker,
      caddy: new MockCaddyClient(),
      probeRunner: { probeHttp: async () => ({ ok: true, status: 200, body: 'OK' }) },
      startBackgroundWorkers: false,
    });

    await ctx.discovery.syncProjects();
    const dep = await ctx.engine.triggerDeployment({
      projectSlug: 'rag-pipe',
      imageRef: 'rag-pipe:preprod',
      buildFromWorkspace: false,
      triggeredBy: 'user:admin@test.local',
      triggerChannel: 'ui',
    });

    await new Promise((r) => setTimeout(r, 150));

    expect(pullCalled).toBe(false);
    expect(createdConfigs[0]?.Image).toBe('rag-pipe-local:v1');
    expect(ctx.engine.getDeployment(dep.id)!.status).toBe('awaiting_approval');
  });

  it('builds from a custom buildContextPath directory for preprod testing and promotes to prod on approval', async () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'dli-custom-dir-'));
    const customDir = path.join(tmpRoot, 'custom-service-dir');
    fs.mkdirSync(customDir);
    fs.writeFileSync(path.join(customDir, 'Dockerfile'), 'FROM nginx:alpine\nEXPOSE 80\n');

    const buildCalls: Array<{ tag: string; contextDir?: unknown }> = [];
    const mockDocker = createMockDocker() as unknown as Record<string, unknown>;
    mockDocker.buildImage = async (stream: NodeJS.ReadableStream, opts: { t: string }) => {
      for await (const _chunk of stream) {
        // consumed
      }
      buildCalls.push({ tag: opts.t });
      const s = new PassThrough();
      s.end(JSON.stringify({ stream: 'Successfully built\n' }) + '\n');
      return s;
    };
    mockDocker.modem = {
      followProgress: (stream: NodeJS.ReadableStream, onFinished: (err: Error | null) => void) => {
        stream.on('data', () => {});
        stream.on('end', () => onFinished(null));
      },
    };

    const caddy = new MockCaddyClient();
    ctx = await buildApp({
      config: {
        nodeEnv: 'test',
        dbPath: ':memory:',
        projectsRoot: tmpRoot,
        bootstrapAdminEmail: 'admin@test.local',
        bootstrapAdminPassword: 'SuperStrongPassword!1',
        caddyAdminUrl: 'http://caddy:2019',
        preprodSoakSeconds: 0,
        tcpTriggerEnabled: false,
      },
      docker: mockDocker as unknown as Docker,
      caddy,
      probeRunner: { probeHttp: async () => ({ ok: true, status: 200, body: 'OK' }) },
      startBackgroundWorkers: false,
    });

    try {
      const loginRes = await ctx.app.inject({
        method: 'POST',
        url: '/api/v1/auth/login',
        payload: { email: 'admin@test.local', password: 'SuperStrongPassword!1' },
      });
      const adminCookie = extractCookie(loginRes.headers['set-cookie'], 'dli_access');

      await ctx.app.inject({
        method: 'POST',
        url: '/api/v1/projects',
        headers: { cookie: adminCookie },
        payload: {
          slug: 'manual-app',
          name: 'Manual App',
          prodPort: 8082,
          preprodPort: 9082,
        },
      });

      const trigRes = await ctx.app.inject({
        method: 'POST',
        url: '/api/v1/deployments',
        headers: { cookie: adminCookie },
        payload: {
          projectSlug: 'manual-app',
          imageRef: 'manual-app:preprod',
          buildContextPath: 'custom-service-dir',
          buildFromWorkspace: true,
        },
      });
      expect(trigRes.statusCode).toBe(202);
      const { deploymentId } = trigRes.json() as { deploymentId: string };

      await new Promise((r) => setTimeout(r, 150));

      expect(buildCalls).toEqual([{ tag: 'manual-app:preprod' }]);
      const depGet = await ctx.app.inject({
        method: 'GET',
        url: `/api/v1/deployments/${deploymentId}`,
        headers: { cookie: adminCookie },
      });
      expect(depGet.statusCode).toBe(200);
      const { deployment } = depGet.json() as { deployment: { status: string; buildContext: string } };
      expect(deployment.status).toBe('awaiting_approval');
      expect(deployment.buildContext).toBe('custom-service-dir');

      const buildEvent = ctx.engine
        .getEventsSince(deploymentId, 0)
        .find((e) => e.eventType === 'preprod.building');
      expect(buildEvent).toBeDefined();
      expect((buildEvent!.payload as Record<string, unknown>).contextDir).toBe(customDir);

      // Promote tested preprod build to prod
      const approveRes = await ctx.app.inject({
        method: 'POST',
        url: `/api/v1/deployments/${deploymentId}/approve`,
        headers: { cookie: adminCookie },
        payload: {},
      });
      expect(approveRes.statusCode).toBe(200);
      expect(caddy.routes.get('dli_manual-app_prod')?.upstreamHost).toBe('dli-manual-app-blue');
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it('fails fast with a clear error when custom buildContextPath does not exist', async () => {
    const mockDocker = createMockDocker() as unknown as Record<string, unknown>;
    let pullCalled = false;
    mockDocker.pull = async () => {
      pullCalled = true;
      throw new Error('Should not pull');
    };

    ctx = await buildApp({
      config: {
        nodeEnv: 'test',
        dbPath: ':memory:',
        projectsRoot: '/nonexistent-dli-projects-root',
        bootstrapAdminEmail: 'admin@test.local',
        bootstrapAdminPassword: 'SuperStrongPassword!1',
        caddyAdminUrl: 'http://caddy:2019',
        preprodSoakSeconds: 0,
        tcpTriggerEnabled: false,
      },
      docker: mockDocker as unknown as Docker,
      caddy: new MockCaddyClient(),
      probeRunner: { probeHttp: async () => ({ ok: true, status: 200, body: 'OK' }) },
      startBackgroundWorkers: false,
    });

    const loginRes = await ctx.app.inject({
      method: 'POST',
      url: '/api/v1/auth/login',
      payload: { email: 'admin@test.local', password: 'SuperStrongPassword!1' },
    });
    const adminCookie = extractCookie(loginRes.headers['set-cookie'], 'dli_access');

    await ctx.app.inject({
      method: 'POST',
      url: '/api/v1/projects',
      headers: { cookie: adminCookie },
      payload: {
        slug: 'bad-dir-app',
        name: 'Bad Dir App',
        prodPort: 8083,
        preprodPort: 9083,
      },
    });

    const dep = await ctx.engine.triggerDeployment({
      projectSlug: 'bad-dir-app',
      imageRef: 'bad-dir-app:v1',
      buildContextPath: '/does/not/exist/anywhere',
      buildFromWorkspace: true,
      triggeredBy: 'user:admin@test.local',
      triggerChannel: 'ui',
    });

    await new Promise((r) => setTimeout(r, 150));

    expect(pullCalled).toBe(false);
    const updated = ctx.engine.getDeployment(dep.id)!;
    expect(updated.status).toBe('failed');
    expect(updated.error_message).toContain("Build directory path '/does/not/exist/anywhere' was not found");
  });

  it('resolves docker-compose build.context/dockerfile and nested subdirectory Dockerfiles when root Dockerfile is absent', async () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'dli-nested-df-'));
    const composeProjDir = path.join(tmpRoot, 'RAG-Pipe');
    const apiDir = path.join(composeProjDir, 'api');
    fs.mkdirSync(apiDir, { recursive: true });
    fs.writeFileSync(path.join(apiDir, 'Dockerfile.api'), 'FROM python:3.12-slim\nEXPOSE 8000\n');
    fs.writeFileSync(
      path.join(composeProjDir, 'docker-compose.yml'),
      `services:
  api:
    build:
      context: ./api
      dockerfile: Dockerfile.api
    ports:
      - "8000:8000"
`,
    );

    const subdirOnlyDir = path.join(tmpRoot, 'subdir-only-app');
    const backendDir = path.join(subdirOnlyDir, 'backend');
    fs.mkdirSync(backendDir, { recursive: true });
    fs.writeFileSync(path.join(backendDir, 'Dockerfile'), 'FROM node:22-alpine\nEXPOSE 3000\n');

    const buildCalls: Array<{ tag: string; dockerfile: string }> = [];
    const mockDocker = createMockDocker() as unknown as Record<string, unknown>;
    mockDocker.buildImage = async (
      stream: NodeJS.ReadableStream,
      opts: { t: string; dockerfile: string },
    ) => {
      for await (const _chunk of stream) {
        // consumed
      }
      buildCalls.push({ tag: opts.t, dockerfile: opts.dockerfile });
      const s = new PassThrough();
      s.end(JSON.stringify({ stream: 'Successfully built\n' }) + '\n');
      return s;
    };
    mockDocker.modem = {
      followProgress: (stream: NodeJS.ReadableStream, onFinished: (err: Error | null) => void) => {
        stream.on('data', () => {});
        stream.on('end', () => onFinished(null));
      },
    };

    ctx = await buildApp({
      config: {
        nodeEnv: 'test',
        dbPath: ':memory:',
        projectsRoot: tmpRoot,
        bootstrapAdminEmail: 'admin@test.local',
        bootstrapAdminPassword: 'SuperStrongPassword!1',
        caddyAdminUrl: 'http://caddy:2019',
        preprodSoakSeconds: 0,
        tcpTriggerEnabled: false,
      },
      docker: mockDocker as unknown as Docker,
      caddy: new MockCaddyClient(),
      probeRunner: { probeHttp: async () => ({ ok: true, status: 200, body: 'OK' }) },
      startBackgroundWorkers: false,
    });

    try {
      const loginRes = await ctx.app.inject({
        method: 'POST',
        url: '/api/v1/auth/login',
        payload: { email: 'admin@test.local', password: 'SuperStrongPassword!1' },
      });
      const adminCookie = extractCookie(loginRes.headers['set-cookie'], 'dli_access');

      await ctx.app.inject({
        method: 'POST',
        url: '/api/v1/projects',
        headers: { cookie: adminCookie },
        payload: { slug: 'rag-compose', name: 'RAG Compose', prodPort: 8084, preprodPort: 9084 },
      });
      await ctx.app.inject({
        method: 'POST',
        url: '/api/v1/projects',
        headers: { cookie: adminCookie },
        payload: { slug: 'subdir-app', name: 'Subdir App', prodPort: 8085, preprodPort: 9085 },
      });

      const dep1 = await ctx.engine.triggerDeployment({
        projectSlug: 'rag-compose',
        imageRef: 'rag-compose:preprod',
        buildContextPath: '/projects/RAG-Pipe',
        buildFromWorkspace: true,
        triggeredBy: 'user:admin@test.local',
        triggerChannel: 'ui',
      });

      const dep2 = await ctx.engine.triggerDeployment({
        projectSlug: 'subdir-app',
        imageRef: 'subdir-app:preprod',
        buildContextPath: 'subdir-only-app',
        buildFromWorkspace: true,
        triggeredBy: 'user:admin@test.local',
        triggerChannel: 'ui',
      });

      await new Promise((r) => setTimeout(r, 200));

      expect(ctx.engine.getDeployment(dep1.id)!.status).toBe('awaiting_approval');
      expect(ctx.engine.getDeployment(dep2.id)!.status).toBe('awaiting_approval');
      expect(buildCalls).toEqual([
        { tag: 'rag-compose:preprod', dockerfile: 'Dockerfile.api' },
        { tag: 'subdir-app:preprod', dockerfile: 'Dockerfile' },
      ]);
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it('fetches unmounted host project path via Docker daemon when directory is outside PROJECTS_ROOT', async () => {
    const innerPack = tar.pack();
    innerPack.entry({ name: './docker-compose.yml' }, `services:
  api:
    build:
      context: ./api
      dockerfile: Dockerfile.api
    ports:
      - "8000:8000"
    env_file:
      - .env
`);
    innerPack.entry({ name: './.env' }, 'OPENAI_API_KEY=host-secret-123\n');
    innerPack.entry({ name: './api/Dockerfile.api' }, 'FROM python:3.12-slim\nEXPOSE 8000\n');
    innerPack.finalize();

    const innerChunks: Buffer[] = [];
    await new Promise<void>((resolve, reject) => {
      const gz = innerPack.pipe(zlib.createGzip());
      gz.on('data', (c: Buffer) => innerChunks.push(c));
      gz.on('end', resolve);
      gz.on('error', reject);
    });
    const innerTarGz = Buffer.concat(innerChunks);

    const buildCalls: Array<{ tag: string; dockerfile: string }> = [];
    const createdConfigs: Array<Record<string, unknown>> = [];
    const baseMock = createMockDocker(createdConfigs) as unknown as Record<string, unknown>;
    const origCreate = baseMock.createContainer as (opts: Record<string, unknown>) => Promise<Record<string, unknown>>;

    baseMock.listImages = async () => [{ RepoTags: ['caddy:2.9-alpine'] }];
    baseMock.createContainer = async (opts: Record<string, unknown>) => {
      const mounts = (opts.HostConfig as { Mounts?: Array<{ Source?: string }> } | undefined)?.Mounts;
      if (mounts && mounts[0]?.Source === '/home/ubuntu/RAG-pipe') {
        return {
          id: 'helper-ctx-1',
          start: async () => {},
          wait: async () => ({ StatusCode: 0 }),
          getArchive: async () => {
            const outerPack = tar.pack();
            outerPack.entry({ name: 'ctx.tar.gz', size: innerTarGz.length }, innerTarGz);
            outerPack.finalize();
            return outerPack;
          },
          remove: async () => {},
        };
      }
      if (mounts && mounts[0]?.Source === '/home/ubuntu/missing-dir') {
        throw new Error(
          'invalid mount config for type "bind": bind source path does not exist: /home/ubuntu/missing-dir',
        );
      }
      return origCreate(opts);
    };
    baseMock.buildImage = async (
      stream: NodeJS.ReadableStream,
      opts: { t: string; dockerfile: string },
    ) => {
      for await (const _chunk of stream) {
        // consumed
      }
      buildCalls.push({ tag: opts.t, dockerfile: opts.dockerfile });
      const s = new PassThrough();
      s.end(JSON.stringify({ stream: 'Successfully built\n' }) + '\n');
      return s;
    };
    baseMock.modem = {
      followProgress: (stream: NodeJS.ReadableStream, onFinished: (err: Error | null) => void) => {
        stream.on('data', () => {});
        stream.on('end', () => onFinished(null));
      },
    };

    const caddy = new MockCaddyClient();
    ctx = await buildApp({
      config: {
        nodeEnv: 'test',
        dbPath: ':memory:',
        projectsRoot: '/nonexistent-dli-projects-root',
        bootstrapAdminEmail: 'admin@test.local',
        bootstrapAdminPassword: 'SuperStrongPassword!1',
        caddyAdminUrl: 'http://caddy:2019',
        preprodSoakSeconds: 0,
        tcpTriggerEnabled: false,
      },
      docker: baseMock as unknown as Docker,
      caddy,
      probeRunner: { probeHttp: async () => ({ ok: true, status: 200, body: 'OK' }) },
      startBackgroundWorkers: false,
    });

    const loginRes = await ctx.app.inject({
      method: 'POST',
      url: '/api/v1/auth/login',
      payload: { email: 'admin@test.local', password: 'SuperStrongPassword!1' },
    });
    const adminCookie = extractCookie(loginRes.headers['set-cookie'], 'dli_access');

    await ctx.app.inject({
      method: 'POST',
      url: '/api/v1/projects',
      headers: { cookie: adminCookie },
      payload: { slug: 'rag-pipe', name: 'RAG Pipe', prodPort: 8086, preprodPort: 9086 },
    });

    // 1. Valid host directory outside PROJECTS_ROOT
    const depOk = await ctx.engine.triggerDeployment({
      projectSlug: 'rag-pipe',
      imageRef: 'rag-pipe:preprod',
      buildContextPath: '/home/ubuntu/RAG-pipe/',
      buildFromWorkspace: true,
      triggeredBy: 'user:admin@test.local',
      triggerChannel: 'ui',
    });

    await new Promise((r) => setTimeout(r, 200));

    expect(ctx.engine.getDeployment(depOk.id)!.status).toBe('awaiting_approval');
    expect(buildCalls).toEqual([{ tag: 'rag-pipe:preprod', dockerfile: 'Dockerfile.api' }]);
    const appCreate = createdConfigs.find((c) => c.name === 'dli-rag-pipe-blue');
    expect(appCreate).toBeDefined();
    expect(appCreate!.ExposedPorts).toEqual({ '8000/tcp': {} });
    expect(appCreate!.Env).toContain('OPENAI_API_KEY=host-secret-123');
    expect(caddy.routes.get('dli_rag-pipe_preprod')?.upstreamPort).toBe(8000);

    const approveRes = await ctx.app.inject({
      method: 'POST',
      url: `/api/v1/deployments/${depOk.id}/approve`,
      headers: { cookie: adminCookie },
      payload: {},
    });
    expect(approveRes.statusCode).toBe(200);
    expect(caddy.routes.get('dli_rag-pipe_prod')?.upstreamPort).toBe(8000);

    // 2. Nonexistent host directory still fails fast
    const depMissing = await ctx.engine.triggerDeployment({
      projectSlug: 'rag-pipe',
      imageRef: 'rag-pipe:preprod',
      buildContextPath: '/home/ubuntu/missing-dir',
      buildFromWorkspace: true,
      triggeredBy: 'user:admin@test.local',
      triggerChannel: 'ui',
    });

    await new Promise((r) => setTimeout(r, 150));

    const failedDep = ctx.engine.getDeployment(depMissing.id)!;
    expect(failedDep.status).toBe('failed');
    expect(failedDep.error_message).toContain("Build directory path '/home/ubuntu/missing-dir' was not found");
  });
});
