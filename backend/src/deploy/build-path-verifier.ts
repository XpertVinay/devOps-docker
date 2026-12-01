import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import YAML from 'yaml';

export type VerificationCheckStatus = 'pass' | 'warn' | 'fail';

export interface VerificationCheck {
  id: string;
  category: 'files' | 'dockerfile' | 'compose' | 'runtime';
  status: VerificationCheckStatus;
  title: string;
  detail: string;
}

export interface FileChecksumEntry {
  path: string;
  role: 'dockerfile' | 'compose' | 'dockerignore' | 'env' | 'env_example' | 'env_file';
  exists: boolean;
  sha256: string | null;
  sizeBytes: number | null;
}

export interface BuildTargetResolution {
  contextDir: string;
  dockerfile: string;
  buildArgs: Record<string, string>;
}

export interface BuildPathVerificationResult {
  valid: boolean;
  status: 'valid' | 'warnings' | 'invalid';
  requestedPath: string;
  resolvedPath: string | null;
  resolutionMode: 'direct' | 'projects_root' | 'docker_host_mount' | 'not_found';
  resolvedTarget: {
    contextDir: string;
    dockerfile: string;
    composeFile: string | null;
    composeService: string | null;
    containerPort: number | null;
    healthcheckPath: string | null;
    workdir: string | null;
    startupCmd: string | null;
  } | null;
  checksums: {
    algorithm: 'sha256';
    contextChecksum: string | null;
    configChecksum: string | null;
    fileCount: number;
    totalSizeBytes: number;
    ignoredCount: number;
    files: FileChecksumEntry[];
  };
  checks: VerificationCheck[];
  summary: {
    passed: number;
    warnings: number;
    failed: number;
  };
  verifiedAt: string;
}

const COMPOSE_FILE_CANDIDATES = [
  'docker-compose.yml',
  'docker-compose.yaml',
  'compose.yml',
  'compose.yaml',
] as const;

const PREFERRED_SERVICE_NAMES = ['web', 'app', 'api', 'server', 'backend', 'frontend'];

export function isExistingDir(dirPath: string): boolean {
  try {
    return fs.existsSync(dirPath) && fs.statSync(dirPath).isDirectory();
  } catch {
    return false;
  }
}

export function isExistingFile(filePath: string): boolean {
  try {
    return fs.existsSync(filePath) && fs.statSync(filePath).isFile();
  } catch {
    return false;
  }
}

export function loadDockerignorePatterns(contextDir: string): string[] {
  const ignorePath = path.join(contextDir, '.dockerignore');
  if (!fs.existsSync(ignorePath)) return ['.git'];
  const lines = fs
    .readFileSync(ignorePath, 'utf8')
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l && !l.startsWith('#') && !l.startsWith('!'));
  if (!lines.includes('.git')) lines.push('.git');
  return lines;
}

export function isIgnoredPath(relPath: string, patterns: string[]): boolean {
  const norm = relPath.replace(/\\/g, '/').replace(/^\/+/, '');
  for (const raw of patterns) {
    const pat = raw.replace(/^\/+/, '').replace(/\/+$/, '');
    if (!pat) continue;
    if (norm === pat || norm.startsWith(`${pat}/`)) return true;
    if (pat.includes('*')) {
      const regex = new RegExp(
        '^' + pat.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*') + '$',
      );
      if (regex.test(norm) || regex.test(path.basename(norm))) return true;
    }
  }
  return false;
}

export function parseDotEnvFile(filePath: string): Record<string, string> {
  if (!isExistingFile(filePath)) return {};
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

export function interpolateEnv(value: string, envMap: Record<string, string>): string {
  return value.replace(/\$\{([A-Za-z0-9_]+)(?::-([^}]*))?\}/g, (_m, key: string, fallback?: string) => {
    if (envMap[key] !== undefined && envMap[key] !== '') return envMap[key];
    return fallback ?? '';
  });
}

export function computeFileSha256(filePath: string): { sha256: string; sizeBytes: number } {
  const buf = fs.readFileSync(filePath);
  const sha256 = crypto.createHash('sha256').update(buf).digest('hex');
  return { sha256, sizeBytes: buf.length };
}

/**
 * Computes a deterministic SHA-256 checksum over all included entries in `contextDir`
 * using the exact same `.dockerignore` exclusion rules used when packing build tars.
 */
export function computeContextChecksum(contextDir: string): {
  contextChecksum: string;
  fileCount: number;
  totalSizeBytes: number;
  ignoredCount: number;
} {
  const hash = crypto.createHash('sha256');
  const patterns = loadDockerignorePatterns(contextDir);
  let fileCount = 0;
  let totalSizeBytes = 0;
  let ignoredCount = 0;

  const walk = (dir: string) => {
    const entries = fs
      .readdirSync(dir, { withFileTypes: true })
      .sort((a, b) => a.name.localeCompare(b.name));

    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      const rel = path.relative(contextDir, full).replace(/\\/g, '/');
      if (isIgnoredPath(rel, patterns)) {
        ignoredCount += 1;
        continue;
      }

      if (entry.isDirectory()) {
        hash.update(`D:${rel}\0`);
        walk(full);
      } else if (entry.isSymbolicLink()) {
        const linkname = fs.readlinkSync(full);
        hash.update(`L:${rel}->${linkname}\0`);
      } else if (entry.isFile()) {
        const { sha256, sizeBytes } = computeFileSha256(full);
        hash.update(`F:${rel}:${sizeBytes}:${sha256}\0`);
        fileCount += 1;
        totalSizeBytes += sizeBytes;
      }
    }
  };

  walk(contextDir);
  return {
    contextChecksum: hash.digest('hex'),
    fileCount,
    totalSizeBytes,
    ignoredCount,
  };
}

interface ParsedDockerfile {
  fromImages: string[];
  stages: Set<string>;
  exposedPorts: number[];
  healthcheckPath: string | null;
  workdir: string | null;
  startupCmd: string | null;
  args: Record<string, string>;
  copyDirectives: Array<{
    instruction: 'COPY' | 'ADD';
    fromStage: string | null;
    sources: string[];
    dest: string;
  }>;
}

function splitShellArgs(raw: string): string[] {
  const args: string[] = [];
  let current = '';
  let quote: '"' | "'" | null = null;
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i];
    if (quote) {
      if (ch === quote) {
        quote = null;
      } else {
        current += ch;
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (/\s/.test(ch)) {
      if (current.length > 0) {
        args.push(current);
        current = '';
      }
      continue;
    }
    current += ch;
  }
  if (current.length > 0) args.push(current);
  return args;
}

/**
 * Parses Dockerfile instructions while respecting `#` comments and `\` line continuations.
 */
export function parseDockerfileInstructions(content: string): ParsedDockerfile {
  const logicalLines: string[] = [];
  let pending = '';

  for (const rawLine of content.split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (!pending && (!trimmed || trimmed.startsWith('#'))) continue;
    if (pending && trimmed.startsWith('#')) continue;

    if (trimmed.endsWith('\\')) {
      pending += `${trimmed.slice(0, -1)} `;
    } else {
      pending += trimmed;
      if (pending.trim()) logicalLines.push(pending.trim());
      pending = '';
    }
  }
  if (pending.trim()) logicalLines.push(pending.trim());

  const fromImages: string[] = [];
  const stages = new Set<string>();
  const exposedPorts: number[] = [];
  let healthcheckPath: string | null = null;
  let workdir: string | null = null;
  let startupCmd: string | null = null;
  const args: Record<string, string> = {};
  const copyDirectives: ParsedDockerfile['copyDirectives'] = [];

  for (const line of logicalLines) {
    const match = line.match(/^([A-Za-z]+)\s+(.*)$/);
    if (!match) continue;
    const instr = match[1].toUpperCase();
    const rest = match[2].trim();

    if (instr === 'FROM') {
      const tokens = rest.split(/\s+/).filter((t) => !t.startsWith('--'));
      if (tokens[0]) fromImages.push(tokens[0]);
      const asMatch = rest.match(/\bAS\s+([A-Za-z0-9_.-]+)/i);
      if (asMatch?.[1]) stages.add(asMatch[1].toLowerCase());
    } else if (instr === 'ARG') {
      const eq = rest.indexOf('=');
      if (eq > 0) {
        args[rest.slice(0, eq).trim()] = rest.slice(eq + 1).trim().replace(/^["']|["']$/g, '');
      }
    } else if (instr === 'EXPOSE') {
      for (const tok of rest.split(/\s+/)) {
        const port = Number(tok.replace(/\/(tcp|udp)$/i, ''));
        if (Number.isFinite(port) && port > 0) exposedPorts.push(port);
      }
    } else if (instr === 'HEALTHCHECK') {
      const hcMatch = rest.match(/https?:\/\/[^/\s]+(\/[^\s'"]*)/i);
      if (hcMatch?.[1]) healthcheckPath = hcMatch[1];
    } else if (instr === 'WORKDIR') {
      workdir = rest;
    } else if (instr === 'CMD' || instr === 'ENTRYPOINT') {
      startupCmd = `${instr} ${rest}`;
    } else if (instr === 'COPY' || instr === 'ADD') {
      let fromStage: string | null = null;
      let remainder = rest;

      while (remainder.startsWith('--')) {
        const flagMatch = remainder.match(/^(--[^\s]+)\s*(.*)$/);
        if (!flagMatch) break;
        const flag = flagMatch[1];
        remainder = flagMatch[2];
        if (flag.toLowerCase().startsWith('--from=')) {
          fromStage = flag.slice('--from='.length).replace(/^["']|["']$/g, '');
        }
      }

      let tokens: string[] = [];
      if (remainder.startsWith('[')) {
        try {
          const parsed = JSON.parse(remainder);
          if (Array.isArray(parsed)) tokens = parsed.map(String);
        } catch {
          tokens = splitShellArgs(remainder);
        }
      } else {
        tokens = splitShellArgs(remainder);
      }

      if (tokens.length >= 2) {
        copyDirectives.push({
          instruction: instr,
          fromStage,
          sources: tokens.slice(0, -1),
          dest: tokens[tokens.length - 1],
        });
      }
    }
  }

  return {
    fromImages,
    stages,
    exposedPorts,
    healthcheckPath,
    workdir,
    startupCmd,
    args,
    copyDirectives,
  };
}

function globExistsInContext(contextDir: string, pattern: string): string[] {
  const clean = pattern.replace(/\\/g, '/').replace(/^\.\//, '').replace(/^\/+/, '').replace(/\/+$/, '');
  if (!clean || clean === '.') return ['.'];

  if (!/[*?]/.test(clean)) {
    const abs = path.resolve(contextDir, clean);
    if (abs !== contextDir && !abs.startsWith(contextDir + path.sep)) return [];
    return fs.existsSync(abs) ? [clean] : [];
  }

  const regex = new RegExp(
    '^' +
      clean
        .replace(/[.+^${}()|[\]\\]/g, '\\$&')
        .replace(/\*\*/g, '.*')
        .replace(/\*/g, '[^/]*')
        .replace(/\?/g, '[^/]') +
      '(/.*)?$',
  );
  const matches: string[] = [];
  const skip = new Set(['.git', 'node_modules']);
  const walk = (dir: string) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (skip.has(entry.name)) continue;
      const full = path.join(dir, entry.name);
      const rel = path.relative(contextDir, full).replace(/\\/g, '/');
      if (regex.test(rel)) {
        matches.push(rel);
      }
      if (entry.isDirectory()) walk(full);
    }
  };
  try {
    walk(contextDir);
  } catch {
    // ignore
  }
  return matches;
}

function listAllDockerfiles(baseDir: string): string[] {
  const found: string[] = [];
  if (!isExistingDir(baseDir)) return found;

  const isDockerfileName = (name: string) =>
    name === 'Dockerfile' || /^dockerfile(\..+)?$/i.test(name) || /\.dockerfile$/i.test(name);

  try {
    for (const entry of fs.readdirSync(baseDir, { withFileTypes: true })) {
      if (entry.isFile() && isDockerfileName(entry.name)) {
        found.push(entry.name);
      }
    }
    const skipDirs = new Set([
      '.git',
      'node_modules',
      'dist',
      'build',
      'vendor',
      '__pycache__',
      '.venv',
      'venv',
    ]);
    for (const entry of fs.readdirSync(baseDir, { withFileTypes: true })) {
      if (!entry.isDirectory() || entry.name.startsWith('.') || skipDirs.has(entry.name)) continue;
      const subDir = path.join(baseDir, entry.name);
      for (const sub of fs.readdirSync(subDir, { withFileTypes: true })) {
        if (sub.isFile() && isDockerfileName(sub.name)) {
          found.push(`${entry.name}/${sub.name}`);
        }
      }
    }
  } catch {
    // ignore
  }
  return found.sort();
}

function findUnresolvedInterpolations(value: string, definedVars: Record<string, string>): string[] {
  const missing: string[] = [];
  const regex = /\$\{([A-Za-z0-9_]+)(?::([-?])([^}]*))?\}/g;
  let m: RegExpExecArray | null;
  while ((m = regex.exec(value)) !== null) {
    const varName = m[1];
    const op = m[2];
    const fallback = m[3];
    const hasVal = definedVars[varName] !== undefined && definedVars[varName] !== '';
    const hasNonEmptyFallback = op === '-' && fallback !== undefined && fallback.length > 0;
    if (!hasVal && !hasNonEmptyFallback && !missing.includes(varName)) {
      missing.push(varName);
    }
  }
  return missing;
}

function extractEnvValues(
  rawEnv: unknown,
  dotEnvVars: Record<string, string>,
): Record<string, string> {
  const out: Record<string, string> = {};
  if (!rawEnv || typeof rawEnv !== 'object') return out;
  if (Array.isArray(rawEnv)) {
    for (const item of rawEnv) {
      const s = String(item);
      const idx = s.indexOf('=');
      if (idx > 0) {
        out[s.slice(0, idx)] = interpolateEnv(s.slice(idx + 1), dotEnvVars);
      }
    }
  } else {
    for (const [k, v] of Object.entries(rawEnv as Record<string, unknown>)) {
      out[k] = interpolateEnv(String(v ?? ''), dotEnvVars);
    }
  }
  return out;
}

function extractFirstContainerPort(rawPorts: unknown, envMap: Record<string, string>): number | null {
  if (!Array.isArray(rawPorts) || rawPorts.length === 0) return null;
  const first = rawPorts[0];
  if (typeof first === 'number') return first > 0 ? first : null;
  if (typeof first === 'string') {
    const resolved = interpolateEnv(first, envMap).replace(/\/(tcp|udp)$/i, '');
    const parts = resolved.split(':');
    const port = Number(parts[parts.length - 1]);
    return Number.isFinite(port) && port > 0 ? port : null;
  }
  if (first && typeof first === 'object') {
    const target = Number((first as { target?: number | string }).target);
    return Number.isFinite(target) && target > 0 ? target : null;
  }
  return null;
}

export function verifyResolvedBuildDirectory(params: {
  requestedPath: string;
  resolvedPath: string;
  resolutionMode: 'direct' | 'projects_root' | 'docker_host_mount';
  project?: {
    slug: string;
    container_port: number;
    healthcheck_path: string;
    network_name: string;
    env_json?: string;
    build_dockerfile?: string | null;
  };
  target: BuildTargetResolution | null;
  targetError?: string;
  runtimeDefaults?: {
    env: Record<string, string>;
    containerPort?: number;
    healthcheckPath?: string;
    volumes: string[];
  };
}): BuildPathVerificationResult {
  const checks: VerificationCheck[] = [];
  const fileChecksums: FileChecksumEntry[] = [];
  const seenFiles = new Set<string>();

  const recordFile = (
    absPath: string,
    displayPath: string,
    role: FileChecksumEntry['role'],
  ): FileChecksumEntry => {
    const exists = isExistingFile(absPath);
    let sha256: string | null = null;
    let sizeBytes: number | null = null;
    if (exists) {
      const digest = computeFileSha256(absPath);
      sha256 = digest.sha256;
      sizeBytes = digest.sizeBytes;
    }
    const entry: FileChecksumEntry = { path: displayPath, role, exists, sha256, sizeBytes };
    if (!seenFiles.has(`${role}:${displayPath}`)) {
      seenFiles.add(`${role}:${displayPath}`);
      fileChecksums.push(entry);
    }
    return entry;
  };

  const baseDir = isExistingFile(params.resolvedPath)
    ? path.dirname(params.resolvedPath)
    : params.resolvedPath;

  const modeLabel =
    params.resolutionMode === 'direct'
      ? 'direct filesystem path'
      : params.resolutionMode === 'projects_root'
        ? 'PROJECTS_ROOT mapping'
        : 'Docker host bind mount';

  checks.push({
    id: 'path-resolved',
    category: 'files',
    status: 'pass',
    title: 'Build path resolved',
    detail: `Resolved '${params.requestedPath}' via ${modeLabel}.`,
  });

  // Detect compose files in baseDir
  const presentComposeFiles = COMPOSE_FILE_CANDIDATES.filter((f) =>
    isExistingFile(path.join(baseDir, f)),
  );
  const primaryComposeFile = presentComposeFiles[0] || null;
  let composeEntry: FileChecksumEntry | null = null;
  if (primaryComposeFile) {
    composeEntry = recordFile(path.join(baseDir, primaryComposeFile), primaryComposeFile, 'compose');
  }

  if (presentComposeFiles.length > 1) {
    checks.push({
      id: 'compose-ambiguity',
      category: 'compose',
      status: 'warn',
      title: 'Multiple compose files detected',
      detail: `Found ${presentComposeFiles.join(', ')}. Using '${primaryComposeFile}' by precedence.`,
    });
  } else if (primaryComposeFile) {
    checks.push({
      id: 'compose-present',
      category: 'files',
      status: 'pass',
      title: 'Compose configuration found',
      detail: `Detected '${primaryComposeFile}'.`,
    });
  }

  // Record .dockerignore, .env, .env.example from context/base dir
  const targetContextDir = params.target?.contextDir || baseDir;
  const dockerignoreAbs = path.join(targetContextDir, '.dockerignore');
  const dockerignoreEntry = isExistingFile(dockerignoreAbs)
    ? recordFile(dockerignoreAbs, '.dockerignore', 'dockerignore')
    : null;

  const dotEnvAbs = path.join(baseDir, '.env');
  if (isExistingFile(dotEnvAbs)) {
    recordFile(dotEnvAbs, '.env', 'env');
  }
  const dotEnvExampleAbs = path.join(baseDir, '.env.example');
  if (isExistingFile(dotEnvExampleAbs)) {
    recordFile(dotEnvExampleAbs, '.env.example', 'env_example');
  }

  // Dockerfile target check
  let parsedDf: ParsedDockerfile | null = null;
  let dockerfileEntry: FileChecksumEntry | null = null;
  if (!params.target) {
    checks.push({
      id: 'dockerfile-target',
      category: 'files',
      status: 'fail',
      title: 'Required Dockerfile missing',
      detail: params.targetError || 'No Dockerfile could be resolved from the provided path.',
    });
  } else {
    const dfAbs = path.join(params.target.contextDir, params.target.dockerfile);
    const dfRel = path.relative(baseDir, dfAbs).replace(/\\/g, '/') || params.target.dockerfile;
    dockerfileEntry = recordFile(dfAbs, dfRel, 'dockerfile');

    if (!dockerfileEntry.exists) {
      checks.push({
        id: 'dockerfile-target',
        category: 'files',
        status: 'fail',
        title: 'Resolved Dockerfile does not exist',
        detail: `Expected '${params.target.dockerfile}' inside '${params.target.contextDir}'.`,
      });
    } else {
      checks.push({
        id: 'dockerfile-target',
        category: 'files',
        status: 'pass',
        title: 'Required Dockerfile verified',
        detail: `Using '${dfRel}' (context: '${path.relative(baseDir, params.target.contextDir).replace(/\\/g, '/') || '.'}').`,
      });

      const allDockerfiles = listAllDockerfiles(baseDir);
      if (allDockerfiles.length > 1 && !isExistingFile(params.resolvedPath)) {
        checks.push({
          id: 'dockerfile-ambiguity',
          category: 'files',
          status: 'warn',
          title: 'Multiple Dockerfiles present',
          detail: `Found ${allDockerfiles.join(', ')}. Selected '${dfRel}' for build.`,
        });
      }

      // Inspect Dockerfile directives
      const dfContent = fs.readFileSync(dfAbs, 'utf8');
      parsedDf = parseDockerfileInstructions(dfContent);

      if (parsedDf.fromImages.length === 0) {
        checks.push({
          id: 'dockerfile-from',
          category: 'dockerfile',
          status: 'fail',
          title: 'Dockerfile missing FROM instruction',
          detail: `'${dfRel}' does not contain a valid FROM base image instruction.`,
        });
      } else {
        checks.push({
          id: 'dockerfile-from',
          category: 'dockerfile',
          status: 'pass',
          title: 'Dockerfile base image(s) valid',
          detail: `Base image(s): ${parsedDf.fromImages.join(' -> ')}.`,
        });
      }

      // Verify COPY / ADD local sources exist and are not blocked by .dockerignore
      const ignorePatterns = loadDockerignorePatterns(params.target.contextDir);
      const argDefaults = { ...parsedDf.args, ...params.target.buildArgs };
      const missingSources: string[] = [];
      const ignoredSources: string[] = [];
      let checkedCopySources = 0;

      for (const directive of parsedDf.copyDirectives) {
        if (directive.fromStage) continue;
        for (const rawSrc of directive.sources) {
          if (directive.instruction === 'ADD' && /^https?:\/\//i.test(rawSrc)) continue;
          const expandedSrc = rawSrc.replace(/\$\{?([A-Za-z0-9_]+)\}?/g, (m, k: string) =>
            argDefaults[k] !== undefined ? argDefaults[k] : m,
          );
          if (/\$/.test(expandedSrc)) continue;

          checkedCopySources += 1;
          const matched = globExistsInContext(params.target.contextDir, expandedSrc);
          if (matched.length === 0) {
            missingSources.push(`${directive.instruction} ${expandedSrc}`);
          } else if (
            matched[0] !== '.' &&
            matched.every((m) => isIgnoredPath(m, ignorePatterns))
          ) {
            ignoredSources.push(`${directive.instruction} ${expandedSrc}`);
          }
        }
      }

      if (missingSources.length > 0) {
        checks.push({
          id: 'dockerfile-copy-sources',
          category: 'dockerfile',
          status: 'fail',
          title: 'Dockerfile COPY/ADD source path(s) missing',
          detail: `Not found in build context: ${missingSources.join(', ')}.`,
        });
      } else if (ignoredSources.length > 0) {
        checks.push({
          id: 'dockerfile-copy-sources',
          category: 'dockerfile',
          status: 'fail',
          title: 'Dockerfile COPY/ADD source excluded by .dockerignore',
          detail: `Excluded by .dockerignore: ${ignoredSources.join(', ')}.`,
        });
      } else if (checkedCopySources > 0) {
        checks.push({
          id: 'dockerfile-copy-sources',
          category: 'dockerfile',
          status: 'pass',
          title: 'Dockerfile COPY/ADD sources verified',
          detail: `All ${checkedCopySources} local COPY/ADD source path(s) exist in context and are not ignored.`,
        });
      }

      if (params.project && parsedDf.exposedPorts.length > 0) {
        const composePort = params.runtimeDefaults?.containerPort;
        const expectedPort = params.project.container_port;
        if (
          expectedPort !== 80 &&
          !parsedDf.exposedPorts.includes(expectedPort) &&
          composePort !== expectedPort
        ) {
          checks.push({
            id: 'dockerfile-port-mismatch',
            category: 'dockerfile',
            status: 'warn',
            title: 'Exposed port differs from project config',
            detail: `Dockerfile EXPOSEs ${parsedDf.exposedPorts.join(', ')}, while project '${params.project.slug}' targets containerPort ${expectedPort}.`,
          });
        }
      }

      if (
        params.project &&
        parsedDf.healthcheckPath &&
        params.project.healthcheck_path !== '/' &&
        parsedDf.healthcheckPath !== params.project.healthcheck_path
      ) {
        checks.push({
          id: 'dockerfile-healthcheck-mismatch',
          category: 'dockerfile',
          status: 'warn',
          title: 'Healthcheck path differs from project config',
          detail: `Dockerfile HEALTHCHECK targets '${parsedDf.healthcheckPath}', while project '${params.project.slug}' uses '${params.project.healthcheck_path}'.`,
        });
      }
    }
  }

  // Docker Compose deep verification
  let selectedComposeService: string | null = null;
  if (primaryComposeFile) {
    const composeAbs = path.join(baseDir, primaryComposeFile);
    const dotEnvVars = {
      ...parseDotEnvFile(dotEnvExampleAbs),
      ...parseDotEnvFile(dotEnvAbs),
    };
    const projectEnv = params.project?.env_json
      ? (JSON.parse(params.project.env_json) as Record<string, string>)
      : {};
    const combinedDefinedEnv = { ...dotEnvVars, ...projectEnv };

    try {
      const parsed = YAML.parse(fs.readFileSync(composeAbs, 'utf8')) as {
        services?: Record<string, Record<string, unknown>>;
      } | null;

      if (!parsed || !parsed.services || typeof parsed.services !== 'object') {
        checks.push({
          id: 'compose-services',
          category: 'compose',
          status: 'fail',
          title: 'Compose file missing services block',
          detail: `'${primaryComposeFile}' does not define a valid 'services' mapping.`,
        });
      } else {
        const entries = Object.entries(parsed.services);
        const buildEntries = entries.filter(([, svc]) => Boolean(svc?.build));
        const slug = params.project?.slug?.toLowerCase() || '';

        const picked =
          buildEntries.find(([name]) => PREFERRED_SERVICE_NAMES.includes(name.toLowerCase())) ||
          (slug ? buildEntries.find(([name]) => name.toLowerCase().includes(slug)) : undefined) ||
          buildEntries.find(([, svc]) => Array.isArray(svc.ports) && svc.ports.length > 0) ||
          buildEntries[0] ||
          entries.find(([name]) => PREFERRED_SERVICE_NAMES.includes(name.toLowerCase())) ||
          entries[0];

        if (picked) {
          selectedComposeService = picked[0];
          const svc = picked[1] || {};

          if (buildEntries.length > 1) {
            checks.push({
              id: 'compose-service-ambiguity',
              category: 'compose',
              status: 'warn',
              title: 'Multiple buildable services in compose',
              detail: `Buildable services: ${buildEntries.map(([n]) => n).join(', ')}. Selected '${selectedComposeService}' for preprod build.`,
            });
          } else if (buildEntries.length === 1) {
            checks.push({
              id: 'compose-service-selected',
              category: 'compose',
              status: 'pass',
              title: 'Compose build service verified',
              detail: `Selected build service '${selectedComposeService}'.`,
            });
          } else {
            checks.push({
              id: 'compose-no-build',
              category: 'compose',
              status: 'warn',
              title: 'No build section in compose services',
              detail: `Services (${entries.map(([n]) => n).join(', ')}) have no 'build:' block; using Dockerfile fallback.`,
            });
          }

          // Check compose build context & dockerfile path explicitly
          if (svc.build) {
            let svcCtx = baseDir;
            let svcDf = 'Dockerfile';
            if (typeof svc.build === 'string') {
              svcCtx = path.resolve(baseDir, interpolateEnv(svc.build, combinedDefinedEnv));
            } else if (typeof svc.build === 'object') {
              const b = svc.build as { context?: string; dockerfile?: string };
              svcCtx = path.resolve(
                baseDir,
                b.context ? interpolateEnv(b.context, combinedDefinedEnv) : '.',
              );
              svcDf = b.dockerfile ? interpolateEnv(b.dockerfile, combinedDefinedEnv) : 'Dockerfile';
            }

            if (!isExistingDir(svcCtx)) {
              checks.push({
                id: 'compose-build-context',
                category: 'compose',
                status: 'fail',
                title: 'Compose build.context directory missing',
                detail: `Service '${selectedComposeService}' build.context '${path.relative(baseDir, svcCtx) || '.'}' does not exist.`,
              });
            } else if (!isExistingFile(path.join(svcCtx, svcDf))) {
              checks.push({
                id: 'compose-build-dockerfile',
                category: 'compose',
                status: 'warn',
                title: 'Compose build.dockerfile not found at exact path',
                detail: `Service '${selectedComposeService}' specifies '${svcDf}' in '${path.relative(baseDir, svcCtx) || '.'}'; fallback Dockerfile resolution will apply.`,
              });
            }
          }

          // Check env_file references
          if (svc.env_file) {
            const envFiles = Array.isArray(svc.env_file) ? svc.env_file : [svc.env_file];
            const missingRequiredEnvFiles: string[] = [];
            const missingOptionalEnvFiles: string[] = [];

            for (const ef of envFiles) {
              const efPath = typeof ef === 'string' ? ef : (ef as { path?: string })?.path;
              const isRequired =
                typeof ef === 'object' && ef !== null && 'required' in ef
                  ? Boolean((ef as { required?: boolean }).required)
                  : true;
              if (!efPath) continue;
              const absEf = path.resolve(baseDir, efPath);
              const entry = recordFile(absEf, efPath, 'env_file');
              if (!entry.exists) {
                if (isRequired) missingRequiredEnvFiles.push(efPath);
                else missingOptionalEnvFiles.push(efPath);
              }
            }

            if (missingRequiredEnvFiles.length > 0) {
              checks.push({
                id: 'compose-env-files',
                category: 'compose',
                status: 'fail',
                title: 'Compose env_file missing',
                detail: `Referenced env_file not found: ${missingRequiredEnvFiles.join(', ')}.`,
              });
            } else if (missingOptionalEnvFiles.length > 0) {
              checks.push({
                id: 'compose-env-files',
                category: 'compose',
                status: 'warn',
                title: 'Optional compose env_file missing',
                detail: `Optional env_file not found: ${missingOptionalEnvFiles.join(', ')}.`,
              });
            } else {
              checks.push({
                id: 'compose-env-files',
                category: 'compose',
                status: 'pass',
                title: 'Compose env_file references verified',
                detail: `All referenced env_file entries exist.`,
              });
            }
          }

          // Check unresolved ${VAR} placeholders
          const unresolvedVars = new Set<string>();
          const scanValue = (val: unknown) => {
            if (typeof val === 'string') {
              for (const v of findUnresolvedInterpolations(val, combinedDefinedEnv)) {
                unresolvedVars.add(v);
              }
            } else if (Array.isArray(val)) {
              val.forEach(scanValue);
            } else if (val && typeof val === 'object') {
              Object.values(val).forEach(scanValue);
            }
          };
          scanValue(svc.environment);
          scanValue(svc.ports);
          scanValue(svc.volumes);
          if (svc.build && typeof svc.build === 'object') {
            scanValue((svc.build as { args?: unknown }).args);
          }

          if (unresolvedVars.size > 0) {
            checks.push({
              id: 'compose-env-interpolation',
              category: 'compose',
              status: 'warn',
              title: 'Unresolved compose variable substitutions',
              detail: `Variables without .env/project value or non-empty default: ${Array.from(unresolvedVars).join(', ')}.`,
            });
          }

          // Check port alignment between compose and Dockerfile
          const composeContainerPort = extractFirstContainerPort(svc.ports, combinedDefinedEnv);
          if (
            composeContainerPort &&
            parsedDf &&
            parsedDf.exposedPorts.length > 0 &&
            !parsedDf.exposedPorts.includes(composeContainerPort)
          ) {
            checks.push({
              id: 'compose-port-mismatch',
              category: 'compose',
              status: 'warn',
              title: 'Compose port differs from Dockerfile EXPOSE',
              detail: `Compose '${selectedComposeService}' maps container port ${composeContainerPort}, while Dockerfile EXPOSEs ${parsedDf.exposedPorts.join(', ')}.`,
            });
          }

          // Check companion service dependencies and loopback DB/broker URLs
          const companionServices = entries
            .filter(([name]) => name !== selectedComposeService)
            .map(([name]) => name);
          const dependsOn = svc.depends_on
            ? Array.isArray(svc.depends_on)
              ? svc.depends_on.map(String)
              : Object.keys(svc.depends_on as Record<string, unknown>)
            : [];

          if (companionServices.length > 0 || dependsOn.length > 0) {
            const depsList = dependsOn.length > 0 ? dependsOn : companionServices;
            const netName = params.project?.network_name || 'apps_proxy_net';
            checks.push({
              id: 'compose-companion-services',
              category: 'runtime',
              status: 'warn',
              title: 'Companion services / depends_on detected',
              detail: `Preprod builds & runs '${selectedComposeService}' alone on network '${netName}'. Ensure companion services (${depsList.join(', ')}) are already running and reachable on '${netName}'.`,
            });
          }

          const resolvedSvcEnv = {
            ...combinedDefinedEnv,
            ...extractEnvValues(svc.environment, combinedDefinedEnv),
          };
          const loopbackKeys = Object.entries(resolvedSvcEnv)
            .filter(
              ([k, v]) =>
                /(DATABASE_URL|DB_HOST|POSTGRES|MYSQL|REDIS|RABBITMQ|AMQP|BROKER|MONGO)/i.test(k) &&
                /(localhost|127\.0\.0\.1)/i.test(v),
            )
            .map(([k]) => k);
          if (loopbackKeys.length > 0) {
            checks.push({
              id: 'runtime-loopback-url',
              category: 'runtime',
              status: 'warn',
              title: 'Loopback address in service connection env',
              detail: `${loopbackKeys.join(', ')} reference localhost/127.0.0.1, which points inside the app container itself and may cause ConnectionRefusedError.`,
            });
          }

          if (Array.isArray(svc.volumes)) {
            const relMounts = svc.volumes
              .map((v) => interpolateEnv(String(v), combinedDefinedEnv))
              .filter((v) => v.startsWith('./') || v.startsWith('.:'));
            if (relMounts.length > 0) {
              checks.push({
                id: 'compose-relative-volumes',
                category: 'runtime',
                status: 'warn',
                title: 'Relative bind mounts in compose',
                detail: `Relative bind mounts (${relMounts.join(', ')}) are not mounted automatically into preprod/prod containers unless configured on the project.`,
              });
            }
          }
        }
      }
    } catch (err) {
      checks.push({
        id: 'compose-yaml-parse',
        category: 'compose',
        status: 'fail',
        title: 'Invalid compose YAML syntax',
        detail: err instanceof Error ? err.message : 'Failed to parse compose YAML',
      });
    }
  }

  // Compute context checksum & config checksum
  let contextDigest: ReturnType<typeof computeContextChecksum> | null = null;
  if (params.target && isExistingDir(params.target.contextDir)) {
    contextDigest = computeContextChecksum(params.target.contextDir);
  }

  const resolvedContainerPort =
    params.runtimeDefaults?.containerPort ||
    parsedDf?.exposedPorts[0] ||
    params.project?.container_port ||
    null;
  const resolvedHealthcheckPath =
    params.runtimeDefaults?.healthcheckPath ||
    parsedDf?.healthcheckPath ||
    params.project?.healthcheck_path ||
    null;

  const configChecksumPayload = {
    dockerfile: dockerfileEntry?.path || null,
    dockerfileSha256: dockerfileEntry?.sha256 || null,
    composeFile: composeEntry?.path || null,
    composeSha256: composeEntry?.sha256 || null,
    composeService: selectedComposeService,
    dockerignoreSha256: dockerignoreEntry?.sha256 || null,
    envFiles: fileChecksums
      .filter((f) => f.role === 'env' || f.role === 'env_example' || f.role === 'env_file')
      .sort((a, b) => a.path.localeCompare(b.path))
      .map((f) => ({ path: f.path, sha256: f.sha256 })),
    buildArgs: params.target?.buildArgs || {},
    resolvedContainerPort,
    resolvedHealthcheckPath,
  };

  const configChecksum = crypto
    .createHash('sha256')
    .update(JSON.stringify(configChecksumPayload))
    .digest('hex');

  const failed = checks.filter((c) => c.status === 'fail').length;
  const warnings = checks.filter((c) => c.status === 'warn').length;
  const passed = checks.filter((c) => c.status === 'pass').length;

  return {
    valid: failed === 0,
    status: failed > 0 ? 'invalid' : warnings > 0 ? 'warnings' : 'valid',
    requestedPath: params.requestedPath,
    resolvedPath: params.resolvedPath,
    resolutionMode: params.resolutionMode,
    resolvedTarget: params.target
      ? {
          contextDir: params.target.contextDir,
          dockerfile: params.target.dockerfile,
          composeFile: primaryComposeFile,
          composeService: selectedComposeService,
          containerPort: resolvedContainerPort,
          healthcheckPath: resolvedHealthcheckPath,
          workdir: parsedDf?.workdir || null,
          startupCmd: parsedDf?.startupCmd || null,
        }
      : null,
    checksums: {
      algorithm: 'sha256',
      contextChecksum: contextDigest?.contextChecksum || null,
      configChecksum,
      fileCount: contextDigest?.fileCount || 0,
      totalSizeBytes: contextDigest?.totalSizeBytes || 0,
      ignoredCount: contextDigest?.ignoredCount || 0,
      files: fileChecksums,
    },
    checks,
    summary: { passed, warnings, failed },
    verifiedAt: new Date().toISOString(),
  };
}
