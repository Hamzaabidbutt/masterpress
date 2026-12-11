/**
 * Optional AI helper (Workers AI, off unless the installation enables it). Suggestions only fill form
 * fields; nothing is saved until the author saves the post, and Undo restores what was there before.
 */
import { useState } from 'react';
import { Button, Spinner } from '../components/ui';
import { errorMessage, get, post } from './api';
import { useLoad, useSession } from './session';

export interface AiStatus {
  enabled: boolean;
  limit?: number;
  used?: number;
  remaining?: number;
}
export type AiTask = 'seo' | 'excerpt';
export interface AiInput {
  title: string;
  text: string;
  keyword?: string;
  lang?: string;
}

export function useAi() {
  const { site, can } = useSession();
  const allowed = can('seo.edit_post');
  const status = useLoad(
    () => (allowed ? get<AiStatus>('/site/ai') : Promise.resolve<AiStatus>({ enabled: false })),
    [site?.id, allowed],
  );
  return { enabled: !!status.data?.enabled, status: status.data, reload: status.reload };
}

/** "Suggest with AI" button: calls the helper, hands the answer to `apply`, offers Undo. */
export function AiSuggestButton<T>({
  task,
  input,
  apply,
  label,
}: {
  task: AiTask;
  input: () => AiInput;
  /** Applies the suggestion and returns a function that undoes it. */
  apply: (answer: T) => () => void;
  label: string;
}) {
  const ai = useAi();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [undo, setUndo] = useState<(() => void) | null>(null);
  if (!ai.enabled) return null;
  const run = async () => {
    setBusy(true);
    setError(null);
    try {
      const answer = await post<T>('/site/ai/suggest', { task, ...input() });
      const u = apply(answer);
      setUndo(() => u);
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setBusy(false);
      ai.reload();
    }
  };
  const left = ai.status?.remaining;
  return (
    <div className="flex flex-wrap items-center gap-2 text-xs" data-testid={`ai-${task}`}>
      <Button size="sm" variant="secondary" disabled={busy || left === 0} onClick={() => void run()}>
        {busy ? <Spinner /> : null}
        {label}
      </Button>
      {undo && !busy && (
        <>
          <span className="text-zinc-600">Suggested by AI: review it before saving.</span>
          <Button
            size="sm"
            variant="ghost"
            onClick={() => {
              undo();
              setUndo(null);
            }}
          >
            Undo
          </Button>
        </>
      )}
      {left !== undefined && <span className="text-zinc-500">{left} left today</span>}
      {error && (
        <span role="alert" className="text-red-700">
          {error}
        </span>
      )}
    </div>
  );
}
