import { SELF, env } from 'cloudflare:test';
import { Webhook } from 'standardwebhooks';
import { hmacHex } from '../src/http';

export const BASE = 'https://activity.test';
export const ORIGIN = 'https://wherever.audio';
const RUN = crypto.randomUUID().slice(0, 8);
let feedCounter = 0;

/** A feed URL no other test has used, so tests share storage safely. */
export function uniqueFeed(): string {
  feedCounter += 1;
  return `https://example.com/${RUN}/feed-${feedCounter}.xml`;
}

export function source(install = 'install-a'): string {
  return `/wherever/web/${install}-${RUN}`;
}

export function event(type: string, data: Record<string, unknown>, opts: { time?: string; id?: string; install?: string } = {}) {
  return {
    specversion: '1.0',
    id: opts.id ?? crypto.randomUUID(),
    type: `audio.wherever.${type}`,
    source: source(opts.install),
    time: opts.time ?? new Date().toISOString(),
    datacontenttype: 'application/json',
    dataschema: `https://docs.wherever.audio/schemas/webhooks/${type}/v1`,
    data: { origin: 'user', ...data },
  };
}

export function episodeRef(feedUrl: string, n: number, extra: Record<string, unknown> = {}) {
  return {
    guid: `guid-${n}`,
    feedUrl,
    enclosureUrl: `${feedUrl.replace('.xml', '')}/ep-${n}.mp3`,
    title: `Episode ${n}`,
    ...extra,
  };
}

export function segment(fields: Record<string, unknown>) {
  return {
    segmentId: crypto.randomUUID(),
    segmentStart: 0,
    position: 0,
    mediaDuration: 3600,
    playbackRate: 1,
    listenTimeReal: 0,
    startedAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    closed: false,
    ...fields,
    listenTimePlayback:
      fields.listenTimePlayback ?? Number(fields.listenTimeReal ?? 0) * Number(fields.playbackRate ?? 1),
  };
}

export interface DeliverOptions {
  secret?: string;
  timestamp?: number;
  /** A literal signature header; null omits it. */
  signature?: string | null;
  origin?: string | null;
  /** `standard` (default): Standard Webhooks headers. `legacy`: pre-standard X-Webhook-*. */
  scheme?: 'standard' | 'legacy';
  msgId?: string;
}

export async function deliver(batch: unknown, opts: DeliverOptions = {}): Promise<Response> {
  const body = typeof batch === 'string' ? batch : JSON.stringify(batch);
  const seconds = opts.timestamp ?? Math.floor(Date.now() / 1000);
  const secret = opts.secret ?? env.WEBHOOK_SECRET;
  const headers: Record<string, string> = { 'Content-Type': 'application/cloudevents-batch+json' };
  if (opts.origin !== null) headers.Origin = opts.origin ?? ORIGIN;

  if (opts.scheme === 'legacy') {
    headers['X-Webhook-Timestamp'] = String(seconds);
    if (opts.signature !== null) {
      headers['X-Webhook-Signature'] = opts.signature ?? `sha256=${await hmacHex(secret, `${seconds}.${body}`)}`;
    }
  } else {
    const msgId = opts.msgId ?? `msg_${crypto.randomUUID()}`;
    headers['webhook-id'] = msgId;
    headers['webhook-timestamp'] = String(seconds);
    if (opts.signature !== null) {
      headers['webhook-signature'] = opts.signature ?? new Webhook(secret).sign(msgId, new Date(seconds * 1000), body);
    }
  }
  return SELF.fetch(`${BASE}/webhooks`, { method: 'POST', headers, body });
}

export async function activity<T = any>(path: string, token = env.READ_TOKEN): Promise<{ status: number; body: T }> {
  const res = await SELF.fetch(`${BASE}/activity/${path}`, { headers: { Authorization: `Bearer ${token}` } });
  return { status: res.status, body: (await res.json()) as T };
}
