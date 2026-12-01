import { EventEmitter } from 'node:events';
import type Docker from 'dockerode';
import type { DbInstance } from '../db/schema.js';
import type { AppConfig } from '../config.js';

export interface LogEntry {
  id?: number;
  containerId: string;
  containerName: string;
  stream: 'stdout' | 'stderr' | 'system';
  level: 'info' | 'warn' | 'error';
  message: string;
  ts: string;
}

const ERROR_PATTERN = /\b(fatal|panic|error|exception|uncaught|segfault|oom|traceback)\b/i;
const WARN_PATTERN = /\b(warn|warning|deprecated|retry)\b/i;

export function inferLogLevel(stream: 'stdout' | 'stderr' | 'system', msg: string): 'info' | 'warn' | 'error' {
  if (ERROR_PATTERN.test(msg)) return 'error';
  if (stream === 'stderr') return 'warn';
  if (WARN_PATTERN.test(msg)) return 'warn';
  return 'info';
}

export function demuxDockerStreamChunk(
  chunk: Buffer,
  isTty: boolean,
): Array<{ stream: 'stdout' | 'stderr'; text: string }> {
  if (isTty) {
    return [{ stream: 'stdout', text: chunk.toString('utf8') }];
  }

  const out: Array<{ stream: 'stdout' | 'stderr'; text: string }> = [];
  let offset = 0;
  while (offset + 8 <= chunk.length) {
    const streamType = chunk[offset];
    const frameSize = chunk.readUInt32BE(offset + 4);
    if (offset + 8 + frameSize > chunk.length) {
      // Incomplete frame fallback: emit remainder cleanly
      out.push({
        stream: streamType === 2 ? 'stderr' : 'stdout',
        text: chunk.subarray(offset + 8).toString('utf8'),
      });
      break;
    }
    const payload = chunk.subarray(offset + 8, offset + 8 + frameSize).toString('utf8');
    out.push({
      stream: streamType === 2 ? 'stderr' : 'stdout',
      text: payload,
    });
    offset += 8 + frameSize;
  }

  if (offset === 0 && chunk.length > 0 && chunk.length < 8) {
    out.push({ stream: 'stdout', text: chunk.toString('utf8') });
  }
  return out;
}

export class LogManager extends EventEmitter {
  private activeStreams = new Map<string, { destroy: () => void }>();
  private attaching = new Set<string>();
  private insertStmt;
  private pruneTimer?: NodeJS.Timeout;

  constructor(
    private db: DbInstance,
    private docker: Docker,
    private config: AppConfig,
  ) {
    super();
    this.setMaxListeners(200);
    this.insertStmt = this.db.prepare(
      `INSERT INTO container_logs (container_id, container_name, stream, level, message, ts)
       VALUES (?, ?, ?, ?, ?, ?)`,
    );
  }

  start(): void {
    this.attachRunningContainers().catch(() => {
      // Docker may be offline in local environments; events/poll will recover
    });
    this.pruneTimer = setInterval(() => this.pruneOldLogs(), 10 * 60 * 1000);
    this.pruneTimer.unref();
  }

  stop(): void {
    if (this.pruneTimer) clearInterval(this.pruneTimer);
    for (const s of this.activeStreams.values()) {
      s.destroy();
    }
    this.activeStreams.clear();
  }

  async attachRunningContainers(): Promise<void> {
    const containers = await this.docker.listContainers({ all: false });
    for (const c of containers) {
      const name = (c.Names?.[0] || c.Id.slice(0, 12)).replace(/^\//, '');
      await this.attachContainer(c.Id, name);
    }
  }

  async attachContainer(containerId: string, containerName: string): Promise<void> {
    if (this.activeStreams.has(containerId) || this.attaching.has(containerId)) return;
    this.attaching.add(containerId);

    try {
      const container = this.docker.getContainer(containerId);
      const inspect = await container.inspect();
      const isTty = Boolean(inspect.Config?.Tty);
      const since = Math.floor(Date.now() / 1000) - 60;

      const stream = (await container.logs({
        follow: true,
        stdout: true,
        stderr: true,
        timestamps: true,
        since,
        tail: 100,
      })) as unknown as NodeJS.ReadableStream & { destroy?: () => void };

      const buffers: Record<'stdout' | 'stderr', string> = { stdout: '', stderr: '' };

      const flushLines = (streamName: 'stdout' | 'stderr', chunkText: string) => {
        buffers[streamName] += chunkText;
        const lines = buffers[streamName].split(/\r?\n/);
        buffers[streamName] = lines.pop() ?? '';
        for (const rawLine of lines) {
          if (!rawLine.trim()) continue;
          const tsMatch = rawLine.match(/^(\d{4}-\d{2}-\d{2}T[\d:.]+Z)\s+(.*)$/);
          const ts = tsMatch ? tsMatch[1] : new Date().toISOString();
          const message = tsMatch ? tsMatch[2] : rawLine;
          this.recordLog({
            containerId,
            containerName,
            stream: streamName,
            level: inferLogLevel(streamName, message),
            message,
            ts,
          });
        }
      };

      stream.on('data', (chunk: Buffer) => {
        const frames = demuxDockerStreamChunk(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk), isTty);
        for (const f of frames) {
          flushLines(f.stream, f.text);
        }
      });

      const cleanup = () => {
        this.activeStreams.delete(containerId);
      };
      stream.on('end', cleanup);
      stream.on('error', cleanup);

      this.activeStreams.set(containerId, {
        destroy: () => {
          stream.destroy?.();
          cleanup();
        },
      });
    } catch {
      // Ignore transient attach failures if container exited immediately
    } finally {
      this.attaching.delete(containerId);
    }
  }

  detachContainer(containerId: string): void {
    const existing = this.activeStreams.get(containerId);
    if (existing) {
      existing.destroy();
      this.activeStreams.delete(containerId);
    }
  }

  recordLog(entry: LogEntry): LogEntry {
    const info = this.insertStmt.run(
      entry.containerId,
      entry.containerName,
      entry.stream,
      entry.level,
      entry.message,
      entry.ts,
    );
    const saved: LogEntry = { ...entry, id: Number(info.lastInsertRowid) };
    this.emit('log', saved);
    return saved;
  }

  queryLogs(params: {
    containerIds?: string[];
    stream?: 'stdout' | 'stderr' | 'system';
    level?: 'info' | 'warn' | 'error';
    search?: string;
    limit?: number;
    beforeId?: number;
  }): LogEntry[] {
    const limit = Math.min(Math.max(params.limit ?? 200, 1), 1000);
    const conditions: string[] = [];
    const args: unknown[] = [];

    if (params.containerIds && params.containerIds.length > 0) {
      const placeholders = params.containerIds.map(() => '?').join(',');
      conditions.push(`l.container_id IN (${placeholders})`);
      args.push(...params.containerIds);
    }
    if (params.stream) {
      conditions.push(`l.stream = ?`);
      args.push(params.stream);
    }
    if (params.level) {
      conditions.push(`l.level = ?`);
      args.push(params.level);
    }
    if (params.beforeId) {
      conditions.push(`l.id < ?`);
      args.push(params.beforeId);
    }

    let sql: string;
    if (params.search && params.search.trim().length > 0) {
      const ftsQuery = `"${params.search.trim().replace(/"/g, '""')}"`;
      conditions.push(`container_logs_fts MATCH ?`);
      args.push(ftsQuery);
      const where = conditions.length ? `WHERE ${conditions.join(' AND ')}` : '';
      sql = `
        SELECT l.id, l.container_id as containerId, l.container_name as containerName,
               l.stream, l.level, l.message, l.ts
        FROM container_logs l
        JOIN container_logs_fts ON container_logs_fts.rowid = l.id
        ${where}
        ORDER BY l.id DESC
        LIMIT ?
      `;
    } else {
      const where = conditions.length ? `WHERE ${conditions.join(' AND ')}` : '';
      sql = `
        SELECT l.id, l.container_id as containerId, l.container_name as containerName,
               l.stream, l.level, l.message, l.ts
        FROM container_logs l
        ${where}
        ORDER BY l.id DESC
        LIMIT ?
      `;
    }

    args.push(limit);
    const rows = this.db.prepare(sql).all(...args) as LogEntry[];
    return rows.reverse();
  }

  pruneOldLogs(): void {
    const cutoff = new Date(Date.now() - this.config.logRetentionHours * 3600 * 1000).toISOString();
    this.db.prepare(`DELETE FROM container_logs WHERE ts < ?`).run(cutoff);

    const countRow = this.db.prepare(`SELECT COUNT(*) as cnt FROM container_logs`).get() as {
      cnt: number;
    };
    if (countRow.cnt > this.config.logMaxRows) {
      const excess = countRow.cnt - this.config.logMaxRows;
      this.db
        .prepare(
          `DELETE FROM container_logs WHERE id IN (
             SELECT id FROM container_logs ORDER BY id ASC LIMIT ?
           )`,
        )
        .run(excess);
    }
  }
}
