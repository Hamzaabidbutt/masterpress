/** Short messages in the corner: `toast('Saved')`. Errors stay until closed. */
import { useEffect, useState } from 'react';
import { errorMessage } from '../lib/api';
import { cx } from './ui';

interface Item {
  id: number;
  text: string;
  tone: 'success' | 'error';
}
let push: (i: Item) => void = () => undefined;
let next = 1;
export const toast = (text: string, tone: Item['tone'] = 'success') => push({ id: next++, text, tone });
/** Runs an action and reports how it went; false when it failed. */
export async function attempt(fn: () => Promise<unknown>, done?: string): Promise<boolean> {
  try {
    await fn();
    if (done) toast(done);
    return true;
  } catch (e) {
    toast(errorMessage(e), 'error');
    return false;
  }
}

export function Toaster() {
  const [items, setItems] = useState<Item[]>([]);
  const drop = (id: number) => setItems((l) => l.filter((x) => x.id !== id));
  useEffect(() => {
    push = (i) => {
      setItems((l) => [...l.slice(-3), i]);
      if (i.tone === 'success') setTimeout(() => drop(i.id), 4000);
    };
    return () => {
      push = () => undefined;
    };
  });
  return (
    <div className="fixed right-4 bottom-4 z-60 flex w-80 max-w-[calc(100vw-2rem)] flex-col gap-2">
      {items.map((i) => (
        <div
          key={i.id}
          role={i.tone === 'error' ? 'alert' : 'status'}
          className={cx(
            'flex items-start justify-between gap-3 rounded-md px-4 py-3 text-sm text-white shadow-lg',
            i.tone === 'error' ? 'bg-red-700' : 'bg-zinc-900',
          )}
        >
          <span>{i.text}</span>
          <button type="button" aria-label="Dismiss" onClick={() => drop(i.id)}>
            ✕
          </button>
        </div>
      ))}
    </div>
  );
}
