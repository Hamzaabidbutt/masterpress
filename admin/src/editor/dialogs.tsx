/** Link, video and keyboard-shortcut dialogs. */
import type { Editor } from '@tiptap/react';
import { useEffect, useState } from 'react';
import { Alert, Button, Dialog, Field, Input } from '../components/ui';
import { get } from '../lib/api';
import type { PostListItem } from '../lib/types';
import { insertBlocks } from './blocks';
import { parseVideoUrl } from './extensions';

export interface LinkValue {
  href: string;
  target: string | null;
  rel: string | null;
}

/** Address field that also finds the site's own posts and pages by title. */
export function LinkField({
  value,
  onChange,
  autoFocus,
  id = 'link-url',
}: {
  value: string;
  onChange: (v: string) => void;
  autoFocus?: boolean;
  id?: string;
}) {
  const [found, setFound] = useState<PostListItem[]>([]);
  const isAddress = /^(https?:|mailto:|tel:|\/|#)/i.test(value.trim());
  useEffect(() => {
    const q = value.trim();
    if (q.length < 2 || isAddress) return setFound([]);
    let live = true;
    const t = setTimeout(() => {
      Promise.all(
        ['post', 'page'].map((type) =>
          get<{ posts: PostListItem[] }>(
            `/site/posts?type=${type}&status=published&limit=5&q=${encodeURIComponent(q)}`,
          ).then(
            (r) => r.posts,
            () => [],
          ),
        ),
      ).then((r) => live && setFound(r.flat().filter((p) => p.path)));
    }, 250);
    return () => {
      live = false;
      clearTimeout(t);
    };
  }, [value, isAddress]);
  return (
    <div className="space-y-1">
      <Input
        id={id}
        value={value}
        autoFocus={autoFocus}
        placeholder="Paste a link, or type a page title"
        onChange={(e) => onChange(e.target.value)}
      />
      {found.length > 0 && (
        <ul className="overflow-hidden rounded-md border border-zinc-200" aria-label="Pages on this site">
          {found.map((p) => (
            <li key={p.id}>
              <button
                type="button"
                className="block w-full px-3 py-1.5 text-left text-sm hover:bg-zinc-100"
                onClick={() => {
                  onChange(p.path!);
                  setFound([]);
                }}
              >
                {p.title} <span className="text-xs text-zinc-500">{p.path}</span>
              </button>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

/** example.com → https://example.com; anything that is no address stays as typed (and is refused below). */
export function toHref(v: string): string | null {
  const s = v.trim();
  if (/^(https?:\/\/|mailto:|tel:|\/(?!\/)|#)/i.test(s)) return s;
  if (/^[\w.+-]+@[\w-]+\.[\w.-]+$/.test(s)) return `mailto:${s}`;
  if (/^[\w-]+(\.[\w-]+)+([/?#:]\S*)?$/.test(s)) return `https://${s}`;
  return null;
}

export function LinkOptions({ value, onChange }: { value: LinkValue; onChange: (v: LinkValue) => void }) {
  const rel = new Set((value.rel ?? '').split(/\s+/).filter(Boolean));
  const flip = (token: string, on: boolean) => {
    if (on) rel.add(token);
    else rel.delete(token);
    onChange({ ...value, rel: [...rel].join(' ') || null });
  };
  return (
    <div className="space-y-1.5 text-sm">
      <label className="flex items-center gap-2">
        <input
          type="checkbox"
          checked={value.target === '_blank'}
          onChange={(e) => onChange({ ...value, target: e.target.checked ? '_blank' : null })}
        />
        Open in a new tab
      </label>
      <label className="flex items-center gap-2">
        <input
          type="checkbox"
          checked={rel.has('nofollow')}
          onChange={(e) => flip('nofollow', e.target.checked)}
        />
        Tell search engines not to follow it (nofollow)
      </label>
      <label className="flex items-center gap-2">
        <input
          type="checkbox"
          checked={rel.has('sponsored')}
          onChange={(e) => flip('sponsored', e.target.checked)}
        />
        Paid or affiliate link (sponsored)
      </label>
    </div>
  );
}

export function LinkDialog({ editor, onClose }: { editor: Editor; onClose: () => void }) {
  const now = editor.getAttributes('link');
  const [v, setV] = useState<LinkValue>({
    href: (now.href as string) ?? '',
    target: (now.target as string) ?? null,
    rel: (now.rel as string) ?? null,
  });
  const [text, setText] = useState('');
  const [error, setError] = useState('');
  const isNew = !now.href;
  const needsText = isNew && editor.state.selection.empty;
  const chain = () => editor.chain().focus().extendMarkRange('link');
  const apply = () => {
    const href = toHref(v.href);
    if (!href) return setError('That is not a link. Try https://example.com or pick a page from the list.');
    if (needsText)
      editor
        .chain()
        .focus()
        .insertContent({
          type: 'text',
          text: text.trim() || v.href.trim(),
          marks: [{ type: 'link', attrs: { ...v, href } }],
        })
        .run();
    else chain().setLink({ href, target: v.target, rel: v.rel }).run();
    onClose();
  };
  return (
    <Dialog open size="sm" title={isNew ? 'Add a link' : 'Edit link'} onClose={onClose}>
      <form
        className="space-y-4"
        onSubmit={(e) => {
          e.preventDefault();
          apply();
        }}
      >
        {error && <Alert>{error}</Alert>}
        <Field label="Link to" id="link-url">
          <LinkField value={v.href} onChange={(href) => setV({ ...v, href })} autoFocus />
        </Field>
        {needsText && (
          <Field label="Text to show" id="link-text">
            <Input id="link-text" value={text} onChange={(e) => setText(e.target.value)} />
          </Field>
        )}
        <LinkOptions value={v} onChange={setV} />
        <div className="flex gap-2">
          <Button type="submit" disabled={!v.href.trim()}>
            {isNew ? 'Add link' : 'Save link'}
          </Button>
          {!isNew && (
            <Button
              variant="secondary"
              onClick={() => {
                chain().unsetLink().run();
                onClose();
              }}
            >
              Remove link
            </Button>
          )}
        </div>
      </form>
    </Dialog>
  );
}

export function VideoDialog({ editor, onClose }: { editor: Editor; onClose: () => void }) {
  const [url, setUrl] = useState('');
  const [title, setTitle] = useState('');
  const video = parseVideoUrl(url.trim());
  return (
    <Dialog open size="sm" title="Add a video" onClose={onClose}>
      <form
        className="space-y-4"
        onSubmit={(e) => {
          e.preventDefault();
          if (!video) return;
          insertBlocks(editor, { type: 'embed', attrs: { ...video, title: title.trim() } });
          onClose();
        }}
      >
        <Field label="YouTube or Vimeo link" id="video-url">
          <Input id="video-url" value={url} onChange={(e) => setUrl(e.target.value)} autoFocus />
        </Field>
        {url && !video && <p className="text-sm text-red-700">That is not a YouTube or Vimeo link.</p>}
        <Field label="Title" id="video-title" hint="(shown on the page and read by search engines)">
          <Input id="video-title" value={title} onChange={(e) => setTitle(e.target.value)} />
        </Field>
        <Button type="submit" disabled={!video}>
          Add video
        </Button>
      </form>
    </Dialog>
  );
}

const SHORTCUTS: Array<[string, string]> = [
  ['/', 'Add a block (at the start of a line)'],
  ['Ctrl S', 'Save'],
  ['Ctrl K', 'Add or edit a link'],
  ['Ctrl F', 'Find and replace'],
  ['Ctrl B / I / U', 'Bold / italic / underline'],
  ['Ctrl Alt 2 – 6', 'Heading 2 – 6'],
  ['Ctrl Shift 7 / 8', 'Numbered / bulleted list'],
  ['Ctrl Shift L / E / R', 'Align left / centre / right'],
  ['Alt ↑ / ↓', 'Move the block up / down'],
  ['Ctrl Shift D', 'Duplicate the block'],
  ['Ctrl Z / Ctrl Shift Z', 'Undo / redo'],
  ['## , - , 1. , > , ```', 'Typed at the start of a line: heading, lists, quote, code'],
];
export function ShortcutsDialog({ onClose }: { onClose: () => void }) {
  return (
    <Dialog open size="sm" title="Keyboard shortcuts" onClose={onClose}>
      <dl className="space-y-2 text-sm">
        {SHORTCUTS.map(([k, d]) => (
          <div key={k} className="flex items-center justify-between gap-4">
            <dt>
              <kbd className="rounded border border-zinc-300 bg-zinc-50 px-1.5 py-0.5 font-mono text-xs">
                {k}
              </kbd>
            </dt>
            <dd className="text-right text-zinc-600">{d}</dd>
          </div>
        ))}
      </dl>
      <p className="mt-4 text-xs text-zinc-500">On a Mac, use ⌘ instead of Ctrl.</p>
    </Dialog>
  );
}
