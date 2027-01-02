import { SELF, createExecutionContext, env } from 'cloudflare:test';
import { describe, expect, it } from 'vitest';
import { BASE, deliver, episodeRef, event, uniqueFeed, segment } from './helpers';

const REDIRECT = 'https://client.test/callback';
const SECRET = 'test-owner-secret';

function b64url(bytes: ArrayBuffer | Uint8Array): string {
  const arr = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  return btoa(String.fromCharCode(...arr)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

async function register(redirectUris = [REDIRECT]) {
  return SELF.fetch(`${BASE}/oauth/register`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ client_name: 'Test client', redirect_uris: redirectUris, token_endpoint_auth_method: 'none' }),
  });
}

/** Cookie header from a response's Set-Cookie values. */
function cookies(res: Response): string {
  return res.headers
    .getSetCookie()
    .map((c) => c.split(';')[0])
    .join('; ');
}

async function openConsent() {
  const client = (await (await register()).json()) as { client_id: string };
  const verifier = b64url(crypto.getRandomValues(new Uint8Array(32)));
  const challenge = b64url(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier)));
  const params = new URLSearchParams({
    response_type: 'code',
    client_id: client.client_id,
    redirect_uri: REDIRECT,
    scope: 'activity:read',
    state: 'xyz',
    code_challenge: challenge,
    code_challenge_method: 'S256',
    resource: `${BASE}/mcp`,
  });
  const page = await SELF.fetch(`${BASE}/authorize?${params}`);
  const html = await page.text();
  const handle = /name="handle" value="([^"]+)"/.exec(html)?.[1] ?? '';
  return { client, verifier, page, html, handle, cookie: cookies(page) };
}

async function approve(consent: Awaited<ReturnType<typeof openConsent>>, secret: string) {
  return SELF.fetch(`${BASE}/authorize`, {
    method: 'POST',
    redirect: 'manual',
    headers: { Cookie: consent.cookie, 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ handle: consent.handle, decision: 'approve', secret }),
  });
}

async function accessToken(): Promise<string> {
  const consent = await openConsent();
  const res = await approve(consent, SECRET);
  const code = new URL(res.headers.get('Location')!).searchParams.get('code')!;
  const token = await SELF.fetch(`${BASE}/oauth/token`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'authorization_code',
      code,
      redirect_uri: REDIRECT,
      client_id: consent.client.client_id,
      code_verifier: consent.verifier,
    }),
  });
  expect(token.status).toBe(200);
  return ((await token.json()) as { access_token: string }).access_token;
}

async function rpc(token: string | null, method: string, params: Record<string, unknown> = {}) {
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    Accept: 'application/json, text/event-stream',
    'MCP-Protocol-Version': '2025-06-18',
  };
  if (token) headers.Authorization = `Bearer ${token}`;
  return SELF.fetch(`${BASE}/mcp`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
  });
}

describe('MCP authorization', () => {
  it('answers 404 at /authorize when PUBLIC_ORIGIN is unset', async () => {
    const { default: worker } = await import('../src/index');
    const res = await worker.fetch(new Request(`${BASE}/authorize`), { ...env, PUBLIC_ORIGIN: '' }, createExecutionContext());
    expect(res.status).toBe(404);
  });

  it('challenges an unauthenticated call with the resource metadata', async () => {
    const res = await rpc(null, 'tools/list');
    expect(res.status).toBe(401);
    expect(res.headers.get('WWW-Authenticate')).toContain('resource_metadata');
    const meta = await SELF.fetch(`${BASE}/.well-known/oauth-protected-resource/mcp`);
    expect(await meta.json()).toMatchObject({ resource: `${BASE}/mcp`, authorization_servers: [BASE] });
  });

  it('registers only the configured redirect URIs', async () => {
    expect((await register()).status).toBe(201);
    expect((await register(['https://evil.test/callback'])).status).toBe(400);
    expect((await register([REDIRECT, 'https://evil.test/callback'])).status).toBe(400);
  });

  it('with no MCP_REDIRECT_URIS, registers any HTTPS or loopback client', async () => {
    const { default: worker } = await import('../src/index');
    const open = { ...env, MCP_REDIRECT_URIS: '' };
    const reg = (uri: string) =>
      worker.fetch(
        new Request(`${BASE}/oauth/register`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ client_name: 'Any client', redirect_uris: [uri], token_endpoint_auth_method: 'none' }),
        }),
        open,
        createExecutionContext(),
      );
    for (const ok of ['https://chat.example/oauth/callback', 'http://localhost:53682/callback', 'http://127.0.0.1:9000/cb']) {
      expect((await reg(ok)).status, ok).toBe(201);
    }
    for (const bad of ['http://chat.example/callback', 'http://10.0.0.1/callback', 'https://chat.example/cb#x', 'ftp://chat.example/cb']) {
      expect((await reg(bad)).status, bad).toBe(400);
    }
  });

  it('shows the consent page without framing and with the redirect host', async () => {
    const consent = await openConsent();
    expect(consent.page.status).toBe(200);
    expect(consent.html).toContain('client.test');
    expect(consent.html).toContain('Owner secret');
    expect(consent.html).toContain('https://client.test/callback');
    expect(consent.html).toContain('The name is not verified');
    expect(consent.handle).not.toBe('');
  });

  it('refuses a wrong owner secret and keeps the page usable', async () => {
    const consent = await openConsent();
    expect((await approve(consent, 'wrong')).status).toBe(403);
    const res = await approve(consent, SECRET);
    expect(res.status).toBe(302);
    expect(res.headers.get('Location')).toMatch(/^https:\/\/client\.test\/callback\?.*code=/);
  });

  it('redirects a denial back to the client', async () => {
    const consent = await openConsent();
    const res = await SELF.fetch(`${BASE}/authorize`, {
      method: 'POST',
      redirect: 'manual',
      headers: { Cookie: consent.cookie, 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ handle: consent.handle, decision: 'deny' }),
    });
    expect(res.status).toBe(302);
    expect(res.headers.get('Location')).toContain('error=access_denied');
  });

  it('does not accept the read token at /mcp', async () => {
    expect((await rpc('test-read-token', 'tools/list')).status).toBe(401);
  });
});

describe('MCP tools', () => {
  it('lists one read-only tool per read endpoint', async () => {
    const res = await rpc(await accessToken(), 'tools/list');
    expect(res.status).toBe(200);
    const body = (await res.json()) as { result: { tools: { name: string; annotations?: { readOnlyHint?: boolean } }[] } };
    expect(body.result.tools.map((t) => t.name).sort()).toEqual([
      'activity_browsing',
      'activity_episodes',
      'activity_intents',
      'activity_library',
      'activity_shows',
      'activity_summary',
    ]);
    expect(body.result.tools.every((t) => t.annotations?.readOnlyHint)).toBe(true);
  });

  it('returns the same redacted result as the HTTP route', async () => {
    const privateFeed = uniqueFeed();
    const res = await deliver([
      event('library.snapshot', { subscriptions: [{ url: privateFeed, private: true, title: 'Private show' }] }),
      event('show.followed', { show: { feedUrl: privateFeed, title: 'Private show', private: true } }),
    ]);
    expect(res.status).toBe(200);

    const call = await rpc(await accessToken(), 'tools/call', { name: 'activity_library', arguments: {} });
    expect(call.status).toBe(200);
    const body = (await call.json()) as { result: { content: { type: string; text: string }[] } };
    const text = body.result.content[0].text;
    expect(text).not.toContain(privateFeed);
    expect(text).toContain('Private show');
    expect(text).toMatch(/private:[0-9a-f]+/);

    const http = await SELF.fetch(`${BASE}/activity/library`, { headers: { Authorization: 'Bearer test-read-token' } });
    expect(JSON.parse(text)).toEqual(await http.json());
  });

  it('passes days through to the endpoint', async () => {
    const feed = uniqueFeed();
    await deliver([event('episode.markedDone', { episode: episodeRef(feed, 1) })]);
    const call = await rpc(await accessToken(), 'tools/call', { name: 'activity_intents', arguments: { days: 7 } });
    const body = (await call.json()) as { result: { content: { text: string }[] } };
    expect(JSON.parse(body.result.content[0].text)).toMatchObject({ days: 7 });
  });

  it('passes limit and offset through to episodes', async () => {
    const feed = uniqueFeed();
    const play = (n: number) =>
      event('playback.paused', { episode: episodeRef(feed, n), segment: segment({ position: 60, listenTimeReal: 60 }) });
    await deliver([play(1), play(2), play(3)]);
    const token = await accessToken();
    const page = async (args: object) => {
      const call = await rpc(token, 'tools/call', { name: 'activity_episodes', arguments: args });
      const body = (await call.json()) as { result: { content: { text: string }[] } };
      return JSON.parse(body.result.content[0].text) as { episodes: { guid: string }[]; nextOffset: number | null };
    };
    const first = await page({ limit: 1 });
    expect(first.episodes).toHaveLength(1);
    expect(first.nextOffset).toBe(1);
    const second = await page({ limit: 1, offset: 1 });
    expect(second.episodes).toHaveLength(1);
    expect(second.episodes[0].guid).not.toBe(first.episodes[0].guid);
  });

  it('rejects days out of range', async () => {
    const call = await rpc(await accessToken(), 'tools/call', { name: 'activity_shows', arguments: { days: 0 } });
    const body = (await call.json()) as { result?: { isError?: boolean }; error?: unknown };
    expect(body.error ?? body.result?.isError).toBeTruthy();
  });
});

describe('redirectAllowed', () => {
  it('allows HTTPS or loopback with no list, and only the list when set', async () => {
    const { redirectAllowed, isLoopbackRedirect } = await import('../src/redirects');
    const open = { MCP_REDIRECT_URIS: '' };
    expect(redirectAllowed('https://chat.example/cb', open)).toBe(true);
    expect(redirectAllowed('http://LOCALHOST:1/x', open)).toBe(true);
    expect(redirectAllowed('http://[::1]:7777/callback', open)).toBe(true);
    expect(redirectAllowed('http://chat.example/cb', open)).toBe(false);
    expect(redirectAllowed('http://localhost.evil.test/cb', open)).toBe(false);
    expect(redirectAllowed('http://user@localhost:1/cb', open)).toBe(false);
    expect(redirectAllowed('not a url', open)).toBe(false);
    const listed = { MCP_REDIRECT_URIS: 'https://claude.ai/api/mcp/auth_callback' };
    expect(redirectAllowed('https://claude.ai/api/mcp/auth_callback', listed)).toBe(true);
    expect(redirectAllowed('https://chat.example/cb', listed)).toBe(false);
    expect(redirectAllowed('http://localhost:53682/callback', listed)).toBe(false);
    expect(isLoopbackRedirect('http://localhost@evil.test/')).toBe(false);
  });
});
