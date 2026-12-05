#!/usr/bin/env node
// Makes a provisioning code for a device and prints the link that hands it to
// Wherever. See docs/design/device-provisioning.md.
//
//   pnpm provision [--device <name>] [--replace <id>] [--ttl <minutes>] [--delivery batch|single]
//                  [--local] [--config <file>]
//
// Needs SECRETS_KEY in the environment: the same value as the Worker secret.
// With --local, PUBLIC_ORIGIN and SECRETS_KEY may also come from .dev.vars.

import { parseArgs } from 'node:util';
import QRCode from 'qrcode';
import { encryptSecret, generateCode, generateWebhookSecret } from '../src/secretbox.ts';
import { d1, fail, parseFlags, sql, target } from './lib/d1.mjs';

const APP_SETTINGS = 'https://wherever.audio/settings';
// Names this receiver in the app, next to its host. RECEIVER_NAME in the
// config overrides it.
const DEFAULT_RECEIVER_NAME = 'Your activity recorder';
const ID_PATTERN = /^[a-z0-9]{1,32}$/;

const opts = parseFlags(
  parseArgs,
  {
    device: { type: 'string' },
    replace: { type: 'string' },
    ttl: { type: 'string', default: '15' },
    delivery: { type: 'string', default: 'batch' },
    local: { type: 'boolean', default: false },
    config: { type: 'string' },
  },
  'pnpm provision [--device <name>] [--replace <id>] [--ttl <minutes>] [--delivery batch|single] [--local] [--config <file>]',
);

const ttl = Number(opts.ttl);
if (!Number.isInteger(ttl) || ttl < 1 || ttl > 1440) fail('--ttl is whole minutes, 1 to 1440.');
if (!['batch', 'single'].includes(opts.delivery)) fail('--delivery is batch or single.');
// The receiver's own name for this device (Wherever never sees it), unlike
// the receiver name, which names this receiver in the app.
const label = opts.device?.trim() || null;
if (label && (label.length > 64 || /[\p{Cc}]/u.test(label))) fail('--device is at most 64 printable characters.');
if (opts.replace !== undefined && !ID_PATTERN.test(opts.replace)) fail('--replace takes a device id from `pnpm devices`.');

const t = target({ local: opts.local, config: opts.config });

const receiverName = String(t.vars.RECEIVER_NAME ?? '').trim() || DEFAULT_RECEIVER_NAME;
if (receiverName.length > 80 || /[\p{Cc}]/u.test(receiverName)) {
  fail(`RECEIVER_NAME in ${t.config} is at most 80 printable characters.`);
}

const origin = (t.vars.PUBLIC_ORIGIN ?? '').replace(/\/+$/, '');
if (!origin) fail(`PUBLIC_ORIGIN is empty in ${t.config}${t.local ? ' and .dev.vars' : ''}. Set it to this Worker's URL (README, Deploy step 7).`);
let originUrl;
try {
  originUrl = new URL(origin);
} catch {
  fail(`PUBLIC_ORIGIN is not a URL: ${origin}`);
}
if (originUrl.protocol !== 'https:' && !t.local) fail(`PUBLIC_ORIGIN must be https: ${origin}`);

const secretsKey = t.local ? t.vars.SECRETS_KEY : process.env.SECRETS_KEY;
if (!secretsKey) {
  fail(
    'SECRETS_KEY is not set. Use the value you stored with `wrangler secret put SECRETS_KEY`, e.g.\n' +
      '  SECRETS_KEY="$(cat ~/.config/wherever-activity/secrets-key)" pnpm provision',
  );
}

let replaced = null;
if (opts.replace) {
  const [rows] = d1(t, `SELECT id, label, revoked_at FROM webhook_secrets WHERE id = ${sql(opts.replace)}`);
  replaced = rows[0];
  if (!replaced) fail(`No device with id ${opts.replace}. See \`pnpm devices\`.`);
  if (replaced.revoked_at) fail(`Device ${opts.replace} is revoked. Provision it as a new device instead.`);
}

const code = generateCode();
const secretEnc = await encryptSecret(secretsKey, generateWebhookSecret());
const now = new Date();
const expires = new Date(now.getTime() + ttl * 60_000);
// Codes that expired more than a day ago are cleared out on the way.
const dayAgo = new Date(now.getTime() - 86_400_000).toISOString();
d1(
  t,
  `DELETE FROM provisioning_codes WHERE expires_at < ${sql(dayAgo)}; ` +
    'INSERT INTO provisioning_codes (code, secret_enc, delivery, replaces_id, label, created_at, expires_at) VALUES (' +
    [code, secretEnc, opts.delivery, replaced?.id ?? null, label, now.toISOString(), expires.toISOString()].map(sql).join(', ') +
    ')',
);

const payload = {
  endpoint: `${origin}/webhooks`,
  redeem: `${origin}/provision/${code}`,
  delivery: opts.delivery,
  label: receiverName,
};
const encoded = Buffer.from(JSON.stringify(payload)).toString('base64url');
const link = `${APP_SETTINGS}?webhook=${encoded}`;

const what = replaced
  ? `Reconnect device ${replaced.id}${replaced.label ? ` (${replaced.label})` : ''}; only that install can redeem it.`
  : `New device${label ? `: ${label}` : ''}.`;
console.log(await QRCode.toString(link, { type: 'terminal', small: true }));
console.log(what);
console.log(`\n${link}\n`);
console.log('Or open Wherever and scan this from Import/Export › Add from a link or code.');
console.log(`Code ${code}, single use, expires ${expires.toLocaleString()} (in ${ttl} min).`);
