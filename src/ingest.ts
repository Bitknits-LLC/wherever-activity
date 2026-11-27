// POST /webhooks: the receiver contract from the app's
// dev-docs/design/outbound-webhooks.md, the same one its
// scripts/webhook-receiver.mjs implements locally. 2xx once stored; 5xx and
// 408/429 make the app retry; any other 4xx makes it drop the batch.
//
// Signatures follow Standard Webhooks (webhook-id / webhook-timestamp /
// webhook-signature, secret `whsec_…`), verified with its reference library.

import { Webhook, WebhookVerificationError } from 'standardwebhooks';
import { corsHeaders, originAllowed, parseAllowed } from './cors';
import { json, methodNotAllowed } from './http';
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
  // Unconfigured: never verify against an empty or missing key. 503 so the
  // app retries rather than dropping.
  if (!env.WEBHOOK_SECRET) return json({ error: 'not configured' }, 503, cors);

  const length = Number(request.headers.get('Content-Length') ?? 0);
  if (length > BODY_MAX) return json({ error: 'too large' }, 413, cors);
  const body = await request.text();
  if (body.length > BODY_MAX) return json({ error: 'too large' }, 413, cors);

  const failure = verify(env.WEBHOOK_SECRET, request.headers, body);
  if (failure) return json({ error: failure.error }, failure.status, cors);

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

  try {
    const stored = await store(env.DB, events);
    return json({ received: batch.length, stored, skipped, test }, 200, cors);
  } catch (error) {
    console.error('store failed', (error as Error)?.message ?? error);
    return json({ error: 'storage unavailable' }, 503, cors);
  }
}

interface VerifyFailure {
  status: 401;
  error: string;
}

function verify(secret: string, headers: Headers, body: string): VerifyFailure | null {
  let webhook: Webhook;
  try {
    webhook = new Webhook(secret);
  } catch {
    return { status: 401, error: 'bad signature' };
  }
  try {
    webhook.verify(body, Object.fromEntries(headers), { jsonParse: false });
    return null;
  } catch (error) {
    if (error instanceof WebhookVerificationError) return { status: 401, error: 'bad signature' };
    throw error;
  }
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
