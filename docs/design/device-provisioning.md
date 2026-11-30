# Device Provisioning

Status: proposed, 2026-11-27. App side: Wherever's `dev-docs/design/provisioning-links.md`.

## Overview

Connecting a device to this receiver is manual today. You copy the Worker URL into the app, paste a `whsec_` secret (generated in the app and stored with `wrangler secret put WEBHOOK_SECRET`, or the other way round), and tick the event types. A restore in the app doesn't keep secrets, so every restore repeats the whole process.

Provisioning makes it one step. A command prints a link and a QR code. Opening the link in Wherever shows a consent screen naming this receiver and what it will record. After a yes, the device fetches a fresh secret from the receiver and is registered. The same command, run again, reconnects a device after a restore or rotates its secret.

## Principles

- **The link carries no secret.** It names the receiver: its webhook endpoint, its redeem URL, and its preferred delivery mode. What the device sends is chosen by the user on the device; this receiver stores whatever arrives. The secret is handed out once, through a short-lived single-use code, after the user has agreed on the device.
- **One secret per device.** Each provisioned device gets its own secret, bound to its install, so reconnecting or revoking one device leaves the others working.
- **The owner holds the controls, through Cloudflare.** Codes are created and secrets revoked by writing to D1 with `wrangler`, on the owner's Cloudflare login. The deployed Worker has no owner-only route, so it has no admin credential or sign-in to protect. Anyone holding a code can only redeem it, once, before it expires.
- **No dependency on Wherever's servers.** Codes are created, stored and redeemed in this Worker. The app talks to the receiver directly, as it does for webhook delivery.

## Secrets

Secrets live in D1, not in a Worker variable, so that the Worker can add and revoke them itself:

| Column | |
| --- | --- |
| `id` | Random id, shown when listing devices |
| `label` | The device's name, given to the command with `--device`; never sent to the app (the link's own `label` names the receiver) |
| `install_id` | The install that redeemed the secret; deliveries verified with it must carry this install in their `source` |
| `secret_enc` | The `whsec_` secret encrypted with AES-GCM under `SECRETS_KEY`; HMAC verification needs the secret itself, so it can't be stored as a hash |
| `created_at`, `last_seen_at` | Creation, and the last delivery that verified with it |
| `revoked_at` | Set on revoke; revoked secrets never verify |

`SECRETS_KEY` exists in two places: as a Worker secret, so ingest and redeem can decrypt, and in the owner's local, untracked env file, so the CLI can encrypt a new code's secret before writing it. Worker secrets are write-only, so the local copy is the only readable one. Losing it doesn't stop delivery, but new codes can't be made until the owner sets a fresh key and re-provisions every device.

Ingest verifies a delivery against the active secrets. With a handful of devices that is a handful of HMACs, and the one that matches updates `last_seen_at`. `WEBHOOK_SECRET`, when set, keeps working as one more active secret, so an existing deployment upgrades without re-registering anything.

## Codes

A provisioning code is a random 8-character code with:

- the secret it will hand out, encrypted as above;
- the delivery mode the link names;
- an expiry 15 minutes out by default, so a screenshot of the QR code goes stale quickly;
- whether it replaces an existing secret (reconnect or rotate) or adds a new device;
- the device name for the new secret (a replace keeps the device's name unless given one).

`POST /provision/:code` redeems it. The body names the redeeming install: `{ "install": "<install id>" }`, the id the device puts in its events' `source`. The receiver answers `{ "secret": "whsec_…" }` once, deletes the code, and activates the secret bound to that install. It answers 404 for an unknown or used code, 410 for an expired one, and 409 when a replace code is redeemed by a different install than the device it was issued for. It sends the same CORS headers as `/webhooks`, because the app redeems from the browser.

A redeemed secret becomes active only on redemption. A code that is never used leaves nothing behind.

## Owner commands

A small CLI does everything through `wrangler d1 execute --remote`, against the database in the deployment's wrangler config (`wrangler.local.jsonc` when present):

```sh
pnpm provision --device "Pixel"                 # add a device
pnpm provision --replace <id>                    # reconnect or rotate one device
pnpm devices                                     # list devices with last_seen
pnpm devices --revoke <id>                       # stop accepting a device's deliveries
```

`pnpm provision` generates the secret and the code, encrypts the secret with the local `SECRETS_KEY`, and inserts the code row. It then prints the app link and a terminal QR code, along with the code's expiry. The link follows the format in the app's provisioning design: the endpoint and redeem URLs are this Worker's own `PUBLIC_ORIGIN`, so a deployment can only provision devices for itself.

There is no web page for any of this. A browser control panel would need an owner sign-in on a public Worker, and the CLI needs nothing beyond the Cloudflare access the owner already has.

## Specification

The redeem exchange (`POST <redeem>` with `{ install }` → `{ secret }`) and the link payload it pairs with are an optional section of the public webhook spec (docs.wherever.audio/webhooks). This receiver is one implementation of the receiver side; Wherever's app is one implementation of the sender side.

## Rotation and restore

- **After a restore**, the device's registration comes back without its secret. Its install id survives a restore, since it lives outside the backed-up stores. `pnpm provision --replace <id>` issues a code that only that install can redeem; its secret replaces the device's. The old secret stops verifying as soon as the new one is redeemed, and the device's history continues under the same `id`.
- **A new install** (another phone, or site data cleared) has a new install id, so a replace code would be refused. Provision it as a new device and revoke the old one by hand. If it was restored from the old device's backup, the app already has a registration for this endpoint and presents the add code as a Reconnect.
- **Rotation** works the same way, without a restore.
- **Revoke** is immediate. Deliveries signed with a revoked secret get 410 Gone, which Standard Webhooks senders, Wherever included, treat as "stop sending": the app disables the registration rather than retrying.
