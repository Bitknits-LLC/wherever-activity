// Which wrangler config a command uses, and what it says. Shared by
// wrangler-remote.mjs and the owner CLI (provision.mjs, devices.mjs).

import { existsSync, readFileSync } from 'node:fs';

export const LOCAL = 'wrangler.local.jsonc';
export const DEFAULT = 'wrangler.jsonc';

/**
 * The --config (or -c) in args, or wrangler.local.jsonc when it exists, else
 * wrangler.jsonc. `explicit` tells the caller whether args already carry it.
 */
export function pickConfig(args) {
  const flag = args.findIndex((a) => a === '--config' || a === '-c' || a.startsWith('--config='));
  if (flag === -1) return { config: existsSync(LOCAL) ? LOCAL : DEFAULT, explicit: false };
  const config = args[flag].startsWith('--config=') ? args[flag].slice('--config='.length) : args[flag + 1];
  return { config, explicit: true };
}

/** What in the config still has placeholder ids, as phrases for an error message. */
export function placeholders(config) {
  // Ignore whole-line comments so a commented-out example can't trip the check.
  const text = readFileSync(config, 'utf8')
    .split('\n')
    .filter((line) => !line.trim().startsWith('//'))
    .join('\n');
  const found = [];
  if (/"database_id"\s*:\s*"0{8}-0{4}-0{4}-0{4}-0{12}"/.test(text)) found.push('the D1 database_id');
  if (/"id"\s*:\s*"0{32}"/.test(text)) found.push('the OAUTH_KV id');
  return found;
}

export function placeholderMessage(config, found) {
  return (
    `${config} still has placeholder values for ${found.join(' and ')}.\n` +
    'Create the database and namespace (README, Deploy step 1), then put their ids in\n' +
    `${config}, or in ${LOCAL} to keep them out of git (it is used automatically).`
  );
}

/** Parses JSONC: comments and trailing commas, with strings left intact. */
export function readJsonc(path) {
  const text = readFileSync(path, 'utf8');
  let out = '';
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (c === '"') {
      let j = i + 1;
      while (j < text.length && text[j] !== '"') j += text[j] === '\\' ? 2 : 1;
      out += text.slice(i, j + 1);
      i = j;
    } else if (c === '/' && text[i + 1] === '/') {
      while (i < text.length && text[i] !== '\n') i++;
      out += '\n';
    } else if (c === '/' && text[i + 1] === '*') {
      i = text.indexOf('*/', i + 2);
      if (i === -1) break;
      i++;
    } else {
      out += c;
    }
  }
  return JSON.parse(out.replace(/,(\s*[}\]])/g, '$1'));
}

/** KEY=value lines from a dotenv-style file such as .dev.vars; {} when it doesn't exist. */
export function readDotenv(path) {
  if (!existsSync(path)) return {};
  const vars = {};
  for (const line of readFileSync(path, 'utf8').split('\n')) {
    const m = /^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$/.exec(line);
    if (m) vars[m[1]] = m[2].replace(/^(['"])(.*)\1$/, '$2');
  }
  return vars;
}
