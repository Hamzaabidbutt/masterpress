import { useState } from 'react';
import {
  Alert,
  Button,
  Card,
  Empty,
  Field,
  fmtBytes,
  fmtDate,
  Input,
  PageHeader,
  Spinner,
  Textarea,
} from '../components/ui';
import { thumb } from '../editor/MediaPicker';
import { del, errorMessage, get, patch } from '../lib/api';
import { useLoad, useSession } from '../lib/session';
import type { MediaItem } from '../lib/types';
import { uploadFile } from '../lib/upload';

export default function Media() {
  const { site, can } = useSession();
  const [q, setQ] = useState('');
  const [busy, setBusy] = useState('');
  const [error, setError] = useState('');
  const [sel, setSel] = useState<MediaItem | null>(null);
  const [drag, setDrag] = useState(false);
  const list = useLoad(
    () => get<{ media: MediaItem[] }>(`/site/media?limit=100${q ? `&q=${encodeURIComponent(q)}` : ''}`),
    [site?.id, q],
  );

  const upload = async (files: FileList | File[] | null) => {
    if (!files?.length) return;
    setError('');
    try {
      for (const f of files) await uploadFile(f, setBusy);
      list.reload();
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setBusy('');
    }
  };
  return (
    <>
      <PageHeader
        title="Media"
        actions={
          can('media.upload') && (
            <label className="inline-flex h-9 cursor-pointer items-center rounded-md bg-zinc-900 px-3.5 text-sm font-medium text-white hover:bg-zinc-800">
              Upload files
              <input type="file" multiple className="sr-only" onChange={(e) => void upload(e.target.files)} />
            </label>
          )
        }
      />
      <div className="mb-3 flex items-center gap-3">
        <Input
          type="search"
          placeholder="Search media"
          aria-label="Search media"
          value={q}
          onChange={(e) => setQ(e.target.value)}
          className="max-w-xs"
        />
        {busy && (
          <span className="flex items-center gap-2 text-sm text-zinc-600">
            <Spinner /> {busy}
          </span>
        )}
      </div>
      {error && (
        <div className="mb-3">
          <Alert>{error}</Alert>
        </div>
      )}
      <div className="grid gap-6 lg:grid-cols-[1fr_20rem]">
        <section
          aria-label="Library"
          onDragOver={(e) => {
            e.preventDefault();
            setDrag(true);
          }}
          onDragLeave={() => setDrag(false)}
          onDrop={(e) => {
            e.preventDefault();
            setDrag(false);
            if (can('media.upload')) void upload([...e.dataTransfer.files]);
          }}
          className={`min-h-64 rounded-lg border-2 border-dashed p-3 ${drag ? 'border-blue-500 bg-blue-50' : 'border-transparent'}`}
        >
          {list.loading ? (
            <Spinner />
          ) : !list.data?.media.length ? (
            <Empty>Drop files here to upload. Images are converted to AVIF and WebP in your browser.</Empty>
          ) : (
            <ul className="grid grid-cols-2 gap-3 sm:grid-cols-4 xl:grid-cols-6">
              {list.data.media.map((m) => (
                <li key={m.id}>
                  <button
                    type="button"
                    onClick={() => setSel(m)}
                    className={`block w-full overflow-hidden rounded-md border ${sel?.id === m.id ? 'border-blue-600 ring-2 ring-blue-600' : 'border-zinc-200'}`}
                  >
                    {m.kind === 'image' ? (
                      <img
                        src={thumb(m)}
                        alt={m.alt ?? ''}
                        loading="lazy"
                        className="aspect-square w-full object-cover"
                      />
                    ) : (
                      <span className="grid aspect-square place-items-center bg-zinc-100 text-xs uppercase text-zinc-500">
                        {m.mime.split('/')[1]}
                      </span>
                    )}
                    <span className="block truncate px-1 py-0.5 text-left text-xs text-zinc-600">
                      {m.filename}
                    </span>
                  </button>
                </li>
              ))}
            </ul>
          )}
        </section>
        {sel && (
          <Details
            key={sel.id}
            m={sel}
            onChanged={() => list.reload()}
            onDeleted={() => {
              setSel(null);
              list.reload();
            }}
          />
        )}
      </div>
    </>
  );
}

function Details({
  m,
  onChanged,
  onDeleted,
}: {
  m: MediaItem;
  onChanged: () => void;
  onDeleted: () => void;
}) {
  const [alt, setAlt] = useState(m.alt ?? '');
  const [caption, setCaption] = useState(m.caption ?? '');
  const [title, setTitle] = useState(m.title ?? '');
  const [msg, setMsg] = useState<{ tone: 'error' | 'success'; text: string } | null>(null);
  const save = async () => {
    try {
      await patch(`/site/media/${m.id}`, { alt, caption, title });
      setMsg({ tone: 'success', text: 'Saved.' });
      onChanged();
    } catch (e) {
      setMsg({ tone: 'error', text: errorMessage(e) });
    }
  };
  const remove = async () => {
    if (!confirm('Delete this file permanently? Posts that use it will lose the image.')) return;
    try {
      await del(`/site/media/${m.id}`);
      onDeleted();
    } catch (e) {
      setMsg({ tone: 'error', text: errorMessage(e) });
    }
  };
  return (
    <Card title="Details">
      <div className="space-y-3 text-sm">
        {m.kind === 'image' && <img src={thumb(m)} alt="" className="w-full rounded-md" />}
        <dl className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-1 text-zinc-600">
          <dt>File</dt>
          <dd className="truncate">{m.filename}</dd>
          <dt>Size</dt>
          <dd>
            {fmtBytes(m.bytes)}
            {m.width ? ` · ${m.width}×${m.height}` : ''}
          </dd>
          <dt>Variants</dt>
          <dd>{m.variants.length || '—'}</dd>
          <dt>Uploaded</dt>
          <dd>{fmtDate(m.createdAt)}</dd>
        </dl>
        <Input readOnly value={m.url} aria-label="File URL" onFocus={(e) => e.target.select()} />
        {msg && <Alert tone={msg.tone}>{msg.text}</Alert>}
        <Field label="Alt text" id="alt" hint="(describe the image for screen readers and search)">
          <Textarea id="alt" rows={2} value={alt} onChange={(e) => setAlt(e.target.value)} />
        </Field>
        <Field label="Title" id="mtitle">
          <Input id="mtitle" value={title} onChange={(e) => setTitle(e.target.value)} />
        </Field>
        <Field label="Caption" id="caption">
          <Textarea id="caption" rows={2} value={caption} onChange={(e) => setCaption(e.target.value)} />
        </Field>
        <div className="flex justify-between">
          <Button onClick={() => void save()}>Save</Button>
          <Button variant="danger" onClick={() => void remove()}>
            Delete
          </Button>
        </div>
      </div>
    </Card>
  );
}
