import type { FastifyInstance } from 'fastify';
import type Docker from 'dockerode';
import { z } from 'zod';
import { checkDockerHealth } from '../docker/client.js';
import type { DockerResourcesService } from '../docker/resources.js';
import type { DbInstance } from '../db/schema.js';
import { writeAuditLog } from '../db/schema.js';
import type { createAuthGuards } from '../auth/rbac.js';

export function registerDockerRoutes(
  app: FastifyInstance,
  db: DbInstance,
  docker: Docker,
  resources: DockerResourcesService,
  guards: ReturnType<typeof createAuthGuards>,
) {
  app.get('/api/v1/system/health', { preHandler: [guards.requireUser()] }, async () => {
    const dockerHealth = await checkDockerHealth(docker);
    return {
      status: 'ok',
      docker: dockerHealth,
      timestamp: new Date().toISOString(),
    };
  });

  // Containers (flat + grouped by initial project name)
  app.get('/api/v1/containers', { preHandler: [guards.requireUser()] }, async () => {
    return resources.listGroupedContainers();
  });

  app.post(
    '/api/v1/containers/group/:group/:action',
    { preHandler: [guards.requireUser(['admin', 'operator'])] },
    async (request, reply) => {
      const { group, action } = request.params as { group: string; action: string };
      if (!['start', 'stop', 'restart'].includes(action)) {
        return reply.code(400).send({ error: 'Invalid group action' });
      }
      const { containers } = await resources.listGroupedContainers();
      const targets = containers.filter((c) => c.projectGroup === decodeURIComponent(group));
      await Promise.all(
        targets.map((c) =>
          resources.containerAction(c.id, action as 'start' | 'stop' | 'restart').catch(() => {}),
        ),
      );
      writeAuditLog(db, {
        actorType: 'user',
        actorId: request.authUser!.sub,
        actorLabel: request.authUser!.email,
        action: `container_group.${action}`,
        target: group,
        metadata: { count: targets.length },
        ip: request.ip,
      });
      return { ok: true, affected: targets.length };
    },
  );

  app.get('/api/v1/containers/:id/inspect', { preHandler: [guards.requireUser()] }, async (request) => {
    const { id } = request.params as { id: string };
    const inspect = await resources.inspectContainer(id);
    return { inspect };
  });

  app.get('/api/v1/containers/:id/stats', { preHandler: [guards.requireUser()] }, async (request) => {
    const { id } = request.params as { id: string };
    const stats = await resources.getContainerStats(id);
    return { stats };
  });

  app.post(
    '/api/v1/containers/:id/:action',
    { preHandler: [guards.requireUser(['admin', 'operator'])] },
    async (request, reply) => {
      const { id, action } = request.params as { id: string; action: string };
      if (!['start', 'stop', 'restart', 'remove'].includes(action)) {
        return reply.code(400).send({ error: 'Invalid container action' });
      }
      await resources.containerAction(id, action as 'start' | 'stop' | 'restart' | 'remove');
      writeAuditLog(db, {
        actorType: 'user',
        actorId: request.authUser!.sub,
        actorLabel: request.authUser!.email,
        action: `container.${action}`,
        target: id,
        ip: request.ip,
      });
      return { ok: true };
    },
  );

  // Images
  app.get('/api/v1/images', { preHandler: [guards.requireUser()] }, async () => {
    const images = await resources.listImages();
    return { images };
  });

  app.post(
    '/api/v1/images/pull',
    { preHandler: [guards.requireUser(['admin', 'operator'])] },
    async (request) => {
      const body = z.object({ imageRef: z.string().min(1) }).parse(request.body);
      await resources.pullImage(body.imageRef);
      writeAuditLog(db, {
        actorType: 'user',
        actorId: request.authUser!.sub,
        actorLabel: request.authUser!.email,
        action: 'image.pull',
        target: body.imageRef,
        ip: request.ip,
      });
      return { ok: true };
    },
  );

  app.post(
    '/api/v1/images/build',
    { preHandler: [guards.requireUser(['admin', 'operator'])] },
    async (request, reply) => {
      if (request.isMultipart()) {
        const parts = request.parts();
        let tag = '';
        let dockerfilePath = 'Dockerfile';
        let tarBuffer: Buffer | null = null;
        for await (const part of parts) {
          if (part.type === 'field') {
            if (part.fieldname === 'tag') tag = String(part.value);
            if (part.fieldname === 'dockerfilePath') dockerfilePath = String(part.value);
          } else if (part.type === 'file' && part.fieldname === 'context') {
            tarBuffer = await part.toBuffer();
          }
        }
        if (!tag || !tarBuffer) {
          return reply.code(400).send({ error: 'Multipart build requires tag and context (.tar) file' });
        }
        const job = resources.startBuildFromTarBuffer({ tag, tarBuffer, dockerfilePath });
        writeAuditLog(db, {
          actorType: 'user',
          actorId: request.authUser!.sub,
          actorLabel: request.authUser!.email,
          action: 'image.build',
          target: tag,
          metadata: { jobId: job.id, mode: 'tar' },
          ip: request.ip,
        });
        return reply.code(202).send({ job });
      }

      const body = z
        .object({
          tag: z.string().min(1),
          dockerfile: z.string().min(1),
          files: z.record(z.string()).optional(),
          buildArgs: z.record(z.string()).optional(),
        })
        .parse(request.body);

      const job = resources.startBuildFromDockerfile(body);
      writeAuditLog(db, {
        actorType: 'user',
        actorId: request.authUser!.sub,
        actorLabel: request.authUser!.email,
        action: 'image.build',
        target: body.tag,
        metadata: { jobId: job.id, mode: 'inline' },
        ip: request.ip,
      });
      return reply.code(202).send({ job });
    },
  );

  app.get('/api/v1/images/builds', { preHandler: [guards.requireUser()] }, async () => {
    return { builds: resources.listBuildJobs() };
  });

  app.get(
    '/api/v1/images/builds/:buildId/events',
    { preHandler: [guards.requireUser()] },
    async (request, reply) => {
      const { buildId } = request.params as { buildId: string };
      const job = resources.getBuildJob(buildId);
      if (!job) return reply.code(404).send({ error: 'Build job not found' });

      reply.raw.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache, no-transform',
        Connection: 'keep-alive',
        'X-Accel-Buffering': 'no',
      });

      if (job.status !== 'running') {
        reply.raw.write(
          `event: build.done\ndata: ${JSON.stringify({ status: job.status, message: job.message, error: job.error })}\n\n`,
        );
        reply.raw.end();
        return reply;
      }

      const handler = (ev: { type: string; status?: string; message?: string; error?: string }) => {
        if (ev.type === 'done') {
          reply.raw.write(
            `event: build.done\ndata: ${JSON.stringify({ status: ev.status, message: ev.message, error: ev.error })}\n\n`,
          );
          cleanup();
          reply.raw.end();
        }
      };

      const ping = setInterval(() => reply.raw.write(': ping\n\n'), 15000);
      const cleanup = () => {
        clearInterval(ping);
        resources.buildEvents.off(`build:${buildId}`, handler);
      };
      resources.buildEvents.on(`build:${buildId}`, handler);
      request.raw.on('close', cleanup);
      return reply;
    },
  );

  app.delete(
    '/api/v1/images/:id',
    { preHandler: [guards.requireUser(['admin', 'operator'])] },
    async (request) => {
      const { id } = request.params as { id: string };
      const query = request.query as { force?: string };
      await resources.removeImage(decodeURIComponent(id), query.force === 'true');
      return { ok: true };
    },
  );

  app.post(
    '/api/v1/images/prune',
    { preHandler: [guards.requireUser(['admin'])] },
    async () => {
      const result = await resources.pruneImages();
      return { result };
    },
  );

  // Volumes
  app.get('/api/v1/volumes', { preHandler: [guards.requireUser()] }, async () => {
    const volumes = await resources.listVolumes();
    return { volumes };
  });

  app.post(
    '/api/v1/volumes',
    { preHandler: [guards.requireUser(['admin', 'operator'])] },
    async (request, reply) => {
      const body = z
        .object({
          name: z.string().min(1),
          driver: z.string().default('local'),
          labels: z.record(z.string()).optional(),
        })
        .parse(request.body);
      const volume = await resources.createVolume(body.name, body.driver, body.labels);
      writeAuditLog(db, {
        actorType: 'user',
        actorId: request.authUser!.sub,
        actorLabel: request.authUser!.email,
        action: 'volume.create',
        target: body.name,
        ip: request.ip,
      });
      return reply.code(201).send({ volume });
    },
  );

  app.delete(
    '/api/v1/volumes/:name',
    { preHandler: [guards.requireUser(['admin', 'operator'])] },
    async (request) => {
      const { name } = request.params as { name: string };
      await resources.removeVolume(decodeURIComponent(name));
      return { ok: true };
    },
  );

  app.post(
    '/api/v1/volumes/prune',
    { preHandler: [guards.requireUser(['admin'])] },
    async () => {
      const result = await resources.pruneVolumes();
      return { result };
    },
  );
}
