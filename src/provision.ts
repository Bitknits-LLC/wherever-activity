// POST /provision/:code: hands a device its webhook secret, once. The owner
// creates the code with `pnpm provision`; see docs/design/device-provisioning.md.
//
// 404: unknown or already used. 410: expired, or the device it replaces is
// gone. 409: a replace code redeemed by a different install than the device it
// was issued for. The app redeems from the browser, so CORS matches /webhooks.

import { corsHeaders, originAllowed, parseAllowed } from './cors';
import { json, methodNotAllowed, readBody } from './http';
import { CODE_ALPHABET, CODE_LENGTH, decryptSecret, randomString } from './secretbox';
import type { Env } from './types';

const BODY_MAX = 4 * 1024;
const INSTALL_PATTERN = /^[A-Za-z0-9._~-]{1,128}$/;
const CODE_PATTERN = new RegExp(`^[${CODE_ALPHABET}]{${CODE_LENGTH}}$`);
const ID_ALPHABET = 'abcdefghijkmnpqrstuvwxyz23456789';

interface CodeRow {
  code: string;
  secret_enc: string;
  delivery: string;
  replaces_id: string | null;
  label: string | null;
  expires_at: string;
}

export async function handleProvision(request: Request, env: Env, rawCode: string): Promise<Response> {
  const origin = request.headers.get('Origin');
  const cors = origin && originAllowed(origin, parseAllowed(env.ALLOWED_ORIGINS)) ? corsHeaders(origin) : {};

  if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors });
  if (request.method !== 'POST') return methodNotAllowed('POST, OPTIONS', cors);
  if (!env.SECRETS_KEY) return json({ error: 'not configured' }, 503, cors);

  const body = await readBody(request, BODY_MAX);
  if (body === null) return json({ error: 'too large' }, 413, cors);
  let install: unknown;
  try {
    install = (JSON.parse(body) as { install?: unknown } | null)?.install;
  } catch {
    return json({ error: 'bad json' }, 400, cors);
  }
  if (typeof install !== 'string' || !INSTALL_PATTERN.test(install)) {
    return json({ error: 'expected { "install": "<install id>" }' }, 400, cors);
  }

  const code = rawCode.toUpperCase();
  if (!CODE_PATTERN.test(code)) return json({ error: 'unknown code' }, 404, cors);

  try {
    return await redeem(env, code, install, cors);
  } catch (error) {
    console.error('redeem failed', (error as Error)?.message ?? error);
    return json({ error: 'storage unavailable' }, 503, cors);
  }
}

async function redeem(env: Env, code: string, install: string, cors: Record<string, string>): Promise<Response> {
  const db = env.DB;
  const now = new Date();
  const row = await db
    .prepare('SELECT code, secret_enc, delivery, replaces_id, label, expires_at FROM provisioning_codes WHERE code = ?')
    .bind(code)
    .first<CodeRow>();
  if (!row) return json({ error: 'unknown code' }, 404, cors);
  if (Date.parse(row.expires_at) <= now.getTime()) return json({ error: 'code expired' }, 410, cors);

  let replaced: { id: string; install_id: string; revoked_at: string | null } | null = null;
  if (row.replaces_id) {
    replaced = await db
      .prepare('SELECT id, install_id, revoked_at FROM webhook_secrets WHERE id = ?')
      .bind(row.replaces_id)
      .first();
    if (!replaced || replaced.revoked_at) return json({ error: 'the device this code replaces is gone' }, 410, cors);
    // Checked before the code is spent, so the right device can still use it.
    if (replaced.install_id !== install) return json({ error: 'code was issued for another device' }, 409, cors);
  }

  const secret = await decryptSecret(env.SECRETS_KEY, row.secret_enc);
  if (!secret) {
    console.error('provisioning code does not decrypt under SECRETS_KEY', code);
    return json({ error: 'not configured' }, 503, cors);
  }

  // Spend the code. DELETE … RETURNING is atomic, so of two concurrent
  // redeems only one gets the row back.
  const spent = await db.prepare('DELETE FROM provisioning_codes WHERE code = ? RETURNING code').bind(code).first();
  if (!spent) return json({ error: 'unknown code' }, 404, cors);

  const stamp = now.toISOString();
  if (replaced) {
    // Same id, so the device's history continues; the old secret stops verifying now.
    await db
      .prepare('UPDATE webhook_secrets SET secret_enc = ?, label = coalesce(?, label), created_at = ?, last_seen_at = NULL WHERE id = ?')
      .bind(row.secret_enc, row.label, stamp, replaced.id)
      .run();
  } else {
    await db
      .prepare('INSERT INTO webhook_secrets (id, label, install_id, secret_enc, created_at) VALUES (?, ?, ?, ?, ?)')
      .bind(randomString(ID_ALPHABET, 10), row.label, install, row.secret_enc, stamp)
      .run();
  }
  return json({ secret }, 200, { ...cors, 'Cache-Control': 'no-store' });
}
