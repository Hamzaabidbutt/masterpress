import { Hono } from 'hono';
import { HTTPException } from 'hono/http-exception';
import { ZodError } from 'zod';
import { handleMcp } from '../mcp/handler';
import { oauthRoutes } from '../oauth/server';
import { aiRoutes } from './ai';
import { appearanceRoutes } from './appearance';
import { authRoutes } from './auth';
import { backupRoutes } from './backups';
import { type AppEnv, adminHeaders, csrf, dbSession, sessionLoader, siteContext } from './context';
import { importRoutes } from './import';
import { linkRoutes } from './links';
import { manageRoutes } from './manage';
import { mediaRoutes } from './media';
import { memberRoutes } from './members';
import { modelRoutes } from './model';
import { networkRoutes } from './network';
import { oauthApiRoutes } from './oauth';
import { postActionRoutes } from './post-actions';
import { postRoutes } from './posts';
import { seoRoutes } from './seo';
import { serveShell } from './shell';
import { networkUsageRoutes, siteUsageRoutes } from './usage';

export type { AppEnv } from './context';

export const adminApp = new Hono<AppEnv>();

adminApp.use('*', adminHeaders);
adminApp.use('/api/*', dbSession, csrf, sessionLoader);

// OAuth for AI apps and the MCP endpoint: bearer tokens, no cookies, outside the /api CSRF guard.
adminApp.route('/', oauthRoutes);
adminApp.on(['GET', 'POST', 'DELETE', 'OPTIONS'], '/mcp', (c) => {
  return handleMcp(c, (req) => Promise.resolve(adminApp.fetch(req, c.env, c.executionCtx)));
});

adminApp.get('/api/v1/health', (c) => c.json({ ok: true }));
adminApp.route('/api/v1/auth', authRoutes);
adminApp.route('/api/v1/network', networkUsageRoutes);
adminApp.route('/api/v1/network', networkRoutes);
adminApp.route('/api/v1/oauth', oauthApiRoutes);
const siteRoutes = new Hono<AppEnv>();
siteRoutes.use('*', siteContext);
siteRoutes.route('/', memberRoutes);
siteRoutes.route('/', modelRoutes);
siteRoutes.route('/', postActionRoutes);
siteRoutes.route('/', postRoutes);
siteRoutes.route('/', manageRoutes);
siteRoutes.route('/', mediaRoutes);
siteRoutes.route('/', appearanceRoutes);
siteRoutes.route('/', seoRoutes);
siteRoutes.route('/', backupRoutes);
siteRoutes.route('/', linkRoutes);
siteRoutes.route('/', siteUsageRoutes);
siteRoutes.route('/', importRoutes);
siteRoutes.route('/', aiRoutes);
adminApp.route('/api/v1/site', siteRoutes);

// SPA: every client-side route under /admin/ gets the same shell.
adminApp.get('/', (c) => c.redirect('/admin/', 302));
adminApp.get('/admin', (c) => c.redirect('/admin/', 301));
adminApp.get('/admin/*', serveShell);

adminApp.notFound((c) => c.json({ error: 'Not found' }, 404));
adminApp.onError((err, c) => {
  if (err instanceof HTTPException) {
    if (err.res) return err.getResponse();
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
  if (/UNIQUE constraint failed/.test(err.message)) return c.json({ error: 'Already exists' }, 409);
  console.error('admin api error', err);
  return c.json({ error: 'Internal error' }, 500);
});
