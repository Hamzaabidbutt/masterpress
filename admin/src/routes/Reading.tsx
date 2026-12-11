/** Settings › Reading: what the home page shows, and how many posts a listing page holds. */
import { useEffect, useState } from 'react';
import { NumberField } from '../appearance/fields';
import type { Reading as ReadingSettings } from '../appearance/model';
import { Alert, Button, Card, PageHeader, Select, Spinner } from '../components/ui';
import { errorMessage, get, put } from '../lib/api';
import { useLoad } from '../lib/session';
import type { PostListItem } from '../lib/types';

export default function Reading() {
  const data = useLoad(
    () =>
      Promise.all([
        get<{ reading: ReadingSettings }>('/site/settings/reading'),
        get<{ posts: PostListItem[] }>('/site/posts?type=page&status=published&limit=100'),
      ]),
    [],
  );
  const [v, setV] = useState<ReadingSettings | null>(null);
  const [notice, setNotice] = useState<{ tone: 'error' | 'success'; text: string } | null>(null);
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    if (data.data) setV(data.data[0].reading);
  }, [data.data]);
  if (data.error) return <Alert>{errorMessage(data.error)}</Alert>;
  if (!v || !data.data) return <Spinner />;
  const pages = data.data[1].posts;
  const save = async () => {
    setBusy(true);
    try {
      await put('/site/settings/reading', v);
      setNotice({ tone: 'success', text: 'Saved.' });
    } catch (e) {
      setNotice({ tone: 'error', text: errorMessage(e) });
    } finally {
      setBusy(false);
    }
  };
  const pageSelect = (id: string, label: string, value: number | null, set: (id: number | null) => void) => (
    <div className="space-y-1">
      <label htmlFor={id} className="block text-sm font-medium text-zinc-700">
        {label}
      </label>
      <Select
        id={id}
        value={value ?? ''}
        onChange={(e) => set(e.target.value ? Number(e.target.value) : null)}
      >
        <option value="">— Choose a page —</option>
        {pages.map((p) => (
          <option key={p.id} value={p.id}>
            {p.title}
          </option>
        ))}
      </Select>
    </div>
  );
  return (
    <div className="max-w-2xl">
      <PageHeader title="Reading" />
      {notice && (
        <div className="mb-3">
          <Alert tone={notice.tone}>{notice.text}</Alert>
        </div>
      )}
      <Card>
        <div className="space-y-4">
          <fieldset className="space-y-2">
            <legend className="text-sm font-medium text-zinc-700">Your home page shows</legend>
            <label className="flex items-center gap-2 text-sm">
              <input
                type="radio"
                name="front"
                checked={v.front === 'posts'}
                onChange={() => setV({ ...v, front: 'posts' })}
              />
              Your latest posts
            </label>
            <label className="flex items-center gap-2 text-sm">
              <input
                type="radio"
                name="front"
                checked={v.front === 'page'}
                onChange={() => setV({ ...v, front: 'page' })}
              />
              A static page
            </label>
          </fieldset>
          {v.front === 'page' && (
            <div className="grid gap-3 sm:grid-cols-2">
              {pageSelect('front-page', 'Home page', v.frontPageId, (id) => setV({ ...v, frontPageId: id }))}
              {pageSelect('posts-page', 'Posts page', v.postsPageId, (id) => setV({ ...v, postsPageId: id }))}
            </div>
          )}
          <NumberField
            label="Posts per page"
            min={1}
            max={50}
            value={v.perPage}
            onChange={(n) => setV({ ...v, perPage: n })}
          />
          <Button onClick={() => void save()} disabled={busy}>
            {busy ? 'Saving…' : 'Save'}
          </Button>
        </div>
      </Card>
    </div>
  );
}
