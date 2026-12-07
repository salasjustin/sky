/** One dispatched SSE block; `data` is null for a block with only an `id:` field, which moves the resume point without delivering an event. */
export type Frame = {
  id: string | undefined;
  event: string;
  data: string | null;
  retry: number | undefined;
};

/** Incremental `text/event-stream` decoder: chunks in any split, frames out. */
export class SseParser {
  private buffer = "";
  private id: string | undefined;
  private event = "";
  private data: string[] = [];
  private retry: number | undefined;
  private started = false;

  push(chunk: string): Frame[] {
    this.buffer += chunk;
    const frames: Frame[] = [];
    // lines end in LF or CRLF (the API writes LF); a CR at the end of the buffer waits for its LF
    const lines = this.buffer.split(/\r?\n/);
    this.buffer = lines.pop() ?? "";
    for (const line of lines) {
      const frame = this.line(line);
      if (frame) frames.push(frame);
    }
    return frames;
  }

  private line(line: string): Frame | undefined {
    if (line === "") {
      const started = this.started;
      const frame: Frame = {
        id: this.id,
        event: this.event || "message",
        data: this.data.length > 0 ? this.data.join("\n") : null,
        retry: this.retry,
      };
      this.event = "";
      this.data = [];
      this.retry = undefined;
      this.started = false;
      // a blank line with nothing before it is not a block
      return started ? frame : undefined;
    }
    if (line.startsWith(":")) return undefined;
    const colon = line.indexOf(":");
    const field = colon === -1 ? line : line.slice(0, colon);
    let value = colon === -1 ? "" : line.slice(colon + 1);
    if (value.startsWith(" ")) value = value.slice(1);
    if (field === "id") {
      if (!value.includes("\0")) this.id = value;
      this.started = true;
    } else if (field === "event") {
      this.event = value;
      this.started = true;
    } else if (field === "data") {
      this.data.push(value);
      this.started = true;
    } else if (field === "retry" && /^\d+$/.test(value)) {
      this.retry = Number(value);
      this.started = true;
    }
    return undefined;
  }
}

export type FeedStatus = "live" | "reconnecting" | "polling";

export type FeedOptions = {
  /** Path and query of the stream, under the API's own origin. */
  path: string;
  key: string;
  fetch?: typeof fetch;
  /** Where to resume from before the first connect. */
  lastEventId?: string;
  /** Return true to end the feed: the run it follows is over. */
  onFrame: (frame: Frame & { data: string }) => boolean | undefined;
  onStatus?: (status: FeedStatus) => void;
  /** Called with the wait before the next connection attempt, in ms. */
  onWait?: (ms: number) => void;
  /** Reads the same data the stream carries; runs every `pollMs` while the stream is down. */
  poll?: () => Promise<void>;
  /** The key was refused. */
  onUnauthorized?: () => void;
  pollMs?: number;
  baseDelayMs?: number;
  maxDelayMs?: number;
  /** Failed connections in a row before polling starts. */
  failuresBeforePolling?: number;
  sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
  random?: () => number;
};

const defaultSleep = (ms: number, signal: AbortSignal) =>
  new Promise<void>((resolve) => {
    if (signal.aborted) return resolve();
    const timer = setTimeout(done, ms);
    function done() {
      clearTimeout(timer);
      signal.removeEventListener("abort", done);
      resolve();
    }
    signal.addEventListener("abort", done, { once: true });
  });

/**
 * Follows an SSE endpoint with `fetch`, since an `EventSource` cannot send the bearer header. It
 * resumes from the last id it saw, reconnects with exponential backoff, and polls while the stream
 * is down. Returns a function that stops it, with `retryNow` to end the wait before the next attempt.
 */
export function followStream(
  options: FeedOptions,
): (() => void) & { retryNow: () => void } {
  const {
    path,
    key,
    onFrame,
    onStatus = () => {},
    onWait = () => {},
    poll,
    onUnauthorized,
    pollMs = 15_000,
    baseDelayMs = 1_000,
    maxDelayMs = 30_000,
    failuresBeforePolling = 3,
    sleep = defaultSleep,
    random = Math.random,
  } = options;
  const doFetch = options.fetch ?? ((...args) => fetch(...args));
  const abort = new AbortController();
  const { signal } = abort;
  let lastEventId = options.lastEventId;
  let status: FeedStatus | undefined;
  let polling = false;
  const setStatus = (next: FeedStatus) => {
    if (next === status) return;
    status = next;
    onStatus(next);
  };

  // each poll loop holds the generation it started under; a reconnect or a newer loop moves it on,
  // so a loop still sleeping out its interval ends instead of running beside the next one
  let generation = 0;
  const pollLoop = async () => {
    const mine = ++generation;
    while (polling && generation === mine && !signal.aborted) {
      try {
        await poll?.();
      } catch {
        // the next round tries again
      }
      await sleep(pollMs, signal);
    }
  };

  // the wait before a reconnect, which `retryNow` cuts short
  let wake: AbortController | undefined;
  const nap = async (ms: number) => {
    const local = new AbortController();
    wake = local;
    const end = () => local.abort();
    signal.addEventListener("abort", end, { once: true });
    await sleep(ms, local.signal);
    signal.removeEventListener("abort", end);
    wake = undefined;
  };

  const run = async () => {
    let failures = 0;
    let serverRetry: number | undefined;
    while (!signal.aborted) {
      let connected = false;
      try {
        const headers: Record<string, string> = {
          authorization: `Bearer ${key}`,
          accept: "text/event-stream",
        };
        if (lastEventId !== undefined) headers["last-event-id"] = lastEventId;
        const res = await doFetch(path, { headers, signal });
        if (res.status === 401) {
          onUnauthorized?.();
          return;
        }
        if (!res.ok || !res.body)
          throw new Error(`stream answered ${res.status}`);
        connected = true;
        failures = 0;
        polling = false;
        generation++;
        setStatus("live");
        const parser = new SseParser();
        const decoder = new TextDecoder();
        const reader = res.body.getReader();
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          for (const frame of parser.push(
            decoder.decode(value, { stream: true }),
          )) {
            if (frame.id !== undefined) lastEventId = frame.id;
            if (frame.retry !== undefined) serverRetry = frame.retry;
            if (frame.data === null) continue;
            if (onFrame({ ...frame, data: frame.data })) {
              abort.abort();
              return;
            }
          }
        }
      } catch {
        if (signal.aborted) return;
      }
      if (signal.aborted) return;
      if (!connected) failures++;
      if (failures >= failuresBeforePolling && poll && !polling) {
        polling = true;
        void pollLoop();
      }
      setStatus(polling ? "polling" : "reconnecting");
      const backoff = Math.min(
        maxDelayMs,
        baseDelayMs * 2 ** Math.max(0, failures - 1),
      );
      const wait =
        failures === 0
          ? (serverRetry ?? baseDelayMs)
          : backoff * (0.5 + random() / 2);
      onWait(wait);
      await nap(wait);
    }
  };

  void run();
  const stop = () => {
    polling = false;
    generation++;
    abort.abort();
  };
  return Object.assign(stop, { retryNow: () => wake?.abort() });
}
