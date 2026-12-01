import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import Fastify, { type FastifyInstance } from 'fastify';
import cookie from '@fastify/cookie';
import cors from '@fastify/cors';
import multipart from '@fastify/multipart';
import rateLimit from '@fastify/rate-limit';
import fastifyStatic from '@fastify/static';
import type Docker from 'dockerode';
import { ZodError } from 'zod';
import { loadConfig, type AppConfig } from './config.js';
import { initDatabase, type DbInstance } from './db/schema.js';
import { createAuthGuards, ensureBootstrapAdmin } from './auth/rbac.js';
import { createDockerClient } from './docker/client.js';
import { LogManager } from './docker/log-manager.js';
import { CrashWatcher } from './docker/crash-watcher.js';
import { DockerResourcesService } from './docker/resources.js';
import { ProjectDiscoveryService } from './docker/project-discovery.js';
import { HttpCaddyAdminClient, type CaddyAdminClient } from './deploy/caddy-admin.js';
import {
  DeploymentEngine,
  defaultProbeRunner,
  type ProbeRunner,
} from './deploy/deployment-engine.js';
import { TcpTriggerServer } from './tcp/trigger-server.js';
import { registerAuthRoutes } from './api/auth.js';
import { registerDockerRoutes } from './api/docker.js';
import { registerLogRoutes } from './api/logs.js';
import { registerProjectRoutes } from './api/projects.js';
import { registerDeploymentRoutes } from './api/deployments.js';

export interface AppContext {
  app: FastifyInstance;
  db: DbInstance;
  config: AppConfig;
  docker: Docker;
  logManager: LogManager;
  crashWatcher: CrashWatcher;
  resources: DockerResourcesService;
  discovery: ProjectDiscoveryService;
  engine: DeploymentEngine;
  tcpServer: TcpTriggerServer;
  shutdown: () => Promise<void>;
}

export async function buildApp(overrides?: {
  config?: Partial<AppConfig>;
  db?: DbInstance;
  docker?: Docker;
  caddy?: CaddyAdminClient;
  probeRunner?: ProbeRunner;
  startBackgroundWorkers?: boolean;
}): Promise<AppContext> {
  const baseConfig = loadConfig();
  const config: AppConfig = { ...baseConfig, ...overrides?.config };
  const db = overrides?.db ?? initDatabase(config.dbPath);
  await ensureBootstrapAdmin(db, config);

  const docker = overrides?.docker ?? createDockerClient(config);
  const caddy = overrides?.caddy ?? new HttpCaddyAdminClient(config.caddyAdminUrl);
  const logManager = new LogManager(db, docker, config);
  const crashWatcher = new CrashWatcher(db, docker, logManager);
  const resources = new DockerResourcesService(docker, db, config);
  const discovery = new ProjectDiscoveryService(db, docker, config);
  const engine = new DeploymentEngine(
    db,
    docker,
    caddy,
    logManager,
    crashWatcher,
    config,
    overrides?.probeRunner ?? defaultProbeRunner,
    discovery,
  );
  const tcpServer = new TcpTriggerServer(db, engine, config);

  const app = Fastify({
    logger: config.nodeEnv === 'test' ? false : { level: 'info' },
    trustProxy: true,
  });

  // Preserve exact raw JSON body for CI/CD HMAC-SHA256 verification
  app.addContentTypeParser('application/json', { parseAs: 'string' }, (req, body, done) => {
    const raw = typeof body === 'string' ? body : body.toString('utf8');
    req.rawBodyString = raw;
    if (!raw.trim()) {
      done(null, {});
      return;
    }
    try {
      done(null, JSON.parse(raw));
    } catch (err) {
      done(err as Error, undefined);
    }
  });

  await app.register(cookie);
  await app.register(cors, {
    origin: config.corsOrigin === '*' ? true : config.corsOrigin.split(',').map((s) => s.trim()),
    credentials: true,
  });
  await app.register(multipart, { limits: { fileSize: 200 * 1024 * 1024 } });
  await app.register(rateLimit, {
    max: 120,
    timeWindow: '1 minute',
  });

  app.setErrorHandler((err, _request, reply) => {
    if (err instanceof ZodError) {
      return reply.code(400).send({
        error: 'Validation error',
        details: err.issues,
      });
    }
    const statusCode = (err as { statusCode?: number }).statusCode || 500;
    return reply.code(statusCode).send({
      error: err instanceof Error ? err.message : 'Internal server error',
    });
  });

  app.get('/api/health', async () => ({ ok: true }));

  const guards = createAuthGuards(db, config);
  registerAuthRoutes(app, db, config, guards);
  registerDockerRoutes(app, db, docker, resources, guards);
  registerLogRoutes(app, logManager, crashWatcher, guards);
  registerProjectRoutes(app, db, discovery, guards);
  registerDeploymentRoutes(app, db, engine, config, guards);

  // Serve built frontend SPA when present
  const __dirname = path.dirname(fileURLToPath(import.meta.url));
  const frontendDist = path.resolve(__dirname, '../../frontend/dist');
  if (fs.existsSync(frontendDist)) {
    await app.register(fastifyStatic, {
      root: frontendDist,
      prefix: '/',
      wildcard: false,
    });
    app.setNotFoundHandler((request, reply) => {
      if (request.url.startsWith('/api/')) {
        return reply.code(404).send({ error: 'API route not found' });
      }
      return reply.sendFile('index.html');
    });
  }

  if (overrides?.startBackgroundWorkers !== false) {
    await discovery.syncProjects().catch(() => {});
    logManager.start();
    crashWatcher.start();
    await tcpServer.start();
  }

  const shutdown = async () => {
    logManager.stop();
    crashWatcher.stop();
    await tcpServer.stop();
    await app.close();
    db.close();
  };

  return {
    app,
    db,
    config,
    docker,
    logManager,
    crashWatcher,
    resources,
    discovery,
    engine,
    tcpServer,
    shutdown,
  };
}
