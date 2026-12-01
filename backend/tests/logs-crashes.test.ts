import { afterEach, describe, expect, it } from 'vitest';
import type Docker from 'dockerode';
import { buildApp, type AppContext } from '../src/app.js';
import { demuxDockerStreamChunk } from '../src/docker/log-manager.js';

function makeDockerFrame(streamType: 1 | 2, text: string): Buffer {
  const payload = Buffer.from(text, 'utf8');
  const header = Buffer.alloc(8);
  header[0] = streamType;
  header.writeUInt32BE(payload.length, 4);
  return Buffer.concat([header, payload]);
}

describe('Log Multiplexer (FTS5 Separate/Unified) & Crash Watcher', () => {
  let ctx: AppContext;

  afterEach(async () => {
    if (ctx) await ctx.shutdown();
  });

  it('demuxes Docker multiplexed frames into stdout and stderr accurately', () => {
    const buf = Buffer.concat([
      makeDockerFrame(1, 'GET /health 200 OK\n'),
      makeDockerFrame(2, 'FATAL: database connection lost\n'),
    ]);
    const frames = demuxDockerStreamChunk(buf, false);
    expect(frames).toEqual([
      { stream: 'stdout', text: 'GET /health 200 OK\n' },
      { stream: 'stderr', text: 'FATAL: database connection lost\n' },
    ]);
  });

  it('supports separate and unified FTS5 log search and captures crash reports on OOM/die', async () => {
    const fakeDocker = {
      getContainer: (id: string) => ({
        inspect: async () => ({
          Id: id,
          Name: '/api-preprod',
          Config: { Image: 'api:v2' },
          State: { Running: false, OOMKilled: true, ExitCode: 137, Error: 'Killed' },
          RestartCount: 1,
        }),
      }),
    } as unknown as Docker;

    ctx = await buildApp({
      config: {
        nodeEnv: 'test',
        dbPath: ':memory:',
        bootstrapAdminEmail: 'admin@test.local',
        bootstrapAdminPassword: 'SuperStrongPassword!1',
        tcpTriggerEnabled: false,
      },
      docker: fakeDocker,
      startBackgroundWorkers: false,
    });

    ctx.logManager.recordLog({
      containerId: 'cid-api',
      containerName: 'api-preprod',
      stream: 'stdout',
      level: 'info',
      message: 'Listening on port 3000',
      ts: '2026-12-01T00:00:01.000Z',
    });
    ctx.logManager.recordLog({
      containerId: 'cid-worker',
      containerName: 'worker-prod',
      stream: 'stderr',
      level: 'error',
      message: 'Unhandled rejection in Redis queue',
      ts: '2026-12-01T00:00:02.000Z',
    });

    // Separate container query
    const apiOnly = ctx.logManager.queryLogs({ containerIds: ['cid-api'] });
    expect(apiOnly).toHaveLength(1);
    expect(apiOnly[0].message).toContain('Listening');

    // Unified FTS5 search across all containers
    const redisSearch = ctx.logManager.queryLogs({ search: 'Redis' });
    expect(redisSearch).toHaveLength(1);
    expect(redisSearch[0].containerName).toBe('worker-prod');

    // Crash Watcher captures OOM event with pre-crash log tail
    await ctx.crashWatcher.handleDockerEvent({
      Action: 'oom',
      Actor: {
        ID: 'cid-api',
        Attributes: { name: 'api-preprod' },
      },
    });

    const reports = ctx.crashWatcher.listCrashReports(10);
    expect(reports).toHaveLength(1);
    expect(reports[0].oomKilled).toBe(true);
    expect(reports[0].exitCode).toBe(137);
    expect(reports[0].logTail).toContain('Listening on port 3000');
  });
});
