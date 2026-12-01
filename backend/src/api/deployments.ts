import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { AppConfig } from '../config.js';
import type { DbInstance } from '../db/schema.js';
import { decryptSecret } from '../auth/crypto.js';
import { verifyTotpCode } from '../auth/totp.js';
import type { createAuthGuards } from '../auth/rbac.js';
import type { DeploymentEngine, DeploymentEventMessage } from '../deploy/deployment-engine.js';

function mapDeploymentRow(r: Record<string, unknown>) {
  return {
    id: r.id,
    projectId: r.project_id,
    projectSlug: r.project_slug || undefined,
    projectName: r.project_name || undefined,
    imageRef: r.image_ref,
    gitSha: r.git_sha,
    triggeredBy: r.triggered_by,
    triggerChannel: r.trigger_channel,
    status: r.status,
    targetSlot: r.target_slot,
    buildContext: r.build_context || null,
    preprodContainerId: r.preprod_container_id,
    preprodContainerName: r.preprod_container_name,
    prodContainerId: r.prod_container_id,
    previousContainerId: r.previous_container_id,
    previewUrl: r.preview_url,
    healthSummary: r.health_summary_json ? JSON.parse(String(r.health_summary_json)) : null,
    testSummary: r.test_summary_json ? JSON.parse(String(r.test_summary_json)) : null,
    errorMessage: r.error_message,
    approvedBy: r.approved_by,
    approvedAt: r.approved_at,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  };
}

export function registerDeploymentRoutes(
  app: FastifyInstance,
  db: DbInstance,
  engine: DeploymentEngine,
  config: AppConfig,
  guards: ReturnType<typeof createAuthGuards>,
) {
  const triggerSchema = z.object({
    projectSlug: z.string().min(1),
    imageRef: z.string().min(1),
    gitSha: z.string().optional(),
    smokeCmd: z.string().optional(),
    buildFromWorkspace: z.boolean().optional(),
    buildContextPath: z.string().optional(),
    expectedContextChecksum: z.string().optional(),
    expectedConfigChecksum: z.string().optional(),
  });

  const verifyPathSchema = z.object({
    buildContextPath: z.string(),
    projectSlug: z.string().optional(),
  });

  app.post(
    '/api/v1/deployments/verify-path',
    { preHandler: [guards.requireUser(['admin', 'operator'])] },
    async (request, reply) => {
      const body = verifyPathSchema.parse(request.body);
      try {
        const verification = await engine.verifyBuildPath({
          buildContextPath: body.buildContextPath,
          projectSlug: body.projectSlug,
        });
        return { verification };
      } catch (err) {
        return reply.code(400).send({
          error: err instanceof Error ? err.message : 'Failed to verify build directory path',
        });
      }
    },
  );

  app.get('/api/v1/deployments', { preHandler: [guards.requireUser()] }, async (request) => {
    const q = request.query as { projectId?: string; status?: string; limit?: string };
    const limit = Math.min(Number(q.limit || 50), 200);
    const clauses: string[] = [];
    const args: unknown[] = [];

    if (q.projectId) {
      clauses.push('d.project_id = ?');
      args.push(q.projectId);
    }
    if (q.status) {
      clauses.push('d.status = ?');
      args.push(q.status);
    }
    const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
    args.push(limit);

    const rows = db
      .prepare(
        `SELECT d.*, p.slug as project_slug, p.name as project_name
         FROM deployments d
         JOIN projects p ON p.id = d.project_id
         ${where}
         ORDER BY d.created_at DESC
         LIMIT ?`,
      )
      .all(...args) as Array<Record<string, unknown>>;

    return { deployments: rows.map(mapDeploymentRow) };
  });

  app.get(
    '/api/v1/deployments/:id',
    {
      preHandler: [
        guards.requireUserOrCi({
          ciScope: 'deploy:read',
        }),
      ],
    },
    async (request, reply) => {
      const { id } = request.params as { id: string };
      const row = db
        .prepare(
          `SELECT d.*, p.slug as project_slug, p.name as project_name
           FROM deployments d JOIN projects p ON p.id = d.project_id
           WHERE d.id = ?`,
        )
        .get(id) as Record<string, unknown> | undefined;
      if (!row) return reply.code(404).send({ error: 'Deployment not found' });
      return { deployment: mapDeploymentRow(row) };
    },
  );

  // Authenticated CI/CD HTTPS or Dashboard UI Trigger
  app.post(
    '/api/v1/deployments',
    {
      preHandler: [
        guards.requireUserOrCi({
          userRoles: ['admin', 'operator'],
          ciScope: 'deploy:trigger',
          extractProjectSlug: (req) => {
            const b = req.body as { projectSlug?: string } | undefined;
            return b?.projectSlug;
          },
        }),
      ],
    },
    async (request, reply) => {
      const body = triggerSchema.parse(request.body);
      const triggeredBy = request.ciToken
        ? `ci:${request.ciToken.name}`
        : `user:${request.authUser!.email}`;
      const triggerChannel = request.ciToken ? 'https' : 'ui';

      let deployment;
      try {
        deployment = await engine.triggerDeployment({
          projectSlug: body.projectSlug,
          imageRef: body.imageRef,
          gitSha: body.gitSha,
          smokeCmd: body.smokeCmd,
          buildFromWorkspace: body.buildFromWorkspace,
          buildContextPath: body.buildContextPath,
          expectedContextChecksum: body.expectedContextChecksum,
          expectedConfigChecksum: body.expectedConfigChecksum,
          triggeredBy,
          triggerChannel,
          ip: request.ip,
        });
      } catch (err) {
        return reply.code(400).send({
          error: err instanceof Error ? err.message : 'Failed to trigger deployment',
        });
      }

      const sseUrl = `/api/v1/deployments/${deployment.id}/events`;

      // If CI/CD sends Accept: text/event-stream, stream SSE directly in response
      const accept = String(request.headers.accept || '');
      if (accept.includes('text/event-stream')) {
        reply.raw.writeHead(200, {
          'Content-Type': 'text/event-stream; charset=utf-8',
          'Cache-Control': 'no-cache, no-transform',
          Connection: 'keep-alive',
          'X-Accel-Buffering': 'no',
        });

        for (const ev of engine.getEventsSince(deployment.id, 0)) {
          reply.raw.write(
            `id: ${ev.id}\nevent: ${ev.eventType}\ndata: ${JSON.stringify(ev.payload)}\n\n`,
          );
        }

        const listener = (ev: DeploymentEventMessage) => {
          reply.raw.write(
            `id: ${ev.id}\nevent: ${ev.eventType}\ndata: ${JSON.stringify(ev.payload)}\n\n`,
          );
          if (['prod.healthy', 'deployment.failed', 'deployment.rejected'].includes(ev.eventType)) {
            cleanup();
            reply.raw.end();
          }
        };

        const ping = setInterval(() => reply.raw.write(': ping\n\n'), 15000);
        const cleanup = () => {
          clearInterval(ping);
          engine.off(`deployment:${deployment.id}`, listener);
        };
        engine.on(`deployment:${deployment.id}`, listener);
        request.raw.on('close', cleanup);
        return reply;
      }

      return reply.code(202).send({
        deploymentId: deployment.id,
        status: deployment.status,
        sseUrl,
        previewUrl: deployment.preview_url,
      });
    },
  );

  // Reconnectable SSE endpoint for deployment status (health, test, crash report, approval, prod)
  app.get(
    '/api/v1/deployments/:id/events',
    {
      preHandler: [
        guards.requireUserOrCi({
          ciScope: 'deploy:read',
        }),
      ],
    },
    async (request, reply) => {
      const { id } = request.params as { id: string };
      const dep = engine.getDeployment(id);
      if (!dep) return reply.code(404).send({ error: 'Deployment not found' });

      const lastEventHeader = request.headers['last-event-id'];
      const lastEventId = lastEventHeader ? Number(lastEventHeader) || 0 : 0;

      reply.raw.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache, no-transform',
        Connection: 'keep-alive',
        'X-Accel-Buffering': 'no',
      });

      const backlog = engine.getEventsSince(id, lastEventId);
      for (const ev of backlog) {
        reply.raw.write(
          `id: ${ev.id}\nevent: ${ev.eventType}\ndata: ${JSON.stringify(ev.payload)}\n\n`,
        );
      }

      const listener = (ev: DeploymentEventMessage) => {
        reply.raw.write(
          `id: ${ev.id}\nevent: ${ev.eventType}\ndata: ${JSON.stringify(ev.payload)}\n\n`,
        );
      };

      const ping = setInterval(() => reply.raw.write(': ping\n\n'), 15000);
      engine.on(`deployment:${id}`, listener);
      request.raw.on('close', () => {
        clearInterval(ping);
        engine.off(`deployment:${id}`, listener);
      });

      return reply;
    },
  );

  // Global dashboard SSE stream for all deployment updates
  app.get('/api/v1/deployments/events/all', { preHandler: [guards.requireUser()] }, async (request, reply) => {
    reply.raw.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    });

    const listener = (ev: DeploymentEventMessage) => {
      reply.raw.write(
        `id: ${ev.id}\nevent: deployment.update\ndata: ${JSON.stringify(ev)}\n\n`,
      );
    };

    const ping = setInterval(() => reply.raw.write(': ping\n\n'), 15000);
    engine.on('deployment:*', listener);
    request.raw.on('close', () => {
      clearInterval(ping);
      engine.off('deployment:*', listener);
    });
    return reply;
  });

  // Approve Preprod -> Promote to Production (zero-downtime)
  app.post(
    '/api/v1/deployments/:id/approve',
    { preHandler: [guards.requireUser(['admin', 'approver'])] },
    async (request, reply) => {
      const { id } = request.params as { id: string };
      const body = z.object({ totpCode: z.string().optional() }).parse(request.body || {});

      // Require step-up TOTP verification if the approver has 2FA enabled
      const userRow = db
        .prepare(`SELECT totp_enabled, totp_secret_enc FROM users WHERE id = ?`)
        .get(request.authUser!.sub) as
        | { totp_enabled: number; totp_secret_enc: string | null }
        | undefined;
      if (userRow?.totp_enabled && userRow.totp_secret_enc) {
        if (!body.totpCode) {
          return reply.code(403).send({ error: 'TOTP verification code required for production approval' });
        }
        const secret = decryptSecret(userRow.totp_secret_enc, config.encryptionKey);
        if (!verifyTotpCode(secret, body.totpCode)) {
          return reply.code(403).send({ error: 'Invalid TOTP verification code' });
        }
      }

      try {
        const updated = await engine.approveAndPromote({
          deploymentId: id,
          approvedBy: request.authUser!.email,
          ip: request.ip,
        });
        return { deployment: mapDeploymentRow(updated as unknown as Record<string, unknown>) };
      } catch (err) {
        return reply.code(400).send({
          error: err instanceof Error ? err.message : 'Approval failed',
        });
      }
    },
  );

  // Reject Preprod deployment
  app.post(
    '/api/v1/deployments/:id/reject',
    { preHandler: [guards.requireUser(['admin', 'approver'])] },
    async (request, reply) => {
      const { id } = request.params as { id: string };
      const body = z.object({ reason: z.string().optional() }).parse(request.body || {});
      try {
        const updated = await engine.rejectDeployment({
          deploymentId: id,
          rejectedBy: request.authUser!.email,
          reason: body.reason,
          ip: request.ip,
        });
        return { deployment: mapDeploymentRow(updated as unknown as Record<string, unknown>) };
      } catch (err) {
        return reply.code(400).send({
          error: err instanceof Error ? err.message : 'Reject failed',
        });
      }
    },
  );

  // Instant 1-Click Rollback / Reversal
  app.post(
    '/api/v1/projects/:id/rollback',
    { preHandler: [guards.requireUser(['admin', 'approver'])] },
    async (request, reply) => {
      const { id } = request.params as { id: string };
      const body = z.object({ reason: z.string().optional() }).parse(request.body || {});
      try {
        const res = await engine.rollbackProject({
          projectId: id,
          triggeredBy: request.authUser!.email,
          reason: body.reason,
          ip: request.ip,
        });
        return res;
      } catch (err) {
        return reply.code(400).send({
          error: err instanceof Error ? err.message : 'Rollback failed',
        });
      }
    },
  );
}
