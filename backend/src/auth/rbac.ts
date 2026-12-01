import crypto from 'node:crypto';
import type { FastifyReply, FastifyRequest } from 'fastify';
import type { AppConfig } from '../config.js';
import type { DbInstance } from '../db/schema.js';
import { verifyAccessToken, type AccessTokenPayload, type UserRole } from './jwt.js';
import { verifyHmacRequest, type CiScope, type VerifiedCiToken } from './hmac.js';
import { hashPassword } from './crypto.js';

declare module 'fastify' {
  interface FastifyRequest {
    authUser?: AccessTokenPayload;
    ciToken?: VerifiedCiToken;
    rawBodyString?: string;
  }
}

export async function ensureBootstrapAdmin(db: DbInstance, config: AppConfig): Promise<void> {
  const row = db.prepare(`SELECT COUNT(*) as cnt FROM users`).get() as { cnt: number };
  if (row.cnt > 0) return;

  const password =
    config.bootstrapAdminPassword || crypto.randomBytes(18).toString('base64url');
  const passwordHash = await hashPassword(password);
  const id = crypto.randomUUID();

  db.prepare(
    `INSERT INTO users (id, email, name, role, password_hash)
     VALUES (?, ?, ?, 'admin', ?)`,
  ).run(id, config.bootstrapAdminEmail.toLowerCase(), config.bootstrapAdminName, passwordHash);

  if (!config.bootstrapAdminPassword) {
    console.log(
      `\n[BOOTSTRAP] Created initial admin user:\n  Email: ${config.bootstrapAdminEmail}\n  One-Time Password: ${password}\n`,
    );
  }
}

export function createAuthGuards(db: DbInstance, config: AppConfig) {
  async function extractUser(request: FastifyRequest): Promise<AccessTokenPayload | null> {
    const cookieToken = request.cookies?.dli_access;
    const authHeader = request.headers.authorization;
    const bearer =
      authHeader && authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : null;
    const token = cookieToken || bearer;
    if (!token) return null;
    const payload = await verifyAccessToken(token, config.jwtSecret);
    if (!payload) return null;

    const userRow = db
      .prepare(`SELECT is_active, role FROM users WHERE id = ?`)
      .get(payload.sub) as { is_active: number; role: UserRole } | undefined;
    if (!userRow || !userRow.is_active) return null;

    return { ...payload, role: userRow.role };
  }

  function requireUser(allowedRoles?: UserRole[]) {
    return async (request: FastifyRequest, reply: FastifyReply) => {
      const user = await extractUser(request);
      if (!user) {
        return reply.code(401).send({ error: 'Authentication required' });
      }
      if (allowedRoles && !allowedRoles.includes(user.role)) {
        return reply.code(403).send({
          error: `Insufficient role. Required one of: ${allowedRoles.join(', ')}`,
        });
      }
      request.authUser = user;
    };
  }

  function requireUserOrCi(options: {
    userRoles?: UserRole[];
    ciScope: CiScope;
    extractProjectSlug?: (req: FastifyRequest) => string | undefined;
  }) {
    return async (request: FastifyRequest, reply: FastifyReply) => {
      const apiKeyId = request.headers['x-api-key-id'];
      if (typeof apiKeyId === 'string' && apiKeyId.length > 0) {
        const res = verifyHmacRequest(db, config.encryptionKey, {
          method: request.method,
          pathWithQuery: request.url,
          rawBody: request.rawBodyString ?? '',
          headers: {
            apiKeyId,
            timestamp: String(request.headers['x-timestamp'] || ''),
            nonce: String(request.headers['x-nonce'] || ''),
            signature: String(request.headers['x-signature'] || ''),
          },
          requiredScope: options.ciScope,
          projectSlug: options.extractProjectSlug?.(request),
        });
        if (!res.ok) {
          return reply.code(res.status).send({ error: res.error });
        }
        request.ciToken = res.token;
        return;
      }

      const user = await extractUser(request);
      if (!user) {
        return reply.code(401).send({ error: 'Authentication required (JWT or CI HMAC)' });
      }
      if (options.userRoles && !options.userRoles.includes(user.role)) {
        return reply.code(403).send({
          error: `Insufficient role. Required one of: ${options.userRoles.join(', ')}`,
        });
      }
      request.authUser = user;
    };
  }

  return { extractUser, requireUser, requireUserOrCi };
}
