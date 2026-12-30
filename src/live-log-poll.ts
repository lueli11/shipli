import { appendLog, viewOf, type LogView } from './log-view.ts';

/** Antwort auf ?after=: log ab Byte from. Ohne from ist es das ganze Log, so antwortet eine Replika mit altem Stand. */
export type LogPart = { status: string; url: string | null; log: string; from?: number; bytes?: number; mark?: string };
/** Was der Browser vom Log hat, bis Byte bytes. raw: das ganze Log für Debug, fehlt, solange nur die Ansicht da ist. */
export type LiveLogState = { status: string; url: string | null; view: LogView; raw?: string; bytes: number; mark: string };

export function addPart(old: LiveLogState, { status, url, log, from = 0, bytes = 0, mark = '' }: LogPart): LiveLogState {
  if (from === 0) return { status, url, view: viewOf(log), raw: log, bytes, mark };
  return { status, url, view: appendLog(old.view, log), raw: old.raw === undefined ? undefined : old.raw + log, bytes, mark };
}

const INTERVAL_MS = 1_500;
const MAX_RETRY_MS = 15_000;

export function startLiveLogPolling(
  request: (signal: AbortSignal) => Promise<Response>,
  update: (part: LogPart) => void,
  showConnectionLoss: (lost: boolean) => void,
  first = INTERVAL_MS,
): () => void {
  const controller = new AbortController();
  let delay = INTERVAL_MS;
  let timer = setTimeout(poll, first);

  async function poll() {
    let next: LogPart;
    try {
      const res = await request(controller.signal);
      if (res.status === 401 || res.status === 404) {
        if (!controller.signal.aborted) showConnectionLoss(true);
        return;
      }
      if (!res.ok) throw new Error(String(res.status));
      next = await res.json() as LogPart;
    } catch {
      if (controller.signal.aborted) return;
      showConnectionLoss(true);
      delay = Math.min(delay * 2, MAX_RETRY_MS);
      timer = setTimeout(poll, delay);
      return;
    }

    if (controller.signal.aborted) return;
    showConnectionLoss(false);
    update(next);
    if (next.status === 'building') {
      delay = INTERVAL_MS;
      timer = setTimeout(poll, delay);
    }
  }

  return () => {
    clearTimeout(timer);
    controller.abort();
  };
}
