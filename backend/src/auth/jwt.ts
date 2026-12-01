import { SignJWT, jwtVerify } from 'jose';

export type UserRole = 'admin' | 'approver' | 'operator' | 'viewer';

export interface AccessTokenPayload {
  sub: string;
  email: string;
  name: string;
  role: UserRole;
  typ: 'access';
}

export interface PendingTotpPayload {
  sub: string;
  typ: 'totp_challenge';
}

export async function signAccessToken(
  payload: Omit<AccessTokenPayload, 'typ'>,
  secret: string,
  expiresIn = '15m',
): Promise<string> {
  const key = new TextEncoder().encode(secret);
  return new SignJWT({ ...payload, typ: 'access' })
    .setProtectedHeader({ alg: 'HS256' })
    .setIssuedAt()
    .setExpirationTime(expiresIn)
    .sign(key);
}

export async function verifyAccessToken(token: string, secret: string): Promise<AccessTokenPayload | null> {
  try {
    const key = new TextEncoder().encode(secret);
    const { payload } = await jwtVerify(token, key);
    if (payload.typ !== 'access' || typeof payload.sub !== 'string') {
      return null;
    }
    return {
      sub: payload.sub,
      email: String(payload.email || ''),
      name: String(payload.name || ''),
      role: payload.role as UserRole,
      typ: 'access',
    };
  } catch {
    return null;
  }
}

export async function signTotpChallenge(userId: string, secret: string): Promise<string> {
  const key = new TextEncoder().encode(secret);
  return new SignJWT({ sub: userId, typ: 'totp_challenge' })
    .setProtectedHeader({ alg: 'HS256' })
    .setIssuedAt()
    .setExpirationTime('5m')
    .sign(key);
}

export async function verifyTotpChallenge(token: string, secret: string): Promise<string | null> {
  try {
    const key = new TextEncoder().encode(secret);
    const { payload } = await jwtVerify(token, key);
    if (payload.typ !== 'totp_challenge' || typeof payload.sub !== 'string') {
      return null;
    }
    return payload.sub;
  } catch {
    return null;
  }
}
