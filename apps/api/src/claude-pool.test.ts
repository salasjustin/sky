import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SpritesClient } from "@fly/sprites";
import {
  claudeLimits,
  claudeUsage,
  claudeWeights,
  type Db,
  environments,
  events,
  migrate,
  openDb,
  runs,
} from "@sky/db";
import { CreatedApiKey, type EnvironmentId, type RunId } from "@sky/shared";
import { and, eq } from "drizzle-orm";
import { HttpResponse, http } from "msw";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { server } from "../../../test/msw.js";
import { createApp } from "./app.js";
import {
  limitedUntil,
  markLimited,
  setOrder,
  setWeight,
} from "./claude-credentials.js";
import {
  credentialsTried,
  nextInPool,
  type PoolAssignment,
  poolProblem,
  resolvePoolAuth,
  setExhaustFirst,
} from "./claude-pool.js";
import {
  PROBE_MODEL,
  parseUsageHeaders,
  storedUsage,
  USAGE_STALE_MS,
  type UsageProbe,
  usageScore,
} from "./claude-usage.js";
import { type Config, loadConfig } from "./config.js";
import { runError } from "./runs.js";
import { spriteNameFor } from "./sprites.js";
import { fiveHourLimit, weeklyLimit } from "./testing/limits.js";
import {
  envFileOf,
  type SpritesWire,
  spritesToken,
  stubSprites,
  testConfig,
} from "./testing/sprites.js";
import { sseReader } from "./testing/sse.js";

// opaque, so only registered values could be scrubbed from anything
const DEFAULT_TOKEN = "default-subscription-opaque-1";
const PERSONAL_TOKEN = "personal-subscription-opaque-2";
const WORK_TOKEN = "work-subscription-opaque-3";
const API_KEY = "anthropic-api-key-opaque-4";

const FIVE_HOUR = fiveHourLimit().text;
const WEEKLY = weeklyLimit().text;

/** A reset left out falls a few hours or days ahead; null sends none. The status is 200 unless given. */
type Reading = {
  h5: number;
  h5Reset?: number | null;
  d7: number;
  d7Reset?: number | null;
  status?: number;
};
const inHours = (h: number) => Math.floor(Date.now() / 1000) + h * 3600;

let dir: string;
let db: Db;
let config: Config;
let logs: string[];
let app: ReturnType<typeof createApp>;
let wire: SpritesWire;
/** What the stand-in for Anthropic answers each token's probe with; revoked is a 401. */
let readings: Record<string, Reading | "broken" | "revoked">;
/** Runs while a probe is answered: what a launch waiting on its probes may see change. */
let duringProbe: (() => void) | undefined;
let probes: {
  token: string;
  body: Record<string, unknown>;
  beta: string | null;
}[];

const buildApp = (over: Partial<Config> = {}) => {
  config = testConfig({
    runnerBundlePath: join(dir, "runner.mjs"),
    claudeOauthToken: DEFAULT_TOKEN,
    claudeOauthTokens: { personal: PERSONAL_TOKEN, work: WORK_TOKEN },
    anthropicApiKey: API_KEY,
    ...over,
  });
  app = createApp({
    db,
    config,
    sprites: new SpritesClient(spritesToken),
    log: (line) => logs.push(line),
    nudgeDeliveries: () => {},
    launchWatchMs: 50,
  });
};

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "sky-claude-pool-"));
  writeFileSync(join(dir, "runner.mjs"), "// runner bundle\n");
  db = openDb(":memory:");
  migrate(db);
  wire = stubSprites();
  logs = [];
  probes = [];
  readings = {};
  duringProbe = undefined;
  server.use(
    http.post("https://api.anthropic.com/v1/messages", async ({ request }) => {
      const token = (request.headers.get("authorization") ?? "").replace(
        "Bearer ",
        "",
      );
      probes.push({
        token,
        body: (await request.json()) as Record<string, unknown>,
        beta: request.headers.get("anthropic-beta"),
      });
      duringProbe?.();
      const reading = readings[token];
      if (reading === "revoked") {
        return HttpResponse.json(
          { error: "authentication_error" },
          { status: 401 },
        );
      }
      if (!reading || reading === "broken") {
        return HttpResponse.json({ error: "overloaded" }, { status: 529 });
      }
      return HttpResponse.json(
        { id: "msg_1", content: [{ type: "text", text: "." }] },
        {
          status: reading.status ?? 200,
          headers: {
            "anthropic-ratelimit-unified-5h-utilization": String(reading.h5),
            ...(reading.h5Reset === null
              ? {}
              : {
                  "anthropic-ratelimit-unified-5h-reset": String(
                    reading.h5Reset ?? inHours(3),
                  ),
                }),
            "anthropic-ratelimit-unified-7d-utilization": String(reading.d7),
            ...(reading.d7Reset === null
              ? {}
              : {
                  "anthropic-ratelimit-unified-7d-reset": String(
                    reading.d7Reset ?? inHours(100),
                  ),
                }),
          },
        },
      );
    }),
  );
  buildApp();
});
afterEach(() => {
  // a test that timed out or threw under fake timers must not leave Date frozen for the next
  vi.useRealTimers();
  if (db.$client.open) db.$client.close();
  rmSync(dir, { recursive: true, force: true });
});

const admin = `Bearer ${testConfig().apiKey}`;
const call = (bearer: string, method: string, path: string, body?: unknown) =>
  app.request(path, {
    method,
    headers: {
      Authorization: bearer,
      ...(body === undefined ? {} : { "Content-Type": "application/json" }),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });

function readyEnv(
  overrides: Partial<typeof environments.$inferInsert> = {},
): EnvironmentId {
  const id = `env_${Math.random().toString(36).slice(2)}` as EnvironmentId;
  db.insert(environments)
    .values({
      id,
      name: id,
      repo: "acme/kru",
      setup: "",
      status: "ready",
      spriteName: spriteNameFor(id),
      checkpointId: "v1",
      ...overrides,
    })
    .run();
  wire.sprites.add(spriteNameFor(id));
  return id;
}

const poolEnv = (
  claudePool: string[] | null = null,
  over: Partial<typeof environments.$inferInsert> = {},
) => readyEnv({ claudeCredential: "pool", claudePool, ...over });

type Launched = { agent: { id: string }; run: { id: string } };

const sessionOpened = (count = 1) =>
  vi.waitFor(() => expect(wire.sessions).toHaveLength(count));

async function launchedRun(envId: EnvironmentId) {
  const before = wire.sessions.length;
  const res = await call(admin, "POST", "/v1/agents", {
    envId,
    prompt: "fix the flaky test",
  });
  expect(res.status).toBe(202);
  const ids = (await res.json()) as Launched;
  await sessionOpened(before + 1);
  const session = wire.sessions[before];
  return { ...ids, session, file: envFileOf(wire, session) };
}

const postEvent = (token: string | undefined, event: unknown) =>
  app.request("/internal/events", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify(event),
  });

const runRow = (id: string) =>
  db
    .select()
    .from(runs)
    .where(eq(runs.id, id as RunId))
    .get();

async function failWith(
  r: Awaited<ReturnType<typeof launchedRun>>,
  error: string,
) {
  await postEvent(r.file.AGENT_TOKEN, {
    runId: r.run.id,
    type: "run.started",
    payload: { sessionId: "sess-1" },
  });
  const res = await postEvent(r.file.AGENT_TOKEN, {
    runId: r.run.id,
    type: "run.failed",
    payload: { error },
  });
  expect(res.status).toBe(201);
}

/**
 * How many times a failed run's retry has asked its sprite whether the runner exited. A failure's
 * request makes that call before it answers, so a retry that should not happen shows here at once.
 */
const exitWaits = () =>
  logs.filter((line) => line.includes("await-exit: start")).length;

/** The credential name each launched session was recorded on, oldest first. */
const credentialsUsed = () =>
  wire.sessions.map((s) => runRow(String(s.env.RUN_ID))?.claudeCredential);

const tokenOfFile = (file: Record<string, string>) =>
  file.CLAUDE_CODE_OAUTH_TOKEN ?? file.SKY_CLAUDE_API_KEY;

const failureOf = (runId: string) => {
  const row = db
    .select({ payload: events.payload })
    .from(events)
    .where(and(eq(events.runId, runId as RunId), eq(events.type, "run.failed")))
    .get();
  return String((row?.payload as { error?: string } | undefined)?.error);
};

// --- the usage headers ------------------------------------------------------------------------------

test("usage is read from the unified rate-limit headers, resets as epoch seconds", () => {
  const usage = parseUsageHeaders(
    new Headers({
      "anthropic-ratelimit-unified-5h-utilization": "0.25",
      "anthropic-ratelimit-unified-5h-reset": "1794484800",
      "anthropic-ratelimit-unified-7d-utilization": "0.5",
      "anthropic-ratelimit-unified-7d-reset": "2026-11-18T00:00:00Z",
    }),
    new Date("2026-11-12T08:00:00Z"),
  );
  expect(usage).toEqual({
    fiveHour: { utilization: 0.25, resetsAt: "2026-11-12T12:00:00.000Z" },
    sevenDay: { utilization: 0.5, resetsAt: "2026-11-18T00:00:00.000Z" },
    probedAt: "2026-11-12T08:00:00.000Z",
  });
  expect(parseUsageHeaders(new Headers({ "content-type": "x" }))).toBeNull();
});

test("a reset header of 13 digits is epoch milliseconds, and none is read as later than a week ahead", () => {
  const usage = parseUsageHeaders(
    new Headers({
      "anthropic-ratelimit-unified-5h-utilization": "0.25",
      "anthropic-ratelimit-unified-5h-reset": "1794484800000",
      "anthropic-ratelimit-unified-7d-utilization": "0.5",
      "anthropic-ratelimit-unified-7d-reset": "2027-06-01T00:00:00Z",
    }),
    new Date("2026-11-12T08:00:00Z"),
  );
  expect(usage?.fiveHour?.resetsAt).toBe("2026-11-12T12:00:00.000Z");
  expect(usage?.sevenDay?.resetsAt).toBe("2026-11-19T08:00:00.000Z");
});

test("a window whose reset has passed counts as unused, and an unprobed subscription has no score", () => {
  const now = new Date("2026-11-12T08:00:00Z");
  const usage = {
    fiveHour: { utilization: 0.9, resetsAt: "2026-11-12T07:00:00.000Z" },
    sevenDay: { utilization: 0.3, resetsAt: "2026-11-15T00:00:00.000Z" },
    probedAt: now.toISOString(),
  };
  expect(usageScore(usage, now)).toBe(0.3);
  expect(usageScore(undefined, now)).toBeUndefined();
});

// --- the pick ---------------------------------------------------------------------------------------------

test("a pool launch picks the subscription with the most headroom, the lower of its 5-hour and 7-day use being what counts", async () => {
  readings[DEFAULT_TOKEN] = { h5: 0.9, d7: 0.1 };
  readings[PERSONAL_TOKEN] = { h5: 0.8, d7: 0.1 };
  readings[WORK_TOKEN] = { h5: 0.2, d7: 0.5 };
  const r = await launchedRun(poolEnv());
  expect(r.file.CLAUDE_CODE_OAUTH_TOKEN).toBe(WORK_TOKEN);
  expect(JSON.stringify(r.file)).not.toContain(PERSONAL_TOKEN);
  expect(JSON.stringify(r.file)).not.toContain(API_KEY);
  expect(runRow(r.run.id)?.claudeCredential).toBe("work");
});

test("the probe is a one-token message from Claude Code on the OAuth beta, and its reading is stored", async () => {
  readings[DEFAULT_TOKEN] = { h5: 0.1, d7: 0.1 };
  readings[PERSONAL_TOKEN] = { h5: 0.3, d7: 0.2 };
  readings[WORK_TOKEN] = { h5: 0.4, d7: 0.2 };
  await launchedRun(poolEnv());
  expect(probes.map((p) => p.token).sort()).toEqual(
    [DEFAULT_TOKEN, PERSONAL_TOKEN, WORK_TOKEN].sort(),
  );
  const probe = probes[0];
  expect(probe?.beta).toBe("oauth-2025-04-20");
  expect(probe?.body).toMatchObject({
    model: PROBE_MODEL,
    max_tokens: 1,
    system: [{ type: "text", text: expect.stringContaining("Claude Code") }],
  });
  expect(storedUsage(db, "personal")).toMatchObject({
    fiveHour: { utilization: 0.3 },
    sevenDay: { utilization: 0.2 },
  });
  expect(db.select().from(claudeUsage).all()).toHaveLength(3);
});

test("a subscription the pool is limited on is skipped while its probe still shows it full", async () => {
  const reset = inHours(2);
  readings[DEFAULT_TOKEN] = { h5: 0.9, d7: 0.9 };
  readings[PERSONAL_TOKEN] = { h5: 0.7, d7: 0.7 };
  readings[WORK_TOKEN] = { h5: 1, h5Reset: reset, d7: 0.0 };
  markLimited(db, "work", new Date(Date.now() + 3_600_000));
  const r = await launchedRun(poolEnv());
  expect(r.file.CLAUDE_CODE_OAUTH_TOKEN).toBe(PERSONAL_TOKEN);
  // the limit stays, and moves to the full window's reset
  expect(limitedUntil(db, "work")?.getTime()).toBe(reset * 1000);
});

test("a limited subscription whose probe shows headroom has its limit cleared and is picked in the same launch", async () => {
  readings[DEFAULT_TOKEN] = { h5: 0.9, d7: 0.9 };
  readings[PERSONAL_TOKEN] = { h5: 0.7, d7: 0.7 };
  readings[WORK_TOKEN] = { h5: 0.0, d7: 0.0 };
  markLimited(db, "work", new Date(Date.now() + 4 * 24 * 3_600_000));
  const r = await launchedRun(poolEnv());
  expect(r.file.CLAUDE_CODE_OAUTH_TOKEN).toBe(WORK_TOKEN);
  expect(limitedUntil(db, "work")).toBeUndefined();
  expect(db.select().from(claudeLimits).all()).toHaveLength(0);
  expect(logs).toContain(
    "the usage limit stored for Claude credential work was cleared: a probe shows headroom",
  );
});

test("a limited subscription's 429 probe keeps its limit", async () => {
  const reset = inHours(2);
  readings[DEFAULT_TOKEN] = { h5: 0.9, d7: 0.9 };
  readings[PERSONAL_TOKEN] = { h5: 0.7, d7: 0.7 };
  readings[WORK_TOKEN] = { h5: 0.5, h5Reset: reset, d7: 0.1, status: 429 };
  const until = new Date(Date.now() + 4 * 24 * 3_600_000);
  markLimited(db, "work", until);
  const r = await launchedRun(poolEnv());
  expect(r.file.CLAUDE_CODE_OAUTH_TOKEN).toBe(PERSONAL_TOKEN);
  // the 429's earliest reset is 2 hours out, but it doesn't cut the stored 4 days short
  expect(limitedUntil(db, "work")?.getTime()).toBe(until.getTime());
  expect(logs.join("\n")).not.toContain("was cleared");
});

test("a limited subscription whose token is refused, or whose probe fails, keeps its limit", async () => {
  readings[DEFAULT_TOKEN] = { h5: 0.9, d7: 0.9 };
  readings[PERSONAL_TOKEN] = "revoked";
  readings[WORK_TOKEN] = "broken";
  const until = new Date(Date.now() + 4 * 24 * 3_600_000);
  markLimited(db, "personal", until);
  markLimited(db, "work", until);
  const r = await launchedRun(poolEnv());
  expect(r.file.CLAUDE_CODE_OAUTH_TOKEN).toBe(DEFAULT_TOKEN);
  expect(limitedUntil(db, "personal")?.getTime()).toBe(until.getTime());
  expect(limitedUntil(db, "work")?.getTime()).toBe(until.getTime());
});

test("a limited subscription is probed at most once in the stale window", async () => {
  readings[DEFAULT_TOKEN] = { h5: 0.9, d7: 0.9 };
  readings[PERSONAL_TOKEN] = { h5: 0.7, d7: 0.7 };
  readings[WORK_TOKEN] = { h5: 1, h5Reset: inHours(2), d7: 0 };
  markLimited(db, "work", new Date(Date.now() + 3_600_000));
  const env = poolEnv();
  const probesOfWork = () =>
    probes.filter((p) => p.token === WORK_TOKEN).length;
  await launchedRun(env);
  await launchedRun(env);
  expect(probesOfWork()).toBe(1);
  db.update(claudeUsage)
    .set({
      probedAt: new Date(Date.now() - USAGE_STALE_MS - 1_000).toISOString(),
    })
    .run();
  await launchedRun(env);
  expect(probesOfWork()).toBe(2);
});

test("a subscription the probe finds full is marked limited until its window resets, and skipped", async () => {
  const reset = inHours(2);
  readings[DEFAULT_TOKEN] = { h5: 1, h5Reset: reset, d7: 0.2 };
  readings[PERSONAL_TOKEN] = { h5: 0.6, d7: 0.6 };
  readings[WORK_TOKEN] = { h5: 0.7, d7: 0.7 };
  const r = await launchedRun(poolEnv());
  expect(r.file.CLAUDE_CODE_OAUTH_TOKEN).toBe(PERSONAL_TOKEN);
  expect(limitedUntil(db, "default")?.getTime()).toBe(reset * 1000);
});

test("a subscription the probe finds full with no reset given is held for the unknown-reset window", async () => {
  readings[DEFAULT_TOKEN] = { h5: 1, h5Reset: null, d7: 0.2 };
  readings[PERSONAL_TOKEN] = { h5: 0.6, d7: 0.6 };
  readings[WORK_TOKEN] = { h5: 0.7, d7: 0.7 };
  const before = Date.now();
  const r = await launchedRun(poolEnv());
  expect(r.file.CLAUDE_CODE_OAUTH_TOKEN).toBe(PERSONAL_TOKEN);
  const until = limitedUntil(db, "default")?.getTime();
  expect(until).toBeGreaterThanOrEqual(before + 15 * 60_000);
  expect(until).toBeLessThanOrEqual(Date.now() + 15 * 60_000);
});

test("a subscription found full with no reset is not picked while the other members are limited: the pool goes to the API key", async () => {
  readings[DEFAULT_TOKEN] = { h5: 1, h5Reset: null, d7: 0.2 };
  markLimited(db, "personal", new Date(Date.now() + 3_600_000));
  markLimited(db, "work", new Date(Date.now() + 3_600_000));
  const r = await launchedRun(poolEnv(["personal", "work", "default"]));
  // the limited members are probed too, but only default answered: its full window is what held it
  expect(probes.map((p) => p.token)).toContain(DEFAULT_TOKEN);
  expect(limitedUntil(db, "default")).toBeDefined();
  expect(r.file).toMatchObject({
    SKY_CLAUDE_AUTH: "api-key",
    SKY_CLAUDE_API_KEY: API_KEY,
  });
  expect(JSON.stringify(r.file)).not.toContain(DEFAULT_TOKEN);
  expect(runRow(r.run.id)?.claudeCredential).toBe("api-key");
});

test("a subscription whose probe is refused with a 429 and no window full is marked limited until its earliest reset", async () => {
  const fiveHour = inHours(2);
  readings[DEFAULT_TOKEN] = {
    h5: 0.99,
    h5Reset: fiveHour,
    d7: 0.2,
    d7Reset: inHours(50),
    status: 429,
  };
  readings[PERSONAL_TOKEN] = { h5: 0.995, d7: 0.5 };
  readings[WORK_TOKEN] = { h5: 0.999, d7: 0.5 };
  const r = await launchedRun(poolEnv());
  expect(r.file.CLAUDE_CODE_OAUTH_TOKEN).toBe(PERSONAL_TOKEN);
  expect(limitedUntil(db, "default")?.getTime()).toBe(fiveHour * 1000);
});

test("a subscription whose token is refused is left out of the pick, not ranked last, and is not marked limited", async () => {
  readings[PERSONAL_TOKEN] = "revoked";
  // a failed probe counts as full room: ranked, personal would win the tie by name
  readings[WORK_TOKEN] = "broken";
  const r = await launchedRun(poolEnv(["personal", "work"]));
  expect(r.file.CLAUDE_CODE_OAUTH_TOKEN).toBe(WORK_TOKEN);
  expect(limitedUntil(db, "personal")).toBeUndefined();
  expect(storedUsage(db, "personal")).toBeUndefined();
  expect(logs.join("\n")).toContain(
    "the token of Claude credential personal was refused (401)",
  );
  expect(logs.join("\n")).not.toContain(PERSONAL_TOKEN);
});

test("an explicit pool list is the only subscriptions used, and a tie goes by name, not the list's order", async () => {
  readings[DEFAULT_TOKEN] = { h5: 0, d7: 0 };
  readings[PERSONAL_TOKEN] = { h5: 0.3, d7: 0.3 };
  readings[WORK_TOKEN] = { h5: 0.3, d7: 0.3 };
  const r = await launchedRun(poolEnv(["work", "personal"]));
  expect(r.file.CLAUDE_CODE_OAUTH_TOKEN).toBe(PERSONAL_TOKEN);
  expect(probes.map((p) => p.token)).not.toContain(DEFAULT_TOKEN);
});

test("usage newer than a few minutes is reused, and older is asked for again", async () => {
  readings[PERSONAL_TOKEN] = { h5: 0.2, d7: 0.2 };
  readings[WORK_TOKEN] = { h5: 0.4, d7: 0.4 };
  const env = poolEnv(["personal", "work"]);
  await launchedRun(env);
  expect(probes).toHaveLength(2);
  await launchedRun(env);
  expect(probes).toHaveLength(2);
  db.update(claudeUsage)
    .set({
      probedAt: new Date(Date.now() - 5 * 60_000 - 1_000).toISOString(),
    })
    .run();
  await launchedRun(env);
  expect(probes).toHaveLength(4);
});

test("a probe that fails never fails the launch: that subscription counts as full room", async () => {
  readings[PERSONAL_TOKEN] = "broken";
  readings[WORK_TOKEN] = { h5: 0.95, d7: 0.5 };
  const r = await launchedRun(poolEnv(["personal", "work"]));
  expect(r.file.CLAUDE_CODE_OAUTH_TOKEN).toBe(PERSONAL_TOKEN);
  expect(logs.join("\n")).toContain(
    "probing the usage of Claude credential personal failed",
  );
  expect(logs.join("\n")).not.toContain(PERSONAL_TOKEN);
});

test("a failed probe is not asked again for a few minutes, then is", async () => {
  readings[PERSONAL_TOKEN] = "broken";
  readings[WORK_TOKEN] = { h5: 0.5, d7: 0.5 };
  const env = poolEnv(["personal", "work"]);
  const probesOf = (token: string) =>
    probes.filter((p) => p.token === token).length;
  await launchedRun(env);
  await launchedRun(env);
  expect(probesOf(PERSONAL_TOKEN)).toBe(1);
  // the failure is no reading: nothing is stored that could rank it
  expect(storedUsage(db, "personal")).toBeUndefined();

  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(Date.now() + 5 * 60_000 + 1_000);
  await launchedRun(env);
  vi.useRealTimers();
  expect(probesOf(PERSONAL_TOKEN)).toBe(2);
});

test("a subscription whose probe failed ranks as never probed, not by its older reading", async () => {
  db.insert(claudeUsage)
    .values({
      credential: "personal",
      fiveHourUtilization: 0.95,
      sevenDayUtilization: 0,
      probedAt: new Date(Date.now() - 5 * 60_000 - 1_000).toISOString(),
    })
    .run();
  readings[PERSONAL_TOKEN] = "broken";
  readings[WORK_TOKEN] = { h5: 0.5, d7: 0.5 };
  const env = poolEnv(["personal", "work"]);
  // full room, not the 0.05 its older reading leaves, so over work's 0.5
  expect((await launchedRun(env)).file.CLAUDE_CODE_OAUTH_TOKEN).toBe(
    PERSONAL_TOKEN,
  );
  expect((await launchedRun(env)).file.CLAUDE_CODE_OAUTH_TOKEN).toBe(
    PERSONAL_TOKEN,
  );
});

// --- failover ---------------------------------------------------------------------------------------------

test.each([
  ["a 5-hour limit", FIVE_HOUR],
  ["a weekly limit", WEEKLY],
])(
  "%s fails the run over once to the next subscription, in the same session",
  async (_name, limit) => {
    readings[PERSONAL_TOKEN] = { h5: 0.1, d7: 0.1 };
    readings[WORK_TOKEN] = { h5: 0.5, d7: 0.5 };
    const r = await launchedRun(poolEnv(["personal", "work"]));
    expect(r.file.CLAUDE_CODE_OAUTH_TOKEN).toBe(PERSONAL_TOKEN);
    await failWith(r, limit);

    await sessionOpened(2);
    const retry = wire.sessions[1];
    const file = envFileOf(wire, retry);
    expect(file).toMatchObject({
      SKY_CLAUDE_AUTH: "oauth",
      CLAUDE_CODE_OAUTH_TOKEN: WORK_TOKEN,
    });
    expect(JSON.stringify(file)).not.toContain(API_KEY);
    expect(retry?.env.SESSION_ID).toBe("sess-1");
    expect(runRow(String(retry?.env.RUN_ID))).toMatchObject({
      claudeCredential: "work",
      retryOf: r.run.id,
      agentId: r.agent.id,
    });
    expect(limitedUntil(db, "personal")).toBeDefined();
    expect(limitedUntil(db, "work")).toBeUndefined();
  },
);

test("failover goes in the pool's order, and a limited subscription is not gone on to", async () => {
  readings[PERSONAL_TOKEN] = { h5: 0.1, d7: 0.1 };
  readings[WORK_TOKEN] = { h5: 0.2, d7: 0.2 };
  readings[DEFAULT_TOKEN] = { h5: 0.3, d7: 0.3 };
  const r = await launchedRun(poolEnv(["personal", "work", "default"]));
  markLimited(db, "work", new Date(Date.now() + 3_600_000));
  await failWith(r, FIVE_HOUR);
  await sessionOpened(2);
  expect(tokenOfFile(envFileOf(wire, wire.sessions[1]))).toBe(DEFAULT_TOKEN);
});

test("each subscription is tried once and the chain ends on the API key", async () => {
  readings[PERSONAL_TOKEN] = { h5: 0.1, d7: 0.1 };
  readings[WORK_TOKEN] = { h5: 0.2, d7: 0.2 };
  const r1 = await launchedRun(poolEnv(["personal", "work"]));
  await failWith(r1, FIVE_HOUR);
  await sessionOpened(2);
  const r2 = {
    run: { id: String(wire.sessions[1]?.env.RUN_ID) },
    file: envFileOf(wire, wire.sessions[1]),
  };
  await failWith(r2 as Awaited<ReturnType<typeof launchedRun>>, WEEKLY);
  await sessionOpened(3);
  expect(credentialsUsed()).toEqual(["personal", "work", "api-key"]);
  const last = envFileOf(wire, wire.sessions[2]);
  expect(last).toMatchObject({
    SKY_CLAUDE_AUTH: "api-key",
    SKY_CLAUDE_API_KEY: API_KEY,
  });
  expect(last).not.toHaveProperty("CLAUDE_CODE_OAUTH_TOKEN");

  // a limit-shaped failure of the key's own run goes nowhere
  const waits = exitWaits();
  expect(waits).toBe(2);
  await postEvent(last.AGENT_TOKEN, {
    runId: wire.sessions[2]?.env.RUN_ID,
    type: "run.failed",
    payload: { error: FIVE_HOUR },
  });
  expect(exitWaits()).toBe(waits);
  expect(wire.sessions).toHaveLength(3);
  expect(runRow(String(wire.sessions[2]?.env.RUN_ID))?.retryOf).toBe(
    wire.sessions[1]?.env.RUN_ID,
  );
});

test("with no API key, the end of the pool is the failed run noting the earliest reset in UTC", async () => {
  buildApp({ anthropicApiKey: undefined });
  readings[PERSONAL_TOKEN] = { h5: 0.1, d7: 0.1 };
  readings[WORK_TOKEN] = { h5: 0.2, d7: 0.2 };
  const env = poolEnv(["personal", "work"]);
  const r1 = await launchedRun(env);
  const soon = weeklyLimit(2, 9);
  await failWith(r1, soon.text);
  await sessionOpened(2);
  const second = String(wire.sessions[1]?.env.RUN_ID);
  await postEvent(envFileOf(wire, wire.sessions[1]).AGENT_TOKEN, {
    runId: second,
    type: "run.failed",
    payload: { error: WEEKLY },
  });
  // the run's own error says so, with the command that moves the environment to Codex
  const error = failureOf(second);
  expect(error).toMatch(/^claude_unavailable: /);
  expect(error).toContain("pool is at its usage limit");
  expect(error).toContain(`earliest resets ${soon.at} (UTC)`);
  expect(error).toContain(`sky env set-runtime ${env} codex`);
  expect(exitWaits()).toBe(1);
  expect(wire.sessions).toHaveLength(2);
});

test("claudeFallback none ends the pool without spending the key", async () => {
  readings[PERSONAL_TOKEN] = { h5: 0.1, d7: 0.1 };
  const r = await launchedRun(
    poolEnv(["personal"], { claudeFallback: "none" }),
  );
  await failWith(r, FIVE_HOUR);
  expect(failureOf(r.run.id)).toMatch(
    /^claude_unavailable: every subscription in this environment's pool is at its usage limit.*fallback is off/,
  );
  expect(exitWaits()).toBe(0);
  expect(wire.sessions).toHaveLength(1);
});

// --- launch with the pool used up ------------------------------------------------------------------------

test("with every subscription limited, a pool launch goes to the API key", async () => {
  const env = poolEnv(["personal", "work"]);
  markLimited(db, "personal", new Date(Date.now() + 3_600_000));
  markLimited(db, "work", new Date(Date.now() + 7_200_000));
  const r = await launchedRun(env);
  expect(r.file).toMatchObject({
    SKY_CLAUDE_AUTH: "api-key",
    SKY_CLAUDE_API_KEY: API_KEY,
  });
  expect(runRow(r.run.id)?.claudeCredential).toBe("api-key");
  // each limited member was probed once; the stand-in answers neither, so both limits stand
  expect(probes.map((p) => p.token).sort()).toEqual(
    [PERSONAL_TOKEN, WORK_TOKEN].sort(),
  );
});

test("with every subscription's token refused, a pool launch goes to the API key", async () => {
  readings[PERSONAL_TOKEN] = "revoked";
  readings[WORK_TOKEN] = "revoked";
  const r = await launchedRun(poolEnv(["personal", "work"]));
  expect(r.file).toMatchObject({
    SKY_CLAUDE_AUTH: "api-key",
    SKY_CLAUDE_API_KEY: API_KEY,
  });
  expect(runRow(r.run.id)?.claudeCredential).toBe("api-key");
});

test("with every subscription limited and no key, the launch fails at once naming the earliest reset", async () => {
  buildApp({ anthropicApiKey: undefined });
  const env = poolEnv(["personal", "work"]);
  const soon = new Date(Date.now() + 3_600_000);
  markLimited(db, "personal", new Date(Date.now() + 7_200_000));
  markLimited(db, "work", soon);
  const res = await call(admin, "POST", "/v1/agents", {
    envId: env,
    prompt: "go",
  });
  const { run } = (await res.json()) as Launched;
  await vi.waitFor(() => expect(runRow(run.id)?.status).toBe("failed"));
  const error = failureOf(run.id);
  expect(error).toMatch(/^claude_unavailable: /);
  expect(error).toContain(soon.toISOString());
  expect(error).toContain(`sky env set-runtime ${env} codex`);
  expect(wire.sessions).toHaveLength(0);
});

// --- only a pool moves ---------------------------------------------------------------------------------------

test("an environment pinned to a subscription stays on it while it has room, and at its limit falls through to the Pool's order", async () => {
  readings[WORK_TOKEN] = { h5: 0, d7: 0 };
  readings[DEFAULT_TOKEN] = { h5: 0.9, d7: 0.9 };
  setWeight(db, "work", 50);
  const env = readyEnv({ claudeCredential: "personal" });
  const r = await launchedRun(env);
  expect(r.file.CLAUDE_CODE_OAUTH_TOKEN).toBe(PERSONAL_TOKEN);
  // with room, no pool and no probe
  expect(probes).toHaveLength(0);

  await failWith(r, FIVE_HOUR);
  await sessionOpened(2);
  // the retry goes to the highest-weighted account with room: work's 50 over default's 1
  expect(credentialsUsed()).toEqual(["personal", "work"]);

  // personal is limited now: the next launch is the Pool's, which probes and picks by weight times room
  const next = await launchedRun(env);
  expect(next.file.CLAUDE_CODE_OAUTH_TOKEN).toBe(WORK_TOKEN);
  expect(credentialsUsed()).toEqual(["personal", "work", "work"]);
  expect(probes.length).toBeGreaterThan(0);
});

test("a pinned subscription at its limit with the Pool's key switch off and no subscription left fails the launch, naming the earliest reset", async () => {
  buildApp({ anthropicApiKey: undefined });
  const env = readyEnv({ claudeCredential: "personal" });
  const soon = new Date(Date.now() + 3_600_000);
  markLimited(db, "personal", soon);
  markLimited(db, "default", new Date(soon.getTime() + 3_600_000));
  markLimited(db, "work", new Date(soon.getTime() + 7_200_000));
  const res = await call(admin, "POST", "/v1/agents", {
    envId: env,
    prompt: "go",
  });
  const { run } = (await res.json()) as Launched;
  await vi.waitFor(() => expect(runRow(run.id)?.status).toBe("failed"));
  expect(failureOf(run.id)).toMatch(/^claude_unavailable: /);
  expect(failureOf(run.id)).toContain(soon.toISOString());
  expect(wire.sessions).toHaveLength(0);
});

// --- the env API and the list ----------------------------------------------------------------------------------

test("an admin makes an environment a pool, with or without a list; leaving the pool drops the list", async () => {
  const id = readyEnv();
  const set = await call(admin, "PATCH", `/v1/environments/${id}`, {
    claudeCredential: "pool",
    claudePool: ["work", "personal"],
  });
  expect(await set.json()).toMatchObject({
    claudeCredential: "pool",
    claudePool: ["work", "personal"],
  });
  const all = await call(admin, "PATCH", `/v1/environments/${id}`, {
    claudePool: null,
  });
  expect(await all.json()).toMatchObject({
    claudeCredential: "pool",
    claudePool: null,
  });
  await call(admin, "PATCH", `/v1/environments/${id}`, {
    claudePool: ["work"],
  });
  const left = await call(admin, "PATCH", `/v1/environments/${id}`, {
    claudeCredential: "personal",
  });
  expect(await left.json()).toMatchObject({
    claudeCredential: "personal",
    claudePool: null,
  });
});

test("a pool list without the pool assignment, or naming a subscription the server lacks, is refused", async () => {
  const id = readyEnv();
  const noPool = await call(admin, "PATCH", `/v1/environments/${id}`, {
    claudePool: ["work"],
  });
  expect(noPool.status).toBe(400);
  expect(await noPool.json()).toMatchObject({
    error: { code: "invalid_pool" },
  });
  const unknown = await call(admin, "PATCH", `/v1/environments/${id}`, {
    claudeCredential: "pool",
    claudePool: ["work", "nobody"],
  });
  expect(unknown.status).toBe(400);
  const created = await call(admin, "POST", "/v1/environments", {
    name: "kru",
    repo: "acme/kru",
    setup: "true",
    claudeCredential: "pool",
    claudePool: ["personal"],
  });
  expect(created.status).toBe(202);
  expect(await created.json()).toMatchObject({
    claudeCredential: "pool",
    claudePool: ["personal"],
  });
});

test("a runs key can't make an environment a pool", async () => {
  const id = readyEnv();
  const minted = await call(admin, "POST", "/v1/keys", {
    name: "ci",
    role: "runs",
    environmentIds: [id],
  });
  const key = `Bearer ${CreatedApiKey.parse(await minted.json()).secret}`;
  const res = await call(key, "PATCH", `/v1/environments/${id}`, {
    claudeCredential: "pool",
  });
  expect(res.status).toBe(403);
});

test("a token variable named pool is refused by the config", () => {
  const result = loadConfig({
    SKY_API_KEY: "k".repeat(40),
    SPRITES_TOKEN: "t",
    DATA_DIR: "/d",
    CLAUDE_CODE_OAUTH_TOKEN: "x",
    PUBLIC_BASE_URL: "https://sky.example.com",
    WEBHOOK_SIGNING_KEY: "w".repeat(32),
    SECRET_ENCRYPTION_KEY: Buffer.alloc(32, 7).toString("base64"),
    CLAUDE_OAUTH_TOKEN_POOL: "never-echoed",
  });
  expect(result).toEqual({
    ok: false,
    message: expect.stringContaining("CLAUDE_OAUTH_TOKEN_POOL is invalid"),
  });
});

test("the credential list shows each subscription's last-seen usage and the pool environments that may use it", async () => {
  readings[PERSONAL_TOKEN] = { h5: 0.25, d7: 0.5 };
  readings[WORK_TOKEN] = { h5: 0.75, d7: 0.5 };
  const pooled = poolEnv(["personal", "work"], { name: "pooled" });
  poolEnv(["work"], { name: "narrow" });
  await launchedRun(pooled);
  const res = await call(admin, "GET", "/v1/claude-credentials");
  const data = ((await res.json()) as { data: Record<string, unknown>[] }).data;
  const by = (name: string) => data.find((c) => c.name === name);
  expect(by("personal")).toMatchObject({
    usage: {
      fiveHour: { utilization: 0.25 },
      sevenDay: { utilization: 0.5 },
    },
    poolEnvironments: [{ id: pooled, name: "pooled" }],
  });
  expect(by("work")?.poolEnvironments).toHaveLength(2);
  expect(by("default")).toMatchObject({ usage: null, poolEnvironments: [] });
  expect(by("api-key")).toMatchObject({ usage: null, poolEnvironments: [] });
  expect(JSON.stringify(data)).not.toContain(PERSONAL_TOKEN);
});

test("no token or key appears in the logs, events or API output of a pool run", async () => {
  // full room, like work's failed probe, and ahead of it by name
  readings[PERSONAL_TOKEN] = { h5: 0, d7: 0 };
  readings[WORK_TOKEN] = "broken";
  const r = await launchedRun(poolEnv(["personal", "work"]));
  await failWith(r, `${FIVE_HOUR} ${PERSONAL_TOKEN} ${WORK_TOKEN} ${API_KEY}`);
  await sessionOpened(2);
  const stored = JSON.stringify(db.select().from(events).all());
  const api = await (
    await call(admin, "GET", `/v1/agents/${r.agent.id}/runs/${r.run.id}`)
  ).text();
  // the log was written: lines about this very run are there to be searched
  const logged = logs.join("\n");
  expect(logged).toContain(
    "probing the usage of Claude credential work failed",
  );
  expect(logged).toContain(
    "Claude credential personal is at its 5-hour usage limit",
  );
  for (const value of [PERSONAL_TOKEN, WORK_TOKEN, API_KEY, DEFAULT_TOKEN]) {
    expect(stored).not.toContain(value);
    expect(api).not.toContain(value);
    expect(logs.join("\n")).not.toContain(value);
  }
});

/** Runs `change` while the retry of `failedId` waits for that run's runner to exit. */
function duringRetryWait(failedId: string, change: () => void) {
  const exec = wire.exec;
  wire.exec = (argv) => {
    // awaitRunnerExit's `bash -c <script> _ <pattern naming the run>`
    if (argv[0] === "bash" && argv[3] === "_" && argv[4]?.includes(failedId)) {
      change();
    }
    return exec(argv);
  };
}

const retryOf = (failedId: string) =>
  db
    .select()
    .from(runs)
    .where(eq(runs.retryOf, failedId as RunId))
    .get();

test("a pool environment switched to its own subscription while a retry waits retries on that one, not the next in the old pool", async () => {
  readings[PERSONAL_TOKEN] = { h5: 0.1, d7: 0.1 };
  readings[WORK_TOKEN] = { h5: 0.2, d7: 0.2 };
  const env = poolEnv(["personal", "work"]);
  const r = await launchedRun(env);
  duringRetryWait(r.run.id, () =>
    db
      .update(environments)
      .set({ claudeCredential: "default", claudePool: null })
      .where(eq(environments.id, env))
      .run(),
  );
  await failWith(r, FIVE_HOUR);
  await sessionOpened(2);
  expect(credentialsUsed()).toEqual(["personal", "default"]);
  expect(JSON.stringify(envFileOf(wire, wire.sessions[1]))).not.toContain(
    WORK_TOKEN,
  );
});

test("a pool member marked limited while a retry waits is not retried on: the retry goes to the next one that isn't", async () => {
  readings[PERSONAL_TOKEN] = { h5: 0.1, d7: 0.1 };
  readings[WORK_TOKEN] = { h5: 0.2, d7: 0.2 };
  readings[DEFAULT_TOKEN] = { h5: 0.3, d7: 0.3 };
  const env = poolEnv(["personal", "work", "default"]);
  const r = await launchedRun(env);
  duringRetryWait(r.run.id, () =>
    markLimited(db, "work", new Date(Date.now() + 3_600_000)),
  );
  await failWith(r, FIVE_HOUR);
  await sessionOpened(2);
  expect(credentialsUsed()).toEqual(["personal", "default"]);
  expect(JSON.stringify(envFileOf(wire, wire.sessions[1]))).not.toContain(
    WORK_TOKEN,
  );
});

test("a pool environment whose pool drops the next subscription while a retry waits does not retry on it", async () => {
  readings[PERSONAL_TOKEN] = { h5: 0.1, d7: 0.1 };
  readings[WORK_TOKEN] = { h5: 0.2, d7: 0.2 };
  readings[DEFAULT_TOKEN] = { h5: 0.3, d7: 0.3 };
  const env = poolEnv(["personal", "work"]);
  const r = await launchedRun(env);
  duringRetryWait(r.run.id, () =>
    db
      .update(environments)
      .set({ claudePool: ["personal", "default"] })
      .where(eq(environments.id, env))
      .run(),
  );
  await failWith(r, FIVE_HOUR);
  await sessionOpened(2);
  expect(credentialsUsed()).toEqual(["personal", "default"]);
});

test("an environment whose API key fallback is turned off while a retry waits does not retry on the key", async () => {
  // no other subscription has room, so the retry is on the key
  markLimited(db, "default", new Date(Date.now() + 3_600_000));
  markLimited(db, "work", new Date(Date.now() + 3_600_000));
  const env = readyEnv({ claudeCredential: "personal" });
  const r = await launchedRun(env);
  duringRetryWait(r.run.id, () =>
    db
      .update(environments)
      .set({ claudeFallback: "none" })
      .where(eq(environments.id, env))
      .run(),
  );
  await failWith(r, FIVE_HOUR);
  // the retry is refused as a fresh launch would be: personal is limited and the key is off
  await vi.waitFor(() => expect(retryOf(r.run.id)?.status).toBe("failed"));
  const retry = retryOf(r.run.id);
  expect(failureOf(String(retry?.id))).toMatch(/^claude_unavailable: /);
  expect(wire.sessions).toHaveLength(1);
});

test("a retry refused at launch records no credential, so its chain counts only what ran", async () => {
  markLimited(db, "default", new Date(Date.now() + 3_600_000));
  markLimited(db, "work", new Date(Date.now() + 3_600_000));
  const env = readyEnv({ claudeCredential: "personal" });
  const r = await launchedRun(env);
  duringRetryWait(r.run.id, () =>
    db
      .update(environments)
      .set({ claudeFallback: "none" })
      .where(eq(environments.id, env))
      .run(),
  );
  await failWith(r, FIVE_HOUR);
  await vi.waitFor(() => expect(retryOf(r.run.id)?.status).toBe("failed"));
  const retry = retryOf(r.run.id);
  expect(retry?.claudeCredential).toBeNull();
  expect(credentialsTried(db, String(retry?.id))).toEqual(
    new Set(["personal"]),
  );
});

test("a pool environment switched to a named subscription while its launch waits on the probes launches on that one", async () => {
  readings[PERSONAL_TOKEN] = { h5: 0.1, d7: 0.1 };
  readings[WORK_TOKEN] = { h5: 0.2, d7: 0.2 };
  const env = poolEnv(["personal", "work"]);
  duringProbe = () =>
    db
      .update(environments)
      .set({ claudeCredential: "default", claudePool: null })
      .where(eq(environments.id, env))
      .run();
  const r = await launchedRun(env);
  expect(r.file.CLAUDE_CODE_OAUTH_TOKEN).toBe(DEFAULT_TOKEN);
  expect(credentialsUsed()).toEqual(["default"]);
  expect(JSON.stringify(r.file)).not.toContain(PERSONAL_TOKEN);
});

test("a pool that drops its pick while the launch waits on the probes launches on another member", async () => {
  readings[PERSONAL_TOKEN] = { h5: 0.1, d7: 0.1 };
  readings[WORK_TOKEN] = { h5: 0.2, d7: 0.2 };
  const env = poolEnv(["personal", "work"]);
  duringProbe = () =>
    db
      .update(environments)
      .set({ claudePool: ["work"] })
      .where(eq(environments.id, env))
      .run();
  const r = await launchedRun(env);
  expect(r.file.CLAUDE_CODE_OAUTH_TOKEN).toBe(WORK_TOKEN);
  expect(credentialsUsed()).toEqual(["work"]);
});

test("a subscription already tried in a run's chain is not tried again, even once its limit has lifted", async () => {
  readings[PERSONAL_TOKEN] = { h5: 0.1, d7: 0.1 };
  readings[WORK_TOKEN] = { h5: 0.2, d7: 0.2 };
  const r1 = await launchedRun(poolEnv(["personal", "work"]));
  await failWith(r1, FIVE_HOUR);
  await sessionOpened(2);
  // personal's window resets while the retry on work runs
  markLimited(db, "personal", new Date(Date.now() - 1_000));
  await failWith(
    {
      run: { id: String(wire.sessions[1]?.env.RUN_ID) },
      file: envFileOf(wire, wire.sessions[1]),
    } as Awaited<ReturnType<typeof launchedRun>>,
    FIVE_HOUR,
  );
  await sessionOpened(3);
  expect(credentialsUsed()).toEqual(["personal", "work", "api-key"]);
});

test("a patch that doesn't name claudePool leaves an ordered pool's list as it is", async () => {
  const id = poolEnv(["work", "personal"]);
  for (const patch of [
    { claudeFallback: "none" },
    { claudeCredential: "pool", claudeFallback: "api-key" },
  ]) {
    const res = await call(admin, "PATCH", `/v1/environments/${id}`, patch);
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({
      claudeCredential: "pool",
      claudePool: ["work", "personal"],
    });
  }
  const reset = await call(admin, "PATCH", `/v1/environments/${id}`, {
    claudePool: null,
  });
  expect(reset.status).toBe(200);
  expect(await reset.json()).toMatchObject({ claudePool: null });
});

// --- Cloudflare's challenge on Claude's login -------------------------------------------------------------

const CHALLENGE =
  "Claude Code returned an error result: Failed to authenticate. API Error: 403 Attention Required! | Cloudflare";
const UPSTREAM_BLOCKED =
  "upstream_blocked: Anthropic's API answered with a Cloudflare challenge twice; retry later";
const CHALLENGE_DELAY_MS = 60_000;

/** Fakes only setTimeout, so the retry's delay can be stepped without freezing the clock or the sockets. */
const fakeDelay = () => vi.useFakeTimers({ toFake: ["setTimeout"] });

test("a Cloudflare challenge retries the run once on the same credential after the delay, in the same session", async () => {
  readings[PERSONAL_TOKEN] = { h5: 0.1, d7: 0.1 };
  readings[WORK_TOKEN] = { h5: 0.5, d7: 0.5 };
  const r = await launchedRun(poolEnv(["personal", "work"]));
  expect(tokenOfFile(r.file)).toBe(PERSONAL_TOKEN);
  fakeDelay();
  await failWith(r, CHALLENGE);
  // personal is limited while the retry waits: it still isn't moved to work
  markLimited(db, "personal", new Date(Date.now() + 3_600_000));

  await vi.advanceTimersByTimeAsync(CHALLENGE_DELAY_MS - 1);
  expect(wire.sessions).toHaveLength(1);
  await vi.advanceTimersByTimeAsync(1);
  await sessionOpened(2);

  const retry = wire.sessions[1];
  expect(tokenOfFile(envFileOf(wire, retry))).toBe(PERSONAL_TOKEN);
  expect(retry?.env.SESSION_ID).toBe("sess-1");
  expect(runRow(String(retry?.env.RUN_ID))).toMatchObject({
    claudeCredential: "personal",
    retryOf: r.run.id,
    agentId: r.agent.id,
  });
});

test("a Cloudflare challenge never marks a credential limited", async () => {
  readings[PERSONAL_TOKEN] = { h5: 0.1, d7: 0.1 };
  const r = await launchedRun(poolEnv(["personal", "work"]));
  fakeDelay();
  await failWith(r, CHALLENGE);
  await vi.advanceTimersByTimeAsync(CHALLENGE_DELAY_MS);
  await sessionOpened(2);
  expect(limitedUntil(db, "personal")).toBeUndefined();
  expect(limitedUntil(db, "work")).toBeUndefined();
  expect(limitedUntil(db, "default")).toBeUndefined();
});

const UNRELATED_FAILURE =
  "Failed to authenticate. API Error: 401 invalid x-api-key";

test("a retry that meets the challenge again fails upstream_blocked and is not retried", async () => {
  readings[PERSONAL_TOKEN] = { h5: 0.1, d7: 0.1 };
  const r = await launchedRun(poolEnv(["personal", "work"]));
  fakeDelay();
  await failWith(r, CHALLENGE);
  await vi.advanceTimersByTimeAsync(CHALLENGE_DELAY_MS);
  await sessionOpened(2);
  // the first retry asked its sprite whether the runner exited, so this read is live
  const waits = exitWaits();
  expect(waits).toBeGreaterThan(0);

  const retryId = await failSession(1, CHALLENGE);
  // a retry of this failure would ask the same before it launched: the count can't move
  expect(exitWaits()).toBe(waits);
  await vi.advanceTimersByTimeAsync(10 * CHALLENGE_DELAY_MS);
  expect(exitWaits()).toBe(waits);

  expect(runError(db, retryId as RunId)).toBe(UPSTREAM_BLOCKED);
  expect(runRow(retryId)?.status).toBe("failed");
  expect(retryOf(retryId)).toBeUndefined();
  expect(wire.sessions).toHaveLength(2);
  expect(limitedUntil(db, "personal")).toBeUndefined();
});

test("a challenge retry that fails some other way keeps that error and is not retried", async () => {
  readings[PERSONAL_TOKEN] = { h5: 0.1, d7: 0.1 };
  const r = await launchedRun(poolEnv(["personal", "work"]));
  fakeDelay();
  await failWith(r, CHALLENGE);
  await vi.advanceTimersByTimeAsync(CHALLENGE_DELAY_MS);
  await sessionOpened(2);
  const waits = exitWaits();
  expect(waits).toBeGreaterThan(0);

  const retryId = await failSession(1, UNRELATED_FAILURE);
  await vi.advanceTimersByTimeAsync(10 * CHALLENGE_DELAY_MS);

  expect(runError(db, retryId as RunId)).toBe(UNRELATED_FAILURE);
  expect(exitWaits()).toBe(waits);
  expect(wire.sessions).toHaveLength(2);
});

test("a challenge on a usage-limit retry keeps its error and gets its one challenge retry", async () => {
  readings[PERSONAL_TOKEN] = { h5: 0.1, d7: 0.1 };
  readings[WORK_TOKEN] = { h5: 0.5, d7: 0.5 };
  const r = await launchedRun(poolEnv(["personal", "work"]));
  fakeDelay();
  await failWith(r, FIVE_HOUR);
  await vi.advanceTimersByTimeAsync(0);
  await sessionOpened(2);
  expect(credentialsUsed()).toEqual(["personal", "work"]);

  const challenged = await failSession(1, CHALLENGE);
  expect(runError(db, challenged as RunId)).toBe(CHALLENGE);
  await vi.advanceTimersByTimeAsync(CHALLENGE_DELAY_MS);
  await sessionOpened(3);

  expect(credentialsUsed()).toEqual(["personal", "work", "work"]);
  expect(retryOf(challenged)?.id).toBe(String(wire.sessions[2]?.env.RUN_ID));
  expect(limitedUntil(db, "work")).toBeUndefined();
});

test.each([
  [
    "another authentication failure",
    "Failed to authenticate. API Error: 401 invalid x-api-key",
  ],
  [
    "a 403 that is not Cloudflare's",
    "Failed to authenticate. API Error: 403 Forbidden",
  ],
])("%s is not retried", async (_name, error) => {
  const r = await launchedRun(poolEnv(["personal", "work"]));
  fakeDelay();
  await failWith(r, error);
  await vi.advanceTimersByTimeAsync(10 * CHALLENGE_DELAY_MS);
  expect(wire.sessions).toHaveLength(1);
  expect(exitWaits()).toBe(0);
  expect(runError(db, r.run.id as RunId)).toBe(error);
});

test("a usage limit still marks the subscription limited and fails over at once, with no delay", async () => {
  readings[PERSONAL_TOKEN] = { h5: 0.1, d7: 0.1 };
  readings[WORK_TOKEN] = { h5: 0.5, d7: 0.5 };
  const r = await launchedRun(poolEnv(["personal", "work"]));
  fakeDelay();
  await failWith(r, FIVE_HOUR);
  await vi.advanceTimersByTimeAsync(0);
  await sessionOpened(2);
  expect(tokenOfFile(envFileOf(wire, wire.sessions[1]))).toBe(WORK_TOKEN);
  expect(limitedUntil(db, "personal")).toBeDefined();
});

/** Fails the run of the `index`th launched session with `error`; its run id. */
async function failSession(index: number, error: string) {
  const session = wire.sessions[index];
  const runId = String(session?.env.RUN_ID);
  const res = await postEvent(envFileOf(wire, session).AGENT_TOKEN, {
    runId,
    type: "run.failed",
    payload: { error },
  });
  expect(res.status).toBe(201);
  return runId;
}

test("stopping the agent while a challenge retry waits cancels the retry", async () => {
  readings[PERSONAL_TOKEN] = { h5: 0.1, d7: 0.1 };
  const r = await launchedRun(poolEnv(["personal", "work"]));
  fakeDelay();
  await failWith(r, CHALLENGE);
  const stop = await call(admin, "POST", `/v1/agents/${r.agent.id}/stop`);
  expect(stop.status).toBe(200);
  expect(await stop.json()).toMatchObject({ run: null });

  await vi.advanceTimersByTimeAsync(10 * CHALLENGE_DELAY_MS);

  expect(wire.sessions).toHaveLength(1);
  expect(exitWaits()).toBe(0);
  expect(retryOf(r.run.id)).toBeUndefined();
  expect(logs.join("\n")).toContain(
    `${r.run.id} is not retried: its agent was stopped`,
  );
});

test("a follow-up sent while a challenge retry waits supersedes the retry, even once it has ended", async () => {
  readings[PERSONAL_TOKEN] = { h5: 0.1, d7: 0.1 };
  const r = await launchedRun(poolEnv(["personal", "work"]));
  fakeDelay();
  await failWith(r, CHALLENGE);
  // the follow-up execs on the sprite first, and the stub streams its frames on faked timers:
  // waiting on the state steps them (a few ms each), where awaiting the response would not
  let followUpStatus: number | undefined;
  void Promise.resolve(
    call(admin, "POST", `/v1/agents/${r.agent.id}/runs`, {
      prompt: "now rename the helper",
    }),
  ).then((res) => {
    followUpStatus = res.status;
  });
  await vi.waitFor(() => expect(followUpStatus).toBe(202));
  await sessionOpened(2);
  const token = envFileOf(wire, wire.sessions[1]).AGENT_TOKEN;
  const followUpId = String(wire.sessions[1]?.env.RUN_ID);
  await postEvent(token, {
    runId: followUpId,
    type: "run.started",
    payload: { sessionId: "sess-1" },
  });
  const finished = await postEvent(token, {
    runId: followUpId,
    type: "run.finished",
    payload: {
      summary: "renamed",
      usage: {
        inputTokens: 1,
        outputTokens: 1,
        costUsd: 0,
        turns: 1,
        durationMs: 1,
      },
    },
  });
  expect(finished.status).toBe(201);

  await vi.advanceTimersByTimeAsync(10 * CHALLENGE_DELAY_MS);

  // the drop is decided after the failed runner's exit wait: waiting on its log is waiting on that
  await vi.waitFor(() =>
    expect(logs.join("\n")).toContain(
      `${r.run.id} is not retried: its agent has a newer run`,
    ),
  );
  expect(wire.sessions).toHaveLength(2);
  expect(retryOf(r.run.id)).toBeUndefined();
});

test.each([
  ["reassigned to a pool without its credential", { claudePool: ["work"] }],
  [
    "reassigned to another subscription",
    { claudeCredential: "work", claudePool: null },
  ],
  [
    "no longer ready",
    { status: "failed" as const, failureStep: "create" as const },
  ],
])(
  "an environment %s while a challenge retry waits gets no retry, and nothing is marked limited",
  async (_name, change) => {
    readings[PERSONAL_TOKEN] = { h5: 0.1, d7: 0.1 };
    readings[WORK_TOKEN] = { h5: 0.5, d7: 0.5 };
    const env = poolEnv(["personal", "work"]);
    const r = await launchedRun(env);
    fakeDelay();
    await failWith(r, CHALLENGE);
    db.update(environments).set(change).where(eq(environments.id, env)).run();

    await vi.advanceTimersByTimeAsync(10 * CHALLENGE_DELAY_MS);

    expect(wire.sessions).toHaveLength(1);
    expect(retryOf(r.run.id)).toBeUndefined();
    expect(limitedUntil(db, "personal")).toBeUndefined();
    expect(limitedUntil(db, "work")).toBeUndefined();
    expect(logs.join("\n")).toContain(`${r.run.id} is not retried`);
  },
);

test("a challenge after a usage limit that followed a challenge fails upstream_blocked and is not retried", async () => {
  readings[PERSONAL_TOKEN] = { h5: 0.1, d7: 0.1 };
  readings[WORK_TOKEN] = { h5: 0.5, d7: 0.5 };
  const r = await launchedRun(poolEnv(["personal", "work"]));
  fakeDelay();
  await failWith(r, CHALLENGE);
  await vi.advanceTimersByTimeAsync(CHALLENGE_DELAY_MS);
  await sessionOpened(2);
  await failSession(1, FIVE_HOUR);
  await vi.advanceTimersByTimeAsync(0);
  await sessionOpened(3);
  expect(credentialsUsed()).toEqual(["personal", "personal", "work"]);

  // two retries so far, each past its runner-exit wait: a third would add one before it launched
  const waits = exitWaits();
  expect(waits).toBeGreaterThanOrEqual(2);

  const last = await failSession(2, CHALLENGE);
  expect(exitWaits()).toBe(waits);
  await vi.advanceTimersByTimeAsync(10 * CHALLENGE_DELAY_MS);
  expect(exitWaits()).toBe(waits);

  expect(runError(db, last as RunId)).toBe(UPSTREAM_BLOCKED);
  expect(wire.sessions).toHaveLength(3);
  expect(retryOf(last)).toBeUndefined();
});

test.each([
  ["assigned the API key", () => readyEnv({ claudeCredential: "api-key" })],
  [
    "in a pool whose subscriptions are all limited",
    () => {
      const env = poolEnv(["personal", "work"]);
      markLimited(db, "personal", new Date(Date.now() + 3_600_000));
      markLimited(db, "work", new Date(Date.now() + 7_200_000));
      return env;
    },
  ],
])(
  "a challenge on a run on the API key (%s) retries on the key and marks nothing limited",
  async (_name, makeEnv) => {
    const r = await launchedRun(makeEnv());
    expect(r.file).toMatchObject({
      SKY_CLAUDE_AUTH: "api-key",
      SKY_CLAUDE_API_KEY: API_KEY,
    });
    const limits = () =>
      ["default", "personal", "work"].map((name) =>
        limitedUntil(db, name)?.getTime(),
      );
    const before = limits();
    fakeDelay();
    await failWith(r, CHALLENGE);
    await vi.advanceTimersByTimeAsync(CHALLENGE_DELAY_MS);
    await sessionOpened(2);

    const retry = wire.sessions[1];
    expect(envFileOf(wire, retry)).toMatchObject({
      SKY_CLAUDE_AUTH: "api-key",
      SKY_CLAUDE_API_KEY: API_KEY,
    });
    expect(runRow(String(retry?.env.RUN_ID))).toMatchObject({
      claudeCredential: "api-key",
      retryOf: r.run.id,
    });
    expect(limits()).toEqual(before);
  },
);

/** The error of the `run.failed` frame on the run's event stream, as a consumer receives it. */
async function streamedFailure(agentId: string, runId: string) {
  const res = await call(
    admin,
    "GET",
    `/v1/agents/${agentId}/runs/${runId}/stream`,
  );
  expect(res.status).toBe(200);
  const reader = sseReader(res);
  for (let frame = await reader.event(); frame; frame = await reader.event()) {
    if (frame.event === "run.failed") {
      return (JSON.parse(frame.data ?? "{}") as { payload: { error: string } })
        .payload.error;
    }
  }
  return undefined;
}

test("the event stream carries the first run's raw challenge and the retry's upstream_blocked", async () => {
  readings[PERSONAL_TOKEN] = { h5: 0.1, d7: 0.1 };
  const r = await launchedRun(poolEnv(["personal", "work"]));
  fakeDelay();
  await failWith(r, CHALLENGE);
  await vi.advanceTimersByTimeAsync(CHALLENGE_DELAY_MS);
  await sessionOpened(2);
  const retryId = await failSession(1, CHALLENGE);

  expect(await streamedFailure(r.agent.id, r.run.id)).toBe(CHALLENGE);
  expect(await streamedFailure(r.agent.id, retryId)).toBe(UPSTREAM_BLOCKED);
});

// --- weights ----------------------------------------------------------------------------------------

const setWeights = async (weights: Record<string, number>) => {
  for (const [name, weight] of Object.entries(weights)) {
    const res = await call(
      admin,
      "PUT",
      `/v1/claude-credentials/${name}/weight`,
      { weight },
    );
    expect(res.status).toBe(200);
  }
};

/** personal and work weigh 4, default 3; default has the most headroom, work more than personal. */
const weighted = async () => {
  readings[DEFAULT_TOKEN] = { h5: 0, d7: 0 };
  readings[PERSONAL_TOKEN] = { h5: 0.6, d7: 0.1 };
  readings[WORK_TOKEN] = { h5: 0.3, d7: 0.1 };
  await setWeights({ personal: 4, work: 4, default: 3 });
};

test("weight times room decides: a lower weight with enough more room beats a higher one, and within a weight the most room wins", async () => {
  await weighted();
  // default 3 x 1 over work 4 x 0.7
  const r = await launchedRun(poolEnv(["default", "personal", "work"]));
  expect(runRow(r.run.id)?.claudeCredential).toBe("default");
  // default 3 x 0.5 under work 4 x 0.7
  readings[DEFAULT_TOKEN] = { h5: 0.5, d7: 0.1 };
  db.delete(claudeUsage).run();
  const second = await launchedRun(poolEnv(["default", "personal", "work"]));
  expect(runRow(second.run.id)?.claudeCredential).toBe("work");
  // personal 4 x 0.4 over work 4 x 0.1 and default 3 x 0.5
  readings[WORK_TOKEN] = { h5: 0.9, d7: 0.1 };
  db.delete(claudeUsage).run();
  const third = await launchedRun(poolEnv(["default", "personal", "work"]));
  expect(runRow(third.run.id)?.claudeCredential).toBe("personal");
});

test("the lower weight is picked once both higher ones are limited", async () => {
  await weighted();
  // a limited member is probed too: it stays out only while its probe shows it full
  readings[PERSONAL_TOKEN] = { h5: 1, d7: 0.1 };
  readings[WORK_TOKEN] = { h5: 1, d7: 0.1 };
  markLimited(db, "personal", new Date(Date.now() + 3_600_000));
  markLimited(db, "work", new Date(Date.now() + 3_600_000));
  const r = await launchedRun(poolEnv(["default", "personal", "work"]));
  expect(runRow(r.run.id)?.claudeCredential).toBe("default");
});

test("the lower weight is picked once both higher ones are refused", async () => {
  await weighted();
  readings[PERSONAL_TOKEN] = "revoked";
  readings[WORK_TOKEN] = "revoked";
  const r = await launchedRun(poolEnv(["default", "personal", "work"]));
  expect(runRow(r.run.id)?.claudeCredential).toBe("default");
});

test("with no weights set the most headroom still decides, and clearing weights goes back to it", async () => {
  readings[DEFAULT_TOKEN] = { h5: 0.1, d7: 0.1 };
  readings[PERSONAL_TOKEN] = { h5: 0.6, d7: 0.1 };
  readings[WORK_TOKEN] = { h5: 0.3, d7: 0.1 };
  const first = await launchedRun(poolEnv());
  expect(runRow(first.run.id)?.claudeCredential).toBe("default");
  await setWeights({ personal: 5 });
  db.delete(claudeUsage).run();
  const weighted = await launchedRun(poolEnv());
  expect(runRow(weighted.run.id)?.claudeCredential).toBe("personal");
  const cleared = await call(
    admin,
    "DELETE",
    "/v1/claude-credentials/personal/weight",
  );
  expect(await cleared.json()).toEqual({
    name: "personal",
    weight: 1,
    wasSet: true,
  });
  db.delete(claudeUsage).run();
  const after = await launchedRun(poolEnv());
  expect(runRow(after.run.id)?.claudeCredential).toBe("default");
});

test("a retry after a usage limit moves to the next member by weight, not by the pool's order", async () => {
  readings[DEFAULT_TOKEN] = { h5: 0.1, d7: 0.1 };
  readings[PERSONAL_TOKEN] = { h5: 0.2, d7: 0.1 };
  readings[WORK_TOKEN] = { h5: 0.3, d7: 0.1 };
  await setWeights({ work: 5, personal: 5, default: 2 });
  const r = await launchedRun(poolEnv(["default", "personal", "work"]));
  expect(runRow(r.run.id)?.claudeCredential).toBe("personal");
  await failWith(r, FIVE_HOUR);
  await sessionOpened(2);
  // default heads the list and has the most headroom, but work weighs more
  expect(tokenOfFile(envFileOf(wire, wire.sessions[1]))).toBe(WORK_TOKEN);
  expect(credentialsUsed()).toEqual(["personal", "work"]);
});

test("the credential list shows each subscription's weight, 1 when unset, and none for an API key", async () => {
  await setWeights({ work: 7 });
  const res = await call(admin, "GET", "/v1/claude-credentials");
  const data = ((await res.json()) as { data: Record<string, unknown>[] }).data;
  const weights = Object.fromEntries(data.map((c) => [c.name, c.weight]));
  expect(weights).toEqual({
    default: 1,
    personal: 1,
    work: 7,
    "api-key": null,
  });
});

test("weights are set and cleared by the admin key only, and a bad weight is refused", async () => {
  const id = readyEnv();
  const minted = await call(admin, "POST", "/v1/keys", {
    name: "ci",
    role: "runs",
    environmentIds: [id],
  });
  const key = `Bearer ${CreatedApiKey.parse(await minted.json()).secret}`;
  expect(
    (
      await call(key, "PUT", "/v1/claude-credentials/work/weight", {
        weight: 3,
      })
    ).status,
  ).toBe(403);
  expect(
    (await call(key, "DELETE", "/v1/claude-credentials/work/weight")).status,
  ).toBe(403);
  for (const weight of [0, 101, 2.5, "3", null]) {
    expect(
      (
        await call(admin, "PUT", "/v1/claude-credentials/work/weight", {
          weight,
        })
      ).status,
    ).toBe(400);
  }
  expect(
    (await call(admin, "PUT", "/v1/claude-credentials/work/weight", {})).status,
  ).toBe(400);
  const none = await call(
    admin,
    "DELETE",
    "/v1/claude-credentials/work/weight",
  );
  expect(await none.json()).toEqual({ name: "work", weight: 1, wasSet: false });
});

test("a weight on a name the server holds no credential for is refused naming the credentials held; an API key's is accepted like a subscription's", async () => {
  for (const name of ["nope", "api-key%3Amissing"]) {
    for (const method of ["PUT", "DELETE"]) {
      const res = await call(
        admin,
        method,
        `/v1/claude-credentials/${name}/weight`,
        method === "PUT" ? { weight: 2 } : undefined,
      );
      expect(res.status).toBe(404);
      const message = ((await res.json()) as { error: { message: string } })
        .error.message;
      expect(message).toContain("default, personal, work");
    }
  }
  expect(
    db.$client.prepare("select count(*) as n from claude_weights").get(),
  ).toEqual({
    n: 0,
  });
});

const putWeight = (name: string, body: unknown) =>
  call(admin, "PUT", `/v1/claude-credentials/${name}/weight`, body);

const listedWeight = async (name: string) => {
  const res = await call(admin, "GET", "/v1/claude-credentials");
  const data = ((await res.json()) as { data: Record<string, unknown>[] }).data;
  return data.find((c) => c.name === name)?.weight;
};

test("a set weight is echoed, a second one replaces it, and clearing returns the list to 1", async () => {
  const first = await putWeight("work", { weight: 4 });
  expect(first.status).toBe(200);
  expect(await first.json()).toMatchObject({ name: "work", weight: 4 });
  expect(await listedWeight("work")).toBe(4);
  const second = await putWeight("work", { weight: 5 });
  expect(await second.json()).toMatchObject({ name: "work", weight: 5 });
  expect(await listedWeight("work")).toBe(5);
  const cleared = await call(
    admin,
    "DELETE",
    "/v1/claude-credentials/work/weight",
  );
  expect(await cleared.json()).toEqual({
    name: "work",
    weight: 1,
    wasSet: true,
  });
  expect(await listedWeight("work")).toBe(1);
  expect(await listedWeight("api-key")).toBeNull();
});

test("weightChangedAt is when a subscription's weight was last set: null with none, moved by each PUT, null again once cleared, and null for an API key", async () => {
  const changedAt = async (name: string) => {
    const res = await call(admin, "GET", "/v1/claude-credentials");
    const data = ((await res.json()) as { data: Record<string, unknown>[] })
      .data;
    return data.find((c) => c.name === name)?.weightChangedAt;
  };
  vi.useFakeTimers({ toFake: ["Date"] });
  expect(await changedAt("work")).toBeNull();
  vi.setSystemTime(new Date("2026-12-01T10:00:00.000Z"));
  await putWeight("work", { weight: 4 });
  expect(await changedAt("work")).toBe("2026-12-01T10:00:00.000Z");
  expect(await changedAt("personal")).toBeNull();
  vi.setSystemTime(new Date("2026-12-01T11:30:00.000Z"));
  await putWeight("work", { weight: 5 });
  expect(await changedAt("work")).toBe("2026-12-01T11:30:00.000Z");
  await call(admin, "DELETE", "/v1/claude-credentials/work/weight");
  expect(await changedAt("work")).toBeNull();
  expect(await changedAt("api-key")).toBeNull();
});

test("weights 1 and 100 are accepted", async () => {
  for (const weight of [1, 100]) {
    const res = await putWeight("personal", { weight });
    expect(res.status).toBe(200);
    expect(await listedWeight("personal")).toBe(weight);
  }
});

test("a weight body with an unknown key, or a fractional weight, is refused and sets nothing", async () => {
  for (const body of [{ weight: 3, extra: true }, { weight: 1.5 }]) {
    expect((await putWeight("work", body)).status).toBe(400);
  }
  expect(await listedWeight("work")).toBe(1);
});

test("a high-weight subscription outside the environment's pool is picked neither at launch nor on retry", async () => {
  readings[DEFAULT_TOKEN] = { h5: 0.1, d7: 0.1 };
  readings[PERSONAL_TOKEN] = { h5: 0.2, d7: 0.1 };
  readings[WORK_TOKEN] = { h5: 0, d7: 0 };
  await setWeights({ work: 9, default: 2, personal: 2 });
  const r = await launchedRun(poolEnv(["default", "personal"]));
  expect(runRow(r.run.id)?.claudeCredential).toBe("default");
  await failWith(r, FIVE_HOUR);
  await sessionOpened(2);
  expect(credentialsUsed()).toEqual(["default", "personal"]);
});

test("a retry falls past a limited higher-weight member to a lower one", async () => {
  readings[DEFAULT_TOKEN] = { h5: 0.1, d7: 0.1 };
  readings[PERSONAL_TOKEN] = { h5: 1, d7: 0.1 };
  readings[WORK_TOKEN] = { h5: 0.1, d7: 0.1 };
  await setWeights({ work: 5, personal: 4, default: 2 });
  markLimited(db, "personal", new Date(Date.now() + 3_600_000));
  const r = await launchedRun(poolEnv(["default", "personal", "work"]));
  expect(runRow(r.run.id)?.claudeCredential).toBe("work");
  await failWith(r, FIVE_HOUR);
  await sessionOpened(2);
  expect(credentialsUsed()).toEqual(["work", "default"]);
});

test("a retry among members of equal weight and room takes them by name, not the pool's order", async () => {
  readings[DEFAULT_TOKEN] = { h5: 0.4, d7: 0.1 };
  readings[WORK_TOKEN] = { h5: 0.4, d7: 0.1 };
  readings[PERSONAL_TOKEN] = { h5: 0, d7: 0 };
  await setWeights({ work: 3, default: 3, personal: 3 });
  const r = await launchedRun(poolEnv(["work", "default", "personal"]));
  expect(runRow(r.run.id)?.claudeCredential).toBe("personal");
  await failWith(r, FIVE_HOUR);
  await sessionOpened(2);
  expect(credentialsUsed()).toEqual(["personal", "default"]);
});

test("at launch, equal weight and equal room go by name, whatever the pool's order", async () => {
  for (const token of [DEFAULT_TOKEN, PERSONAL_TOKEN, WORK_TOKEN]) {
    readings[token] = { h5: 0.2, d7: 0.1 };
  }
  const first = await launchedRun(poolEnv(["work", "personal", "default"]));
  expect(runRow(first.run.id)?.claudeCredential).toBe("default");
  db.delete(claudeUsage).run();
  const second = await launchedRun(poolEnv(["personal", "work"]));
  expect(runRow(second.run.id)?.claudeCredential).toBe("personal");
});

test("a retry among members of equal weight takes the one with more headroom, ahead of the pool's order", async () => {
  readings[PERSONAL_TOKEN] = { h5: 0, d7: 0 };
  readings[WORK_TOKEN] = { h5: 0.5, d7: 0.1 };
  readings[DEFAULT_TOKEN] = { h5: 0.2, d7: 0.1 };
  await setWeights({ work: 3, default: 3, personal: 3 });
  const r = await launchedRun(poolEnv(["personal", "work", "default"]));
  expect(runRow(r.run.id)?.claudeCredential).toBe("personal");
  await failWith(r, FIVE_HOUR);
  await sessionOpened(2);
  expect(credentialsUsed()).toEqual(["personal", "default"]);
});

test("a retry counts a member with no stored reading as full room, ahead of one low on room", async () => {
  readings[PERSONAL_TOKEN] = { h5: 0, d7: 0 };
  readings[WORK_TOKEN] = { h5: 0.9, d7: 0.1 };
  await setWeights({ personal: 2 });
  const r = await launchedRun(poolEnv(["personal", "default", "work"]));
  expect(runRow(r.run.id)?.claudeCredential).toBe("personal");
  // default was probed at launch and answered nothing, so it has no reading
  expect(storedUsage(db, "default")).toBeUndefined();
  await failWith(r, FIVE_HOUR);
  await sessionOpened(2);
  expect(credentialsUsed()).toEqual(["personal", "default"]);
});

/** default keeps an old reading of no use, too old to reuse, so the launch probes it afresh. */
const staleUnusedDefault = () =>
  db
    .insert(claudeUsage)
    .values({
      credential: "default",
      fiveHourUtilization: 0,
      sevenDayUtilization: 0,
      probedAt: new Date(Date.now() - 5 * 60_000 - 1_000).toISOString(),
    })
    .run();

test("a retry skips a member whose token was refused, however little its older reading used", async () => {
  staleUnusedDefault();
  readings[DEFAULT_TOKEN] = "revoked";
  readings[PERSONAL_TOKEN] = { h5: 0, d7: 0 };
  readings[WORK_TOKEN] = { h5: 0.9, d7: 0.1 };
  const r = await launchedRun(poolEnv(["personal", "default", "work"]));
  expect(runRow(r.run.id)?.claudeCredential).toBe("personal");
  await failWith(r, FIVE_HOUR);
  await sessionOpened(2);
  expect(credentialsUsed()).toEqual(["personal", "work"]);
});

test("a retry counts a member whose probe failed as full room, not by its older, higher reading", async () => {
  db.insert(claudeUsage)
    .values({
      credential: "default",
      fiveHourUtilization: 0.95,
      sevenDayUtilization: 0,
      probedAt: new Date(Date.now() - 5 * 60_000 - 1_000).toISOString(),
    })
    .run();
  readings[DEFAULT_TOKEN] = "broken";
  readings[PERSONAL_TOKEN] = { h5: 0, d7: 0 };
  readings[WORK_TOKEN] = { h5: 0.9, d7: 0.1 };
  await setWeights({ personal: 2 });
  const r = await launchedRun(poolEnv(["personal", "default", "work"]));
  expect(runRow(r.run.id)?.claudeCredential).toBe("personal");
  await failWith(r, FIVE_HOUR);
  await sessionOpened(2);
  // by its older reading default would leave 0.05, under work's 0.1
  expect(credentialsUsed()).toEqual(["personal", "default"]);
});

test("a stored weight for a subscription the server no longer holds can be cleared, and nothing stored for one it doesn't hold is a 404", async () => {
  setWeight(db, "gone", 6);
  const cleared = await call(
    admin,
    "DELETE",
    "/v1/claude-credentials/gone/weight",
  );
  expect(cleared.status).toBe(200);
  expect(await cleared.json()).toEqual({
    name: "gone",
    weight: 1,
    wasSet: true,
  });
  const again = await call(
    admin,
    "DELETE",
    "/v1/claude-credentials/gone/weight",
  );
  expect(again.status).toBe(404);
  expect(
    db.$client.prepare("select count(*) as n from claude_weights").get(),
  ).toEqual({ n: 0 });
});

test("the pool-validation message names the subscriptions the server holds, the default token always among them", () => {
  expect(poolProblem(config, "pool", ["personal", "work"])).toBeUndefined();
  const bare = testConfig({ claudeOauthTokens: {} });
  expect(poolProblem(bare, "pool", ["gone"])).toBe(
    'the pool names "gone", which this server holds no subscription token for; it has: default',
  );
});

// --- API keys ranked in the pool -------------------------------------------------------------------------------

const BACKUP_KEY = "anthropic-api-key-opaque-5";
const KEYED: Partial<Config> = { anthropicApiKeys: { backup: BACKUP_KEY } };

/** A probe that answers from what each test sets: never probes, reports these as failed or refused. */
const fakeProbe = (failed: string[] = [], refused: string[] = []): UsageProbe =>
  ({
    refresh: async () => {},
    failedRecently: (name: string) =>
      failed.includes(name) || refused.includes(name),
    refusedRecently: (name: string) => refused.includes(name),
  }) as unknown as UsageProbe;

/** Stores a fresh reading of `used` for each subscription named. */
const used = (scores: Record<string, number>) => {
  for (const [credential, score] of Object.entries(scores)) {
    db.insert(claudeUsage)
      .values({
        credential,
        fiveHourUtilization: score,
        sevenDayUtilization: 0,
        probedAt: new Date().toISOString(),
      })
      .run();
  }
};

const inAnHour = () => new Date(Date.now() + 3_600_000);

const pick = async (
  env: Partial<PoolAssignment> = {},
  {
    probe = fakeProbe(),
    out = [] as string[],
  }: { probe?: UsageProbe; out?: string[] } = {},
) =>
  (
    await resolvePoolAuth(
      {
        db,
        config,
        usage: probe,
        credit: { outOfCredit: (c) => out.includes(c) },
      },
      {
        claudeCredential: "pool",
        claudeFallback: "api-key",
        claudePool: null,
        ...env,
      },
    )
  ).credential;

const nextPick = (
  tried: string[],
  env: Partial<PoolAssignment> = {},
  out: string[] = [],
) =>
  nextInPool(
    {
      db,
      config,
      usage: fakeProbe(),
      credit: { outOfCredit: (c) => out.includes(c) },
    },
    {
      claudeCredential: "pool",
      claudeFallback: "api-key",
      claudePool: null,
      ...env,
    },
    new Set(tried),
  );

test("with API keys held but none ranked, every pool pick is the one it was without them", async () => {
  buildApp(KEYED);
  // most headroom
  used({ default: 0.9, personal: 0.8, work: 0.5 });
  expect(await pick()).toBe("work");
  // a limited one skipped however much headroom it has
  markLimited(db, "work", inAnHour());
  expect(await pick()).toBe("personal");
  db.delete(claudeUsage).run();
  // a refused token left out, a failed probe counted as full room
  expect(
    await pick(
      { claudePool: ["personal", "default"] },
      { probe: fakeProbe(["default"], ["personal"]) },
    ),
  ).toBe("default");
  // a tie goes by name, not the pool's order
  used({ personal: 0.3, default: 0.3 });
  expect(await pick({ claudePool: ["personal", "default"] })).toBe("default");
  expect(await pick({ claudePool: ["default", "personal"] })).toBe("default");
  // weight times room: default 3 x 0.5 over personal 1 x 0.9
  setWeight(db, "default", 3);
  db.delete(claudeUsage).run();
  used({ default: 0.5, personal: 0.1 });
  expect(await pick()).toBe("default");
  // with every subscription out, the first key with credit
  markLimited(db, "default", inAnHour());
  markLimited(db, "personal", inAnHour());
  expect(await pick()).toBe("api-key");
  expect(await pick({}, { out: ["api-key"] })).toBe("api-key:backup");
  // the same on a retry
  expect(nextPick(["default"])).toBe("api-key");
  expect(nextPick(["default", "api-key"])).toBe("api-key:backup");
  expect(nextPick(["default"], {}, ["api-key", "api-key:backup"])).toBe(
    undefined,
  );
  expect(nextPick(["default"], { claudeFallback: "none" })).toBe(undefined);
});

test("with API keys held but none ranked, a pool with nothing left fails with the same errors as without them", async () => {
  buildApp(KEYED);
  const soon = inAnHour();
  markLimited(db, "personal", new Date(soon.getTime() + 3_600_000));
  markLimited(db, "work", soon);
  const env = { claudePool: ["personal", "work"] };
  const exhausted = `claude_unavailable: every subscription in this environment's pool is at its usage limit; the earliest resets ${soon.toISOString()} (UTC); `;
  await expect(pick({ ...env, claudeFallback: "none" })).rejects.toThrow(
    `${exhausted}this environment's API key fallback is off, so launch again after the reset`,
  );
  await expect(
    pick(env, { out: ["api-key", "api-key:backup"] }),
  ).rejects.toThrow(
    `${exhausted}the Anthropic API keys it falls back on are out of credit, so launch again after the reset`,
  );
  buildApp({ anthropicApiKey: undefined });
  await expect(pick(env)).rejects.toThrow(
    `${exhausted}this server has no SKY_ANTHROPIC_API_KEY to fall back on, so launch again after the reset`,
  );
});

test("on, a key ranked above two subscriptions is picked while it has credit, and passed over once it is out", async () => {
  buildApp(KEYED);
  setExhaustFirst(db, true);
  used({ default: 0, personal: 0, work: 0 });
  setOrder(db, ["default", "api-key:backup", "personal", "work", "api-key"]);
  markLimited(db, "default", inAnHour());
  expect(await pick()).toBe("api-key:backup");
  expect(await pick({}, { out: ["api-key:backup"] })).toBe("personal");
  // on a retry too
  expect(nextPick(["default"])).toBe("api-key:backup");
  expect(nextPick(["default"], {}, ["api-key:backup"])).toBe("personal");
});

test("a pool launch on a ranked key runs on that key, not the first one held", async () => {
  buildApp(KEYED);
  setOrder(db, ["default", "personal", "work", "api-key:backup", "api-key"]);
  for (const name of ["default", "personal", "work"]) {
    markLimited(db, name, inAnHour());
  }
  const r = await launchedRun(poolEnv());
  expect(r.file).toMatchObject({
    SKY_CLAUDE_AUTH: "api-key",
    SKY_CLAUDE_API_KEY: BACKUP_KEY,
  });
  expect(runRow(r.run.id)?.claudeCredential).toBe("api-key:backup");
});

test("an environment whose fallback is none never picks a key, even one ranked first", async () => {
  buildApp(KEYED);
  setOrder(db, ["api-key", "api-key:backup", "work", "personal", "default"]);
  expect(await pick({ claudeFallback: "none" })).toBe("work");
  expect(nextPick(["work"], { claudeFallback: "none" })).toBe("personal");
});

test("exhaustFirst keeps to the top-ranked candidate while a lower one has more headroom; off, headroom decides among equal weights", async () => {
  buildApp(KEYED);
  used({ default: 0.9, personal: 0.1, work: 0.5 });
  setWeight(db, "default", 5);
  setWeight(db, "personal", 5);
  expect(await pick({ claudePool: ["default", "personal"] })).toBe("personal");
  expect(nextPick([], { claudePool: ["default", "personal"] })).toBe(
    "personal",
  );
  setExhaustFirst(db, true);
  expect(await pick({ claudePool: ["default", "personal"] })).toBe("default");
  expect(nextPick([], { claudePool: ["default", "personal"] })).toBe("default");
  // ranked by the order, the top is used until it is limited, then the next
  setOrder(db, ["work", "personal", "default", "api-key", "api-key:backup"]);
  expect(await pick()).toBe("work");
  markLimited(db, "work", inAnHour());
  expect(await pick()).toBe("personal");
});

test("a subscription goes ahead of a key of equal weight and room, with exhaustFirst on or off; off, a key with all its room beats subscriptions low on room", async () => {
  buildApp(KEYED);
  setOrder(db, ["api-key", "work", "personal", "default", "api-key:backup"]);
  db.update(claudeWeights).set({ weight: 50 }).run();
  used({ default: 0, personal: 0, work: 0 });
  expect(await pick()).toBe("default");
  db.delete(claudeUsage).run();
  used({ default: 0.9, personal: 0.9, work: 0.9 });
  // 50 x 0.1 for each subscription against the key's 50 x 1
  expect(await pick()).toBe("api-key");
  setExhaustFirst(db, true);
  expect(await pick()).toBe("default");
});

test("on, a retry after a usage limit goes to a key ranked next, ahead of the subscriptions below it", async () => {
  buildApp(KEYED);
  setExhaustFirst(db, true);
  setOrder(db, ["personal", "api-key:backup", "work", "default", "api-key"]);
  readings[PERSONAL_TOKEN] = { h5: 0, d7: 0 };
  const r = await launchedRun(poolEnv());
  expect(runRow(r.run.id)?.claudeCredential).toBe("personal");
  await failWith(r, FIVE_HOUR);
  await sessionOpened(2);
  expect(tokenOfFile(envFileOf(wire, wire.sessions[1]))).toBe(BACKUP_KEY);
  expect(credentialsUsed()).toEqual(["personal", "api-key:backup"]);
});

// --- exhaustFirst off scores weight times room ---------------------------------------------------------------------

test("off scores weight times room, so a top row low on room loses to the next; on keeps to the top row", async () => {
  buildApp();
  setWeight(db, "default", 100);
  setWeight(db, "personal", 50);
  used({ default: 0.95, personal: 0.1 });
  const env = { claudePool: ["default", "personal"] };
  expect(await pick(env)).toBe("personal");
  expect(nextPick([], env)).toBe("personal");
  setExhaustFirst(db, true);
  expect(await pick(env)).toBe("default");
  expect(nextPick([], env)).toBe("default");
});

test("off still picks the top row when rooms are equal", async () => {
  buildApp();
  setWeight(db, "default", 100);
  setWeight(db, "personal", 50);
  used({ default: 0.4, personal: 0.4 });
  const env = { claudePool: ["personal", "default"] };
  expect(await pick(env)).toBe("default");
  expect(nextPick([], env)).toBe("default");
});

test("off, usage never read or whose probe failed counts as full room", async () => {
  buildApp();
  setWeight(db, "default", 100);
  setWeight(db, "personal", 50);
  // default never read: its 100 x 1 beats personal's 50 x 0.9
  used({ personal: 0.1 });
  expect(await pick({ claudePool: ["default", "personal"] })).toBe("default");
  // personal's probe failed: its 50 x 1 beats default's 100 x 0.05
  used({ default: 0.95 });
  expect(
    await pick(
      { claudePool: ["default", "personal"] },
      { probe: fakeProbe(["personal"]) },
    ),
  ).toBe("personal");
});

test("off, a key ranked between subscriptions is weighed like any row; on, the order is followed", async () => {
  buildApp(KEYED);
  setOrder(db, ["default", "api-key:backup", "personal", "work", "api-key"]);
  used({ default: 0.5, personal: 0, work: 0 });
  // backup 80 x 1 over personal 60 x 1 and default 100 x 0.5
  expect(await pick()).toBe("api-key:backup");
  setExhaustFirst(db, true);
  expect(await pick()).toBe("default");
  markLimited(db, "default", inAnHour());
  expect(await pick()).toBe("api-key:backup");
});

// --- one tie rule for the list and every pick ----------------------------------------------------------------------

/** The credentials as `GET /v1/claude-credentials` places them, top first. */
const listedOrder = async () => {
  const res = await call(admin, "GET", "/v1/claude-credentials");
  const data = (
    (await res.json()) as { data: { name: string; position: number }[] }
  ).data;
  return [...data]
    .sort((a, b) => a.position - b.position)
    .map(({ name }) => name);
};

test("equal weights set through the weight route give the same order in the list and the pick, exhaustFirst on and off", async () => {
  buildApp(KEYED);
  // stored 1 goes ahead of the unset 1 of default and personal
  expect((await putWeight("work", { weight: 1 })).status).toBe(200);
  expect(await listedOrder()).toEqual([
    "work",
    "default",
    "personal",
    "api-key",
    "api-key:backup",
  ]);
  used({ default: 0.2, personal: 0.2, work: 0.2 });
  expect(await pick()).toBe("work");
  expect(nextPick([])).toBe("work");
  setExhaustFirst(db, true);
  expect(await pick()).toBe("work");
  // equal stored weights go by name
  expect((await putWeight("personal", { weight: 1 })).status).toBe(200);
  expect((await listedOrder()).slice(0, 3)).toEqual([
    "personal",
    "work",
    "default",
  ]);
  expect(await pick()).toBe("personal");
  setExhaustFirst(db, false);
  expect(await pick()).toBe("personal");
  expect(nextPick(["personal"])).toBe("work");
});

test("a subscription added after an order was saved sits below every ranked subscription and above every unranked key, in the list and the pick", async () => {
  buildApp(KEYED);
  setOrder(db, ["api-key:backup", "work", "default", "api-key", "personal"]);
  buildApp({
    claudeOauthTokens: {
      personal: PERSONAL_TOKEN,
      work: WORK_TOKEN,
      added: "added-subscription-opaque-6",
    },
    anthropicApiKeys: { backup: BACKUP_KEY, spare: "spare-key-opaque-7" },
  });
  expect(await listedOrder()).toEqual([
    "api-key:backup",
    "work",
    "default",
    "api-key",
    "personal",
    "added",
    "api-key:spare",
  ]);
  setExhaustFirst(db, true);
  for (const name of ["work", "default", "personal"]) {
    markLimited(db, name, inAnHour());
  }
  const out = ["api-key:backup", "api-key"];
  expect(await pick({}, { out })).toBe("added");
  expect(nextPick([], {}, out)).toBe("added");
  expect(nextPick(["added"], {}, out)).toBe("api-key:spare");
});

// --- off: every account by weight times room, a key with credit counting as all its room ---------------------

/** The saved order top first: default, personal, work, then the keys; `setOrder` weighs them 100/80/60/40/20. */
const RANKED = ["default", "personal", "work", "api-key", "api-key:backup"];

test("off, a key with full credit is weighed against the subscriptions: it wins over a top subscription at 80% use, and loses to one at 30%", async () => {
  buildApp(KEYED);
  setOrder(db, RANKED);
  // default 100 x 0.2 over personal 80 x 0.1 and work 60 x 0.1, but api-key's 40 x 1 is more than all of them
  used({ default: 0.8, personal: 0.9, work: 0.9 });
  expect(await pick()).toBe("api-key");
  // default 100 x 0.7 is more than api-key's 40
  db.delete(claudeUsage).run();
  used({ default: 0.3, personal: 0.9, work: 0.9 });
  expect(await pick()).toBe("default");
});

test("off, a subscription whose usage is unread or whose probe failed counts as full room, over a key and over a read one scoring lower", async () => {
  buildApp(KEYED);
  setOrder(db, RANKED);
  // personal never read: 80 x 1, over default 100 x 0.2, work 60 x 0.5 and every key
  used({ default: 0.8, work: 0.5 });
  expect(await pick()).toBe("personal");
  // personal read as nearly spent: work's 30 is below api-key's 40; once its last probe failed, full room again
  used({ personal: 0.99 });
  expect(await pick()).toBe("api-key");
  expect(await pick({}, { probe: fakeProbe(["personal"]) })).toBe("personal");
});

test("off, with every subscription limited the top-ranked key with credit is picked, in the saved order", async () => {
  buildApp(KEYED);
  setOrder(db, RANKED);
  for (const name of ["default", "personal", "work"]) {
    markLimited(db, name, inAnHour());
  }
  expect(await pick()).toBe("api-key");
  expect(await pick({}, { out: ["api-key"] })).toBe("api-key:backup");
  setOrder(db, ["default", "personal", "work", "api-key:backup", "api-key"]);
  expect(await pick()).toBe("api-key:backup");
  expect(await pick({}, { out: ["api-key:backup"] })).toBe("api-key");
  await expect(pick({ claudeFallback: "none" })).rejects.toThrow(
    "fallback is off",
  );
});

test("off, a key ranked first is picked while it has credit, whatever room the subscriptions have; once out, the subscriptions follow by weight times room", async () => {
  buildApp(KEYED);
  setOrder(db, ["api-key:backup", "default", "personal", "work", "api-key"]);
  used({ default: 0.9, personal: 0.9, work: 0.9 });
  expect(await pick()).toBe("api-key:backup");
  const out = ["api-key:backup", "api-key"];
  expect(await pick({}, { out })).toBe("default");
  markLimited(db, "default", inAnHour());
  markLimited(db, "personal", inAnHour());
  expect(await pick({}, { out })).toBe("work");
});

test("on, the same pool follows the strict saved order across subscriptions and keys", async () => {
  buildApp(KEYED);
  setExhaustFirst(db, true);
  used({ default: 0.9, personal: 0, work: 0 });
  setOrder(db, ["api-key:backup", "default", "personal", "work", "api-key"]);
  expect(await pick()).toBe("api-key:backup");
  setOrder(db, RANKED);
  expect(await pick()).toBe("default");
  markLimited(db, "default", inAnHour());
  expect(await pick()).toBe("personal");
  markLimited(db, "personal", inAnHour());
  expect(await pick()).toBe("work");
  markLimited(db, "work", inAnHour());
  expect(await pick()).toBe("api-key");
});

test("a retry after a usage limit follows the same rules: off by weight times room across subscriptions and keys, on by the saved order", async () => {
  buildApp(KEYED);
  setOrder(db, ["default", "api-key:backup", "personal", "work", "api-key"]);
  used({ default: 0.8, personal: 0.9, work: 0.9 });
  // off: backup 80 x 1 over personal 60 x 0.1, work 40 x 0.1 and api-key 20 x 1
  expect(nextPick(["default"])).toBe("api-key:backup");
  expect(nextPick(["default", "api-key:backup"])).toBe("api-key");
  expect(nextPick(["default", "api-key:backup", "api-key"])).toBe("personal");
  // with every subscription tried, the keys in the saved order, skipping one out of credit
  expect(nextPick(["default", "personal", "work"])).toBe("api-key:backup");
  expect(
    nextPick(["default", "personal", "work"], {}, ["api-key:backup"]),
  ).toBe("api-key");
  // an unread subscription has full room on a retry too: work 40 x 1 over api-key's 20
  db.delete(claudeUsage).run();
  used({ personal: 0.9 });
  expect(nextPick(["default", "api-key:backup"])).toBe("work");
  // on: the key ranked next
  setExhaustFirst(db, true);
  expect(nextPick(["default"])).toBe("api-key:backup");
  expect(nextPick(["default", "api-key:backup"])).toBe("personal");
});

// --- a key that runs out of credit, in a pool and out of one ------------------------------------------------------

const CREDIT_LOW =
  "Claude Code returned an error result: Credit balance is too low";
const credit = (
  r: Awaited<ReturnType<typeof launchedRun>>,
  error = CREDIT_LOW,
) => failWith(r, error);

test("on, in a pool, a key ranked above a subscription with room runs out of credit and the retry lands on the subscription", async () => {
  buildApp(KEYED);
  setExhaustFirst(db, true);
  setOrder(db, ["api-key", "default", "personal", "work", "api-key:backup"]);
  readings[DEFAULT_TOKEN] = { h5: 0.1, d7: 0.1 };
  const r = await launchedRun(poolEnv());
  expect(credentialsUsed()).toEqual(["api-key"]);
  await credit(r);
  await sessionOpened(2);
  // the next credential down the order is the subscription, not the next key
  expect(credentialsUsed()).toEqual(["api-key", "default"]);
  expect(tokenOfFile(envFileOf(wire, wire.sessions[1]))).toBe(DEFAULT_TOKEN);
  expect(retryOf(r.run.id)?.claudeCredential).toBe("default");
});

test("off, in a pool, a key that runs out of credit moves to the next key in credit once every subscription is out", async () => {
  buildApp(KEYED);
  setOrder(db, ["default", "personal", "work", "api-key", "api-key:backup"]);
  for (const name of ["default", "personal", "work"])
    markLimited(db, name, inAnHour());
  const r = await launchedRun(poolEnv());
  expect(credentialsUsed()).toEqual(["api-key"]);
  await credit(r);
  await sessionOpened(2);
  expect(credentialsUsed()).toEqual(["api-key", "api-key:backup"]);
  expect(tokenOfFile(envFileOf(wire, wire.sessions[1]))).toBe(BACKUP_KEY);
});

test("an environment pinned to a key stays on it when it runs out of credit: the run fails, and no other key or subscription is tried", async () => {
  buildApp(KEYED);
  setOrder(db, ["api-key", "default", "personal", "work", "api-key:backup"]);
  setExhaustFirst(db, true);
  const r = await launchedRun(readyEnv({ claudeCredential: "api-key" }));
  expect(credentialsUsed()).toEqual(["api-key"]);
  await credit(r);
  await vi.waitFor(() =>
    expect(failureOf(r.run.id)).toMatch(
      /^claude_unavailable: .*pinned to the Anthropic API key/,
    ),
  );
  // the failure is stored, so a retry on another credential would have opened its session by now
  expect(wire.sessions).toHaveLength(1);
  expect(credentialsUsed()).toEqual(["api-key"]);
});
