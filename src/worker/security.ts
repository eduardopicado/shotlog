// Request-level security for the API (see docs/SECURITY.md).

import type { MiddlewareHandler } from 'hono';
import { getCookie } from 'hono/cookie';
import { verifyWithJwks } from 'hono/utils/jwt/jwt';
import type { HonoJsonWebKey } from 'hono/utils/jwt/jws';
import type { AppEnv } from './app';

const LOCAL_HOST = /^(localhost|127\.0\.0\.1|\[::1\])$|\.(localhost|test)$/;

/** True only when running on your own machine or in tests — never on a real hostname. */
export function isLocalRequest(url: string): boolean {
  return LOCAL_HOST.test(new URL(url).hostname);
}

/**
 * Login: Cloudflare Access sits in front of the Worker. As a second line of defence the
 * Worker verifies the Access token on every API request and refuses everything if Access
 * isn't configured (fails closed). AUTH_DISABLED is honoured only on local hostnames, so
 * setting it by mistake in production can't open the app.
 */
export const requireAccess: MiddlewareHandler<AppEnv> = async (c, next) => {
  if (c.env.AUTH_DISABLED === 'true' && isLocalRequest(c.req.url)) return next();
  const team = c.env.ACCESS_TEAM_DOMAIN?.replace(/^https?:\/\//, '').replace(/\/$/, '');
  const aud = c.env.ACCESS_AUD;
  if (!team || !aud) {
    return c.json({ error: 'Cloudflare Access is not configured (set ACCESS_TEAM_DOMAIN and ACCESS_AUD).' }, 503);
  }
  // Access sends the bare token in this header (no "Bearer" prefix) and also sets this cookie.
  const token = c.req.header('Cf-Access-Jwt-Assertion') ?? getCookie(c, 'CF_Authorization');
  if (!token) return c.json({ error: 'Not signed in. Reload the page to sign in with Cloudflare Access.' }, 401);
  try {
    await verifyWithJwks(token, {
      keys: await accessKeys(team),
      allowedAlgorithms: ['RS256'],
      verification: { aud, iss: `https://${team}` },
    });
  } catch {
    return c.json({ error: 'Your sign-in is not valid. Reload the page to sign in again.' }, 401);
  }
  return next();
};

/** Cloudflare Access's public signing keys, cached for an hour per Worker instance. */
let keyCache: { team: string; keys: HonoJsonWebKey[]; until: number } | null = null;
async function accessKeys(team: string): Promise<HonoJsonWebKey[]> {
  if (keyCache && keyCache.team === team && keyCache.until > Date.now()) return keyCache.keys;
  const res = await fetch(`https://${team}/cdn-cgi/access/certs`);
  if (!res.ok) throw new Error(`Access certs: ${res.status}`);
  const { keys } = await res.json() as { keys: HonoJsonWebKey[] };
  keyCache = { team, keys, until: Date.now() + 3_600_000 };
  return keys;
}

/** Test hook. */
export function resetAccessKeyCache(): void {
  keyCache = null;
}

const UNSAFE = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);

/**
 * CSRF protection: your browser sends the Access login cookie with any request to Shotlog,
 * even one started by another website. Changes are therefore accepted only from Shotlog's
 * own pages. Browsers label every request with Sec-Fetch-Site and Origin; anything that says
 * it came from elsewhere is refused. (JSON bodies must also be sent as application/json —
 * see `body()` — which other sites can't do without the browser asking permission first.)
 */
export const sameOriginOnly: MiddlewareHandler<AppEnv> = async (c, next) => {
  if (!UNSAFE.has(c.req.method)) return next();
  const site = c.req.header('Sec-Fetch-Site');
  const origin = c.req.header('Origin');
  const self = new URL(c.req.url).origin;
  const crossSite = site != null && site !== 'same-origin' && site !== 'none';
  const foreignOrigin = origin != null && origin !== self; // includes the opaque "null" origin
  if (crossSite || foreignOrigin) {
    return c.json({ error: 'Cross-site request refused' }, 403);
  }
  return next();
};
