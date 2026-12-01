import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export interface AppConfig {
  nodeEnv: string;
  port: number;
  host: string;
  dbPath: string;
  projectsRoot: string;
  jwtSecret: string;
  encryptionKey: Buffer;
  cookieSecure: boolean;
  corsOrigin: string;
  bootstrapAdminEmail: string;
  bootstrapAdminName: string;
  bootstrapAdminPassword: string;
  dockerProxyHost: string;
  dockerProxyPort: number;
  dockerHost: string;
  dockerTlsVerify: boolean;
  dockerCertPath: string;
  caddyAdminUrl: string;
  caddyProxyNetwork: string;
  publicHost: string;
  prodBasePort: number;
  preprodBasePort: number;
  tcpTriggerEnabled: boolean;
  tcpTriggerPort: number;
  tcpTriggerTlsCert: string;
  tcpTriggerTlsKey: string;
  tcpTriggerTlsCa: string;
  tcpTriggerRequireClientCert: boolean;
  logMaxRows: number;
  logRetentionHours: number;
  preprodSoakSeconds: number;
  warmRollbackTtlMinutes: number;
}

function deriveKey(raw: string): Buffer {
  // Always derive a fixed 32-byte AES-256 key cleanly from whatever string/hex is provided
  return crypto.createHash('sha256').update(raw, 'utf8').digest();
}

function resolveDefaultProjectsRoot(): string {
  if (fs.existsSync('/projects')) return '/projects';
  const __dirname = path.dirname(fileURLToPath(import.meta.url));
  // backend/src -> docker-logging-infra -> workspace parent (e.g. /Users/.../CRM)
  return path.resolve(__dirname, '../../..');
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): AppConfig {
  const jwtSecret = env.JWT_SECRET || 'dev-insecure-jwt-secret-change-in-production-64chars-minimum';
  const encRaw = env.ENCRYPTION_KEY || 'dev-insecure-encryption-key-change-in-production';

  return {
    nodeEnv: env.NODE_ENV || 'development',
    port: Number(env.PORT || 3001),
    host: env.HOST || '0.0.0.0',
    dbPath: path.resolve(env.DB_PATH || './data/control-plane.db'),
    projectsRoot: env.PROJECTS_ROOT ? path.resolve(env.PROJECTS_ROOT) : resolveDefaultProjectsRoot(),
    jwtSecret,
    encryptionKey: deriveKey(encRaw),
    cookieSecure: env.COOKIE_SECURE === 'true',
    corsOrigin: env.CORS_ORIGIN || 'http://localhost:5173',
    bootstrapAdminEmail: env.BOOTSTRAP_ADMIN_EMAIL || 'admin@infra.local',
    bootstrapAdminName: env.BOOTSTRAP_ADMIN_NAME || 'Platform Admin',
    bootstrapAdminPassword: env.BOOTSTRAP_ADMIN_PASSWORD || '',
    dockerProxyHost: env.DOCKER_PROXY_HOST || '',
    dockerProxyPort: Number(env.DOCKER_PROXY_PORT || 2375),
    dockerHost: env.DOCKER_HOST || '',
    dockerTlsVerify: env.DOCKER_TLS_VERIFY === '1' || env.DOCKER_TLS_VERIFY === 'true',
    dockerCertPath: env.DOCKER_CERT_PATH || '',
    caddyAdminUrl: env.CADDY_ADMIN_URL || '',
    caddyProxyNetwork: env.CADDY_PROXY_NETWORK || 'apps_proxy_net',
    publicHost: env.PUBLIC_HOST || 'localhost',
    prodBasePort: Number(env.PROD_BASE_PORT || 8080),
    preprodBasePort: Number(env.PREPROD_BASE_PORT || 9080),
    tcpTriggerEnabled: env.TCP_TRIGGER_ENABLED === 'true',
    tcpTriggerPort: Number(env.TCP_TRIGGER_PORT || 9443),
    tcpTriggerTlsCert: env.TCP_TRIGGER_TLS_CERT || '',
    tcpTriggerTlsKey: env.TCP_TRIGGER_TLS_KEY || '',
    tcpTriggerTlsCa: env.TCP_TRIGGER_TLS_CA || '',
    tcpTriggerRequireClientCert: env.TCP_TRIGGER_REQUIRE_CLIENT_CERT === 'true',
    logMaxRows: Number(env.LOG_MAX_ROWS || 250_000),
    logRetentionHours: Number(env.LOG_RETENTION_HOURS || 168),
    preprodSoakSeconds: Number(env.PREPROD_SOAK_SECONDS || 3),
    warmRollbackTtlMinutes: Number(env.WARM_ROLLBACK_TTL_MINUTES || 1440),
  };
}
