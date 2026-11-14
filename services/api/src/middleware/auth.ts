import type { NextFunction, Request, Response } from 'express';
import { createHash, timingSafeEqual } from 'node:crypto';
import { createRemoteJWKSet, jwtVerify } from 'jose';
import type { Config } from '../config.js';

/** Returns the verified `sub` claim or throws. Injectable so routes can be tested without Supabase. */
export type VerifyJwt = (token: string) => Promise<string>;

export function createSupabaseVerifier(cfg: Pick<Config, 'SUPABASE_URL'>): VerifyJwt {
  const base = cfg.SUPABASE_URL.replace(/\/$/, '');
  const jwks = createRemoteJWKSet(new URL(`${base}/auth/v1/.well-known/jwks.json`));
  return async (token) => {
    const { payload } = await jwtVerify(token, jwks, { issuer: `${base}/auth/v1`, audience: 'authenticated' });
    if (typeof payload.sub !== 'string') throw new Error('token has no subject');
    return payload.sub;
  };
}

function bearer(req: Request): string | null {
  const h = req.headers.authorization;
  if (!h || !h.startsWith('Bearer ')) return null;
  return h.slice(7).trim() || null;
}

/** Authenticates the single allowed user. Sets res.locals.userId. */
export function requireUser(cfg: Pick<Config, 'ALLOWED_USER_ID'>, verify: VerifyJwt) {
  return async (req: Request, res: Response, next: NextFunction) => {
    const token = bearer(req);
    if (!token) return void res.status(401).json({ error: 'missing bearer token' });
    let sub: string;
    try {
      sub = await verify(token);
    } catch {
      return void res.status(401).json({ error: 'invalid token' });
    }
    if (sub !== cfg.ALLOWED_USER_ID) return void res.status(403).json({ error: 'user not allowed' });
    res.locals.userId = sub;
    next();
  };
}

/** Constant-time comparison that does not leak length. */
export function safeEqual(a: string, b: string): boolean {
  const ha = createHash('sha256').update(a).digest();
  const hb = createHash('sha256').update(b).digest();
  return timingSafeEqual(ha, hb);
}

/** Service-to-service auth for /internal/* (the Python worker). */
export function requireServiceToken(cfg: Pick<Config, 'AI_SERVICE_AUTH_TOKEN'>) {
  return (req: Request, res: Response, next: NextFunction) => {
    const token = bearer(req);
    if (!token || !safeEqual(token, cfg.AI_SERVICE_AUTH_TOKEN)) {
      return void res.status(401).json({ error: 'unauthorized' });
    }
    next();
  };
}
