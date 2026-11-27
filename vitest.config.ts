import path from 'node:path';
import { cloudflareTest, readD1Migrations } from '@cloudflare/vitest-pool-workers';
import { defineConfig } from 'vitest/config';

export default defineConfig(async () => {
  const migrations = await readD1Migrations(path.join(import.meta.dirname, 'migrations'));
  return {
    plugins: [
      cloudflareTest({
        wrangler: { configPath: './wrangler.jsonc' },
        miniflare: {
          bindings: {
            WEBHOOK_SECRET: 'whsec_d2hlcmV2ZXItYWN0aXZpdHktdGVzdC1zZWNyZXQtMzI=',
            SECRETS_KEY: 'test-secrets-key',
            READ_TOKEN: 'test-read-token',
            HASH_KEY: 'test-hash-key',
            ALLOWED_ORIGINS: 'https://wherever.audio,https://*.preview.example',
            TIMEZONE: 'America/Vancouver',
            PUBLIC_ORIGIN: 'https://activity.test',
            MCP_REDIRECT_URIS: 'https://client.test/callback',
            MCP_OWNER_SECRET: 'test-owner-secret',
            TEST_MIGRATIONS: migrations,
          },
          kvNamespaces: ['OAUTH_KV'],
        },
      }),
    ],
    test: {
      include: ['test/**/*.spec.ts'],
      setupFiles: ['./test/apply-migrations.ts'],
    },
  };
});
