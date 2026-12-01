import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { EventEmitter } from 'node:events';
import tar from 'tar-stream';
import YAML from 'yaml';
import type Docker from 'dockerode';
import type { AppConfig } from '../config.js';
import type { DbInstance } from '../db/schema.js';
import { writeAuditLog } from '../db/schema.js';
import type { CrashWatcher } from '../docker/crash-watcher.js';
import type { LogManager } from '../docker/log-manager.js';
import type { ProjectDiscoveryService } from '../docker/project-discovery.js';
import type { CaddyAdminClient } from './caddy-admin.js';
import {
  interpolateEnv,
  isExistingDir,
  isExistingFile,
  isIgnoredPath,
  loadDockerignorePatterns,
  parseDotEnvFile,
  verifyResolvedBuildDirectory,
  type BuildPathVerificationResult,
} from './build-path-verifier.js';

export type DeploymentStatus =
  | 'queued'
  | 'building'
  | 'preprod_starting'
  | 'validating'
  | 'awaiting_approval'
  | 'promoting'
  | 'deployed'
  | 'rolled_back'
  | 'rejected'
  | 'failed';

export interface ProjectRow {
  id: string;
  slug: string;
  name: string;
  prod_domain: string | null;
  preprod_domain: string | null;
  prod_port: number;
  preprod_port: number;
  container_port: number;
  healthcheck_path: string;
  smoke_cmd: string | null;
  env_json: string;
  volumes_json: string;
  network_name: string;
  active_slot: 'blue' | 'green' | null;
  warm_slot: 'blue' | 'green' | null;
  active_deployment_id: string | null;
  warm_deployment_id: string | null;
  config_path?: string | null;
  build_context?: string | null;
  build_dockerfile?: string | null;
  build_args_json?: string;
  default_image?: string | null;
}

export interface DeploymentRow {
  id: string;
  project_id: string;
  image_ref: string;
  git_sha: string | null;
  triggered_by: string;
  trigger_channel: 'https' | 'tcp' | 'ui';
  status: DeploymentStatus;
  target_slot: 'blue' | 'green';
  build_context?: string | null;
  preprod_container_id: string | null;
  preprod_container_name: string | null;
  prod_container_id: string | null;
  previous_container_id: string | null;
  preview_url: string | null;
  health_summary_json: string | null;
  test_summary_json: string | null;
  error_message: string | null;
  approved_by: string | null;
  approved_at: string | null;
  created_at: string;
  updated_at: string;
}

export interface DeploymentEventMessage {
  id: number;
  deploymentId: string;
  eventType: string;
  payload: Record<string, unknown>;
  createdAt: string;
}

export interface ProbeRunner {
  probeHttp(url: string, timeoutMs?: number): Promise<{ ok: boolean; status?: number; body?: string; error?: string }>;
}

const FATAL_BODY_PATTERN =
  /(Fatal error:|Uncaught Error:|Parse error:|Failed opening required|syntax error,|Traceback \(most recent call last\)|Application error:|ECONNREFUSED)/i;

export const defaultProbeRunner: ProbeRunner = {
  async probeHttp(url: string, timeoutMs = 4000) {
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) });
      const text = (await res.text()).slice(0, 1000);
      if (FATAL_BODY_PATTERN.test(text)) {
        const snippet = text.replace(/\s+/g, ' ').trim().slice(0, 220);
        return {
          ok: false,
          status: res.status,
          body: text,
          error: `Runtime fatal error in HTTP ${res.status} response: ${snippet}`,
        };
      }
      return { ok: res.ok, status: res.status, body: text };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : 'Probe failed' };
    }
  },
};

export class DeploymentEngine extends EventEmitter {
  private insertEventStmt;

  constructor(
    private db: DbInstance,
    private docker: Docker,
    private caddy: CaddyAdminClient,
    private logManager: LogManager,
    private crashWatcher: CrashWatcher,
    private config: AppConfig,
    private probeRunner: ProbeRunner = defaultProbeRunner,
    private discovery?: ProjectDiscoveryService,
  ) {
    super();
    this.setMaxListeners(200);
    this.insertEventStmt = this.db.prepare(
      `INSERT INTO deployment_events (deployment_id, event_type, payload_json, created_at)
       VALUES (?, ?, ?, ?)`,
    );
  }

  private emitDeploymentEvent(
    deploymentId: string,
    eventType: string,
    payload: Record<string, unknown>,
  ): DeploymentEventMessage {
    const createdAt = new Date().toISOString();
    const info = this.insertEventStmt.run(
      deploymentId,
      eventType,
      JSON.stringify(payload),
      createdAt,
    );
    const msg: DeploymentEventMessage = {
      id: Number(info.lastInsertRowid),
      deploymentId,
      eventType,
      payload,
      createdAt,
    };
    this.emit(`deployment:${deploymentId}`, msg);
    this.emit('deployment:*', msg);
    return msg;
  }

  getEventsSince(deploymentId: string, lastEventId = 0): DeploymentEventMessage[] {
    const rows = this.db
      .prepare(
        `SELECT id, deployment_id, event_type, payload_json, created_at
         FROM deployment_events
         WHERE deployment_id = ? AND id > ?
         ORDER BY id ASC`,
      )
      .all(deploymentId, lastEventId) as Array<{
      id: number;
      deployment_id: string;
      event_type: string;
      payload_json: string;
      created_at: string;
    }>;

    return rows.map((r) => ({
      id: r.id,
      deploymentId: r.deployment_id,
      eventType: r.event_type,
      payload: JSON.parse(r.payload_json),
      createdAt: r.created_at,
    }));
  }

  getDeployment(deploymentId: string): DeploymentRow | undefined {
    return this.db
      .prepare(`SELECT * FROM deployments WHERE id = ?`)
      .get(deploymentId) as DeploymentRow | undefined;
  }

  getProjectBySlug(slug: string): ProjectRow | undefined {
    return this.db
      .prepare(`SELECT * FROM projects WHERE slug = ?`)
      .get(slug) as ProjectRow | undefined;
  }

  async triggerDeployment(params: {
    projectSlug: string;
    imageRef: string;
    gitSha?: string;
    smokeCmd?: string;
    buildFromWorkspace?: boolean;
    buildContextPath?: string;
    expectedContextChecksum?: string;
    expectedConfigChecksum?: string;
    triggeredBy: string;
    triggerChannel: 'https' | 'tcp' | 'ui';
    ip?: string;
  }): Promise<DeploymentRow> {
    let project = this.getProjectBySlug(params.projectSlug);
    if (!project && this.discovery) {
      await this.discovery.syncProjects();
      project = this.getProjectBySlug(params.projectSlug);
    }
    if (!project) {
      throw new Error(`Project '${params.projectSlug}' not found`);
    }

    const activePending = this.db
      .prepare(
        `SELECT id FROM deployments WHERE project_id = ? AND status IN ('queued', 'building', 'preprod_starting', 'validating', 'promoting')`,
      )
      .get(project.id) as { id: string } | undefined;
    if (activePending) {
      throw new Error(`Another deployment (${activePending.id}) is currently in progress for '${project.slug}'`);
    }

    const targetSlot: 'blue' | 'green' = project.active_slot === 'blue' ? 'green' : 'blue';
    const deploymentId = crypto.randomUUID();
    const preprodContainerName = `dli-${project.slug}-${targetSlot}`;
    const buildContextPath = params.buildContextPath?.trim() || null;
    const previewUrl = project.preprod_domain
      ? `http://${project.preprod_domain}`
      : `http://${this.config.publicHost}:${project.preprod_port}`;

    this.db
      .prepare(
        `INSERT INTO deployments
         (id, project_id, image_ref, git_sha, triggered_by, trigger_channel, status, target_slot, build_context, preprod_container_name, preview_url)
         VALUES (?, ?, ?, ?, ?, ?, 'queued', ?, ?, ?, ?)`,
      )
      .run(
        deploymentId,
        project.id,
        params.imageRef,
        params.gitSha || null,
        params.triggeredBy,
        params.triggerChannel,
        targetSlot,
        buildContextPath,
        preprodContainerName,
        previewUrl,
      );

    writeAuditLog(this.db, {
      actorType: params.triggerChannel === 'ui' ? 'user' : 'ci_token',
      actorId: params.triggeredBy,
      actorLabel: params.triggeredBy,
      action: 'deployment.triggered',
      target: `${project.slug}:${deploymentId}`,
      metadata: {
        imageRef: params.imageRef,
        gitSha: params.gitSha,
        buildContextPath,
        expectedContextChecksum: params.expectedContextChecksum || null,
        expectedConfigChecksum: params.expectedConfigChecksum || null,
        channel: params.triggerChannel,
      },
      ip: params.ip,
    });

    this.emitDeploymentEvent(deploymentId, 'deployment.queued', {
      deploymentId,
      projectSlug: project.slug,
      imageRef: params.imageRef,
      gitSha: params.gitSha || null,
      buildContextPath,
      targetSlot,
      previewUrl,
    });

    // Execute Preprod provisioning + validation asynchronously
    this.runPreprodPipeline(
      deploymentId,
      project,
      params.imageRef,
      params.smokeCmd || project.smoke_cmd || undefined,
      params.buildFromWorkspace,
      buildContextPath || undefined,
      params.expectedContextChecksum,
      params.expectedConfigChecksum,
    ).catch(() => {});

    return this.getDeployment(deploymentId)!;
  }

  private async ensureNetwork(networkName: string): Promise<void> {
    const nets = await this.docker.listNetworks({ filters: { name: [networkName] } });
    if (!nets.some((n) => n.Name === networkName)) {
      await this.docker.createNetwork({ Name: networkName, Driver: 'bridge' });
    }
  }

  private loadDockerignorePatterns = loadDockerignorePatterns;
  private isIgnoredPath = isIgnoredPath;
  private isExistingDir = isExistingDir;
  private isExistingFile = isExistingFile;
  private parseDotEnvFile = parseDotEnvFile;
  private interpolateEnv = interpolateEnv;

  private createTarFromContext(contextDir: string): NodeJS.ReadableStream {
    const pack = tar.pack();
    const patterns = this.loadDockerignorePatterns(contextDir);

    const walk = (dir: string) => {
      const entries = fs.readdirSync(dir, { withFileTypes: true });
      for (const entry of entries) {
        const full = path.join(dir, entry.name);
        const rel = path.relative(contextDir, full).replace(/\\/g, '/');
        if (this.isIgnoredPath(rel, patterns)) continue;

        if (entry.isDirectory()) {
          const stat = fs.statSync(full);
          pack.entry({ name: `${rel}/`, type: 'directory', mode: stat.mode });
          walk(full);
        } else if (entry.isSymbolicLink()) {
          const linkname = fs.readlinkSync(full);
          pack.entry({ name: rel, type: 'symlink', linkname });
        } else if (entry.isFile()) {
          const stat = fs.statSync(full);
          const content = fs.readFileSync(full);
          pack.entry({ name: rel, size: stat.size, mode: stat.mode }, content);
        }
      }
    };

    setImmediate(() => {
      try {
        walk(contextDir);
        pack.finalize();
      } catch (err) {
        pack.destroy(err instanceof Error ? err : new Error('Failed to pack build context'));
      }
    });

    return pack as unknown as NodeJS.ReadableStream;
  }

  private resolveMappedPathWithMode(
    rawPath: string,
  ): { resolvedPath: string; mode: 'direct' | 'projects_root' } | null {
    if (this.isExistingDir(rawPath) || this.isExistingFile(rawPath)) {
      return { resolvedPath: path.resolve(rawPath), mode: 'direct' };
    }
    const root = this.config.projectsRoot;
    if (root && this.isExistingDir(root)) {
      if (!path.isAbsolute(rawPath)) {
        const relCandidate = path.resolve(root, rawPath);
        if (this.isExistingDir(relCandidate) || this.isExistingFile(relCandidate)) {
          return { resolvedPath: relCandidate, mode: 'projects_root' };
        }
      }
      const segments = rawPath.split(/[\\/]+/).filter(Boolean);
      for (let i = 0; i < segments.length; i++) {
        const mappedCandidate = path.join(root, ...segments.slice(i));
        if (this.isExistingDir(mappedCandidate) || this.isExistingFile(mappedCandidate)) {
          return { resolvedPath: mappedCandidate, mode: 'projects_root' };
        }
      }
    }
    return null;
  }

  private resolveMappedPath(rawPath: string): string | null {
    return this.resolveMappedPathWithMode(rawPath)?.resolvedPath || null;
  }

  private async pickHostHelperImage(): Promise<string | null> {
    const hostId = os.hostname();
    if (hostId) {
      try {
        const selfInfo = await this.docker.getContainer(hostId).inspect();
        if (selfInfo?.Config?.Image) return selfInfo.Config.Image;
      } catch {
        // Not running inside a container or container inspect unavailable
      }
    }

    try {
      const images = await this.docker.listImages();
      const tags: string[] = [];
      for (const img of images) {
        for (const tag of img.RepoTags || []) {
          if (tag && tag !== '<none>:<none>') tags.push(tag);
        }
      }
      if (tags.length === 0) return null;

      const preferred = [
        /control-plane/i,
        /docker-logging-infra/i,
        /^caddy:/i,
        /^alpine:/i,
        /^busybox:/i,
        /^node:.*alpine/i,
        /^node:/i,
        /^debian:/i,
        /^ubuntu:/i,
      ];
      for (const pat of preferred) {
        const hit = tags.find((t) => pat.test(t));
        if (hit) return hit;
      }
      return tags.find((t) => !/hello-world|scratch/i.test(t)) || tags[0];
    } catch {
      return null;
    }
  }

  private async extractTarGzFromContainerArchive(
    archiveStream: NodeJS.ReadableStream,
    destDir: string,
  ): Promise<void> {
    await new Promise<void>((resolve, reject) => {
      const outerExtract = tar.extract();
      let foundArchive = false;
      let settled = false;

      const fail = (err: unknown) => {
        if (settled) return;
        settled = true;
        reject(err instanceof Error ? err : new Error(String(err)));
      };

      outerExtract.on('entry', (header, entryStream, next) => {
        if (header.type === 'file' && path.posix.basename(header.name) === 'ctx.tar.gz') {
          foundArchive = true;
          const gunzip = zlib.createGunzip();
          const innerExtract = tar.extract();

          innerExtract.on('entry', (innerHeader, innerStream, innerNext) => {
            const rel = innerHeader.name.replace(/^\.\//, '').replace(/^\/+/, '');
            if (!rel || rel === '.') {
              innerStream.resume();
              innerNext();
              return;
            }
            const dest = path.resolve(destDir, rel);
            if (dest !== destDir && !dest.startsWith(destDir + path.sep)) {
              innerStream.resume();
              innerNext();
              return;
            }

            if (innerHeader.type === 'directory') {
              fs.mkdirSync(dest, { recursive: true });
              innerStream.resume();
              innerNext();
              return;
            }

            if (innerHeader.type === 'symlink') {
              fs.mkdirSync(path.dirname(dest), { recursive: true });
              try {
                if (innerHeader.linkname) {
                  fs.symlinkSync(innerHeader.linkname, dest);
                }
              } catch {
                // Ignore unsupported/duplicate symlinks
              }
              innerStream.resume();
              innerNext();
              return;
            }

            if (innerHeader.type === 'file') {
              fs.mkdirSync(path.dirname(dest), { recursive: true });
              const out = fs.createWriteStream(dest, {
                mode: innerHeader.mode ? innerHeader.mode & 0o777 : 0o644,
              });
              out.on('finish', () => innerNext());
              out.on('error', (err) => innerNext(err));
              innerStream.on('error', (err) => innerNext(err));
              innerStream.pipe(out);
              return;
            }

            innerStream.resume();
            innerNext();
          });

          innerExtract.on('finish', () => next());
          innerExtract.on('error', (err) => next(err));
          gunzip.on('error', (err) => innerExtract.destroy(err));
          entryStream.on('error', (err) => gunzip.destroy(err));

          entryStream.pipe(gunzip).pipe(innerExtract);
        } else {
          entryStream.resume();
          next();
        }
      });

      outerExtract.on('finish', () => {
        if (settled) return;
        settled = true;
        if (!foundArchive) {
          reject(new Error('Host context archive was missing from helper container'));
        } else {
          resolve();
        }
      });
      outerExtract.on('error', fail);
      archiveStream.on('error', fail);
      archiveStream.pipe(outerExtract);
    });
  }

  private async fetchHostContextViaDocker(
    rawHostPath: string,
    allowFileRetry = true,
  ): Promise<{ resolvedPath: string; cleanupDir: string } | null> {
    const normalized = path.posix.normalize(rawHostPath.replace(/\\/g, '/')).replace(/\/+$/, '') || '/';
    if (!normalized.startsWith('/') || normalized === '/') {
      return null;
    }

    const helperImage = await this.pickHostHelperImage();
    if (!helperImage) return null;

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dli-hostctx-'));
    let helper: Docker.Container | null = null;
    let shouldKeepTmpDir = false;

    const packScript = [
      'set -e',
      'if [ -f /hostctx ]; then echo "__DLI_IS_FILE__" >&2; exit 42; fi',
      'if [ ! -d /hostctx ]; then echo "Host path is not a directory" >&2; exit 1; fi',
      'mkdir -p /tmp/dli',
      "printf '.git\\n' > /tmp/dli/excludes",
      'if [ -f /hostctx/.dockerignore ]; then',
      "  sed -e 's/\\r$//' -e 's/#.*//' -e 's/^[[:space:]]*//' -e 's/[[:space:]]*$//' -e '/^$/d' -e '/^!/d' -e 's|^/||' -e 's|/$||' /hostctx/.dockerignore >> /tmp/dli/excludes",
      'else',
      "  printf 'node_modules\\n.venv\\nvenv\\n__pycache__\\n' >> /tmp/dli/excludes",
      'fi',
      'tar -czf /tmp/dli/ctx.tar.gz -C /hostctx --exclude=.git -X /tmp/dli/excludes .',
    ].join('\n');

    try {
      helper = await this.docker.createContainer({
        Image: helperImage,
        User: '0:0',
        Entrypoint: ['/bin/sh', '-c'],
        Cmd: [packScript],
        Labels: {
          'dli.managed': 'true',
          'dli.ephemeral_context': 'true',
        },
        HostConfig: {
          Mounts: [
            {
              Type: 'bind',
              Source: normalized,
              Target: '/hostctx',
              ReadOnly: true,
            },
          ],
          AutoRemove: false,
        },
      });

      await helper.start();
      const waitRes = (await helper.wait()) as { StatusCode: number };

      if (waitRes.StatusCode === 42 && allowFileRetry) {
        const parentDir = path.posix.dirname(normalized);
        const fileName = path.posix.basename(normalized);
        await helper.remove({ force: true }).catch(() => {});
        helper = null;
        fs.rmSync(tmpDir, { recursive: true, force: true });

        const parentFetched = await this.fetchHostContextViaDocker(parentDir, false);
        if (!parentFetched) return null;
        const candidateFile = path.join(parentFetched.resolvedPath, fileName);
        if (!this.isExistingFile(candidateFile)) {
          fs.rmSync(parentFetched.cleanupDir, { recursive: true, force: true });
          return null;
        }
        return { resolvedPath: candidateFile, cleanupDir: parentFetched.cleanupDir };
      }

      if (waitRes.StatusCode !== 0) {
        let stderrText = '';
        try {
          const rawLogs = (await helper.logs({ stdout: false, stderr: true })) as unknown as Buffer;
          stderrText = Buffer.isBuffer(rawLogs)
            ? rawLogs.toString('utf8').replace(/[\x00-\x08\x0b\x0c\x0e-\x1f]/g, '').trim()
            : String(rawLogs || '').trim();
        } catch {
          // ignore
        }
        throw new Error(
          `Failed to read host build directory '${normalized}' via Docker (exit ${waitRes.StatusCode})${stderrText ? `: ${stderrText}` : ''}`,
        );
      }

      const archiveStream = (await helper.getArchive({
        path: '/tmp/dli/ctx.tar.gz',
      })) as unknown as NodeJS.ReadableStream;
      await this.extractTarGzFromContainerArchive(archiveStream, tmpDir);
      shouldKeepTmpDir = true;
      return { resolvedPath: tmpDir, cleanupDir: tmpDir };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (
        /bind source path does not exist|no such file or directory|invalid mount config|path .* not found/i.test(
          msg,
        )
      ) {
        return null;
      }
      throw err;
    } finally {
      if (helper) {
        await helper.remove({ force: true }).catch(() => {});
      }
      if (!shouldKeepTmpDir) {
        fs.rmSync(tmpDir, { recursive: true, force: true });
      }
    }
  }

  private async resolveBuildContextAsync(
    project: ProjectRow,
    overridePath?: string | null,
    allowConfigFallback = false,
  ): Promise<{ contextPath: string; cleanupDir: string | null } | null> {
    const root = this.config.projectsRoot;
    const rawOverride = overridePath?.trim();

    if (rawOverride) {
      const resolved = this.resolveMappedPath(rawOverride);
      if (resolved) return { contextPath: resolved, cleanupDir: null };

      if (rawOverride.startsWith('/')) {
        const fromHost = await this.fetchHostContextViaDocker(rawOverride);
        if (fromHost) {
          return { contextPath: fromHost.resolvedPath, cleanupDir: fromHost.cleanupDir };
        }
      }

      throw new Error(
        `Build directory path '${rawOverride}' was not found (checked direct path, under ${root || 'PROJECTS_ROOT'}, and host Docker mount). Ensure the directory exists or is mounted under PROJECTS_HOST_PATH.`,
      );
    }

    const local = this.resolveBuildContext(project);
    if (local) return { contextPath: local, cleanupDir: null };

    if (allowConfigFallback) {
      const hostFallback = project.build_context || project.config_path || null;
      if (hostFallback && hostFallback.startsWith('/')) {
        const fromHost = await this.fetchHostContextViaDocker(hostFallback);
        if (fromHost) {
          return { contextPath: fromHost.resolvedPath, cleanupDir: fromHost.cleanupDir };
        }
      }
    }

    return null;
  }

  private resolveBuildContext(project: ProjectRow, overridePath?: string | null): string | null {
    const root = this.config.projectsRoot;
    const rawOverride = overridePath?.trim();

    if (rawOverride) {
      const resolved = this.resolveMappedPath(rawOverride);
      if (resolved) return resolved;
      throw new Error(
        `Build directory path '${rawOverride}' was not found (checked direct path and under ${root || 'PROJECTS_ROOT'}). Ensure the directory exists or is mounted under PROJECTS_HOST_PATH.`,
      );
    }

    if (project.build_context && this.isExistingDir(project.build_context)) {
      return project.build_context;
    }
    if (!root || !this.isExistingDir(root)) return null;

    const candidates: string[] = [];
    if (project.build_context) {
      candidates.push(path.join(root, path.basename(project.build_context)));
    }
    candidates.push(path.join(root, project.slug));

    for (const candidate of candidates) {
      if (this.isExistingDir(candidate)) {
        return candidate;
      }
    }

    // Case-insensitive directory match under projectsRoot (e.g. slug 'crm-b2b-b2c' -> 'CRM-B2B-B2C')
    try {
      const targetSlug = project.slug.toLowerCase();
      for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
        if (!entry.isDirectory()) continue;
        if (entry.name.toLowerCase().replace(/[^a-z0-9]+/g, '-') === targetSlug) {
          return path.join(root, entry.name);
        }
      }
    } catch {
      // Ignore unreadable root
    }

    return null;
  }

  private findDockerfileInDir(dirPath: string): string | null {
    if (this.isExistingFile(path.join(dirPath, 'Dockerfile'))) {
      return 'Dockerfile';
    }
    try {
      const files = fs
        .readdirSync(dirPath, { withFileTypes: true })
        .filter((e) => e.isFile())
        .map((e) => e.name)
        .filter((name) => /^dockerfile(\..+)?$/i.test(name) || /\.dockerfile$/i.test(name));
      if (files.length === 0) return null;
      const preferred = [
        /^dockerfile\.prod(uction)?$/i,
        /^dockerfile\.api$/i,
        /^dockerfile\.web$/i,
        /^dockerfile\.app$/i,
      ];
      for (const pat of preferred) {
        const hit = files.find((f) => pat.test(f));
        if (hit) return hit;
      }
      return files.sort()[0];
    } catch {
      return null;
    }
  }

  private parseComposePortMapping(
    rawPort: unknown,
    envMap: Record<string, string>,
  ): { hostPort?: number; containerPort?: number } {
    if (typeof rawPort === 'number') {
      return { hostPort: rawPort, containerPort: rawPort };
    }
    if (typeof rawPort === 'string') {
      const resolved = this.interpolateEnv(rawPort, envMap).replace(/\/(tcp|udp)$/i, '');
      const parts = resolved.split(':');
      if (parts.length >= 2) {
        const host = Number(parts[parts.length - 2]);
        const container = Number(parts[parts.length - 1]);
        return {
          hostPort: Number.isFinite(host) && host > 0 ? host : undefined,
          containerPort: Number.isFinite(container) && container > 0 ? container : undefined,
        };
      }
      const single = Number(parts[0]);
      return { containerPort: Number.isFinite(single) && single > 0 ? single : undefined };
    }
    if (rawPort && typeof rawPort === 'object') {
      const obj = rawPort as { published?: number | string; target?: number | string };
      const host = Number(obj.published);
      const container = Number(obj.target);
      return {
        hostPort: Number.isFinite(host) && host > 0 ? host : undefined,
        containerPort: Number.isFinite(container) && container > 0 ? container : undefined,
      };
    }
    return {};
  }

  private parseDockerfileMetadata(filePath: string): {
    exposedPort?: number;
    healthcheckPath?: string;
  } {
    if (!this.isExistingFile(filePath)) return {};
    const content = fs.readFileSync(filePath, 'utf8');
    let exposedPort: number | undefined;
    let healthcheckPath: string | undefined;

    for (const rawLine of content.split(/\r?\n/)) {
      const line = rawLine.trim();
      const exposeMatch = line.match(/^EXPOSE\s+(\d+)/i);
      if (exposeMatch && !exposedPort) {
        exposedPort = Number(exposeMatch[1]);
      }
      const hcMatch = line.match(/^HEALTHCHECK\b.*https?:\/\/[^/\s]+(\/[^\s'"]*)/i);
      if (hcMatch) {
        healthcheckPath = hcMatch[1];
      }
    }
    return { exposedPort, healthcheckPath };
  }

  private extractBuildDirRuntimeDefaults(
    baseDir: string,
    project: ProjectRow,
    builtDockerfilePath?: string,
  ): {
    env: Record<string, string>;
    containerPort?: number;
    healthcheckPath?: string;
    volumes: string[];
  } {
    if (!this.isExistingDir(baseDir)) {
      return { env: {}, volumes: [] };
    }

    const dotEnvVars: Record<string, string> = {
      ...this.parseDotEnvFile(path.join(baseDir, '.env.example')),
      ...this.parseDotEnvFile(path.join(baseDir, '.env')),
    };
    const env: Record<string, string> = { ...dotEnvVars };
    let containerPort: number | undefined;
    let healthcheckPath: string | undefined;
    let volumes: string[] = [];

    const rootDfMeta = this.parseDockerfileMetadata(path.join(baseDir, 'Dockerfile'));
    if (rootDfMeta.exposedPort) containerPort = rootDfMeta.exposedPort;
    if (rootDfMeta.healthcheckPath) healthcheckPath = rootDfMeta.healthcheckPath;

    const composeName = ['docker-compose.yml', 'docker-compose.yaml', 'compose.yml', 'compose.yaml'].find((f) =>
      this.isExistingFile(path.join(baseDir, f)),
    );
    if (composeName) {
      try {
        const parsed = YAML.parse(fs.readFileSync(path.join(baseDir, composeName), 'utf8')) as {
          services?: Record<string, Record<string, unknown>>;
        } | null;
        if (parsed?.services) {
          const entries = Object.entries(parsed.services);
          const preferredNames = ['web', 'app', 'api', 'server', 'backend', 'frontend'];
          const picked =
            entries.find(([name]) => preferredNames.includes(name.toLowerCase())) ||
            entries.find(([name]) => name.toLowerCase().includes(project.slug.toLowerCase())) ||
            entries.find(([, svc]) => svc?.build && Array.isArray(svc?.ports) && svc.ports.length > 0) ||
            entries.find(([, svc]) => Boolean(svc?.build)) ||
            entries.find(([, svc]) => Array.isArray(svc?.ports) && svc.ports.length > 0) ||
            entries[0];

          if (picked) {
            const [, svc] = picked;
            if (svc.env_file) {
              const envFiles = Array.isArray(svc.env_file) ? svc.env_file : [svc.env_file];
              for (const ef of envFiles) {
                const efPath = typeof ef === 'string' ? ef : (ef as { path?: string })?.path;
                if (efPath) {
                  Object.assign(env, this.parseDotEnvFile(path.resolve(baseDir, efPath)));
                }
              }
            }
            if (svc.environment && typeof svc.environment === 'object') {
              if (Array.isArray(svc.environment)) {
                for (const item of svc.environment) {
                  const s = String(item);
                  const idx = s.indexOf('=');
                  if (idx > 0) {
                    env[s.slice(0, idx)] = this.interpolateEnv(s.slice(idx + 1), dotEnvVars);
                  }
                }
              } else {
                for (const [k, v] of Object.entries(svc.environment as Record<string, unknown>)) {
                  env[k] = this.interpolateEnv(String(v ?? ''), dotEnvVars);
                }
              }
            }
            if (Array.isArray(svc.ports) && svc.ports.length > 0) {
              const mapping = this.parseComposePortMapping(svc.ports[0], dotEnvVars);
              if (mapping.containerPort) containerPort = mapping.containerPort;
            }
            if (Array.isArray(svc.volumes)) {
              volumes = svc.volumes
                .map((v) => this.interpolateEnv(String(v), dotEnvVars))
                .filter((v) => !v.startsWith('./') && !v.startsWith('.:'));
            }
          }
        }
      } catch {
        // Ignore malformed compose YAML
      }
    }

    if (builtDockerfilePath && this.isExistingFile(builtDockerfilePath)) {
      const dfMeta = this.parseDockerfileMetadata(builtDockerfilePath);
      if (!containerPort && dfMeta.exposedPort) containerPort = dfMeta.exposedPort;
      if (!healthcheckPath && dfMeta.healthcheckPath) healthcheckPath = dfMeta.healthcheckPath;
    }

    return { env, containerPort, healthcheckPath, volumes };
  }

  private resolveComposeBuildTarget(
    baseDir: string,
    project: ProjectRow,
  ): { contextDir: string; dockerfile: string; buildArgs: Record<string, string> } | null {
    const composeName = ['docker-compose.yml', 'docker-compose.yaml', 'compose.yml', 'compose.yaml'].find((f) =>
      this.isExistingFile(path.join(baseDir, f)),
    );
    if (!composeName) return null;

    const dotEnvVars = {
      ...this.parseDotEnvFile(path.join(baseDir, '.env.example')),
      ...this.parseDotEnvFile(path.join(baseDir, '.env')),
    };

    try {
      const parsed = YAML.parse(fs.readFileSync(path.join(baseDir, composeName), 'utf8')) as {
        services?: Record<string, Record<string, unknown>>;
      } | null;
      if (!parsed?.services) return null;

      const buildEntries = Object.entries(parsed.services).filter(([, svc]) => Boolean(svc?.build));
      if (buildEntries.length === 0) return null;

      const preferredNames = ['web', 'app', 'api', 'server', 'backend', 'frontend'];
      const picked =
        buildEntries.find(([name]) => preferredNames.includes(name.toLowerCase())) ||
        buildEntries.find(([name]) => name.toLowerCase().includes(project.slug.toLowerCase())) ||
        buildEntries.find(([, svc]) => Array.isArray(svc.ports) && svc.ports.length > 0) ||
        buildEntries[0];

      const [, svc] = picked;
      let ctx = baseDir;
      let df = 'Dockerfile';
      const extraArgs: Record<string, string> = {};

      if (typeof svc.build === 'string') {
        ctx = path.resolve(baseDir, this.interpolateEnv(svc.build, dotEnvVars));
      } else if (svc.build && typeof svc.build === 'object') {
        const b = svc.build as {
          context?: string;
          dockerfile?: string;
          args?: Record<string, unknown> | string[];
        };
        const rawCtx = b.context ? this.interpolateEnv(b.context, dotEnvVars) : '.';
        ctx = path.resolve(baseDir, rawCtx);
        df = b.dockerfile ? this.interpolateEnv(b.dockerfile, dotEnvVars) : 'Dockerfile';
        if (b.args && typeof b.args === 'object') {
          if (Array.isArray(b.args)) {
            for (const item of b.args) {
              const s = String(item);
              const idx = s.indexOf('=');
              if (idx > 0) {
                extraArgs[s.slice(0, idx)] = this.interpolateEnv(s.slice(idx + 1), dotEnvVars);
              }
            }
          } else {
            for (const [k, v] of Object.entries(b.args)) {
              extraArgs[k] = this.interpolateEnv(String(v ?? ''), dotEnvVars);
            }
          }
        }
      }

      if (this.isExistingDir(ctx) && this.isExistingFile(path.join(ctx, df))) {
        return { contextDir: ctx, dockerfile: df, buildArgs: extraArgs };
      }
      // If compose build.dockerfile wasn't found directly, check alternative Dockerfile names in ctx
      if (this.isExistingDir(ctx)) {
        const alt = this.findDockerfileInDir(ctx);
        if (alt) return { contextDir: ctx, dockerfile: alt, buildArgs: extraArgs };
      }
    } catch {
      // Ignore malformed compose YAML
    }
    return null;
  }

  private resolveBuildTarget(
    rawResolvedPath: string,
    project: ProjectRow,
  ): { contextDir: string; dockerfile: string; buildArgs: Record<string, string> } {
    const projectArgs = JSON.parse(project.build_args_json || '{}') as Record<string, string>;

    // Allow passing a direct path to a Dockerfile (e.g. /projects/RAG-Pipe/Dockerfile.api)
    if (this.isExistingFile(rawResolvedPath)) {
      return {
        contextDir: path.dirname(rawResolvedPath),
        dockerfile: path.basename(rawResolvedPath),
        buildArgs: projectArgs,
      };
    }

    if (!this.isExistingDir(rawResolvedPath)) {
      throw new Error(`Build context directory unavailable for '${project.slug}'`);
    }

    // 1. Respect explicit project.build_dockerfile when building from project's own context or when present
    if (
      project.build_dockerfile &&
      (rawResolvedPath === project.build_context ||
        this.isExistingFile(path.join(rawResolvedPath, project.build_dockerfile)))
    ) {
      if (this.isExistingFile(path.join(rawResolvedPath, project.build_dockerfile))) {
        return {
          contextDir: rawResolvedPath,
          dockerfile: project.build_dockerfile,
          buildArgs: projectArgs,
        };
      }
    }

    // 2. Standard root Dockerfile
    if (this.isExistingFile(path.join(rawResolvedPath, 'Dockerfile'))) {
      return { contextDir: rawResolvedPath, dockerfile: 'Dockerfile', buildArgs: projectArgs };
    }

    // 3. docker-compose.yml / compose.yml build target (handles build.context + build.dockerfile)
    const composeTarget = this.resolveComposeBuildTarget(rawResolvedPath, project);
    if (composeTarget) {
      return {
        contextDir: composeTarget.contextDir,
        dockerfile: composeTarget.dockerfile,
        buildArgs: { ...projectArgs, ...composeTarget.buildArgs },
      };
    }

    // 4. Variant Dockerfile at directory root (e.g. Dockerfile.prod, Dockerfile.api)
    const rootVariant = this.findDockerfileInDir(rawResolvedPath);
    if (rootVariant) {
      return { contextDir: rawResolvedPath, dockerfile: rootVariant, buildArgs: projectArgs };
    }

    // 5. Subdirectory Dockerfile (e.g. /projects/RAG-Pipe/api/Dockerfile)
    const skipDirs = new Set(['.git', 'node_modules', 'dist', 'build', 'vendor', '__pycache__', '.venv', 'venv']);
    const preferredSubdirs = ['api', 'app', 'web', 'server', 'backend', 'frontend', 'service'];
    try {
      const subdirs = fs
        .readdirSync(rawResolvedPath, { withFileTypes: true })
        .filter((e) => e.isDirectory() && !e.name.startsWith('.') && !skipDirs.has(e.name))
        .map((e) => e.name)
        .sort((a, b) => {
          const ia = preferredSubdirs.indexOf(a.toLowerCase());
          const ib = preferredSubdirs.indexOf(b.toLowerCase());
          if (ia !== -1 && ib !== -1) return ia - ib;
          if (ia !== -1) return -1;
          if (ib !== -1) return 1;
          return a.localeCompare(b);
        });

      for (const sub of subdirs) {
        const subPath = path.join(rawResolvedPath, sub);
        const subDf = this.findDockerfileInDir(subPath);
        if (subDf) {
          return { contextDir: subPath, dockerfile: subDf, buildArgs: projectArgs };
        }
      }
    } catch {
      // Ignore unreadable subdirs
    }

    let entriesPreview = '';
    try {
      const list = fs
        .readdirSync(rawResolvedPath)
        .filter((n) => !n.startsWith('.'))
        .slice(0, 12);
      if (list.length > 0) entriesPreview = ` (found: ${list.join(', ')})`;
    } catch {
      // ignore
    }

    throw new Error(
      `No Dockerfile found in build directory '${rawResolvedPath}'${entriesPreview}. Point Build Directory Path to the subdirectory containing a Dockerfile or add a Dockerfile / docker-compose.yml build config.`,
    );
  }

  async verifyBuildPath(params: {
    buildContextPath: string;
    projectSlug?: string;
  }): Promise<BuildPathVerificationResult> {
    const rawPath = params.buildContextPath.trim();
    const project = params.projectSlug ? this.getProjectBySlug(params.projectSlug) : undefined;
    const projectOrFallback: ProjectRow = project || {
      id: 'verify-preview',
      slug: params.projectSlug || 'app',
      name: params.projectSlug || 'app',
      prod_domain: null,
      preprod_domain: null,
      prod_port: 8100,
      preprod_port: 9100,
      container_port: 80,
      healthcheck_path: '/',
      smoke_cmd: null,
      env_json: '{}',
      volumes_json: '[]',
      network_name: 'apps_proxy_net',
      active_slot: null,
      warm_slot: null,
      active_deployment_id: null,
      warm_deployment_id: null,
      build_args_json: '{}',
    };

    if (!rawPath) {
      return {
        valid: false,
        status: 'invalid',
        requestedPath: rawPath,
        resolvedPath: null,
        resolutionMode: 'not_found',
        resolvedTarget: null,
        checksums: {
          algorithm: 'sha256',
          contextChecksum: null,
          configChecksum: null,
          fileCount: 0,
          totalSizeBytes: 0,
          ignoredCount: 0,
          files: [],
        },
        checks: [
          {
            id: 'path-empty',
            category: 'files',
            status: 'fail',
            title: 'Build Directory Path is empty',
            detail: 'Enter a directory or Dockerfile path to verify.',
          },
        ],
        summary: { passed: 0, warnings: 0, failed: 1 },
        verifiedAt: new Date().toISOString(),
      };
    }

    let resolvedPath: string | null = null;
    let resolutionMode: 'direct' | 'projects_root' | 'docker_host_mount' = 'direct';
    let cleanupDir: string | null = null;

    try {
      const local = this.resolveMappedPathWithMode(rawPath);
      if (local) {
        resolvedPath = local.resolvedPath;
        resolutionMode = local.mode;
      } else if (rawPath.startsWith('/')) {
        const fromHost = await this.fetchHostContextViaDocker(rawPath);
        if (fromHost) {
          resolvedPath = fromHost.resolvedPath;
          cleanupDir = fromHost.cleanupDir;
          resolutionMode = 'docker_host_mount';
        }
      }

      if (!resolvedPath) {
        return {
          valid: false,
          status: 'invalid',
          requestedPath: rawPath,
          resolvedPath: null,
          resolutionMode: 'not_found',
          resolvedTarget: null,
          checksums: {
            algorithm: 'sha256',
            contextChecksum: null,
            configChecksum: null,
            fileCount: 0,
            totalSizeBytes: 0,
            ignoredCount: 0,
            files: [],
          },
          checks: [
            {
              id: 'path-not-found',
              category: 'files',
              status: 'fail',
              title: 'Build path not found',
              detail: `Build directory path '${rawPath}' was not found (checked direct path, under ${this.config.projectsRoot || 'PROJECTS_ROOT'}, and host Docker mount).`,
            },
          ],
          summary: { passed: 0, warnings: 0, failed: 1 },
          verifiedAt: new Date().toISOString(),
        };
      }

      let target: { contextDir: string; dockerfile: string; buildArgs: Record<string, string> } | null = null;
      let targetError: string | undefined;
      try {
        target = this.resolveBuildTarget(resolvedPath, projectOrFallback);
      } catch (err) {
        targetError = err instanceof Error ? err.message : 'Unable to resolve build target';
      }

      const runtimeDefaults = target
        ? this.extractBuildDirRuntimeDefaults(
            this.isExistingDir(resolvedPath) ? resolvedPath : target.contextDir,
            projectOrFallback,
            path.join(target.contextDir, target.dockerfile),
          )
        : undefined;

      const result = verifyResolvedBuildDirectory({
        requestedPath: rawPath,
        resolvedPath,
        resolutionMode,
        project,
        target,
        targetError,
        runtimeDefaults,
      });

      if (cleanupDir) {
        const normalizedReq =
          path.posix.normalize(rawPath.replace(/\\/g, '/')).replace(/\/+$/, '') || '/';
        const baseLocalDir = this.isExistingFile(resolvedPath)
          ? path.dirname(resolvedPath)
          : resolvedPath;
        result.resolvedPath = normalizedReq;
        if (result.resolvedTarget && target) {
          const relSub = path.relative(baseLocalDir, target.contextDir).replace(/\\/g, '/');
          result.resolvedTarget.contextDir =
            relSub && relSub !== '.'
              ? path.posix.join(
                  this.isExistingFile(resolvedPath)
                    ? path.posix.dirname(normalizedReq)
                    : normalizedReq,
                  relSub,
                )
              : this.isExistingFile(resolvedPath)
                ? path.posix.dirname(normalizedReq)
                : normalizedReq;
        }
      }

      return result;
    } finally {
      if (cleanupDir) {
        fs.rmSync(cleanupDir, { recursive: true, force: true });
      }
    }
  }

  private async buildProjectImage(
    deploymentId: string,
    project: ProjectRow,
    imageRef: string,
    resolvedContextDir?: string,
    expectedChecksums?: { contextChecksum?: string; configChecksum?: string },
  ): Promise<{
    env: Record<string, string>;
    containerPort?: number;
    healthcheckPath?: string;
    volumes: string[];
  }> {
    const rawContext = resolvedContextDir || this.resolveBuildContext(project);
    if (!rawContext) {
      throw new Error(`Build context directory unavailable for '${project.slug}'`);
    }

    const target = this.resolveBuildTarget(rawContext, project);
    const { contextDir, dockerfile, buildArgs } = target;
    const runtimeDefaults = this.extractBuildDirRuntimeDefaults(
      this.isExistingDir(rawContext) ? rawContext : contextDir,
      project,
      path.join(contextDir, dockerfile),
    );

    const verification = verifyResolvedBuildDirectory({
      requestedPath: rawContext,
      resolvedPath: rawContext,
      resolutionMode: 'direct',
      project,
      target,
      runtimeDefaults,
    });

    if (
      expectedChecksums?.contextChecksum &&
      verification.checksums.contextChecksum !== expectedChecksums.contextChecksum
    ) {
      throw new Error(
        `Build context checksum mismatch: expected ${expectedChecksums.contextChecksum.slice(0, 12)}, got ${(verification.checksums.contextChecksum || 'none').slice(0, 12)}. Re-verify Build Directory Path before deploying.`,
      );
    }
    if (
      expectedChecksums?.configChecksum &&
      verification.checksums.configChecksum !== expectedChecksums.configChecksum
    ) {
      throw new Error(
        `Build config checksum mismatch: expected ${expectedChecksums.configChecksum.slice(0, 12)}, got ${(verification.checksums.configChecksum || 'none').slice(0, 12)}. Re-verify Build Directory Path before deploying.`,
      );
    }

    this.updateStatus(deploymentId, 'building');
    this.emitDeploymentEvent(deploymentId, 'preprod.building', {
      imageRef,
      contextDir,
      dockerfile,
      contextChecksum: verification.checksums.contextChecksum,
      configChecksum: verification.checksums.configChecksum,
      message: `Building image ${imageRef} from ${dockerfile} (sha256:${(verification.checksums.contextChecksum || '').slice(0, 12)})...`,
    });

    const tarStream = this.createTarFromContext(contextDir);
    const stream = await this.docker.buildImage(tarStream, {
      t: imageRef,
      dockerfile,
      buildargs: Object.keys(buildArgs).length > 0 ? buildArgs : undefined,
    });

    try {
      await new Promise<void>((resolve, reject) => {
        let buildErr: string | undefined;
        this.docker.modem.followProgress(
          stream,
          (err) => {
            if (err) reject(err);
            else if (buildErr) reject(new Error(buildErr));
            else resolve();
          },
          (ev: { error?: string }) => {
            if (ev.error) buildErr = ev.error;
          },
        );
      });

      this.emitDeploymentEvent(deploymentId, 'preprod.building', {
        imageRef,
        status: 'succeeded',
        message: `Image ${imageRef} built successfully.`,
      });
      return runtimeDefaults;
    } catch (err) {
      const errMsg = err instanceof Error ? err.message : 'Image build failed';
      this.emitDeploymentEvent(deploymentId, 'preprod.building', {
        imageRef,
        status: 'failed',
        error: errMsg,
        message: `Image build failed: ${errMsg}`,
      });
      throw err;
    }
  }

  private async ensureImage(
    deploymentId: string,
    project: ProjectRow,
    imageRef: string,
    buildFromWorkspace?: boolean,
    buildContextPath?: string,
    expectedChecksums?: { contextChecksum?: string; configChecksum?: string },
  ): Promise<{
    imageRef: string;
    runtimeDefaults?: {
      env: Record<string, string>;
      containerPort?: number;
      healthcheckPath?: string;
      volumes: string[];
    };
  }> {
    const explicitDir = buildContextPath?.trim() || null;
    let resolvedBuild: { contextPath: string; cleanupDir: string | null } | null = null;

    try {
      if (buildFromWorkspace !== false || explicitDir) {
        resolvedBuild = await this.resolveBuildContextAsync(
          project,
          explicitDir,
          buildFromWorkspace === true,
        );
      }

      // Explicit local-build request: build on the server and never pull from a remote registry.
      if (buildFromWorkspace === true || (explicitDir && buildFromWorkspace !== false)) {
        if (!resolvedBuild) {
          throw new Error(
            `Build context not found for '${project.slug}' under ${this.config.projectsRoot}; cannot build on the server without pulling from registry.`,
          );
        }
        const runtimeDefaults = await this.buildProjectImage(
          deploymentId,
          project,
          imageRef,
          resolvedBuild.contextPath,
          expectedChecksums,
        );
        return { imageRef, runtimeDefaults };
      }

      // When a local codebase build context is configured and the caller did not explicitly opt out,
      // build on the fly on the server instead of pulling from a container registry.
      if (buildFromWorkspace !== false && resolvedBuild) {
        const runtimeDefaults = await this.buildProjectImage(
          deploymentId,
          project,
          imageRef,
          resolvedBuild.contextPath,
          expectedChecksums,
        );
        return { imageRef, runtimeDefaults };
      }
    } finally {
      if (resolvedBuild?.cleanupDir) {
        fs.rmSync(resolvedBuild.cleanupDir, { recursive: true, force: true });
      }
    }

    try {
      await this.docker.getImage(imageRef).inspect();
      return { imageRef };
    } catch {
      // If caller left the bare slug or placeholder ':preprod' tag on a Docker-only project,
      // check whether the project's discovered container image already exists locally.
      const isPlaceholderRef =
        imageRef === project.slug || imageRef === `${project.slug}:preprod`;
      if (isPlaceholderRef && project.default_image && project.default_image !== imageRef) {
        try {
          await this.docker.getImage(project.default_image).inspect();
          return { imageRef: project.default_image };
        } catch {
          // Continue to registry pull attempt
        }
      }

      this.emitDeploymentEvent(deploymentId, 'preprod.pulling', {
        imageRef,
        message: `Pulling image ${imageRef}...`,
      });
      try {
        const stream = await this.docker.pull(imageRef);
        await new Promise<void>((resolve, reject) => {
          this.docker.modem.followProgress(stream, (err) => {
            if (err) reject(err);
            else resolve();
          });
        });
        return { imageRef };
      } catch (err) {
        const pullErr = err instanceof Error ? err.message : 'Image pull failed';
        if (!resolvedBuild) {
          const hint = project.default_image
            ? ` Detected container image: '${project.default_image}'.`
            : '';
          throw new Error(
            `${pullErr} — No workspace Dockerfile/docker-compose.yml was found for '${project.slug}' under ${this.config.projectsRoot}, and '${imageRef}' is not present locally.${hint} Specify an existing local/registry image or mount the project directory under PROJECTS_HOST_PATH.`,
          );
        }
        throw err;
      }
    }
  }

  private updateStatus(
    deploymentId: string,
    status: DeploymentStatus,
    fields: Record<string, unknown> = {},
  ): void {
    const sets = ['status = ?', `updated_at = datetime('now')`];
    const values: unknown[] = [status];
    for (const [col, val] of Object.entries(fields)) {
      sets.push(`${col} = ?`);
      values.push(val);
    }
    values.push(deploymentId);
    this.db.prepare(`UPDATE deployments SET ${sets.join(', ')} WHERE id = ?`).run(...values);
  }

  private async runPreprodPipeline(
    deploymentId: string,
    project: ProjectRow,
    imageRef: string,
    smokeCmd?: string,
    buildFromWorkspace?: boolean,
    buildContextPath?: string,
    expectedContextChecksum?: string,
    expectedConfigChecksum?: string,
  ): Promise<void> {
    const targetSlot: 'blue' | 'green' = project.active_slot === 'blue' ? 'green' : 'blue';
    const containerName = `dli-${project.slug}-${targetSlot}`;

    try {
      await this.ensureNetwork(project.network_name);
      const { imageRef: effectiveImageRef, runtimeDefaults } = await this.ensureImage(
        deploymentId,
        project,
        imageRef,
        buildFromWorkspace,
        buildContextPath,
        {
          contextChecksum: expectedContextChecksum,
          configChecksum: expectedConfigChecksum,
        },
      );

      const resolvedContainerPort =
        project.container_port === 80 && runtimeDefaults?.containerPort
          ? runtimeDefaults.containerPort
          : project.container_port;
      const resolvedHealthcheckPath =
        project.healthcheck_path === '/' && runtimeDefaults?.healthcheckPath
          ? runtimeDefaults.healthcheckPath
          : project.healthcheck_path;

      if (
        resolvedContainerPort !== project.container_port ||
        resolvedHealthcheckPath !== project.healthcheck_path
      ) {
        this.db
          .prepare(
            `UPDATE projects SET container_port = ?, healthcheck_path = ?, updated_at = datetime('now') WHERE id = ?`,
          )
          .run(resolvedContainerPort, resolvedHealthcheckPath, project.id);
      }

      const effectiveProject: ProjectRow = {
        ...project,
        container_port: resolvedContainerPort,
        healthcheck_path: resolvedHealthcheckPath,
      };

      this.updateStatus(deploymentId, 'preprod_starting');
      this.emitDeploymentEvent(deploymentId, 'preprod.starting', {
        containerName,
        targetSlot,
        imageRef: effectiveImageRef,
      });

      // Remove any stale container occupying the target slot
      try {
        const old = this.docker.getContainer(containerName);
        await old.remove({ force: true });
      } catch {
        // Not present
      }

      const projectEnvObj = JSON.parse(project.env_json || '{}') as Record<string, string>;
      const envObj = {
        ...(runtimeDefaults?.env || {}),
        ...projectEnvObj,
      };
      const envList = Object.entries({
        ...envObj,
        DLI_ENV: 'preprod',
        DLI_SLOT: targetSlot,
        DLI_DEPLOYMENT_ID: deploymentId,
      }).map(([k, v]) => `${k}=${v}`);

      const projectBinds = JSON.parse(project.volumes_json || '[]') as string[];
      const binds = projectBinds.length > 0 ? projectBinds : runtimeDefaults?.volumes || [];
      const useCaddyProxy = Boolean(this.config.caddyAdminUrl);

      const container = await this.docker.createContainer({
        name: containerName,
        Image: effectiveImageRef,
        Env: envList,
        Labels: {
          'dli.managed': 'true',
          'dli.project': effectiveProject.slug,
          'dli.slot': targetSlot,
          'dli.env': 'preprod',
          'dli.deployment_id': deploymentId,
        },
        ExposedPorts: { [`${effectiveProject.container_port}/tcp`]: {} },
        HostConfig: {
          Binds: binds,
          NetworkMode: effectiveProject.network_name,
          // When Caddy manages ingress on apps_proxy_net, containers must NOT bind host ports
          // because Caddy already owns the published 8080-8099 / 9080-9099 port ranges.
          ...(useCaddyProxy
            ? {}
            : {
                PortBindings: {
                  [`${effectiveProject.container_port}/tcp`]: [
                    { HostPort: String(effectiveProject.preprod_port) },
                  ],
                },
              }),
          RestartPolicy: { Name: 'unless-stopped' },
        },
      });

      await container.start();
      const containerId = container.id;

      // Also connect to any existing project compose network (e.g. crm_network / <slug>_default)
      // so dependencies like database/redis remain reachable in Preprod & Prod!
      try {
        const allContainers = await this.docker.listContainers({ all: true });
        const siblingNets = new Set<string>();
        for (const c of allContainers) {
          const cName = (c.Names?.[0] || '').replace(/^\//, '');
          const labels = c.Labels || {};
          const belongsToProject =
            labels['dli.project'] === effectiveProject.slug ||
            labels['com.docker.compose.project'] === effectiveProject.slug ||
            cName.startsWith(`${effectiveProject.slug}_`) ||
            cName.startsWith(`${effectiveProject.slug}-`) ||
            cName.startsWith(`${effectiveProject.slug.split('-')[0]}_`);
          if (belongsToProject) {
            for (const netName of Object.keys(c.NetworkSettings?.Networks || {})) {
              if (
                netName &&
                netName !== effectiveProject.network_name &&
                netName !== 'bridge' &&
                netName !== 'host'
              ) {
                siblingNets.add(netName);
              }
            }
          }
        }
        for (const extraNet of siblingNets) {
          await this.docker.getNetwork(extraNet).connect({ Container: containerId }).catch(() => {});
        }
      } catch {
        // Non-fatal if network listing fails in mock/restricted mode
      }

      this.updateStatus(deploymentId, 'validating', {
        preprod_container_id: containerId,
        preprod_container_name: containerName,
      });

      await this.logManager.attachContainer(containerId, containerName);

      // Register isolated Preprod route on Caddy
      await this.caddy.upsertRoute({
        routeId: `dli_${effectiveProject.slug}_preprod`,
        listenPort: effectiveProject.preprod_port,
        hostMatch: effectiveProject.preprod_domain,
        upstreamHost: containerName,
        upstreamPort: effectiveProject.container_port,
        healthPath: effectiveProject.healthcheck_path,
      });

      // 1. Docker HEALTHCHECK + Container Running Check
      const healthSummary = await this.waitForContainerHealth(
        deploymentId,
        containerId,
        containerName,
        effectiveProject,
      );
      this.emitDeploymentEvent(deploymentId, 'preprod.healthcheck', healthSummary);

      if (!healthSummary.healthy) {
        throw new Error(`Preprod healthcheck failed: ${healthSummary.reason}`);
      }

      // 2. Optional smoke/test command in ephemeral container on same network
      let testSummary: Record<string, unknown> = {
        executed: false,
        passed: true,
        output: 'No custom smoke test command configured; HTTP probe succeeded.',
      };
      if (smokeCmd) {
        testSummary = await this.runSmokeContainer(
          deploymentId,
          effectiveImageRef,
          smokeCmd,
          effectiveProject.network_name,
          containerName,
          effectiveProject.container_port,
        );
        this.emitDeploymentEvent(deploymentId, 'preprod.testing', testSummary);
        if (!testSummary.passed) {
          throw new Error(`Preprod smoke test failed (exitCode=${testSummary.exitCode})`);
        }
      } else {
        this.emitDeploymentEvent(deploymentId, 'preprod.testing', testSummary);
      }

      // 3. Soak check & Crash Report verification
      if (this.config.preprodSoakSeconds > 0) {
        await new Promise((r) => setTimeout(r, this.config.preprodSoakSeconds * 1000));
      }
      const crashes = this.crashWatcher.listCrashReports(20, deploymentId);
      if (crashes.length > 0) {
        this.emitDeploymentEvent(deploymentId, 'preprod.crash_report', {
          crashes,
          message: `${crashes.length} crash report(s) detected in preprod`,
        });
        throw new Error(`Preprod crash detected: ${crashes[0].reason}`);
      }

      this.updateStatus(deploymentId, 'awaiting_approval', {
        health_summary_json: JSON.stringify(healthSummary),
        test_summary_json: JSON.stringify(testSummary),
      });

      const previewUrl = project.preprod_domain
        ? `http://${project.preprod_domain}`
        : `http://${this.config.publicHost}:${project.preprod_port}`;

      this.emitDeploymentEvent(deploymentId, 'deployment.awaiting_approval', {
        deploymentId,
        projectSlug: project.slug,
        previewUrl,
        healthSummary,
        testSummary,
        crashCount: 0,
        message: 'Preprod validated cleanly. Waiting for authenticated user approval.',
      });
    } catch (err) {
      const errorMessage = err instanceof Error ? err.message : 'Preprod deployment failed';
      this.updateStatus(deploymentId, 'failed', { error_message: errorMessage });

      // Only record a crash report if the container actually exited, OOM'd, or failed Docker HEALTHCHECK
      const dep = this.getDeployment(deploymentId);
      if (dep?.preprod_container_id && this.crashWatcher.listCrashReports(5, deploymentId).length === 0) {
        try {
          const ins = await this.docker.getContainer(dep.preprod_container_id).inspect();
          const exitedOrUnhealthy =
            !ins.State?.Running ||
            ins.State?.OOMKilled ||
            ins.State?.Health?.Status === 'unhealthy';
          if (exitedOrUnhealthy) {
            await this.crashWatcher.recordCrashFromContainer({
              containerId: dep.preprod_container_id,
              containerName,
              exitCode: ins.State?.ExitCode ?? null,
              oomKilled: Boolean(ins.State?.OOMKilled),
              reason: errorMessage,
              deploymentId,
            });
          }
        } catch {
          // Container missing
        }
      }

      const crashReports = this.crashWatcher.listCrashReports(5, deploymentId);
      if (crashReports.length > 0) {
        this.emitDeploymentEvent(deploymentId, 'preprod.crash_report', {
          crashes: crashReports,
        });
      }

      this.emitDeploymentEvent(deploymentId, 'deployment.failed', {
        deploymentId,
        error: errorMessage,
        crashReports,
      });
    }
  }

  private async waitForContainerHealth(
    deploymentId: string,
    containerId: string,
    containerName: string,
    project: ProjectRow,
  ): Promise<{ healthy: boolean; status: string; reason: string; httpStatus?: number }> {
    const deadline = Date.now() + 45_000;
    const probeTarget = this.config.caddyAdminUrl
      ? `http://${containerName}:${project.container_port}${project.healthcheck_path}`
      : `http://127.0.0.1:${project.preprod_port}${project.healthcheck_path}`;
    let lastProbeDetail = 'no response yet';

    while (Date.now() < deadline) {
      const inspect = await this.docker.getContainer(containerId).inspect();
      if (!inspect.State?.Running) {
        return {
          healthy: false,
          status: inspect.State?.Status || 'exited',
          reason: `Container exited with code ${inspect.State?.ExitCode}`,
        };
      }

      const dockerHealth = inspect.State?.Health?.Status;
      if (dockerHealth === 'unhealthy') {
        return {
          healthy: false,
          status: 'unhealthy',
          reason: 'Docker HEALTHCHECK failed',
        };
      }

      // Only allow probe to fail quickly if a runtime fatal error is returned
      const probe = await this.probeRunner.probeHttp(probeTarget, 2500);
      if (probe.ok && (!dockerHealth || dockerHealth === 'healthy')) {
        return {
          healthy: true,
          status: 'healthy',
          httpStatus: probe.status,
          reason: `HTTP ${probe.status} OK on ${project.healthcheck_path}`,
        };
      }

      lastProbeDetail = probe.error
        ? probe.error
        : `HTTP ${probe.status}${probe.body ? ` (${probe.body.replace(/\s+/g, ' ').slice(0, 120)})` : ''}`;

      // If container returned HTTP 200 with a fatal application error (e.g. missing vendor/autoload.php),
      // fail fast rather than waiting 45s.
      if (probe.error && probe.error.startsWith('Runtime fatal error')) {
        return {
          healthy: false,
          status: 'fatal_response',
          httpStatus: probe.status,
          reason: probe.error,
        };
      }

      this.emitDeploymentEvent(deploymentId, 'preprod.healthcheck', {
        healthy: false,
        status: dockerHealth || 'probing',
        reason: lastProbeDetail,
      });
      await new Promise((r) => setTimeout(r, 1500));
    }

    return {
      healthy: false,
      status: 'timeout',
      reason: `Timed out waiting for readiness on ${project.healthcheck_path} (${lastProbeDetail})`,
    };
  }

  private async runSmokeContainer(
    deploymentId: string,
    imageRef: string,
    smokeCmd: string,
    networkName: string,
    preprodContainerName: string,
    containerPort: number,
  ): Promise<{ executed: boolean; passed: boolean; exitCode: number; output: string }> {
    const smokeContainer = await this.docker.createContainer({
      Image: imageRef,
      Cmd: ['sh', '-lc', smokeCmd],
      Env: [
        `PREPROD_HOST=${preprodContainerName}`,
        `PREPROD_PORT=${containerPort}`,
        `PREPROD_URL=http://${preprodContainerName}:${containerPort}`,
      ],
      Labels: {
        'dli.managed': 'true',
        'dli.ephemeral_smoke': 'true',
        'dli.deployment_id': deploymentId,
      },
      HostConfig: {
        NetworkMode: networkName,
        AutoRemove: false,
      },
    });

    try {
      await smokeContainer.start();
      const waitRes = (await smokeContainer.wait()) as { StatusCode: number };
      const rawLogs = (await smokeContainer.logs({
        stdout: true,
        stderr: true,
      })) as unknown as Buffer;
      const output = Buffer.isBuffer(rawLogs) ? rawLogs.toString('utf8').slice(-2000) : String(rawLogs);
      return {
        executed: true,
        passed: waitRes.StatusCode === 0,
        exitCode: waitRes.StatusCode,
        output,
      };
    } finally {
      await smokeContainer.remove({ force: true }).catch(() => {});
    }
  }

  async approveAndPromote(params: {
    deploymentId: string;
    approvedBy: string;
    ip?: string;
  }): Promise<DeploymentRow> {
    const dep = this.getDeployment(params.deploymentId);
    if (!dep) throw new Error('Deployment not found');
    if (dep.status !== 'awaiting_approval') {
      throw new Error(`Deployment is in '${dep.status}' state, expected 'awaiting_approval'`);
    }
    const project = this.db
      .prepare(`SELECT * FROM projects WHERE id = ?`)
      .get(dep.project_id) as ProjectRow;

    if (!dep.preprod_container_id || !dep.preprod_container_name) {
      throw new Error('Preprod container reference missing');
    }

    // Re-verify preprod container is running before promoting
    const inspect = await this.docker.getContainer(dep.preprod_container_id).inspect();
    if (!inspect.State?.Running) {
      this.updateStatus(dep.id, 'failed', { error_message: 'Preprod container stopped before approval' });
      throw new Error('Preprod container is no longer running');
    }

    this.updateStatus(dep.id, 'promoting');
    this.emitDeploymentEvent(dep.id, 'prod.promoting', {
      deploymentId: dep.id,
      projectSlug: project.slug,
      targetSlot: dep.target_slot,
      containerName: dep.preprod_container_name,
    });

    const previousSlot = project.active_slot;
    const previousDeployment = project.active_deployment_id
      ? this.getDeployment(project.active_deployment_id)
      : undefined;
    const previousContainerId = previousDeployment?.prod_container_id || null;

    // Atomic zero-downtime route swap in Caddy
    await this.caddy.upsertRoute({
      routeId: `dli_${project.slug}_prod`,
      listenPort: project.prod_port,
      hostMatch: project.prod_domain,
      upstreamHost: dep.preprod_container_name,
      upstreamPort: project.container_port,
      healthPath: project.healthcheck_path,
    });

    // Update project active/warm slots and deployment status
    this.db
      .prepare(
        `UPDATE projects
         SET active_slot = ?, active_deployment_id = ?, warm_slot = ?, warm_deployment_id = ?, updated_at = datetime('now')
         WHERE id = ?`,
      )
      .run(
        dep.target_slot,
        dep.id,
        previousSlot,
        project.active_deployment_id,
        project.id,
      );

    this.updateStatus(dep.id, 'deployed', {
      prod_container_id: dep.preprod_container_id,
      previous_container_id: previousContainerId,
      approved_by: params.approvedBy,
      approved_at: new Date().toISOString(),
    });

    writeAuditLog(this.db, {
      actorType: 'user',
      actorId: params.approvedBy,
      actorLabel: params.approvedBy,
      action: 'deployment.approved_promoted',
      target: `${project.slug}:${dep.id}`,
      metadata: {
        targetSlot: dep.target_slot,
        previousSlot,
        imageRef: dep.image_ref,
      },
      ip: params.ip,
    });

    const prodUrl = project.prod_domain
      ? `http://${project.prod_domain}`
      : `http://${this.config.publicHost}:${project.prod_port}`;

    this.emitDeploymentEvent(dep.id, 'prod.healthy', {
      deploymentId: dep.id,
      projectSlug: project.slug,
      prodUrl,
      activeSlot: dep.target_slot,
      warmRollbackAvailable: Boolean(previousContainerId),
      message: 'Production traffic switched atomically with zero downtime.',
    });

    return this.getDeployment(dep.id)!;
  }

  async rejectDeployment(params: {
    deploymentId: string;
    rejectedBy: string;
    reason?: string;
    ip?: string;
  }): Promise<DeploymentRow> {
    const dep = this.getDeployment(params.deploymentId);
    if (!dep) throw new Error('Deployment not found');
    if (dep.status !== 'awaiting_approval') {
      throw new Error(`Cannot reject deployment in '${dep.status}' state`);
    }

    if (dep.preprod_container_id) {
      await this.docker.getContainer(dep.preprod_container_id).remove({ force: true }).catch(() => {});
    }

    this.updateStatus(dep.id, 'rejected', {
      approved_by: params.rejectedBy,
      approved_at: new Date().toISOString(),
      error_message: params.reason || 'Rejected by reviewer',
    });

    writeAuditLog(this.db, {
      actorType: 'user',
      actorId: params.rejectedBy,
      actorLabel: params.rejectedBy,
      action: 'deployment.rejected',
      target: dep.id,
      metadata: { reason: params.reason },
      ip: params.ip,
    });

    this.emitDeploymentEvent(dep.id, 'deployment.rejected', {
      deploymentId: dep.id,
      rejectedBy: params.rejectedBy,
      reason: params.reason || 'Rejected by reviewer',
    });

    return this.getDeployment(dep.id)!;
  }

  async rollbackProject(params: {
    projectId: string;
    triggeredBy: string;
    reason?: string;
    ip?: string;
  }): Promise<{ project: ProjectRow; restoredDeploymentId: string }> {
    const project = this.db
      .prepare(`SELECT * FROM projects WHERE id = ?`)
      .get(params.projectId) as ProjectRow | undefined;
    if (!project) throw new Error('Project not found');
    if (!project.warm_deployment_id || !project.warm_slot) {
      throw new Error('No warm previous production deployment available for instant rollback');
    }

    const warmDep = this.getDeployment(project.warm_deployment_id);
    if (!warmDep || !warmDep.prod_container_id) {
      throw new Error('Warm rollback container record not found');
    }

    const warmContainerName = warmDep.preprod_container_name || `dli-${project.slug}-${project.warm_slot}`;
    const container = this.docker.getContainer(warmDep.prod_container_id);
    const inspect = await container.inspect();
    if (!inspect.State?.Running) {
      await container.start();
    }

    // Atomic reverse cutover back to warm container
    await this.caddy.upsertRoute({
      routeId: `dli_${project.slug}_prod`,
      listenPort: project.prod_port,
      hostMatch: project.prod_domain,
      upstreamHost: warmContainerName,
      upstreamPort: project.container_port,
      healthPath: project.healthcheck_path,
    });

    const currentActiveDepId = project.active_deployment_id;
    const currentActiveSlot = project.active_slot;

    this.db
      .prepare(
        `UPDATE projects
         SET active_slot = ?, active_deployment_id = ?, warm_slot = ?, warm_deployment_id = ?, updated_at = datetime('now')
         WHERE id = ?`,
      )
      .run(
        project.warm_slot,
        warmDep.id,
        currentActiveSlot,
        currentActiveDepId,
        project.id,
      );

    if (currentActiveDepId) {
      this.updateStatus(currentActiveDepId, 'rolled_back', {
        error_message: params.reason || `Rolled back by ${params.triggeredBy}`,
      });
      this.emitDeploymentEvent(currentActiveDepId, 'deployment.rolled_back', {
        deploymentId: currentActiveDepId,
        restoredDeploymentId: warmDep.id,
        restoredSlot: project.warm_slot,
        triggeredBy: params.triggeredBy,
        reason: params.reason || 'Manual instant reversal',
      });
    }

    writeAuditLog(this.db, {
      actorType: 'user',
      actorId: params.triggeredBy,
      actorLabel: params.triggeredBy,
      action: 'deployment.rolled_back',
      target: `${project.slug}:${currentActiveDepId || 'unknown'}->${warmDep.id}`,
      metadata: { reason: params.reason, restoredSlot: project.warm_slot },
      ip: params.ip,
    });

    const updatedProject = this.db
      .prepare(`SELECT * FROM projects WHERE id = ?`)
      .get(project.id) as ProjectRow;
    return { project: updatedProject, restoredDeploymentId: warmDep.id };
  }
}
