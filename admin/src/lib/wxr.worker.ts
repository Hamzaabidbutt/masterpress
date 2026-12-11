/// <reference lib="webworker" />
import { parseWxr } from '@masterpress/shared/import';
import type { WxrMessage } from './wxr';

/** Parses a WordPress export off the main thread: a large export can take a second or more. */
self.onmessage = (ev: MessageEvent<string>) => {
  let msg: WxrMessage;
  try {
    msg = { data: parseWxr(ev.data) };
  } catch (e) {
    msg = { error: e instanceof Error ? e.message : String(e) };
  }
  (self as unknown as DedicatedWorkerGlobalScope).postMessage(msg);
};
