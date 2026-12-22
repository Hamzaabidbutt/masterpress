/**
 * The preview runs in its own tab. It shows the saved post, and while the editor is open in another tab
 * the two talk over a BroadcastChannel (this browser, this site only), so unsaved changes appear as you type.
 */
import type { Editor } from '@tiptap/react';
import { useEffect, useRef } from 'react';

export interface PreviewEdits {
  title?: string;
  excerpt?: string;
  content?: unknown;
}
export type PreviewMessage = { kind: 'hello' } | { kind: 'edits'; edits: PreviewEdits };

export const previewChannel = (siteId: number, postId: number) =>
  new BroadcastChannel(`mp-preview:${siteId}:${postId}`);

const url = (siteId: number, postId: number) => `/admin/preview/${postId}?site=${siteId}`;
/** Opens the preview tab of a post, or brings the one already open to the front. */
export const openPreview = Object.assign(
  (siteId: number, postId: number) => window.open(url(siteId, postId), `mp-preview-${siteId}-${postId}`),
  { url },
);

const PAUSE_MS = 700;

/** Answers the preview tab with the editor's current text, and keeps it up to date once it has asked. */
export function usePreviewSource(
  siteId: number,
  postId: number | null,
  edits: () => PreviewEdits,
  editor: Editor | null,
) {
  const latest = useRef(edits);
  latest.current = edits;
  const push = useRef<() => void>(() => undefined);
  useEffect(() => {
    if (!postId || !editor) return;
    const ch = previewChannel(siteId, postId);
    let watched = false;
    let timer = 0;
    const send = () => ch.postMessage({ kind: 'edits', edits: latest.current() } satisfies PreviewMessage);
    const later = () => {
      if (!watched) return;
      clearTimeout(timer);
      timer = window.setTimeout(send, PAUSE_MS);
    };
    push.current = later;
    ch.onmessage = (e: MessageEvent<PreviewMessage>) => {
      if (e.data.kind !== 'hello') return;
      watched = true;
      send();
    };
    editor.on('update', later);
    return () => {
      clearTimeout(timer);
      editor.off('update', later);
      push.current = () => undefined;
      ch.close();
    };
  }, [siteId, postId, editor]);
  // Title and excerpt live outside the editor.
  // biome-ignore lint/correctness/useExhaustiveDependencies: `edits` changes when they do
  useEffect(() => push.current(), [edits]);
}
