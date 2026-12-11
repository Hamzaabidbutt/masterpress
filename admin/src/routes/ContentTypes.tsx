import { useState } from 'react';
import { Alert, Button, Card, Field, Input, PageHeader, Spinner, Textarea } from '../components/ui';
import { del, errorMessage, get, post, put } from '../lib/api';
import { useLoad, useSession } from '../lib/session';
import type { FieldGroup, PostType, Taxonomy } from '../lib/types';

const SUPPORTS = [
  'title',
  'editor',
  'excerpt',
  'thumbnail',
  'comments',
  'revisions',
  'author',
  'page-attributes',
  'custom-fields',
];
const FIELDS_EXAMPLE = JSON.stringify(
  [{ name: 'price', label: 'Price', type: 'number', required: true }],
  null,
  2,
);

export default function ContentTypes() {
  const { site } = useSession();
  const types = useLoad(() => get<{ types: PostType[] }>('/site/types'), [site?.id]);
  const taxes = useLoad(() => get<{ taxonomies: Taxonomy[] }>('/site/taxonomies'), [site?.id]);
  const groups = useLoad(() => get<{ groups: FieldGroup[] }>('/site/field-groups?all=1'), [site?.id]);
  const [error, setError] = useState('');
  const [ok, setOk] = useState('');
  const run = async (fn: () => Promise<unknown>, done: string) => {
    setError('');
    setOk('');
    try {
      await fn();
      setOk(done);
      types.reload();
      taxes.reload();
      groups.reload();
    } catch (e) {
      setError(errorMessage(e));
    }
  };

  // post type form
  const [t, setT] = useState({
    name: '',
    labelSingular: '',
    labelPlural: '',
    rewriteBase: '',
    hierarchical: false,
    supports: ['title', 'editor', 'thumbnail', 'revisions'],
  });
  // taxonomy form
  const [x, setX] = useState({
    name: '',
    labelSingular: '',
    labelPlural: '',
    rewriteBase: '',
    hierarchical: true,
    objectTypes: 'post',
  });
  // field group form
  const [g, setG] = useState({ id: 0, title: '', postTypes: 'post', fields: FIELDS_EXAMPLE });

  return (
    <>
      <PageHeader title="Content types" />
      {error && (
        <div className="mb-3">
          <Alert>{error}</Alert>
        </div>
      )}
      {ok && (
        <div className="mb-3">
          <Alert tone="success">{ok}</Alert>
        </div>
      )}
      <div className="grid gap-6 xl:grid-cols-3">
        <Card title="Post types">
          {types.loading ? (
            <Spinner />
          ) : (
            <ul className="mb-4 divide-y divide-zinc-100 text-sm">
              {(types.data?.types ?? []).map((p) => (
                <li key={p.name} className="flex items-center justify-between py-1.5">
                  <button
                    type="button"
                    className="text-left hover:underline"
                    onClick={() =>
                      setT({
                        name: p.name,
                        labelSingular: p.labelSingular,
                        labelPlural: p.labelPlural,
                        rewriteBase: p.rewriteBase,
                        hierarchical: p.hierarchical,
                        supports: p.supports,
                      })
                    }
                  >
                    <span className="font-medium">{p.labelPlural}</span>{' '}
                    <span className="text-zinc-500">/{p.rewriteBase}</span>
                  </button>
                  {!['post', 'page'].includes(p.name) && (
                    <Button
                      size="sm"
                      variant="ghost"
                      onClick={() =>
                        confirm(`Delete ${p.name}?`) &&
                        void run(() => del(`/site/types/${p.name}`), 'Deleted.')
                      }
                    >
                      Delete
                    </Button>
                  )}
                </li>
              ))}
            </ul>
          )}
          <form
            className="space-y-2"
            onSubmit={(e) => {
              e.preventDefault();
              void run(() => put(`/site/types/${t.name}`, t), 'Post type saved.');
            }}
          >
            <Field label="Name" id="pt-name" hint="(lowercase, e.g. product)">
              <Input
                id="pt-name"
                required
                value={t.name}
                onChange={(e) => setT({ ...t, name: e.target.value })}
              />
            </Field>
            <div className="grid grid-cols-2 gap-2">
              <Field label="Singular" id="pt-s">
                <Input
                  id="pt-s"
                  required
                  value={t.labelSingular}
                  onChange={(e) => setT({ ...t, labelSingular: e.target.value })}
                />
              </Field>
              <Field label="Plural" id="pt-p">
                <Input
                  id="pt-p"
                  required
                  value={t.labelPlural}
                  onChange={(e) => setT({ ...t, labelPlural: e.target.value })}
                />
              </Field>
            </div>
            <Field label="URL base" id="pt-base" hint="(e.g. shop → /shop/item)">
              <Input
                id="pt-base"
                value={t.rewriteBase}
                onChange={(e) => setT({ ...t, rewriteBase: e.target.value })}
              />
            </Field>
            <label className="flex items-center gap-2 text-sm">
              <input
                type="checkbox"
                checked={t.hierarchical}
                onChange={(e) => setT({ ...t, hierarchical: e.target.checked })}
              />{' '}
              Hierarchical (parent/child)
            </label>
            <fieldset className="flex flex-wrap gap-x-3 gap-y-1 text-sm">
              <legend className="mb-1 font-medium text-zinc-700">Supports</legend>
              {SUPPORTS.map((s) => (
                <label key={s} className="flex items-center gap-1">
                  <input
                    type="checkbox"
                    checked={t.supports.includes(s)}
                    onChange={(e) =>
                      setT({
                        ...t,
                        supports: e.target.checked ? [...t.supports, s] : t.supports.filter((v) => v !== s),
                      })
                    }
                  />
                  {s}
                </label>
              ))}
            </fieldset>
            <Button type="submit">Save post type</Button>
          </form>
        </Card>

        <Card title="Taxonomies">
          <ul className="mb-4 divide-y divide-zinc-100 text-sm">
            {(taxes.data?.taxonomies ?? []).map((v) => (
              <li key={v.name} className="flex items-center justify-between py-1.5">
                <button
                  type="button"
                  className="text-left hover:underline"
                  onClick={() =>
                    setX({
                      name: v.name,
                      labelSingular: v.labelSingular,
                      labelPlural: v.labelPlural,
                      rewriteBase: v.rewriteBase,
                      hierarchical: v.hierarchical,
                      objectTypes: v.objectTypes.join(', '),
                    })
                  }
                >
                  <span className="font-medium">{v.labelPlural}</span>{' '}
                  <span className="text-zinc-500">
                    /{v.rewriteBase} · {v.objectTypes.join(', ')}
                  </span>
                </button>
                {!['category', 'post_tag'].includes(v.name) && (
                  <Button
                    size="sm"
                    variant="ghost"
                    onClick={() =>
                      confirm(`Delete ${v.name}?`) &&
                      void run(() => del(`/site/taxonomies/${v.name}`), 'Deleted.')
                    }
                  >
                    Delete
                  </Button>
                )}
              </li>
            ))}
          </ul>
          <form
            className="space-y-2"
            onSubmit={(e) => {
              e.preventDefault();
              void run(
                () =>
                  put(`/site/taxonomies/${x.name}`, {
                    ...x,
                    objectTypes: x.objectTypes
                      .split(',')
                      .map((s) => s.trim())
                      .filter(Boolean),
                  }),
                'Taxonomy saved.',
              );
            }}
          >
            <Field label="Name" id="tx-name">
              <Input
                id="tx-name"
                required
                value={x.name}
                onChange={(e) => setX({ ...x, name: e.target.value })}
              />
            </Field>
            <div className="grid grid-cols-2 gap-2">
              <Field label="Singular" id="tx-s">
                <Input
                  id="tx-s"
                  required
                  value={x.labelSingular}
                  onChange={(e) => setX({ ...x, labelSingular: e.target.value })}
                />
              </Field>
              <Field label="Plural" id="tx-p">
                <Input
                  id="tx-p"
                  required
                  value={x.labelPlural}
                  onChange={(e) => setX({ ...x, labelPlural: e.target.value })}
                />
              </Field>
            </div>
            <Field label="URL base" id="tx-base">
              <Input
                id="tx-base"
                required
                value={x.rewriteBase}
                onChange={(e) => setX({ ...x, rewriteBase: e.target.value })}
              />
            </Field>
            <Field label="Post types" id="tx-types" hint="(comma-separated)">
              <Input
                id="tx-types"
                value={x.objectTypes}
                onChange={(e) => setX({ ...x, objectTypes: e.target.value })}
              />
            </Field>
            <label className="flex items-center gap-2 text-sm">
              <input
                type="checkbox"
                checked={x.hierarchical}
                onChange={(e) => setX({ ...x, hierarchical: e.target.checked })}
              />{' '}
              Hierarchical (like categories)
            </label>
            <Button type="submit">Save taxonomy</Button>
          </form>
        </Card>

        <Card title="Field groups">
          <ul className="mb-4 divide-y divide-zinc-100 text-sm">
            {(groups.data?.groups ?? []).map((v) => (
              <li key={v.id} className="flex items-center justify-between py-1.5">
                <button
                  type="button"
                  className="text-left hover:underline"
                  onClick={() =>
                    setG({
                      id: v.id,
                      title: v.title,
                      postTypes: v.location.postTypes.join(', '),
                      fields: JSON.stringify(v.fields, null, 2),
                    })
                  }
                >
                  <span className="font-medium">{v.title}</span>{' '}
                  <span className="text-zinc-500">
                    {v.fields.length} fields · {v.location.postTypes.join(', ')}
                  </span>
                </button>
                <Button
                  size="sm"
                  variant="ghost"
                  onClick={() =>
                    confirm(`Delete ${v.title}?`) &&
                    void run(() => del(`/site/field-groups/${v.id}`), 'Deleted.')
                  }
                >
                  Delete
                </Button>
              </li>
            ))}
          </ul>
          <form
            className="space-y-2"
            onSubmit={(e) => {
              e.preventDefault();
              let fields: unknown;
              try {
                fields = JSON.parse(g.fields);
              } catch {
                setError('Fields must be valid JSON');
                return;
              }
              const body = {
                title: g.title,
                location: {
                  postTypes: g.postTypes
                    .split(',')
                    .map((s) => s.trim())
                    .filter(Boolean),
                },
                fields,
              };
              void run(
                () => (g.id ? put(`/site/field-groups/${g.id}`, body) : post('/site/field-groups', body)),
                'Field group saved.',
              );
            }}
          >
            <Field label="Title" id="fg-title">
              <Input
                id="fg-title"
                required
                value={g.title}
                onChange={(e) => setG({ ...g, title: e.target.value })}
              />
            </Field>
            <Field label="Post types" id="fg-types" hint="(comma-separated)">
              <Input
                id="fg-types"
                value={g.postTypes}
                onChange={(e) => setG({ ...g, postTypes: e.target.value })}
              />
            </Field>
            <Field
              label="Fields (JSON)"
              id="fg-fields"
              hint="types: text, textarea, number, url, email, select, checkbox, date, datetime, color, image, relationship"
            >
              <Textarea
                id="fg-fields"
                rows={10}
                className="font-mono text-xs"
                value={g.fields}
                onChange={(e) => setG({ ...g, fields: e.target.value })}
              />
            </Field>
            <div className="flex gap-2">
              <Button type="submit">{g.id ? 'Update group' : 'Add group'}</Button>
              {g.id > 0 && (
                <Button
                  variant="secondary"
                  onClick={() => setG({ id: 0, title: '', postTypes: 'post', fields: FIELDS_EXAMPLE })}
                >
                  New
                </Button>
              )}
            </div>
          </form>
        </Card>
      </div>
    </>
  );
}
