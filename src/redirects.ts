// Which callbacks an MCP client may use. Any client may connect: callbacks must be HTTPS, or
// loopback for apps on your machine (RFC 8252 §7.3), as MCP authorization requires.
// MCP_REDIRECT_URIS, when set, narrows every client to its exact URIs.

import type { Env } from './types';

function list(value: string | undefined): string[] {
  return (value ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
}

/** Exact callbacks the owner allows, or empty for any HTTPS or loopback callback. */
export function redirectAllowlist(env: Pick<Env, 'MCP_REDIRECT_URIS'>): Set<string> {
  return new Set(list(env.MCP_REDIRECT_URIS));
}

/** Whether a client may use this callback: on the allowlist when one is set, else HTTPS or loopback. */
export function redirectAllowed(uri: string, env: Pick<Env, 'MCP_REDIRECT_URIS'>): boolean {
  const allowlist = redirectAllowlist(env);
  if (allowlist.size > 0) return allowlist.has(uri);
  let url: URL;
  try {
    url = new URL(uri);
  } catch {
    return false;
  }
  if (url.hash || url.username || url.password) return false;
  return url.protocol === 'https:' || isLoopbackRedirect(uri);
}

/** A native app's loopback callback (RFC 8252 §7.3): plain http to localhost, 127.0.0.1 or [::1], any port. */
export function isLoopbackRedirect(uri: string): boolean {
  let url: URL;
  try {
    url = new URL(uri);
  } catch {
    return false;
  }
  return (
    url.protocol === 'http:' &&
    ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname) &&
    url.username === '' &&
    url.password === '' &&
    url.hash === ''
  );
}
