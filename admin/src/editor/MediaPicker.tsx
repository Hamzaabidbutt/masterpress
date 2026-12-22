import { useEffect, useState } from 'react';
import { Alert, Button, Dialog, Empty, Input, Spinner } from '../components/ui';
import { errorMessage, get } from '../lib/api';
import { useLoad } from '../lib/session';
import type { MediaItem } from '../lib/types';
import { uploadFile } from '../lib/upload';

export function thumb(m: MediaItem) {
  const small = m.variants.filter((v) => v.fmt === 'webp').sort((a, b) => a.w - b.w)[0];
  return small?.url ?? m.url;
}

export function MediaPicker({
  open,
  onClose,
  onPick,
  multiple = false,
}: {
  open: boolean;
  onClose: () => void;
  /** `all` holds every chosen image, in the order chosen, when `multiple` is on. */
  onPick: (m: MediaItem, all: MediaItem[]) => void;
  multiple?: boolean;
}) {
  const [q, setQ] = useState('');
  const [busy, setBusy] = useState('');
  const [error, setError] = useState('');
  const [chosen, setChosen] = useState<MediaItem[]>([]);
  useEffect(() => {
    if (!open) setChosen([]);
  }, [open]);
  const list = useLoad(
    () =>
      open
        ? get<{ media: MediaItem[] }>(
            `/site/media?kind=image&limit=60${q ? `&q=${encodeURIComponent(q)}` : ''}`,
          )
        : Promise.resolve({ media: [] }),
    [open, q],
  );
  const upload = async (files: FileList | null) => {
    if (!files?.length) return;
    setError('');
    try {
      for (const f of files) {
        const m = await uploadFile(f, setBusy);
        // One upload for one place: use it straight away.
        if (!multiple && files.length === 1) return onPick(m, [m]);
        setChosen((c) => [...c, m]);
      }
      list.reload();
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setBusy('');
    }
  };
  return (
    <Dialog open={open} title="Choose an image" onClose={onClose}>
      <div className="mb-3 flex items-center gap-3">
        <Input
          type="search"
          placeholder="Search"
          value={q}
          onChange={(e) => setQ(e.target.value)}
          aria-label="Search media"
          className="max-w-xs"
        />
        <label className="inline-flex h-9 cursor-pointer items-center rounded-md bg-zinc-900 px-3.5 text-sm font-medium text-white hover:bg-zinc-800">
          Upload
          <input
            type="file"
            accept="image/jpeg,image/png,image/webp,image/avif,image/gif"
            multiple
            className="sr-only"
            onChange={(e) => void upload(e.target.files)}
          />
        </label>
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
      {list.loading ? (
        <Spinner />
      ) : !list.data?.media.length ? (
        <Empty>No images yet. Upload one.</Empty>
      ) : (
        <ul className="grid grid-cols-3 gap-3 sm:grid-cols-5">
          {list.data.media.map((m) => (
            <li key={m.id}>
              <button
                type="button"
                aria-pressed={multiple ? chosen.some((x) => x.id === m.id) : undefined}
                onClick={() => {
                  if (!multiple) return onPick(m, [m]);
                  setChosen((c) =>
                    c.some((x) => x.id === m.id) ? c.filter((x) => x.id !== m.id) : [...c, m],
                  );
                }}
                className="group block w-full overflow-hidden rounded-md border border-zinc-200 focus-visible:outline-2 focus-visible:outline-blue-600 aria-pressed:ring-3 aria-pressed:ring-blue-600"
              >
                <img
                  src={thumb(m)}
                  alt={m.alt ?? ''}
                  className="aspect-square w-full object-cover group-hover:opacity-80"
                  loading="lazy"
                />
                <span className="block truncate px-1 py-0.5 text-left text-xs text-zinc-600">
                  {m.filename}
                </span>
              </button>
            </li>
          ))}
        </ul>
      )}
      <div className="mt-4 flex justify-end gap-2">
        {multiple && (
          <Button disabled={!chosen.length} onClick={() => chosen[0] && onPick(chosen[0], chosen)}>
            {chosen.length > 1 ? `Add ${chosen.length} images` : 'Add image'}
          </Button>
        )}
        <Button variant="secondary" onClick={onClose}>
          Cancel
        </Button>
      </div>
    </Dialog>
  );
}
