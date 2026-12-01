# MCP Authorization

How MCP clients get read access to this receiver's activity. It follows the MCP
authorization specification (revision 2026-07-28) and OAuth 2.1.

## Principles

- **Any MCP client.** Access isn't tied to particular agents or hosts. Any client that speaks
  MCP authorization can connect; the owner decides, client by client, on the consent page.
- **One owner, one gate.** This is a single-listener deployment. Every grant needs the owner
  secret (`MCP_OWNER_SECRET`), typed on the consent page. Nothing else creates a grant.
- **Read-only.** A grant carries one scope, `activity:read`. Ingest is never exposed over MCP.
- **Tell the owner who is asking.** The consent page shows what it knows about the client and
  where access will go, and says plainly what it doesn't know.

## Roles

The Worker is both the authorization server and the protected resource, using
`@cloudflare/workers-oauth-provider`. It publishes protected resource metadata (RFC 9728) for
`/mcp` and authorization server metadata (RFC 8414). Tokens are issued for this resource only.

## Client identification

A client identifies itself in one of two ways:

| Way | How the client is known | What the consent page shows |
|---|---|---|
| Client ID Metadata Document | Its `client_id` is an HTTPS URL to a JSON document listing its name and callbacks | The URL's domain, as the client's identity |
| Dynamic registration (RFC 7591) | It registers and receives a `client_id` | Its self-chosen name, marked unverified |

Metadata documents are the specification's preferred method; dynamic registration is
deprecated there but still common, so both are supported. Metadata documents are fetched only
from public addresses (Workers compatibility flag `global_fetch_strictly_public`), which keeps
a crafted `client_id` from reaching private networks.

## Callbacks

A client's callback (redirect URI) must be:

- `https`, or
- plain `http` to a loopback address (`localhost`, `127.0.0.1`, `[::1]`), any port: an app on
  the owner's machine, as RFC 8252 §7.3 describes for native apps.

with no userinfo or fragment. Authorization requests must use a callback the client registered
or listed, matched exactly. PKCE is required, with `S256` only.

`MCP_REDIRECT_URIS` is optional. When set, it lists the only callbacks any client may use,
whether the client registered dynamically or uses a metadata document; everything else is
refused at registration and at the consent page. Empty, its default, allows any client that
meets the rules above.

## Consent page

`/authorize` renders the page. It shows:

- the client's name, and either the metadata document's domain or a note that the name is
  self-chosen and unverified;
- the host access goes to, prominently, and the full callback URL;
- a warning when the callback is a loopback address: any app running on that computer could be
  the one asking, whatever name it gives;
- what is granted: read-only access to listening activity.

Approving needs the owner secret; a wrong one leaves the page usable for another try. The page
can't be framed, and the consent handle is bound to the browser.

## Tokens

Access tokens are short-lived (the library's one-hour default). Refresh tokens rotate on use
and a grant is signed out after 90 days without a refresh. Grants live in `OAUTH_KV`. To stop
new grants, rotate `MCP_OWNER_SECRET`; to end existing ones, delete their keys in `OAUTH_KV`.
