import { OAuthProvider, type OAuthHelpers } from '@cloudflare/workers-oauth-provider';
import { handleActivity } from './activity';
import { handleAuthorize } from './authorize';
import { handleWebhooks } from './ingest';
import { json } from './http';
import { handleMcp, READ_SCOPE } from './mcp';
import { handleProvision } from './provision';
import { redirectAllowed } from './redirects';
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

/**
 * The provider's resource URL is fixed at construction, and the Worker's public origin
 * comes from env, so it is built on the first request and kept for the isolate.
 */
let provider: { key: string; instance: OAuthProvider<Env> } | undefined;

function oauthProvider(env: Env): OAuthProvider<Env> {
  const key = `${env.PUBLIC_ORIGIN} ${env.MCP_REDIRECT_URIS ?? ''}`;
  if (provider?.key === key) return provider.instance;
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
    // Any MCP client may register (RFC 7591), with callbacks that are HTTPS or loopback
    // (MCP authorization; RFC 8252 §7.3 for apps on your machine). MCP_REDIRECT_URIS, when
    // set, narrows that to its exact URIs. The owner secret on the consent page gates grants.
    clientRegistrationCallback: ({ clientMetadata }) => {
      const uris = clientMetadata.redirect_uris;
      if (!Array.isArray(uris) || uris.length === 0 || !uris.every((u) => typeof u === 'string' && redirectAllowed(u, env))) {
        return { code: 'invalid_redirect_uri', description: 'redirect URI not allowed', status: 400 };
      }
    },
    // Client ID Metadata Documents: a client whose client_id is an HTTPS URL is identified by
    // that URL's domain, which the consent page displays. Fetches go only to public addresses
    // (compatibility flag global_fetch_strictly_public).
    clientIdMetadataDocumentEnabled: true,
  });
  provider = { key, instance };
  return instance;
}

export default {
  fetch(request, env, ctx): Promise<Response> {
    if (!env.PUBLIC_ORIGIN) return defaultHandler.fetch(request, env as never);
    return oauthProvider(env).fetch(request, env, ctx);
  },
} satisfies ExportedHandler<Env>;
