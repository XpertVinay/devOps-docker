import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import type Docker from 'dockerode';
import type { DbInstance } from '../db/schema.js';
import type { LogManager } from './log-manager.js';

export interface CrashReportRecord {
  id: string;
  deploymentId: string | null;
  containerId: string;
  containerName: string;
  exitCode: number | null;
  oomKilled: boolean;
  signal: string | null;
  reason: string;
  logTail: string;
  inspectSnapshot: unknown;
  createdAt: string;
}

export class CrashWatcher extends EventEmitter {
  private eventStream?: NodeJS.ReadableStream & { destroy?: () => void };
  private stopped = false;

  constructor(
    private db: DbInstance,
    private docker: Docker,
    private logManager: LogManager,
  ) {
    super();
  }

  start(): void {
    this.stopped = false;
    this.listen().catch(() => {
      // Retry gracefully if Docker daemon starts later
      if (!this.stopped) {
        setTimeout(() => this.start(), 5000).unref();
      }
    });
  }

  stop(): void {
    this.stopped = true;
    this.eventStream?.destroy?.();
  }

  private async listen(): Promise<void> {
    const stream = (await this.docker.getEvents({
      filters: { type: ['container'] },
    })) as unknown as NodeJS.ReadableStream & { destroy?: () => void };
    this.eventStream = stream;

    let buf = '';
    stream.on('data', (chunk: Buffer) => {
      buf += chunk.toString('utf8');
      const lines = buf.split('\n');
      buf = lines.pop() ?? '';
      for (const line of lines) {
        if (!line.trim()) continue;
        try {
          const ev = JSON.parse(line);
          this.handleDockerEvent(ev).catch(() => {});
        } catch {
          // Ignore malformed event lines
        }
      }
    });

    stream.on('end', () => {
      if (!this.stopped) setTimeout(() => this.start(), 3000).unref();
    });
    stream.on('error', () => {
      if (!this.stopped) setTimeout(() => this.start(), 5000).unref();
    });
  }

  async handleDockerEvent(ev: {
    Action?: string;
    Actor?: { ID?: string; Attributes?: Record<string, string> };
  }): Promise<void> {
    const action = ev.Action || '';
    const containerId = ev.Actor?.ID;
    if (!containerId) return;
    const attrs = ev.Actor?.Attributes || {};
    const containerName = attrs.name || containerId.slice(0, 12);

    if (action === 'start') {
      await this.logManager.attachContainer(containerId, containerName);
      return;
    }

    if (action === 'destroy' || action === 'stop') {
      this.logManager.detachContainer(containerId);
    }

    const isDie = action === 'die';
    const isOom = action === 'oom';
    const isUnhealthy = action === 'health_status: unhealthy';
    const exitCode = attrs.exitCode !== undefined ? Number(attrs.exitCode) : null;

    if (isOom || isUnhealthy || (isDie && exitCode !== null && exitCode !== 0)) {
      await this.recordCrashFromContainer({
        containerId,
        containerName,
        exitCode,
        oomKilled: isOom,
        reason: isOom
          ? 'Container terminated due to Out-Of-Memory (OOMKilled)'
          : isUnhealthy
            ? 'Container Docker HEALTHCHECK reported unhealthy'
            : `Container exited unexpectedly with code ${exitCode}`,
        deploymentId: attrs['dli.deployment_id'] || null,
      });
    }
  }

  async recordCrashFromContainer(params: {
    containerId: string;
    containerName: string;
    exitCode: number | null;
    oomKilled: boolean;
    reason: string;
    deploymentId: string | null;
  }): Promise<CrashReportRecord> {
    let inspectSnapshot: Record<string, unknown> | null = null;
    let oomKilled = params.oomKilled;
    let exitCode = params.exitCode;
    let signal: string | null = null;

    try {
      const inspect = await this.docker.getContainer(params.containerId).inspect();
      inspectSnapshot = {
        Id: inspect.Id,
        Name: inspect.Name,
        Image: inspect.Config?.Image,
        State: inspect.State,
        RestartCount: inspect.RestartCount,
      };
      if (inspect.State?.OOMKilled) oomKilled = true;
      if (inspect.State?.ExitCode !== undefined) exitCode = inspect.State.ExitCode;
      if (inspect.State?.Error) signal = inspect.State.Error;
    } catch {
      // Container may already be removed
    }

    const recentLogs = this.logManager.queryLogs({
      containerIds: [params.containerId],
      limit: 120,
    });
    const logTail = recentLogs.map((l) => `[${l.ts}] [${l.stream}] ${l.message}`).join('\n');

    const report: CrashReportRecord = {
      id: crypto.randomUUID(),
      deploymentId: params.deploymentId,
      containerId: params.containerId,
      containerName: params.containerName,
      exitCode,
      oomKilled,
      signal,
      reason: params.reason,
      logTail,
      inspectSnapshot,
      createdAt: new Date().toISOString(),
    };

    this.db
      .prepare(
        `INSERT INTO crash_reports
         (id, deployment_id, container_id, container_name, exit_code, oom_killed, signal, reason, log_tail, inspect_snapshot_json, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        report.id,
        report.deploymentId,
        report.containerId,
        report.containerName,
        report.exitCode,
        report.oomKilled ? 1 : 0,
        report.signal,
        report.reason,
        report.logTail,
        report.inspectSnapshot ? JSON.stringify(report.inspectSnapshot) : null,
        report.createdAt,
      );

    this.logManager.recordLog({
      containerId: params.containerId,
      containerName: params.containerName,
      stream: 'system',
      level: 'error',
      message: `CRASH REPORT: ${report.reason}`,
      ts: report.createdAt,
    });

    this.emit('crash', report);
    return report;
  }

  listCrashReports(limit = 50, deploymentId?: string): CrashReportRecord[] {
    const rows = deploymentId
      ? (this.db
          .prepare(
            `SELECT * FROM crash_reports WHERE deployment_id = ? ORDER BY created_at DESC LIMIT ?`,
          )
          .all(deploymentId, limit) as Array<Record<string, unknown>>)
      : (this.db
          .prepare(`SELECT * FROM crash_reports ORDER BY created_at DESC LIMIT ?`)
          .all(limit) as Array<Record<string, unknown>>);

    return rows.map((r) => ({
      id: String(r.id),
      deploymentId: r.deployment_id ? String(r.deployment_id) : null,
      containerId: String(r.container_id),
      containerName: String(r.container_name),
      exitCode: r.exit_code !== null ? Number(r.exit_code) : null,
      oomKilled: Boolean(r.oom_killed),
      signal: r.signal ? String(r.signal) : null,
      reason: String(r.reason),
      logTail: String(r.log_tail || ''),
      inspectSnapshot: r.inspect_snapshot_json ? JSON.parse(String(r.inspect_snapshot_json)) : null,
      createdAt: String(r.created_at),
    }));
  }
}
