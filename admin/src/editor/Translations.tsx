/** The post's language, and its versions in other languages. */
import { localeName } from '@masterpress/shared/content';
import { useState } from 'react';
import { Link, useLocation } from 'wouter';
import { Alert, Badge, Button, Card, Field, Input, Select } from '../components/ui';
import { errorMessage, get, post } from '../lib/api';
import { useLoad } from '../lib/session';
import type { PostListItem } from '../lib/types';

interface Data {
  siteLocale: string;
  translations: Array<{
    id: number;
    title: string;
    locale: string | null;
    status: string;
    path: string | null;
  }>;
}

const COMMON = [
  'en',
  'es',
  'fr',
  'de',
  'pt',
  'it',
  'nl',
  'pl',
  'tr',
  'ru',
  'uk',
  'ar',
  'ur',
  'fa',
  'hi',
  'bn',
  'id',
  'ms',
  'vi',
  'th',
  'ja',
  'ko',
  'zh',
];
const VALID = /^[a-z]{2,3}(-[A-Za-z0-9]{2,8})*$/;

export function LocaleSelect({
  id,
  value,
  onChange,
  first,
  exclude = [],
}: {
  id: string;
  value: string;
  onChange: (v: string) => void;
  /** The empty choice's text. */
  first: string;
  exclude?: string[];
}) {
  const list = [...new Set([...(value ? [value] : []), ...COMMON])].filter(
    (l) => l === value || !exclude.includes(l),
  );
  return (
    <Select
      id={id}
      value={value}
      onChange={(e) => {
        if (e.target.value !== 'other') return onChange(e.target.value);
        const v = prompt('Language code, for example pt-BR')?.trim() ?? '';
        if (VALID.test(v)) onChange(v);
      }}
    >
      <option value="">{first}</option>
      {list.map((l) => (
        <option key={l} value={l}>
          {localeName(l)} ({l})
        </option>
      ))}
      <option value="other">Another language…</option>
    </Select>
  );
}

export function Translations({
  postId,
  type,
  locale,
  onLocale,
}: {
  postId: number | null;
  type: string;
  locale: string | null;
  onLocale: (l: string | null) => void;
}) {
  const [, navigate] = useLocation();
  const [error, setError] = useState('');
  const [linking, setLinking] = useState(false);
  const [q, setQ] = useState('');
  const data = useLoad(
    () => (postId ? get<Data>(`/site/posts/${postId}/translations`) : Promise.resolve(null)),
    [postId],
  );
  const found = useLoad(
    () =>
      linking && q.trim().length > 1
        ? get<{ posts: PostListItem[] }>(`/site/posts?type=${type}&limit=6&q=${encodeURIComponent(q.trim())}`)
        : Promise.resolve({ posts: [] }),
    [linking, q],
  );
  const site = data.data?.siteLocale;
  // The server lists every version, this one included.
  const list = (data.data?.translations ?? []).filter((t) => t.id !== postId);
  const run = async (body: unknown) => {
    setError('');
    try {
      const r = await post<{ post?: { id: number } }>(`/site/posts/${postId}/translations`, body);
      if (r.post) return navigate(`/edit/${r.post.id}`);
      setLinking(false);
      data.reload();
    } catch (e) {
      setError(errorMessage(e));
    }
  };
  return (
    <Card title="Language">
      <div className="space-y-3">
        {error && <Alert>{error}</Alert>}
        <Field label="Written in" id="post-locale">
          <LocaleSelect
            id="post-locale"
            value={locale ?? ''}
            first={site ? `Site language (${localeName(site)})` : 'Site language'}
            onChange={(v) => onLocale(v || null)}
          />
        </Field>
        {postId && data.data && (
          <>
            {list.length > 0 && (
              <ul className="space-y-1 text-sm" aria-label="Translations">
                {list.map((t) => (
                  <li key={t.id} className="flex items-center justify-between gap-2">
                    <Link href={`/edit/${t.id}`} className="truncate text-blue-700 hover:underline">
                      {localeName(t.locale ?? site!)}: {t.title}
                    </Link>
                    <Badge tone={t.status}>{t.status}</Badge>
                  </li>
                ))}
              </ul>
            )}
            <Field label="Translate into" id="translate-to" hint="(makes a copy to translate)">
              <LocaleSelect
                id="translate-to"
                value=""
                first="Choose a language"
                exclude={[locale ?? site!, ...list.map((t) => t.locale ?? site!)]}
                onChange={(v) => v && void run({ locale: v })}
              />
            </Field>
            {linking ? (
              <div className="space-y-1">
                <Input
                  autoFocus
                  value={q}
                  onChange={(e) => setQ(e.target.value)}
                  placeholder="Title of the translation"
                  aria-label="Title of the translation"
                />
                {(found.data?.posts ?? [])
                  .filter((x) => x.id !== postId)
                  .map((x) => (
                    <button
                      key={x.id}
                      type="button"
                      className="block w-full truncate rounded px-2 py-1 text-left text-sm hover:bg-zinc-100"
                      onClick={() => void run({ postId: x.id })}
                    >
                      {x.title}
                    </button>
                  ))}
              </div>
            ) : (
              <div className="flex flex-wrap gap-1">
                <Button size="sm" variant="ghost" onClick={() => setLinking(true)}>
                  Connect an existing one
                </Button>
                {list.length > 0 && (
                  <Button size="sm" variant="ghost" onClick={() => void run({ unlink: true })}>
                    Disconnect this one
                  </Button>
                )}
              </div>
            )}
          </>
        )}
        {!postId && <p className="text-xs text-zinc-500">Save first, then you can add translations.</p>}
      </div>
    </Card>
  );
}
