import { OAuthProvider, type OAuthHelpers } from '@cloudflare/workers-oauth-provider';
import { handleActivity } from './activity';
import { handleAuthorize } from './authorize';
import { handleWebhooks } from './ingest';
import { json } from './http';
import { handleMcp, READ_SCOPE } from './mcp';
import { handleProvision } from './provision';
import type { Env } from './types';

/** Routes outside OAuth: ingest, device provisioning, the bearer-token read API, health, and the consent page. */
const defaultHandler = {
  async fetch(request: Request, env: Env & { OAUTH_PROVIDER: OAuthHelpers }): Promise<Response> {
    const { pathname } = new URL(request.url);

    if (pathname === '/webhooks') return handleWebhooks(request, env);
    const provision = /^\/provision\/([^/]+)$/.exec(pathname);
    if (provision) return handleProvision(request, env, provision[1]);
    if (pathname.startsWith('/activity/')) return handleActivity(request, env, pathname);
    if (pathname === '/authorize') return handleAuthorize(request, env);
    if (pathname === '/health') return json({ ok: true });
    return json({ error: 'not found' }, 404);
  },
};

const apiHandler = {
  fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    return handleMcp(request, env, (ctx as ExecutionContext & { auth: Parameters<typeof handleMcp>[2] }).auth);
  },
};

function list(value: string | undefined): string[] {
  return (value ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
}

/**
 * The provider's resource URL is fixed at construction, and the Worker's public origin
 * comes from env, so it is built on the first request and kept for the isolate.
 */
let provider: { origin: string; instance: OAuthProvider<Env> } | undefined;

function oauthProvider(env: Env): OAuthProvider<Env> {
  if (provider?.origin === env.PUBLIC_ORIGIN) return provider.instance;
  const origin = env.PUBLIC_ORIGIN;
  const instance = new OAuthProvider<Env>({
    apiRoute: '/mcp',
    apiHandler,
    defaultHandler: defaultHandler as never,
    authorizeEndpoint: '/authorize',
    tokenEndpoint: '/oauth/token',
    clientRegistrationEndpoint: '/oauth/register',
    scopesSupported: [READ_SCOPE],
    requiredScopes: [READ_SCOPE],
    resourceMetadata: { resource: `${origin}/mcp`, authorization_servers: [origin] },
    // A connector that keeps refreshing stays connected; one idle for 90 days signs out.
    refreshTokenIdleTTL: 90 * 86_400,
    // Only the configured connector callbacks may register.
    clientRegistrationCallback: ({ clientMetadata }) => {
      const allowed = new Set(list(env.MCP_REDIRECT_URIS));
      const uris = clientMetadata.redirect_uris;
      if (!Array.isArray(uris) || uris.length === 0 || !uris.every((u) => typeof u === 'string' && allowed.has(u))) {
        return { code: 'invalid_redirect_uri', description: 'redirect URI not allowed', status: 400 };
      }
    },
  });
  provider = { origin, instance };
  return instance;
}

export default {
  fetch(request, env, ctx): Promise<Response> {
    if (!env.PUBLIC_ORIGIN) return defaultHandler.fetch(request, env as never);
    return oauthProvider(env).fetch(request, env, ctx);
  },
} satisfies ExportedHandler<Env>;
