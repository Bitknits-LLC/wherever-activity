import { Webhook } from 'standardwebhooks';
import { SELF, createExecutionContext, env } from 'cloudflare:test';
import { describe, expect, it } from 'vitest';
import { privateFeedUrls } from '../src/ingest';
import { BASE, deliver, episodeRef, event, uniqueFeed } from './helpers';

async function storedCount(id: string): Promise<number> {
  const row = await env.DB.prepare('SELECT count(*) AS n FROM events WHERE id = ?').bind(id).first<{ n: number }>();
  return row?.n ?? 0;
}

describe('POST /webhooks', () => {
  it('answers the preflight for an allowed origin', async () => {
    const res = await SELF.fetch(`${BASE}/webhooks`, {
      method: 'OPTIONS',
      headers: { Origin: 'https://feat-x.preview.example', 'Access-Control-Request-Method': 'POST' },
    });
    expect(res.status).toBe(204);
    expect(res.headers.get('Access-Control-Allow-Origin')).toBe('https://feat-x.preview.example');
    const allowed = res.headers.get('Access-Control-Allow-Headers') ?? '';
    for (const h of ['webhook-id', 'webhook-timestamp', 'webhook-signature']) {
      expect(allowed).toContain(h);
    }
  });

  it('gives a disallowed origin no CORS headers', async () => {
    const res = await SELF.fetch(`${BASE}/webhooks`, { method: 'OPTIONS', headers: { Origin: 'https://evil.example' } });
    expect(res.headers.get('Access-Control-Allow-Origin')).toBeNull();
  });

  it('stores a signed batch, with the type prefix stripped', async () => {
    const e = event('show.viewed', { show: { url: uniqueFeed(), title: 'A' }, surface: 'page' });
    const res = await deliver([e]);
    expect(res.status).toBe(200);
    expect(res.headers.get('Access-Control-Allow-Origin')).toBe('https://wherever.audio');
    expect(await res.json()).toEqual({ received: 1, stored: 1, skipped: 0, test: 0 });
    const row = await env.DB.prepare('SELECT type, source, dataschema FROM events WHERE id = ?').bind(e.id).first();
    expect(row).toEqual({ type: 'show.viewed', source: e.source, dataschema: e.dataschema });
  });

  it('stores a retried batch once', async () => {
    const e = event('app.started', { version: '1.0.0', platform: 'web' });
    await deliver([e]);
    const res = await deliver([e]);
    expect(await res.json()).toMatchObject({ received: 1, stored: 0 });
    expect(await storedCount(e.id)).toBe(1);
  });

  const OTHER_SECRET = `whsec_${btoa('a-different-secret-of-32-bytes!!')}`;

  it('rejects a bad signature with 401', async () => {
    const e = event('app.started', {});
    const res = await deliver([e], { secret: OTHER_SECRET });
    expect(res.status).toBe(401);
    expect(await storedCount(e.id)).toBe(0);
  });

  it('rejects pre-standard X-Webhook-* headers with 401', async () => {
    expect((await deliver([event('app.started', {})], { scheme: 'legacy' })).status).toBe(401);
  });

  it('rejects a missing signature with 401', async () => {
    expect((await deliver([event('app.started', {})], { signature: null })).status).toBe(401);
  });

  it('accepts any v1 signature in a space-separated list (rotation)', async () => {
    const e = event('app.foregrounded', {});
    const res = await deliver([e], { msgId: 'msg_rot', signature: undefined });
    expect(res.status).toBe(200);
    const body = JSON.stringify([e]);
    const now = Math.floor(Date.now() / 1000);
    const { Webhook } = await import('standardwebhooks');
    const good = new Webhook(env.WEBHOOK_SECRET).sign('msg_rot2', new Date(now * 1000), body);
    const bad = new Webhook(OTHER_SECRET).sign('msg_rot2', new Date(now * 1000), body);
    const res2 = await deliver(body, { msgId: 'msg_rot2', timestamp: now, signature: `${bad} ${good}` });
    expect(res2.status).toBe(200);
  });

  it('rejects a signature over a different webhook-id', async () => {
    const body = JSON.stringify([event('app.started', {})]);
    const now = Math.floor(Date.now() / 1000);
    const { Webhook } = await import('standardwebhooks');
    const sig = new Webhook(env.WEBHOOK_SECRET).sign('msg_a', new Date(now * 1000), body);
    expect((await deliver(body, { msgId: 'msg_b', timestamp: now, signature: sig })).status).toBe(401);
  });

  it('rejects a stale timestamp with 401', async () => {
    const res = await deliver([event('app.started', {})], { timestamp: Math.floor(Date.now() / 1000) - 600 });
    expect(res.status).toBe(401);
  });

  it('rejects a malformed timestamp with 401', async () => {
    const res = await SELF.fetch(`${BASE}/webhooks`, {
      method: 'POST',
      headers: { 'webhook-id': 'msg_x', 'webhook-timestamp': 'soon', 'webhook-signature': 'v1,AAAA' },
      body: '[]',
    });
    expect(res.status).toBe(401);
  });


  it('rejects a body that is neither a batch nor one event', async () => {
    expect((await deliver({ not: 'an event' })).status).toBe(400);
    expect((await deliver('{oops')).status).toBe(400);
    expect((await deliver('42')).status).toBe(400);
  });

  it('stores a single-event delivery', async () => {
    const e = event('show.followed', { show: { url: uniqueFeed() } });
    const res = await deliver(e, { msgId: e.id });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ received: 1, stored: 1, skipped: 0, test: 0 });
    expect(await storedCount(e.id)).toBe(1);
  });

  it('skips malformed events but stores the rest', async () => {
    const good = event('app.foregrounded', {});
    const res = await deliver([good, { id: 'x', type: 'other.thing' }, null]);
    expect(await res.json()).toEqual({ received: 3, stored: 1, skipped: 2, test: 0 });
    expect(await storedCount(good.id)).toBe(1);
  });

  it('acknowledges test events without storing them', async () => {
    const real = event('app.foregrounded', {});
    const test = event('library.snapshot', { origin: 'user', test: true, subscriptions: [{ url: uniqueFeed() }] });
    const res = await deliver([real, test]);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ received: 2, stored: 1, skipped: 0, test: 1 });
    expect(await storedCount(real.id)).toBe(1);
    expect(await storedCount(test.id)).toBe(0);
  });

  it('records feeds marked private', async () => {
    const feed = uniqueFeed();
    await deliver([event('playback.progress', { episode: episodeRef(feed, 1, { private: true }) })]);
    const row = await env.DB.prepare('SELECT url FROM private_feeds WHERE url = ?').bind(feed).first();
    expect(row).toEqual({ url: feed });
  });

  it('refuses other methods', async () => {
    expect((await SELF.fetch(`${BASE}/webhooks`)).status).toBe(405);
  });
});

describe('privateFeedUrls', () => {
  it('finds show and episode references marked private, nested or not', () => {
    expect(
      privateFeedUrls({
        show: { url: 'https://a/feed', private: true },
        episode: { feedUrl: 'https://b/feed', private: true },
        subscriptions: [{ url: 'https://c/feed', private: true }, { url: 'https://d/feed' }],
      }),
    ).toEqual(['https://a/feed', 'https://b/feed', 'https://c/feed']);
  });
});

/** Standard Webhooks headers signed with a throwaway key: right shape, wrong signer. */
function wellFormedHeaders(body: string): Record<string, string> {
  const id = `msg_${crypto.randomUUID()}`;
  const now = new Date();
  return {
    'webhook-id': id,
    'webhook-timestamp': String(Math.floor(now.getTime() / 1000)),
    'webhook-signature': new Webhook('whsec_' + btoa('another-key-entirely-32-bytes-ok')).sign(id, now, body),
  };
}

describe('before any lookup', () => {
  it('rejects a signature header of the wrong shape with 401', async () => {
    const res = await deliver([event('app.started', {})], { signature: 'v1,AAAA' });
    expect(res.status).toBe(401);
  });

  it('answers 413 for a body over 1 MB, even with well-formed headers', async () => {
    const body = JSON.stringify([{ pad: 'x'.repeat(1024 * 1024) }]);
    const res = await SELF.fetch(`${BASE}/webhooks`, { method: 'POST', headers: wellFormedHeaders(body), body });
    expect(res.status).toBe(413);
  });
});

describe('unconfigured secrets', () => {
  it('answers 503 rather than verifying against a missing key', async () => {
    const { default: worker } = await import('../src/index');
    const res = await worker.fetch(
      new Request(`${BASE}/webhooks`, {
        method: 'POST',
        // Well-formed headers, as the app sends them, so the request gets past
        // the shape checks to the missing key.
        headers: wellFormedHeaders('[]'),
        body: '[]',
      }),
      { ...env, WEBHOOK_SECRET: '' },
      createExecutionContext(),
    );
    expect(res.status).toBe(503);
    const read = await worker.fetch(
      new Request(`${BASE}/activity/summary`, { headers: { Authorization: 'Bearer undefined' } }),
      { ...env, READ_TOKEN: undefined as unknown as string },
      createExecutionContext(),
    );
    expect(read.status).toBe(503);
  });
});
