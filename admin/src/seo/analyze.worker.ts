/// <reference lib="webworker" />
import { type AnalyzeMessage, type AnalyzeRequest, analyzeDoc } from './analyze';

self.onmessage = (ev: MessageEvent<{ id: number; req: AnalyzeRequest }>) => {
  const { id, req } = ev.data;
  let msg: AnalyzeMessage;
  try {
    msg = { id, result: analyzeDoc(req) };
  } catch (e) {
    msg = { id, error: e instanceof Error ? e.message : String(e) };
  }
  (self as unknown as DedicatedWorkerGlobalScope).postMessage(msg);
};
