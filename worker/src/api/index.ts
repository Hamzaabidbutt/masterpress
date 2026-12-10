import { Hono } from 'hono';
import type { Env } from '../env';

export type AppEnv = { Bindings: Env };

export const adminApp = new Hono<AppEnv>();

adminApp.get('/api/v1/health', (c) => c.json({ ok: true }));
