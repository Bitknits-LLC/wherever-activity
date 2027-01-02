# wherever-activity

Keep your own listening history from [Wherever](https://wherever.audio) in your own
Cloudflare account. The Wherever app sends playback, follow, search, and browsing events
to a webhook. This Worker receives them, stores them in D1, and serves summaries of your
listening: over a token-gated HTTP API, or as a read-only MCP server you can connect to
Claude or another MCP client.

It implements the receiver side of [Wherever's outbound webhooks](https://docs.wherever.audio/webhooks/):
[Standard Webhooks](https://www.standardwebhooks.com/) signatures over
[CloudEvents](https://cloudevents.io/) batches.

Each deployment serves one listener. To record a second person, deploy a second copy.

Stack: a Cloudflare Worker, D1 for events, and KV for OAuth state. The free plan is enough
(see [Known limits](#known-limits)).

## Deploy

You need Node 22 or later, pnpm, and a Cloudflare account. Run `pnpm wrangler login` once.

```sh
git clone https://github.com/Bitknits-LLC/wherever-activity.git && cd wherever-activity
pnpm install
```

The next steps put your database and namespace ids, and later your Worker URL, in the
Wrangler config. To keep these values out of git, first copy `wrangler.jsonc` to
`wrangler.local.jsonc` (gitignored) and edit the copy from here on. `pnpm run deploy`,
`pnpm run db:migrate:remote`, `pnpm provision` and `pnpm devices` use it automatically
when it exists, and refuse to run while the config they use still has the placeholder
ids. Plain `wrangler` commands that read bindings or vars need
`--config wrangler.local.jsonc`; `secret put` only needs the Worker name, so it works
either way.

Each deployment also gets its own folder for the keys you keep locally. Pick one per
deployment, and check that it doesn't already hold another deployment's keys. `KEYS` is
a shell variable, so set it again if you continue in a new terminal: with it unset, the
commands below write to `/read-token` and fail.

```sh
cp wrangler.jsonc wrangler.local.jsonc        # optional, see above
KEYS=~/.config/wherever-activity              # one folder per deployment
ls "$KEYS" 2>/dev/null                        # should list nothing

# 1. Create the database and the OAuth KV namespace. Each command prints an id.
#    When Wrangler offers to add the resource to your config, answer No: it would add
#    a second entry under its own binding name, in wrangler.jsonc (the config Wrangler
#    reads by default), and the Worker needs the existing `DB` and `OAUTH_KV` entries.
#    The snippet Wrangler prints uses those same wrong binding names: take only the id.
pnpm wrangler d1 create wherever-activity
pnpm wrangler kv namespace create wherever_activity_oauth
```

2. Replace the placeholder ids in the existing entries in your config
   (`wrangler.local.jsonc` if you made one, else `wrangler.jsonc`): the D1
   `database_id` (all zeros, with dashes) and the `id` under the `OAUTH_KV` binding (32
   zeros). Don't add new entries. If Wrangler added entries in step 1, move each new id
   into the matching existing entry and delete the entry it added; if you use a local
   copy, restore `wrangler.jsonc` with `git checkout wrangler.jsonc`. Set `TIMEZONE` to
   your IANA zone (for example `Europe/Berlin`). It defaults to `UTC`.

```sh
# 3. Create the schema. Wrangler lists the migrations and asks before applying them;
#    without a terminal (CI, an agent), add --yes.
pnpm run db:migrate:remote

# 4. Deploy. Wrangler prints the Worker URL, https://wherever-activity.<subdomain>.workers.dev.
pnpm run deploy

# 5. Make the secrets. Worker secrets can't be read back, so READ_TOKEN and
#    MCP_OWNER_SECRET go to files first: you'll need them later. HASH_KEY isn't needed
#    again.
mkdir -p "$KEYS" && chmod 700 "$KEYS"
openssl rand -hex 32 > "$KEYS/read-token"
openssl rand -hex 32 > "$KEYS/mcp-owner-secret"
chmod 600 "$KEYS"/*
pnpm wrangler secret put READ_TOKEN < "$KEYS/read-token"
pnpm wrangler secret put MCP_OWNER_SECRET < "$KEYS/mcp-owner-secret"
openssl rand -hex 32 | pnpm wrangler secret put HASH_KEY

# 6. Make SECRETS_KEY, which encrypts device secrets in D1. `pnpm provision` needs the
#    local copy.
openssl rand -base64 32 > "$KEYS/secrets-key" && chmod 600 "$KEYS/secrets-key"
pnpm wrangler secret put SECRETS_KEY < "$KEYS/secrets-key"
```

7. Set `PUBLIC_ORIGIN` in the config to that URL, with no trailing slash, and deploy
   again. `pnpm provision` builds its links from it, and MCP needs it. While it is empty,
   OAuth and `/mcp` are off; the webhook receiver and `/activity/*` work either way.

Until a device is connected (next section), signed deliveries to `/webhooks` get 503.
The app treats 503 as retryable, so batches wait and are re-sent on later flushes for as
long as the page stays open. A plain unsigned request, such as a `curl` test, gets 401.

If you lose the local copy of `SECRETS_KEY`, connected devices keep delivering, but you
can't connect new ones. Set a new key, then reconnect every device.

`pnpm deploy` is a built-in pnpm command, so use `pnpm run deploy` to run this project's
deploy script.

## Connect a device

Each device gets its own secret. Run, with the key folder from Deploy:

```sh
export SECRETS_KEY="$(cat "$KEYS/secrets-key")"   # KEYS as set in Deploy
pnpm provision --device "Pixel"
```

It prints a link and a QR code. Wherever names the receiver by `RECEIVER_NAME` from the
config (default "Your activity recorder"), always beside its host; `--device` is this
receiver's own name for the device and never reaches the app. Open the link on the device, or open Wherever and scan
the code from Import/Export › Add from a link or code. Wherever shows what this receiver
will record; after you confirm, it fetches its secret and starts sending. The code works
once and expires after 15 minutes (`--ttl <minutes>` to change).

```sh
pnpm devices                      # list devices: id, device name, install, last seen
pnpm provision --replace <id>     # reconnect a device after a restore, or rotate its secret
pnpm devices --revoke <id>        # stop accepting a device's deliveries
```

A replace code works only on the install it was issued for. A new install (another
phone, or cleared site data) is a new device: provision it, then revoke the old one.
Deliveries signed with a revoked secret get 410, and Wherever stops sending them.

If deliveries or a provision link fail with a network error ("Couldn't reach the
receiver"), check that the sending page's origin is in `ALLOWED_ORIGINS`, then deploy
again. A client other than Wherever can use the same links: their format and the redeem
request are in the [webhook spec](https://docs.wherever.audio/webhooks/spec#provisioning-links).

These commands write to D1 with `wrangler d1 execute --remote`, on your Cloudflare
login, and use `wrangler.local.jsonc` when it exists. Add `--local` to use the local dev
database instead. With `--local` they use `wrangler.jsonc`, like `pnpm dev`. If your dev
server runs with another config, pass that config too (see [Local dev](#local-dev)).

### Manual setup

Without provisioning, you can register the webhook by hand. In the Wherever app, open
Settings › Webhooks.

1. Add `https://<your-worker>/webhooks`.
2. Copy the secret (`whsec_…`) and store it on the Worker:

   ```sh
   pbpaste | tr -d '\n' | pnpm wrangler secret put WEBHOOK_SECRET
   ```

   On Linux, use `xclip -o` or `wl-paste` in place of `pbpaste`, or paste the secret at
   the prompt.
3. Use "Send test" to check delivery. If it fails with a network error, check that the
   page's origin is in `ALLOWED_ORIGINS`. Test events (`data.test: true`) are acknowledged and
   counted as `test` in the response, but not stored.

`WEBHOOK_SECRET` is accepted alongside provisioned device secrets, from any install. Once
every device is provisioned, you can remove it with `pnpm wrangler secret delete
WEBHOOK_SECRET`.

## Read API

Every `/activity/*` request needs `Authorization: Bearer $READ_TOKEN`.

| Endpoint | Returns |
|---|---|
| `GET /activity/summary?days=` | Totals, listening by local hour and weekday, top shows |
| `GET /activity/shows?days=` | Listening and completion per show, plus follows with no plays |
| `GET /activity/episodes?days=&limit=&offset=` | Recent episodes, newest first: progress, `finished`, `markedDone`, `abandoned`. 200 per page by default, 1000 at most; pass `nextOffset` as `offset` for the next page, until it is null |
| `GET /activity/library` | Current follows, unioned across installs. For follows already in an install's first snapshot, `since` is null and `followedBeforeRecording` is set |
| `GET /activity/intents?days=` | Searches, queue changes, marked done |
| `GET /activity/browsing?days=&skims=1` | Shows and episodes you viewed without playing them in the next day, one entry each with `views` and `dwellSeconds`. Skims (views under 10 s) are counted, but listed only with `skims=1` |

`days` defaults to 30. The maximum is 365.

If any event marks a feed `"private": true`, that feed's URLs, enclosures included, come
back in every read response as `private:<hmac>`, keyed by `HASH_KEY`.

```sh
curl -s -H "Authorization: Bearer $READ_TOKEN" https://<your-worker>/activity/summary | jq
```

Other routes:

| Endpoint | Auth | Purpose |
|---|---|---|
| `POST /webhooks` | Standard Webhooks signature | Ingest |
| `POST /provision/:code` | single-use code | Hands a device its secret (`pnpm provision`) |
| `GET /health` | none | Liveness |
| `POST /mcp` | OAuth | MCP server (below) |
| `GET /authorize` | owner secret | Consent page for MCP connectors |
| `POST /oauth/register`, `POST /oauth/token`, `/.well-known/*` | none | OAuth endpoints |

## MCP connector

`/mcp` exposes the read endpoints as MCP tools: `activity_summary`, `activity_shows`,
`activity_episodes`, `activity_library`, `activity_intents`, and `activity_browsing`. It
uses Streamable HTTP, stateless, with JSON responses. Each tool calls the same handler as
its `/activity/*` route (`readActivity` in `src/activity.ts`), so the bounds and the
privacy pass are identical. All tools are read-only. Ingest is not exposed.

Any MCP client that supports OAuth can connect: add `https://<your-worker>/mcp` as a
remote MCP server, and approve it on the consent page that opens by typing
`MCP_OWNER_SECRET`. For example:

- claude.ai: Settings › Connectors › Add custom connector.
- Claude Code: `claude mcp add --transport http wherever-activity https://<your-worker>/mcp`,
  then `/mcp` › Authenticate.

The Worker is both the OAuth authorization server and the resource, using
`@cloudflare/workers-oauth-provider`, and follows MCP authorization: PKCE with S256 only,
callbacks over HTTPS or to a loopback address for apps on your machine, and two ways for a
client to identify itself. A client whose ID is an HTTPS URL (a Client ID Metadata Document)
is identified by that URL's domain, which the consent page shows; a client that registers
dynamically names itself, and the page says that name is unverified. The page always shows
where access goes, and warns when that is an app on your computer. Nothing is granted without
the owner secret. Design: [docs/design/mcp-authorization.md](docs/design/mcp-authorization.md).

To allow only certain clients, list their exact callback URLs in `MCP_REDIRECT_URIS`
(comma-separated); every other client is refused, however it registers. A grant carries one
scope, `activity:read`. Grants live in the `OAUTH_KV` namespace. A connector stays signed in
while it keeps refreshing, and is signed out after 90 idle days. Connector tokens and
`READ_TOKEN` are independent, and neither works in place of the other.

To revoke access, rotate `MCP_OWNER_SECRET` to stop new grants. To end existing grants,
delete the connector's keys in `OAUTH_KV`.

## Schema

`migrations/0001_events.sql` creates:

- the raw `events` table, which stores each CloudEvent's payload as received;
- `private_feeds`;
- SQL views that derive everything else: `segment_updates`, `segments`,
  `episode_listens`, `library`, `plays`, `intents`, `browsing`, `supply`, and
  `show_titles`.

`migrations/0004_device_provisioning.sql` adds `webhook_secrets` (device secrets,
encrypted) and `provisioning_codes`.

Later migrations redefine views, and you can rebuild views at any time. To change one,
add a new migration, then run `pnpm run db:migrate:remote`.

Ad hoc queries:

```sh
pnpm wrangler d1 execute DB --remote --command "SELECT * FROM episode_listens ORDER BY last_listened DESC LIMIT 10"
```

Raw rows hold private feed URLs unhashed. When you share output, use the read API, which
hashes them.

## Local dev

```sh
cp .dev.vars.example .dev.vars
pnpm run db:migrate:local
pnpm dev            # http://localhost:8787
```

The app delivers webhooks from the browser, so a local receiver needs two things:

- an origin that `ALLOWED_ORIGINS` admits;
- usually HTTPS.

`pnpm dev:https` serves HTTPS with wrangler's self-signed certificate. To use a trusted
local certificate, for example from mkcert, run `wrangler dev` with `--https-cert-path`
and `--https-key-path`. Set `PUBLIC_ORIGIN` in `.dev.vars` to the local origin you serve,
then connect the app with `pnpm provision --local`, which reads `PUBLIC_ORIGIN` and
`SECRETS_KEY` from `.dev.vars`. Or register `<local origin>/webhooks` by hand and put its
secret in `.dev.vars` as `WEBHOOK_SECRET`; restart dev to pick it up.

Each config has its own local D1 database. If you run the dev server with
`--config <file>`, pass the same `--config` to the other local commands. Otherwise they
use a different database, and the dev server's has no tables, so redeem answers 503:

```sh
pnpm run db:migrate:local --config wrangler.local.jsonc
pnpm provision --local --config wrangler.local.jsonc
pnpm devices --local --config wrangler.local.jsonc
```

## Tests

```sh
pnpm typecheck
pnpm test        # runs the Worker in workerd with migrations applied
```

Tests use their own bindings (`vitest.config.ts`). They don't need a Cloudflare account
or real ids.

## Known limits

- **One listener per deployment.** There are no users or tenants. Everything the webhook
  receives belongs to one person.
- **No storage compaction yet.** One install at about five hours of listening a day
  writes about 900 events and 450 KB of event data per day. That is roughly 250–300 MB a
  year, against D1's 500 MB per-database limit on the free plan. `playback.progress` is
  about half the rows and bytes. The episode reference, mostly the enclosure URL, is about
  60% of each playback event. The plan, to build before the database nears that limit, is
  a daily cron on this Worker:
  1. **Compact closed segments.** Segment fields are cumulative, and the `segments` view
     keeps only the latest update. Once a segment has closed (a `paused`, `seeked`, or
     `ended` event, or a `closed` progress update), its earlier `playback.progress` rows
     can be deleted. That removes about 40% of rows and changes no read API result.
  2. **Retention.** Roll events older than N days (90, say) into a daily per-episode
     listening table, then delete them. The rollup stores each episode reference once,
     so old data costs little and storage levels off.

  Not planned: moving references into their own tables. That would cut playback rows
  by about half, but `events` stays the payload as received, with views over it.

  Until compaction ships, check the size with `pnpm wrangler d1 info wherever-activity`.
- **CORS preflight is required.** The app sends webhooks straight from the browser, so
  every delivery is a cross-origin request with a preflight, and the browser lets it
  through only from origins in `ALLOWED_ORIGINS`. The default is
  `https://wherever.audio`. If you send events from another origin, such as your own
  browser-based client or a self-hosted copy of the app, add it. CORS only
  governs browsers: what authenticates a delivery is its signature.
- **Feed text reaches your model.** Episode and show titles come from podcast
  publishers, and the MCP tools pass them to Claude as written. The tools are read-only,
  but text in a title could try to steer other tools in the same chat.
- **Public endpoints can be used to run down your quotas.** `/webhooks`, `/provision/*`,
  `/oauth/register` and `/authorize` answer anyone. They reveal nothing without a valid
  signature, code or owner secret, but a flood can use up your Cloudflare plan's daily
  requests, CPU, or KV writes (the free plan allows 1,000 writes a day, and the OAuth
  endpoints write to KV). Add a rate limiting rule (Security › WAF › Rate limiting rules)
  on those paths, for example 30 requests per 10 seconds per IP.

## Remove a deployment

```sh
pnpm wrangler delete --name wherever-activity
pnpm wrangler d1 delete wherever-activity --config wrangler.local.jsonc   # or wrangler.jsonc
pnpm wrangler kv namespace delete --namespace-id <OAUTH_KV id>   # the id in your config
```

Each command asks before deleting; without a terminal, Wrangler answers yes by itself.

`d1 delete` needs the config that holds the real database id: without it, Wrangler looks
up the placeholder id and answers "could not be found", as if the database were already
gone. Then remove the receiver in Wherever (Settings › Webhooks) and the connector in your
MCP client, and delete the deployment's key folder and `wrangler.local.jsonc`.

## License

MIT. See [LICENSE](LICENSE).
