import crypto from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { AppConfig } from '../config.js';
import type { DbInstance } from '../db/schema.js';
import { writeAuditLog } from '../db/schema.js';
import { decryptSecret, encryptSecret, hashPassword, sha256Hex, verifyPassword } from '../auth/crypto.js';
import {
  signAccessToken,
  signTotpChallenge,
  verifyTotpChallenge,
  type UserRole,
} from '../auth/jwt.js';
import { generateTotpEnrollment, renderTotpQrDataUrl, verifyTotpCode } from '../auth/totp.js';
import { createAuthGuards } from '../auth/rbac.js';

export function registerAuthRoutes(
  app: FastifyInstance,
  db: DbInstance,
  config: AppConfig,
  guards: ReturnType<typeof createAuthGuards>,
) {
  const issueSessionCookies = async (
    reply: import('fastify').FastifyReply,
    user: { id: string; email: string; name: string; role: UserRole },
    ip: string,
    userAgent?: string,
  ) => {
    const accessToken = await signAccessToken(
      { sub: user.id, email: user.email, name: user.name, role: user.role },
      config.jwtSecret,
      '15m',
    );
    const refreshRaw = crypto.randomBytes(32).toString('base64url');
    const refreshHash = sha256Hex(refreshRaw);
    const sessionId = crypto.randomUUID();
    const expiresAt = new Date(Date.now() + 7 * 24 * 3600 * 1000).toISOString();

    db.prepare(
      `INSERT INTO sessions (id, user_id, refresh_token_hash, expires_at, ip, user_agent)
       VALUES (?, ?, ?, ?, ?, ?)`,
    ).run(sessionId, user.id, refreshHash, expiresAt, ip, userAgent || null);

    reply.setCookie('dli_access', accessToken, {
      httpOnly: true,
      sameSite: 'strict',
      secure: config.cookieSecure,
      path: '/',
      maxAge: 15 * 60,
    });
    reply.setCookie('dli_refresh', `${sessionId}.${refreshRaw}`, {
      httpOnly: true,
      sameSite: 'strict',
      secure: config.cookieSecure,
      path: '/api/v1/auth',
      maxAge: 7 * 24 * 3600,
    });
  };

  app.post('/api/v1/auth/login', async (request, reply) => {
    const body = z
      .object({
        email: z.string().email(),
        password: z.string().min(1),
        totpCode: z.string().optional(),
      })
      .parse(request.body);

    const user = db
      .prepare(
        `SELECT id, email, name, role, password_hash, totp_secret_enc, totp_enabled, is_active
         FROM users WHERE email = ?`,
      )
      .get(body.email.toLowerCase()) as
      | {
          id: string;
          email: string;
          name: string;
          role: UserRole;
          password_hash: string;
          totp_secret_enc: string | null;
          totp_enabled: number;
          is_active: number;
        }
      | undefined;

    if (!user || !user.is_active || !(await verifyPassword(user.password_hash, body.password))) {
      return reply.code(401).send({ error: 'Invalid email or password' });
    }

    if (user.totp_enabled && user.totp_secret_enc) {
      if (!body.totpCode) {
        const challengeToken = await signTotpChallenge(user.id, config.jwtSecret);
        return reply.code(200).send({ requiresTotp: true, challengeToken });
      }
      const secret = decryptSecret(user.totp_secret_enc, config.encryptionKey);
      if (!verifyTotpCode(secret, body.totpCode)) {
        return reply.code(401).send({ error: 'Invalid 2FA verification code' });
      }
    }

    await issueSessionCookies(reply, user, request.ip, request.headers['user-agent']);
    writeAuditLog(db, {
      actorType: 'user',
      actorId: user.id,
      actorLabel: user.email,
      action: 'auth.login',
      target: user.id,
      ip: request.ip,
    });

    return {
      requiresTotp: false,
      user: {
        id: user.id,
        email: user.email,
        name: user.name,
        role: user.role,
        totpEnabled: Boolean(user.totp_enabled),
      },
    };
  });

  app.post('/api/v1/auth/login/totp', async (request, reply) => {
    const body = z
      .object({ challengeToken: z.string().min(1), code: z.string().min(6) })
      .parse(request.body);

    const userId = await verifyTotpChallenge(body.challengeToken, config.jwtSecret);
    if (!userId) {
      return reply.code(401).send({ error: 'Expired or invalid 2FA challenge' });
    }

    const user = db
      .prepare(
        `SELECT id, email, name, role, totp_secret_enc, totp_enabled, is_active FROM users WHERE id = ?`,
      )
      .get(userId) as
      | {
          id: string;
          email: string;
          name: string;
          role: UserRole;
          totp_secret_enc: string | null;
          totp_enabled: number;
          is_active: number;
        }
      | undefined;

    if (!user || !user.is_active || !user.totp_secret_enc) {
      return reply.code(401).send({ error: 'User unavailable' });
    }

    const secret = decryptSecret(user.totp_secret_enc, config.encryptionKey);
    if (!verifyTotpCode(secret, body.code)) {
      return reply.code(401).send({ error: 'Invalid 2FA code' });
    }

    await issueSessionCookies(reply, user, request.ip, request.headers['user-agent']);
    writeAuditLog(db, {
      actorType: 'user',
      actorId: user.id,
      actorLabel: user.email,
      action: 'auth.login_totp',
      target: user.id,
      ip: request.ip,
    });

    return {
      user: {
        id: user.id,
        email: user.email,
        name: user.name,
        role: user.role,
        totpEnabled: Boolean(user.totp_enabled),
      },
    };
  });

  app.post('/api/v1/auth/refresh', async (request, reply) => {
    const rawCookie = request.cookies?.dli_refresh;
    if (!rawCookie || !rawCookie.includes('.')) {
      return reply.code(401).send({ error: 'No refresh session' });
    }
    const [sessionId, refreshRaw] = rawCookie.split('.');
    const session = db
      .prepare(`SELECT id, user_id, refresh_token_hash, expires_at FROM sessions WHERE id = ?`)
      .get(sessionId) as
      | { id: string; user_id: string; refresh_token_hash: string; expires_at: string }
      | undefined;

    if (
      !session ||
      session.refresh_token_hash !== sha256Hex(refreshRaw) ||
      new Date(session.expires_at).getTime() < Date.now()
    ) {
      return reply.code(401).send({ error: 'Refresh session expired or invalid' });
    }

    const user = db
      .prepare(`SELECT id, email, name, role, is_active FROM users WHERE id = ?`)
      .get(session.user_id) as
      | { id: string; email: string; name: string; role: UserRole; is_active: number }
      | undefined;
    if (!user || !user.is_active) {
      return reply.code(401).send({ error: 'Account inactive' });
    }

    db.prepare(`DELETE FROM sessions WHERE id = ?`).run(session.id);
    await issueSessionCookies(reply, user, request.ip, request.headers['user-agent']);
    return { ok: true };
  });

  app.post('/api/v1/auth/logout', async (request, reply) => {
    const rawCookie = request.cookies?.dli_refresh;
    if (rawCookie && rawCookie.includes('.')) {
      const [sessionId] = rawCookie.split('.');
      db.prepare(`DELETE FROM sessions WHERE id = ?`).run(sessionId);
    }
    reply.clearCookie('dli_access', { path: '/' });
    reply.clearCookie('dli_refresh', { path: '/api/v1/auth' });
    return { ok: true };
  });

  app.get('/api/v1/auth/me', { preHandler: [guards.requireUser()] }, async (request) => {
    const user = db
      .prepare(`SELECT id, email, name, role, totp_enabled, created_at FROM users WHERE id = ?`)
      .get(request.authUser!.sub) as {
      id: string;
      email: string;
      name: string;
      role: UserRole;
      totp_enabled: number;
      created_at: string;
    };
    return {
      user: {
        id: user.id,
        email: user.email,
        name: user.name,
        role: user.role,
        totpEnabled: Boolean(user.totp_enabled),
        createdAt: user.created_at,
      },
    };
  });

  app.post('/api/v1/auth/totp/setup', { preHandler: [guards.requireUser()] }, async (request) => {
    const { secretBase32, uri } = generateTotpEnrollment(request.authUser!.email);
    const qrDataUrl = await renderTotpQrDataUrl(uri);
    db.prepare(`UPDATE users SET totp_secret_enc = ?, totp_enabled = 0 WHERE id = ?`).run(
      encryptSecret(secretBase32, config.encryptionKey),
      request.authUser!.sub,
    );
    return { secretBase32, uri, qrDataUrl };
  });

  app.post('/api/v1/auth/totp/enable', { preHandler: [guards.requireUser()] }, async (request, reply) => {
    const body = z.object({ code: z.string().min(6) }).parse(request.body);
    const row = db
      .prepare(`SELECT totp_secret_enc FROM users WHERE id = ?`)
      .get(request.authUser!.sub) as { totp_secret_enc: string | null } | undefined;
    if (!row?.totp_secret_enc) {
      return reply.code(400).send({ error: 'Run TOTP setup first' });
    }
    const secret = decryptSecret(row.totp_secret_enc, config.encryptionKey);
    if (!verifyTotpCode(secret, body.code)) {
      return reply.code(400).send({ error: 'Invalid verification code' });
    }
    db.prepare(`UPDATE users SET totp_enabled = 1 WHERE id = ?`).run(request.authUser!.sub);
    writeAuditLog(db, {
      actorType: 'user',
      actorId: request.authUser!.sub,
      actorLabel: request.authUser!.email,
      action: 'auth.totp_enabled',
      target: request.authUser!.sub,
      ip: request.ip,
    });
    return { totpEnabled: true };
  });

  // Admin: User Management
  app.get('/api/v1/users', { preHandler: [guards.requireUser(['admin'])] }, async () => {
    const rows = db
      .prepare(
        `SELECT id, email, name, role, totp_enabled, is_active, created_at FROM users ORDER BY created_at DESC`,
      )
      .all() as Array<Record<string, unknown>>;
    return {
      users: rows.map((u) => ({
        id: u.id,
        email: u.email,
        name: u.name,
        role: u.role,
        totpEnabled: Boolean(u.totp_enabled),
        isActive: Boolean(u.is_active),
        createdAt: u.created_at,
      })),
    };
  });

  app.post('/api/v1/users', { preHandler: [guards.requireUser(['admin'])] }, async (request, reply) => {
    const body = z
      .object({
        email: z.string().email(),
        name: z.string().min(2),
        role: z.enum(['admin', 'approver', 'operator', 'viewer']),
        password: z.string().min(10),
      })
      .parse(request.body);

    const existing = db
      .prepare(`SELECT id FROM users WHERE email = ?`)
      .get(body.email.toLowerCase());
    if (existing) {
      return reply.code(409).send({ error: 'User with this email already exists' });
    }

    const id = crypto.randomUUID();
    const passwordHash = await hashPassword(body.password);
    db.prepare(
      `INSERT INTO users (id, email, name, role, password_hash) VALUES (?, ?, ?, ?, ?)`,
    ).run(id, body.email.toLowerCase(), body.name, body.role, passwordHash);

    writeAuditLog(db, {
      actorType: 'user',
      actorId: request.authUser!.sub,
      actorLabel: request.authUser!.email,
      action: 'user.created',
      target: body.email.toLowerCase(),
      metadata: { role: body.role },
      ip: request.ip,
    });

    return reply.code(201).send({
      user: { id, email: body.email.toLowerCase(), name: body.name, role: body.role },
    });
  });

  app.patch('/api/v1/users/:id', { preHandler: [guards.requireUser(['admin'])] }, async (request) => {
    const { id } = request.params as { id: string };
    const body = z
      .object({
        role: z.enum(['admin', 'approver', 'operator', 'viewer']).optional(),
        isActive: z.boolean().optional(),
      })
      .parse(request.body);

    if (body.role !== undefined) {
      db.prepare(`UPDATE users SET role = ?, updated_at = datetime('now') WHERE id = ?`).run(
        body.role,
        id,
      );
    }
    if (body.isActive !== undefined) {
      db.prepare(`UPDATE users SET is_active = ?, updated_at = datetime('now') WHERE id = ?`).run(
        body.isActive ? 1 : 0,
        id,
      );
    }
    return { ok: true };
  });

  // Admin: CI/CD API Token Management
  app.get('/api/v1/tokens', { preHandler: [guards.requireUser(['admin'])] }, async () => {
    const rows = db
      .prepare(
        `SELECT id, name, key_prefix, scopes_json, project_scope, last_used_at, revoked_at, created_at
         FROM api_tokens ORDER BY created_at DESC`,
      )
      .all() as Array<Record<string, unknown>>;
    return {
      tokens: rows.map((t) => ({
        id: t.id,
        name: t.name,
        keyPrefix: t.key_prefix,
        scopes: JSON.parse(String(t.scopes_json)),
        projectScope: t.project_scope,
        lastUsedAt: t.last_used_at,
        revokedAt: t.revoked_at,
        createdAt: t.created_at,
      })),
    };
  });

  app.post('/api/v1/tokens', { preHandler: [guards.requireUser(['admin'])] }, async (request, reply) => {
    const body = z
      .object({
        name: z.string().min(2),
        scopes: z.array(z.enum(['deploy:trigger', 'deploy:read', 'logs:read'])).min(1),
        projectScope: z.string().optional().nullable(),
      })
      .parse(request.body);

    const id = `dli_key_${crypto.randomBytes(6).toString('hex')}`;
    const secret = `dli_sec_${crypto.randomBytes(24).toString('base64url')}`;
    const keyPrefix = secret.slice(0, 14);
    const secretEnc = encryptSecret(secret, config.encryptionKey);

    db.prepare(
      `INSERT INTO api_tokens (id, name, key_prefix, secret_enc, scopes_json, project_scope, created_by)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      id,
      body.name,
      keyPrefix,
      secretEnc,
      JSON.stringify(body.scopes),
      body.projectScope || null,
      request.authUser!.sub,
    );

    writeAuditLog(db, {
      actorType: 'user',
      actorId: request.authUser!.sub,
      actorLabel: request.authUser!.email,
      action: 'ci_token.created',
      target: id,
      metadata: { name: body.name, scopes: body.scopes, projectScope: body.projectScope || null },
      ip: request.ip,
    });

    // Secret returned ONCE upon creation
    return reply.code(201).send({
      token: {
        id,
        name: body.name,
        secret,
        scopes: body.scopes,
        projectScope: body.projectScope || null,
      },
    });
  });

  app.delete('/api/v1/tokens/:id', { preHandler: [guards.requireUser(['admin'])] }, async (request) => {
    const { id } = request.params as { id: string };
    db.prepare(`UPDATE api_tokens SET revoked_at = datetime('now') WHERE id = ?`).run(id);
    writeAuditLog(db, {
      actorType: 'user',
      actorId: request.authUser!.sub,
      actorLabel: request.authUser!.email,
      action: 'ci_token.revoked',
      target: id,
      ip: request.ip,
    });
    return { ok: true };
  });

  app.get('/api/v1/audit', { preHandler: [guards.requireUser(['admin', 'approver'])] }, async (request) => {
    const query = request.query as { limit?: string };
    const limit = Math.min(Number(query.limit || 100), 500);
    const rows = db
      .prepare(`SELECT * FROM audit_logs ORDER BY id DESC LIMIT ?`)
      .all(limit) as Array<Record<string, unknown>>;
    return {
      logs: rows.map((r) => ({
        id: r.id,
        actorType: r.actor_type,
        actorId: r.actor_id,
        actorLabel: r.actor_label,
        action: r.action,
        target: r.target,
        metadata: r.metadata_json ? JSON.parse(String(r.metadata_json)) : null,
        ip: r.ip,
        createdAt: r.created_at,
      })),
    };
  });
}
