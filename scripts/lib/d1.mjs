// Runs SQL against this deployment's D1 with `wrangler d1 execute --json`:
// --remote by default, on the owner's Cloudflare login, or --local for the
// database `pnpm dev` uses. Remote picks the config as wrangler-remote.mjs
// does (wrangler.local.jsonc when present); local uses wrangler.jsonc, as
// `pnpm dev` and `pnpm run db:migrate:local` do. --config overrides either.

import { spawnSync } from 'node:child_process';
import { delimiter, resolve } from 'node:path';
import { DEFAULT, pickConfig, placeholderMessage, placeholders, readDotenv, readJsonc } from './wrangler-config.mjs';

export function fail(message) {
  console.error(message);
  process.exit(1);
}

/** The deployment a command targets: config, local or remote, and its vars. */
export function target({ local = false, config: explicit } = {}) {
  const config = explicit ?? (local ? DEFAULT : pickConfig([]).config);
  if (!local) {
    const found = placeholders(config);
    if (found.length) fail(placeholderMessage(config, found));
  }
  const vars = { ...(readJsonc(config).vars ?? {}) };
  if (!local) return { config, local, vars };
  // `wrangler dev` layers .dev.vars over the config's vars; do the same locally,
  // and let the environment override both.
  const env = Object.fromEntries(['PUBLIC_ORIGIN', 'SECRETS_KEY'].filter((k) => process.env[k]).map((k) => [k, process.env[k]]));
  return { config, local, vars: { ...vars, ...readDotenv('.dev.vars'), ...env } };
}

/** SQL string literal. */
export function sql(value) {
  if (value === null || value === undefined) return 'NULL';
  return `'${String(value).replace(/'/g, "''")}'`;
}

/** Runs one or more `;`-separated statements; returns each statement's rows. */
export function d1(t, command) {
  const args = ['d1', 'execute', 'DB', t.local ? '--local' : '--remote', '--json', '--config', t.config, '--command', command];
  // The project's wrangler, also when run as plain `node scripts/…`.
  const PATH = [resolve('node_modules/.bin'), process.env.PATH].join(delimiter);
  const result = spawnSync('wrangler', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, PATH } });
  if (result.error) fail(`Could not run wrangler: ${result.error.message}. Run \`pnpm install\` first.`);
  let parsed;
  try {
    parsed = JSON.parse(result.stdout);
  } catch {
    parsed = null;
  }
  if (result.status !== 0 || !Array.isArray(parsed)) {
    const detail = parsed?.error?.text ?? (result.stderr || result.stdout).trim();
    fail(`wrangler d1 execute failed${t.local ? ' (local)' : ''}:\n${detail}`);
  }
  return parsed.map((r) => r.results ?? []);
}

/** node:util parseArgs, with a usage line instead of a stack trace on bad flags. */
export function parseFlags(parseArgs, options, usage) {
  let values;
  try {
    ({ values } = parseArgs({ options: { ...options, help: { type: 'boolean', short: 'h' } } }));
  } catch (error) {
    fail(`${error.message}\nUsage: ${usage}`);
  }
  if (values.help) {
    console.log(`Usage: ${usage}`);
    process.exit(0);
  }
  return values;
}
