import crypto from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { DbInstance } from '../db/schema.js';
import { writeAuditLog } from '../db/schema.js';
import type { createAuthGuards } from '../auth/rbac.js';
import type { ProjectDiscoveryService } from '../docker/project-discovery.js';

function mapProjectRow(p: Record<string, unknown>) {
  return {
    id: p.id,
    slug: p.slug,
    name: p.name,
    prodDomain: p.prod_domain,
    preprodDomain: p.preprod_domain,
    prodPort: p.prod_port,
    preprodPort: p.preprod_port,
    containerPort: p.container_port,
    healthcheckPath: p.healthcheck_path,
    smokeCmd: p.smoke_cmd,
    env: JSON.parse(String(p.env_json || '{}')),
    volumes: JSON.parse(String(p.volumes_json || '[]')),
    networkName: p.network_name,
    activeSlot: p.active_slot,
    warmSlot: p.warm_slot,
    activeDeploymentId: p.active_deployment_id,
    warmDeploymentId: p.warm_deployment_id,
    source: p.source || 'manual',
    configPath: p.config_path || null,
    detectedFiles: JSON.parse(String(p.detected_files_json || '[]')),
    autoDetected: Boolean(p.auto_detected),
    buildContext: p.build_context || null,
    buildDockerfile: p.build_dockerfile || null,
    defaultImage: p.default_image || null,
    createdAt: p.created_at,
  };
}

export function registerProjectRoutes(
  app: FastifyInstance,
  db: DbInstance,
  discovery: ProjectDiscoveryService,
  guards: ReturnType<typeof createAuthGuards>,
) {
  app.get('/api/v1/projects', { preHandler: [guards.requireUser()] }, async () => {
    await discovery.syncProjects();
    const rows = db.prepare(`SELECT * FROM projects ORDER BY auto_detected DESC, created_at DESC`).all() as Array<
      Record<string, unknown>
    >;
    return {
      projects: rows.map(mapProjectRow),
    };
  });

  app.post('/api/v1/projects/discover', { preHandler: [guards.requireUser()] }, async () => {
    await discovery.syncProjects();
    const rows = db.prepare(`SELECT * FROM projects ORDER BY auto_detected DESC, created_at DESC`).all() as Array<
      Record<string, unknown>
    >;
    return {
      projects: rows.map(mapProjectRow),
    };
  });

  app.post(
    '/api/v1/projects',
    { preHandler: [guards.requireUser(['admin', 'operator'])] },
    async (request, reply) => {
      const body = z
        .object({
          slug: z.string().regex(/^[a-z0-9-]+$/),
          name: z.string().min(2),
          prodDomain: z.string().optional().nullable(),
          preprodDomain: z.string().optional().nullable(),
          prodPort: z.number().int().min(1024).max(65535),
          preprodPort: z.number().int().min(1024).max(65535),
          containerPort: z.number().int().min(1).max(65535).default(80),
          healthcheckPath: z.string().default('/'),
          smokeCmd: z.string().optional().nullable(),
          env: z.record(z.string()).default({}),
          volumes: z.array(z.string()).default([]),
          networkName: z.string().default('apps_proxy_net'),
          buildContext: z.string().optional().nullable(),
          buildDockerfile: z.string().optional().nullable(),
          buildArgs: z.record(z.string()).default({}),
        })
        .parse(request.body);

      const existing = db.prepare(`SELECT id FROM projects WHERE slug = ?`).get(body.slug);
      if (existing) {
        return reply.code(409).send({ error: `Project '${body.slug}' already exists` });
      }

      const id = crypto.randomUUID();
      db.prepare(
        `INSERT INTO projects
         (id, slug, name, prod_domain, preprod_domain, prod_port, preprod_port, container_port, healthcheck_path, smoke_cmd, env_json, volumes_json, network_name, build_context, build_dockerfile, build_args_json)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        id,
        body.slug,
        body.name,
        body.prodDomain || null,
        body.preprodDomain || null,
        body.prodPort,
        body.preprodPort,
        body.containerPort,
        body.healthcheckPath,
        body.smokeCmd || null,
        JSON.stringify(body.env),
        JSON.stringify(body.volumes),
        body.networkName,
        body.buildContext || null,
        body.buildDockerfile || null,
        JSON.stringify(body.buildArgs),
      );

      writeAuditLog(db, {
        actorType: 'user',
        actorId: request.authUser!.sub,
        actorLabel: request.authUser!.email,
        action: 'project.created',
        target: body.slug,
        ip: request.ip,
      });

      return reply.code(201).send({ id, slug: body.slug });
    },
  );

  app.delete(
    '/api/v1/projects/:id',
    { preHandler: [guards.requireUser(['admin'])] },
    async (request) => {
      const { id } = request.params as { id: string };
      db.prepare(`DELETE FROM projects WHERE id = ?`).run(id);
      return { ok: true };
    },
  );
}
