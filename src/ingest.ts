// POST /webhooks: the receiver contract from the app's
// dev-docs/design/outbound-webhooks.md, the same one its
// scripts/webhook-receiver.mjs implements locally. 2xx once stored; 5xx and
// 408/429 make the app retry; any other 4xx makes it drop the batch.
//
// Signatures follow Standard Webhooks (webhook-id / webhook-timestamp /
// webhook-signature, secret `whsec_…`), verified with its reference library.
//
// A delivery verifies against the device secrets in D1 (one per provisioned
// device, see docs/design/device-provisioning.md), then `WEBHOOK_SECRET` when
// set, so a registration made before provisioning keeps working.

import { Webhook, WebhookVerificationError } from 'standardwebhooks';
import { corsHeaders, originAllowed, parseAllowed } from './cors';
import { json, methodNotAllowed } from './http';
import { decryptSecret } from './secretbox';
import type { Env } from './types';

export const TYPE_PREFIX = 'audio.wherever.';
const BODY_MAX = 1024 * 1024;

interface StoredEvent {
  id: string;
  type: string;
  source: string;
  time: string;
  dataschema: string | null;
  data: Record<string, unknown>;
}

export async function handleWebhooks(request: Request, env: Env): Promise<Response> {
  const origin = request.headers.get('Origin');
  const cors = origin && originAllowed(origin, parseAllowed(env.ALLOWED_ORIGINS)) ? corsHeaders(origin) : {};

  if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors });
  if (request.method !== 'POST') return methodNotAllowed('POST, OPTIONS', cors);
  const length = Number(request.headers.get('Content-Length') ?? 0);
  if (length > BODY_MAX) return json({ error: 'too large' }, 413, cors);
  const body = await request.text();
  if (body.length > BODY_MAX) return json({ error: 'too large' }, 413, cors);

  let match: SecretMatch;
  try {
    match = await matchSecret(env, request.headers, body);
  } catch (error) {
    console.error('secret lookup failed', (error as Error)?.message ?? error);
    return json({ error: 'storage unavailable' }, 503, cors);
  }
  // Unconfigured: never verify against an empty or missing key. 503 so the
  // app retries rather than dropping.
  if (match.kind === 'unconfigured') return json({ error: 'not configured' }, 503, cors);
  if (match.kind === 'none') return json({ error: 'bad signature' }, 401, cors);
  // 410 tells a Standard Webhooks sender to stop sending, not to retry.
  if (match.kind === 'revoked') return json({ error: 'secret revoked' }, 410, cors);

  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    return json({ error: 'bad json' }, 400, cors);
  }
  // Batch delivery sends an array; single-event delivery sends one object,
  // which has no neighbours to protect, so a malformed one is rejected.
  let batch: unknown[];
  if (Array.isArray(parsed)) {
    batch = parsed;
  } else if (toStoredEvent(parsed)) {
    batch = [parsed];
  } else {
    return json({ error: 'expected a batch array or one event' }, 400, cors);
  }

  // A malformed event is skipped rather than failing the batch: rejecting it
  // would make the app drop the well-formed events beside it.
  const wellFormed = batch.map(toStoredEvent).filter((e): e is StoredEvent => e !== null);
  const skipped = batch.length - wellFormed.length;
  // A settings-screen "Send test" carries `data.test: true` and the real
  // install's source. Stored, its one-show library.snapshot would replace the
  // install's real library; acknowledge it and keep it out of the log.
  const events = wellFormed.filter((e) => e.data.test !== true);
  const test = wellFormed.length - events.length;

  // A device secret speaks only for the install that redeemed it.
  if (match.kind === 'device' && wellFormed.some((e) => installOf(e.source) !== match.installId)) {
    return json({ error: 'source does not match this secret' }, 403, cors);
  }

  try {
    const stored = await store(env.DB, events);
    if (match.kind === 'device') {
      await env.DB.prepare('UPDATE webhook_secrets SET last_seen_at = ? WHERE id = ?')
        .bind(new Date().toISOString(), match.id)
        .run();
    }
    return json({ received: batch.length, stored, skipped, test }, 200, cors);
  } catch (error) {
    console.error('store failed', (error as Error)?.message ?? error);
    return json({ error: 'storage unavailable' }, 503, cors);
  }
}

type SecretMatch =
  | { kind: 'device'; id: string; installId: string }
  | { kind: 'legacy' }
  | { kind: 'revoked' }
  | { kind: 'none' }
  | { kind: 'unconfigured' };

interface SecretRow {
  id: string;
  install_id: string;
  secret_enc: string;
  revoked_at: string | null;
}

/**
 * Which secret signed this delivery: an active device secret first, then
 * WEBHOOK_SECRET, then revoked device secrets, which only decide 410 over 401.
 */
async function matchSecret(env: Env, headers: Headers, body: string): Promise<SecretMatch> {
  const { results: rows } = await env.DB.prepare(
    'SELECT id, install_id, secret_enc, revoked_at FROM webhook_secrets',
  ).all<SecretRow>();
  if (rows.length === 0 && !env.WEBHOOK_SECRET) return { kind: 'unconfigured' };

  const plain = new Map<string, string>();
  if (env.SECRETS_KEY) {
    for (const row of rows) {
      const secret = await decryptSecret(env.SECRETS_KEY, row.secret_enc);
      if (secret) plain.set(row.id, secret);
      else console.error('device secret does not decrypt under SECRETS_KEY', row.id);
    }
  }
  const tryRows = (revoked: boolean) =>
    rows.find((r) => (r.revoked_at !== null) === revoked && plain.has(r.id) && verified(plain.get(r.id)!, headers, body));

  const active = tryRows(false);
  if (active) return { kind: 'device', id: active.id, installId: active.install_id };
  if (env.WEBHOOK_SECRET && verified(env.WEBHOOK_SECRET, headers, body)) return { kind: 'legacy' };
  if (tryRows(true)) return { kind: 'revoked' };
  // Device secrets exist but SECRETS_KEY is missing: retry later rather than drop.
  if (rows.length > 0 && !env.SECRETS_KEY) return { kind: 'unconfigured' };
  return { kind: 'none' };
}

function verified(secret: string, headers: Headers, body: string): boolean {
  let webhook: Webhook;
  try {
    webhook = new Webhook(secret);
  } catch {
    return false;
  }
  try {
    webhook.verify(body, Object.fromEntries(headers), { jsonParse: false });
    return true;
  } catch (error) {
    if (error instanceof WebhookVerificationError) return false;
    throw error;
  }
}

/** The install id in a CloudEvents source, `/wherever/<platform>/<installId>`. */
export function installOf(source: string): string {
  return source.slice(source.lastIndexOf('/') + 1);
}

function toStoredEvent(raw: unknown): StoredEvent | null {
  if (!raw || typeof raw !== 'object') return null;
  const e = raw as Record<string, unknown>;
  const { id, type, source, time, dataschema, data } = e;
  if (typeof id !== 'string' || !id) return null;
  if (typeof type !== 'string' || !type.startsWith(TYPE_PREFIX)) return null;
  if (typeof source !== 'string' || typeof time !== 'string') return null;
  if (Number.isNaN(Date.parse(time))) return null;
  if (!data || typeof data !== 'object' || Array.isArray(data)) return null;
  return {
    id,
    type: type.slice(TYPE_PREFIX.length),
    source,
    // Normalized so string comparisons in the views order correctly.
    time: new Date(time).toISOString(),
    dataschema: typeof dataschema === 'string' ? dataschema : null,
    data: data as Record<string, unknown>,
  };
}

/** Inserts in one transaction; returns how many events were new. */
async function store(db: D1Database, events: StoredEvent[]): Promise<number> {
  if (events.length === 0) return 0;
  const receivedAt = new Date().toISOString();
  const insertEvent = db.prepare(
    'INSERT OR IGNORE INTO events (id, type, source, time, dataschema, received_at, data) VALUES (?, ?, ?, ?, ?, ?, ?)',
  );
  const insertPrivate = db.prepare('INSERT OR IGNORE INTO private_feeds (url, first_seen) VALUES (?, ?)');

  const statements = events.map((e) =>
    insertEvent.bind(e.id, e.type, e.source, e.time, e.dataschema, receivedAt, JSON.stringify(e.data)),
  );
  const privateUrls = new Set(events.flatMap((e) => privateFeedUrls(e.data)));
  for (const url of privateUrls) statements.push(insertPrivate.bind(url, receivedAt));

  const results = await db.batch(statements);
  return results.slice(0, events.length).reduce((n, r) => n + (r.meta.changes ?? 0), 0);
}

/** Feed URLs of every show or episode reference marked private in `data`. */
export function privateFeedUrls(data: unknown): string[] {
  const urls: string[] = [];
  const visit = (value: unknown) => {
    if (Array.isArray(value)) {
      value.forEach(visit);
    } else if (value && typeof value === 'object') {
      const ref = value as Record<string, unknown>;
      if (ref.private === true) {
        const url = typeof ref.feedUrl === 'string' ? ref.feedUrl : ref.url;
        if (typeof url === 'string' && url) urls.push(url);
      }
      Object.values(ref).forEach(visit);
    }
  };
  visit(data);
  return urls;
}
