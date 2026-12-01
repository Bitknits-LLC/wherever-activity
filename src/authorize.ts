// /authorize: the consent page for the MCP connector. One reader: approving needs the
// owner secret (MCP_OWNER_SECRET), and a grant carries only the read scope.

import { AuthorizationError, CimdFetchError, type ConsentDescription, type OAuthHelpers } from '@cloudflare/workers-oauth-provider';
import { safeEqual } from './http';
import { redirectAllowed } from './redirects';
import { READ_SCOPE } from './mcp';
import type { Env } from './types';

export const OWNER = 'owner';

type AuthEnv = Env & { OAUTH_PROVIDER: OAuthHelpers };

const escape = (value: string) => value.replace(/[&<>"']/g, (char) => `&#${char.charCodeAt(0)};`);

function page(details: ConsentDescription, handle: string): string {
  // Who is asking: a Client ID Metadata Document client is identified by its domain; a
  // dynamically registered client only by the name it gave itself.
  const who = details.clientDomain
    ? `<p>Identified by its web address: <strong>${escape(details.clientDomain)}</strong></p>`
    : '<p class="note">This app named itself. The name is not verified.</p>';
  const loopback = details.redirectIsLoopback
    ? '<p class="warn">Access goes to an app on this computer. Any app running here could be the one asking, so continue only if you just started connecting from it.</p>'
    : '';
  return `<!doctype html>
<html lang="en">
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Connect ${escape(details.clientName)}</title>
<style>
  body { font: 16px/1.5 system-ui, sans-serif; max-width: 32rem; margin: 3rem auto; padding: 0 1rem; color: #111827; background: #fafafa; }
  input[type=password] { width: 100%; padding: .5rem; font: inherit; box-sizing: border-box; }
  button { font: inherit; padding: .5rem 1rem; margin-right: .5rem; }
  .warn { color: #b91c1c; }
  .note, .uri { color: #4b5563; }
  .uri { font-size: .875rem; word-break: break-all; }
  @media (prefers-color-scheme: dark) { body { color: #f3f4f6; background: #111827; } .warn { color: #fca5a5; } .note, .uri { color: #9ca3af; } }
</style>
<h1>Connect ${escape(details.clientName)} to Wherever activity?</h1>
${who}
<p>It will be able to read your listening activity (read-only). Access goes to <strong>${escape(details.redirectHost)}</strong>.</p>
<p class="uri">${escape(details.redirectUri)}</p>
${loopback}
<form method="post">
  <input type="hidden" name="handle" value="${escape(handle)}">
  <p><label>Owner secret<br><input type="password" name="secret" autocomplete="current-password" autofocus></label></p>
  <p><button name="decision" value="approve">Allow</button><button name="decision" value="deny">Deny</button></p>
</form>
</html>`;
}

function text(message: string, status: number): Response {
  return new Response(message, { status, headers: { 'Content-Type': 'text/plain; charset=utf-8' } });
}

export async function handleAuthorize(request: Request, env: AuthEnv): Promise<Response> {
  if (!env.MCP_OWNER_SECRET) return text('not configured', 503);
  const oauth = env.OAUTH_PROVIDER;
  // Without PUBLIC_ORIGIN the OAuth provider isn't built, so there is nothing to authorize.
  if (!oauth) return text('not found', 404);
  try {
    if (request.method === 'GET') {
      const authRequest = await oauth.parseAuthRequest(request);
      const details = await oauth.describeConsent(authRequest);
      // MCP_REDIRECT_URIS, when set, applies to every client, however it registered.
      if (!redirectAllowed(details.redirectUri, env)) return text('This app is not allowed to connect here.', 400);
      const consent = await oauth.beginConsent(authRequest);
      consent.headers.set('Content-Type', 'text/html; charset=utf-8');
      return new Response(page(details, consent.handle), { headers: consent.headers });
    }

    if (request.method === 'POST') {
      const form = await request.formData();
      const handle = String(form.get('handle') ?? '');
      if (form.get('decision') !== 'approve') {
        const denied = await oauth.denyConsent(request, handle);
        return new Response(null, { status: 302, headers: denied.headers });
      }
      if (!(await safeEqual(String(form.get('secret') ?? ''), env.MCP_OWNER_SECRET))) {
        // The handle is still unused, so going back to the page allows another try.
        return text('Wrong owner secret. Go back and try again.', 403);
      }
      const approved = await oauth.approveConsent(request, handle, { scope: [READ_SCOPE] });
      const { redirectTo } = await oauth.completeAuthorization({
        request: approved.request,
        userId: OWNER,
        metadata: {},
        scope: [READ_SCOPE],
        props: {},
      });
      approved.headers.set('Location', redirectTo);
      return new Response(null, { status: 302, headers: approved.headers });
    }

    return text('method not allowed', 405);
  } catch (error) {
    if (error instanceof AuthorizationError && error.redirectTo) return Response.redirect(error.redirectTo, 302);
    if (error instanceof AuthorizationError) return text(error.description, 400);
    if (error instanceof CimdFetchError) return text('This app could not be verified.', 400);
    throw error;
  }
}
