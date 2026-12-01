import fs from 'node:fs';
import path from 'node:path';
import Docker from 'dockerode';
import type { AppConfig } from '../config.js';

export function createDockerClient(config: AppConfig): Docker {
  if (config.dockerProxyHost) {
    return new Docker({
      protocol: 'http',
      host: config.dockerProxyHost,
      port: config.dockerProxyPort,
    });
  }

  if (config.dockerHost) {
    if (config.dockerHost.startsWith('unix://')) {
      return new Docker({ socketPath: config.dockerHost.replace('unix://', '') });
    }
    const url = new URL(config.dockerHost.replace(/^tcp:\/\//, 'http://'));
    const opts: Docker.DockerOptions = {
      protocol: config.dockerTlsVerify ? 'https' : 'http',
      host: url.hostname,
      port: Number(url.port || (config.dockerTlsVerify ? 2376 : 2375)),
    };
    if (config.dockerTlsVerify && config.dockerCertPath) {
      opts.ca = fs.readFileSync(path.join(config.dockerCertPath, 'ca.pem'));
      opts.cert = fs.readFileSync(path.join(config.dockerCertPath, 'cert.pem'));
      opts.key = fs.readFileSync(path.join(config.dockerCertPath, 'key.pem'));
    }
    return new Docker(opts);
  }

  return new Docker({ socketPath: '/var/run/docker.sock' });
}

export async function checkDockerHealth(docker: Docker): Promise<{
  connected: boolean;
  serverVersion?: string;
  containers?: number;
  images?: number;
  error?: string;
}> {
  try {
    const info = await docker.info();
    return {
      connected: true,
      serverVersion: info.ServerVersion,
      containers: info.Containers,
      images: info.Images,
    };
  } catch (err) {
    return {
      connected: false,
      error: err instanceof Error ? err.message : 'Docker Engine unreachable',
    };
  }
}
