/**
 * Origin allowlist. Patterns are full origins; the host may start with `*.`
 * (any subdomain, at least one label) and the port may be `*`.
 */
export function parseAllowed(raw: string): string[] {
  return raw
    .split(',')
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
}

export function originAllowed(origin: string, patterns: string[]): boolean {
  let o: URL;
  try {
    o = new URL(origin);
  } catch {
    return false;
  }
  if (o.origin === 'null') return false;
  return patterns.some((pattern) => {
    const m = /^(https?):\/\/([^/:]+)(?::(\*|\d+))?$/.exec(pattern);
    if (!m) return false;
    const [, scheme, host, port] = m;
    if (`${scheme}:` !== o.protocol) return false;
    const oHost = o.hostname.toLowerCase();
    if (host.startsWith('*.')) {
      const suffix = host.slice(1);
      if (!(oHost.endsWith(suffix) && oHost.length > suffix.length)) return false;
    } else if (oHost !== host) {
      return false;
    }
    if (port === '*') return true;
    return (o.port || '') === (port || '');
  });
}

export function corsHeaders(origin: string | null): Record<string, string> {
  if (!origin) return {};
  return {
    'Access-Control-Allow-Origin': origin,
    'Access-Control-Allow-Methods': 'POST',
    'Access-Control-Allow-Headers': 'Content-Type, webhook-id, webhook-timestamp, webhook-signature',
    'Access-Control-Max-Age': '86400',
    Vary: 'Origin',
  };
}
