export type UserRole = 'admin' | 'approver' | 'operator' | 'viewer';

export interface AuthUser {
  id: string;
  email: string;
  name: string;
  role: UserRole;
  totpEnabled: boolean;
  isActive?: boolean;
  createdAt?: string;
}

export interface ContainerItem {
  id: string;
  shortId: string;
  names: string[];
  projectGroup: string;
  image: string;
  imageId: string;
  state: string;
  status: string;
  created: number;
  ports: Array<{ IP?: string; PrivatePort: number; PublicPort?: number; Type: string }>;
  proxyRoutes?: Array<{ port: number; targetPort: number; env: 'preprod' | 'prod'; url: string }>;
  labels: Record<string, string>;
  mounts: Array<{ Type: string; Name?: string; Source: string; Destination: string }>;
  networkNames: string[];
}

export interface ContainerGroup {
  projectGroup: string;
  total: number;
  running: number;
  containers: ContainerItem[];
}

export interface ImageItem {
  id: string;
  shortId: string;
  repoTags: string[];
  size: number;
  created: number;
  labels: Record<string, string>;
  inUse: boolean;
}

export interface VolumeItem {
  name: string;
  driver: string;
  mountpoint: string;
  scope: string;
  labels: Record<string, string>;
  createdAt: string | null;
  attachedContainers: string[];
}

export interface LogEntry {
  id?: number;
  containerId: string;
  containerName: string;
  stream: 'stdout' | 'stderr' | 'system';
  level: 'info' | 'warn' | 'error';
  message: string;
  ts: string;
}

export interface ProjectItem {
  id: string;
  slug: string;
  name: string;
  prodDomain: string | null;
  preprodDomain: string | null;
  prodPort: number;
  preprodPort: number;
  containerPort: number;
  healthcheckPath: string;
  smokeCmd: string | null;
  networkName: string;
  activeSlot: 'blue' | 'green' | null;
  warmSlot: 'blue' | 'green' | null;
  activeDeploymentId: string | null;
  warmDeploymentId: string | null;
  source?: string;
  configPath?: string | null;
  detectedFiles?: string[];
  autoDetected?: boolean;
  buildContext?: string | null;
  buildDockerfile?: string | null;
  defaultImage?: string | null;
}

export interface DeploymentItem {
  id: string;
  projectId: string;
  projectSlug?: string;
  projectName?: string;
  imageRef: string;
  gitSha: string | null;
  triggeredBy: string;
  triggerChannel: 'https' | 'tcp' | 'ui';
  status: string;
  targetSlot: 'blue' | 'green';
  buildContext?: string | null;
  preprodContainerId: string | null;
  preprodContainerName: string | null;
  prodContainerId: string | null;
  previousContainerId: string | null;
  previewUrl: string | null;
  healthSummary: { healthy: boolean; status: string; reason: string; httpStatus?: number } | null;
  testSummary: { executed: boolean; passed: boolean; exitCode?: number; output: string } | null;
  errorMessage: string | null;
  approvedBy: string | null;
  approvedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface CrashReportItem {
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

export interface ApiTokenItem {
  id: string;
  name: string;
  keyPrefix: string;
  scopes: string[];
  projectScope: string | null;
  lastUsedAt: string | null;
  revokedAt: string | null;
  createdAt: string;
}

export interface AuditLogItem {
  id: number;
  actorType: string;
  actorId: string;
  actorLabel: string;
  action: string;
  target: string;
  metadata: unknown;
  ip: string | null;
  createdAt: string;
}

export interface BuildPathVerificationCheck {
  id: string;
  category: 'files' | 'dockerfile' | 'compose' | 'runtime';
  status: 'pass' | 'warn' | 'fail';
  title: string;
  detail: string;
}

export interface BuildPathFileChecksum {
  path: string;
  role: 'dockerfile' | 'compose' | 'dockerignore' | 'env' | 'env_example' | 'env_file';
  exists: boolean;
  sha256: string | null;
  sizeBytes: number | null;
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
    files: BuildPathFileChecksum[];
  };
  checks: BuildPathVerificationCheck[];
  summary: {
    passed: number;
    warnings: number;
    failed: number;
  };
  verifiedAt: string;
}
