import { useState } from 'react';
import {
  Alert,
  Button,
  Card,
  Dialog,
  Empty,
  Field,
  Input,
  PageHeader,
  Select,
  Spinner,
  Textarea,
} from '../components/ui';
import { del, errorMessage, get, patch, post, put } from '../lib/api';
import { useLoad, useSession } from '../lib/session';
import type { Taxonomy, Term } from '../lib/types';

export default function Terms({ taxonomy }: { taxonomy: string }) {
  const { site, can } = useSession();
  const tax = useLoad(
    () =>
      get<{ taxonomies: Taxonomy[] }>('/site/taxonomies').then(
        (r) => r.taxonomies.find((t) => t.name === taxonomy) ?? null,
      ),
    [site?.id, taxonomy],
  );
  const list = useLoad(
    () => get<{ terms: Term[] }>(`/site/terms?taxonomy=${taxonomy}`),
    [site?.id, taxonomy],
  );
  const [name, setName] = useState('');
  const [slug, setSlug] = useState('');
  const [parent, setParent] = useState('');
  const [error, setError] = useState('');
  const [seoTerm, setSeoTerm] = useState<Term | null>(null);
  const run = async (fn: () => Promise<unknown>) => {
    setError('');
    try {
      await fn();
      list.reload();
    } catch (e) {
      setError(errorMessage(e));
    }
  };
  const t = tax.data;
  const manage = can('terms.manage');
  return (
    <>
      <PageHeader title={t?.labelPlural ?? taxonomy} />
      {error && (
        <div className="mb-3">
          <Alert>{error}</Alert>
        </div>
      )}
      <div className="grid gap-6 lg:grid-cols-[20rem_1fr]">
        {(manage || (can('terms.assign') && t && !t.hierarchical)) && (
          <Card title={`Add ${t?.labelSingular?.toLowerCase() ?? 'term'}`}>
            <form
              className="space-y-3"
              onSubmit={(e) => {
                e.preventDefault();
                void run(async () => {
                  await post('/site/terms', {
                    taxonomy,
                    name,
                    slug: slug || undefined,
                    parentId: parent ? Number(parent) : undefined,
                  });
                  setName('');
                  setSlug('');
                });
              }}
            >
              <Field label="Name" id="tname">
                <Input id="tname" required value={name} onChange={(e) => setName(e.target.value)} />
              </Field>
              <Field label="Slug" id="tslug" hint="(optional)">
                <Input id="tslug" value={slug} onChange={(e) => setSlug(e.target.value)} />
              </Field>
              {t?.hierarchical && (
                <Field label="Parent" id="tparent">
                  <Select id="tparent" value={parent} onChange={(e) => setParent(e.target.value)}>
                    <option value="">None</option>
                    {(list.data?.terms ?? []).map((x) => (
                      <option key={x.id} value={x.id}>
                        {x.name}
                      </option>
                    ))}
                  </Select>
                </Field>
              )}
              <Button type="submit">Add</Button>
            </form>
          </Card>
        )}
        <div className="overflow-hidden rounded-lg border border-zinc-200 bg-white">
          {list.loading ? (
            <div className="p-4">
              <Spinner />
            </div>
          ) : !list.data?.terms.length ? (
            <Empty>None yet.</Empty>
          ) : (
            <table className="w-full text-sm">
              <thead className="bg-zinc-50 text-left text-zinc-500">
                <tr>
                  <th className="px-4 py-2 font-medium">Name</th>
                  <th className="px-4 py-2 font-medium">URL</th>
                  <th className="px-4 py-2 font-medium">Posts</th>
                  <th />
                </tr>
              </thead>
              <tbody className="divide-y divide-zinc-100">
                {list.data.terms.map((x) => (
                  <tr key={x.id}>
                    <td className="px-4 py-2 font-medium">{x.name}</td>
                    <td className="px-4 py-2 text-zinc-500">{x.path}</td>
                    <td className="px-4 py-2">{x.postCount}</td>
                    <td className="px-4 py-2 text-right">
                      {(manage || can('seo.manage')) && (
                        <span className="flex justify-end gap-1">
                          {can('seo.manage') && (
                            <Button size="sm" variant="ghost" onClick={() => setSeoTerm(x)}>
                              SEO
                            </Button>
                          )}
                          {manage && (
                            <>
                              <Button
                                size="sm"
                                variant="ghost"
                                onClick={() => {
                                  const n = prompt('New name', x.name);
                                  if (n) void run(() => patch(`/site/terms/${x.id}`, { name: n }));
                                }}
                              >
                                Rename
                              </Button>
                              <Button
                                size="sm"
                                variant="ghost"
                                onClick={() => {
                                  const s = prompt('New slug (old URLs will redirect)', x.slug);
                                  if (s) void run(() => patch(`/site/terms/${x.id}`, { slug: s }));
                                }}
                              >
                                Slug
                              </Button>
                              <Button
                                size="sm"
                                variant="ghost"
                                onClick={() =>
                                  confirm(`Delete “${x.name}”?`) && void run(() => del(`/site/terms/${x.id}`))
                                }
                              >
                                Delete
                              </Button>
                            </>
                          )}
                        </span>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </div>
      </div>
      <Dialog open={!!seoTerm} title={`SEO: ${seoTerm?.name ?? ''}`} onClose={() => setSeoTerm(null)}>
        {seoTerm && <TermSeoForm key={seoTerm.id} term={seoTerm} onDone={() => setSeoTerm(null)} />}
      </Dialog>
    </>
  );
}

interface TermSeo {
  title: string;
  description: string;
  canonical: string;
  robots: { index: boolean; follow: boolean };
}
function TermSeoForm({ term, onDone }: { term: Term; onDone: () => void }) {
  const data = useLoad(() => get<{ seo: TermSeo }>(`/site/seo/terms/${term.id}`), [term.id]);
  const [v, setV] = useState<TermSeo | null>(null);
  const [error, setError] = useState<string | null>(null);
  const cur = v ?? data.data?.seo ?? null;
  if (data.error) return <Alert>{errorMessage(data.error)}</Alert>;
  if (!cur) return <Spinner />;
  const set = (p: Partial<TermSeo>) => setV({ ...cur, ...p });
  return (
    <form
      className="space-y-4"
      onSubmit={(e) => {
        e.preventDefault();
        setError(null);
        put(`/site/seo/terms/${term.id}`, cur).then(onDone, (err) => setError(errorMessage(err)));
      }}
    >
      {error && <Alert>{error}</Alert>}
      <Field label="SEO title" id="ts-title" hint="(empty = archive title template)">
        <Input
          id="ts-title"
          maxLength={300}
          value={cur.title}
          placeholder={term.name}
          onChange={(e) => set({ title: e.target.value })}
        />
      </Field>
      <Field label="Meta description" id="ts-desc">
        <Textarea
          id="ts-desc"
          rows={3}
          maxLength={500}
          value={cur.description}
          onChange={(e) => set({ description: e.target.value })}
        />
      </Field>
      <Field label="Canonical URL" id="ts-canonical" hint="(empty = this archive)">
        <Input
          id="ts-canonical"
          type="url"
          value={cur.canonical}
          onChange={(e) => set({ canonical: e.target.value })}
        />
      </Field>
      <div className="space-y-1 text-sm">
        <label className="flex items-center gap-2">
          <input
            type="checkbox"
            checked={cur.robots.index !== false}
            onChange={(e) => set({ robots: { ...cur.robots, index: e.target.checked } })}
          />
          Show this archive in search results (also lists it in the sitemap)
        </label>
        <label className="flex items-center gap-2">
          <input
            type="checkbox"
            checked={cur.robots.follow !== false}
            onChange={(e) => set({ robots: { ...cur.robots, follow: e.target.checked } })}
          />
          Follow links on this archive
        </label>
      </div>
      <Button type="submit">Save</Button>
    </form>
  );
}
