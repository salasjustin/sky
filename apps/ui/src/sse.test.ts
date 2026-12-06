import { expect, test, vi } from "vitest";
import { type FeedStatus, followStream, SseParser } from "./sse.js";

const body = (...chunks: string[]) =>
  new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks)
        controller.enqueue(new TextEncoder().encode(chunk));
      controller.close();
    },
  });
const sse = (...chunks: string[]) =>
  new Response(body(...chunks), {
    headers: { "content-type": "text/event-stream" },
  });

// a sleep that gives other work a turn but doesn't wait, and records what was asked for
const quickSleep = (waits: number[]) => (ms: number, signal: AbortSignal) =>
  new Promise<void>((resolve) => {
    waits.push(ms);
    if (signal.aborted) return resolve();
    setTimeout(resolve, 1);
  });

test("the parser reads frames split at any byte, CRLF lines, comments and multi-line data", () => {
  const parser = new SseParser();
  const text =
    ': ping\r\nid: 4\r\nevent: claude.Message\r\ndata: {"a":\r\ndata: 1}\r\n\r\n: ping\nid: 9\n\nretry: 2000\nevent: server.shutdown\ndata: {}\nid: 10\n\n';
  const whole = new SseParser().push(text);
  const byByte = text.split("").flatMap((ch) => parser.push(ch));
  expect(byByte).toEqual(whole);
  expect(whole).toEqual([
    { id: "4", event: "claude.Message", data: '{"a":\n1}', retry: undefined },
    // a block with only an id moves the resume point and carries no data
    { id: "9", event: "message", data: null, retry: undefined },
    { id: "10", event: "server.shutdown", data: "{}", retry: 2000 },
  ]);
});

test("a stream is read with the bearer, its frames delivered, and the feed ends when told to", async () => {
  const seen: string[] = [];
  const fetchMock = vi.fn(async () =>
    sse("id: 1\nevent: a\ndata: one\n\n", "id: 2\nevent: a\ndata: two\n\n"),
  );
  followStream({
    path: "/v1/stream",
    key: "sky-key",
    fetch: fetchMock as unknown as typeof fetch,
    sleep: quickSleep([]),
    onFrame: (frame) => {
      seen.push(frame.data);
      return seen.length === 2;
    },
  });
  await vi.waitFor(() => expect(seen).toEqual(["one", "two"]));
  const [path, init] = fetchMock.mock.calls[0] as unknown as [
    string,
    RequestInit,
  ];
  expect(path).toBe("/v1/stream");
  expect(init.headers).toMatchObject({ authorization: "Bearer sky-key" });
  // finished: no second connection
  await new Promise((r) => setTimeout(r, 20));
  expect(fetchMock).toHaveBeenCalledTimes(1);
});

test("a dropped stream reconnects from the last id it saw, including one a bare id block moved", async () => {
  const resumes: (string | undefined)[] = [];
  const seen: string[] = [];
  let calls = 0;
  const fetchMock = async (_path: string, init?: RequestInit) => {
    const headers = (init?.headers ?? {}) as Record<string, string>;
    resumes.push(headers["last-event-id"]);
    calls++;
    if (calls === 1) return sse("id: 7\nevent: a\ndata: seven\n\nid: 12\n\n");
    return sse("id: 13\nevent: a\ndata: thirteen\n\n");
  };
  const stop = followStream({
    path: "/v1/stream",
    key: "k",
    lastEventId: "3",
    fetch: fetchMock as unknown as typeof fetch,
    sleep: quickSleep([]),
    onFrame: (frame) => {
      seen.push(frame.data);
      return frame.data === "thirteen";
    },
  });
  await vi.waitFor(() => expect(seen).toEqual(["seven", "thirteen"]));
  stop();
  expect(resumes.slice(0, 2)).toEqual(["3", "12"]);
});

test("while the stream is down it backs off, polls, and goes live again when it connects", async () => {
  const waits: number[] = [];
  const statuses: FeedStatus[] = [];
  let polls = 0;
  let calls = 0;
  const fetchMock = async () => {
    calls++;
    if (calls <= 4) throw new TypeError("network down");
    return sse(": ping\n\n");
  };
  const stop = followStream({
    path: "/v1/stream",
    key: "k",
    fetch: fetchMock as unknown as typeof fetch,
    sleep: quickSleep(waits),
    random: () => 1,
    baseDelayMs: 100,
    maxDelayMs: 350,
    pollMs: 15_000,
    failuresBeforePolling: 3,
    poll: async () => {
      polls++;
    },
    onStatus: (s) => {
      statuses.push(s);
      if (s === "live") stop();
    },
    onFrame: () => undefined,
  });
  await vi.waitFor(() => expect(statuses).toContain("live"));
  await new Promise((r) => setTimeout(r, 20));
  expect(statuses).toEqual(["reconnecting", "polling", "live"]);
  expect(polls).toBeGreaterThanOrEqual(1);
  // 100, 200, then capped at 350: exponential, bounded
  expect(waits.filter((w) => w !== 15_000).slice(0, 4)).toEqual([
    100, 200, 350, 350,
  ]);
  expect(waits).toContain(15_000);
});

test("a refused key stops the feed and says so, with no retry", async () => {
  const fetchMock = vi.fn(async () => new Response("{}", { status: 401 }));
  const onUnauthorized = vi.fn();
  followStream({
    path: "/v1/stream",
    key: "bad",
    fetch: fetchMock as unknown as typeof fetch,
    sleep: quickSleep([]),
    onUnauthorized,
    onFrame: () => undefined,
  });
  await vi.waitFor(() => expect(onUnauthorized).toHaveBeenCalledTimes(1));
  await new Promise((r) => setTimeout(r, 20));
  expect(fetchMock).toHaveBeenCalledTimes(1);
});

test("a reconnect that fails again inside one poll interval leaves one poll loop, not two", async () => {
  const held: (() => void)[] = [];
  // the poll interval's sleeps wait for the test; every other wait is a tick
  const sleep = (ms: number, signal: AbortSignal) =>
    new Promise<void>((resolve) => {
      if (signal.aborted) return resolve();
      signal.addEventListener("abort", () => resolve(), { once: true });
      if (ms === 15_000) held.push(resolve);
      else setTimeout(resolve, 1);
    });
  let calls = 0;
  // connect fails x3, connects, fails x3, then waits for the stop
  const fetchMock = async (_path: string, init?: RequestInit) => {
    calls++;
    if (calls === 4) return sse(": ping\n\n");
    if (calls <= 7) throw new TypeError("network down");
    return new Promise<Response>((_, reject) =>
      init?.signal?.addEventListener("abort", () =>
        reject(new Error("aborted")),
      ),
    );
  };
  let polls = 0;
  const stop = followStream({
    path: "/v1/stream",
    key: "k",
    fetch: fetchMock as unknown as typeof fetch,
    sleep,
    random: () => 1,
    pollMs: 15_000,
    failuresBeforePolling: 3,
    poll: async () => {
      polls++;
    },
    onFrame: () => undefined,
  });
  // the second poll loop starts while the first still sleeps out its interval
  await vi.waitFor(() => expect(held).toHaveLength(2));
  expect(polls).toBe(2);
  for (const wake of held.splice(0)) wake();
  // the older loop ends on waking; the newer polls and sleeps again
  await vi.waitFor(() => expect(held).toHaveLength(1));
  await new Promise((r) => setTimeout(r, 20));
  expect(polls).toBe(3);
  for (const wake of held.splice(0)) wake();
  await vi.waitFor(() => expect(polls).toBe(4));
  await vi.waitFor(() => expect(held).toHaveLength(1));
  stop();
});
