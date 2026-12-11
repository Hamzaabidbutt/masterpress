import { useState } from 'react';
import { Alert, Button, Card, Empty, Field, Input, PageHeader, Select, Spinner } from '../components/ui';
import { del, errorMessage, get, patch, post } from '../lib/api';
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
                      {manage && (
                        <span className="flex justify-end gap-1">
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
    </>
  );
}
