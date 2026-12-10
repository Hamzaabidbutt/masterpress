import { Hono } from 'hono';
import { HTTPException } from 'hono/http-exception';
import { ZodError } from 'zod';
import { authRoutes } from './auth';
import { type AppEnv, adminHeaders, csrf, dbSession, sessionLoader } from './context';

export type { AppEnv } from './context';

export const adminApp = new Hono<AppEnv>();

adminApp.use('*', adminHeaders);
adminApp.use('/api/*', dbSession, csrf, sessionLoader);

adminApp.get('/api/v1/health', (c) => c.json({ ok: true }));
adminApp.route('/api/v1/auth', authRoutes);

adminApp.notFound((c) => c.json({ error: 'Not found' }, 404));
adminApp.onError((err, c) => {
  if (err instanceof HTTPException) {
    const res = err.getResponse();
    return c.json({ error: err.message }, res.status as 400);
  }
  if (err instanceof ZodError) {
    return c.json(
      {
        error: 'Invalid input',
        issues: err.issues.map((i) => ({ path: i.path.join('.'), message: i.message })),
      },
      400,
    );
  }
  console.error('admin api error', err);
  return c.json({ error: 'Internal error' }, 500);
});
