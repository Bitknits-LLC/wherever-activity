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
import { existsSync, readFileSync } from 'node:fs';

const LOCAL = 'wrangler.local.jsonc';
const DEFAULT = 'wrangler.jsonc';

const args = process.argv.slice(2);
const flag = args.findIndex(
  (a) => a === '--config' || a === '-c' || a.startsWith('--config='),
);
let config;
if (flag === -1) {
  config = existsSync(LOCAL) ? LOCAL : DEFAULT;
  args.push('--config', config);
} else {
  config = args[flag].startsWith('--config=')
    ? args[flag].slice('--config='.length)
    : args[flag + 1];
}

// Ignore whole-line comments so a commented-out example can't trip the check.
const text = readFileSync(config, 'utf8')
  .split('\n')
  .filter((line) => !line.trim().startsWith('//'))
  .join('\n');
const placeholders = [];
if (/"database_id"\s*:\s*"0{8}-0{4}-0{4}-0{4}-0{12}"/.test(text)) {
  placeholders.push('the D1 database_id');
}
if (/"id"\s*:\s*"0{32}"/.test(text)) placeholders.push('the OAUTH_KV id');

if (placeholders.length) {
  console.error(
    `${config} still has placeholder values for ${placeholders.join(' and ')}.\n` +
      'Create the database and namespace (README, Deploy step 1), then put their ids in\n' +
      `${config}, or in ${LOCAL} to keep them out of git (it is used automatically).`,
  );
  process.exit(1);
}

console.error(`Using ${config}`);
const result = spawnSync('wrangler', args, { stdio: 'inherit' });
process.exit(result.status ?? 1);
