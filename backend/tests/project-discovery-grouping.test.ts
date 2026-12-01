import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type Docker from 'dockerode';
import { buildApp, type AppContext } from '../src/app.js';
import { extractProjectGroup } from '../src/docker/project-discovery.js';

function extractCookie(setCookie: string | string[] | undefined, name: string): string {
  const list = Array.isArray(setCookie) ? setCookie : setCookie ? [setCookie] : [];
  const found = list.find((c) => c.startsWith(`${name}=`));
  if (!found) throw new Error(`Cookie ${name} not found`);
  return found.split(';')[0];
}

describe('Auto Project Discovery & Initial Project Name Container Grouping', () => {
  let ctx: AppContext;
  let tmpRoot: string | undefined;

  afterEach(async () => {
    if (ctx) await ctx.shutdown();
    if (tmpRoot) fs.rmSync(tmpRoot, { recursive: true, force: true });
  });

  it('extracts initial project group names from compose labels and container prefixes', () => {
    expect(extractProjectGroup('/crm_web', {})).toBe('crm');
    expect(extractProjectGroup('/crm_mysql', {})).toBe('crm');
    expect(extractProjectGroup('/crm_phpmyadmin', {})).toBe('crm');
    expect(extractProjectGroup('/billing-api-1', {})).toBe('billing');
    expect(
      extractProjectGroup('/random_name', { 'com.docker.compose.project': 'analytics' }),
    ).toBe('analytics');
    expect(extractProjectGroup('/redis', {})).toBe('standalone');
  });

  it('auto-detects workspace & Docker projects with zero manual registration and groups containers', async () => {
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'dli-discovery-'));
    const crmDir = path.join(tmpRoot, 'CRM-B2B-B2C');
    fs.mkdirSync(crmDir);
    fs.writeFileSync(
      path.join(crmDir, 'Dockerfile'),
      'FROM php:8.4-apache\nEXPOSE 80\nCMD ["apache2-foreground"]\n',
    );
    fs.writeFileSync(
      path.join(crmDir, '.env.example'),
      'APP_PORT=8088\nAPP_ENV=production\n',
    );
    fs.writeFileSync(
      path.join(crmDir, 'docker-compose.yml'),
      `services:
  web:
    build: .
    container_name: crm_web
    ports:
      - "\${APP_PORT:-8000}:80"
    environment:
      APP_ENV: \${APP_ENV:-local}
`,
    );

    const mockDocker = {
      listContainers: async () => [
        {
          Id: '1111111111111111',
          Names: ['/crm_web'],
          Image: 'crm:latest',
          ImageID: 'sha256:1',
          State: 'running',
          Status: 'Up 2 hours',
          Created: 1700000000,
          Ports: [{ PrivatePort: 80, PublicPort: 8088, Type: 'tcp' }],
          Labels: {},
          Mounts: [],
          NetworkSettings: { Networks: {} },
        },
        {
          Id: '2222222222222222',
          Names: ['/crm_mysql'],
          Image: 'mysql:8.0',
          ImageID: 'sha256:2',
          State: 'running',
          Status: 'Up 2 hours',
          Created: 1700000000,
          Ports: [{ PrivatePort: 3306, PublicPort: 3306, Type: 'tcp' }],
          Labels: {},
          Mounts: [],
          NetworkSettings: { Networks: {} },
        },
        {
          Id: '3333333333333333',
          Names: ['/standalone_redis'],
          Image: 'redis:7-alpine',
          ImageID: 'sha256:3',
          State: 'exited',
          Status: 'Exited (0)',
          Created: 1700000000,
          Ports: [],
          Labels: { 'com.docker.compose.project': 'cache' },
          Mounts: [],
          NetworkSettings: { Networks: {} },
        },
        {
          Id: '4444444444444444',
          Names: ['/dli-crm-b2b-b2c-blue'],
          Image: 'crm-b2b-b2c-web:latest',
          ImageID: 'sha256:4',
          State: 'running',
          Status: 'Up 1 minute',
          Created: 1700000000,
          Ports: [{ PrivatePort: 80, Type: 'tcp' }],
          Labels: {
            'dli.managed': 'true',
            'dli.project': 'crm-b2b-b2c',
            'dli.slot': 'blue',
            'dli.env': 'preprod',
          },
          Mounts: [],
          NetworkSettings: { Networks: {} },
        },
      ],
    } as unknown as Docker;

    ctx = await buildApp({
      config: {
        nodeEnv: 'test',
        dbPath: ':memory:',
        projectsRoot: tmpRoot,
        bootstrapAdminEmail: 'admin@test.local',
        bootstrapAdminPassword: 'SuperStrongPassword!1',
        tcpTriggerEnabled: false,
      },
      docker: mockDocker,
      startBackgroundWorkers: false,
    });

    const loginRes = await ctx.app.inject({
      method: 'POST',
      url: '/api/v1/auth/login',
      payload: { email: 'admin@test.local', password: 'SuperStrongPassword!1' },
    });
    const cookie = extractCookie(loginRes.headers['set-cookie'], 'dli_access');

    // 1. Projects are auto-detected without any POST /api/v1/projects registration
    const projRes = await ctx.app.inject({
      method: 'GET',
      url: '/api/v1/projects',
      headers: { cookie },
    });
    expect(projRes.statusCode).toBe(200);
    const { projects } = projRes.json() as {
      projects: Array<{
        slug: string;
        prodPort: number;
        preprodPort: number;
        containerPort: number;
        autoDetected: boolean;
        detectedFiles: string[];
      }>;
    };

    const crmProj = projects.find((p) => p.slug === 'crm-b2b-b2c');
    expect(crmProj).toBeDefined();
    expect(crmProj!.autoDetected).toBe(true);
    expect(crmProj!.prodPort).toBe(8088);
    expect(crmProj!.containerPort).toBe(80);
    expect(crmProj!.detectedFiles).toContain('docker-compose.yml');
    expect(crmProj!.detectedFiles).toContain('Dockerfile');

    // Docker-only project 'cache' also auto-detected
    expect(projects.some((p) => p.slug === 'cache')).toBe(true);

    // 2. Containers are grouped by initial project name
    const contRes = await ctx.app.inject({
      method: 'GET',
      url: '/api/v1/containers',
      headers: { cookie },
    });
    expect(contRes.statusCode).toBe(200);
    const { containers, groups } = contRes.json() as {
      containers: Array<{
        names: string[];
        proxyRoutes?: Array<{ port: number; targetPort: number; env: string; url: string }>;
      }>;
      groups: Array<{ projectGroup: string; total: number; running: number }>;
    };

    const preprodContainer = containers.find((c) => c.names.includes('dli-crm-b2b-b2c-blue'));
    expect(preprodContainer).toBeDefined();
    expect(preprodContainer!.proxyRoutes).toEqual([
      {
        port: crmProj!.preprodPort,
        targetPort: 80,
        env: 'preprod',
        url: `http://localhost:${crmProj!.preprodPort}`,
      },
    ]);

    const crmGroup = groups.find((g) => g.projectGroup === 'crm');
    expect(crmGroup).toEqual(
      expect.objectContaining({
        projectGroup: 'crm',
        total: 2,
        running: 2,
      }),
    );

    const cacheGroup = groups.find((g) => g.projectGroup === 'cache');
    expect(cacheGroup).toEqual(
      expect.objectContaining({
        projectGroup: 'cache',
        total: 1,
        running: 0,
      }),
    );
  });

  it('maps host working_dir labels from running containers into projectsRoot', async () => {
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'dli-mapped-'));
    const repoDir = path.join(tmpRoot, 'host-app-dir');
    fs.mkdirSync(repoDir);
    fs.writeFileSync(path.join(repoDir, 'Dockerfile'), 'FROM node:22-alpine\nEXPOSE 3000\n');

    const mockDocker = {
      listContainers: async () => [
        {
          Id: '9999999999999999',
          Names: ['/hostapp_web_1'],
          Image: 'hostapp:latest',
          ImageID: 'sha256:9',
          State: 'running',
          Status: 'Up 1 hour',
          Created: 1700000000,
          Ports: [{ PrivatePort: 3000, PublicPort: 8089, Type: 'tcp' }],
          Labels: {
            'com.docker.compose.project': 'hostapp',
            'com.docker.compose.project.working_dir': '/some/host/only/path/host-app-dir',
          },
          Mounts: [],
          NetworkSettings: { Networks: {} },
        },
      ],
    } as unknown as Docker;

    ctx = await buildApp({
      config: {
        nodeEnv: 'test',
        dbPath: ':memory:',
        projectsRoot: tmpRoot,
        bootstrapAdminEmail: 'admin@test.local',
        bootstrapAdminPassword: 'SuperStrongPassword!1',
        tcpTriggerEnabled: false,
      },
      docker: mockDocker,
      startBackgroundWorkers: false,
    });

    await ctx.discovery.syncProjects();
    const row = ctx.db.prepare(`SELECT slug, build_context FROM projects WHERE slug = 'host-app-dir'`).get() as {
      slug: string;
      build_context: string | null;
    };
    expect(row).toBeDefined();
    expect(row.build_context).toBe(repoDir);
  });

  it('captures defaultImage from primary container for auto-docker projects without workspace context', async () => {
    const mockDocker = {
      listContainers: async () => [
        {
          Id: 'aaaa111111111111',
          Names: ['/rag-pipe_db_1'],
          Image: 'postgres:16-alpine',
          ImageID: 'sha256:db',
          State: 'running',
          Status: 'Up 1 hour',
          Created: 1700000000,
          Ports: [{ PrivatePort: 5432, Type: 'tcp' }],
          Labels: { 'com.docker.compose.project': 'rag-pipe' },
          Mounts: [],
          NetworkSettings: { Networks: {} },
        },
        {
          Id: 'dddd444444444444',
          Names: ['/rag-pipe-rag-worker-1'],
          Image: 'rag-pipe-rag-worker',
          ImageID: 'sha256:worker',
          State: 'running',
          Status: 'Up 1 hour',
          Created: 1700000000,
          Ports: [{ PrivatePort: 8000, Type: 'tcp' }],
          Labels: {
            'com.docker.compose.project': 'rag-pipe',
            'com.docker.compose.service': 'rag-worker',
          },
          Mounts: [],
          NetworkSettings: { Networks: {} },
        },
        {
          Id: 'bbbb222222222222',
          Names: ['/rag-pipe_api_1'],
          Image: 'rag-pipe-api:local',
          ImageID: 'sha256:api',
          State: 'running',
          Status: 'Up 1 hour',
          Created: 1700000000,
          Ports: [{ PrivatePort: 8000, PublicPort: 8087, Type: 'tcp' }],
          Labels: {
            'com.docker.compose.project': 'rag-pipe',
            'com.docker.compose.service': 'api',
            'com.docker.compose.project.working_dir': '/host-only/rag-pipe',
          },
          Mounts: [],
          NetworkSettings: { Networks: {} },
        },
      ],
    } as unknown as Docker;

    ctx = await buildApp({
      config: {
        nodeEnv: 'test',
        dbPath: ':memory:',
        projectsRoot: '/nonexistent-projects-root',
        bootstrapAdminEmail: 'admin@test.local',
        bootstrapAdminPassword: 'SuperStrongPassword!1',
        tcpTriggerEnabled: false,
      },
      docker: mockDocker,
      startBackgroundWorkers: false,
    });

    const loginRes = await ctx.app.inject({
      method: 'POST',
      url: '/api/v1/auth/login',
      payload: { email: 'admin@test.local', password: 'SuperStrongPassword!1' },
    });
    const cookie = extractCookie(loginRes.headers['set-cookie'], 'dli_access');

    const projRes = await ctx.app.inject({
      method: 'GET',
      url: '/api/v1/projects',
      headers: { cookie },
    });
    expect(projRes.statusCode).toBe(200);
    const { projects } = projRes.json() as {
      projects: Array<{ slug: string; defaultImage: string | null; buildContext: string | null }>;
    };
    const ragProj = projects.find((p) => p.slug === 'rag-pipe');
    expect(ragProj).toBeDefined();
    expect(ragProj!.buildContext).toBeNull();
    expect(ragProj!.defaultImage).toBe('rag-pipe-api:local');
  });
});
