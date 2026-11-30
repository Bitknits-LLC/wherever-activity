#!/usr/bin/env node
// Runs a wrangler command that touches your Cloudflare account (deploy, remote
// migrations). It uses wrangler.local.jsonc when that file exists, so your real ids can
// stay out of git, and it refuses to run while the config still has the placeholder ids.
//
//   node scripts/wrangler-remote.mjs deploy
//   node scripts/wrangler-remote.mjs d1 migrations apply DB --remote
//
// An explicit --config (or -c) wins over wrangler.local.jsonc.
//
// Remote migrations change live data. Wrangler asks before applying them, but only
// in a terminal; without one (an agent, CI, a pipe) it answers yes by itself. So
// without a terminal this refuses unless you pass --yes, which it removes before
// calling wrangler.

import { spawnSync } from 'node:child_process';
import { pickConfig, placeholderMessage, placeholders } from './lib/wrangler-config.mjs';

const args = process.argv.slice(2);
const yes = args.indexOf('--yes');
if (yes !== -1) args.splice(yes, 1);

const migrating = args[0] === 'd1' && args.includes('migrations') && args.includes('apply') && args.includes('--remote');
const terminal = Boolean(process.stdin.isTTY && process.stdout.isTTY);
if (migrating && !terminal && yes === -1) {
  console.error(
    'No terminal, so wrangler would apply remote migrations without asking.\n' +
      'Run this in a terminal to review them first, or pass --yes to apply them:\n' +
      '  pnpm run db:migrate:remote --yes',
  );
  process.exit(1);
}
const { config, explicit } = pickConfig(args);
if (!explicit) args.push('--config', config);

const found = placeholders(config);
if (found.length) {
  console.error(placeholderMessage(config, found));
  process.exit(1);
}

console.error(`Using ${config}`);
const result = spawnSync('wrangler', args, { stdio: 'inherit' });
process.exit(result.status ?? 1);
