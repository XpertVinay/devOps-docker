import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import zlib from 'node:zlib';
import tar from 'tar-stream';
import { afterEach, describe, expect, it } from 'vitest';
import type Docker from 'dockerode';
import { buildApp, type AppContext } from '../src/app.js';

function extractCookie(setCookie: string | string[] | undefined, name: string): string {
  const list = Array.isArray(setCookie) ? setCookie : setCookie ? [setCookie] : [];
  const found = list.find((c) => c.startsWith(`${name}=`));
  if (!found) throw new Error(`Cookie ${name} not found`);
  return found.split(';')[0];
}

function createSimpleMockDocker(): Docker {
  const containers = new Map<string, { id: string; name: string; running: boolean }>();
  return {
    listNetworks: async () => [{ Name: 'apps_proxy_net' }],
    createNetwork: async () => ({}),
    listImages: async () => [{ RepoTags: ['caddy:2.9-alpine'] }],
    getImage: () => ({ inspect: async () => ({ Id: 'sha256:mockimg' }) }),
    buildImage: async (stream: NodeJS.ReadableStream) => {
      for await (const _chunk of stream) {
        // consume tar stream
      }
      const s = new PassThrough();
      s.end(JSON.stringify({ stream: 'Successfully built\n' }) + '\n');
      return s;
    },
    modem: {
      followProgress: (stream: NodeJS.ReadableStream, onFinished: (err: Error | null) => void) => {
        stream.on('data', () => {});
        stream.on('end', () => onFinished(null));
      },
    },
    createContainer: async (opts: {
      name?: string;
      HostConfig?: { Mounts?: Array<{ Source?: string }> };
    }) => {
      const mountSrc = opts.HostConfig?.Mounts?.[0]?.Source;
      if (mountSrc && !fs.existsSync(mountSrc)) {
        throw new Error(
          `invalid mount config for type "bind": bind source path does not exist: ${mountSrc}`,
        );
      }
      const id = `cid_${Math.random().toString(16).slice(2, 10)}`;
      const name = opts.name || id;
      containers.set(id, { id, name, running: false });
      return {
        id,
        start: async () => {
          containers.get(id)!.running = true;
        },
        wait: async () => ({ StatusCode: 0 }),
        logs: async () => Buffer.from('ok\n'),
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
          if (!found) throw new Error('404 not found');
          return {
            Id: found.id,
            Name: `/${found.name}`,
            Config: { Image: 'app:preprod', Tty: true },
            State: { Running: found.running, Status: found.running ? 'running' : 'exited', ExitCode: 0 },
          };
        },
        logs: async () => {
          const s = new PassThrough();
          setTimeout(() => s.end(), 5);
          return s;
        },
        remove: async () => {
          if (found) containers.delete(found.id);
        },
      };
    },
  } as unknown as Docker;
}

describe('Build Directory Path Verification & SHA-256 Checksums', () => {
  let ctx: AppContext;

  afterEach(async () => {
    if (ctx) await ctx.shutdown();
  });

  it('verifies required files, computes deterministic checksums, and enforces checksum drift guard', async () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'dli-verify-'));
    const appDir = path.join(tmpRoot, 'my-python-api');
    fs.mkdirSync(path.join(appDir, 'app'), { recursive: true });
    fs.mkdirSync(path.join(appDir, 'ignored_dir'), { recursive: true });

    fs.writeFileSync(
      path.join(appDir, 'Dockerfile'),
      'FROM python:3.12-slim\nWORKDIR /app\nCOPY requirements.txt .\nCOPY app ./app\nEXPOSE 8000\nCMD ["uvicorn", "app.main:app"]\n',
    );
    fs.writeFileSync(
      path.join(appDir, 'docker-compose.yml'),
      `services:
  api:
    build:
      context: .
      dockerfile: Dockerfile
    ports:
      - "8000:8000"
    env_file:
      - .env
`,
    );
    fs.writeFileSync(path.join(appDir, '.env'), 'APP_ENV=production\n');
    fs.writeFileSync(path.join(appDir, '.dockerignore'), 'ignored_dir\n');
    fs.writeFileSync(path.join(appDir, 'requirements.txt'), 'fastapi==0.115.0\n');
    fs.writeFileSync(path.join(appDir, 'app', 'main.py'), 'app = object()\n');
    fs.writeFileSync(path.join(appDir, 'ignored_dir', 'cache.bin'), 'ignore-me\n');

    try {
      ctx = await buildApp({
        config: {
          nodeEnv: 'test',
          dbPath: ':memory:',
          projectsRoot: tmpRoot,
          bootstrapAdminEmail: 'admin@test.local',
          bootstrapAdminPassword: 'SuperStrongPassword!1',
          preprodSoakSeconds: 0,
          tcpTriggerEnabled: false,
        },
        docker: createSimpleMockDocker(),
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
        payload: { slug: 'my-python-api', name: 'My Python API', prodPort: 8081, preprodPort: 9081 },
      });

      // 1. Initial verification passes cleanly
      const verifyRes1 = await ctx.app.inject({
        method: 'POST',
        url: '/api/v1/deployments/verify-path',
        headers: { cookie: adminCookie },
        payload: { buildContextPath: appDir, projectSlug: 'my-python-api' },
      });
      expect(verifyRes1.statusCode).toBe(200);
      const v1 = verifyRes1.json().verification;
      expect(v1.valid).toBe(true);
      expect(v1.status).toBe('valid');
      expect(v1.resolutionMode).toBe('direct');
      expect(v1.resolvedTarget.dockerfile).toBe('Dockerfile');
      expect(v1.resolvedTarget.composeFile).toBe('docker-compose.yml');
      expect(v1.resolvedTarget.composeService).toBe('api');
      expect(v1.resolvedTarget.containerPort).toBe(8000);
      expect(v1.checksums.contextChecksum).toMatch(/^[a-f0-9]{64}$/);
      expect(v1.checksums.configChecksum).toMatch(/^[a-f0-9]{64}$/);
      expect(v1.checksums.ignoredCount).toBe(1);
      expect(v1.checksums.files.map((f: { path: string }) => f.path)).toEqual(
        expect.arrayContaining(['docker-compose.yml', '.dockerignore', '.env', 'Dockerfile']),
      );
      expect(v1.checks.find((c: { id: string }) => c.id === 'dockerfile-copy-sources')?.status).toBe('pass');

      // 2. Modifying an ignored file keeps contextChecksum identical
      fs.writeFileSync(path.join(appDir, 'ignored_dir', 'cache.bin'), 'changed-ignored-content\n');
      const verifyResIgnored = await ctx.app.inject({
        method: 'POST',
        url: '/api/v1/deployments/verify-path',
        headers: { cookie: adminCookie },
        payload: { buildContextPath: appDir, projectSlug: 'my-python-api' },
      });
      expect(verifyResIgnored.json().verification.checksums.contextChecksum).toBe(
        v1.checksums.contextChecksum,
      );

      // 3. Modifying an included app source file changes contextChecksum but not configChecksum
      fs.writeFileSync(path.join(appDir, 'app', 'main.py'), 'app = "updated"\n');
      const verifyResCode = await ctx.app.inject({
        method: 'POST',
        url: '/api/v1/deployments/verify-path',
        headers: { cookie: adminCookie },
        payload: { buildContextPath: appDir, projectSlug: 'my-python-api' },
      });
      const vCode = verifyResCode.json().verification;
      expect(vCode.checksums.contextChecksum).not.toBe(v1.checksums.contextChecksum);
      expect(vCode.checksums.configChecksum).toBe(v1.checksums.configChecksum);

      // 4. Stale expectedContextChecksum aborts deployment before docker.buildImage
      const staleDeployRes = await ctx.app.inject({
        method: 'POST',
        url: '/api/v1/deployments',
        headers: { cookie: adminCookie },
        payload: {
          projectSlug: 'my-python-api',
          imageRef: 'my-python-api:preprod',
          buildContextPath: appDir,
          buildFromWorkspace: true,
          expectedContextChecksum: v1.checksums.contextChecksum,
        },
      });
      expect(staleDeployRes.statusCode).toBe(202);
      const staleId = staleDeployRes.json().deploymentId;
      await new Promise((r) => setTimeout(r, 120));
      const staleDep = ctx.engine.getDeployment(staleId)!;
      expect(staleDep.status).toBe('failed');
      expect(staleDep.error_message).toContain('Build context checksum mismatch');

      // 5. Current expectedContextChecksum succeeds and emits checksums in preprod.building event
      const okDeployRes = await ctx.app.inject({
        method: 'POST',
        url: '/api/v1/deployments',
        headers: { cookie: adminCookie },
        payload: {
          projectSlug: 'my-python-api',
          imageRef: 'my-python-api:preprod',
          buildContextPath: appDir,
          buildFromWorkspace: true,
          expectedContextChecksum: vCode.checksums.contextChecksum,
          expectedConfigChecksum: vCode.checksums.configChecksum,
        },
      });
      expect(okDeployRes.statusCode).toBe(202);
      const okId = okDeployRes.json().deploymentId;
      await new Promise((r) => setTimeout(r, 150));
      expect(ctx.engine.getDeployment(okId)!.status).toBe('awaiting_approval');
      const buildEvent = ctx.engine
        .getEventsSince(okId, 0)
        .find((e) => e.eventType === 'preprod.building');
      expect(buildEvent?.payload.contextChecksum).toBe(vCode.checksums.contextChecksum);
      expect(buildEvent?.payload.configChecksum).toBe(vCode.checksums.configChecksum);
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it('detects missing COPY sources, missing env_file, compose ambiguities, and companion DB warnings', async () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'dli-verify-ambig-'));
    const appDir = path.join(tmpRoot, 'rag-app');
    fs.mkdirSync(appDir, { recursive: true });

    fs.writeFileSync(
      path.join(appDir, 'Dockerfile'),
      'FROM python:3.12-slim\nCOPY missing_req.txt .\nCOPY secret.txt .\n',
    );
    fs.writeFileSync(path.join(appDir, 'Dockerfile.prod'), 'FROM python:3.12-slim\n');
    fs.writeFileSync(path.join(appDir, '.dockerignore'), 'secret.txt\n');
    fs.writeFileSync(path.join(appDir, 'secret.txt'), 'ignored-secret\n');
    fs.writeFileSync(
      path.join(appDir, 'docker-compose.yml'),
      `services:
  api:
    build: .
    depends_on:
      - postgres
    env_file:
      - .env.missing
    environment:
      DATABASE_URL: postgresql+asyncpg://postgres:postgres@localhost:5432/rag
      API_KEY: \${MISSING_API_KEY}
  worker:
    build: .
  postgres:
    image: postgres:16
`,
    );

    try {
      ctx = await buildApp({
        config: {
          nodeEnv: 'test',
          dbPath: ':memory:',
          projectsRoot: tmpRoot,
          bootstrapAdminEmail: 'admin@test.local',
          bootstrapAdminPassword: 'SuperStrongPassword!1',
          tcpTriggerEnabled: false,
        },
        docker: createSimpleMockDocker(),
        startBackgroundWorkers: false,
      });

      const loginRes = await ctx.app.inject({
        method: 'POST',
        url: '/api/v1/auth/login',
        payload: { email: 'admin@test.local', password: 'SuperStrongPassword!1' },
      });
      const adminCookie = extractCookie(loginRes.headers['set-cookie'], 'dli_access');

      const verifyRes = await ctx.app.inject({
        method: 'POST',
        url: '/api/v1/deployments/verify-path',
        headers: { cookie: adminCookie },
        payload: { buildContextPath: appDir },
      });
      expect(verifyRes.statusCode).toBe(200);
      const v = verifyRes.json().verification;
      expect(v.valid).toBe(false);
      expect(v.status).toBe('invalid');

      const byId = new Map<string, { status: string; detail: string }>(
        v.checks.map((c: { id: string; status: string; detail: string }) => [c.id, c]),
      );
      expect(byId.get('dockerfile-ambiguity')?.status).toBe('warn');
      expect(byId.get('dockerfile-copy-sources')?.status).toBe('fail');
      expect(byId.get('dockerfile-copy-sources')?.detail).toContain('missing_req.txt');
      expect(byId.get('compose-service-ambiguity')?.status).toBe('warn');
      expect(byId.get('compose-env-files')?.status).toBe('fail');
      expect(byId.get('compose-env-interpolation')?.status).toBe('warn');
      expect(byId.get('compose-env-interpolation')?.detail).toContain('MISSING_API_KEY');
      expect(byId.get('compose-companion-services')?.status).toBe('warn');
      expect(byId.get('runtime-loopback-url')?.status).toBe('warn');

      // Missing path check
      const missingRes = await ctx.app.inject({
        method: 'POST',
        url: '/api/v1/deployments/verify-path',
        headers: { cookie: adminCookie },
        payload: { buildContextPath: path.join(tmpRoot, 'does-not-exist') },
      });
      expect(missingRes.statusCode).toBe(200);
      expect(missingRes.json().verification.valid).toBe(false);
      expect(missingRes.json().verification.resolutionMode).toBe('not_found');
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it('verifies unmounted host path via Docker bind mount and normalizes host contextDir', async () => {
    const innerPack = tar.pack();
    innerPack.entry({ name: './Dockerfile' }, 'FROM node:22-alpine\nEXPOSE 3000\n');
    innerPack.finalize();

    const innerChunks: Buffer[] = [];
    await new Promise<void>((resolve, reject) => {
      const gz = innerPack.pipe(zlib.createGzip());
      gz.on('data', (c: Buffer) => innerChunks.push(c));
      gz.on('end', resolve);
      gz.on('error', reject);
    });
    const innerTarGz = Buffer.concat(innerChunks);

    const mockDocker = createSimpleMockDocker() as unknown as Record<string, unknown>;
    mockDocker.createContainer = async (opts: Record<string, unknown>) => {
      const mounts = (opts.HostConfig as { Mounts?: Array<{ Source?: string }> } | undefined)?.Mounts;
      if (mounts?.[0]?.Source === '/Users/dev/external-app') {
        return {
          id: 'helper-verify-1',
          start: async () => {},
          wait: async () => ({ StatusCode: 0 }),
          getArchive: async () => {
            const outer = tar.pack();
            outer.entry({ name: 'ctx.tar.gz', size: innerTarGz.length }, innerTarGz);
            outer.finalize();
            return outer;
          },
          remove: async () => {},
        };
      }
      throw new Error('unexpected mount');
    };

    ctx = await buildApp({
      config: {
        nodeEnv: 'test',
        dbPath: ':memory:',
        projectsRoot: '/nonexistent-projects-root',
        bootstrapAdminEmail: 'admin@test.local',
        bootstrapAdminPassword: 'SuperStrongPassword!1',
        tcpTriggerEnabled: false,
      },
      docker: mockDocker as unknown as Docker,
      startBackgroundWorkers: false,
    });

    const loginRes = await ctx.app.inject({
      method: 'POST',
      url: '/api/v1/auth/login',
      payload: { email: 'admin@test.local', password: 'SuperStrongPassword!1' },
    });
    const adminCookie = extractCookie(loginRes.headers['set-cookie'], 'dli_access');

    const res = await ctx.app.inject({
      method: 'POST',
      url: '/api/v1/deployments/verify-path',
      headers: { cookie: adminCookie },
      payload: { buildContextPath: '/Users/dev/external-app' },
    });
    expect(res.statusCode).toBe(200);
    const v = res.json().verification;
    expect(v.valid).toBe(true);
    expect(v.resolutionMode).toBe('docker_host_mount');
    expect(v.resolvedTarget.contextDir).toBe('/Users/dev/external-app');
    expect(v.checksums.contextChecksum).toMatch(/^[a-f0-9]{64}$/);
  });
});
