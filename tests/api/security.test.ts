// App security (docs/SECURITY.md): login via Cloudflare Access, CSRF, headers, local-only bypass.
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { env } from 'cloudflare:test';
import { sign } from 'hono/jwt';
import { app } from '../../src/worker/app';
import { resetAccessKeyCache } from '../../src/worker/security';

const HOST = 'https://shotlog.example.workers.dev';
const TEAM = 'myteam.cloudflareaccess.com';
const AUD = 'aud-shotlog-123';
const prod = { ...env, AUTH_DISABLED: 'false', ACCESS_TEAM_DOMAIN: TEAM, ACCESS_AUD: AUD };
const local = { ...env, AUTH_DISABLED: 'true' };

let privateJwk: JsonWebKey & { kid: string };
let publicJwk: JsonWebKey & { kid: string };

beforeAll(async () => {
  const pair = await crypto.subtle.generateKey(
    { name: 'RSASSA-PKCS1-v1_5', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' }, true, ['sign', 'verify'],
  ) as CryptoKeyPair;
  privateJwk = { ...(await crypto.subtle.exportKey('jwk', pair.privateKey)) as JsonWebKey, kid: 'k1' };
  publicJwk = { ...(await crypto.subtle.exportKey('jwk', pair.publicKey)) as JsonWebKey, kid: 'k1', alg: 'RS256', use: 'sig' } as JsonWebKey & { kid: string };
});

/** Pretend to be Cloudflare Access's public-key endpoint. */
function mockAccessCerts() {
  const real = globalThis.fetch;
  return vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    if (url === `https://${TEAM}/cdn-cgi/access/certs`) return Response.json({ keys: [publicJwk] });
    return real(input as RequestInfo, init);
  });
}
afterEach(() => { vi.restoreAllMocks(); resetAccessKeyCache(); });

const token = (over: Record<string, unknown> = {}) => {
  const now = Math.floor(Date.now() / 1000);
  return sign({ aud: [AUD], iss: `https://${TEAM}`, email: 'me@example.com', iat: now, nbf: now - 5, exp: now + 3600, ...over }, privateJwk as never, 'RS256');
};

describe('login (Cloudflare Access token)', () => {
  it('accepts a valid Access token', async () => {
    mockAccessCerts();
    const res = await app.request(`${HOST}/api/status`, { headers: { 'Cf-Access-Jwt-Assertion': await token() } }, prod);
    expect(res.status).toBe(200);
  });

  it('also accepts the Access cookie', async () => {
    mockAccessCerts();
    const res = await app.request(`${HOST}/api/status`, { headers: { Cookie: `CF_Authorization=${await token()}` } }, prod);
    expect(res.status).toBe(200);
  });

  it.each([
    ['no token', async () => ({})],
    ['wrong audience (another Access app)', async () => ({ 'Cf-Access-Jwt-Assertion': await token({ aud: ['someone-else'] }) })],
    ['wrong issuer', async () => ({ 'Cf-Access-Jwt-Assertion': await token({ iss: 'https://evil.cloudflareaccess.com' }) })],
    ['expired', async () => ({ 'Cf-Access-Jwt-Assertion': await token({ exp: Math.floor(Date.now() / 1000) - 60 }) })],
    ['forged signature', async () => ({ 'Cf-Access-Jwt-Assertion': `${(await token()).slice(0, -6)}AAAAAA` })],
  ])('rejects %s', async (_name, headers) => {
    mockAccessCerts();
    const res = await app.request(`${HOST}/api/status`, { headers: await headers() }, prod);
    expect(res.status).toBe(401);
  });

  it('fails closed when Access is not configured', async () => {
    const res = await app.request(`${HOST}/api/status`, {}, { ...env, AUTH_DISABLED: 'false', ACCESS_TEAM_DOMAIN: '', ACCESS_AUD: '' });
    expect(res.status).toBe(503);
  });

  it('ignores AUTH_DISABLED on a real hostname (it only works on your own machine)', async () => {
    const res = await app.request(`${HOST}/api/status`, {}, { ...local, ACCESS_TEAM_DOMAIN: '', ACCESS_AUD: '' });
    expect(res.status).toBe(503);
    const ok = await app.request('http://localhost:8787/api/status', {}, local);
    expect(ok.status).toBe(200);
  });
});

describe('cross-site requests (CSRF)', () => {
  const json = { 'Content-Type': 'application/json' };
  const newCoffee = JSON.stringify({ name: 'CSRF test' });

  it('refuses changes started by another website', async () => {
    const a = await app.request('http://localhost/api/coffees', { method: 'POST', body: newCoffee, headers: { ...json, 'Sec-Fetch-Site': 'cross-site', Origin: 'https://evil.example' } }, local);
    expect(a.status).toBe(403);
    const b = await app.request('http://localhost/api/coffees', { method: 'POST', body: newCoffee, headers: { ...json, Origin: 'https://evil.example' } }, local);
    expect(b.status).toBe(403);
    const c = await app.request('http://localhost/api/shots/1/apply-advice', { method: 'POST', headers: { 'Sec-Fetch-Site': 'same-site' } }, local);
    expect(c.status).toBe(403);
  });

  it('refuses JSON sent as a plain form/text body', async () => {
    const res = await app.request('http://localhost/api/coffees', { method: 'POST', body: newCoffee, headers: { 'Content-Type': 'text/plain' } }, local);
    expect(res.status).toBe(415);
  });

  it("accepts changes from Shotlog's own pages", async () => {
    const res = await app.request('http://localhost/api/coffees', { method: 'POST', body: newCoffee, headers: { ...json, 'Sec-Fetch-Site': 'same-origin', Origin: 'http://localhost' } }, local);
    expect(res.status).toBe(201);
  });

  it('reading is unaffected', async () => {
    const res = await app.request('http://localhost/api/coffees', { headers: { 'Sec-Fetch-Site': 'cross-site' } }, local);
    expect(res.status).toBe(200);
  });
});

describe('security headers', () => {
  it('API responses carry them', async () => {
    const res = await app.request('http://localhost/api/status', {}, local);
    expect(res.headers.get('X-Content-Type-Options')).toBe('nosniff');
    expect(res.headers.get('X-Frame-Options')).toBe('SAMEORIGIN');
    expect(res.headers.get('Referrer-Policy')).toBe('no-referrer');
    expect(res.headers.get('Cross-Origin-Resource-Policy')).toBe('same-origin');
  });
});
