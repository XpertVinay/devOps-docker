import crypto from 'node:crypto';
import type { DbInstance } from '../db/schema.js';
import { decryptSecret, sha256Hex } from './crypto.js';

export type CiScope = 'deploy:trigger' | 'deploy:read' | 'logs:read';

export interface VerifiedCiToken {
  id: string;
  name: string;
  scopes: CiScope[];
  projectScope: string | null;
}

export interface HmacHeaders {
  apiKeyId: string;
  timestamp: string;
  nonce: string;
  signature: string;
}

export const MAX_TIMESTAMP_DRIFT_SEC = 300;

export function buildCanonicalHmacPayload(
  method: string,
  pathWithQuery: string,
  timestamp: string,
  nonce: string,
  rawBody: string | Buffer,
): string {
  const bodyHash = sha256Hex(rawBody);
  return `${method.toUpperCase()}\n${pathWithQuery}\n${timestamp}\n${nonce}\n${bodyHash}`;
}

export function computeHmacSignature(secret: string, canonicalPayload: string): string {
  return crypto.createHmac('sha256', secret).update(canonicalPayload, 'utf8').digest('hex');
}

export function verifyHmacRequest(
  db: DbInstance,
  encryptionKey: Buffer,
  params: {
    method: string;
    pathWithQuery: string;
    rawBody: string | Buffer;
    headers: HmacHeaders;
    requiredScope: CiScope;
    projectSlug?: string;
    nowSec?: number;
  },
): { ok: true; token: VerifiedCiToken } | { ok: false; status: number; error: string } {
  const { apiKeyId, timestamp, nonce, signature } = params.headers;
  if (!apiKeyId || !timestamp || !nonce || !signature) {
    return { ok: false, status: 401, error: 'Missing required CI/CD HMAC authentication headers' };
  }

  const tsNum = Number(timestamp);
  const nowSec = params.nowSec ?? Math.floor(Date.now() / 1000);
  if (!Number.isFinite(tsNum) || Math.abs(nowSec - tsNum) > MAX_TIMESTAMP_DRIFT_SEC) {
    return { ok: false, status: 401, error: 'Request timestamp outside allowed ±300s window' };
  }

  if (nonce.length < 8 || nonce.length > 128) {
    return { ok: false, status: 401, error: 'Invalid nonce length' };
  }

  const row = db
    .prepare(
      `SELECT id, name, secret_enc, scopes_json, project_scope, revoked_at
       FROM api_tokens WHERE id = ?`,
    )
    .get(apiKeyId) as
    | {
        id: string;
        name: string;
        secret_enc: string;
        scopes_json: string;
        project_scope: string | null;
        revoked_at: string | null;
      }
    | undefined;

  if (!row || row.revoked_at) {
    return { ok: false, status: 401, error: 'Invalid or revoked API key' };
  }

  const scopes = JSON.parse(row.scopes_json) as CiScope[];
  if (!scopes.includes(params.requiredScope)) {
    return { ok: false, status: 403, error: `Token lacks required scope: ${params.requiredScope}` };
  }

  if (row.project_scope && params.projectSlug && row.project_scope !== params.projectSlug) {
    return { ok: false, status: 403, error: `Token restricted to project '${row.project_scope}'` };
  }

  let secret: string;
  try {
    secret = decryptSecret(row.secret_enc, encryptionKey);
  } catch {
    return { ok: false, status: 500, error: 'Failed to decrypt API token secret' };
  }

  const canonical = buildCanonicalHmacPayload(
    params.method,
    params.pathWithQuery,
    timestamp,
    nonce,
    params.rawBody,
  );
  const expectedHex = computeHmacSignature(secret, canonical);
  const providedClean = signature.replace(/^sha256=/i, '').toLowerCase();

  const expectedBuf = Buffer.from(expectedHex, 'hex');
  const providedBuf = Buffer.from(providedClean, 'hex');
  if (
    expectedBuf.length !== providedBuf.length ||
    !crypto.timingSafeEqual(expectedBuf, providedBuf)
  ) {
    return { ok: false, status: 401, error: 'Invalid HMAC signature' };
  }

  // Enforce replay protection AFTER cryptographic signature verification
  db.prepare(`DELETE FROM used_nonces WHERE expires_at < ?`).run(nowSec);
  try {
    db.prepare(`INSERT INTO used_nonces (nonce, expires_at) VALUES (?, ?)`).run(
      `${apiKeyId}:${nonce}`,
      nowSec + MAX_TIMESTAMP_DRIFT_SEC * 2,
    );
  } catch {
    return { ok: false, status: 401, error: 'Replay detected: nonce already used' };
  }

  db.prepare(`UPDATE api_tokens SET last_used_at = datetime('now') WHERE id = ?`).run(row.id);

  return {
    ok: true,
    token: {
      id: row.id,
      name: row.name,
      scopes,
      projectScope: row.project_scope,
    },
  };
}
