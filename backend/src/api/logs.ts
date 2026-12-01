import type { FastifyInstance } from 'fastify';
import type { LogEntry, LogManager } from '../docker/log-manager.js';
import type { CrashWatcher } from '../docker/crash-watcher.js';
import type { createAuthGuards } from '../auth/rbac.js';

export function registerLogRoutes(
  app: FastifyInstance,
  logManager: LogManager,
  crashWatcher: CrashWatcher,
  guards: ReturnType<typeof createAuthGuards>,
) {
  app.get(
    '/api/v1/logs/search',
    {
      preHandler: [
        guards.requireUserOrCi({
          ciScope: 'logs:read',
        }),
      ],
    },
    async (request) => {
      const q = request.query as {
        containers?: string;
        stream?: 'stdout' | 'stderr' | 'system';
        level?: 'info' | 'warn' | 'error';
        q?: string;
        limit?: string;
        beforeId?: string;
      };

      const containerIds = q.containers
        ? q.containers
            .split(',')
            .map((s) => s.trim())
            .filter(Boolean)
        : undefined;

      const logs = logManager.queryLogs({
        containerIds,
        stream: q.stream,
        level: q.level,
        search: q.q,
        limit: q.limit ? Number(q.limit) : 250,
        beforeId: q.beforeId ? Number(q.beforeId) : undefined,
      });
      return { logs };
    },
  );

  // Unified OR Separate per-container live SSE log stream
  app.get(
    '/api/v1/logs/stream',
    {
      preHandler: [
        guards.requireUserOrCi({
          ciScope: 'logs:read',
        }),
      ],
    },
    async (request, reply) => {
      const q = request.query as {
        containers?: string;
        stream?: 'stdout' | 'stderr' | 'system';
        level?: 'info' | 'warn' | 'error';
      };

      const filterSet = q.containers
        ? new Set(
            q.containers
              .split(',')
              .map((s) => s.trim())
              .filter(Boolean),
          )
        : null;

      reply.raw.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache, no-transform',
        Connection: 'keep-alive',
        'X-Accel-Buffering': 'no',
      });

      // Backfill recent lines immediately
      const recent = logManager.queryLogs({
        containerIds: filterSet ? Array.from(filterSet) : undefined,
        stream: q.stream,
        level: q.level,
        limit: 100,
      });
      for (const entry of recent) {
        reply.raw.write(`id: ${entry.id}\nevent: log\ndata: ${JSON.stringify(entry)}\n\n`);
      }

      const onLog = (entry: LogEntry) => {
        if (filterSet && !filterSet.has(entry.containerId) && !filterSet.has(entry.containerName)) {
          return;
        }
        if (q.stream && entry.stream !== q.stream) return;
        if (q.level && entry.level !== q.level) return;
        reply.raw.write(`id: ${entry.id}\nevent: log\ndata: ${JSON.stringify(entry)}\n\n`);
      };

      const ping = setInterval(() => reply.raw.write(': ping\n\n'), 15000);
      logManager.on('log', onLog);

      request.raw.on('close', () => {
        clearInterval(ping);
        logManager.off('log', onLog);
      });

      return reply;
    },
  );

  app.get('/api/v1/crashes', { preHandler: [guards.requireUser()] }, async (request) => {
    const q = request.query as { limit?: string; deploymentId?: string };
    const crashes = crashWatcher.listCrashReports(
      q.limit ? Number(q.limit) : 50,
      q.deploymentId,
    );
    return { crashes };
  });

  app.get('/api/v1/crashes/stream', { preHandler: [guards.requireUser()] }, async (request, reply) => {
    reply.raw.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    });

    const onCrash = (report: unknown) => {
      reply.raw.write(`event: crash\ndata: ${JSON.stringify(report)}\n\n`);
    };
    const ping = setInterval(() => reply.raw.write(': ping\n\n'), 15000);
    crashWatcher.on('crash', onCrash);
    request.raw.on('close', () => {
      clearInterval(ping);
      crashWatcher.off('crash', onCrash);
    });
    return reply;
  });
}
