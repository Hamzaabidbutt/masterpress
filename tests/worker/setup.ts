import { applyD1Migrations } from 'cloudflare:test';
import { env } from 'cloudflare:workers';

// Runs before each test file; storage is isolated per file, so migrations apply to a fresh DB.
await applyD1Migrations(env.DB, env.TEST_MIGRATIONS);
// Extra shards carry the same schema (control tables stay empty there).
await applyD1Migrations((env as unknown as { DB_2: D1Database }).DB_2, env.TEST_MIGRATIONS);
