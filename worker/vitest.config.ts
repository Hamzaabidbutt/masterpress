import path from 'node:path';
import { cloudflareTest, readD1Migrations } from '@cloudflare/vitest-plugin';
import { defineConfig } from 'vitest/config';

export default defineConfig(async () => {
  const migrations = await readD1Migrations(path.join(import.meta.dirname, '../migrations'));
  return {
    plugins: [
      cloudflareTest({
        wrangler: { configPath: './wrangler.jsonc' },
        miniflare: {
          // A second content shard, so every feature is also exercised on a site outside the control DB.
          d1Databases: ['DB_2'],
          bindings: {
            TEST_MIGRATIONS: migrations,
            ENVIRONMENT: 'test',
            ADMIN_HOST: 'admin.test',
            MEDIA_HOST: 'media.test',
            SESSION_SECRET: 'test-only-session-secret-0123456789abcdef',
          },
        },
      }),
    ],
    test: {
      dir: path.join(import.meta.dirname, '../tests/worker'),
      include: ['**/*.test.ts'],
      setupFiles: [path.join(import.meta.dirname, '../tests/worker/setup.ts')],
    },
  };
});
