import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type Docker from 'dockerode';
import YAML from 'yaml';
import type { AppConfig } from '../config.js';
import type { DbInstance } from '../db/schema.js';

export interface DiscoveredProject {
  slug: string;
  name: string;
  aliases?: string[];
  source: 'auto-workspace' | 'auto-docker';
  configPath: string | null;
  detectedFiles: string[];
  prodDomain: string | null;
  preprodDomain: string | null;
  prodPort: number | null;
  preprodPort: number | null;
  containerPort: number;
  healthcheckPath: string;
  smokeCmd: string | null;
  env: Record<string, string>;
  volumes: string[];
  networkName: string;
  buildContext: string | null;
  buildDockerfile: string | null;
  buildArgs: Record<string, string>;
  defaultImage: string | null;
}

const INFRA_IMAGE_PATTERN = /^(mysql|postgres|mariadb|redis|mongo|memcached|rabbitmq|phpmyadmin|adminer|mailhog|minio|qdrant|chromadb|weaviate|milvus|elasticsearch|opensearch)(:|$|\/)/i;
const PRIMARY_ROLE_PATTERN = /(^|[-_])(web|app|api|server|backend|frontend)([-_]|$)/i;
const WORKER_ROLE_PATTERN = /(^|[-_])(worker|celery|beat|scheduler|cron|queue|migrator)([-_]|$)/i;

function containerRoleScore(c: Docker.ContainerInfo): number {
  if (INFRA_IMAGE_PATTERN.test(c.Image || '')) return -10;
  const service = c.Labels?.['com.docker.compose.service'] || '';
  const name = (c.Names?.[0] || '').replace(/^\//, '');
  const labelText = `${service} ${name} ${c.Image || ''}`;
  const hasPort = (c.Ports || []).some((p) => p.PrivatePort) ? 4 : 0;
  const isPrimary = PRIMARY_ROLE_PATTERN.test(labelText) ? 2 : 0;
  const isWorker = WORKER_ROLE_PATTERN.test(labelText) ? -1 : 0;
  return hasPort + isPrimary + isWorker;
}

function pickPrimaryDockerContainer(
  containers: Docker.ContainerInfo[],
): Docker.ContainerInfo | undefined {
  if (containers.length === 0) return undefined;
  return [...containers].sort((a, b) => containerRoleScore(b) - containerRoleScore(a))[0];
}

export function extractProjectGroup(
  containerName: string,
  labels: Record<string, string> = {},
): string {
  if (labels['dli.project']) return labels['dli.project'];
  if (labels['com.docker.compose.project']) return labels['com.docker.compose.project'];

  const clean = containerName.replace(/^\//, '').trim();
  if (!clean) return 'standalone';

  // Group by initial project name prefix (e.g. crm_web -> crm, crm-mysql -> crm, dli_caddy -> dli)
  const match = clean.match(/^([a-z0-9]+)[_-].+$/i);
  if (match && match[1]) {
    return match[1].toLowerCase();
  }
  return 'standalone';
}

function slugify(input: string): string {
  return input
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '') || 'project';
}

function parseDotEnvFile(filePath: string): Record<string, string> {
  if (!fs.existsSync(filePath)) return {};
  const content = fs.readFileSync(filePath, 'utf8');
  const vars: Record<string, string> = {};
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const eqIdx = line.indexOf('=');
    if (eqIdx === -1) continue;
    const key = line.slice(0, eqIdx).trim();
    let val = line.slice(eqIdx + 1).trim();
    if (
      (val.startsWith('"') && val.endsWith('"')) ||
      (val.startsWith("'") && val.endsWith("'"))
    ) {
      val = val.slice(1, -1);
    }
    vars[key] = val;
  }
  return vars;
}

function interpolateEnv(value: string, envMap: Record<string, string>): string {
  return value.replace(/\$\{([A-Za-z0-9_]+)(?::-([^}]*))?\}/g, (_m, key: string, fallback?: string) => {
    if (envMap[key] !== undefined && envMap[key] !== '') return envMap[key];
    return fallback ?? '';
  });
}

function parseDockerfile(filePath: string): {
  exposedPort?: number;
  healthcheckPath?: string;
} {
  if (!fs.existsSync(filePath)) return {};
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

function pickPrimaryService(services: Record<string, Record<string, unknown>>): [string, Record<string, unknown>] | null {
  const entries = Object.entries(services);
  if (entries.length === 0) return null;

  const preferredNames = ['web', 'app', 'api', 'server', 'backend', 'frontend'];
  for (const pref of preferredNames) {
    const found = entries.find(([k]) => k.toLowerCase() === pref);
    if (found) return found;
  }
  const withBuildAndPorts = entries.find(([, svc]) => svc.build && svc.ports);
  if (withBuildAndPorts) return withBuildAndPorts;
  const withPorts = entries.find(([, svc]) => Array.isArray(svc.ports) && svc.ports.length > 0);
  if (withPorts) return withPorts;
  return entries[0];
}

function parsePortMapping(rawPort: unknown, envMap: Record<string, string>): { hostPort?: number; containerPort?: number } {
  if (typeof rawPort === 'number') {
    return { hostPort: rawPort, containerPort: rawPort };
  }
  if (typeof rawPort === 'string') {
    const resolved = interpolateEnv(rawPort, envMap).replace(/\/(tcp|udp)$/i, '');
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

export class ProjectDiscoveryService {
  constructor(
    private db: DbInstance,
    private docker: Docker,
    private config: AppConfig,
  ) {}

  scanProjectDirectory(dirPath: string): DiscoveredProject | null {
    const dirName = path.basename(dirPath);
    if (dirName === 'docker-logging-infra' || dirName.startsWith('.') || dirName === 'node_modules') {
      return null;
    }

    const candidates = [
      'dockerops.json',
      'dockerops.yml',
      'dockerops.yaml',
      'docker-compose.yml',
      'docker-compose.yaml',
      'compose.yml',
      'compose.yaml',
      'Dockerfile',
    ];
    const detectedFiles = candidates.filter((f) => fs.existsSync(path.join(dirPath, f)));
    if (fs.existsSync(path.join(dirPath, '.env'))) detectedFiles.push('.env');
    else if (fs.existsSync(path.join(dirPath, '.env.example'))) detectedFiles.push('.env.example');

    if (
      !detectedFiles.some((f) =>
        ['dockerops.json', 'dockerops.yml', 'dockerops.yaml', 'docker-compose.yml', 'docker-compose.yaml', 'compose.yml', 'compose.yaml', 'Dockerfile'].includes(f),
      )
    ) {
      return null;
    }

    // Load env defaults from .env or .env.example
    const envVars = {
      ...parseDotEnvFile(path.join(dirPath, '.env.example')),
      ...parseDotEnvFile(path.join(dirPath, '.env')),
    };

    let slug = slugify(dirName);
    let name = dirName;
    const aliases = new Set<string>();
    let prodDomain: string | null = null;
    let preprodDomain: string | null = null;
    let prodPort: number | null = null;
    let preprodPort: number | null = null;
    let containerPort = 80;
    let healthcheckPath = '/';
    let smokeCmd: string | null = null;
    let env: Record<string, string> = { ...envVars };
    let volumes: string[] = [];
    let networkName = this.config.caddyProxyNetwork;
    let buildContext: string | null = fs.existsSync(path.join(dirPath, 'Dockerfile')) ? dirPath : null;
    let buildDockerfile: string | null = fs.existsSync(path.join(dirPath, 'Dockerfile')) ? 'Dockerfile' : null;
    const buildArgs: Record<string, string> = {};
    let defaultImage: string | null = null;

    // 1. Parse Dockerfile if present
    const dfInfo = parseDockerfile(path.join(dirPath, 'Dockerfile'));
    if (dfInfo.exposedPort) containerPort = dfInfo.exposedPort;
    if (dfInfo.healthcheckPath) healthcheckPath = dfInfo.healthcheckPath;

    // Auto-detect Laravel 11/12 health endpoint if bootstrap/app.php configures health: '/up'
    const laravelBootstrap = path.join(dirPath, 'bootstrap', 'app.php');
    if (healthcheckPath === '/' && fs.existsSync(laravelBootstrap)) {
      const bootContent = fs.readFileSync(laravelBootstrap, 'utf8');
      const healthMatch = bootContent.match(/health:\s*['"]([^'"]+)['"]/);
      if (healthMatch && healthMatch[1]) {
        healthcheckPath = healthMatch[1];
      }
    }

    // 2. Parse compose file if present
    const composeFile = ['docker-compose.yml', 'docker-compose.yaml', 'compose.yml', 'compose.yaml'].find(
      (f) => fs.existsSync(path.join(dirPath, f)),
    );
    if (composeFile) {
      try {
        const parsed = YAML.parse(
          fs.readFileSync(path.join(dirPath, composeFile), 'utf8'),
        ) as {
          name?: string;
          services?: Record<string, Record<string, unknown>>;
        } | null;

        if (parsed?.name) {
          slug = slugify(parsed.name);
          name = parsed.name;
        }

        if (parsed?.services) {
          for (const svc of Object.values(parsed.services)) {
            if (typeof svc.container_name === 'string') {
              const g = extractProjectGroup(svc.container_name, {});
              if (g !== 'standalone') aliases.add(slugify(g));
            }
          }
          const primary = pickPrimaryService(parsed.services);
          if (primary) {
            const [, svc] = primary;
            if (typeof svc.image === 'string' && svc.image.trim()) {
              defaultImage = interpolateEnv(svc.image.trim(), envVars);
            }
            if (svc.build) {
              if (typeof svc.build === 'string') {
                buildContext = path.resolve(dirPath, svc.build);
                buildDockerfile = 'Dockerfile';
              } else if (typeof svc.build === 'object') {
                const b = svc.build as {
                  context?: string;
                  dockerfile?: string;
                  args?: Record<string, unknown> | string[];
                };
                buildContext = path.resolve(dirPath, b.context || '.');
                buildDockerfile = b.dockerfile || 'Dockerfile';
                if (b.args && typeof b.args === 'object') {
                  if (Array.isArray(b.args)) {
                    for (const item of b.args) {
                      const s = String(item);
                      const idx = s.indexOf('=');
                      if (idx > 0) {
                        buildArgs[s.slice(0, idx)] = interpolateEnv(s.slice(idx + 1), envVars);
                      }
                    }
                  } else {
                    for (const [k, v] of Object.entries(b.args)) {
                      buildArgs[k] = interpolateEnv(String(v ?? ''), envVars);
                    }
                  }
                }
              }
            }
            if (Array.isArray(svc.ports) && svc.ports.length > 0) {
              const mapping = parsePortMapping(svc.ports[0], envVars);
              if (mapping.containerPort) containerPort = mapping.containerPort;
              if (mapping.hostPort) prodPort = mapping.hostPort;
            }
            if (svc.environment && typeof svc.environment === 'object') {
              if (Array.isArray(svc.environment)) {
                for (const item of svc.environment) {
                  const s = String(item);
                  const idx = s.indexOf('=');
                  if (idx > 0) {
                    env[s.slice(0, idx)] = interpolateEnv(s.slice(idx + 1), envVars);
                  }
                }
              } else {
                for (const [k, v] of Object.entries(svc.environment as Record<string, unknown>)) {
                  env[k] = interpolateEnv(String(v ?? ''), envVars);
                }
              }
            }
            if (Array.isArray(svc.volumes)) {
              volumes = svc.volumes
                .map((v) => interpolateEnv(String(v), envVars))
                // Skip relative host bind mounts like .:/var/www/html for standalone preprod containers unless named volume
                .filter((v) => !v.startsWith('./') && !v.startsWith('.:'));
            }
          }
        }
      } catch {
        // Ignore malformed compose YAML gracefully
      }
    }

    // 3. Parse explicit dockerops.json / dockerops.yml overrides if present
    const dliConfigFile = ['dockerops.json', 'dockerops.yml', 'dockerops.yaml'].find((f) =>
      fs.existsSync(path.join(dirPath, f)),
    );
    if (dliConfigFile) {
      try {
        const raw = fs.readFileSync(path.join(dirPath, dliConfigFile), 'utf8');
        const cfg = (dliConfigFile.endsWith('.json') ? JSON.parse(raw) : YAML.parse(raw)) as Record<
          string,
          unknown
        >;
        if (typeof cfg.slug === 'string') slug = slugify(cfg.slug);
        if (typeof cfg.name === 'string') name = cfg.name;
        if (typeof cfg.prodDomain === 'string') prodDomain = cfg.prodDomain;
        if (typeof cfg.preprodDomain === 'string') preprodDomain = cfg.preprodDomain;
        if (typeof cfg.prodPort === 'number') prodPort = cfg.prodPort;
        if (typeof cfg.preprodPort === 'number') preprodPort = cfg.preprodPort;
        if (typeof cfg.containerPort === 'number') containerPort = cfg.containerPort;
        if (typeof cfg.healthcheckPath === 'string') healthcheckPath = cfg.healthcheckPath;
        if (typeof cfg.smokeCmd === 'string') smokeCmd = cfg.smokeCmd;
        if (typeof cfg.networkName === 'string') networkName = cfg.networkName;
        if (cfg.env && typeof cfg.env === 'object') {
          env = { ...env, ...(cfg.env as Record<string, string>) };
        }
      } catch {
        // Ignore invalid dockerops config
      }
    }

    return {
      slug,
      name,
      aliases: Array.from(aliases),
      source: 'auto-workspace',
      configPath: dirPath,
      detectedFiles,
      prodDomain,
      preprodDomain,
      prodPort,
      preprodPort,
      containerPort,
      healthcheckPath,
      smokeCmd,
      env,
      volumes,
      networkName,
      buildContext,
      buildDockerfile,
      buildArgs,
      defaultImage: defaultImage || (buildContext ? `${slug}:preprod` : null),
    };
  }

  scanWorkspaceProjects(): DiscoveredProject[] {
    const root = this.config.projectsRoot;
    if (!root || !fs.existsSync(root)) return [];

    const discovered: DiscoveredProject[] = [];
    try {
      const entries = fs.readdirSync(root, { withFileTypes: true });
      for (const entry of entries) {
        if (!entry.isDirectory()) continue;
        const fullPath = path.join(root, entry.name);
        const proj = this.scanProjectDirectory(fullPath);
        if (proj) discovered.push(proj);
      }
    } catch {
      return [];
    }
    return discovered;
  }

  async scanDockerProjects(): Promise<DiscoveredProject[]> {
    try {
      const containers = await this.docker.listContainers({ all: true });
      const byGroup = new Map<string, typeof containers>();

      for (const c of containers) {
        const primaryName = (c.Names?.[0] || c.Id.slice(0, 12)).replace(/^\//, '');
        const group = extractProjectGroup(primaryName, c.Labels || {});
        if (group === 'dli' || group === 'standalone') continue;
        const list = byGroup.get(group) || [];
        list.push(c);
        byGroup.set(group, list);
      }

      const discovered: DiscoveredProject[] = [];
      for (const [group, groupContainers] of byGroup.entries()) {
        const workingDir =
          groupContainers
            .map((c) => c.Labels?.['com.docker.compose.project.working_dir'])
            .find(Boolean) || null;

        const mappedDir =
          workingDir && fs.existsSync(workingDir)
            ? workingDir
            : workingDir &&
                this.config.projectsRoot &&
                fs.existsSync(path.join(this.config.projectsRoot, path.basename(workingDir)))
              ? path.join(this.config.projectsRoot, path.basename(workingDir))
              : this.config.projectsRoot &&
                  fs.existsSync(path.join(this.config.projectsRoot, group))
                ? path.join(this.config.projectsRoot, group)
                : null;

        // If the container's working dir (or its mapped /projects/<dir>) is accessible, inspect it first
        if (mappedDir) {
          const fromDir = this.scanProjectDirectory(mappedDir);
          if (fromDir) {
            discovered.push(fromDir);
            continue;
          }
        }

        const primaryContainer = pickPrimaryDockerContainer(groupContainers);
        const firstPort = primaryContainer?.Ports?.find((p) => p.PrivatePort);

        discovered.push({
          slug: slugify(group),
          name: group.toUpperCase(),
          source: 'auto-docker',
          configPath: workingDir,
          detectedFiles: ['docker-containers'],
          prodDomain: null,
          preprodDomain: null,
          prodPort: firstPort?.PublicPort || null,
          preprodPort: null,
          containerPort: firstPort?.PrivatePort || 80,
          healthcheckPath: '/',
          smokeCmd: null,
          env: {},
          volumes: [],
          networkName: this.config.caddyProxyNetwork,
          buildContext: workingDir && fs.existsSync(workingDir) ? workingDir : null,
          buildDockerfile: workingDir && fs.existsSync(path.join(workingDir, 'Dockerfile')) ? 'Dockerfile' : null,
          buildArgs: {},
          defaultImage: primaryContainer?.Image || null,
        });
      }
      return discovered;
    } catch {
      return [];
    }
  }

  async syncProjects(): Promise<void> {
    const workspaceProjects = this.scanWorkspaceProjects();
    const dockerProjects = await this.scanDockerProjects();

    // Workspace config takes precedence over raw Docker container heuristics for the same slug or alias
    const merged = new Map<string, DiscoveredProject>();
    for (const dp of dockerProjects) merged.set(dp.slug, dp);
    for (const wp of workspaceProjects) {
      for (const alias of wp.aliases || []) {
        if (alias !== wp.slug) merged.delete(alias);
      }
      merged.set(wp.slug, wp);
    }

    const existingRows = this.db
      .prepare(`SELECT id, slug, prod_port, preprod_port, source FROM projects`)
      .all() as Array<{
      id: string;
      slug: string;
      prod_port: number;
      preprod_port: number;
      source: string;
    }>;

    const existingBySlug = new Map(existingRows.map((r) => [r.slug, r]));
    const usedProdPorts = new Set(existingRows.map((r) => r.prod_port));
    const usedPreprodPorts = new Set(existingRows.map((r) => r.preprod_port));

    const allocatePort = (
      preferred: number | null,
      base: number,
      used: Set<number>,
      restrictToCaddyRange = false,
    ): number => {
      const inRange = !restrictToCaddyRange || (preferred !== null && preferred >= base && preferred <= base + 19);
      if (preferred && inRange && !used.has(preferred)) {
        used.add(preferred);
        return preferred;
      }
      let candidate = base;
      while (used.has(candidate)) candidate++;
      used.add(candidate);
      return candidate;
    };

    const caddyManaged = Boolean(this.config.caddyAdminUrl);

    for (const proj of merged.values()) {
      const existing = existingBySlug.get(proj.slug);
      if (existing) {
        // Keep manual projects untouched; update auto-detected metadata without clobbering active slots
        if (existing.source !== 'manual') {
          let nextProdPort = existing.prod_port;
          if (
            caddyManaged &&
            (nextProdPort < this.config.prodBasePort ||
              nextProdPort > this.config.prodBasePort + 19)
          ) {
            nextProdPort = allocatePort(null, this.config.prodBasePort, usedProdPorts, true);
          }
          let nextPreprodPort = existing.preprod_port;
          if (
            caddyManaged &&
            (nextPreprodPort < this.config.preprodBasePort ||
              nextPreprodPort > this.config.preprodBasePort + 19)
          ) {
            nextPreprodPort = allocatePort(null, this.config.preprodBasePort, usedPreprodPorts, true);
          }
          this.db
            .prepare(
              `UPDATE projects
               SET name = ?, prod_port = ?, preprod_port = ?, container_port = ?, healthcheck_path = ?, smoke_cmd = COALESCE(?, smoke_cmd),
                   env_json = ?, source = ?, config_path = ?, detected_files_json = ?, auto_detected = 1,
                   build_context = ?, build_dockerfile = ?, build_args_json = ?, default_image = ?,
                   updated_at = datetime('now')
               WHERE id = ?`,
            )
            .run(
              proj.name,
              nextProdPort,
              nextPreprodPort,
              proj.containerPort,
              proj.healthcheckPath,
              proj.smokeCmd,
              JSON.stringify(proj.env),
              proj.source,
              proj.configPath,
              JSON.stringify(proj.detectedFiles),
              proj.buildContext,
              proj.buildDockerfile,
              JSON.stringify(proj.buildArgs),
              proj.defaultImage,
              existing.id,
            );
        }
        continue;
      }

      const prodPort = allocatePort(proj.prodPort, this.config.prodBasePort, usedProdPorts, caddyManaged);
      const preprodPort = allocatePort(
        proj.preprodPort,
        this.config.preprodBasePort,
        usedPreprodPorts,
        caddyManaged,
      );

      this.db
        .prepare(
          `INSERT INTO projects
           (id, slug, name, prod_domain, preprod_domain, prod_port, preprod_port, container_port,
            healthcheck_path, smoke_cmd, env_json, volumes_json, network_name,
            source, config_path, detected_files_json, auto_detected,
            build_context, build_dockerfile, build_args_json, default_image)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?)`,
        )
        .run(
          crypto.randomUUID(),
          proj.slug,
          proj.name,
          proj.prodDomain,
          proj.preprodDomain,
          prodPort,
          preprodPort,
          proj.containerPort,
          proj.healthcheckPath,
          proj.smokeCmd,
          JSON.stringify(proj.env),
          JSON.stringify(proj.volumes),
          proj.networkName,
          proj.source,
          proj.configPath,
          JSON.stringify(proj.detectedFiles),
          proj.buildContext,
          proj.buildDockerfile,
          JSON.stringify(proj.buildArgs),
          proj.defaultImage,
        );
    }
  }
}
