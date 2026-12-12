/** Content model API: post types, taxonomies, field groups, terms (site-scoped). */
import { can } from '@masterpress/shared/auth';
import {
  BUILTIN_POST_TYPES,
  BUILTIN_TAXONOMIES,
  FieldGroupInput,
  isReservedPath,
  PostTypeInput,
  RESERVED_NAMES,
  TaxonomyInput,
} from '@masterpress/shared/content';
import { slugify } from '@masterpress/shared/util';
import { Hono } from 'hono';
import { HTTPException } from 'hono/http-exception';
import * as z from 'zod';
import { batchWithBump } from '../core/publish-versions';
import { modelDal } from '../db/dal/model';
import { clock } from '../lib/time';
import { type AppEnv, audit, type Ctx, contentDb, readJson, requireCap, sameDb } from './context';

export const modelRoutes = new Hono<AppEnv>();

const model = (c: Ctx) => modelDal(contentDb(c), c.get('site').id);
const commit = (c: Ctx, statements: D1PreparedStatement[], bump: Parameters<typeof batchWithBump>[4]) =>
  batchWithBump(c.get('cdb'), contentDb(c), c.get('site').id, statements, bump, clock.now(), sameDb(c));
const idParam = (c: Ctx) => {
  const v = Number(c.req.param('id'));
  if (!Number.isSafeInteger(v) || v <= 0) throw new HTTPException(404, { message: 'Not found' });
  return v;
};

function checkName(name: string, builtins: readonly string[]) {
  if (RESERVED_NAMES.has(name) && !builtins.includes(name))
    throw new HTTPException(400, { message: `"${name}" is reserved` });
}
function checkBase(base: string) {
  if (base && isReservedPath(`/${base}`))
    throw new HTTPException(400, { message: `URL base "/${base}" is reserved` });
}

async function permalinkStructure(c: Ctx): Promise<string> {
  const r = await contentDb(c)
    .prepare("SELECT value FROM settings WHERE site_id = ? AND key = 'permalinks.post'")
    .bind(c.get('site').id)
    .first<{ value: string }>();
  return r ? (JSON.parse(r.value) as string) : '/%postname%/';
}

// ───────────── post types ─────────────
modelRoutes.get('/types', async (c) => c.json({ types: await model(c).listTypes() }));

modelRoutes.put('/types/:name', requireCap('settings.manage'), async (c) => {
  const input = await readJson(c, PostTypeInput);
  if (input.name !== c.req.param('name'))
    throw new HTTPException(400, { message: 'Name in URL and body differ' });
  checkName(input.name, BUILTIN_POST_TYPES);
  checkBase(input.rewriteBase);
  const m = model(c);
  const [existing, all, taxes] = await Promise.all([
    m.getType(input.name),
    m.listTypes(),
    m.listTaxonomies(),
  ]);
  if (input.name === 'post' && input.rewriteBase !== '')
    throw new HTTPException(400, { message: 'Posts use the permalink structure setting' });
  if (input.name === 'page' && !input.hierarchical)
    throw new HTTPException(400, { message: 'Pages are always hierarchical' });
  if (
    input.rewriteBase &&
    (all.some((t) => t.name !== input.name && t.rewriteBase === input.rewriteBase) ||
      taxes.some((t) => t.rewriteBase === input.rewriteBase))
  ) {
    throw new HTTPException(409, { message: `URL base "/${input.rewriteBase}" is already used` });
  }
  const stmts = [m.upsertType(input)];
  let moved = false;
  if (existing && existing.rewriteBase !== input.rewriteBase && (await m.typeHasPosts(input.name))) {
    if (!existing.rewriteBase || !input.rewriteBase) {
      throw new HTTPException(409, {
        message: 'Cannot move posts to or from the site root; create a new type instead',
      });
    }
    const from = `/${existing.rewriteBase}`;
    const to = `/${input.rewriteBase}`;
    stmts.push(
      m.movePostPaths(from, to, input.name),
      ...m.redirectStatements(from, to, 'prefix', clock.now(), c.get('user')!.userId),
    );
    moved = true;
  }
  await commit(c, stmts, { generation: true, config: moved, scopes: [`type:${input.name}`] });
  await audit(c, {
    siteId: c.get('site').id,
    action: existing ? 'type.update' : 'type.create',
    entityType: 'post_type',
    entityId: input.name,
  });
  return c.json({ type: await m.getType(input.name) }, existing ? 200 : 201);
});

modelRoutes.delete('/types/:name', requireCap('settings.manage'), async (c) => {
  const name = c.req.param('name');
  if ((BUILTIN_POST_TYPES as readonly string[]).includes(name))
    throw new HTTPException(400, { message: 'Built-in types cannot be deleted' });
  const m = model(c);
  if (!(await m.getType(name))) throw new HTTPException(404, { message: 'Post type not found' });
  if (await m.typeHasPosts(name))
    throw new HTTPException(409, { message: 'Delete or move this type’s posts first' });
  await commit(c, [m.deleteType(name)], { generation: true });
  await audit(c, {
    siteId: c.get('site').id,
    action: 'type.delete',
    entityType: 'post_type',
    entityId: name,
  });
  return c.json({ ok: true });
});

// ───────────── taxonomies ─────────────
modelRoutes.get('/taxonomies', async (c) => c.json({ taxonomies: await model(c).listTaxonomies() }));

modelRoutes.put('/taxonomies/:name', requireCap('settings.manage'), async (c) => {
  const input = await readJson(c, TaxonomyInput);
  if (input.name !== c.req.param('name'))
    throw new HTTPException(400, { message: 'Name in URL and body differ' });
  checkName(input.name, BUILTIN_TAXONOMIES);
  checkBase(input.rewriteBase);
  const m = model(c);
  const [existing, types, taxes] = await Promise.all([
    m.getTaxonomy(input.name),
    m.listTypes(),
    m.listTaxonomies(),
  ]);
  const unknown = input.objectTypes.filter((t) => !types.some((x) => x.name === t));
  if (unknown.length) throw new HTTPException(400, { message: `Unknown post types: ${unknown.join(', ')}` });
  if (
    types.some((t) => t.rewriteBase === input.rewriteBase) ||
    taxes.some((t) => t.name !== input.name && t.rewriteBase === input.rewriteBase)
  ) {
    throw new HTTPException(409, { message: `URL base "/${input.rewriteBase}" is already used` });
  }
  const stmts = [m.upsertTaxonomy(input)];
  let moved = false;
  if (existing && existing.rewriteBase !== input.rewriteBase) {
    const from = `/${existing.rewriteBase}`;
    const to = `/${input.rewriteBase}`;
    stmts.push(
      m.moveTermPaths(from, to),
      ...m.redirectStatements(from, to, 'prefix', clock.now(), c.get('user')!.userId),
    );
    moved = true;
  }
  await commit(c, stmts, { generation: true, config: moved });
  await audit(c, {
    siteId: c.get('site').id,
    action: existing ? 'taxonomy.update' : 'taxonomy.create',
    entityType: 'taxonomy',
    entityId: input.name,
  });
  return c.json({ taxonomy: await m.getTaxonomy(input.name) }, existing ? 200 : 201);
});

modelRoutes.delete('/taxonomies/:name', requireCap('settings.manage'), async (c) => {
  const name = c.req.param('name');
  if ((BUILTIN_TAXONOMIES as readonly string[]).includes(name))
    throw new HTTPException(400, { message: 'Built-in taxonomies cannot be deleted' });
  const m = model(c);
  if (!(await m.getTaxonomy(name))) throw new HTTPException(404, { message: 'Taxonomy not found' });
  if (await m.taxonomyHasTerms(name))
    throw new HTTPException(409, { message: 'Delete this taxonomy’s terms first' });
  await commit(c, [m.deleteTaxonomy(name)], { generation: true });
  await audit(c, {
    siteId: c.get('site').id,
    action: 'taxonomy.delete',
    entityType: 'taxonomy',
    entityId: name,
  });
  return c.json({ ok: true });
});

// ───────────── field groups ─────────────
modelRoutes.get('/field-groups', async (c) =>
  c.json({ groups: await model(c).listFieldGroups(c.req.query('all') !== '1') }),
);

async function checkGroupTypes(c: Ctx, g: FieldGroupInput) {
  const types = await model(c).listTypes();
  const unknown = [
    ...g.location.postTypes,
    ...g.fields.flatMap((f) => (f.type === 'relationship' ? f.postTypes : [])),
  ].filter((t) => !types.some((x) => x.name === t));
  if (unknown.length)
    throw new HTTPException(400, { message: `Unknown post types: ${[...new Set(unknown)].join(', ')}` });
}

modelRoutes.post('/field-groups', requireCap('settings.manage'), async (c) => {
  const g = await readJson(c, FieldGroupInput, 256 * 1024);
  await checkGroupTypes(c, g);
  const { results } = await commit(c, [model(c).insertFieldGroup(g)], null);
  const id = (results[0]!.results[0] as { id: number }).id;
  await audit(c, {
    siteId: c.get('site').id,
    action: 'fields.create',
    entityType: 'field_group',
    entityId: id,
  });
  return c.json({ id }, 201);
});

modelRoutes.put('/field-groups/:id', requireCap('settings.manage'), async (c) => {
  const id = idParam(c);
  const g = await readJson(c, FieldGroupInput, 256 * 1024);
  await checkGroupTypes(c, g);
  const { results } = await commit(c, [model(c).updateFieldGroup(id, g)], null);
  if (!results[0]?.results.length) throw new HTTPException(404, { message: 'Field group not found' });
  await audit(c, {
    siteId: c.get('site').id,
    action: 'fields.update',
    entityType: 'field_group',
    entityId: id,
  });
  return c.json({ id });
});

modelRoutes.delete('/field-groups/:id', requireCap('settings.manage'), async (c) => {
  const id = idParam(c);
  const { results } = await commit(c, [model(c).deleteFieldGroup(id)], null);
  if (!results[0]?.results.length) throw new HTTPException(404, { message: 'Field group not found' });
  await audit(c, {
    siteId: c.get('site').id,
    action: 'fields.delete',
    entityType: 'field_group',
    entityId: id,
  });
  return c.json({ ok: true });
});

// ───────────── terms ─────────────
const TermCreate = z.object({
  taxonomy: z.string().regex(/^[a-z][a-z0-9_]{0,19}$/),
  name: z.string().trim().min(1).max(200),
  slug: z.string().max(200).optional(),
  parentId: z.number().int().positive().nullable().optional(),
  description: z.string().max(5000).nullable().optional(),
});
const TermPatch = TermCreate.omit({ taxonomy: true }).partial();

modelRoutes.get('/terms', async (c) => {
  const taxonomy = c.req.query('taxonomy') ?? '';
  if (!/^[a-z][a-z0-9_]{0,19}$/.test(taxonomy))
    throw new HTTPException(400, { message: 'taxonomy query parameter required' });
  return c.json({ terms: await model(c).listTerms(taxonomy, { search: c.req.query('q') || undefined }) });
});

async function parentPath(
  c: Ctx,
  taxonomy: string,
  base: string,
  parentId: number | null | undefined,
  selfPath?: string,
) {
  if (!parentId) return `/${base}`;
  const p = await model(c).getTerm(parentId);
  if (!p || p.taxonomy !== taxonomy)
    throw new HTTPException(400, { message: 'Parent term not found in this taxonomy' });
  if (selfPath && (p.path === selfPath || p.path.startsWith(`${selfPath}/`))) {
    throw new HTTPException(400, { message: 'A term cannot be its own ancestor' });
  }
  return p.path;
}

modelRoutes.post('/terms', async (c) => {
  const input = await readJson(c, TermCreate);
  const m = model(c);
  const tax = await m.getTaxonomy(input.taxonomy);
  if (!tax) throw new HTTPException(400, { message: 'Unknown taxonomy' });
  const actor = c.get('actor');
  // WordPress parity: anyone who can assign terms may add flat terms (tags); hierarchies need terms.manage.
  if (!can(actor, 'terms.manage') && !(can(actor, 'terms.assign') && !tax.hierarchical)) {
    throw new HTTPException(403, { message: 'Missing capability terms.manage' });
  }
  if (input.parentId && !tax.hierarchical)
    throw new HTTPException(400, { message: 'This taxonomy is not hierarchical' });
  const slug = await m.freeTermSlug(tax.name, slugify(input.slug || input.name) || 'term');
  const base = await parentPath(c, tax.name, tax.rewriteBase, input.parentId);
  const { results } = await commit(
    c,
    [
      m.insertTerm(
        {
          taxonomy: tax.name,
          name: input.name,
          slug,
          parentId: input.parentId ?? null,
          description: input.description ?? null,
          path: `${base}/${slug}`,
        },
        clock.now(),
      ),
    ],
    null,
  );
  const term = results[0]?.results[0] as { id: number };
  await audit(c, {
    siteId: c.get('site').id,
    action: 'term.create',
    entityType: 'term',
    entityId: term.id,
    meta: { taxonomy: tax.name, name: input.name },
  });
  return c.json({ term }, 201);
});

modelRoutes.patch('/terms/:id', requireCap('terms.manage'), async (c) => {
  const id = idParam(c);
  const input = await readJson(c, TermPatch);
  const m = model(c);
  const term = await m.getTerm(id);
  if (!term) throw new HTTPException(404, { message: 'Term not found' });
  const tax = (await m.getTaxonomy(term.taxonomy))!;
  const parentId = input.parentId === undefined ? term.parentId : input.parentId;
  if (parentId && !tax.hierarchical)
    throw new HTTPException(400, { message: 'This taxonomy is not hierarchical' });
  const slug =
    input.slug !== undefined
      ? await m.freeTermSlug(tax.name, slugify(input.slug) || term.slug, id)
      : term.slug;
  const path = `${await parentPath(c, tax.name, tax.rewriteBase, parentId, term.path)}/${slug}`;
  const now = clock.now();
  const userId = c.get('user')!.userId;
  const stmts = [
    m.updateTerm(
      id,
      {
        name: input.name ?? term.name,
        slug,
        parentId: parentId ?? null,
        description: input.description === undefined ? term.description : input.description,
        path,
      },
      now,
    ),
  ];
  const moved = path !== term.path;
  if (moved) {
    stmts.push(
      m.moveTermPaths(term.path, path),
      ...m.redirectStatements(term.path, path, 'prefix', now, userId),
    );
    // %category% permalinks embed the category path (without its base) in post URLs.
    if (tax.name === 'category' && (await permalinkStructure(c)).includes('%category%')) {
      const rel = (p: string) => p.slice(tax.rewriteBase.length + 1);
      stmts.push(
        m.movePostPaths(rel(term.path), rel(path), 'post'),
        ...m.redirectStatements(rel(term.path), rel(path), 'prefix', now, userId),
      );
    }
  }
  const { results } = await commit(c, stmts, { generation: true, config: moved, scopes: [`term:${id}`] });
  await audit(c, {
    siteId: c.get('site').id,
    action: 'term.update',
    entityType: 'term',
    entityId: id,
    meta: { from: term.path, to: path },
  });
  return c.json({ term: results[0]?.results[0] });
});

modelRoutes.delete('/terms/:id', requireCap('terms.manage'), async (c) => {
  const id = idParam(c);
  const m = model(c);
  const term = await m.getTerm(id);
  if (!term) throw new HTTPException(404, { message: 'Term not found' });
  if (term.taxonomy === 'category' && term.slug === 'uncategorized') {
    throw new HTTPException(400, { message: 'The default category cannot be deleted' });
  }
  const tax = (await m.getTaxonomy(term.taxonomy))!;
  const up = term.parentId
    ? ((await m.getTerm(term.parentId))?.path ?? `/${tax.rewriteBase}`)
    : `/${tax.rewriteBase}`;
  await commit(c, m.deleteTermStatements(term, up), { generation: true, scopes: [`term:${id}`] });
  await audit(c, {
    siteId: c.get('site').id,
    action: 'term.delete',
    entityType: 'term',
    entityId: id,
    meta: { path: term.path },
  });
  return c.json({ ok: true });
});
