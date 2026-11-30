import { SELF, env } from 'cloudflare:test';
import { describe, expect, it } from 'vitest';
import { encryptSecret, generateCode, generateWebhookSecret } from '../src/secretbox';
import { BASE, ORIGIN, deliver, event, source } from './helpers';

/** Inserts a code as `pnpm provision` does. */
async function makeCode(opts: { replaces?: string; label?: string; expiresInMs?: number } = {}) {
  const code = generateCode();
  const secret = generateWebhookSecret();
  const now = Date.now();
  await env.DB.prepare(
    'INSERT INTO provisioning_codes (code, secret_enc, delivery, replaces_id, label, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
  )
    .bind(
      code,
      await encryptSecret(env.SECRETS_KEY, secret),
      'batch',
      opts.replaces ?? null,
      opts.label ?? null,
      new Date(now).toISOString(),
      new Date(now + (opts.expiresInMs ?? 15 * 60_000)).toISOString(),
    )
    .run();
  return { code, secret };
}

function redeem(code: string, install: unknown, origin: string | null = ORIGIN) {
  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  if (origin) headers.Origin = origin;
  return SELF.fetch(`${BASE}/provision/${code}`, { method: 'POST', headers, body: JSON.stringify({ install }) });
}

/** The install id that `source(name)` puts in events. */
function installId(name: string): string {
  return source(name).split('/').pop()!;
}

async function secretRow(install: string) {
  return env.DB.prepare('SELECT id, label, install_id, last_seen_at, revoked_at FROM webhook_secrets WHERE install_id = ?')
    .bind(install)
    .first<{ id: string; label: string | null; install_id: string; last_seen_at: string | null; revoked_at: string | null }>();
}

describe('POST /provision/:code', () => {
  it('answers the preflight with the same CORS headers as /webhooks', async () => {
    const res = await SELF.fetch(`${BASE}/provision/ABCDEFGH`, {
      method: 'OPTIONS',
      headers: { Origin: ORIGIN, 'Access-Control-Request-Method': 'POST' },
    });
    expect(res.status).toBe(204);
    expect(res.headers.get('Access-Control-Allow-Origin')).toBe(ORIGIN);
    expect(res.headers.get('Access-Control-Allow-Headers')).toContain('Content-Type');
    const other = await SELF.fetch(`${BASE}/provision/ABCDEFGH`, { method: 'OPTIONS', headers: { Origin: 'https://evil.example' } });
    expect(other.headers.get('Access-Control-Allow-Origin')).toBeNull();
  });

  it('redeems once, binding the secret to the install', async () => {
    const { code, secret } = await makeCode({ label: 'Pixel' });
    const install = installId('redeem-once');
    const res = await redeem(code, install);
    expect(res.status).toBe(200);
    expect(res.headers.get('Access-Control-Allow-Origin')).toBe(ORIGIN);
    expect(await res.json()).toEqual({ secret });
    expect(await secretRow(install)).toMatchObject({ label: 'Pixel', install_id: install, revoked_at: null });

    const again = await redeem(code, install);
    expect(again.status).toBe(404);
  });

  it('accepts the code in lower case', async () => {
    const { code } = await makeCode();
    expect((await redeem(code.toLowerCase(), installId('lower'))).status).toBe(200);
  });

  it('answers 404 for an unknown code', async () => {
    expect((await redeem('ZZZZZZZZ', installId('unknown'))).status).toBe(404);
    expect((await redeem('not-a-code', installId('unknown'))).status).toBe(404);
  });

  it('answers 410 for an expired code and registers nothing', async () => {
    const { code } = await makeCode({ expiresInMs: -1000 });
    const install = installId('expired');
    expect((await redeem(code, install)).status).toBe(410);
    expect(await secretRow(install)).toBeNull();
  });

  it('rejects a body without an install', async () => {
    const { code } = await makeCode();
    expect((await redeem(code, undefined)).status).toBe(400);
    expect((await redeem(code, 'has spaces')).status).toBe(400);
    // Not spent by a bad request.
    expect((await redeem(code, installId('after-bad-body'))).status).toBe(200);
  });

  it('replaces a device secret for the same install, keeping its id', async () => {
    const install = installId('replace-ok');
    const first = await makeCode({ label: 'Phone' });
    await redeem(first.code, install);
    const before = (await secretRow(install))!;

    const next = await makeCode({ replaces: before.id });
    const res = await redeem(next.code, install);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ secret: next.secret });
    expect(await secretRow(install)).toMatchObject({ id: before.id, label: 'Phone' });

    // The old secret stops verifying; the new one works.
    expect((await deliver([event('app.started', {}, { install: 'replace-ok' })], { secret: first.secret })).status).toBe(401);
    expect((await deliver([event('app.started', {}, { install: 'replace-ok' })], { secret: next.secret })).status).toBe(200);
  });

  it('answers 409 when a replace code is redeemed by another install, and leaves the code usable', async () => {
    const install = installId('replace-owner');
    await redeem((await makeCode()).code, install);
    const { id } = (await secretRow(install))!;
    const { code } = await makeCode({ replaces: id });

    expect((await redeem(code, installId('replace-intruder'))).status).toBe(409);
    expect(await secretRow(installId('replace-intruder'))).toBeNull();
    expect((await redeem(code, install)).status).toBe(200);
  });

  it('answers 410 when the device a replace code was issued for has been revoked', async () => {
    const install = installId('replace-revoked');
    await redeem((await makeCode()).code, install);
    const { id } = (await secretRow(install))!;
    const { code } = await makeCode({ replaces: id });
    await env.DB.prepare('UPDATE webhook_secrets SET revoked_at = ? WHERE id = ?').bind(new Date().toISOString(), id).run();
    expect((await redeem(code, install)).status).toBe(410);
  });

  it('refuses other methods', async () => {
    expect((await SELF.fetch(`${BASE}/provision/ABCDEFGH`)).status).toBe(405);
  });
});

describe('ingest with device secrets', () => {
  async function provisioned(name: string) {
    const { code, secret } = await makeCode({ label: name });
    expect((await redeem(code, installId(name))).status).toBe(200);
    return { secret, row: (await secretRow(installId(name)))! };
  }

  it('accepts a delivery signed with a provisioned secret and records last_seen_at', async () => {
    const { secret, row } = await provisioned('ingest-ok');
    expect(row.last_seen_at).toBeNull();
    const e = event('app.started', {}, { install: 'ingest-ok' });
    const res = await deliver([e], { secret });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ received: 1, stored: 1, skipped: 0, test: 0 });
    expect((await secretRow(installId('ingest-ok')))!.last_seen_at).not.toBeNull();
  });

  it('refuses events from another install with 403', async () => {
    const { secret } = await provisioned('ingest-bound');
    const own = event('app.started', {}, { install: 'ingest-bound' });
    const other = event('app.started', {}, { install: 'someone-else' });
    const res = await deliver([own, other], { secret });
    expect(res.status).toBe(403);
    const stored = await env.DB.prepare('SELECT count(*) AS n FROM events WHERE id IN (?, ?)').bind(own.id, other.id).first<{ n: number }>();
    expect(stored?.n).toBe(0);
  });

  it('refuses a source that only ends in its install id', async () => {
    const { secret } = await provisioned('ingest-shape');
    const spoofed = { ...event('app.started', {}, { install: 'ingest-shape' }) };
    spoofed.source = spoofed.source.replace('/wherever/web/', '/elsewhere/web/');
    expect((await deliver([spoofed], { secret })).status).toBe(403);
  });

  it('answers 410 for a revoked secret', async () => {
    const { secret, row } = await provisioned('ingest-revoked');
    await env.DB.prepare('UPDATE webhook_secrets SET revoked_at = ? WHERE id = ?').bind(new Date().toISOString(), row.id).run();
    const res = await deliver([event('app.started', {}, { install: 'ingest-revoked' })], { secret });
    expect(res.status).toBe(410);
    expect(res.headers.get('Access-Control-Allow-Origin')).toBe(ORIGIN);
  });

  it('still accepts WEBHOOK_SECRET, from any install', async () => {
    await provisioned('ingest-legacy-neighbour');
    const res = await deliver([event('app.started', {}, { install: 'legacy-phone' })]);
    expect(res.status).toBe(200);
  });

  it('still rejects an unknown secret with 401', async () => {
    await provisioned('ingest-unknown-neighbour');
    const res = await deliver([event('app.started', {})], { secret: generateWebhookSecret() });
    expect(res.status).toBe(401);
  });

  it('acknowledges test events from the bound install without storing them', async () => {
    const { secret } = await provisioned('ingest-test-event');
    const e = event('library.snapshot', { test: true, subscriptions: [] }, { install: 'ingest-test-event' });
    const res = await deliver([e], { secret });
    expect(await res.json()).toEqual({ received: 1, stored: 0, skipped: 0, test: 1 });
  });
});
