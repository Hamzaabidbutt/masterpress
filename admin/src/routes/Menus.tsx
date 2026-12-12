/**
 * Menus: build nested menus from pages, posts, categories/tags, post-type archives and custom links,
 * and assign them to theme locations. Reorder by drag-and-drop or with the keyboard (move up/down,
 * indent/outdent). Saving re-renders every page that shows the menu.
 */
import { MAX_MENU_DEPTH, type MenuItemInput } from '@masterpress/theme-atlas/schema';
import { useEffect, useState } from 'react';
import type { MenuSummary } from '../appearance/model';
import { Alert, Button, Card, cx, Empty, Input, PageHeader, Select, Spinner } from '../components/ui';
import { del, errorMessage, get, post, put } from '../lib/api';
import { useLoad } from '../lib/session';
import type { PostListItem, PostType, Term } from '../lib/types';

interface Node extends Omit<MenuItemInput, 'children'> {
  key: string;
  /** Title of the referenced object, shown when the label is empty. */
  refTitle: string | null;
  refPath: string | null;
  children: Node[];
}
interface ServerItem {
  kind: MenuItemInput['kind'];
  label: string | null;
  url: string | null;
  objectId: number | null;
  target: string | null;
  rel: string | null;
  cls: string | null;
  refTitle: string | null;
  refPath: string | null;
  children: ServerItem[];
}
interface Loaded {
  menus: MenuSummary[];
  locations: Array<{ handle: string; label: string }>;
}

let n = 0;
const nodeKey = () => `n${n++}`;
const fromServer = (items: ServerItem[]): Node[] =>
  items.map((i) => ({
    key: nodeKey(),
    kind: i.kind,
    label: i.label ?? '',
    url: i.url,
    objectId: i.objectId,
    target: i.target === '_blank' ? '_blank' : null,
    rel: i.rel,
    cls: i.cls,
    refTitle: i.refTitle,
    refPath: i.refPath,
    children: fromServer(i.children),
  }));
const toServer = (nodes: Node[]): MenuItemInput[] =>
  nodes.map(({ key: _k, refTitle: _t, refPath: _p, children, ...rest }) => ({
    ...rest,
    children: toServer(children),
  }));

/** Path of indexes to a node. */
type Pos = number[];
function listAt(tree: Node[], parent: Pos): Node[] {
  let list = tree;
  for (const i of parent) list = list[i]!.children;
  return list;
}
function update(tree: Node[], parent: Pos, fn: (list: Node[]) => Node[]): Node[] {
  if (!parent.length) return fn(tree);
  const [h, ...rest] = parent as [number, ...number[]];
  return tree.map((node, i) => (i === h ? { ...node, children: update(node.children, rest, fn) } : node));
}
const depthOf = (node: Node): number => 1 + Math.max(0, ...node.children.map(depthOf));

function ItemRow({
  node,
  pos,
  tree,
  setTree,
  dragging,
  setDragging,
}: {
  node: Node;
  pos: Pos;
  tree: Node[];
  setTree: (t: Node[]) => void;
  dragging: Pos | null;
  setDragging: (p: Pos | null) => void;
}) {
  const [open, setOpen] = useState(false);
  const parent = pos.slice(0, -1);
  const idx = pos.at(-1)!;
  const siblings = listAt(tree, parent);
  const set = (patch: Partial<Node>) =>
    setTree(update(tree, parent, (l) => l.map((x, i) => (i === idx ? { ...x, ...patch } : x))));
  const remove = () => setTree(update(tree, parent, (l) => l.filter((_, i) => i !== idx)));
  const move = (by: number) =>
    setTree(
      update(tree, parent, (l) => {
        const c = [...l];
        const [x] = c.splice(idx, 1);
        c.splice(idx + by, 0, x!);
        return c;
      }),
    );
  // Indent: become the last child of the previous sibling.
  const canIndent = idx > 0 && parent.length + depthOf(node) < MAX_MENU_DEPTH;
  const indent = () => {
    const prev = idx - 1;
    let t = update(tree, parent, (l) => l.filter((_, i) => i !== idx));
    t = update(t, [...parent, prev], (l) => [...l, node]);
    setTree(t);
  };
  // Outdent: move after the parent in the grandparent list.
  const outdent = () => {
    if (!parent.length) return;
    const gp = parent.slice(0, -1);
    const pIdx = parent.at(-1)!;
    let t = update(tree, parent, (l) => l.filter((_, i) => i !== idx));
    t = update(t, gp, (l) => {
      const c = [...l];
      c.splice(pIdx + 1, 0, node);
      return c;
    });
    setTree(t);
  };
  const title = node.label || node.refTitle || (node.kind === 'home' ? 'Home' : '(untitled)');
  const kindLabel = {
    custom: 'Custom link',
    post: 'Page / post',
    term: 'Category / tag',
    archive: 'Archive',
    home: 'Home',
  }[node.kind];
  const missing = (node.kind === 'post' || node.kind === 'term' || node.kind === 'archive') && !node.refPath;
  const sameParent = dragging && dragging.slice(0, -1).join() === parent.join();
  return (
    <li>
      {/* biome-ignore lint/a11y/noStaticElementInteractions: drag-and-drop reorder; keyboard users have the move buttons */}
      <div
        draggable
        onDragStart={() => setDragging(pos)}
        onDragEnd={() => setDragging(null)}
        onDragOver={(e) => sameParent && e.preventDefault()}
        onDrop={(e) => {
          e.preventDefault();
          if (!dragging || !sameParent) return;
          const from = dragging.at(-1)!;
          setTree(
            update(tree, parent, (l) => {
              const c = [...l];
              const [x] = c.splice(from, 1);
              c.splice(idx, 0, x!);
              return c;
            }),
          );
          setDragging(null);
        }}
        className={cx(
          'flex items-center gap-1 rounded-md border bg-white px-2 py-1',
          missing ? 'border-amber-300' : 'border-zinc-200',
        )}
      >
        <button
          type="button"
          className="flex-1 cursor-grab py-1 text-left text-sm"
          aria-expanded={open}
          onClick={() => setOpen(!open)}
        >
          <span className="font-medium">{title}</span>{' '}
          <span className="text-xs text-zinc-500">
            {kindLabel}
            {missing && ' · not published or removed: hidden on the site'}
          </span>
        </button>
        <Button
          size="sm"
          variant="ghost"
          aria-label={`Move ${title} up`}
          disabled={idx === 0}
          onClick={() => move(-1)}
        >
          ↑
        </Button>
        <Button
          size="sm"
          variant="ghost"
          aria-label={`Move ${title} down`}
          disabled={idx === siblings.length - 1}
          onClick={() => move(1)}
        >
          ↓
        </Button>
        <Button
          size="sm"
          variant="ghost"
          aria-label={`Outdent ${title}`}
          disabled={!parent.length}
          onClick={outdent}
        >
          ←
        </Button>
        <Button
          size="sm"
          variant="ghost"
          aria-label={`Indent ${title}`}
          disabled={!canIndent}
          onClick={indent}
        >
          →
        </Button>
        <Button size="sm" variant="ghost" aria-label={`Remove ${title}`} onClick={remove}>
          ✕
        </Button>
      </div>
      {open && (
        <div className="ml-4 grid gap-2 border-l border-zinc-200 py-2 pl-3 sm:grid-cols-2">
          <div className="text-sm">
            <label htmlFor={`mf1-${node.key}`} className="mb-1 block font-medium text-zinc-700">
              Label
            </label>
            <Input
              id={`mf1-${node.key}`}
              value={node.label}
              placeholder={node.refTitle ?? ''}
              onChange={(e) => set({ label: e.target.value })}
            />
          </div>
          {node.kind === 'custom' && (
            <div className="text-sm">
              <label htmlFor={`mf2-${node.key}`} className="mb-1 block font-medium text-zinc-700">
                URL
              </label>
              <Input
                id={`mf2-${node.key}`}
                value={node.url ?? ''}
                onChange={(e) => set({ url: e.target.value })}
              />
            </div>
          )}
          <label className="flex items-center gap-2 text-sm">
            <input
              type="checkbox"
              checked={node.target === '_blank'}
              onChange={(e) => set({ target: e.target.checked ? '_blank' : null })}
            />
            Open in a new tab
          </label>
          <div className="text-sm">
            <label htmlFor={`mf3-${node.key}`} className="mb-1 block font-medium text-zinc-700">
              CSS classes
            </label>
            <Input
              id={`mf3-${node.key}`}
              value={node.cls ?? ''}
              onChange={(e) => set({ cls: e.target.value || null })}
            />
          </div>
        </div>
      )}
      {node.children.length > 0 && (
        <ul className="ml-6 mt-1 space-y-1">
          {node.children.map((c, i) => (
            <ItemRow
              key={c.key}
              node={c}
              pos={[...pos, i]}
              tree={tree}
              setTree={setTree}
              dragging={dragging}
              setDragging={setDragging}
            />
          ))}
        </ul>
      )}
    </li>
  );
}

function AddItems({ onAdd }: { onAdd: (n: Node) => void }) {
  const [source, setSource] = useState<'page' | 'post' | 'category' | 'post_tag' | 'archive' | 'custom'>(
    'page',
  );
  const [q, setQ] = useState('');
  const [label, setLabel] = useState('');
  const [url, setUrl] = useState('https://');
  const isPosts = source === 'page' || source === 'post';
  const isTerms = source === 'category' || source === 'post_tag';
  const posts = useLoad(
    () =>
      isPosts
        ? get<{ posts: PostListItem[] }>(
            `/site/posts?type=${source}&status=published&limit=30${q ? `&q=${encodeURIComponent(q)}` : ''}`,
          )
        : Promise.resolve({ posts: [] }),
    [source, q],
  );
  const terms = useLoad(
    () =>
      isTerms
        ? get<{ terms: Term[] }>(`/site/terms?taxonomy=${source}${q ? `&q=${encodeURIComponent(q)}` : ''}`)
        : Promise.resolve({ terms: [] }),
    [source, q],
  );
  const types = useLoad(() => get<{ types: PostType[] }>('/site/types'), []);
  const base = {
    label: '',
    url: null,
    objectId: null,
    target: null,
    rel: null,
    cls: null,
    children: [],
    refPath: '/',
  };
  const add = (n: Omit<Node, 'key'>) => onAdd({ ...n, key: nodeKey() });
  return (
    <Card title="Add items">
      <div className="space-y-3">
        <Select
          aria-label="Item source"
          value={source}
          onChange={(e) => setSource(e.target.value as typeof source)}
        >
          <option value="page">Pages</option>
          <option value="post">Posts</option>
          <option value="category">Categories</option>
          <option value="post_tag">Tags</option>
          <option value="archive">Post type archives</option>
          <option value="custom">Custom link</option>
        </Select>
        {(isPosts || isTerms) && (
          <Input aria-label="Search" placeholder="Search…" value={q} onChange={(e) => setQ(e.target.value)} />
        )}
        {isPosts && (
          <ul className="max-h-64 space-y-0.5 overflow-y-auto text-sm">
            {(posts.data?.posts ?? []).map((p) => (
              <li key={p.id} className="flex items-center justify-between gap-2">
                <span className="truncate">{p.title}</span>
                <Button
                  size="sm"
                  variant="ghost"
                  onClick={() =>
                    add({ ...base, kind: 'post', objectId: p.id, refTitle: p.title, refPath: p.path })
                  }
                >
                  Add
                </Button>
              </li>
            ))}
            {posts.data?.posts.length === 0 && <li className="text-zinc-500">Nothing published.</li>}
          </ul>
        )}
        {isTerms && (
          <ul className="max-h-64 space-y-0.5 overflow-y-auto text-sm">
            {(terms.data?.terms ?? []).map((t) => (
              <li key={t.id} className="flex items-center justify-between gap-2">
                <span className="truncate">{t.name}</span>
                <Button
                  size="sm"
                  variant="ghost"
                  onClick={() =>
                    add({ ...base, kind: 'term', objectId: t.id, refTitle: t.name, refPath: t.path })
                  }
                >
                  Add
                </Button>
              </li>
            ))}
          </ul>
        )}
        {source === 'archive' && (
          <ul className="space-y-0.5 text-sm">
            <li className="flex items-center justify-between">
              <span>Home</span>
              <Button
                size="sm"
                variant="ghost"
                onClick={() => add({ ...base, kind: 'home', refTitle: 'Home' })}
              >
                Add
              </Button>
            </li>
            {(types.data?.types ?? [])
              .filter((t) => t.hasArchive && t.rewriteBase && t.public)
              .map((t) => (
                <li key={t.name} className="flex items-center justify-between">
                  <span>{t.labelPlural}</span>
                  <Button
                    size="sm"
                    variant="ghost"
                    onClick={() =>
                      add({
                        ...base,
                        kind: 'archive',
                        url: t.name,
                        refTitle: t.labelPlural,
                        refPath: `/${t.rewriteBase}`,
                      })
                    }
                  >
                    Add
                  </Button>
                </li>
              ))}
          </ul>
        )}
        {source === 'custom' && (
          <div className="space-y-2">
            <Input
              aria-label="Link text"
              placeholder="Link text"
              value={label}
              onChange={(e) => setLabel(e.target.value)}
            />
            <Input aria-label="URL" value={url} onChange={(e) => setUrl(e.target.value)} />
            <Button
              size="sm"
              variant="secondary"
              disabled={!label.trim() || !url.trim()}
              onClick={() => {
                add({
                  ...base,
                  kind: 'custom',
                  label: label.trim(),
                  url: url.trim(),
                  refTitle: null,
                  refPath: null,
                });
                setLabel('');
                setUrl('https://');
              }}
            >
              Add link
            </Button>
          </div>
        )}
      </div>
    </Card>
  );
}

export default function Menus() {
  const list = useLoad(() => get<Loaded>('/site/appearance'), []);
  const [sel, setSel] = useState<number | 'new' | null>(null);
  const [name, setName] = useState('');
  const [location, setLocation] = useState<string>('');
  const [tree, setTree] = useState<Node[]>([]);
  const [dragging, setDragging] = useState<Pos | null>(null);
  const [notice, setNotice] = useState<{ tone: 'error' | 'success'; text: string } | null>(null);
  const [busy, setBusy] = useState(false);
  // Which menu the form holds; until the selected one has loaded, editing and saving are off
  // (otherwise its arrival would overwrite what was just changed).
  const [loaded, setLoaded] = useState<number | 'new' | null>(null);
  const menus = list.data?.menus ?? [];
  const current = sel === null ? (menus[0]?.id ?? null) : sel;
  const ready = loaded === current;

  useEffect(() => {
    if (current === null || current === 'new') {
      setName(current === 'new' ? 'New menu' : '');
      setLocation('');
      setTree([]);
      setLoaded(current);
      return;
    }
    let live = true;
    get<{ menu: { name: string; location: string | null }; items: ServerItem[] }>(
      `/site/menus/${current}`,
    ).then(
      (r) => {
        if (!live) return;
        setName(r.menu.name);
        setLocation(r.menu.location ?? '');
        setTree(fromServer(r.items));
        setLoaded(current);
      },
      (e) => setNotice({ tone: 'error', text: errorMessage(e) }),
    );
    return () => {
      live = false;
    };
  }, [current]);

  if (list.loading && !list.data) return <Spinner />;
  if (list.error) return <Alert>{errorMessage(list.error)}</Alert>;

  const save = async () => {
    setBusy(true);
    setNotice(null);
    const body = { name: name.trim(), location: location || null, items: toServer(tree) };
    try {
      if (current === 'new') {
        const r = await post<{ menu: { id: number } }>('/site/menus', body);
        setSel(r.menu.id);
      } else await put(`/site/menus/${current}`, body);
      setNotice({ tone: 'success', text: 'Menu saved.' });
      list.reload();
    } catch (e) {
      setNotice({ tone: 'error', text: errorMessage(e) });
    } finally {
      setBusy(false);
    }
  };
  const remove = async () => {
    if (typeof current !== 'number' || !confirm(`Delete the menu “${name}”?`)) return;
    try {
      await del(`/site/menus/${current}`);
      setSel(null);
      list.reload();
    } catch (e) {
      setNotice({ tone: 'error', text: errorMessage(e) });
    }
  };
  const taken = (handle: string) => menus.find((m) => m.location === handle && m.id !== current);

  return (
    <div>
      <PageHeader
        title="Menus"
        actions={
          <Button variant="secondary" onClick={() => setSel('new')}>
            New menu
          </Button>
        }
      />
      {notice && (
        <div className="mb-3">
          <Alert tone={notice.tone}>{notice.text}</Alert>
        </div>
      )}
      <div className="grid gap-4 lg:grid-cols-[14rem_minmax(0,1fr)_18rem]">
        <nav aria-label="Menus">
          <ul className="space-y-1">
            {menus.map((m) => (
              <li key={m.id}>
                <button
                  type="button"
                  aria-current={current === m.id ? 'true' : undefined}
                  onClick={() => setSel(m.id)}
                  className={cx(
                    'w-full rounded-md px-3 py-2 text-left text-sm',
                    current === m.id ? 'bg-zinc-900 text-white' : 'hover:bg-zinc-100',
                  )}
                >
                  {m.name}
                  <span className={cx('block text-xs', current === m.id ? 'text-zinc-300' : 'text-zinc-500')}>
                    {m.location
                      ? `${list.data?.locations.find((l) => l.handle === m.location)?.label ?? m.location} location`
                      : 'Not assigned'}
                    {' · '}
                    {m.items} {m.items === 1 ? 'item' : 'items'}
                  </span>
                </button>
              </li>
            ))}
          </ul>
        </nav>
        {current === null ? (
          <Empty>No menus yet.</Empty>
        ) : (
          <Card
            title={current === 'new' ? 'New menu' : 'Edit menu'}
            actions={
              <div className="flex gap-2">
                {typeof current === 'number' && (
                  <Button size="sm" variant="danger" onClick={() => void remove()}>
                    Delete
                  </Button>
                )}
                <Button size="sm" disabled={busy || !ready || !name.trim()} onClick={() => void save()}>
                  {busy ? 'Saving…' : 'Save menu'}
                </Button>
              </div>
            }
          >
            <div className="mb-4 grid gap-3 sm:grid-cols-2">
              <div className="text-sm">
                <label htmlFor="mf4" className="mb-1 block font-medium text-zinc-700">
                  Name
                </label>
                <Input id="mf4" value={name} disabled={!ready} onChange={(e) => setName(e.target.value)} />
              </div>
              <div className="text-sm">
                <label htmlFor="mf5" className="mb-1 block font-medium text-zinc-700">
                  Display location
                </label>
                <Select
                  id="mf5"
                  value={location}
                  disabled={!ready}
                  onChange={(e) => setLocation(e.target.value)}
                >
                  <option value="">None (use from a menu element or widget)</option>
                  {list.data?.locations.map((l) => (
                    <option key={l.handle} value={l.handle}>
                      {l.label}
                      {taken(l.handle) ? ` (replaces “${taken(l.handle)!.name}”)` : ''}
                    </option>
                  ))}
                </Select>
              </div>
            </div>
            {tree.length ? (
              <ul className="space-y-1" aria-label="Menu items">
                {tree.map((node, i) => (
                  <ItemRow
                    key={node.key}
                    node={node}
                    pos={[i]}
                    tree={tree}
                    setTree={setTree}
                    dragging={dragging}
                    setDragging={setDragging}
                  />
                ))}
              </ul>
            ) : (
              <Empty>Add items from the panel on the right.</Empty>
            )}
          </Card>
        )}
        {current !== null && <AddItems onAdd={(node) => setTree([...tree, node])} />}
      </div>
    </div>
  );
}
