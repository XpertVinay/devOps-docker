import crypto from 'node:crypto';
import { afterEach, describe, expect, it } from 'vitest';
import * as OTPAuth from 'otpauth';
import { buildApp, type AppContext } from '../src/app.js';
import { buildCanonicalHmacPayload, computeHmacSignature } from '../src/auth/hmac.js';

function extractCookie(setCookie: string | string[] | undefined, name: string): string {
  const list = Array.isArray(setCookie) ? setCookie : setCookie ? [setCookie] : [];
  const found = list.find((c) => c.startsWith(`${name}=`));
  if (!found) throw new Error(`Cookie ${name} not found`);
  return found.split(';')[0];
}

describe('Auth, RBAC, TOTP 2FA & HMAC CI/CD Security', () => {
  let ctx: AppContext;

  afterEach(async () => {
    if (ctx) await ctx.shutdown();
  });

  it('enforces Argon2id login, RBAC roles, TOTP enrollment/challenge, and HMAC replay protection', async () => {
    ctx = await buildApp({
      config: {
        nodeEnv: 'test',
        dbPath: ':memory:',
        bootstrapAdminEmail: 'admin@test.local',
        bootstrapAdminPassword: 'SuperStrongPassword!1',
        tcpTriggerEnabled: false,
      },
      startBackgroundWorkers: false,
    });

    // 1. Wrong password fails
    const badLogin = await ctx.app.inject({
      method: 'POST',
      url: '/api/v1/auth/login',
      payload: { email: 'admin@test.local', password: 'wrong' },
    });
    expect(badLogin.statusCode).toBe(401);

    // 2. Valid admin login sets HttpOnly cookie
    const adminLogin = await ctx.app.inject({
      method: 'POST',
      url: '/api/v1/auth/login',
      payload: { email: 'admin@test.local', password: 'SuperStrongPassword!1' },
    });
    expect(adminLogin.statusCode).toBe(200);
    const adminCookie = extractCookie(adminLogin.headers['set-cookie'], 'dli_access');

    // 3. Create a viewer user
    const createViewer = await ctx.app.inject({
      method: 'POST',
      url: '/api/v1/users',
      headers: { cookie: adminCookie },
      payload: {
        email: 'viewer@test.local',
        name: 'Read Only',
        role: 'viewer',
        password: 'ViewerPassword!123',
      },
    });
    expect(createViewer.statusCode).toBe(201);

    const viewerLogin = await ctx.app.inject({
      method: 'POST',
      url: '/api/v1/auth/login',
      payload: { email: 'viewer@test.local', password: 'ViewerPassword!123' },
    });
    const viewerCookie = extractCookie(viewerLogin.headers['set-cookie'], 'dli_access');

    // Viewer cannot create CI tokens or projects (403)
    const viewerForbidden = await ctx.app.inject({
      method: 'POST',
      url: '/api/v1/tokens',
      headers: { cookie: viewerCookie },
      payload: { name: 'bad', scopes: ['deploy:trigger'] },
    });
    expect(viewerForbidden.statusCode).toBe(403);

    // 4. TOTP 2FA setup & login challenge
    const setupRes = await ctx.app.inject({
      method: 'POST',
      url: '/api/v1/auth/totp/setup',
      headers: { cookie: adminCookie },
    });
    expect(setupRes.statusCode).toBe(200);
    const { secretBase32 } = setupRes.json() as { secretBase32: string };
    const code = new OTPAuth.TOTP({
      algorithm: 'SHA1',
      digits: 6,
      period: 30,
      secret: OTPAuth.Secret.fromBase32(secretBase32),
    }).generate();

    const enableRes = await ctx.app.inject({
      method: 'POST',
      url: '/api/v1/auth/totp/enable',
      headers: { cookie: adminCookie },
      payload: { code },
    });
    expect(enableRes.statusCode).toBe(200);

    const totpLoginStep1 = await ctx.app.inject({
      method: 'POST',
      url: '/api/v1/auth/login',
      payload: { email: 'admin@test.local', password: 'SuperStrongPassword!1' },
    });
    expect(totpLoginStep1.json()).toMatchObject({ requiresTotp: true });
    const { challengeToken } = totpLoginStep1.json() as { challengeToken: string };

    const totpLoginStep2 = await ctx.app.inject({
      method: 'POST',
      url: '/api/v1/auth/login/totp',
      payload: { challengeToken, code },
    });
    expect(totpLoginStep2.statusCode).toBe(200);

    // 5. Create scoped CI/CD HMAC token & project
    const tokenRes = await ctx.app.inject({
      method: 'POST',
      url: '/api/v1/tokens',
      headers: { cookie: adminCookie },
      payload: {
        name: 'gh-actions',
        scopes: ['deploy:trigger', 'deploy:read'],
        projectScope: 'crm-web',
      },
    });
    expect(tokenRes.statusCode).toBe(201);
    const { token } = tokenRes.json() as { token: { id: string; secret: string } };

    // 6. Test HMAC signature verification + replay protection + scope restriction
    const rawBody = JSON.stringify({ projectSlug: 'other-app', imageRef: 'nginx:alpine' });
    const ts = String(Math.floor(Date.now() / 1000));
    const nonce = crypto.randomBytes(16).toString('hex');
    const sig = computeHmacSignature(
      token.secret,
      buildCanonicalHmacPayload('POST', '/api/v1/deployments', ts, nonce, rawBody),
    );

    // Scope mismatch ('other-app' vs 'crm-web') -> 403
    const scopeFail = await ctx.app.inject({
      method: 'POST',
      url: '/api/v1/deployments',
      headers: {
        'content-type': 'application/json',
        'x-api-key-id': token.id,
        'x-timestamp': ts,
        'x-nonce': nonce,
        'x-signature': sig,
      },
      payload: rawBody,
    });
    expect(scopeFail.statusCode).toBe(403);

    // Tampered signature -> 401
    const badSig = await ctx.app.inject({
      method: 'POST',
      url: '/api/v1/deployments',
      headers: {
        'content-type': 'application/json',
        'x-api-key-id': token.id,
        'x-timestamp': ts,
        'x-nonce': crypto.randomBytes(16).toString('hex'),
        'x-signature': 'deadbeef'.repeat(8),
      },
      payload: JSON.stringify({ projectSlug: 'crm-web', imageRef: 'nginx:alpine' }),
    });
    expect(badSig.statusCode).toBe(401);

    // Replayed nonce on valid project -> 401 on second call
    const validBody = JSON.stringify({ projectSlug: 'crm-web', imageRef: 'nginx:alpine' });
    const replayNonce = crypto.randomBytes(16).toString('hex');
    const validSig = computeHmacSignature(
      token.secret,
      buildCanonicalHmacPayload('POST', '/api/v1/deployments', ts, replayNonce, validBody),
    );

    const firstTry = await ctx.app.inject({
      method: 'POST',
      url: '/api/v1/deployments',
      headers: {
        'content-type': 'application/json',
        'x-api-key-id': token.id,
        'x-timestamp': ts,
        'x-nonce': replayNonce,
        'x-signature': validSig,
      },
      payload: validBody,
    });
    // Project doesn't exist yet -> 400 (meaning auth succeeded and nonce was consumed!)
    expect(firstTry.statusCode).toBe(400);

    const secondTry = await ctx.app.inject({
      method: 'POST',
      url: '/api/v1/deployments',
      headers: {
        'content-type': 'application/json',
        'x-api-key-id': token.id,
        'x-timestamp': ts,
        'x-nonce': replayNonce,
        'x-signature': validSig,
      },
      payload: validBody,
    });
    expect(secondTry.statusCode).toBe(401);
    expect(secondTry.json()).toMatchObject({ error: expect.stringContaining('Replay detected') });
  });
});
