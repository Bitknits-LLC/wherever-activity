#!/usr/bin/env node
// Runs a wrangler command that touches your Cloudflare account (deploy, remote
// migrations). It uses wrangler.local.jsonc when that file exists, so your real ids can
// stay out of git, and it refuses to run while the config still has the placeholder ids.
//
//   node scripts/wrangler-remote.mjs deploy
//   node scripts/wrangler-remote.mjs d1 migrations apply DB --remote
//
// An explicit --config (or -c) wins over wrangler.local.jsonc.

import { spawnSync } from 'node:child_process';
import { pickConfig, placeholderMessage, placeholders } from './lib/wrangler-config.mjs';

const args = process.argv.slice(2);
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
