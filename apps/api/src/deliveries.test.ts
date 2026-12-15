import { SpritesClient } from "@fly/sprites";
import {
  agents,
  type Db,
  environments,
  migrate,
  openDb,
  runs,
  webhookDeliveries,
} from "@sky/db";
import type { AgentId, EnvironmentId, RunId, WebhookId } from "@sky/shared";
import { and, eq, isNull } from "drizzle-orm";
import { HttpResponse, http, passthrough } from "msw";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { server } from "../../../test/msw.js";
import { mintAgentToken } from "./agent-token.js";
import { createApp } from "./app.js";
import {
  createDispatcher,
  type Dispatcher,
  describeError,
  errorKind,
  openbotSignature,
  retryAfterMs,
  retryDelayMs,
  signatureHeader,
} from "./deliveries.js";
import { failStaleRuns } from "./runs.js";
import { spritesToken, stubSprites, testConfig } from "./testing/sprites.js";
import type { LookupFn } from "./webhook-url.js";

const key = "webhook-signing-key-for-tests-0123456789";

/** A receiver's check, written from the documented scheme with WebCrypto rather than the sender's code. */
async function verify(
  header: string,
  body: string,
  nowSeconds: number,
): Promise<boolean> {
  const parts = new Map(
    header.split(",").map((p) => p.split("=", 2) as [string, string]),
  );
  const t = Number(parts.get("t"));
  if (!Number.isInteger(t) || Math.abs(nowSeconds - t) > 300) return false;
  const hmac = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(key),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["verify"],
  );
  const sig = Buffer.from(parts.get("v1") ?? "", "hex");
  return crypto.subtle.verify(
    "HMAC",
    hmac,
    sig,
    new TextEncoder().encode(`${t}.${body}`),
  );
}

test("the signature header verifies under the documented scheme, and only for its own body and time", async () => {
  const body = '{"id":"evt_1","type":"run.finished"}';
  const header = signatureHeader(key, body, 1_800_000_000);
  expect(header).toMatch(/^t=1800000000,v1=[0-9a-f]{64}$/);
  expect(await verify(header, body, 1_800_000_000)).toBe(true);
  expect(await verify(header, `${body} `, 1_800_000_000)).toBe(false);
  expect(await verify(header, body, 1_800_000_000 + 301)).toBe(false);
});

test.each([
  [1, 0.5, 10_000],
  [2, 0.5, 20_000],
  [7, 0.5, 640_000],
  [9, 0.5, 2_560_000],
  [10, 0.5, 3_600_000],
  [20, 0.5, 3_600_000],
  [1, 0, 8_000],
  [1, 1, 12_000],
  [20, 1, 4_320_000],
])(
  "after %i attempts with random %d the next try waits %ims",
  (attempts, random, ms) => {
    expect(retryDelayMs(attempts, random)).toBeCloseTo(ms);
  },
);

const config = testConfig();
const subscriberUrl = "https://hooks.example.com/sky";
let db: Db;
let app: ReturnType<typeof createApp>;
let dispatcher: Dispatcher;
let clock: Date;
let logs: string[];

beforeEach(() => {
  db = openDb(":memory:");
  migrate(db);
  logs = [];
  // ahead of the real time ingestion stamps next_attempt_at with, so a fresh delivery is due
  clock = new Date(Date.now() + 60_000);
  dispatcher = createDispatcher({
    db,
    signingKey: config.webhookSigningKey,
    secretEncryptionKey: config.secretEncryptionKey,
    log: (line) => logs.push(line),
    now: () => clock,
    random: () => 0.5,
  });
  stubSprites();
  app = createApp({
    db,
    config,
    sprites: new SpritesClient(spritesToken),
    log: () => {},
    nudgeDeliveries: dispatcher.nudge,
  });
});
afterEach(async () => {
  await dispatcher.stop();
  if (db.$client.open) db.$client.close();
});

const advance = (ms: number) => {
  clock = new Date(clock.getTime() + ms);
};

/**
 * Swaps in a dispatcher with no age cap: 30 attempts span about a day, so the 6 h cap drops any
 * delivery it applies to long before the 30th, and only an uncapped one reaches it.
 */
async function uncapAge() {
  await dispatcher.stop();
  dispatcher = createDispatcher({
    db,
    signingKey: config.webhookSigningKey,
    secretEncryptionKey: config.secretEncryptionKey,
    log: (line) => logs.push(line),
    now: () => clock,
    random: () => 0.5,
    maxAgeMs: Number.POSITIVE_INFINITY,
  });
}

const auth = { Authorization: `Bearer ${config.apiKey}` };

async function subscribe(
  eventTypes: string[],
  url = subscriberUrl,
  extra: Record<string, unknown> = {},
) {
  const res = await app.request("/v1/webhooks", {
    method: "POST",
    headers: { ...auth, "Content-Type": "application/json" },
    body: JSON.stringify({ url, eventTypes, ...extra }),
  });
  expect(res.status).toBe(201);
  return ((await res.json()) as { id: string }).id;
}

function runningRun(name = "test") {
  const envId = `env_${name}` as EnvironmentId;
  const agentId = `agt_${name}` as AgentId;
  const runId = `run_${name}` as RunId;
  db.insert(environments)
    .values({
      id: envId,
      name: `e-${name}`,
      repo: "acme/kru",
      setup: "",
      status: "ready",
      spriteName: `sky-env_${name}`,
      checkpointId: "v1",
    })
    .run();
  db.insert(agents)
    .values({
      id: agentId,
      envId,
      branch: `claude/${agentId}`,
      status: "running",
    })
    .run();
  db.insert(runs).values({ id: runId, agentId, status: "running" }).run();
  return {
    agentId,
    envId,
    runId,
    token: mintAgentToken(config.apiKey, runId),
  };
}

const postEvent = (token: string, event: unknown) =>
  app.request("/internal/events", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify(event),
  });

const usage = {
  inputTokens: 1,
  outputTokens: 1,
  costUsd: 0,
  turns: 1,
  durationMs: 1,
};

type Received = { headers: Headers; body: string };

/** A subscriber answering each POST with the next status in `statuses`. */
function subscriber(statuses: number[], url = subscriberUrl) {
  const received: Received[] = [];
  server.use(
    http.post(url, async ({ request }) => {
      received.push({ headers: request.headers, body: await request.text() });
      return new HttpResponse(null, { status: statuses.shift() ?? 599 });
    }),
  );
  return received;
}

const deliveries = () => db.select().from(webhookDeliveries).all();

test("a subscriber answering 500, 500, 200 gets three signed attempts of one event, then it is delivered", async () => {
  await subscribe(["run.finished"]);
  const received = subscriber([500, 500, 200]);
  const { agentId, runId, token } = runningRun();
  const planted = [
    config.claudeOauthToken,
    config.spritesToken,
    config.webhookSigningKey,
    `ghp_${"a1B2".repeat(9)}`,
  ];

  // claude.Message isn't subscribed, so only the finish is enqueued
  expect(
    (
      await postEvent(token, {
        runId,
        type: "claude.Message",
        payload: { text: "working" },
      })
    ).status,
  ).toBe(201);
  const posted = await postEvent(token, {
    runId,
    type: "run.finished",
    payload: { summary: `done; leaked ${planted.join(" and ")}`, usage },
  });
  expect(posted.status).toBe(201);
  const { id: eventId } = (await posted.json()) as { id: number };

  await dispatcher.drain();
  expect(received).toHaveLength(1);
  // not due until the backoff has passed
  await dispatcher.drain();
  expect(received).toHaveLength(1);
  advance(10_000);
  await dispatcher.drain();
  expect(received).toHaveLength(2);
  advance(20_000);
  await dispatcher.drain();
  expect(received).toHaveLength(3);
  const lastSentAt = Math.floor(clock.getTime() / 1000);
  advance(3_600_000);
  await dispatcher.drain();
  expect(received).toHaveLength(3);

  expect(deliveries()).toEqual([
    expect.objectContaining({
      eventId,
      status: "delivered",
      attempts: 3,
      lastStatus: 200,
    }),
  ]);
  for (const { headers, body } of received) {
    expect(headers.get("content-type")).toBe("application/json");
    expect(headers.get("sky-event-id")).toBe(`evt_${eventId}`);
    expect(headers.get("sky-event-type")).toBe("run.finished");
    const signature = headers.get("sky-signature") ?? "";
    expect(await verify(signature, body, lastSentAt)).toBe(true);
    expect(JSON.parse(body)).toEqual({
      id: `evt_${eventId}`,
      agentId,
      environmentId: "env_test",
      runId,
      ts: expect.stringMatching(/Z$/),
      type: "run.finished",
      payload: { summary: expect.stringContaining("[redacted]"), usage },
    });
    for (const secret of planted) expect(body).not.toContain(secret);
  }
});

test("each attempt is signed with its own clock second, so a retry after 300 s still verifies", async () => {
  await subscribe(["run.finished"]);
  const sentAt: number[] = [];
  const received: Received[] = [];
  const statuses = [500, 500, 500, 500, 500, 200];
  server.use(
    http.post(subscriberUrl, async ({ request }) => {
      sentAt.push(Math.floor(clock.getTime() / 1000));
      received.push({ headers: request.headers, body: await request.text() });
      return new HttpResponse(null, { status: statuses.shift() ?? 599 });
    }),
  );
  const { runId, token } = runningRun();
  await postEvent(token, {
    runId,
    type: "run.finished",
    payload: { summary: "done", usage },
  });

  // 10, 20, 40, 80, 160 s backoffs: the sixth attempt lands 310 s after the first
  await dispatcher.drain();
  for (const wait of [10_000, 20_000, 40_000, 80_000, 160_000]) {
    advance(wait);
    await dispatcher.drain();
  }

  expect(received).toHaveLength(6);
  expect(sentAt.at(-1)).toBeGreaterThan((sentAt[0] ?? 0) + 300);
  for (const [i, { headers, body }] of received.entries()) {
    const signature = headers.get("sky-signature") ?? "";
    expect(signature.split(",")[0]).toBe(`t=${sentAt[i]}`);
    expect(await verify(signature, body, sentAt[i] ?? 0)).toBe(true);
  }
});

test("each matching subscription gets its own delivery of the event", async () => {
  await subscribe(["run.finished"]);
  await subscribe(
    ["claude.Message", "run.finished"],
    "https://b.example.com/h",
  );
  await subscribe(["claude.Message"], "https://c.example.com/h");
  const a = subscriber([200]);
  const b = subscriber([200], "https://b.example.com/h");
  const { runId, token } = runningRun();
  await postEvent(token, {
    runId,
    type: "run.finished",
    payload: { summary: "ok", usage },
  });
  await dispatcher.drain();
  expect([a.length, b.length]).toEqual([1, 1]);
  expect(deliveries().map((d) => d.status)).toEqual(["delivered", "delivered"]);
});

test("a claude.PostToolUse event reaches a webhook subscribed to it, redacted and trimmed", async () => {
  await subscribe(["claude.PostToolUse"]);
  const received = subscriber([200]);
  const { agentId, runId, token } = runningRun();
  const payload = {
    toolName: "Bash",
    toolUseId: "tu_1",
    input: '{"command":"env"}',
    output: `SIGNING=${config.webhookSigningKey}\n${"a".repeat(5_000)}`,
  };
  expect(
    (await postEvent(token, { runId, type: "claude.PostToolUse", payload }))
      .status,
  ).toBe(201);
  await dispatcher.drain();
  expect(received).toHaveLength(1);
  const body = JSON.parse(received[0]?.body ?? "") as {
    agentId: string;
    type: string;
    payload: { output: string };
  };
  expect(body).toMatchObject({ agentId, runId, type: "claude.PostToolUse" });
  expect(body.payload.output).toMatch(
    /^SIGNING=\[redacted\]\na+\n…\[truncated \d+ chars\]$/,
  );
  expect(received[0]?.body).not.toContain(config.webhookSigningKey);
});

test("a slow subscriber never holds up the runner's post", async () => {
  await subscribe(["run.finished"]);
  let release = () => {};
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  let reached = false;
  server.use(
    http.post(subscriberUrl, async () => {
      reached = true;
      await gate;
      return new HttpResponse(null, { status: 200 });
    }),
  );
  const { runId, token } = runningRun();
  const posted = await postEvent(token, {
    runId,
    type: "run.finished",
    payload: { summary: "ok", usage },
  });
  expect(posted.status).toBe(201);
  await expect.poll(() => reached).toBe(true);
  expect(deliveries()[0]?.status).toBe("pending");
  release();
  await dispatcher.drain();
  expect(deliveries()[0]?.status).toBe("delivered");
});

test("a network error records no status, the reason, and a retry", async () => {
  await subscribe(["run.finished"]);
  server.use(http.post(subscriberUrl, () => HttpResponse.error()));
  const { runId, token } = runningRun();
  await postEvent(token, {
    runId,
    type: "run.finished",
    payload: { summary: "ok", usage },
  });
  await dispatcher.drain();
  expect(deliveries()).toEqual([
    expect.objectContaining({
      status: "pending",
      attempts: 1,
      lastStatus: null,
      lastError: expect.any(String),
      nextAttemptAt: new Date(clock.getTime() + 10_000).toISOString(),
    }),
  ]);
});

async function failedBlocked(
  setup: (dispatcher: Dispatcher) => void | Promise<void>,
  url = subscriberUrl,
  lookup?: LookupFn,
) {
  await subscribe(["run.finished"]);
  db.$client.prepare("update webhooks set url = ?").run(url);
  await dispatcher.stop();
  dispatcher = createDispatcher({
    db,
    signingKey: config.webhookSigningKey,
    secretEncryptionKey: config.secretEncryptionKey,
    log: (line) => logs.push(line),
    now: () => clock,
    random: () => 0.5,
    lookup,
  });
  await setup(dispatcher);
  const { runId, token } = runningRun();
  await postEvent(token, {
    runId,
    type: "run.finished",
    payload: { summary: "ok", usage },
  });
  await dispatcher.drain();
}

const blockedRow = {
  status: "failed",
  attempts: 1,
  lastStatus: null,
  lastError: "blocked_address",
};

test("a public name that resolves to a private address is refused at connect, failed with no retry", async () => {
  const resolved: string[] = [];
  server.use(http.post(subscriberUrl, () => passthrough()));
  await failedBlocked(
    () => {},
    subscriberUrl,
    (host, _options, callback) => {
      resolved.push(host);
      callback(null, [{ address: "10.0.0.5", family: 4 }]);
    },
  );
  expect(resolved).toEqual(["hooks.example.com"]);
  expect(deliveries()).toEqual([expect.objectContaining(blockedRow)]);
  expect(logs).toHaveLength(1);
  expect(logs[0]).toMatch(
    /^warn: webhook \S+ evt_\d+: attempt 1\/30 failed: blocked_address; giving up$/,
  );
  expect(logs[0]).not.toMatch(/10\.0\.0\.5|hooks\.example\.com/);
  advance(3_600_000);
  await dispatcher.drain();
  expect(deliveries()[0]?.attempts).toBe(1);
});

test("a webhook stored with an internal name is refused and stays listed", async () => {
  await failedBlocked(() => {}, "https://sky-api.internal/hook");
  expect(deliveries()).toEqual([expect.objectContaining(blockedRow)]);
  const listed = await app.request("/v1/webhooks", { headers: auth });
  expect(
    ((await listed.json()) as { data: { url: string }[] }).data.map(
      (w) => w.url,
    ),
  ).toEqual(["https://sky-api.internal/hook"]);
});

test.each([
  ["a literal private IP", "https://10.0.0.5/hook", "blocked_address"],
  ["a 6PN address", "https://[fdaa:0:1::3]/hook", "blocked_address"],
  [
    "a non-default port",
    "https://hooks.example.com:4280/hook",
    "url_not_allowed",
  ],
  ["plain http", "http://hooks.example.com/hook", "url_not_allowed"],
  [
    "credentials in the URL",
    "https://user:secret@hooks.example.com/hook",
    "url_not_allowed",
  ],
])("a webhook stored with %s is refused at once", async (_, url, kind) => {
  await failedBlocked(() => {}, url);
  expect(deliveries()).toEqual([
    expect.objectContaining({ ...blockedRow, lastError: kind }),
  ]);
  expect(logs).toHaveLength(1);
  expect(logs[0]).toMatch(
    new RegExp(
      `^warn: webhook \\S+ evt_\\d+: attempt 1/30 failed: ${kind}; giving up$`,
    ),
  );
  expect(logs[0]).not.toMatch(/secret|hooks\.example\.com|4280|10\.0\.0\.5/);
});

test("describeError leaves no address or host:port of its error's cause", () => {
  const err = new TypeError("fetch failed", {
    cause: new Error(
      "connect ECONNREFUSED 203.0.113.9:443, connect ECONNREFUSED [fdaa:0:1::3]:8080, getaddrinfo ENOTFOUND db.internal:5432",
    ),
  });
  expect(describeError(err)).toBe(
    "TypeError: fetch failed: connect ECONNREFUSED <addr>, connect ECONNREFUSED <addr>, getaddrinfo ENOTFOUND <addr>",
  );
});

test("describeError says why when no address of a many-address host connects", () => {
  // Node's connect to a host with several addresses fails with an AggregateError whose message is empty
  const failed = (code: string, errors: Error[]) =>
    new TypeError("fetch failed", {
      cause: Object.assign(new AggregateError(errors, ""), { code }),
    });
  const refused = (address: string) =>
    Object.assign(new Error(`connect ECONNREFUSED ${address}`), {
      code: "ECONNREFUSED",
    });
  const text = describeError(
    failed("ECONNREFUSED", [
      refused("203.0.113.9:443"),
      refused("2001:db8::9:443"),
    ]),
  );
  expect(text).toBe(
    "TypeError: fetch failed: connect ECONNREFUSED <addr>, connect ECONNREFUSED <addr>",
  );
  expect(errorKind(text)).toBe("connection_refused");

  const bare = describeError(failed("ETIMEDOUT", []));
  expect(bare).toBe("TypeError: fetch failed: ETIMEDOUT");
  expect(errorKind(bare)).toBe("timeout");
});

test("a connect failure naming an address is stored and served without it", async () => {
  server.use(http.post(subscriberUrl, () => passthrough()));
  await failedBlocked(
    () => {},
    subscriberUrl,
    (_host, _options, callback) => {
      callback(
        Object.assign(
          new Error(
            "getaddrinfo ENOTFOUND hooks.example.com via 203.0.113.9:53",
          ),
          { code: "ENOTFOUND" },
        ),
        "",
      );
    },
  );
  const stored = deliveries()[0];
  expect(stored).toMatchObject({ status: "pending", attempts: 1 });
  expect(stored?.lastError).toContain("<addr>");
  expect(stored?.lastError).not.toMatch(/203\.0\.113\.9|:53\b/);
  expect(logs.join("\n")).not.toMatch(/203\.0\.113\.9|:53\b/);

  const { data } = (await (await getDeliveries(webhookIdOf())).json()) as Page;
  expect(data[0]?.lastError).toBe(stored?.lastError);
  expect(data[0]?.lastErrorKind).toBe("dns");
  // the row's timestamps carry seconds like ":53", so only the error text is checked for the port
  expect(JSON.stringify(data)).not.toContain("203.0.113.9");
  expect(data[0]?.lastError).not.toMatch(/:53\b/);
});

test("a redirect is a failed attempt, never followed", async () => {
  await subscribe(["run.finished"]);
  server.use(
    http.post(
      subscriberUrl,
      () =>
        new HttpResponse(null, {
          status: 302,
          headers: { Location: "https://elsewhere.example.com/" },
        }),
    ),
  );
  const { runId, token } = runningRun();
  await postEvent(token, {
    runId,
    type: "run.finished",
    payload: { summary: "ok", usage },
  });
  await dispatcher.drain();
  expect(deliveries()).toEqual([
    expect.objectContaining({
      status: "pending",
      attempts: 1,
      lastStatus: 302,
    }),
  ]);
});

test("an attempt is cut off after 30 s and recorded as a timeout", async () => {
  await subscribe(["run.finished"]);
  subscriber([200]);
  const { runId, token } = runningRun();
  // AbortSignal.timeout runs on Node's own timers, out of reach of fake ones
  const timeout = vi
    .spyOn(AbortSignal, "timeout")
    .mockImplementation(() =>
      AbortSignal.abort(new DOMException("timed out", "TimeoutError")),
    );
  let timeouts: unknown[][];
  try {
    // ingestion nudges the dispatcher, so the attempt may start before drain() is called
    await postEvent(token, {
      runId,
      type: "run.finished",
      payload: { summary: "ok", usage },
    });
    await dispatcher.drain();
  } finally {
    timeouts = [...timeout.mock.calls];
    timeout.mockRestore();
  }
  expect(timeouts).toEqual([[30_000]]);
  expect(deliveries()).toEqual([
    expect.objectContaining({
      status: "pending",
      attempts: 1,
      lastError: "timed out after 30s",
    }),
  ]);
});

test("each failed attempt logs one line naming the webhook, event, attempt and status", async () => {
  const webhookId = await subscribe(["run.finished"]);
  server.use(http.post(subscriberUrl, () => HttpResponse.error()));
  const { runId, token } = runningRun();
  await postEvent(token, {
    runId,
    type: "run.finished",
    payload: { summary: "ok", usage },
  });
  await dispatcher.drain();
  subscriber([500]);
  advance(3_600_000);
  await dispatcher.drain();
  const eventId = `evt_${deliveries()[0]?.eventId}`;
  expect(logs).toEqual([
    expect.stringMatching(
      new RegExp(`^webhook ${webhookId} ${eventId}: attempt 1/30 failed: \\S`),
    ),
    `webhook ${webhookId} ${eventId}: attempt 2/30 failed: status 500`,
  ]);
});

test("after 30 failed attempts the delivery is failed and never tried again", async () => {
  await subscribe(["run.finished"]);
  const received = subscriber(Array(31).fill(503));
  const { runId, token } = runningRun();
  await postEvent(token, {
    runId,
    type: "run.finished",
    payload: { summary: "ok", usage },
  });
  for (let i = 0; i < 31; i++) {
    await dispatcher.drain();
    advance(3_600_000);
  }
  expect(received).toHaveLength(30);
  expect(deliveries()).toEqual([
    expect.objectContaining({
      status: "failed",
      attempts: 30,
      lastStatus: 503,
    }),
  ]);
  expect(logs).toHaveLength(30);
  expect(logs.at(-1)).toMatch(
    /^warn: webhook whk_\w+ evt_\d+: attempt 30\/30 failed: status 503; giving up$/,
  );
});

/** A subscriber answering every POST with a 429, carrying `retryAfter` when given. */
function rateLimited(retryAfter?: string, url = subscriberUrl) {
  const received: string[] = [];
  server.use(
    http.post(url, async ({ request }) => {
      received.push(await request.text());
      return new HttpResponse(null, {
        status: 429,
        headers: retryAfter === undefined ? {} : { "Retry-After": retryAfter },
      });
    }),
  );
  return received;
}

const finishRun = async () => {
  const { runId, token } = runningRun();
  await postEvent(token, {
    runId,
    type: "run.finished",
    payload: { summary: "ok", usage },
  });
  await dispatcher.drain();
};

test.each([
  ["delta-seconds", () => "120", () => 120_000],
  [
    "an HTTP-date",
    () => new Date(clock.getTime() + 300_000).toUTCString(),
    () =>
      Date.parse(new Date(clock.getTime() + 300_000).toUTCString()) -
      clock.getTime(),
  ],
  ["a value past the 1 h cap", () => "86400", () => 3_600_000],
  ["a date in the past", () => new Date(0).toUTCString(), () => 5_000],
  ["zero", () => "0", () => 5_000],
  ["an unparseable value", () => "soon", () => 10_000],
])(
  "a 429 with Retry-After as %s sets the next attempt from it",
  async (_, header, delayMs) => {
    await subscribe(["run.finished"]);
    rateLimited(header());
    await finishRun();
    expect(deliveries()).toEqual([
      expect.objectContaining({
        status: "pending",
        attempts: 1,
        lastStatus: 429,
        nextAttemptAt: new Date(clock.getTime() + delayMs()).toISOString(),
      }),
    ]);
  },
);

test("a 429 without Retry-After backs off as any failed attempt does", async () => {
  await subscribe(["run.finished"]);
  rateLimited();
  await finishRun();
  expect(deliveries()).toEqual([
    expect.objectContaining({
      attempts: 1,
      lastStatus: 429,
      nextAttemptAt: new Date(clock.getTime() + 10_000).toISOString(),
    }),
  ]);
});

test("a 429 holds the webhook's other pending deliveries, without spending their attempts, while another webhook's are still sent", async () => {
  const limited = await subscribe(["claude.PostToolUse"]);
  const other = await subscribe(
    ["claude.PostToolUse"],
    "https://b.example.com/h",
  );
  await dispatcher.stop();
  const { runId, token } = runningRun();
  for (const toolUseId of ["tu_1", "tu_2"]) {
    const payload = { toolName: "Bash", toolUseId, input: "{}", output: "" };
    await postEvent(token, { runId, type: "claude.PostToolUse", payload });
  }
  // the second of the limited webhook's deliveries comes due after the 429 lands, before it expires
  const [, held] = deliveries().filter((d) => d.webhookId === limited);
  db.update(webhookDeliveries)
    .set({ nextAttemptAt: new Date(clock.getTime() + 30_000).toISOString() })
    .where(eq(webhookDeliveries.id, held?.id ?? -1))
    .run();
  const a = rateLimited("120");
  const b = subscriber([200, 200], "https://b.example.com/h");
  dispatcher = createDispatcher({
    db,
    signingKey: config.webhookSigningKey,
    secretEncryptionKey: config.secretEncryptionKey,
    log: () => {},
    now: () => clock,
    random: () => 0.5,
  });
  await dispatcher.drain();
  expect([a.length, b.length]).toEqual([1, 2]);
  const retryAt = new Date(clock.getTime() + 120_000).toISOString();
  expect(
    deliveries().map((d) => [
      d.webhookId,
      d.status,
      d.attempts,
      d.nextAttemptAt,
    ]),
  ).toEqual([
    [limited, "pending", 1, retryAt],
    [other, "delivered", 1, expect.any(String)],
    [limited, "pending", 0, retryAt],
    [other, "delivered", 1, expect.any(String)],
  ]);
  advance(60_000);
  await dispatcher.drain();
  expect(a).toHaveLength(1);
});

test("pending deliveries left by a previous process are sent once a dispatcher starts", async () => {
  await subscribe(["run.finished"]);
  const received = subscriber([200]);
  const { runId, token } = runningRun();
  await dispatcher.stop();
  await postEvent(token, {
    runId,
    type: "run.finished",
    payload: { summary: "ok", usage },
  });
  expect(received).toHaveLength(0);

  dispatcher = createDispatcher({
    db,
    signingKey: config.webhookSigningKey,
    secretEncryptionKey: config.secretEncryptionKey,
    log: () => {},
    now: () => clock,
  });
  dispatcher.start();
  await dispatcher.drain();
  expect(received).toHaveLength(1);
  expect(deliveries()[0]?.status).toBe("delivered");
});

test("stopping a run delivers its run.stopped event to a subscriber", async () => {
  await subscribe(["run.stopped"]);
  const received = subscriber([200]);
  const { runId } = runningRun();
  const res = await app.request("/v1/agents/agt_test/stop", {
    method: "POST",
    headers: auth,
  });
  expect(res.status).toBe(200);
  // no drain: the stop itself wakes the dispatcher
  await expect.poll(() => received.length).toBe(1);
  expect(JSON.parse(received[0]?.body ?? "")).toMatchObject({
    runId,
    type: "run.stopped",
  });
});

test("a run the sweep times out delivers its run.failed event to a subscriber", async () => {
  await subscribe(["run.failed"]);
  const received = subscriber([200]);
  const { runId } = runningRun();
  expect(failStaleRuns(db, 0, Date.now() + 1000)).toEqual([runId]);
  await dispatcher.drain();
  expect(received.map((r) => JSON.parse(r.body))).toEqual([
    expect.objectContaining({
      runId,
      type: "run.failed",
      payload: { error: "runner_timeout" },
    }),
  ]);
});

const secret = `whsec_${Buffer.from("0123456789abcdef0123456789abcdef").toString("base64")}`;

/** A Standard Webhooks receiver's check, written from the spec with WebCrypto rather than the sender's code. */
async function verifyStandard(
  headers: Headers,
  body: string,
  nowSeconds: number,
): Promise<boolean> {
  const id = headers.get("webhook-id");
  const timestamp = headers.get("webhook-timestamp");
  const signatures = headers.get("webhook-signature");
  if (!id || !timestamp || !signatures) return false;
  if (!/^\d+$/.test(timestamp)) return false;
  if (Math.abs(nowSeconds - Number(timestamp)) > 300) return false;
  const key = await crypto.subtle.importKey(
    "raw",
    Buffer.from(secret.slice("whsec_".length), "base64"),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const expected = Buffer.from(
    await crypto.subtle.sign(
      "HMAC",
      key,
      new TextEncoder().encode(`${id}.${timestamp}.${body}`),
    ),
  ).toString("base64");
  return signatures.split(" ").some((s) => s === `v1,${expected}`);
}

const finish = (token: string, runId: RunId, summary = "done") =>
  postEvent(token, {
    runId,
    type: "run.finished",
    payload: { summary, usage },
  });

test("a standard delivery carries the Standard Webhooks headers and body, verifies, and keeps its id across retries", async () => {
  await subscribe(["run.finished"], subscriberUrl, {
    format: "standard",
    secret,
  });
  const received: Received[] = [];
  const statuses = [500, 200];
  const sentAt: number[] = [];
  server.use(
    http.post(subscriberUrl, async ({ request }) => {
      sentAt.push(Math.floor(clock.getTime() / 1000));
      received.push({ headers: request.headers, body: await request.text() });
      return new HttpResponse(null, { status: statuses.shift() ?? 599 });
    }),
  );
  const { agentId, envId, runId, token } = runningRun();
  const posted = await finish(token, runId);
  const { id: eventId } = (await posted.json()) as { id: number };

  await dispatcher.drain();
  advance(10_000);
  await dispatcher.drain();

  expect(received).toHaveLength(2);
  for (const [i, { headers, body }] of received.entries()) {
    expect(headers.get("content-type")).toBe("application/json");
    expect(headers.get("webhook-id")).toBe(`evt_${eventId}`);
    expect(headers.get("webhook-timestamp")).toBe(String(sentAt[i]));
    expect(headers.get("webhook-signature")).toMatch(/^v1,[A-Za-z0-9+/]+=*$/);
    expect(headers.has("sky-signature")).toBe(false);
    expect(await verifyStandard(headers, body, sentAt[i] ?? 0)).toBe(true);
    expect(await verifyStandard(headers, `${body} `, sentAt[i] ?? 0)).toBe(
      false,
    );
    const parsed = JSON.parse(body);
    expect(Object.keys(parsed)).toEqual(["type", "timestamp", "data"]);
    expect(parsed).toEqual({
      type: "run.finished",
      timestamp: parsed.data.ts,
      data: {
        id: `evt_${eventId}`,
        agentId,
        environmentId: envId,
        runId,
        ts: expect.stringMatching(/Z$/),
        type: "run.finished",
        payload: { summary: "done", usage },
      },
    });
  }
  // a retry is a new attempt: the timestamp and so the signature move, the id and the body don't
  expect(sentAt[1]).toBeGreaterThan(sentAt[0] ?? 0);
  expect(received[1]?.body).toBe(received[0]?.body);
  expect(received[1]?.headers.get("webhook-signature")).not.toBe(
    received[0]?.headers.get("webhook-signature"),
  );
});

/** Every stored value of the tables a webhook secret could leak into, as bytes: blobs as they are, text as UTF-8. */
function storedBytes(): Buffer[] {
  const out: Buffer[] = [];
  for (const table of ["webhooks", "events", "webhook_deliveries"]) {
    const rows = db.$client.prepare(`select * from ${table}`).all();
    for (const row of rows as Record<string, unknown>[]) {
      for (const value of Object.values(row)) {
        if (Buffer.isBuffer(value)) out.push(value);
        else if (typeof value === "string") out.push(Buffer.from(value));
      }
    }
  }
  return out;
}

function expectNoneStored(...needles: (string | Buffer)[]) {
  const stored = storedBytes();
  // the sweep reads the rows it claims to: planting what is stored makes it throw
  expect(() => expectNoneStoredIn(stored, [subscriberUrl])).toThrow();
  expect(() => expectNoneStoredIn(stored, ["run.finished"])).toThrow();
  expectNoneStoredIn(stored, needles);
}

function expectNoneStoredIn(stored: Buffer[], needles: (string | Buffer)[]) {
  for (const needle of needles) {
    const bytes = Buffer.from(needle);
    for (const value of stored) expect(value.includes(bytes)).toBe(false);
  }
}

/** The ciphertext is neither the plaintext nor carries its bytes, and is no shorter than it. */
function expectSealed(ciphertext: unknown, plaintext: string) {
  const plain = Buffer.from(plaintext);
  expect(Buffer.isBuffer(ciphertext)).toBe(true);
  const sealed = ciphertext as Buffer;
  expect(sealed.length).toBeGreaterThanOrEqual(plain.length);
  expect(sealed.includes(plain)).toBe(false);
  expect(sealed.subarray(0, plain.length).equals(plain)).toBe(false);
}

test("the secret of a standard webhook is stored sealed and never appears in a GET or a log line", async () => {
  const id = await subscribe(["run.finished"], subscriberUrl, {
    format: "standard",
    secret,
  });
  subscriber([500, 599, 599]);
  const { runId, token } = runningRun();
  await finish(token, runId);
  await dispatcher.drain();
  expect(logs.length).toBeGreaterThan(0);

  const list = await app.request("/v1/webhooks", { headers: auth });
  const one = await app.request(`/v1/webhooks/${id}`, { headers: auth });
  const listed = await list.text();
  const read = await one.text();
  for (const text of [listed, read, ...logs]) {
    expect(text).not.toContain(secret);
    expect(text).not.toContain(secret.slice("whsec_".length));
  }
  expect(JSON.parse(read)).toMatchObject({
    id,
    format: "standard",
  });
  expect(JSON.parse(read)).not.toHaveProperty("secret");
  const row = db.$client
    .prepare("select * from webhooks where id = ?")
    .get(id) as Record<string, Buffer | string | number | null>;
  expectSealed(row.secret_ciphertext, secret);
  expectNoneStored(
    secret,
    secret.slice("whsec_".length),
    Buffer.from(secret.slice("whsec_".length), "base64"),
  );
});

// an OpenBot secret is used as raw bytes, whsec_ prefix and all
const openbotSecret = "whsec_not+base64/but-fine";

/** The OpenBot signature header, computed with WebCrypto from the raw secret bytes and "<ts>.<id>.<body>". */
async function openbotExpected(
  secret: string,
  t: string | number,
  id: string,
  body: string,
): Promise<string> {
  const cryptoKey = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const mac = await crypto.subtle.sign(
    "HMAC",
    cryptoKey,
    new TextEncoder().encode(`${t}.${id}.${body}`),
  );
  return `sha256=${Buffer.from(mac).toString("hex")}`;
}

test("an openbot delivery matches a fixed signature vector, carries the OpenBot headers and body, and keeps its id across retries", async () => {
  const webhookId = await subscribe(["run.finished"], subscriberUrl, {
    format: "openbot",
    secret: openbotSecret,
  });
  const received: Received[] = [];
  const statuses = [500, 200];
  const sentAt: number[] = [];
  server.use(
    http.post(subscriberUrl, async ({ request }) => {
      sentAt.push(Math.floor(clock.getTime() / 1000));
      received.push({ headers: request.headers, body: await request.text() });
      return new HttpResponse(null, { status: statuses.shift() ?? 599 });
    }),
  );
  const { agentId, envId, runId, token } = runningRun();
  const posted = await finish(token, runId);
  const { id: eventId } = (await posted.json()) as { id: number };

  await dispatcher.drain();
  expect(received).toHaveLength(1);
  // the retry is not due until the backoff has passed
  await dispatcher.drain();
  expect(received).toHaveLength(1);
  advance(10_000);
  await dispatcher.drain();

  expect(received).toHaveLength(2);
  expect(deliveries().map((d) => [d.status, d.attempts])).toEqual([
    ["delivered", 2],
  ]);
  for (const [i, { headers, body }] of received.entries()) {
    const t = sentAt[i] ?? 0;
    expect(headers.get("content-type")).toBe("application/json");
    expect(headers.get("x-openbot-timestamp")).toBe(String(t));
    const deliveryId = `evt_${eventId}_${webhookId}`;
    expect(headers.get("x-openbot-delivery-id")).toBe(deliveryId);
    expect(headers.get("x-openbot-signature")).toBe(
      await openbotExpected(openbotSecret, t, deliveryId, body),
    );
    expect(headers.get("x-openbot-signature")).toMatch(/^sha256=[0-9a-f]{64}$/);
    for (const name of [
      "sky-signature",
      "sky-event-id",
      "sky-event-type",
      "webhook-id",
      "webhook-timestamp",
      "webhook-signature",
    ]) {
      expect(headers.has(name)).toBe(false);
    }
    const parsed = JSON.parse(body);
    expect(Object.keys(parsed)).toEqual(["type", "data"]);
    expect(parsed).toEqual({
      type: "run.finished",
      data: {
        id: `evt_${eventId}`,
        agentId,
        environmentId: envId,
        runId,
        ts: expect.stringMatching(/Z$/),
        type: "run.finished",
        payload: { summary: "done", usage },
      },
    });
  }
  expect(sentAt[1]).toBeGreaterThan(sentAt[0] ?? 0);
  expect(received[1]?.body).toBe(received[0]?.body);
  expect(received[1]?.headers.get("x-openbot-signature")).not.toBe(
    received[0]?.headers.get("x-openbot-signature"),
  );
});

test("one event to two openbot webhooks goes out under two delivery ids, each signed with its own webhook's secret", async () => {
  const other = "https://hooks.example.com/other";
  const otherSecret = "a-different-openbot-secret";
  const firstId = await subscribe(["run.finished"], subscriberUrl, {
    format: "openbot",
    secret: openbotSecret,
  });
  const secondId = await subscribe(["run.finished"], other, {
    format: "openbot",
    secret: otherSecret,
  });
  const first = subscriber([200]);
  const second = subscriber([200], other);
  const { runId, token } = runningRun();
  const posted = await finish(token, runId);
  const { id: eventId } = (await posted.json()) as { id: number };

  await dispatcher.drain();

  expect(first).toHaveLength(1);
  expect(second).toHaveLength(1);
  const deliveries = [
    { received: first[0], secret: openbotSecret, webhookId: firstId },
    { received: second[0], secret: otherSecret, webhookId: secondId },
  ];
  for (const { received, secret, webhookId } of deliveries) {
    const headers = received?.headers ?? new Headers();
    const body = received?.body ?? "";
    const id = headers.get("x-openbot-delivery-id") ?? "";
    expect(id).toBe(`evt_${eventId}_${webhookId}`);
    // header-safe, and no "." to split the signed "<ts>.<id>.<body>" on
    expect(id).toMatch(/^[0-9A-Za-z_]+$/);
    expect(headers.get("x-openbot-signature")).toBe(
      await openbotExpected(
        secret,
        headers.get("x-openbot-timestamp") ?? "",
        id,
        body,
      ),
    );
    // the event itself, its id included, is the same for every webhook
    expect(JSON.parse(body).data.id).toBe(`evt_${eventId}`);
  }
  expect(first[0]?.headers.get("x-openbot-delivery-id")).not.toBe(
    second[0]?.headers.get("x-openbot-delivery-id"),
  );
});

test("openbotSignature matches a hard-coded vector", () => {
  // HMAC-SHA256, key "secret", message "1700000000.evt_1.{}", computed independently with openssl
  expect(openbotSignature("secret", "evt_1", 1700000000, "{}")).toBe(
    "sha256=26d77ca6a783c304147f4d1df6c77f9055350d43a20070ae3c2fbc598bb3bec4",
  );
});

test("the secret of an openbot webhook is stored sealed and never appears in a GET or a log line", async () => {
  const id = await subscribe(["run.finished"], subscriberUrl, {
    format: "openbot",
    secret: openbotSecret,
  });
  subscriber([500, 599, 599]);
  const { runId, token } = runningRun();
  await finish(token, runId);
  await dispatcher.drain();
  expect(logs.length).toBeGreaterThan(0);

  const list = await app.request("/v1/webhooks", { headers: auth });
  const one = await app.request(`/v1/webhooks/${id}`, { headers: auth });
  const listed = await list.text();
  const read = await one.text();
  for (const text of [listed, read, ...logs]) {
    expect(text).not.toContain(openbotSecret);
  }
  expect(JSON.parse(read)).toMatchObject({ id, format: "openbot" });
  expect(JSON.parse(read)).not.toHaveProperty("secret");
  const row = db.$client
    .prepare("select * from webhooks where id = ?")
    .get(id) as Record<string, Buffer | string | number | null>;
  expectSealed(row.secret_ciphertext, openbotSecret);
  expectNoneStored(openbotSecret);
});

const nonAsciiSecret = "whsec_pässwörd-秘密-🔑";

test("an openbot secret of multi-byte characters signs as its UTF-8 bytes", async () => {
  const webhookId = await subscribe(["run.finished"], subscriberUrl, {
    format: "openbot",
    secret: nonAsciiSecret,
  });
  const received = subscriber([200]);
  const { runId, token } = runningRun();
  const posted = await finish(token, runId);
  const { id: eventId } = (await posted.json()) as { id: number };
  await dispatcher.drain();

  const [only] = received;
  const id = `evt_${eventId}_${webhookId}`;
  expect(only?.headers.get("x-openbot-delivery-id")).toBe(id);
  expect(only?.headers.get("x-openbot-signature")).toBe(
    await openbotExpected(
      nonAsciiSecret,
      only?.headers.get("x-openbot-timestamp") ?? "",
      id,
      only?.body ?? "",
    ),
  );
  expect(deliveries().map((d) => d.status)).toEqual(["delivered"]);
});

const sealedFormats = [
  { format: "openbot", plain: openbotSecret },
  { format: "standard", plain: secret },
] as const;
const sendFailures = [
  "corrupted ciphertext",
  "wrong encryption key",
  "network error",
] as const;

test.each(
  sealedFormats.flatMap((f) =>
    sendFailures.map((failure) => ({ ...f, failure })),
  ),
)(
  "a $format webhook's secret stays out of the logs and last_error on a $failure",
  async ({ format, plain, failure }) => {
    const id = await subscribe(["run.finished"], subscriberUrl, {
      format,
      secret: plain,
    });
    const received = subscriber([200]);
    if (failure === "network error") {
      server.use(http.post(subscriberUrl, () => HttpResponse.error()));
    }
    if (failure === "corrupted ciphertext") {
      const { c } = db.$client
        .prepare("select secret_ciphertext as c from webhooks where id = ?")
        .get(id) as { c: Buffer };
      const flipped = Buffer.from(c);
      flipped[0] = (flipped[0] ?? 0) ^ 0xff;
      db.$client
        .prepare("update webhooks set secret_ciphertext = ? where id = ?")
        .run(flipped, id);
    }
    if (failure === "wrong encryption key") {
      await dispatcher.stop();
      dispatcher = createDispatcher({
        db,
        signingKey: config.webhookSigningKey,
        secretEncryptionKey: Buffer.from(
          config.secretEncryptionKey.map((b) => b ^ 0xff),
        ),
        log: (line) => logs.push(line),
        now: () => clock,
        random: () => 0.5,
      });
    }
    const { runId, token } = runningRun();
    await finish(token, runId);
    await dispatcher.drain();

    // the failing path ran: one failed attempt, nothing sent
    expect(received).toHaveLength(0);
    const [only] = deliveries();
    expect(only).toMatchObject({
      status: "pending",
      attempts: 1,
      lastStatus: null,
      lastError:
        failure === "network error"
          ? expect.any(String)
          : "Error: cannot open the webhook's secret",
    });
    expect(logs).toHaveLength(1);
    expect(logs[0]).toContain("attempt 1/30 failed");
    for (const text of [...logs, only?.lastError ?? ""]) {
      expect(text).not.toContain(plain);
      expect(text).not.toContain(plain.slice("whsec_".length));
    }
    expectNoneStored(plain, plain.slice("whsec_".length));
  },
);

test("an openbot webhook with environmentIds receives only events of agents in those environments", async () => {
  const a = runningRun("a");
  const b = runningRun("b");
  await subscribe(["run.finished"], subscriberUrl, {
    format: "openbot",
    secret: openbotSecret,
    environmentIds: [a.envId],
  });
  const received = subscriber([200, 200]);

  await finish(b.token, b.runId, "from b");
  await dispatcher.drain();
  expect(received).toHaveLength(0);

  await finish(a.token, a.runId, "from a");
  await dispatcher.drain();
  expect(received.map((r) => JSON.parse(r.body).data.environmentId)).toEqual([
    a.envId,
  ]);
});

test("a webhook with environmentIds receives only events of agents in those environments", async () => {
  const a = runningRun("a");
  const b = runningRun("b");
  await subscribe(["run.finished"], subscriberUrl, {
    environmentIds: [a.envId],
  });
  const everything = "https://hooks.example.com/all";
  await subscribe(["run.finished"], everything);
  const filtered = subscriber([200, 200]);
  const unfiltered = subscriber([200, 200], everything);

  await finish(b.token, b.runId, "from b");
  await dispatcher.drain();
  expect(filtered).toHaveLength(0);
  expect(unfiltered).toHaveLength(1);

  await finish(a.token, a.runId, "from a");
  await dispatcher.drain();
  expect(filtered.map((r) => JSON.parse(r.body).environmentId)).toEqual([
    a.envId,
  ]);
  expect(unfiltered).toHaveLength(2);
  expect(deliveries()).toHaveLength(3);
});

test("a sky delivery keeps its headers, signature and body shape", async () => {
  await subscribe(["run.finished"]);
  const received = subscriber([200]);
  const { agentId, envId, runId, token } = runningRun();
  const posted = await finish(token, runId);
  const { id: eventId } = (await posted.json()) as { id: number };
  await dispatcher.drain();

  const [only] = received;
  const stored = db.$client
    .prepare("select ts from events where id = ?")
    .get(eventId) as { ts: string };
  // the exact bytes: key order is part of what a receiver signs over
  const body = `{"id":"evt_${eventId}","agentId":"${agentId}","environmentId":"${envId}","runId":"${runId}","ts":"${stored.ts}","type":"run.finished","payload":{"summary":"done","usage":{"inputTokens":1,"outputTokens":1,"costUsd":0,"turns":1,"durationMs":1}}}`;
  expect(only?.body).toBe(body);
  const t = Math.floor(clock.getTime() / 1000);
  expect(only?.headers.get("content-type")).toBe("application/json");
  expect(only?.headers.get("sky-event-id")).toBe(`evt_${eventId}`);
  expect(only?.headers.get("sky-event-type")).toBe("run.finished");
  expect(only?.headers.get("sky-signature")).toBe(
    signatureHeader(key, body, t),
  );
  for (const name of ["webhook-id", "webhook-timestamp", "webhook-signature"]) {
    expect(only?.headers.has(name)).toBe(false);
  }
});

test.each([
  ["sky", {}],
  ["standard", { secret }],
  ["openbot", { secret: openbotSecret }],
] as const)(
  "a run.withdrawn event is delivered in the %s format with its request and reason",
  async (format, extra) => {
    await subscribe(["run.withdrawn"], subscriberUrl, { format, ...extra });
    const received = subscriber([200]);
    const { agentId, envId, runId, token } = runningRun();
    const requestId = "req_withdrawn1";
    await postEvent(token, {
      runId,
      type: "run.waiting",
      payload: { request: { kind: "question", requestId, prompt: "which?" } },
    });
    const posted = await postEvent(token, {
      runId,
      type: "run.withdrawn",
      payload: { requestId, reason: "hook_cancelled" },
    });
    expect(posted.status).toBe(201);
    const { id: eventId } = (await posted.json()) as { id: number };

    await dispatcher.drain();
    // run.waiting isn't subscribed, so the withdrawal is the one delivery
    expect(received).toHaveLength(1);
    const stored = db.$client
      .prepare("select ts from events where id = ?")
      .get(eventId) as { ts: string };
    const event = {
      id: `evt_${eventId}`,
      agentId,
      environmentId: envId,
      runId,
      ts: stored.ts,
      type: "run.withdrawn",
      payload: { requestId, reason: "hook_cancelled" },
    };
    expect(JSON.parse(received[0]?.body ?? "")).toEqual(
      format === "sky"
        ? event
        : format === "standard"
          ? { type: "run.withdrawn", timestamp: stored.ts, data: event }
          : { type: "run.withdrawn", data: event },
    );
    expect(deliveries().map((d) => d.status)).toEqual(["delivered"]);
  },
);

type Summary = {
  id: string;
  lastAttempt?: {
    at: string;
    status: number | null;
    error: string | null;
    attempt: number;
  };
  failedStreak?: number;
  failing?: true;
};

async function summaryOf(webhookId: string, token = config.apiKey) {
  const res = await app.request(`/v1/webhooks/${webhookId}`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  expect(res.status).toBe(200);
  return (await res.json()) as Summary;
}

/** An event a run can post any number of times, unlike its finish. */
const chatter = (runId: RunId, token: string) =>
  postEvent(token, {
    runId,
    type: "claude.Message",
    payload: { text: "working" },
  });

const finished = (runId: RunId, token: string) =>
  postEvent(token, {
    runId,
    type: "run.finished",
    payload: { summary: "ok", usage },
  });

test("a webhook shows no results until it has a delivery, then its last attempt and no streak", async () => {
  const id = await subscribe(["run.finished"]);
  const listed = await app.request("/v1/webhooks", { headers: auth });
  const { data } = (await listed.json()) as { data: Summary[] };
  expect(data).toHaveLength(1);
  expect(data[0]).not.toHaveProperty("lastAttempt");
  expect(data[0]).not.toHaveProperty("failedStreak");
  expect(data[0]).not.toHaveProperty("failing");
  expect(await summaryOf(id)).not.toHaveProperty("lastAttempt");

  subscriber([200]);
  const { runId, token } = runningRun();
  await finished(runId, token);
  await dispatcher.drain();
  expect(await summaryOf(id)).toMatchObject({
    lastAttempt: {
      at: clock.toISOString(),
      status: 200,
      error: null,
      attempt: 1,
    },
    failedStreak: 0,
  });
  expect(await summaryOf(id)).not.toHaveProperty("failing");
});

test("the streak counts deliveries failed or retrying since the last delivered one", async () => {
  const id = await subscribe(["claude.Message"]);
  const { runId, token } = runningRun();
  // delivered first, then two events whose first attempt fails and are still retrying
  subscriber([200]);
  await chatter(runId, token);
  await dispatcher.drain();
  advance(1_000);
  subscriber([500, 500]);
  await chatter(runId, token);
  await chatter(runId, token);
  await dispatcher.drain();
  expect(deliveries().map((d) => d.status)).toEqual([
    "delivered",
    "pending",
    "pending",
  ]);
  const summary = await summaryOf(id);
  expect(summary.failedStreak).toBe(2);
  expect(summary.lastAttempt).toMatchObject({
    at: clock.toISOString(),
    status: 500,
    attempt: 1,
  });
  expect(summary).not.toHaveProperty("failing");
  // a later delivered one resets it
  advance(1_000);
  subscriber([200]);
  await chatter(runId, token);
  await dispatcher.drain();
  expect((await summaryOf(id)).failedStreak).toBe(0);
});

test("the webhook list gives each webhook the results of its own deliveries only", async () => {
  const flaky = await subscribe(
    ["claude.Message"],
    "https://flaky.example.com/h",
  );
  const steady = await subscribe(
    ["claude.Message"],
    "https://steady.example.com/h",
  );
  server.use(
    http.post(
      "https://flaky.example.com/h",
      () => new HttpResponse(null, { status: 500 }),
    ),
    http.post(
      "https://steady.example.com/h",
      () => new HttpResponse(null, { status: 200 }),
    ),
  );
  const { runId, token } = runningRun();
  const listed = async () => {
    const res = await app.request("/v1/webhooks", { headers: auth });
    const { data } = (await res.json()) as { data: Summary[] };
    return new Map(data.map((w) => [w.id, w]));
  };

  // steady delivers at T0 and flaky fails then; flaky retries 10 s later, after steady's last attempt
  await chatter(runId, token);
  await chatter(runId, token);
  await dispatcher.drain();
  const deliveredAt = clock.toISOString();
  advance(10_000);
  await dispatcher.drain();
  const retriedAt = clock.toISOString();

  let rows = await listed();
  expect(rows.get(steady)).toMatchObject({
    lastAttempt: { at: deliveredAt, status: 200, error: null, attempt: 1 },
    failedStreak: 0,
  });
  expect(rows.get(steady)).not.toHaveProperty("failing");
  expect(rows.get(flaky)).toMatchObject({
    lastAttempt: { at: retriedAt, status: 500, error: null, attempt: 2 },
    failedStreak: 2,
  });
  expect(rows.get(flaky)).not.toHaveProperty("failing");

  await giveUp();
  rows = await listed();
  expect(rows.get(flaky)).toMatchObject({
    lastAttempt: { status: 500, attempt: 30 },
    failedStreak: 2,
    failing: true,
  });
  expect(rows.get(steady)).toMatchObject({
    lastAttempt: { at: deliveredAt, status: 200, attempt: 1 },
    failedStreak: 0,
  });
  expect(rows.get(steady)).not.toHaveProperty("failing");
});

test("an attempt with no response shows its error kind, not a status", async () => {
  const id = await subscribe(["run.finished"]);
  server.use(http.post(subscriberUrl, () => HttpResponse.error()));
  const { runId, token } = runningRun();
  await finished(runId, token);
  await dispatcher.drain();
  expect((await summaryOf(id)).lastAttempt?.status).toBeNull();

  // the stored text is the raw, unredacted error; the summary carries its kind and nothing of it
  const raw = "TypeError: fetch failed: connect ECONNREFUSED 10.0.0.1:443";
  db.update(webhookDeliveries).set({ lastError: raw }).run();
  const res = await app.request(`/v1/webhooks/${id}`, { headers: auth });
  const text = await res.text();
  expect((JSON.parse(text) as Summary).lastAttempt).toEqual({
    at: clock.toISOString(),
    status: null,
    error: "connection_refused",
    attempt: 1,
  });
  expect(text).not.toContain("fetch failed");
  expect(text).not.toContain("10.0.0.1");
});

test.each([
  ["timed out after 30s", "timeout"],
  [
    "TypeError: fetch failed: connect ECONNREFUSED 10.0.0.1:443",
    "connection_refused",
  ],
  ["TypeError: fetch failed: getaddrinfo ENOTFOUND hooks.example.com", "dns"],
  ["TypeError: fetch failed: read ECONNRESET", "connection_reset"],
  ["TypeError: fetch failed: certificate has expired", "tls"],
  ["blocked_address", "blocked_address"],
  ["url_not_allowed", "url_not_allowed"],
  ["TypeError: fetch failed", "other"],
  // a drop that kept no error has no kind; one that kept one has that error's
  ["stale: event older than 6h, not sent", null],
  [
    "stale: event older than 6h, not sent; last: timed out after 30s",
    "timeout",
  ],
  // a kept error holding its own "; last: ": the first separator wins, so it reads as a timeout
  [
    "stale: request req_1 is closed, not sent; last: timed out after 30s; last: connect ECONNREFUSED",
    "timeout",
  ],
])("the error %j is kind %s", (text, kind) => {
  expect(errorKind(text)).toBe(kind);
  expect(errorKind(null)).toBeNull();
});

test("a refused delivery fails at once, shows its kind, flags the webhook and warns the run once", async () => {
  await failedBlocked(() => {}, "https://10.0.0.5/hook");
  const id = db.$client
    .prepare("select id from webhooks")
    .pluck()
    .get() as string;
  const summary = await summaryOf(id);
  expect(summary.failing).toBe(true);
  expect(summary.failedStreak).toBe(1);
  expect(summary.lastAttempt).toMatchObject({
    status: null,
    error: "blocked_address",
    attempt: 1,
  });
  const page = (await (await getDeliveries(id)).json()) as Page;
  expect(page.data[0]).toMatchObject({
    lastError: "blocked_address",
    lastErrorKind: "blocked_address",
  });
  const runId = db.$client
    .prepare("select id from runs")
    .pluck()
    .get() as RunId;
  const [message, ...more] = warnings(runId);
  expect(more).toEqual([]);
  expect(message).toContain(id);
  expect(message).toContain("after 1 attempt;");
  expect(message).toContain("blocked_address");
  expect(message).not.toContain("10.0.0.5");
});

const webhookIdOf = () =>
  db.$client.prepare("select id from webhooks").pluck().get() as string;

test.each([
  [
    "a non-default port",
    "https://hooks.example.com:4280/hook",
    "url_not_allowed",
  ],
  ["a literal private IP", "https://10.0.0.5/hook", "blocked_address"],
])(
  "a delivery refused for %s shows its kind in the webhook list and apart from its text in the deliveries",
  async (_, url, kind) => {
    await failedBlocked(() => {}, url);
    const id = webhookIdOf();

    const listed = await app.request("/v1/webhooks", { headers: auth });
    const { data: hooks } = (await listed.json()) as { data: Summary[] };
    expect(hooks.find((w) => w.id === id)?.lastAttempt).toMatchObject({
      status: null,
      error: kind,
    });

    // a refused row's text is its kind, so a second row whose text differs from its kind is what
    // tells `lastError` and `lastErrorKind` apart
    seedDeliveries(id, 1);
    db.update(webhookDeliveries)
      .set({
        status: "failed",
        attempts: 1,
        lastError: "TypeError: fetch failed: read ECONNRESET",
      })
      .where(isNull(webhookDeliveries.lastError))
      .run();
    const { data } = (await (await getDeliveries(id)).json()) as Page;
    expect(data).toHaveLength(2);
    expect(data).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ lastError: kind, lastErrorKind: kind }),
        expect.objectContaining({
          lastError: "TypeError: fetch failed: read ECONNRESET",
          lastErrorKind: "connection_reset",
        }),
      ]),
    );
  },
);

test("a refused delivery warns once an hour for its event type, flag or no flag, and counts the give-ups held back", async () => {
  const refusedUrl = "https://10.0.0.5/hook";
  await failedBlocked(() => {}, refusedUrl);
  const id = webhookIdOf();
  const first = db.$client
    .prepare("select id from runs")
    .pluck()
    .get() as RunId;
  expect(warnings(first)).toHaveLength(1);
  expect(warnings(first)[0]).toContain("after 1 attempt;");

  // a second refusal inside the hour, while the webhook is still failing, is held back
  const second = runningRun("second");
  await finished(second.runId, second.token);
  await dispatcher.drain();
  expect(deliveries().map((d) => d.status)).toEqual(["failed", "failed"]);
  expect((await summaryOf(id)).failing).toBe(true);
  expect(warnings(second.runId)).toEqual([]);

  // fixed, a delivered attempt clears the flag
  db.$client.prepare("update webhooks set url = ?").run(subscriberUrl);
  advance(1_000);
  subscriber([200]);
  seedDeliveries(id, 1);
  await dispatcher.drain();
  expect(await summaryOf(id)).not.toHaveProperty("failing");

  // refused again inside the hour: the flag is set again, the warning still held back
  db.$client.prepare("update webhooks set url = ?").run(refusedUrl);
  advance(1_000);
  const third = runningRun("third");
  await finished(third.runId, third.token);
  await dispatcher.drain();
  expect((await summaryOf(id)).failing).toBe(true);
  expect(warnings(third.runId)).toEqual([]);

  // past the hour, the next one warns and counts the two held back
  advance(HOUR);
  const fourth = runningRun("fourth");
  await finished(fourth.runId, fourth.token);
  await dispatcher.drain();
  expect(warnings(fourth.runId)).toEqual([
    expect.stringMatching(
      /\(run\.finished\) after 1 attempt; last result: blocked_address; 2 more of this type were given up since the last warning$/,
    ),
  ]);
  expect(warnings(second.runId)).toEqual([]);
});

/** Fails one event's delivery through all 30 attempts. */
async function giveUp() {
  await uncapAge();
  for (let i = 0; i < 30; i++) {
    await dispatcher.drain();
    advance(3_600_000);
  }
}

const warnings = (runId: RunId) =>
  db.$client
    .prepare(
      "select payload from events where run_id = ? and type = 'runner.warning' order by id",
    )
    .all(runId)
    .map((r) => JSON.parse((r as { payload: string }).payload).message);

test("the 30th failed attempt flags the webhook and warns the run; a delivered one clears the flag", async () => {
  const id = await subscribe(["run.finished"]);
  subscriber(Array(30).fill(401));
  const { runId, token } = runningRun();
  await finished(runId, token);
  for (let i = 0; i < 29; i++) {
    await dispatcher.drain();
    advance(3_600_000);
  }
  expect(await summaryOf(id)).not.toHaveProperty("failing");
  expect(warnings(runId)).toEqual([]);

  await dispatcher.drain();
  const failing = await summaryOf(id);
  expect(failing.failing).toBe(true);
  expect(failing.failedStreak).toBe(1);
  expect(failing.lastAttempt).toMatchObject({ status: 401, attempt: 30 });
  const [message, ...more] = warnings(runId);
  expect(more).toEqual([]);
  expect(message).toContain(id);
  expect(message).toContain("status 401");
  expect(message).not.toContain(subscriberUrl);
  expect(message).not.toContain("hooks.example.com");

  advance(1_000);
  subscriber([200]);
  seedDeliveries(id, 1);
  await dispatcher.drain();
  const cleared = await summaryOf(id);
  expect(cleared).not.toHaveProperty("failing");
  expect(cleared.failedStreak).toBe(0);
});

test("a give-up on a runner.warning delivery flags a webhook that wasn't failing but posts no warning about it", async () => {
  // subscribed to warnings only, so no earlier give-up can have set the flag
  const id = await subscribe(["runner.warning"]);
  server.use(
    http.post(subscriberUrl, () => new HttpResponse(null, { status: 503 })),
  );
  const { runId, token } = runningRun();
  await postEvent(token, {
    runId,
    type: "runner.warning",
    payload: { message: "disk low" },
  });
  await dispatcher.drain();
  expect(await summaryOf(id)).not.toHaveProperty("failing");

  await giveUp();
  expect(deliveries().map((d) => d.status)).toEqual(["failed"]);
  expect((await summaryOf(id)).failing).toBe(true);
  // only the warning the run posted itself
  expect(warnings(runId)).toEqual(["disk low"]);
});

test("a give-up with no response from the receiver warns with the error kind, not the raw error", async () => {
  await subscribe(["run.finished"]);
  server.use(http.post(subscriberUrl, () => HttpResponse.error()));
  const { runId, token } = runningRun();
  await finished(runId, token);
  await giveUp();
  const [message, ...more] = warnings(runId);
  expect(more).toEqual([]);
  expect(message).toMatch(/after 30 attempts; last result: [a-z_]+$/);
  expect(message).not.toMatch(/fetch|Failed|TypeError|status/);
});

/**
 * Fails a run.finished delivery through all 30 attempts on the dispatcher already running, so its
 * warning window carries over from earlier give-ups; run.finished is never dropped for age, so no
 * uncapped dispatcher is needed.
 */
async function exhaust() {
  for (let i = 0; i < 30; i++) {
    await dispatcher.drain();
    advance(3_600_000);
  }
}

test("a give-up of a type whose last warning is over an hour old warns again, while the webhook stays failing", async () => {
  const id = await subscribe(["run.finished"]);
  subscriber([]);
  const first = runningRun("first");
  await finished(first.runId, first.token);
  await exhaust();
  const second = runningRun("second");
  await finished(second.runId, second.token);
  await exhaust();
  expect(deliveries().map((d) => d.status)).toEqual(["failed", "failed"]);
  expect(warnings(first.runId)).toHaveLength(1);
  // 30 hourly attempts later: a new window, and nothing held back in the last
  expect(warnings(second.runId)).toEqual([
    expect.not.stringContaining("more of this type"),
  ]);
  expect((await summaryOf(id)).failing).toBe(true);
});

test("a give-up after a delivered attempt cleared the flag warns again", async () => {
  const id = await subscribe(["run.finished"]);
  subscriber([]);
  const first = runningRun("first");
  await finished(first.runId, first.token);
  await exhaust();

  advance(1_000);
  subscriber([200]);
  seedDeliveries(id, 1);
  await dispatcher.drain();
  expect(await summaryOf(id)).not.toHaveProperty("failing");

  subscriber([]);
  const second = runningRun("second");
  await finished(second.runId, second.token);
  await exhaust();
  expect(warnings(first.runId)).toHaveLength(1);
  expect(warnings(second.runId)).toHaveLength(1);
  expect((await summaryOf(id)).failing).toBe(true);
});

test("a webhook that never gave up isn't flagged by one that did", async () => {
  const bad = await subscribe(["run.finished"], "https://bad.example.com/h");
  const good = await subscribe(["run.finished"], "https://good.example.com/h");
  server.use(
    http.post(
      "https://bad.example.com/h",
      () => new HttpResponse(null, { status: 500 }),
    ),
    http.post(
      "https://good.example.com/h",
      () => new HttpResponse(null, { status: 200 }),
    ),
  );
  const { runId, token } = runningRun();
  await finished(runId, token);
  await giveUp();
  expect((await summaryOf(bad)).failing).toBe(true);
  expect(await summaryOf(good)).not.toHaveProperty("failing");
});

type Page = {
  data: Record<string, unknown>[];
  nextCursor?: string;
};

const getDeliveries = (webhookId: string, query = "", token = config.apiKey) =>
  app.request(`/v1/webhooks/${webhookId}/deliveries${query}`, {
    headers: { Authorization: `Bearer ${token}` },
  });

/** `n` deliveries of one webhook, each on its own run.finished event, oldest first. */
let seeded = 0;
function seedDeliveries(
  webhookId: string,
  n: number,
  eventType = "run.finished",
) {
  const { runId } = runningRun(`seed${seeded++}`);
  for (let i = 0; i < n; i++) {
    const event = db.$client
      .prepare(
        "insert into events (run_id, ts, type, payload) values (?, ?, ?, '{}') returning id",
      )
      .get(runId, new Date().toISOString(), eventType) as { id: number };
    db.insert(webhookDeliveries)
      .values({
        webhookId: webhookId as WebhookId,
        eventId: event.id,
        status: "pending",
        nextAttemptAt: new Date().toISOString(),
      })
      .run();
  }
  return runId;
}

test("deliveries come newest first, 20 by default, and a cursor pages on", async () => {
  const id = await subscribe(["run.finished"]);
  seedDeliveries(id, 25);
  const ids = deliveries().map((d) => d.id);
  const first = (await (await getDeliveries(id)).json()) as Page;
  expect(first.data.map((d) => d.id)).toEqual(ids.slice(5).reverse());
  expect(first.nextCursor).toBeDefined();
  const second = (await (
    await getDeliveries(id, `?cursor=${first.nextCursor}`)
  ).json()) as Page;
  expect(second.data.map((d) => d.id)).toEqual(ids.slice(0, 5).reverse());
  expect(second).not.toHaveProperty("nextCursor");
  const small = (await (await getDeliveries(id, "?limit=3")).json()) as Page;
  expect(small.data).toHaveLength(3);
});

test("the limit is at most 100, and a bad limit or cursor is a 400", async () => {
  const id = await subscribe(["run.finished"]);
  seedDeliveries(id, 101);
  const all = (await (await getDeliveries(id, "?limit=100")).json()) as Page;
  expect(all.data).toHaveLength(100);
  expect(all.nextCursor).toBeDefined();
  for (const query of [
    "?limit=101",
    "?limit=0",
    "?limit=abc",
    "?limit=-1",
    "?cursor=abc",
    "?cursor=-1",
    "?cursor=1.5",
    "?cursor=",
    // 16 digits: past what a number holds exactly
    "?cursor=1234567890123456",
  ]) {
    const res = await getDeliveries(id, query);
    expect(res.status, query).toBe(400);
    expect(await res.json(), query).toMatchObject({
      error: { code: "invalid_query" },
    });
  }
});

test("a page that ends exactly at the limit has no cursor to a next page", async () => {
  const id = await subscribe(["run.finished"]);
  seedDeliveries(id, 20);
  const whole = (await (await getDeliveries(id)).json()) as Page;
  expect(whole.data).toHaveLength(20);
  expect(whole).not.toHaveProperty("nextCursor");

  const first = (await (await getDeliveries(id, "?limit=10")).json()) as Page;
  expect(first.data).toHaveLength(10);
  const second = (await (
    await getDeliveries(id, `?limit=10&cursor=${first.nextCursor}`)
  ).json()) as Page;
  expect(second.data).toHaveLength(10);
  expect(second).not.toHaveProperty("nextCursor");
});

test("a delivery shows its event, run, attempts, status, error and times, and nothing of the request", async () => {
  const secret = `whsec_${Buffer.alloc(32, 7).toString("base64")}`;
  const id = await subscribe(["run.finished"], subscriberUrl, {
    format: "standard",
    secret,
  });
  server.use(
    http.post(subscriberUrl, () => new HttpResponse(null, { status: 502 })),
  );
  const { runId, token } = runningRun();
  await finished(runId, token);
  await dispatcher.drain();
  const res = await getDeliveries(id);
  const text = await res.text();
  const { data } = JSON.parse(text) as Page;
  expect(data).toEqual([
    {
      id: expect.any(Number),
      eventType: "run.finished",
      runId,
      status: "pending",
      attempts: 1,
      lastStatus: 502,
      lastError: null,
      lastErrorKind: null,
      createdAt: expect.stringMatching(/Z$/),
      lastAttemptAt: clock.toISOString(),
      nextAttemptAt: new Date(
        clock.getTime() + retryDelayMs(1, 0.5),
      ).toISOString(),
    },
  ]);
  expect(text).not.toContain(secret);
  expect(text).not.toContain("hooks.example.com");
  expect(text).not.toMatch(/signature|payload|body|header/i);
});

test("only a pending delivery shows when it is next tried, however stale the stored time", async () => {
  const id = await subscribe(["run.finished"]);
  seedDeliveries(id, 3);
  const stale = "2030-01-01T00:00:00.000Z";
  const [done, gaveUp, retrying] = deliveries().map((d) => d.id);
  for (const [status, rowId] of [
    ["delivered", done],
    ["failed", gaveUp],
    ["pending", retrying],
  ] as const) {
    db.update(webhookDeliveries)
      .set({ status, nextAttemptAt: stale })
      .where(eq(webhookDeliveries.id, rowId ?? -1))
      .run();
  }
  const { data } = (await (await getDeliveries(id)).json()) as Page;
  expect(data.map((d) => [d.id, d.status, d.nextAttemptAt])).toEqual([
    [retrying, "pending", stale],
    [gaveUp, "failed", null],
    [done, "delivered", null],
  ]);
});

test("a delivery's last error is redacted", async () => {
  const id = await subscribe(["run.finished"]);
  seedDeliveries(id, 1);
  const planted = `ghp_${"a1B2".repeat(9)}`;
  db.update(webhookDeliveries)
    .set({
      lastError: `fetch failed: bad token ${planted} and ${config.apiKey}`,
    })
    .run();
  const text = await (await getDeliveries(id)).text();
  expect(text).not.toContain(planted);
  expect(text).not.toContain(config.apiKey);
  expect(text).toContain("[redacted]");
});

test("a last error stored with addresses shows none of them, and keeps its kind", async () => {
  const id = await subscribe(["run.finished"]);
  seedDeliveries(id, 1);
  // as stored before addresses were scrubbed on write
  db.update(webhookDeliveries)
    .set({
      status: "failed",
      attempts: 1,
      lastError:
        "TypeError: fetch failed: connect ECONNREFUSED 10.1.2.3:5432, connect ECONNREFUSED [fdaa:0:1::3]:443, connect ECONNREFUSED fdaa:0:1::2:5432, attempted addresses: db.internal:5432",
    })
    .run();
  const { data } = (await (await getDeliveries(id)).json()) as Page;
  expect(data).toEqual([
    expect.objectContaining({
      lastError:
        "TypeError: fetch failed: connect ECONNREFUSED <addr>, connect ECONNREFUSED <addr>, connect ECONNREFUSED <addr>, attempted addresses: <addr>",
      lastErrorKind: "connection_refused",
    }),
  ]);
});

async function runsKey(name: string, envId: EnvironmentId) {
  const created = await app.request("/v1/keys", {
    method: "POST",
    headers: { ...auth, "Content-Type": "application/json" },
    body: JSON.stringify({ name, role: "runs", environmentIds: [envId] }),
  });
  expect(created.status).toBe(201);
  return ((await created.json()) as { secret: string }).secret;
}

async function subscribeAs(token: string, url: string) {
  const res = await app.request("/v1/webhooks", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ url, eventTypes: ["run.finished"] }),
  });
  expect(res.status).toBe(201);
  return ((await res.json()) as { id: string }).id;
}

const deliveryIdsOf = (webhookId: string) =>
  deliveries()
    .filter((d) => d.webhookId === webhookId)
    .map((d) => d.id);

const pageIds = async (res: Response) =>
  ((await res.json()) as Page).data.map((d) => d.id);

test("a webhook's deliveries page holds its own deliveries only, whatever the cursor", async () => {
  const a = await subscribe(["run.finished"], "https://a.example.com/h");
  const b = await subscribe(["claude.Message"], "https://b.example.com/h");
  seedDeliveries(a, 2);
  seedDeliveries(b, 2, "claude.Message");
  seedDeliveries(a, 1);
  const aIds = deliveryIdsOf(a);
  const bIds = deliveryIdsOf(b);
  expect(aIds).toHaveLength(3);
  expect(bIds).toHaveLength(2);

  expect(await pageIds(await getDeliveries(a))).toEqual([...aIds].reverse());
  const bPage = (await (await getDeliveries(b)).json()) as Page;
  expect(bPage.data.map((d) => d.id)).toEqual([...bIds].reverse());
  expect(bPage.data.map((d) => d.eventType)).toEqual([
    "claude.Message",
    "claude.Message",
  ]);
  // a cursor just past the other webhook's newest delivery still pages a's own rows only
  const past = Math.max(...bIds) + 1;
  expect(await pageIds(await getDeliveries(a, `?cursor=${past}`))).toEqual(
    aIds.filter((id) => id < past).reverse(),
  );
  expect(
    await pageIds(await getDeliveries(b, `?cursor=${Math.max(...bIds)}`)),
  ).toEqual([Math.min(...bIds)]);
});

test("a runs key reads the deliveries of its own webhooks only, not another key's nor an admin's", async () => {
  const { envId } = runningRun();
  const other = runningRun("other");
  const first = await runsKey("ci", envId);
  const second = await runsKey("ci-two", other.envId);
  const mine = await subscribeAs(first, "https://mine.example.com/h");
  const theirs = await subscribeAs(second, "https://theirs.example.com/h");
  const admins = await subscribeAs(
    config.apiKey,
    "https://admins.example.com/h",
  );
  seedDeliveries(mine, 1);
  seedDeliveries(theirs, 1);
  seedDeliveries(admins, 1);

  const own = await getDeliveries(mine, "", first);
  expect(own.status).toBe(200);
  expect(await pageIds(own)).toEqual(deliveryIdsOf(mine));

  const missing = await (
    await getDeliveries("whk_0000000000000000000000", "", first)
  ).json();
  for (const [webhookId, token] of [
    [theirs, first],
    [mine, second],
    [admins, first],
  ] as const) {
    const denied = await getDeliveries(webhookId, "", token);
    expect(denied.status).toBe(404);
    expect(await denied.json()).toEqual(missing);
  }

  for (const webhookId of [mine, theirs, admins]) {
    expect(await pageIds(await getDeliveries(webhookId))).toEqual(
      deliveryIdsOf(webhookId),
    );
  }
});

const HOUR = 3_600_000;
const AGE_CAP = 6 * HOUR;

/** A run waiting on a question, with its run.waiting delivery pending and not yet tried. */
async function waitingRun(name = "test") {
  const run = runningRun(name);
  const requestId = `req_${name}waiting`;
  const posted = await postEvent(run.token, {
    runId: run.runId,
    type: "run.waiting",
    payload: { request: { kind: "question", requestId, prompt: "which?" } },
  });
  expect(posted.status).toBe(201);
  const { id: eventId } = (await posted.json()) as { id: number };
  return { ...run, requestId, eventId };
}

const tsOf = (eventId: number) =>
  Date.parse(
    (
      db.$client.prepare("select ts from events where id = ?").get(eventId) as {
        ts: string;
      }
    ).ts,
  );

const runIdOf = (name: string) => `run_${name}` as RunId;

/** Moves an event's stored timestamp, so its age no longer rests on when the test happened to post it. */
const backdate = (eventId: number, ts: Date) =>
  db.$client
    .prepare("update events set ts = ? where id = ?")
    .run(ts.toISOString(), eventId);

/** The id of `runId`'s newest event of `type`. */
const eventIdOf = (runId: RunId, type: string) =>
  (
    db.$client
      .prepare(
        "select id from events where run_id = ? and type = ? order by id desc limit 1",
      )
      .get(runId, type) as { id: number }
  ).id;

const answer = (agentId: AgentId, requestId: string) =>
  app.request(`/v1/agents/${agentId}/answers`, {
    method: "POST",
    headers: { ...auth, "Content-Type": "application/json" },
    body: JSON.stringify({ requestId, answer: "a" }),
  });

/** Puts the clock behind ingestion, so the nudge each posted event sends finds nothing due yet. */
const holdQueue = () => {
  clock = new Date(Date.now() - 60_000);
};
const releaseQueue = () => {
  clock = new Date(Date.now() + 60_000);
};

const deliveryOf = (eventId: number) =>
  deliveries().find((d) => d.eventId === eventId);

test("a pending run.waiting whose request is still open is delivered", async () => {
  await subscribe(["run.waiting"]);
  const received = subscriber([200]);
  const { eventId } = await waitingRun();
  await dispatcher.drain();
  expect(received).toHaveLength(1);
  expect(deliveryOf(eventId)).toMatchObject({
    status: "delivered",
    lastError: null,
  });
});

test.each([
  [
    "the run finished",
    (w: Awaited<ReturnType<typeof waitingRun>>) =>
      postEvent(w.token, {
        runId: w.runId,
        type: "run.finished",
        payload: { summary: "ok", usage },
      }),
  ],
  [
    "the run failed",
    (w: Awaited<ReturnType<typeof waitingRun>>) =>
      postEvent(w.token, {
        runId: w.runId,
        type: "run.failed",
        payload: { error: "boom" },
      }),
  ],
  [
    // stopping leaves the request undecided: only the run's status says it closed
    "the run was stopped",
    (w: Awaited<ReturnType<typeof waitingRun>>) =>
      app.request(`/v1/agents/${w.agentId}/stop`, {
        method: "POST",
        headers: auth,
      }),
  ],
  [
    "the request was answered",
    (w: Awaited<ReturnType<typeof waitingRun>>) =>
      app.request(`/v1/agents/${w.agentId}/answers`, {
        method: "POST",
        headers: { ...auth, "Content-Type": "application/json" },
        body: JSON.stringify({ requestId: w.requestId, answer: "a" }),
      }),
  ],
  [
    "the request was withdrawn",
    (w: Awaited<ReturnType<typeof waitingRun>>) =>
      postEvent(w.token, {
        runId: w.runId,
        type: "run.withdrawn",
        payload: { requestId: w.requestId, reason: "hook_cancelled" },
      }),
  ],
])(
  "a pending run.waiting is failed without an attempt once %s",
  async (_, close) => {
    const webhookId = await subscribe(["run.waiting"]);
    const received = subscriber([200]);
    holdQueue();
    const waiting = await waitingRun();
    expect((await close(waiting)).status).toBeLessThan(300);

    releaseQueue();
    await dispatcher.drain();
    expect(received).toEqual([]);
    expect(deliveryOf(waiting.eventId)).toMatchObject({
      status: "failed",
      attempts: 0,
      lastStatus: null,
      lastAttemptAt: null,
      lastError: `stale: request ${waiting.requestId} is closed, not sent`,
    });
    expect(logs).toEqual([
      `webhook ${webhookId} evt_${waiting.eventId}: dropped after 0/30 attempts: stale: request ${waiting.requestId} is closed, not sent`,
    ]);
    // dropped before any attempt, so its closed request says nothing about the receiver
    expect((await summaryOf(webhookId)).failing).toBeUndefined();
    advance(HOUR);
    await dispatcher.drain();
    expect(received).toEqual([]);
  },
);

test("the withdrawal of a request is still delivered after its run.waiting is dropped", async () => {
  await subscribe(["run.waiting", "run.withdrawn"]);
  const received = subscriber([200]);
  holdQueue();
  const waiting = await waitingRun();
  await postEvent(waiting.token, {
    runId: waiting.runId,
    type: "run.withdrawn",
    payload: { requestId: waiting.requestId, reason: "hook_cancelled" },
  });
  releaseQueue();
  await dispatcher.drain();
  expect(received.map((r) => JSON.parse(r.body).type)).toEqual([
    "run.withdrawn",
  ]);
  expect(
    deliveries()
      .sort((a, b) => a.eventId - b.eventId)
      .map((d) => d.status),
  ).toEqual(["failed", "delivered"]);
});

/** Posts one event of `type`, which the age cap applies to, on a run of its own; its event id. */
async function postCapped(
  type: "claude.Message" | "run.waiting",
  name: string,
) {
  if (type === "run.waiting") return (await waitingRun(name)).eventId;
  const run = runningRun(name);
  await chatter(run.runId, run.token);
  return eventIdOf(run.runId, type);
}

test.each([
  "claude.Message",
  // an open request ages out too: the age cap is checked before the request
  "run.waiting",
] as const)(
  "a pending %s past the age cap is failed without an attempt, and one just inside it is delivered",
  async (type) => {
    const webhookId = await subscribe([type]);
    const received = subscriber([200]);
    const post = (name: string) => postCapped(type, name);
    holdQueue();
    const old = await post("old");
    const fresh = await post("fresh");
    releaseQueue();
    backdate(old, new Date(clock.getTime() - AGE_CAP - 1));
    backdate(fresh, new Date(clock.getTime() - AGE_CAP + 1));

    await dispatcher.drain();
    expect(received).toHaveLength(1);
    expect(JSON.parse(received[0]?.body ?? "").id).toBe(`evt_${fresh}`);
    expect(deliveryOf(fresh)?.status).toBe("delivered");
    expect(deliveryOf(old)).toMatchObject({
      status: "failed",
      attempts: 0,
      lastError: "stale: event older than 6h, not sent",
    });
    // never tried, so the drop says nothing about the receiver: no flag, no streak, no warning, no `warn:`
    const summary = await summaryOf(webhookId);
    expect(summary.failing).toBeUndefined();
    expect(summary.failedStreak).toBe(0);
    expect(warnings(runIdOf("old"))).toEqual([]);
    expect(logs).toEqual([
      `webhook ${webhookId} evt_${old}: dropped after 0/30 attempts: stale: event older than 6h, not sent`,
    ]);
  },
);

test("a delivery exactly at the age cap is still delivered", async () => {
  await subscribe(["claude.Message"]);
  const received = subscriber([200]);
  holdQueue();
  const id = await postCapped("claude.Message", "test");
  expect(received).toEqual([]);
  clock = new Date(tsOf(id) + AGE_CAP);
  await dispatcher.drain();
  expect(received).toHaveLength(1);
  expect(deliveryOf(id)?.status).toBe("delivered");
});

test("a delivery that ages out after failed attempts flags the webhook and warns, on its own log line", async () => {
  const webhookId = await subscribe(["claude.Message"]);
  const received = subscriber(Array(30).fill(503));
  const runId = runIdOf("test");
  const id = await postCapped("claude.Message", "test");
  while (clock.getTime() - tsOf(id) <= AGE_CAP) {
    await dispatcher.drain();
    advance(HOUR);
  }
  const tried = received.length;
  expect(tried).toBeGreaterThan(0);
  expect(tried).toBeLessThan(30);
  await dispatcher.drain();
  expect(received).toHaveLength(tried);
  expect(deliveryOf(id)).toMatchObject({
    status: "failed",
    attempts: tried,
    lastStatus: 503,
    lastError: "stale: event older than 6h, not sent",
  });
  expect(logs.at(-1)).toBe(
    `warn: webhook ${webhookId} evt_${id}: dropped after ${tried}/30 attempts: stale: event older than 6h, not sent; giving up`,
  );
  // not the attempt-exhausted wording: no attempt line gives up
  expect(logs.filter((l) => / failed: .*; giving up$/.test(l))).toEqual([]);
  const summary = await summaryOf(webhookId);
  expect(summary.failing).toBe(true);
  expect(summary.failedStreak).toBe(1);
  // the dropped row kept the receiver's answer, and that is the last one it gave
  expect(summary.lastAttempt).toMatchObject({
    status: 503,
    error: null,
    attempt: tried,
  });
  const [message, ...more] = warnings(runId);
  expect(more).toEqual([]);
  expect(message).toContain(
    `after ${tried} attempts (its event aged past 6h); last result: status 503`,
  );
});

test("a stale drop's last_error and log line differ from an attempts-exhausted failure's", async () => {
  await subscribe(["run.finished"]);
  server.use(http.post(subscriberUrl, () => HttpResponse.error()));
  const exhausted = runningRun("exhausted");
  const { id: exhaustedId } = (await (
    await finished(exhausted.runId, exhausted.token)
  ).json()) as { id: number };
  await giveUp();
  const giveUpLine = logs.at(-1);

  await dispatcher.stop();
  dispatcher = createDispatcher({
    db,
    signingKey: config.webhookSigningKey,
    secretEncryptionKey: config.secretEncryptionKey,
    log: (line) => logs.push(line),
    now: () => clock,
    random: () => 0.5,
  });
  await subscribe(["claude.Message"]);
  const agedId = await postCapped("claude.Message", "aged");
  clock = new Date(tsOf(agedId) + AGE_CAP + 1);
  await dispatcher.drain();

  const exhaustedError = deliveryOf(exhaustedId)?.lastError;
  const staleError = deliveryOf(agedId)?.lastError;
  expect(deliveryOf(exhaustedId)?.status).toBe("failed");
  expect(deliveryOf(agedId)?.status).toBe("failed");
  expect(exhaustedError).toBeTruthy();
  expect(exhaustedError).not.toMatch(/^stale:/);
  expect(staleError).toMatch(/^stale:/);
  expect(giveUpLine).toMatch(/attempt 30\/30 failed: .*; giving up$/);
  expect(logs.at(-1)).toMatch(/: dropped after 0\/30 attempts: stale: /);
  expect(logs.at(-1)).not.toMatch(/giving up|gave up/);
});

/** Posts the event that ends `w`'s run or closes its request, by the path each takes; its event id. */
const exemptEnders = {
  "run.withdrawn": (w: Awaited<ReturnType<typeof waitingRun>>) =>
    postEvent(w.token, {
      runId: w.runId,
      type: "run.withdrawn",
      payload: { requestId: w.requestId, reason: "hook_cancelled" },
    }),
  "run.finished": (w: Awaited<ReturnType<typeof waitingRun>>) =>
    postEvent(w.token, {
      runId: w.runId,
      type: "run.finished",
      payload: { summary: "ok", usage },
    }),
  "run.failed": (w: Awaited<ReturnType<typeof waitingRun>>) =>
    postEvent(w.token, {
      runId: w.runId,
      type: "run.failed",
      payload: { error: "boom" },
    }),
  // the API ends the run itself, and no run.withdrawn goes with it
  "run.stopped": (w: Awaited<ReturnType<typeof waitingRun>>) =>
    app.request(`/v1/agents/${w.agentId}/stop`, {
      method: "POST",
      headers: auth,
    }),
  // answering the request records it: the event that tells a receiver the wait is over
  "run.resumed": (w: Awaited<ReturnType<typeof waitingRun>>) =>
    answer(w.agentId, w.requestId),
} as const;

test.each(Object.keys(exemptEnders) as (keyof typeof exemptEnders)[])(
  "a %s past the age cap is still sent: a receiver that heard the wait must hear it end",
  async (type) => {
    await subscribe([type]);
    const received = subscriber([200]);
    holdQueue();
    const waiting = await waitingRun();
    expect((await exemptEnders[type](waiting)).status).toBeLessThan(300);
    const id = eventIdOf(waiting.runId, type);
    releaseQueue();
    backdate(id, new Date(clock.getTime() - AGE_CAP - HOUR));

    await dispatcher.drain();
    expect(received.map((r) => JSON.parse(r.body).id)).toEqual([`evt_${id}`]);
    expect(deliveryOf(id)).toMatchObject({ status: "delivered", attempts: 1 });
  },
);

test.each(Object.keys(exemptEnders) as (keyof typeof exemptEnders)[])(
  "a %s that failed inside the age cap is retried past it, under the real cap, and sent",
  async (type) => {
    await subscribe([type]);
    const received = subscriber([500, 200]);
    const waiting = await waitingRun();
    expect((await exemptEnders[type](waiting)).status).toBeLessThan(300);
    await dispatcher.drain();
    const id = eventIdOf(waiting.runId, type);
    expect(deliveryOf(id)).toMatchObject({ attempts: 1, lastStatus: 500 });

    advance(HOUR);
    backdate(id, new Date(clock.getTime() - AGE_CAP - HOUR));
    await dispatcher.drain();
    expect(received.map((r) => JSON.parse(r.body).id)).toEqual([
      `evt_${id}`,
      `evt_${id}`,
    ]);
    expect(deliveryOf(id)).toMatchObject({
      status: "delivered",
      attempts: 2,
      lastStatus: 200,
      lastError: null,
    });
  },
);

test("a run.waiting is dropped once its run waits on a newer request, and the newer one is sent", async () => {
  await subscribe(["run.waiting"]);
  const received = subscriber([200]);
  holdQueue();
  const first = await waitingRun();
  expect((await answer(first.agentId, first.requestId)).status).toBe(200);
  const posted = await postEvent(first.token, {
    runId: first.runId,
    type: "run.waiting",
    payload: {
      request: { kind: "question", requestId: "req_newer", prompt: "and?" },
    },
  });
  expect(posted.status).toBe(201);
  const { id: newer } = (await posted.json()) as { id: number };

  releaseQueue();
  await dispatcher.drain();
  expect(received.map((r) => JSON.parse(r.body).id)).toEqual([`evt_${newer}`]);
  expect(deliveryOf(first.eventId)).toMatchObject({
    status: "failed",
    attempts: 0,
    lastError: `stale: request ${first.requestId} is closed, not sent`,
  });
  expect(deliveryOf(newer)?.status).toBe("delivered");
});

test("a run.waiting that closes after a failed attempt is dropped with its attempt and status kept, and gives up", async () => {
  const webhookId = await subscribe(["run.waiting"]);
  const received = subscriber([500, 200]);
  const waiting = await waitingRun();
  await dispatcher.drain();
  expect(received).toHaveLength(1);
  const tried = deliveryOf(waiting.eventId);
  expect(tried).toMatchObject({
    status: "pending",
    attempts: 1,
    lastStatus: 500,
  });

  expect((await answer(waiting.agentId, waiting.requestId)).status).toBe(200);
  advance(HOUR);
  await dispatcher.drain();
  expect(received).toHaveLength(1);
  expect(deliveryOf(waiting.eventId)).toMatchObject({
    status: "failed",
    attempts: 1,
    lastStatus: 500,
    lastAttemptAt: tried?.lastAttemptAt,
    lastError: `stale: request ${waiting.requestId} is closed, not sent`,
  });
  expect(logs.at(-1)).toBe(
    `warn: webhook ${webhookId} evt_${waiting.eventId}: dropped after 1/30 attempts: stale: request ${waiting.requestId} is closed, not sent; giving up`,
  );
  // its notification failed and the request closed before a retry: the run hears it was lost
  const summary = await summaryOf(webhookId);
  expect(summary.failing).toBe(true);
  expect(summary.failedStreak).toBe(1);
  expect(summary.lastAttempt).toMatchObject({ status: 500, attempt: 1 });
  expect(warnings(waiting.runId)).toEqual([
    `webhook ${webhookId} gave up delivering evt_${waiting.eventId} (run.waiting) after 1 attempt (its request closed); last result: status 500`,
  ]);
});

test("a run.waiting both aged and closed after a failed attempt drops as aged and flags the webhook", async () => {
  const webhookId = await subscribe(["run.waiting"]);
  const received = subscriber([500]);
  const waiting = await waitingRun();
  await dispatcher.drain();
  expect(received).toHaveLength(1);
  expect((await answer(waiting.agentId, waiting.requestId)).status).toBe(200);
  advance(HOUR);
  backdate(waiting.eventId, new Date(clock.getTime() - AGE_CAP - 1));

  await dispatcher.drain();
  expect(received).toHaveLength(1);
  expect(deliveryOf(waiting.eventId)).toMatchObject({
    status: "failed",
    attempts: 1,
    lastStatus: 500,
    lastError: "stale: event older than 6h, not sent",
  });
  expect(logs.at(-1)).toMatch(
    /^warn: .*: dropped after 1\/30 attempts: stale: event older than 6h, not sent; giving up$/,
  );
  const summary = await summaryOf(webhookId);
  expect(summary.failing).toBe(true);
  expect(summary.lastAttempt).toMatchObject({ status: 500, attempt: 1 });
  expect(warnings(waiting.runId)).toEqual([
    expect.stringContaining(
      "after 1 attempt (its event aged past 6h); last result: status 500",
    ),
  ]);
});

test("a row held behind a 429 past the age cap is dropped unsent, and a held run.withdrawn is still sent", async () => {
  const webhookId = await subscribe([
    "run.finished",
    "run.withdrawn",
    "claude.Message",
  ]);
  holdQueue();
  const limited = runningRun("limited");
  const { id: limitedId } = (await (
    await finished(limited.runId, limited.token)
  ).json()) as { id: number };
  const agingId = await postCapped("claude.Message", "aging");
  const waiting = await waitingRun("withdrawing");
  const { id: withdrawnId } = (await (
    await postEvent(waiting.token, {
      runId: waiting.runId,
      type: "run.withdrawn",
      payload: { requestId: waiting.requestId, reason: "hook_cancelled" },
    })
  ).json()) as { id: number };
  releaseQueue();
  // inside the cap now, past it once the hour's hold is over; due after the 429 lands
  for (const id of [agingId, withdrawnId]) {
    backdate(id, new Date(clock.getTime() - AGE_CAP + HOUR / 2));
    db.update(webhookDeliveries)
      .set({ nextAttemptAt: new Date(clock.getTime() + 60_000).toISOString() })
      .where(eq(webhookDeliveries.eventId, id))
      .run();
  }

  const limitedBodies = rateLimited("3600");
  await dispatcher.drain();
  expect(limitedBodies).toHaveLength(1);

  // both are due now and still inside the cap: only the hold keeps them unsent
  advance(2 * 60_000);
  await dispatcher.drain();
  expect(limitedBodies).toHaveLength(1);
  for (const id of [agingId, withdrawnId]) {
    expect(deliveryOf(id)).toMatchObject({ status: "pending", attempts: 0 });
  }

  advance(HOUR - 2 * 60_000 + 1_000);
  const received = subscriber([200, 200]);
  await dispatcher.drain();
  expect(received.map((r) => JSON.parse(r.body).id).sort()).toEqual(
    [`evt_${limitedId}`, `evt_${withdrawnId}`].sort(),
  );
  expect(deliveryOf(agingId)).toMatchObject({
    status: "failed",
    attempts: 0,
    lastStatus: null,
    lastError: "stale: event older than 6h, not sent",
  });
  expect(deliveryOf(withdrawnId)?.status).toBe("delivered");
  expect((await summaryOf(webhookId)).failing).toBeUndefined();
});

test("a webhook's last attempt is its newest, a dropped row that got no answer included, classified past the request id", async () => {
  const webhookId = await subscribe(["claude.Message", "run.waiting"]);
  subscriber([503]);
  const chatting = runningRun("chatting");
  await chatter(chatting.runId, chatting.token);
  await dispatcher.drain();
  const message = eventIdOf(chatting.runId, "claude.Message");
  const answered = deliveryOf(message);
  expect(answered).toMatchObject({ attempts: 1, lastStatus: 503 });
  // kept pending past the rest of the test, so its one attempt stays its last
  db.update(webhookDeliveries)
    .set({ nextAttemptAt: new Date(clock.getTime() + 10 * HOUR).toISOString() })
    .where(eq(webhookDeliveries.eventId, message))
    .run();

  advance(1_000);
  server.use(http.post(subscriberUrl, () => HttpResponse.error()));
  // a request id the classifier would read as a timeout, were the drop's why not stripped first
  const waiting = await waitingRun("timeout");
  await dispatcher.drain();
  const unanswered = deliveryOf(waiting.eventId);
  expect(unanswered).toMatchObject({ lastStatus: null });
  expect(unanswered?.lastError).toBeTruthy();
  expect((await answer(waiting.agentId, waiting.requestId)).status).toBe(200);
  advance(HOUR);
  await dispatcher.drain();
  expect(waiting.requestId).toMatch(/timeout/);
  const kind = errorKind(unanswered?.lastError ?? null);
  expect(kind).toBe("other");
  expect(deliveryOf(waiting.eventId)).toMatchObject({
    status: "failed",
    lastStatus: null,
    lastError: `stale: request ${waiting.requestId} is closed, not sent; last: ${unanswered?.lastError}`,
  });

  // the newest attempt on record is the dropped one, with the kind of the error it kept
  const summary = await summaryOf(webhookId);
  expect(summary.lastAttempt).toEqual({
    at: unanswered?.lastAttemptAt,
    status: null,
    error: kind,
    attempt: 1,
  });
  expect(summary.failedStreak).toBe(2);
});

test("the deliveries page shows a dropped row with its kept status, its stale reason, and no error kind when it kept no error", async () => {
  const webhookId = await subscribe(["claude.Message", "run.waiting"]);
  subscriber([500]);
  const waiting = await waitingRun("closed");
  await dispatcher.drain();
  expect((await answer(waiting.agentId, waiting.requestId)).status).toBe(200);
  holdQueue();
  const aged = await postCapped("claude.Message", "aged");
  releaseQueue();
  advance(HOUR);
  backdate(aged, new Date(clock.getTime() - AGE_CAP - 1));
  await dispatcher.drain();

  const res = await app.request(`/v1/webhooks/${webhookId}/deliveries`, {
    headers: auth,
  });
  expect(res.status).toBe(200);
  const { data } = (await res.json()) as { data: Record<string, unknown>[] };
  const byEvent = (type: string) => data.find((d) => d.eventType === type);
  expect(byEvent("run.waiting")).toMatchObject({
    status: "failed",
    attempts: 1,
    lastStatus: 500,
    lastError: `stale: request ${waiting.requestId} is closed, not sent`,
    lastErrorKind: null,
  });
  expect(byEvent("claude.Message")).toMatchObject({
    status: "failed",
    attempts: 0,
    lastStatus: null,
    lastAttemptAt: null,
    lastError: "stale: event older than 6h, not sent",
    lastErrorKind: null,
  });
});

test("a webhook that answered 200, then 503 until its rows aged out, shows the 503 as its last attempt", async () => {
  const webhookId = await subscribe(["claude.Message"]);
  subscriber([200, 503, 503]);
  const delivered = await postCapped("claude.Message", "delivered");
  await dispatcher.drain();
  expect(deliveryOf(delivered)?.status).toBe("delivered");
  const failed: number[] = [];
  for (const name of ["first", "second"]) {
    advance(1_000);
    failed.push(await postCapped("claude.Message", name));
    await dispatcher.drain();
  }
  const newest = deliveryOf(failed[1] ?? 0);
  expect(newest).toMatchObject({ attempts: 1, lastStatus: 503 });

  advance(HOUR);
  for (const id of failed) {
    backdate(id, new Date(clock.getTime() - AGE_CAP - 1));
  }
  await dispatcher.drain();
  for (const id of failed) {
    expect(deliveryOf(id)).toMatchObject({
      status: "failed",
      lastStatus: 503,
      lastError: "stale: event older than 6h, not sent",
    });
  }
  const summary = await summaryOf(webhookId);
  expect(summary.failing).toBe(true);
  expect(summary.lastAttempt).toEqual({
    at: newest?.lastAttemptAt,
    status: 503,
    error: null,
    attempt: 1,
  });
  expect(summary.failedStreak).toBe(2);
});

/** Runs `fn` with every attempt's 30 s timer firing at once. */
async function timingOut(fn: () => Promise<unknown>) {
  // AbortSignal.timeout runs on Node's own timers, out of reach of fake ones
  const timeout = vi
    .spyOn(AbortSignal, "timeout")
    .mockImplementation(() =>
      AbortSignal.abort(new DOMException("timed out", "TimeoutError")),
    );
  let calls: unknown[][];
  try {
    await fn();
  } finally {
    calls = [...timeout.mock.calls];
    timeout.mockRestore();
  }
  // every attempt it cut short asked for the 30 s timeout
  expect(calls.length).toBeGreaterThan(0);
  expect(calls).toEqual(calls.map(() => [30_000]));
}

test("a drop keeps the last attempt's own error after its stale reason, and the page gives that error's kind", async () => {
  const webhookId = await subscribe(["claude.Message"]);
  subscriber([]);
  let id = 0;
  await timingOut(async () => {
    id = await postCapped("claude.Message", "unanswered");
    await dispatcher.drain();
  });
  expect(deliveryOf(id)).toMatchObject({
    attempts: 1,
    lastStatus: null,
    lastError: "timed out after 30s",
  });

  advance(HOUR);
  backdate(id, new Date(clock.getTime() - AGE_CAP - 1));
  await dispatcher.drain();
  const reason =
    "stale: event older than 6h, not sent; last: timed out after 30s";
  expect(deliveryOf(id)).toMatchObject({
    status: "failed",
    attempts: 1,
    lastStatus: null,
    lastError: reason,
  });

  const res = await app.request(`/v1/webhooks/${webhookId}/deliveries`, {
    headers: auth,
  });
  const { data } = (await res.json()) as { data: Record<string, unknown>[] };
  expect(data).toEqual([
    expect.objectContaining({ lastError: reason, lastErrorKind: "timeout" }),
  ]);
});

test("a webhook that answered 200, then timed out until its rows aged out, shows the timeout as its last attempt", async () => {
  const webhookId = await subscribe(["claude.Message"]);
  subscriber([200]);
  const delivered = await postCapped("claude.Message", "delivered");
  await dispatcher.drain();
  expect(deliveryOf(delivered)?.status).toBe("delivered");

  advance(1_000);
  let failed = 0;
  await timingOut(async () => {
    failed = await postCapped("claude.Message", "failed");
    await dispatcher.drain();
  });
  const timedOut = deliveryOf(failed);
  expect(timedOut).toMatchObject({ attempts: 1, lastStatus: null });

  advance(HOUR);
  backdate(failed, new Date(clock.getTime() - AGE_CAP - 1));
  await dispatcher.drain();
  expect(deliveryOf(failed)?.status).toBe("failed");
  const summary = await summaryOf(webhookId);
  expect(summary.failing).toBe(true);
  expect(summary.failedStreak).toBe(1);
  expect(summary.lastAttempt).toEqual({
    at: timedOut?.lastAttemptAt,
    status: null,
    error: "timeout",
    attempt: 1,
  });
});

test("the newest attempt is the latest attempted, not the latest created", async () => {
  const webhookId = await subscribe(["claude.Message"]);
  subscriber([503, 500]);
  holdQueue();
  const older = await postCapped("claude.Message", "older");
  const newer = await postCapped("claude.Message", "newer");
  releaseQueue();
  // the newer row is tried first, the older one a minute later
  db.update(webhookDeliveries)
    .set({ nextAttemptAt: new Date(clock.getTime() + 60_000).toISOString() })
    .where(eq(webhookDeliveries.eventId, older))
    .run();
  await dispatcher.drain();
  expect(deliveryOf(newer)).toMatchObject({ attempts: 1, lastStatus: 503 });
  // its retry parked, so the older row's first attempt is the only one due next
  db.update(webhookDeliveries)
    .set({ nextAttemptAt: new Date(clock.getTime() + 10 * HOUR).toISOString() })
    .where(eq(webhookDeliveries.eventId, newer))
    .run();
  advance(60_000);
  await dispatcher.drain();
  const latest = deliveryOf(older);
  expect(latest).toMatchObject({ attempts: 1, lastStatus: 500 });
  expect(older).toBeLessThan(newer);

  const summary = await summaryOf(webhookId);
  expect(summary.lastAttempt).toEqual({
    at: latest?.lastAttemptAt,
    status: 500,
    error: null,
    attempt: 1,
  });
  expect(summary.failedStreak).toBe(2);
});

test.each(Object.keys(exemptEnders) as (keyof typeof exemptEnders)[])(
  "a %s under the real age cap gives up at its 30th attempt, not by age",
  async (type) => {
    const webhookId = await subscribe([type]);
    const received = subscriber(Array(31).fill(503));
    const waiting = await waitingRun();
    expect((await exemptEnders[type](waiting)).status).toBeLessThan(300);
    const id = eventIdOf(waiting.runId, type);
    // random is pinned at 0.5, so no backoff delay is over the 1 h cap: each hour's step makes
    // exactly one attempt due. 30 steps make the 30 attempts, and the 31st shows none follows.
    for (let i = 0; i < 31; i++) {
      await dispatcher.drain();
      advance(HOUR);
    }
    expect(clock.getTime() - tsOf(id)).toBeGreaterThan(AGE_CAP);
    expect(received).toHaveLength(30);
    expect(deliveryOf(id)).toMatchObject({
      status: "failed",
      attempts: 30,
      lastStatus: 503,
      lastError: null,
    });
    expect(logs.at(-1)).toBe(
      `warn: webhook ${webhookId} evt_${id}: attempt 30/30 failed: status 503; giving up`,
    );
    expect(logs.filter((l) => l.includes("dropped"))).toEqual([]);
  },
);

test.each([1000, 1001])(
  "a drop joins its reason to a kept error, %i characters in all, and stores at most the column's 1000",
  async (length) => {
    await subscribe(["claude.Message"]);
    subscriber([500]);
    const id = await postCapped("claude.Message", "long");
    await dispatcher.drain();
    const prefix = "stale: event older than 6h, not sent; last: ";
    const kept = `timed out ${"x".repeat(length - prefix.length - "timed out ".length)}`;
    db.update(webhookDeliveries)
      .set({ lastStatus: null, lastError: kept })
      .where(eq(webhookDeliveries.eventId, id))
      .run();

    advance(HOUR);
    backdate(id, new Date(clock.getTime() - AGE_CAP - 1));
    await dispatcher.drain();
    const stored = deliveryOf(id);
    expect(stored?.status).toBe("failed");
    const joined = `${prefix}${kept}`;
    expect(joined).toHaveLength(length);
    expect(stored?.lastError).toBe(joined.slice(0, 1000));
    expect(stored?.lastError).toHaveLength(1000);
    expect(errorKind(stored?.lastError ?? null)).toBe("timeout");
  },
);

test("a row that ages out after its webhook recovered is dropped quietly, not as a give-up", async () => {
  const webhookId = await subscribe(["claude.Message"]);
  subscriber([503, 200]);
  const failed = await postCapped("claude.Message", "failed");
  await dispatcher.drain();
  expect(deliveryOf(failed)).toMatchObject({ attempts: 1, lastStatus: 503 });

  // the receiver is back: a later delivery goes through before the outage's row ages out
  advance(1_000);
  const recovered = await postCapped("claude.Message", "recovered");
  await dispatcher.drain();
  const delivered = deliveryOf(recovered);
  expect(delivered).toMatchObject({ status: "delivered", lastStatus: 200 });

  advance(HOUR);
  backdate(failed, new Date(clock.getTime() - AGE_CAP - 1));
  await dispatcher.drain();
  expect(deliveryOf(failed)).toMatchObject({
    status: "failed",
    attempts: 1,
    lastStatus: 503,
    lastError: "stale: event older than 6h, not sent",
  });

  const summary = await summaryOf(webhookId);
  expect(summary.failing).toBeUndefined();
  expect(summary.lastAttempt).toEqual({
    at: delivered?.lastAttemptAt,
    status: 200,
    error: null,
    attempt: 1,
  });
  expect(summary.failedStreak).toBe(0);
  expect(warnings(runIdOf("failed"))).toEqual([]);
  expect(logs.at(-1)).toBe(
    `webhook ${webhookId} evt_${failed}: dropped after 1/30 attempts: stale: event older than 6h, not sent`,
  );
});

test.each([
  ["agree with", false],
  ["run against", true],
] as const)(
  "of two attempts at the same moment, the newer delivery is the last attempt, when delivery ids %s event ids",
  async (_, reversed) => {
    const webhookId = await subscribe(["claude.Message"]);
    holdQueue();
    const events = [
      await postCapped("claude.Message", "first"),
      await postCapped("claude.Message", "second"),
    ];
    // the deliveries made again in the order asked for, so their ids and event ids agree or not
    db.delete(webhookDeliveries).run();
    const at = new Date(clock.getTime()).toISOString();
    const inserted = (reversed ? [...events].reverse() : events).map(
      (eventId) =>
        db
          .insert(webhookDeliveries)
          .values({
            webhookId: webhookId as WebhookId,
            eventId,
            status: "pending",
            attempts: 1,
            lastStatus: 503,
            lastAttemptAt: at,
            nextAttemptAt: new Date(clock.getTime() + HOUR).toISOString(),
          })
          .returning({ id: webhookDeliveries.id })
          .get().id,
    );
    const newer = Math.max(...inserted);
    db.update(webhookDeliveries)
      .set({ lastStatus: 500 })
      .where(eq(webhookDeliveries.id, newer))
      .run();
    // with the (webhook_id, last_attempt_at) index gone, SQLite reads the webhook's rows through
    // (webhook_id, event_id) and sorts, so ties arrive in event id order. One of these two cases
    // puts the newer delivery last in that order, so dropping the query's id tiebreak fails it
    db.$client.exec("drop index webhook_deliveries_webhook_id_last_attempt_at");
    expect((await summaryOf(webhookId)).lastAttempt).toEqual({
      at,
      status: 500,
      error: null,
      attempt: 1,
    });
  },
);

/** A receiver at `url` answering each POST by its event's type, 599 for a type not in `statuses`. */
function answeringByType(
  statuses: Record<string, number>,
  url = subscriberUrl,
) {
  const received: string[] = [];
  server.use(
    http.post(url, async ({ request }) => {
      const { type } = JSON.parse(await request.text()) as { type: string };
      received.push(type);
      return new HttpResponse(null, { status: statuses[type] ?? 599 });
    }),
  );
  return received;
}

/** Sets a delivery's last attempt time, so two attempts can land in the same millisecond. */
const attemptedAt = (eventId: number, webhookId: string, at: string) =>
  db.$client
    .prepare(
      "update webhook_deliveries set last_attempt_at = ? where event_id = ? and webhook_id = ?",
    )
    .run(at, eventId, webhookId);

test("another webhook's later delivery does not quiet a broken webhook's give-up", async () => {
  const brokenUrl = "https://broken.example.com/h";
  const workingUrl = "https://working.example.com/h";
  const broken = await subscribe(["claude.Message"], brokenUrl);
  const working = await subscribe(["claude.Message"], workingUrl);
  answeringByType({ "claude.Message": 503 }, brokenUrl);
  answeringByType({ "claude.Message": 200 }, workingUrl);
  const failed = await postCapped("claude.Message", "failed");
  await dispatcher.drain();
  advance(1_000);
  // the working webhook delivers after the broken one's attempt
  await postCapped("claude.Message", "later");
  await dispatcher.drain();

  advance(HOUR);
  backdate(failed, new Date(clock.getTime() - AGE_CAP - 1));
  await dispatcher.drain();
  expect((await summaryOf(broken)).failing).toBe(true);
  expect((await summaryOf(working)).failing).toBeUndefined();
  expect(warnings(runIdOf("failed"))).toEqual([
    expect.stringContaining(
      `webhook ${broken} gave up delivering evt_${failed} (claude.Message)`,
    ),
  ]);
});

test("of two failing rows, the first to age out gives up with a warn: line and a runner.warning", async () => {
  const webhookId = await subscribe(["claude.Message"]);
  subscriber(Array(10).fill(503));
  const first = await postCapped("claude.Message", "first");
  await dispatcher.drain();
  advance(1_000);
  // a later attempt, but a failed one: no recovery
  const second = await postCapped("claude.Message", "second");
  await dispatcher.drain();
  expect(deliveryOf(second)).toMatchObject({
    status: "pending",
    lastStatus: 503,
  });

  advance(HOUR);
  backdate(first, new Date(clock.getTime() - AGE_CAP - 1));
  await dispatcher.drain();
  expect(logs).toContain(
    `warn: webhook ${webhookId} evt_${first}: dropped after 1/30 attempts: stale: event older than 6h, not sent; giving up`,
  );
  expect(warnings(runIdOf("first"))).toEqual([
    `webhook ${webhookId} gave up delivering evt_${first} (claude.Message) after 1 attempt (its event aged past 6h); last result: status 503`,
  ]);
  expect((await summaryOf(webhookId)).failing).toBe(true);
});

test("recover, then break again: the row before the recovery ages out quietly, the one after gives up", async () => {
  const webhookId = await subscribe(["claude.Message"]);
  subscriber([503, 200, 503]);
  const before = await postCapped("claude.Message", "before");
  await dispatcher.drain();
  advance(1_000);
  const recovered = await postCapped("claude.Message", "recovered");
  await dispatcher.drain();
  expect(deliveryOf(recovered)?.status).toBe("delivered");
  advance(1_000);
  const after = await postCapped("claude.Message", "after");
  await dispatcher.drain();
  expect(deliveryOf(after)).toMatchObject({ lastStatus: 503 });

  advance(HOUR);
  for (const id of [before, after]) {
    backdate(id, new Date(clock.getTime() - AGE_CAP - 1));
  }
  await dispatcher.drain();
  const reason =
    "dropped after 1/30 attempts: stale: event older than 6h, not sent";
  expect(logs).toContain(`webhook ${webhookId} evt_${before}: ${reason}`);
  expect(logs).toContain(
    `warn: webhook ${webhookId} evt_${after}: ${reason}; giving up`,
  );
  expect(warnings(runIdOf("before"))).toEqual([]);
  expect(warnings(runIdOf("after"))).toHaveLength(1);
  expect((await summaryOf(webhookId)).failing).toBe(true);
});

test("a delivery of the same type in the same millisecond as the dropping row's attempt is a recovery, and the summary agrees", async () => {
  const webhookId = await subscribe(["claude.Message"]);
  subscriber([503, 200]);
  const failed = await postCapped("claude.Message", "failed");
  await dispatcher.drain();
  advance(1_000);
  const delivered = await postCapped("claude.Message", "delivered");
  await dispatcher.drain();
  const at = deliveryOf(failed)?.lastAttemptAt ?? "";
  attemptedAt(delivered, webhookId, at);

  advance(HOUR);
  backdate(failed, new Date(clock.getTime() - AGE_CAP - 1));
  await dispatcher.drain();
  expect(warnings(runIdOf("failed"))).toEqual([]);
  const summary = await summaryOf(webhookId);
  expect(summary.failing).toBeUndefined();
  expect(summary.failedStreak).toBe(0);
  expect(summary.lastAttempt).toEqual({
    at,
    status: 200,
    error: null,
    attempt: 1,
  });
});

test("a receiver that takes one event type and rejects another gives up on the rejected type and warns, naming it, but is not flagged", async () => {
  const webhookId = await subscribe(["claude.Message", "run.waiting"]);
  answeringByType({ "claude.Message": 200, "run.waiting": 500 });
  const rejected = await postCapped("run.waiting", "rejected");
  await dispatcher.drain();
  advance(1_000);
  // a later delivery, but of another type
  await postCapped("claude.Message", "taken");
  await dispatcher.drain();

  advance(HOUR);
  backdate(rejected, new Date(clock.getTime() - AGE_CAP - 1));
  await dispatcher.drain();
  expect(logs.at(-1)).toBe(
    `warn: webhook ${webhookId} evt_${rejected}: dropped after 1/30 attempts: stale: event older than 6h, not sent; giving up`,
  );
  expect(warnings(runIdOf("rejected"))).toEqual([
    `webhook ${webhookId} gave up delivering evt_${rejected} (run.waiting) after 1 attempt (its event aged past 6h); last result: status 500`,
  ]);
  // it delivered another type since the attempt, so it isn't failing: the warning is the record
  const summary = await summaryOf(webhookId);
  expect(summary.failing).toBeUndefined();
  expect(summary.lastAttempt).toMatchObject({ status: 200 });
  expect(summary.failedStreak).toBe(0);
});

test("a stale row batched with the first delivery after a recovery drops after it, quietly", async () => {
  const webhookId = await subscribe(["claude.Message"]);
  subscriber([503]);
  const failed = await postCapped("claude.Message", "failed");
  await dispatcher.drain();
  expect(deliveryOf(failed)).toMatchObject({ attempts: 1, lastStatus: 503 });

  // the first delivery after the receiver is back waits in the same batch as the stale row
  advance(1_000);
  holdQueue();
  const recovered = await postCapped("claude.Message", "recovered");
  releaseQueue();
  advance(HOUR);
  backdate(failed, new Date(clock.getTime() - AGE_CAP - 1));
  const received = subscriber([200]);
  await dispatcher.drain();
  expect(received.map((r) => JSON.parse(r.body).id)).toEqual([
    `evt_${recovered}`,
  ]);
  expect(deliveryOf(failed)?.status).toBe("failed");
  expect(warnings(runIdOf("failed"))).toEqual([]);
  expect(logs.at(-1)).toBe(
    `webhook ${webhookId} evt_${failed}: dropped after 1/30 attempts: stale: event older than 6h, not sent`,
  );
  expect((await summaryOf(webhookId)).failing).toBeUndefined();
});

test("a receiver that rejects every run.waiting, with nothing delivered since, is flagged and warned as each request closes", async () => {
  const webhookId = await subscribe(["claude.Message", "run.waiting"]);
  answeringByType({ "claude.Message": 200, "run.waiting": 503 });
  // it takes everything else, but nothing goes through after the rejected attempt
  await postCapped("claude.Message", "taken");
  await dispatcher.drain();
  advance(1_000);
  const waiting = await waitingRun("rejected");
  await dispatcher.drain();
  expect(deliveryOf(waiting.eventId)).toMatchObject({ lastStatus: 503 });

  expect((await answer(waiting.agentId, waiting.requestId)).status).toBe(200);
  advance(HOUR);
  await dispatcher.drain();
  expect(deliveryOf(waiting.eventId)?.status).toBe("failed");
  expect(logs.at(-1)).toBe(
    `warn: webhook ${webhookId} evt_${waiting.eventId}: dropped after 1/30 attempts: stale: request ${waiting.requestId} is closed, not sent; giving up`,
  );
  expect(warnings(waiting.runId)).toEqual([
    `webhook ${webhookId} gave up delivering evt_${waiting.eventId} (run.waiting) after 1 attempt (its request closed); last result: status 503`,
  ]);
  expect((await summaryOf(webhookId)).failing).toBe(true);
});

test("two give-ups of one type in a batch log two give-ups and post one warning; the next hour's counts the one held back", async () => {
  const webhookId = await subscribe(["claude.Message"]);
  subscriber(Array(10).fill(503));
  const first = await postCapped("claude.Message", "first");
  const second = await postCapped("claude.Message", "second");
  await dispatcher.drain();
  advance(HOUR);
  for (const id of [first, second]) {
    backdate(id, new Date(clock.getTime() - AGE_CAP - 1));
  }
  await dispatcher.drain();
  const reason =
    "dropped after 1/30 attempts: stale: event older than 6h, not sent; giving up";
  expect(logs).toContain(`warn: webhook ${webhookId} evt_${first}: ${reason}`);
  expect(logs).toContain(`warn: webhook ${webhookId} evt_${second}: ${reason}`);
  expect([
    ...warnings(runIdOf("first")),
    ...warnings(runIdOf("second")),
  ]).toHaveLength(1);

  advance(HOUR);
  const third = await postCapped("claude.Message", "third");
  await dispatcher.drain();
  advance(HOUR);
  backdate(third, new Date(clock.getTime() - AGE_CAP - 1));
  await dispatcher.drain();
  expect(warnings(runIdOf("third"))).toEqual([
    `webhook ${webhookId} gave up delivering evt_${third} (claude.Message) after 1 attempt (its event aged past 6h); last result: status 503; 1 more of this type was given up since the last warning`,
  ]);
});

test("the warning window is per event type: two types giving up in the same hour each warn", async () => {
  await subscribe(["claude.Message", "run.waiting"]);
  answeringByType({ "claude.Message": 503, "run.waiting": 503 });
  const message = await postCapped("claude.Message", "message");
  const waiting = await postCapped("run.waiting", "waiting");
  await dispatcher.drain();
  advance(HOUR);
  for (const id of [message, waiting]) {
    backdate(id, new Date(clock.getTime() - AGE_CAP - 1));
  }
  await dispatcher.drain();
  expect(warnings(runIdOf("message"))).toHaveLength(1);
  expect(warnings(runIdOf("waiting"))).toHaveLength(1);
});

/** Stores a `run.waiting` event with no `request`, which no writer makes, and its pending delivery. */
function malformedWaiting(runId: RunId, webhookId: string) {
  const ts = new Date(Date.now()).toISOString();
  const eventId = db.$client
    .prepare(
      "insert into events (run_id, ts, type, payload) values (?, ?, 'run.waiting', '{}') returning id",
    )
    .pluck()
    .get(runId, ts) as number;
  db.$client
    .prepare(
      "insert into webhook_deliveries (webhook_id, event_id, status, attempts, next_attempt_at) values (?, ?, 'pending', 0, ?)",
    )
    .run(webhookId, eventId, ts);
  return eventId;
}

test("a row whose staleness can't be judged is logged and sent, and the rest of its batch goes on", async () => {
  const webhookId = await subscribe(["claude.Message", "run.waiting"]);
  const received = subscriber([200, 200]);
  holdQueue();
  const message = await postCapped("claude.Message", "message");
  const malformed = malformedWaiting(runIdOf("message"), webhookId);
  releaseQueue();

  await dispatcher.drain();
  expect(deliveryOf(message)?.status).toBe("delivered");
  expect(received.map((r) => JSON.parse(r.body).id).sort()).toEqual(
    [`evt_${message}`, `evt_${malformed}`].sort(),
  );
  expect(logs).toEqual([
    expect.stringMatching(
      new RegExp(
        `^webhook ${webhookId} evt_${malformed}: can't judge whether it is stale, so it is sent: TypeError`,
      ),
    ),
  ]);
});

test("a send that throws still lets its batch's drops run, and reaches the log", async () => {
  const webhookId = await subscribe(["claude.Message"]);
  const received = subscriber([200, 200]);
  holdQueue();
  const aged = await postCapped("claude.Message", "aged");
  const broken = await postCapped("claude.Message", "broken");
  const fine = await postCapped("claude.Message", "fine");
  releaseQueue();
  backdate(aged, new Date(clock.getTime() - AGE_CAP - 1));
  // the broken row's attempt can't write its outcome
  db.$client.exec(
    `create trigger broken_write before update on webhook_deliveries when new.event_id = ${broken} begin select raise(abort, 'broken write'); end`,
  );

  await dispatcher.drain();
  expect(received.map((r) => JSON.parse(r.body).id).sort()).toEqual(
    [`evt_${broken}`, `evt_${fine}`].sort(),
  );
  expect(deliveryOf(fine)?.status).toBe("delivered");
  // the drop after the sends still ran
  expect(deliveryOf(aged)).toMatchObject({
    status: "failed",
    lastError: "stale: event older than 6h, not sent",
  });
  expect(logs).toContain(
    `webhook ${webhookId} evt_${aged}: dropped after 0/30 attempts: stale: event older than 6h, not sent`,
  );
  expect(logs).toContainEqual(
    expect.stringMatching(/^delivering webhooks failed: .*broken write/),
  );
});

test("a give-up after an attempt that got no response warns with that error's kind", async () => {
  const webhookId = await subscribe(["claude.Message"]);
  subscriber([]);
  let id = 0;
  await timingOut(async () => {
    id = await postCapped("claude.Message", "unanswered");
    await dispatcher.drain();
  });
  expect(deliveryOf(id)).toMatchObject({
    lastStatus: null,
    lastError: "timed out after 30s",
  });

  advance(HOUR);
  backdate(id, new Date(clock.getTime() - AGE_CAP - 1));
  await dispatcher.drain();
  expect(warnings(runIdOf("unanswered"))).toEqual([
    `webhook ${webhookId} gave up delivering evt_${id} (claude.Message) after 1 attempt (its event aged past 6h); last result: timeout`,
  ]);
});

test("a recovery is read through the delivered row's own event, when delivery ids and event ids differ", async () => {
  const otherUrl = "https://other.example.com/h";
  const webhookId = await subscribe(["claude.Message"]);
  await subscribe(["claude.Message"], otherUrl);
  subscriber([503, 200]);
  answeringByType({ "claude.Message": 200 }, otherUrl);
  // each event makes two deliveries, so this webhook's are ids 1 and 3 for events 1 and 2
  const failed = await postCapped("claude.Message", "failed");
  await dispatcher.drain();
  advance(1_000);
  const recovered = await postCapped("claude.Message", "recovered");
  await dispatcher.drain();
  const delivered = db
    .select()
    .from(webhookDeliveries)
    .where(
      and(
        eq(webhookDeliveries.webhookId, webhookId as WebhookId),
        eq(webhookDeliveries.eventId, recovered),
      ),
    )
    .get();
  expect(delivered?.status).toBe("delivered");
  expect(delivered?.id).not.toBe(recovered);
  // only the two events exist, so a join on the delivery's id (3) finds no event at all
  expect(
    db.$client.prepare("select id, type from events order by id").all(),
  ).toEqual([
    { id: failed, type: "claude.Message" },
    { id: recovered, type: "claude.Message" },
  ]);
  expect(delivered?.id).toBeGreaterThan(recovered);

  advance(HOUR);
  backdate(failed, new Date(clock.getTime() - AGE_CAP - 1));
  await dispatcher.drain();
  expect(warnings(runIdOf("failed"))).toEqual([]);
  expect((await summaryOf(webhookId)).failing).toBeUndefined();
});

test("a give-up on a receiver that delivered another type since the attempt warns but does not flag it", async () => {
  const webhookId = await subscribe(["run.waiting", "run.resumed"]);
  answeringByType({ "run.waiting": 503, "run.resumed": 200 });
  const waiting = await waitingRun("answered");
  await dispatcher.drain();
  expect(deliveryOf(waiting.eventId)).toMatchObject({ lastStatus: 503 });
  // the human answers before the retry is due, and the resume is delivered
  advance(1_000);
  expect((await answer(waiting.agentId, waiting.requestId)).status).toBe(200);
  await dispatcher.drain();
  const resumed = eventIdOf(waiting.runId, "run.resumed");
  expect(deliveryOf(resumed)?.status).toBe("delivered");

  advance(HOUR);
  await dispatcher.drain();
  expect(logs.at(-1)).toBe(
    `warn: webhook ${webhookId} evt_${waiting.eventId}: dropped after 1/30 attempts: stale: request ${waiting.requestId} is closed, not sent; giving up`,
  );
  expect(warnings(waiting.runId)).toEqual([
    `webhook ${webhookId} gave up delivering evt_${waiting.eventId} (run.waiting) after 1 attempt (its request closed); last result: status 503`,
  ]);
  const summary = await summaryOf(webhookId);
  expect(summary.failing).toBeUndefined();
  expect(summary.lastAttempt).toMatchObject({ status: 200 });
});

test("a give-up with nothing delivered since the attempt flags the webhook, and it stays flagged", async () => {
  const webhookId = await subscribe(["run.waiting"]);
  subscriber([503]);
  const waiting = await waitingRun("lost");
  await dispatcher.drain();
  expect((await answer(waiting.agentId, waiting.requestId)).status).toBe(200);
  advance(HOUR);
  await dispatcher.drain();
  expect(warnings(waiting.runId)).toHaveLength(1);
  expect((await summaryOf(webhookId)).failing).toBe(true);
  advance(HOUR);
  await dispatcher.drain();
  expect((await summaryOf(webhookId)).failing).toBe(true);
});

test("a 429 before a closed request neither warns nor flags: the receiver asked for time", async () => {
  const webhookId = await subscribe(["run.waiting"]);
  rateLimited("60");
  const waiting = await waitingRun("held");
  await dispatcher.drain();
  expect(deliveryOf(waiting.eventId)).toMatchObject({ lastStatus: 429 });
  expect((await answer(waiting.agentId, waiting.requestId)).status).toBe(200);
  advance(HOUR);
  await dispatcher.drain();
  expect(deliveryOf(waiting.eventId)?.status).toBe("failed");
  expect(logs.at(-1)).toBe(
    `webhook ${webhookId} evt_${waiting.eventId}: dropped after 1/30 attempts: stale: request ${waiting.requestId} is closed, not sent`,
  );
  expect(warnings(waiting.runId)).toEqual([]);
  expect((await summaryOf(webhookId)).failing).toBeUndefined();
});

test.each([408, 451, 502])(
  "a %i before a closed request is a give-up, unlike a 429: it warns and flags",
  async (status) => {
    const webhookId = await subscribe(["run.waiting"]);
    subscriber([status]);
    const waiting = await waitingRun("answered");
    await dispatcher.drain();
    expect(deliveryOf(waiting.eventId)).toMatchObject({ lastStatus: status });
    expect((await answer(waiting.agentId, waiting.requestId)).status).toBe(200);
    advance(HOUR);
    await dispatcher.drain();
    expect(warnings(waiting.runId)).toEqual([
      `webhook ${webhookId} gave up delivering evt_${waiting.eventId} (run.waiting) after 1 attempt (its request closed); last result: status ${status}`,
    ]);
    expect((await summaryOf(webhookId)).failing).toBe(true);
  },
);

test("an aged-out delivery whose last attempt got a 429 still gives up", async () => {
  const webhookId = await subscribe(["claude.Message"]);
  rateLimited("60");
  const id = await postCapped("claude.Message", "limited");
  await dispatcher.drain();
  expect(deliveryOf(id)).toMatchObject({ lastStatus: 429 });
  advance(HOUR);
  backdate(id, new Date(clock.getTime() - AGE_CAP - 1));
  await dispatcher.drain();
  expect(warnings(runIdOf("limited"))).toEqual([
    `webhook ${webhookId} gave up delivering evt_${id} (claude.Message) after 1 attempt (its event aged past 6h); last result: status 429`,
  ]);
  expect((await summaryOf(webhookId)).failing).toBe(true);
});

test("a drop that throws lets the batch's other drops run, and the first send error still reaches the log", async () => {
  const webhookId = await subscribe(["claude.Message"]);
  subscriber([200]);
  holdQueue();
  const brokenDrop = await postCapped("claude.Message", "brokendrop");
  const fineDrop = await postCapped("claude.Message", "finedrop");
  const brokenSend = await postCapped("claude.Message", "brokensend");
  releaseQueue();
  for (const id of [brokenDrop, fineDrop]) {
    backdate(id, new Date(clock.getTime() - AGE_CAP - 1));
  }
  db.$client.exec(
    `create trigger broken_drop before update on webhook_deliveries when new.event_id = ${brokenDrop} begin select raise(abort, 'broken drop'); end`,
  );
  db.$client.exec(
    `create trigger broken_send before update on webhook_deliveries when new.event_id = ${brokenSend} begin select raise(abort, 'broken send'); end`,
  );

  await dispatcher.drain();
  expect(deliveryOf(brokenDrop)?.status).toBe("pending");
  expect(deliveryOf(fineDrop)).toMatchObject({
    status: "failed",
    lastError: "stale: event older than 6h, not sent",
  });
  expect(logs).toContain(
    `webhook ${webhookId} evt_${fineDrop}: dropped after 0/30 attempts: stale: event older than 6h, not sent`,
  );
  // the send's error came first, so it is the one the drain logs; the drop's has its own line, once
  expect(logs).toContainEqual(
    expect.stringMatching(/^delivering webhooks failed: .*broken send/),
  );
  expect(
    logs.filter((l) =>
      l.startsWith(
        `webhook ${webhookId} evt_${brokenDrop}: dropping it failed: `,
      ),
    ),
  ).toEqual([expect.stringMatching(/broken drop/)]);
});

test("a give-up whose warning can't be stored leaves the warning window as it was, so the next give-up warns", async () => {
  const webhookId = await subscribe(["claude.Message"]);
  subscriber([503]);
  const id = await postCapped("claude.Message", "unstored");
  await dispatcher.drain();
  advance(HOUR);
  backdate(id, new Date(clock.getTime() - AGE_CAP - 1));
  // the warning's insert fails, as on a full disk: the drop's transaction rolls back whole
  db.$client.exec(
    "create trigger no_warnings before insert on events when new.type = 'runner.warning' begin select raise(abort, 'disk full'); end",
  );
  await dispatcher.drain();
  expect(deliveryOf(id)?.status).toBe("pending");
  expect(warnings(runIdOf("unstored"))).toEqual([]);
  // the flag rolled back with the rest of the give-up
  expect((await summaryOf(webhookId)).failing).toBeUndefined();
  expect(logs).toContainEqual(
    expect.stringMatching(/^delivering webhooks failed: .*disk full/),
  );

  // the disk is back, still inside the hour: the same give-up warns, counting nothing held back
  db.$client.exec("drop trigger no_warnings");
  await dispatcher.drain();
  expect(deliveryOf(id)?.status).toBe("failed");
  expect(warnings(runIdOf("unstored"))).toEqual([
    `webhook ${webhookId} gave up delivering evt_${id} (claude.Message) after 1 attempt (its event aged past 6h); last result: status 503`,
  ]);
  expect((await summaryOf(webhookId)).failing).toBe(true);
});

/** Posts a claude.Message per name and drains once, so each has one attempt behind it. */
async function failedMessages(names: string[]) {
  const ids: number[] = [];
  for (const name of names) ids.push(await postCapped("claude.Message", name));
  await dispatcher.drain();
  return ids;
}

/** Ages `id` out, makes it due, and drains at `at`, so it gives up at exactly that moment. */
async function giveUpAt(id: number, at: number) {
  clock = new Date(at);
  backdate(id, new Date(at - AGE_CAP - 1));
  db.update(webhookDeliveries)
    .set({ nextAttemptAt: new Date(at).toISOString() })
    .where(eq(webhookDeliveries.eventId, id))
    .run();
  await dispatcher.drain();
}

test("a give-up 1 ms inside the hour after a warning is held, and one at exactly the hour warns", async () => {
  await subscribe(["claude.Message"]);
  subscriber(Array(20).fill(503));
  const [first, inside, at] = await failedMessages(["first", "inside", "at"]);
  const start = clock.getTime() + HOUR;
  await giveUpAt(first ?? 0, start);
  expect(warnings(runIdOf("first"))).toHaveLength(1);
  await giveUpAt(inside ?? 0, start + HOUR - 1);
  expect(warnings(runIdOf("inside"))).toEqual([]);
  await giveUpAt(at ?? 0, start + HOUR);
  expect(warnings(runIdOf("at"))).toEqual([
    expect.stringMatching(
      /; 1 more of this type was given up since the last warning$/,
    ),
  ]);
});

test("each warning counts only the give-ups held back since the one before it", async () => {
  await subscribe(["claude.Message"]);
  subscriber(Array(30).fill(503));
  const names = ["a", "b", "c", "d", "e"];
  const ids = await failedMessages(names);
  const start = clock.getTime() + HOUR;
  const times = [
    start,
    start + 1,
    start + HOUR,
    start + HOUR + 1,
    start + 2 * HOUR,
  ];
  for (const [i, id] of ids.entries()) await giveUpAt(id, times[i] ?? 0);
  expect(names.map((n) => warnings(runIdOf(n)).length)).toEqual([
    1, 0, 1, 0, 1,
  ]);
  for (const name of ["c", "e"]) {
    expect(warnings(runIdOf(name))).toEqual([
      expect.stringMatching(
        /; 1 more of this type was given up since the last warning$/,
      ),
    ]);
  }
});

test("two webhooks giving up the same type in the same hour each warn", async () => {
  const otherUrl = "https://other.example.com/h";
  const first = await subscribe(["claude.Message"]);
  const second = await subscribe(["claude.Message"], otherUrl);
  subscriber(Array(5).fill(503));
  answeringByType({ "claude.Message": 503 }, otherUrl);
  const id = await postCapped("claude.Message", "both");
  await dispatcher.drain();
  advance(HOUR);
  backdate(id, new Date(clock.getTime() - AGE_CAP - 1));
  await dispatcher.drain();
  const posted = warnings(runIdOf("both"));
  expect(posted).toHaveLength(2);
  expect(posted).toEqual(
    expect.arrayContaining([
      expect.stringContaining(`webhook ${first} gave up delivering evt_${id}`),
      expect.stringContaining(`webhook ${second} gave up delivering evt_${id}`),
    ]),
  );
});

test("a closed request after a failed attempt drops quietly once a delivery of its type went through since", async () => {
  const webhookId = await subscribe(["run.waiting"]);
  subscriber([503, 200]);
  const closing = await waitingRun("closing");
  await dispatcher.drain();
  expect(deliveryOf(closing.eventId)).toMatchObject({ lastStatus: 503 });
  // another run's run.waiting is delivered after that attempt: the receiver takes the type again
  advance(1_000);
  const open = await waitingRun("open");
  await dispatcher.drain();
  expect(deliveryOf(open.eventId)?.status).toBe("delivered");

  expect((await answer(closing.agentId, closing.requestId)).status).toBe(200);
  advance(HOUR);
  await dispatcher.drain();
  expect(logs.at(-1)).toBe(
    `webhook ${webhookId} evt_${closing.eventId}: dropped after 1/30 attempts: stale: request ${closing.requestId} is closed, not sent`,
  );
  expect(warnings(closing.runId)).toEqual([]);
  expect((await summaryOf(webhookId)).failing).toBeUndefined();
});

test("a dropped runner.warning delivery with another type delivered since its attempt flags the webhook and posts no warning", async () => {
  const webhookId = await subscribe(["runner.warning", "claude.Message"]);
  answeringByType({ "runner.warning": 503, "claude.Message": 200 });
  const { runId, token } = runningRun("warned");
  await postEvent(token, {
    runId,
    type: "runner.warning",
    payload: { message: "disk low" },
  });
  await dispatcher.drain();
  const warning = eventIdOf(runId, "runner.warning");
  expect(deliveryOf(warning)).toMatchObject({ lastStatus: 503 });
  advance(1_000);
  await postCapped("claude.Message", "taken");
  await dispatcher.drain();

  advance(HOUR);
  backdate(warning, new Date(clock.getTime() - AGE_CAP - 1));
  await dispatcher.drain();
  expect(deliveryOf(warning)?.status).toBe("failed");
  // no warning can be sent about it, so past the log the flag is its only record, beside a last 200
  // and no streak
  const summary = await summaryOf(webhookId);
  expect(summary.failing).toBe(true);
  expect(summary.lastAttempt).toMatchObject({ status: 200, attempt: 1 });
  expect(summary.failedStreak).toBe(0);
  expect(warnings(runId)).toEqual(["disk low"]);
});

test("a key holding a count past its window keeps it while another key writes, and its next warning reports it", async () => {
  await subscribe(["claude.Message", "run.waiting"]);
  answeringByType({ "claude.Message": 503, "run.waiting": 503 });
  const [first, held, later] = await failedMessages(["first", "held", "later"]);
  const other = (await waitingRun("other")).eventId;
  await dispatcher.drain();
  const start = clock.getTime() + HOUR;
  await giveUpAt(first ?? 0, start);
  await giveUpAt(held ?? 0, start + 1);
  expect(warnings(runIdOf("held"))).toEqual([]);
  // past the window, another key's write prunes the map, but not an entry still holding a count
  await giveUpAt(other, start + HOUR + 1);
  expect(warnings(runIdOf("other"))).toHaveLength(1);
  await giveUpAt(later ?? 0, start + HOUR + 2);
  expect(warnings(runIdOf("later"))).toEqual([
    expect.stringMatching(
      /; 1 more of this type was given up since the last warning$/,
    ),
  ]);
});

test("a drop that throws with no throwing send still reaches the drain's log, with a line of its own", async () => {
  const webhookId = await subscribe(["claude.Message"]);
  subscriber([200]);
  holdQueue();
  const broken = await postCapped("claude.Message", "broken");
  const fine = await postCapped("claude.Message", "fine");
  releaseQueue();
  backdate(broken, new Date(clock.getTime() - AGE_CAP - 1));
  db.$client.exec(
    `create trigger broken_drop before update on webhook_deliveries when new.event_id = ${broken} begin select raise(abort, 'broken drop'); end`,
  );

  await dispatcher.drain();
  expect(deliveryOf(fine)?.status).toBe("delivered");
  expect(deliveryOf(broken)?.status).toBe("pending");
  expect(
    logs.filter((l) =>
      l.startsWith(`webhook ${webhookId} evt_${broken}: dropping it failed: `),
    ),
  ).toEqual([expect.stringMatching(/broken drop/)]);
  expect(logs).toContainEqual(
    expect.stringMatching(/^delivering webhooks failed: .*broken drop/),
  );
});

test("a closed request whose last attempt got no response gives up, warns and flags", async () => {
  const webhookId = await subscribe(["run.waiting"]);
  server.use(http.post(subscriberUrl, () => HttpResponse.error()));
  const waiting = await waitingRun("unanswered");
  await dispatcher.drain();
  expect(deliveryOf(waiting.eventId)).toMatchObject({
    attempts: 1,
    lastStatus: null,
  });
  expect((await answer(waiting.agentId, waiting.requestId)).status).toBe(200);
  advance(HOUR);
  await dispatcher.drain();
  expect(warnings(waiting.runId)).toEqual([
    expect.stringMatching(
      new RegExp(
        `^webhook ${webhookId} gave up delivering evt_${waiting.eventId} \\(run\\.waiting\\) after 1 attempt \\(its request closed\\); last result: other$`,
      ),
    ),
  ]);
  expect((await summaryOf(webhookId)).failing).toBe(true);
});

test("a same-batch delivery of another type doesn't stop a drop's give-up; it only keeps the flag off", async () => {
  const webhookId = await subscribe(["claude.Message", "run.waiting"]);
  const received = answeringByType({
    "claude.Message": 200,
    "run.waiting": 503,
  });
  const waiting = await waitingRun("rejected");
  await dispatcher.drain();
  expect(deliveryOf(waiting.eventId)).toMatchObject({ lastStatus: 503 });

  // the other type's delivery waits, unsent, until the drain that drops the closed request
  holdQueue();
  const taken = await postCapped("claude.Message", "taken");
  expect((await answer(waiting.agentId, waiting.requestId)).status).toBe(200);
  releaseQueue();
  advance(HOUR);
  expect(received).toEqual(["run.waiting"]);
  await dispatcher.drain();
  // one drain sent it and dropped the request: the send settled first, so it went through after
  // the request's last attempt
  expect(received).toEqual(["run.waiting", "claude.Message"]);
  expect(deliveryOf(taken)?.status).toBe("delivered");
  expect(warnings(waiting.runId)).toHaveLength(1);
  expect(logs).toContain(
    `warn: webhook ${webhookId} evt_${waiting.eventId}: dropped after 1/30 attempts: stale: request ${waiting.requestId} is closed, not sent; giving up`,
  );
  expect((await summaryOf(webhookId)).failing).toBeUndefined();
});

test("a row whose own last attempt got a 503, held behind another row's 429, gives up and flags when its request closes", async () => {
  const webhookId = await subscribe(["claude.Message", "run.waiting"]);
  server.use(
    http.post(subscriberUrl, async ({ request }) => {
      const { type } = JSON.parse(await request.text()) as { type: string };
      return type === "claude.Message"
        ? new HttpResponse(null, {
            status: 429,
            headers: { "Retry-After": "3600" },
          })
        : new HttpResponse(null, { status: 503 });
    }),
  );
  const waiting = await waitingRun("held");
  await dispatcher.drain();
  expect(deliveryOf(waiting.eventId)).toMatchObject({ lastStatus: 503 });
  advance(1_000);
  // another row's 429 holds the webhook, this row with it
  await postCapped("claude.Message", "limited");
  await dispatcher.drain();
  expect((await answer(waiting.agentId, waiting.requestId)).status).toBe(200);
  advance(2 * 60_000);
  await dispatcher.drain();
  expect(deliveryOf(waiting.eventId)?.status).toBe("pending");

  advance(HOUR);
  await dispatcher.drain();
  expect(deliveryOf(waiting.eventId)).toMatchObject({
    status: "failed",
    lastStatus: 503,
  });
  // the exemption reads this row's own last attempt, a 503: no answer asked it for time
  expect(warnings(waiting.runId)).toEqual([
    `webhook ${webhookId} gave up delivering evt_${waiting.eventId} (run.waiting) after 1 attempt (its request closed); last result: status 503`,
  ]);
  expect((await summaryOf(webhookId)).failing).toBe(true);
});

test("a runner.warning drop with a runner.warning delivered since its attempt is no give-up and sets no flag", async () => {
  const webhookId = await subscribe(["runner.warning"]);
  subscriber([503, 200]);
  const { runId, token } = runningRun("warned");
  await postEvent(token, {
    runId,
    type: "runner.warning",
    payload: { message: "disk low" },
  });
  await dispatcher.drain();
  const first = eventIdOf(runId, "runner.warning");
  expect(deliveryOf(first)).toMatchObject({ lastStatus: 503 });
  advance(1_000);
  await postEvent(token, {
    runId,
    type: "runner.warning",
    payload: { message: "disk lower" },
  });
  await dispatcher.drain();
  const second = eventIdOf(runId, "runner.warning");
  expect(deliveryOf(second)?.status).toBe("delivered");

  advance(HOUR);
  backdate(first, new Date(clock.getTime() - AGE_CAP - 1));
  await dispatcher.drain();
  // its type went through since its attempt: no give-up, so the always-flag rule never applies
  expect(deliveryOf(first)?.status).toBe("failed");
  expect(logs.at(-1)).toBe(
    `webhook ${webhookId} evt_${first}: dropped after 1/30 attempts: stale: event older than 6h, not sent`,
  );
  expect((await summaryOf(webhookId)).failing).toBeUndefined();
});

test("a refused give-up whose warning can't be stored rolls back with its row, and is tried again", async () => {
  const webhookId = await subscribe(["claude.Message"]);
  db.$client
    .prepare("update webhooks set url = ?")
    .run("https://10.0.0.5/hook");
  db.$client.exec(
    "create trigger no_warnings before insert on events when new.type = 'runner.warning' begin select raise(abort, 'disk full'); end",
  );
  holdQueue();
  const id = await postCapped("claude.Message", "refused");
  releaseQueue();
  const due = deliveryOf(id)?.nextAttemptAt;
  await dispatcher.drain();
  // the row's update and the give-up's warning commit together, so neither happened
  expect(deliveryOf(id)).toMatchObject({
    status: "pending",
    attempts: 0,
    nextAttemptAt: due,
  });
  expect((await summaryOf(webhookId)).failing).toBeUndefined();
  expect(warnings(runIdOf("refused"))).toEqual([]);
  expect(logs).toContainEqual(
    expect.stringMatching(/^delivering webhooks failed: .*disk full/),
  );

  // the rolled-back row kept its due time, so the next drain tries it again
  db.$client.exec("drop trigger no_warnings");
  await dispatcher.drain();
  expect(deliveryOf(id)).toMatchObject({ status: "failed", attempts: 1 });
  expect((await summaryOf(webhookId)).failing).toBe(true);
  expect(warnings(runIdOf("refused"))).toEqual([
    `webhook ${webhookId} gave up delivering evt_${id} (claude.Message) after 1 attempt; last result: blocked_address`,
  ]);
});

test("an in-window entry holding nothing back survives another key's write, so no second warning goes out inside the hour", async () => {
  await subscribe(["claude.Message", "run.waiting"]);
  answeringByType({ "claude.Message": 503, "run.waiting": 503 });
  const [first, second] = await failedMessages(["first", "second"]);
  const other = (await waitingRun("other")).eventId;
  await dispatcher.drain();
  const start = clock.getTime() + HOUR;
  await giveUpAt(first ?? 0, start);
  // another key writes inside the hour: the first key's entry, holding nothing, must stay
  await giveUpAt(other, start + 1);
  expect(warnings(runIdOf("other"))).toHaveLength(1);
  await giveUpAt(second ?? 0, start + 2);
  expect(warnings(runIdOf("first"))).toHaveLength(1);
  expect(warnings(runIdOf("second"))).toEqual([]);
});

test("a run.waiting answered 429 with Retry-After: 5 on every try reaches its 30th attempt inside the age cap, gives up and flags", async () => {
  const webhookId = await subscribe(["run.waiting"]);
  const received = rateLimited("5");
  const waiting = await waitingRun("limited");
  // the request stays open: only the attempt count can end this delivery
  for (let i = 0; i < 31; i++) {
    await dispatcher.drain();
    advance(5_000);
  }
  expect(clock.getTime() - tsOf(waiting.eventId)).toBeLessThan(AGE_CAP);
  expect(received).toHaveLength(30);
  expect(deliveryOf(waiting.eventId)).toMatchObject({
    status: "failed",
    attempts: 30,
    lastStatus: 429,
  });
  expect(warnings(waiting.runId)).toEqual([
    `webhook ${webhookId} gave up delivering evt_${waiting.eventId} (run.waiting) after 30 attempts; last result: status 429`,
  ]);
  expect((await summaryOf(webhookId)).failing).toBe(true);
});

test("a closed run.waiting whose own last attempt got a 429 still gives up and flags once its event is past the age cap", async () => {
  const webhookId = await subscribe(["run.waiting"]);
  rateLimited("60");
  const waiting = await waitingRun("aged");
  await dispatcher.drain();
  expect(deliveryOf(waiting.eventId)).toMatchObject({ lastStatus: 429 });
  expect((await answer(waiting.agentId, waiting.requestId)).status).toBe(200);
  advance(HOUR);
  // age is judged before the request, so the 429 exemption for a closed request never applies
  backdate(waiting.eventId, new Date(clock.getTime() - AGE_CAP - 1));
  await dispatcher.drain();
  expect(deliveryOf(waiting.eventId)).toMatchObject({
    status: "failed",
    lastError: "stale: event older than 6h, not sent",
  });
  expect(warnings(waiting.runId)).toEqual([
    `webhook ${webhookId} gave up delivering evt_${waiting.eventId} (run.waiting) after 1 attempt (its event aged past 6h); last result: status 429`,
  ]);
  expect((await summaryOf(webhookId)).failing).toBe(true);
});

test("a delivery clears only its own webhook's flag, and a failed attempt clears none", async () => {
  const brokenUrl = "https://broken.example.com/h";
  const workingUrl = "https://working.example.com/h";
  const broken = await subscribe(["claude.Message"], brokenUrl);
  const working = await subscribe(["claude.Message"], workingUrl);
  answeringByType({ "claude.Message": 503 }, brokenUrl);
  answeringByType({ "claude.Message": 200 }, workingUrl);
  const first = await postCapped("claude.Message", "first");
  await dispatcher.drain();
  advance(HOUR);
  backdate(first, new Date(clock.getTime() - AGE_CAP - 1));
  await dispatcher.drain();
  expect((await summaryOf(broken)).failing).toBe(true);

  // the working webhook delivers and the broken one fails another attempt: neither clears the flag
  advance(1_000);
  await postCapped("claude.Message", "second");
  await dispatcher.drain();
  expect((await summaryOf(broken)).failing).toBe(true);
  expect((await summaryOf(working)).failing).toBeUndefined();
});

test("a send cut off by shutdown doesn't count as an attempt", async () => {
  await subscribe(["claude.Message"]);
  let reached: () => void = () => {};
  const inFlight = new Promise<void>((resolve) => {
    reached = resolve;
  });
  server.use(
    http.post(subscriberUrl, () => {
      reached();
      return new Promise<never>(() => {});
    }),
  );
  holdQueue();
  const id = await postCapped("claude.Message", "cut");
  releaseQueue();
  const draining = dispatcher.drain();
  await inFlight;
  await dispatcher.stop();
  await draining;
  expect(deliveryOf(id)).toMatchObject({
    status: "pending",
    attempts: 0,
    lastAttemptAt: null,
    lastStatus: null,
    lastError: null,
  });
  expect(logs).toEqual([]);
});

test("only a 429 holds the webhook's other pending deliveries: a 503 moves none of them", async () => {
  await subscribe(["claude.Message"]);
  subscriber([503]);
  holdQueue();
  const failing = await postCapped("claude.Message", "failing");
  const waiting = await postCapped("claude.Message", "waiting");
  releaseQueue();
  // due just after the batch, and before the failing row's 10 s backoff would end
  const due = new Date(clock.getTime() + 5_000).toISOString();
  db.update(webhookDeliveries)
    .set({ nextAttemptAt: due })
    .where(eq(webhookDeliveries.eventId, waiting))
    .run();
  await dispatcher.drain();
  expect(deliveryOf(failing)).toMatchObject({ attempts: 1, lastStatus: 503 });
  expect(deliveryOf(waiting)).toMatchObject({
    attempts: 0,
    nextAttemptAt: due,
  });
});

test("the age cap's hours are read from the dispatcher's own cap, in the drop's error and the warning", async () => {
  await dispatcher.stop();
  dispatcher = createDispatcher({
    db,
    signingKey: config.webhookSigningKey,
    secretEncryptionKey: config.secretEncryptionKey,
    log: (line) => logs.push(line),
    now: () => clock,
    random: () => 0.5,
    maxAgeMs: 2 * HOUR,
  });
  const webhookId = await subscribe(["claude.Message"]);
  subscriber([503]);
  const id = await postCapped("claude.Message", "short");
  await dispatcher.drain();
  advance(HOUR);
  backdate(id, new Date(clock.getTime() - 2 * HOUR - 1));
  await dispatcher.drain();
  expect(deliveryOf(id)).toMatchObject({
    status: "failed",
    lastError: "stale: event older than 2h, not sent",
  });
  expect(warnings(runIdOf("short"))).toEqual([
    `webhook ${webhookId} gave up delivering evt_${id} (claude.Message) after 1 attempt (its event aged past 2h); last result: status 503`,
  ]);
});

test("a 429 holds only its own webhook: another webhook's row, pending but not yet due, keeps its due time", async () => {
  const limitedUrl = "https://limited.example.com/h";
  const otherUrl = "https://other.example.com/h";
  await subscribe(["claude.Message"], limitedUrl);
  const other = await subscribe(["claude.Message"], otherUrl);
  rateLimited("3600", limitedUrl);
  holdQueue();
  const id = await postCapped("claude.Message", "both");
  releaseQueue();
  // the other webhook's row is due after the batch, well inside the hour the 429 asks for
  const due = new Date(clock.getTime() + 60_000).toISOString();
  db.update(webhookDeliveries)
    .set({ nextAttemptAt: due })
    .where(
      and(
        eq(webhookDeliveries.webhookId, other as WebhookId),
        eq(webhookDeliveries.eventId, id),
      ),
    )
    .run();
  await dispatcher.drain();
  const otherRow = db
    .select()
    .from(webhookDeliveries)
    .where(eq(webhookDeliveries.webhookId, other as WebhookId))
    .get();
  expect(otherRow).toMatchObject({ attempts: 0, nextAttemptAt: due });
});

/** Sets one delivery's next due time, by its event. */
const dueAt = (eventId: number, at: Date) =>
  db
    .update(webhookDeliveries)
    .set({ nextAttemptAt: at.toISOString() })
    .where(eq(webhookDeliveries.eventId, eventId))
    .run();

test("a 429 on the 30th attempt fails the row and holds nothing: a sibling keeps its due time", async () => {
  const webhookId = await subscribe(["run.waiting", "claude.Message"]);
  rateLimited("5");
  holdQueue();
  const waiting = await waitingRun("limited");
  const sibling = await postCapped("claude.Message", "sibling");
  releaseQueue();
  // the sibling stays out of the way until the 30th attempt
  dueAt(sibling, new Date(clock.getTime() + 10 * HOUR));
  for (let i = 0; i < 29; i++) {
    await dispatcher.drain();
    advance(5_000);
  }
  expect(deliveryOf(waiting.eventId)).toMatchObject({
    status: "pending",
    attempts: 29,
  });
  // due before the hold a 30th 429 would ask for, so a hold would move it
  const due = new Date(clock.getTime() + 2_000);
  dueAt(sibling, due);
  await dispatcher.drain();
  expect(deliveryOf(waiting.eventId)).toMatchObject({
    status: "failed",
    attempts: 30,
  });
  expect(deliveryOf(sibling)).toMatchObject({
    attempts: 0,
    nextAttemptAt: due.toISOString(),
  });
  const last = logs.filter((l) =>
    l.includes(`webhook ${webhookId} evt_${waiting.eventId}: attempt 30/30`),
  );
  expect(last).toEqual([
    `warn: webhook ${webhookId} evt_${waiting.eventId}: attempt 30/30 failed: status 429; giving up`,
  ]);
});

test("only a 429 reads Retry-After and holds: a 503 carrying one waits its backoff and moves no sibling", async () => {
  await subscribe(["claude.Message"]);
  server.use(
    http.post(
      subscriberUrl,
      () =>
        new HttpResponse(null, {
          status: 503,
          headers: { "Retry-After": "5" },
        }),
    ),
  );
  holdQueue();
  const failing = await postCapped("claude.Message", "failing");
  const sibling = await postCapped("claude.Message", "sibling");
  releaseQueue();
  // due after the batch, before the failing row's 10 s backoff ends
  const due = new Date(clock.getTime() + 7_000);
  dueAt(sibling, due);
  await dispatcher.drain();
  expect(deliveryOf(failing)).toMatchObject({
    attempts: 1,
    lastStatus: 503,
    // the backoff after one attempt, with the test's random of 0.5: 10 s, not the header's 5 s
    nextAttemptAt: new Date(clock.getTime() + 10_000).toISOString(),
  });
  expect(deliveryOf(sibling)).toMatchObject({
    attempts: 0,
    nextAttemptAt: due.toISOString(),
  });
});

test("a hold never pulls a sibling earlier: one due after the hold ends keeps its own time", async () => {
  await subscribe(["claude.Message"]);
  rateLimited("5");
  holdQueue();
  const limited = await postCapped("claude.Message", "limited");
  const sibling = await postCapped("claude.Message", "sibling");
  releaseQueue();
  const due = new Date(clock.getTime() + HOUR);
  dueAt(sibling, due);
  await dispatcher.drain();
  expect(deliveryOf(limited)).toMatchObject({ attempts: 1, lastStatus: 429 });
  expect(deliveryOf(sibling)).toMatchObject({
    attempts: 0,
    nextAttemptAt: due.toISOString(),
  });
});

test.each([
  ["first", 60_000],
  ["last", 10_000],
] as const)(
  "in one batch, a 503 whose result lands %s ends at %i ms: the later of the two writes wins",
  async (order, wait) => {
    // the 503's result lands before or after the 429's, as each attempt logs after it commits
    const committed = { "429": () => {}, "503": () => {} };
    const landed = {
      "429": new Promise<void>((r) => {
        committed["429"] = r;
      }),
      "503": new Promise<void>((r) => {
        committed["503"] = r;
      }),
    };
    await dispatcher.stop();
    dispatcher = createDispatcher({
      db,
      signingKey: config.webhookSigningKey,
      secretEncryptionKey: config.secretEncryptionKey,
      log: (line) => {
        logs.push(line);
        if (line.includes("failed: status 429")) committed["429"]();
        if (line.includes("failed: status 503")) committed["503"]();
      },
      now: () => clock,
      random: () => 0.5,
    });
    await subscribe(["claude.Message"]);
    holdQueue();
    const limited = await postCapped("claude.Message", "limited");
    const failing = await postCapped("claude.Message", "failing");
    releaseQueue();
    server.use(
      http.post(subscriberUrl, async ({ request }) => {
        const { id } = JSON.parse(await request.text()) as { id: string };
        if (id === `evt_${limited}`) {
          if (order === "first") await landed["503"];
          return new HttpResponse(null, {
            status: 429,
            headers: { "Retry-After": "60" },
          });
        }
        if (order === "last") await landed["429"];
        return new HttpResponse(null, { status: 503 });
      }),
    );
    await dispatcher.drain();
    expect(deliveryOf(limited)).toMatchObject({ attempts: 1, lastStatus: 429 });
    expect(deliveryOf(failing)).toMatchObject({
      status: "pending",
      attempts: 1,
      lastStatus: 503,
      nextAttemptAt: new Date(clock.getTime() + wait).toISOString(),
    });
  },
);

test.each([
  ["5", 5_000],
  // Date.parse reads these as dates in 2001, so they are in the past and clamp to the 5 s floor
  ["1.5", 5_000],
  ["-1", 5_000],
  ["+5", 5_000],
  ["120s", null],
  ["", null],
  ["Tue, 15 Dec 2026 12:00:30 GMT", 30_000],
  // an asctime date, past in any time zone: the date branch, clamped to the floor
  ["Sun Nov  6 08:49:37 1994", 5_000],
] as const)("a Retry-After of %j waits %s ms", (header, wait) => {
  expect(retryAfterMs(header, new Date("2026-12-15T12:00:00.000Z"))).toBe(wait);
});
