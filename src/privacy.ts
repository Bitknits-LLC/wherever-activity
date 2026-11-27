// The read API's privacy boundary. Private feed URLs often embed a personal
// access token, and so do their enclosure URLs. Every response passes through
// redact() before it leaves the Worker: those URLs become `private:<hmac>`,
// stable so an agent can still group and count private feeds, useless for
// fetching one. Titles are kept.

import { hmacHex } from './http';
import type { Env } from './types';

const URL_KEYS = ['url', 'feedUrl', 'enclosureUrl', 'link'];

export async function loadPrivateFeeds(db: D1Database): Promise<Set<string>> {
  const { results } = await db.prepare('SELECT url FROM private_feeds').all<{ url: string }>();
  return new Set(results.map((r) => r.url));
}

export async function privateToken(env: Env, url: string): Promise<string> {
  return `private:${(await hmacHex(env.HASH_KEY, url)).slice(0, 16)}`;
}

/**
 * Returns a copy of `value` with private URLs hashed. An object whose `url` or
 * `feedUrl` is a private feed has all its URL fields hashed (its enclosure
 * included); any other string equal to a private feed URL is hashed too.
 */
export async function redact<T>(value: T, env: Env, privateFeeds: Set<string>): Promise<T> {
  if (privateFeeds.size === 0) return value;
  const tokens = new Map<string, string>();
  const token = async (url: string) => {
    let t = tokens.get(url);
    if (!t) {
      t = await privateToken(env, url);
      tokens.set(url, t);
    }
    return t;
  };

  const visit = async (v: unknown): Promise<unknown> => {
    if (typeof v === 'string') return privateFeeds.has(v) ? token(v) : v;
    if (Array.isArray(v)) return Promise.all(v.map(visit));
    if (!v || typeof v !== 'object') return v;
    const obj = v as Record<string, unknown>;
    const isPrivate =
      (typeof obj.url === 'string' && privateFeeds.has(obj.url)) ||
      (typeof obj.feedUrl === 'string' && privateFeeds.has(obj.feedUrl));
    const out: Record<string, unknown> = {};
    for (const [key, field] of Object.entries(obj)) {
      out[key] =
        isPrivate && URL_KEYS.includes(key) && typeof field === 'string' ? await token(field) : await visit(field);
    }
    if (isPrivate) out.private = true;
    return out;
  };

  return (await visit(value)) as T;
}
