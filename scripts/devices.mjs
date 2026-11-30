#!/usr/bin/env node
// Lists provisioned devices, or revokes one. See docs/design/device-provisioning.md.
//
//   pnpm devices [--revoke <id>] [--local] [--config <file>]

import { parseArgs } from 'node:util';
import { d1, fail, parseFlags, sql, target } from './lib/d1.mjs';

const opts = parseFlags(
  parseArgs,
  {
    revoke: { type: 'string' },
    local: { type: 'boolean', default: false },
    config: { type: 'string' },
  },
  'pnpm devices [--revoke <id>] [--local] [--config <file>]',
);

const t = target({ local: opts.local, config: opts.config });

if (opts.revoke !== undefined) {
  if (!/^[a-z0-9]{1,32}$/.test(opts.revoke)) fail('--revoke takes a device id from `pnpm devices`.');
  const stamp = new Date().toISOString();
  const [rows] = d1(
    t,
    `UPDATE webhook_secrets SET revoked_at = ${sql(stamp)} WHERE id = ${sql(opts.revoke)} AND revoked_at IS NULL RETURNING id, label`,
  );
  if (!rows.length) fail(`No active device with id ${opts.revoke}.`);
  const { id, label } = rows[0];
  console.log(`Revoked ${id}${label ? ` (${label})` : ''}. Its deliveries now get 410, and Wherever stops sending them.`);
  process.exit(0);
}

const [devices, pending] = d1(
  t,
  'SELECT id, label, install_id, created_at, last_seen_at, revoked_at FROM webhook_secrets ORDER BY created_at; ' +
    `SELECT count(*) AS n FROM provisioning_codes WHERE expires_at > ${sql(new Date().toISOString())}`,
);

const day = (iso) => (iso ? iso.slice(0, 16).replace('T', ' ') : '-');
const rows = devices.map((d) => [d.id, d.label ?? '-', d.install_id, day(d.created_at), day(d.last_seen_at), day(d.revoked_at)]);
const header = ['ID', 'DEVICE', 'INSTALL', 'CREATED', 'LAST SEEN', 'REVOKED'];
if (!rows.length) {
  console.log('No provisioned devices yet. Add one with `pnpm provision --device <name>`.');
} else {
  const widths = header.map((h, i) => Math.max(h.length, ...rows.map((r) => r[i].length)));
  for (const r of [header, ...rows]) console.log(r.map((c, i) => c.padEnd(widths[i])).join('  ').trimEnd());
}
const n = pending[0]?.n ?? 0;
if (n) console.log(`\n${n} unredeemed code${n === 1 ? '' : 's'} not yet expired.`);
console.log('\nTimes are UTC. WEBHOOK_SECRET, if set on the Worker, is accepted too and is not listed here.');
