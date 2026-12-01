import fs from 'node:fs';
import net from 'node:net';
import tls from 'node:tls';
import type { Duplex } from 'node:stream';
import type { AppConfig } from '../config.js';
import type { DbInstance } from '../db/schema.js';
import { verifyHmacRequest } from '../auth/hmac.js';
import type { DeploymentEngine, DeploymentEventMessage } from '../deploy/deployment-engine.js';

interface TcpTriggerPayload {
  apiKeyId: string;
  timestamp: string;
  nonce: string;
  signature: string;
  action: 'deploy';
  projectSlug: string;
  imageRef: string;
  gitSha?: string;
  smokeCmd?: string;
  buildFromWorkspace?: boolean;
  buildContextPath?: string;
}

export class TcpTriggerServer {
  private server?: net.Server | tls.Server;

  constructor(
    private db: DbInstance,
    private engine: DeploymentEngine,
    private config: AppConfig,
  ) {}

  public handleConnection(socket: Duplex, remoteAddress = '127.0.0.1'): void {
    let buffer = '';
    let activeDeploymentId: string | null = null;
    let listener: ((ev: DeploymentEventMessage) => void) | null = null;

    const cleanup = () => {
      if (activeDeploymentId && listener) {
        this.engine.off(`deployment:${activeDeploymentId}`, listener);
      }
    };

    socket.on('close', cleanup);
    socket.on('error', cleanup);

    socket.on('data', async (chunk) => {
      buffer += chunk.toString('utf8');
      const newlineIdx = buffer.indexOf('\n');
      if (newlineIdx === -1) return;

      const line = buffer.slice(0, newlineIdx).trim();
      buffer = buffer.slice(newlineIdx + 1);
      if (!line) return;

      try {
        const msg = JSON.parse(line) as TcpTriggerPayload;
        if (msg.action !== 'deploy') {
          socket.write(JSON.stringify({ type: 'error', error: 'Unsupported action' }) + '\n');
          socket.end();
          return;
        }

        // Canonical body excludes signature field for verification
        const canonicalBody = JSON.stringify({
          action: msg.action,
          projectSlug: msg.projectSlug,
          imageRef: msg.imageRef,
          gitSha: msg.gitSha ?? null,
          smokeCmd: msg.smokeCmd ?? null,
          ...(msg.buildFromWorkspace !== undefined ? { buildFromWorkspace: msg.buildFromWorkspace } : {}),
          ...(msg.buildContextPath !== undefined ? { buildContextPath: msg.buildContextPath } : {}),
        });

        const auth = verifyHmacRequest(this.db, this.config.encryptionKey, {
          method: 'TCP',
          pathWithQuery: '/tcp/v1/deployments',
          rawBody: canonicalBody,
          headers: {
            apiKeyId: msg.apiKeyId,
            timestamp: msg.timestamp,
            nonce: msg.nonce,
            signature: msg.signature,
          },
          requiredScope: 'deploy:trigger',
          projectSlug: msg.projectSlug,
        });

        if (!auth.ok) {
          socket.write(JSON.stringify({ type: 'auth_error', status: auth.status, error: auth.error }) + '\n');
          socket.end();
          return;
        }

        const deployment = await this.engine.triggerDeployment({
          projectSlug: msg.projectSlug,
          imageRef: msg.imageRef,
          gitSha: msg.gitSha,
          smokeCmd: msg.smokeCmd,
          buildFromWorkspace: msg.buildFromWorkspace,
          buildContextPath: msg.buildContextPath,
          triggeredBy: auth.token.name,
          triggerChannel: 'tcp',
          ip: remoteAddress,
        });

        activeDeploymentId = deployment.id;
        socket.write(
          JSON.stringify({
            type: 'accepted',
            deploymentId: deployment.id,
            sseUrl: `/api/v1/deployments/${deployment.id}/events`,
            previewUrl: deployment.preview_url,
          }) + '\n',
        );

        listener = (ev: DeploymentEventMessage) => {
          if (socket.destroyed) return;
          socket.write(JSON.stringify(ev) + '\n');
          if (['deployed', 'deployment.failed', 'deployment.rejected', 'prod.healthy'].includes(ev.eventType)) {
            socket.end();
          }
        };

        for (const existing of this.engine.getEventsSince(deployment.id, 0)) {
          socket.write(JSON.stringify(existing) + '\n');
        }
        this.engine.on(`deployment:${deployment.id}`, listener);
      } catch (err) {
        socket.write(
          JSON.stringify({
            type: 'error',
            error: err instanceof Error ? err.message : 'Invalid TCP trigger frame',
          }) + '\n',
        );
        socket.end();
      }
    });
  }

  start(): Promise<number> {
    if (!this.config.tcpTriggerEnabled) return Promise.resolve(0);

    const handleSocket = (socket: net.Socket) => {
      this.handleConnection(socket, socket.remoteAddress);
    };

    return new Promise((resolve, reject) => {
      const useTls = Boolean(this.config.tcpTriggerTlsCert && this.config.tcpTriggerTlsKey);
      if (useTls) {
        const tlsOpts: tls.TlsOptions = {
          cert: fs.readFileSync(this.config.tcpTriggerTlsCert),
          key: fs.readFileSync(this.config.tcpTriggerTlsKey),
          ca: this.config.tcpTriggerTlsCa
            ? fs.readFileSync(this.config.tcpTriggerTlsCa)
            : undefined,
          requestCert: this.config.tcpTriggerRequireClientCert,
          rejectUnauthorized: this.config.tcpTriggerRequireClientCert,
          minVersion: 'TLSv1.2',
        };
        this.server = tls.createServer(tlsOpts, handleSocket);
      } else {
        this.server = net.createServer(handleSocket);
      }

      this.server.on('error', reject);
      this.server.listen(this.config.tcpTriggerPort, this.config.host, () => {
        const addr = this.server?.address();
        resolve(typeof addr === 'object' && addr ? addr.port : this.config.tcpTriggerPort);
      });
    });
  }

  async stop(): Promise<void> {
    if (!this.server) return;
    await new Promise<void>((resolve) => this.server!.close(() => resolve()));
    this.server = undefined;
  }
}
