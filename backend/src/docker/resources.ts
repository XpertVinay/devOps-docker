import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import { Readable } from 'node:stream';
import tar from 'tar-stream';
import type Docker from 'dockerode';
import type { AppConfig } from '../config.js';
import type { DbInstance } from '../db/schema.js';
import { extractProjectGroup } from './project-discovery.js';

export interface ContainerProxyRoute {
  port: number;
  targetPort: number;
  env: 'preprod' | 'prod';
  url: string;
}

export interface BuildJob {
  id: string;
  tag: string;
  status: 'running' | 'succeeded' | 'failed';
  message: string;
  error?: string;
  createdAt: string;
}

export class DockerResourcesService {
  private buildJobs = new Map<string, BuildJob>();
  public buildEvents = new EventEmitter();

  constructor(
    private docker: Docker,
    private db?: DbInstance,
    private config?: AppConfig,
  ) {
    this.buildEvents.setMaxListeners(100);
  }

  async listContainers() {
    const list = await this.docker.listContainers({ all: true });
    const projectsBySlug = new Map<
      string,
      {
        slug: string;
        prod_port: number;
        preprod_port: number;
        container_port: number;
        prod_domain: string | null;
        preprod_domain: string | null;
        active_slot: string | null;
      }
    >();
    if (this.db) {
      const rows = this.db
        .prepare(
          `SELECT slug, prod_port, preprod_port, container_port, prod_domain, preprod_domain, active_slot FROM projects`,
        )
        .all() as Array<{
        slug: string;
        prod_port: number;
        preprod_port: number;
        container_port: number;
        prod_domain: string | null;
        preprod_domain: string | null;
        active_slot: string | null;
      }>;
      for (const r of rows) {
        projectsBySlug.set(r.slug, r);
      }
    }

    const publicHost = this.config?.publicHost || 'localhost';

    return list.map((c) => {
      const names = (c.Names || []).map((n) => n.replace(/^\//, ''));
      const primaryName = names[0] || c.Id.slice(0, 12);
      const labels = c.Labels || {};
      const proxyRoutes: ContainerProxyRoute[] = [];

      if (labels['dli.managed'] === 'true' && labels['dli.project']) {
        const proj = projectsBySlug.get(labels['dli.project']);
        if (proj) {
          const slot = labels['dli.slot'];
          const isActiveProd = Boolean(proj.active_slot && slot && proj.active_slot === slot);
          if (isActiveProd && proj.prod_port) {
            proxyRoutes.push({
              port: proj.prod_port,
              targetPort: proj.container_port,
              env: 'prod',
              url: proj.prod_domain
                ? `http://${proj.prod_domain}`
                : `http://${publicHost}:${proj.prod_port}`,
            });
          }
          if (labels['dli.env'] === 'preprod' && proj.preprod_port && !isActiveProd) {
            proxyRoutes.push({
              port: proj.preprod_port,
              targetPort: proj.container_port,
              env: 'preprod',
              url: proj.preprod_domain
                ? `http://${proj.preprod_domain}`
                : `http://${publicHost}:${proj.preprod_port}`,
            });
          }
        }
      }

      return {
        id: c.Id,
        shortId: c.Id.slice(0, 12),
        names,
        projectGroup: extractProjectGroup(primaryName, labels),
        image: c.Image,
        imageId: c.ImageID,
        state: c.State,
        status: c.Status,
        created: c.Created,
        ports: c.Ports || [],
        proxyRoutes,
        labels,
        mounts: c.Mounts || [],
        networkNames: Object.keys(c.NetworkSettings?.Networks || {}),
      };
    });
  }

  async listGroupedContainers() {
    const containers = await this.listContainers();
    const map = new Map<string, typeof containers>();
    for (const c of containers) {
      const groupList = map.get(c.projectGroup) || [];
      groupList.push(c);
      map.set(c.projectGroup, groupList);
    }

    const groups = Array.from(map.entries())
      .map(([projectGroup, items]) => ({
        projectGroup,
        total: items.length,
        running: items.filter((i) => i.state === 'running').length,
        containers: items.sort((a, b) => (a.names[0] || '').localeCompare(b.names[0] || '')),
      }))
      .sort((a, b) => {
        if (a.projectGroup === 'standalone') return 1;
        if (b.projectGroup === 'standalone') return -1;
        return a.projectGroup.localeCompare(b.projectGroup);
      });

    return { containers, groups };
  }

  async inspectContainer(id: string) {
    return this.docker.getContainer(id).inspect();
  }

  async getContainerStats(id: string) {
    const stats = await this.docker.getContainer(id).stats({ stream: false });
    const cpuDelta =
      (stats.cpu_stats?.cpu_usage?.total_usage || 0) -
      (stats.precpu_stats?.cpu_usage?.total_usage || 0);
    const systemDelta =
      (stats.cpu_stats?.system_cpu_usage || 0) - (stats.precpu_stats?.system_cpu_usage || 0);
    const numCpus = stats.cpu_stats?.online_cpus || stats.cpu_stats?.cpu_usage?.percpu_usage?.length || 1;
    const cpuPercent = systemDelta > 0 ? (cpuDelta / systemDelta) * numCpus * 100 : 0;

    const memUsage = stats.memory_stats?.usage || 0;
    const memCache = stats.memory_stats?.stats?.cache || 0;
    const memUsed = Math.max(0, memUsage - memCache);
    const memLimit = stats.memory_stats?.limit || 1;

    return {
      cpuPercent: Number(cpuPercent.toFixed(2)),
      memUsedBytes: memUsed,
      memLimitBytes: memLimit,
      memPercent: Number(((memUsed / memLimit) * 100).toFixed(2)),
      pids: stats.pids_stats?.current || 0,
    };
  }

  async containerAction(id: string, action: 'start' | 'stop' | 'restart' | 'remove') {
    const c = this.docker.getContainer(id);
    if (action === 'start') await c.start();
    else if (action === 'stop') await c.stop({ t: 10 });
    else if (action === 'restart') await c.restart({ t: 10 });
    else if (action === 'remove') await c.remove({ force: true });
  }

  async listImages() {
    const [images, containers] = await Promise.all([
      this.docker.listImages({ all: false }),
      this.docker.listContainers({ all: true }),
    ]);

    const usedImageIds = new Set(containers.map((c) => c.ImageID));
    return images.map((img) => ({
      id: img.Id,
      shortId: img.Id.replace('sha256:', '').slice(0, 12),
      repoTags: img.RepoTags && img.RepoTags.length > 0 ? img.RepoTags : ['<none>:<none>'],
      repoDigests: img.RepoDigests || [],
      size: img.Size,
      created: img.Created,
      labels: img.Labels || {},
      inUse: usedImageIds.has(img.Id),
    }));
  }

  async pullImage(imageRef: string): Promise<void> {
    const stream = await this.docker.pull(imageRef);
    await new Promise<void>((resolve, reject) => {
      this.docker.modem.followProgress(stream, (err) => {
        if (err) reject(err);
        else resolve();
      });
    });
  }

  async removeImage(id: string, force = false) {
    return this.docker.getImage(id).remove({ force });
  }

  async pruneImages() {
    return this.docker.pruneImages();
  }

  startBuildFromDockerfile(params: {
    tag: string;
    dockerfile: string;
    files?: Record<string, string>;
    buildArgs?: Record<string, string>;
  }): BuildJob {
    const id = crypto.randomUUID();
    const job: BuildJob = {
      id,
      tag: params.tag,
      status: 'running',
      message: `Building image ${params.tag}...`,
      createdAt: new Date().toISOString(),
    };
    this.buildJobs.set(id, job);

    const pack = tar.pack();
    pack.entry({ name: 'Dockerfile' }, params.dockerfile);
    if (params.files) {
      for (const [filename, content] of Object.entries(params.files)) {
        const cleanName = filename.replace(/^\/+/, '');
        if (!cleanName || cleanName.includes('..')) continue;
        pack.entry({ name: cleanName }, content);
      }
    }
    pack.finalize();

    this.runBuildStream(job, pack as unknown as NodeJS.ReadableStream, params.buildArgs).catch(() => {});
    return job;
  }

  startBuildFromTarBuffer(params: {
    tag: string;
    tarBuffer: Buffer;
    dockerfilePath?: string;
    buildArgs?: Record<string, string>;
  }): BuildJob {
    const id = crypto.randomUUID();
    const job: BuildJob = {
      id,
      tag: params.tag,
      status: 'running',
      message: `Building image ${params.tag}...`,
      createdAt: new Date().toISOString(),
    };
    this.buildJobs.set(id, job);

    const stream = Readable.from(params.tarBuffer);
    this.runBuildStream(job, stream, params.buildArgs, params.dockerfilePath).catch(() => {});
    return job;
  }

  private async runBuildStream(
    job: BuildJob,
    contextStream: NodeJS.ReadableStream,
    buildArgs?: Record<string, string>,
    dockerfile?: string,
  ): Promise<void> {
    try {
      const stream = await this.docker.buildImage(contextStream, {
        t: job.tag,
        buildargs: buildArgs,
        dockerfile: dockerfile || 'Dockerfile',
      });

      await new Promise<void>((resolve, reject) => {
        this.docker.modem.followProgress(
          stream,
          (err) => {
            if (err) reject(err);
            else resolve();
          },
          (event: { error?: string }) => {
            if (event.error) {
              job.error = event.error;
            }
          },
        );
      });

      job.status = job.error ? 'failed' : 'succeeded';
      job.message =
        job.status === 'succeeded'
          ? `Image ${job.tag} built successfully.`
          : `Image build failed: ${job.error}`;
      this.buildEvents.emit(`build:${job.id}`, {
        type: 'done',
        status: job.status,
        message: job.message,
        error: job.error,
      });
    } catch (err) {
      job.status = 'failed';
      job.error = err instanceof Error ? err.message : 'Build failed';
      job.message = `Image build failed: ${job.error}`;
      this.buildEvents.emit(`build:${job.id}`, {
        type: 'done',
        status: 'failed',
        message: job.message,
        error: job.error,
      });
    }
  }

  getBuildJob(id: string): BuildJob | undefined {
    return this.buildJobs.get(id);
  }

  listBuildJobs(): BuildJob[] {
    return Array.from(this.buildJobs.values()).sort((a, b) =>
      b.createdAt.localeCompare(a.createdAt),
    );
  }

  async listVolumes() {
    const [volRes, containers] = await Promise.all([
      this.docker.listVolumes(),
      this.docker.listContainers({ all: true }),
    ]);

    const attachedMap = new Map<string, string[]>();
    for (const c of containers) {
      const cname = (c.Names?.[0] || c.Id.slice(0, 12)).replace(/^\//, '');
      for (const m of c.Mounts || []) {
        if (m.Type === 'volume' && m.Name) {
          const list = attachedMap.get(m.Name) || [];
          list.push(cname);
          attachedMap.set(m.Name, list);
        }
      }
    }

    return (volRes.Volumes || []).map((v) => ({
      name: v.Name,
      driver: v.Driver,
      mountpoint: v.Mountpoint,
      scope: v.Scope,
      labels: v.Labels || {},
      createdAt: (v as unknown as { CreatedAt?: string }).CreatedAt || null,
      attachedContainers: attachedMap.get(v.Name) || [],
    }));
  }

  async createVolume(name: string, driver = 'local', labels?: Record<string, string>) {
    return this.docker.createVolume({ Name: name, Driver: driver, Labels: labels });
  }

  async removeVolume(name: string, force = false) {
    return this.docker.getVolume(name).remove({ force });
  }

  async pruneVolumes() {
    return this.docker.pruneVolumes();
  }
}
