import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SpritesClient } from "@fly/sprites";
import { type Db, environments, events, migrate, openDb, runs } from "@sky/db";
import {
  CredentialsLiveEvent,
  type EnvironmentId,
  type RunId,
} from "@sky/shared";
import { and, eq } from "drizzle-orm";
import { HttpResponse, http } from "msw";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { server } from "../../../test/msw.js";
import { createApp } from "./app.js";
import {
  apiKeyAuth,
  apiKeyCredentials,
  credentialWeights,
  markLimited,
  nextApiKey,
} from "./claude-credentials.js";
import type { Config } from "./config.js";
import { KnownSecrets } from "./redact.js";
import { spriteNameFor } from "./sprites.js";
import { fiveHourLimit } from "./testing/limits.js";
import {
  envFileOf,
  type SpritesWire,
  spritesToken,
  stubSprites,
  testConfig,
} from "./testing/sprites.js";
import { sseReader } from "./testing/sse.js";

// opaque on purpose: none matches a token pattern `redact` knows, so only the registered values can scrub them
const DEFAULT_TOKEN = "default-subscription-opaque-1";
const PLAIN_KEY = "plain-api-key-opaque-2";
const BACKUP_KEY = "backup-api-key-opaque-3";
const SPARE_KEY = "spare-api-key-opaque-4";
const CREDIT_LOW =
  "Claude Code returned an error result: Credit balance is too low";
const PINNED_KEY_OUT_OF_CREDIT =
  /^claude_unavailable: .*pinned to the Anthropic API key/;

let dir: string;
let db: Db;
let config: Config;
let logs: string[];
let app: ReturnType<typeof createApp>;
let wire: SpritesWire;

const buildApp = (over: Partial<Config> = {}) => {
  config = testConfig({
    runnerBundlePath: join(dir, "runner.mjs"),
    claudeOauthToken: DEFAULT_TOKEN,
    anthropicApiKey: PLAIN_KEY,
    // declared out of order: the try order is by name
    anthropicApiKeys: { spare: SPARE_KEY, backup: BACKUP_KEY },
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
  dir = mkdtempSync(join(tmpdir(), "sky-api-keys-"));
  writeFileSync(join(dir, "runner.mjs"), "// runner bundle\n");
  db = openDb(":memory:");
  migrate(db);
  wire = stubSprites();
  logs = [];
  // a launch the Pool places probes the subscriptions it may use; Anthropic answers none of them
  server.use(
    http.post("https://api.anthropic.com/v1/messages", () =>
      HttpResponse.json({ error: "overloaded" }, { status: 529 }),
    ),
  );
  buildApp();
});
afterEach(() => {
  // a test that timed out or threw under fake timers must not leave them on for the next
  vi.useRealTimers();
  if (db.$client.open) db.$client.close();
  rmSync(dir, { recursive: true, force: true });
});

const admin = `Bearer ${testConfig().apiKey}`;
const call = (method: string, path: string, body?: unknown) =>
  app.request(path, {
    method,
    headers: {
      Authorization: admin,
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

/**
 * An environment whose runs reach the API keys through the Pool: the default subscription is at its
 * limit, so a launch goes on to the keys in their weight order, and a credit failure moves down them.
 */
function keyEnv(
  overrides: Partial<typeof environments.$inferInsert> = {},
): EnvironmentId {
  markLimited(db, "default", new Date(Date.now() + 3_600_000));
  return readyEnv(overrides);
}

type Launched = { agent: { id: string }; run: { id: string } };

const sessionOpened = (count: number) =>
  vi.waitFor(() => expect(wire.sessions).toHaveLength(count));

/** Launches a run and returns the env file its runner was handed. */
async function launchedRun(envId: EnvironmentId) {
  const before = wire.sessions.length;
  const res = await call("POST", "/v1/agents", { envId, prompt: "go" });
  expect(res.status).toBe(202);
  const ids = (await res.json()) as Launched;
  await sessionOpened(before + 1);
  return { ...ids, file: envFileOf(wire, wire.sessions[before]) };
}

/** A launch whose runner never starts: the run's stored error once it fails. */
async function refused(envId: string) {
  const res = await call("POST", "/v1/agents", { envId, prompt: "go" });
  expect(res.status).toBe(202);
  const { run } = (await res.json()) as Launched;
  await vi.waitFor(() => expect(runRow(run.id)?.status).toBe("failed"));
  return failureOf(run.id);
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

/** A started run reports `error` as its failure. */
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

const failureOf = (runId: string) => {
  const row = db
    .select({ payload: events.payload })
    .from(events)
    .where(and(eq(events.runId, runId as RunId), eq(events.type, "run.failed")))
    .get();
  return String((row?.payload as { error?: string } | undefined)?.error);
};

const credentialsOf = async () => {
  const res = await call("GET", "/v1/claude-credentials");
  expect(res.status).toBe(200);
  return ((await res.json()) as { data: Record<string, unknown>[] }).data;
};

const clearCredit = (name: string) =>
  call(
    "POST",
    `/v1/claude-credentials/${encodeURIComponent(name)}/clear-credit`,
  );

// --- the keys ------------------------------------------------------------------------------------------

test("the plain key is tried first, then the named keys by name", () => {
  expect(apiKeyCredentials(config)).toEqual([
    "api-key",
    "api-key:backup",
    "api-key:spare",
  ]);
  expect(apiKeyCredentials({ ...config, anthropicApiKey: undefined })).toEqual([
    "api-key:backup",
    "api-key:spare",
  ]);
  const none = { outOfCredit: () => false };
  expect(nextApiKey(config, none)).toBe("api-key");
  expect(nextApiKey(config, none, ["api-key"])).toBe("api-key:backup");
  expect(nextApiKey(config, none, [], "api-key:spare")).toBe("api-key:spare");
  expect(
    nextApiKey(config, { outOfCredit: (c) => c !== "api-key:spare" }),
  ).toBe("api-key:spare");
  expect(nextApiKey(config, { outOfCredit: () => true })).toBeUndefined();
});

test("an API key is handed over by its name, and a credential no key matches is refused", () => {
  expect(apiKeyAuth(config, "the retry", undefined, "api-key:backup")).toEqual({
    kind: "api-key",
    credential: "api-key:backup",
    key: BACKUP_KEY,
  });
  expect(() =>
    apiKeyAuth(config, "the env", { outOfCredit: () => true }),
  ).toThrow(/^claude_unavailable: .*all Anthropic API keys are out of credit/);
  expect(() =>
    apiKeyAuth(
      { ...config, anthropicApiKey: undefined, anthropicApiKeys: {} },
      "the env",
    ),
  ).toThrow(/^claude_credential_missing: /);
});

test("api-key:default is the plain key: stored as api-key and listed under it", async () => {
  const created = await call("POST", "/v1/environments", {
    name: "kru",
    repo: "acme/kru",
    setup: "true",
    claudeCredential: "api-key:default",
  });
  expect(created.status).toBe(202);
  const made = (await created.json()) as {
    id: string;
    claudeCredential: string;
  };
  expect(made.claudeCredential).toBe("api-key");

  const envId = readyEnv();
  const patched = await call("PATCH", `/v1/environments/${envId}`, {
    claudeCredential: "api-key:default",
  });
  expect(patched.status).toBe(200);
  expect(await patched.json()).toMatchObject({ claudeCredential: "api-key" });
  expect(
    db
      .select({ credential: environments.claudeCredential })
      .from(environments)
      .where(eq(environments.id, envId))
      .get()?.credential,
  ).toBe("api-key");

  const plain = (await credentialsOf()).find((c) => c.name === "api-key");
  if (!plain) throw new Error("the plain key is missing from the list");
  expect(
    (plain.environments as { id: string }[]).map((e) => e.id).sort(),
  ).toEqual([made.id, envId].sort());
});

test("with every key out of credit the error names a clear-credit command for each key", () => {
  const recovery =
    "top the keys up, then clear their marks with sky claude-credentials clear-credit default, sky claude-credentials clear-credit backup and sky claude-credentials clear-credit spare (or restart the API, which a new key secret does)";
  expect(() =>
    apiKeyAuth(config, "the env", { outOfCredit: () => true }),
  ).toThrow(recovery);
  expect(() =>
    apiKeyAuth({ ...config, anthropicApiKeys: {} }, "the env", {
      outOfCredit: () => true,
    }),
  ).toThrow(
    "top the key up, then clear its mark with sky claude-credentials clear-credit default (or restart",
  );
});

test("redaction knows every named API key", () => {
  const known = KnownSecrets.fromConfig(config).values();
  for (const value of [PLAIN_KEY, BACKUP_KEY, SPARE_KEY]) {
    expect(known).toContain(value);
  }
});

test("an environment assigned a named key runs on it, recorded as api-key:<name>", async () => {
  const r = await launchedRun(readyEnv({ claudeCredential: "api-key:backup" }));
  expect(r.file).toMatchObject({
    SKY_CLAUDE_AUTH: "api-key",
    SKY_CLAUDE_API_KEY: BACKUP_KEY,
  });
  expect(JSON.stringify(r.file)).not.toContain(PLAIN_KEY);
  expect(runRow(r.run.id)?.claudeCredential).toBe("api-key:backup");
});

test("assigning a key the server doesn't hold is refused", async () => {
  const envId = readyEnv();
  const res = await call("PATCH", `/v1/environments/${envId}`, {
    claudeCredential: "api-key:missing",
  });
  expect(res.status).toBe(400);
  expect(await res.text()).toContain("SKY_ANTHROPIC_API_KEY_MISSING");
});

// --- moving to the next key ------------------------------------------------------------------------------

test("a credit failure on the first key retries the run on the next key, in the same session", async () => {
  const envId = keyEnv();
  const first = await launchedRun(envId);
  expect(first.file.SKY_CLAUDE_API_KEY).toBe(PLAIN_KEY);
  await failWith(first, CREDIT_LOW);

  await sessionOpened(2);
  const second = envFileOf(wire, wire.sessions[1]);
  expect(second).toMatchObject({
    SKY_CLAUDE_AUTH: "api-key",
    SKY_CLAUDE_API_KEY: BACKUP_KEY,
  });
  expect(wire.sessions[1]?.env.SESSION_ID).toBe("sess-1");
  expect(runRow(String(wire.sessions[1]?.env.RUN_ID))).toMatchObject({
    claudeCredential: "api-key:backup",
    retryOf: first.run.id,
  });
  // the failed run keeps its own error: another key took over, so nothing is unavailable
  expect(failureOf(first.run.id)).toBe(CREDIT_LOW);
  const data = await credentialsOf();
  expect(data.map((c) => [c.name, c.outOfCredit])).toEqual([
    ["default", false],
    ["api-key", true],
    ["api-key:backup", false],
    ["api-key:spare", false],
  ]);
});

test("an environment pinned to a key stays on it: out of credit, its run fails claude_unavailable and the next launch fails at once, on no other key", async () => {
  const envId = readyEnv({ claudeCredential: "api-key" });
  const first = await launchedRun(envId);
  expect(first.file.SKY_CLAUDE_API_KEY).toBe(PLAIN_KEY);
  await failWith(first, CREDIT_LOW);
  await vi.waitFor(() =>
    expect(failureOf(first.run.id)).toMatch(PINNED_KEY_OUT_OF_CREDIT),
  );
  const error = failureOf(first.run.id);
  expect(error).toContain('pinned to the Anthropic API key "api-key"');
  expect(error).toContain("clear-credit default");
  expect(error.endsWith(`sky env set-runtime ${envId} codex`)).toBe(true);
  // the failure is stored, so a retry on another key would have opened its session by now
  expect(wire.sessions).toHaveLength(1);
  const next = await refused(envId);
  expect(next).toMatch(PINNED_KEY_OUT_OF_CREDIT);
  expect(wire.sessions).toHaveLength(1);
  expect(
    (await credentialsOf())
      .filter((c) => c.kind === "api-key")
      .map((c) => [c.name, c.outOfCredit]),
  ).toEqual([
    ["api-key", true],
    ["api-key:backup", false],
    ["api-key:spare", false],
  ]);
});

test("a run pinned to a key that fails with a limit message keeps that failure, and no subscription is marked or key tried", async () => {
  const limit = fiveHourLimit().text;
  const r = await launchedRun(readyEnv({ claudeCredential: "api-key:backup" }));
  await failWith(r, limit);
  expect(failureOf(r.run.id)).toBe(limit);
  expect(wire.sessions).toHaveLength(1);
  expect(runRow(r.run.id)?.claudeCredential).toBe("api-key:backup");
  const data = await credentialsOf();
  expect(data.map((c) => [c.name, c.limitedUntil, c.outOfCredit])).toEqual([
    ["default", null, false],
    ["api-key", null, false],
    ["api-key:backup", null, false],
    ["api-key:spare", null, false],
  ]);

  // the same read is live: the key's own credit failure does mark it and end the run on it
  const second = await launchedRun(
    readyEnv({ claudeCredential: "api-key:backup" }),
  );
  await failWith(second, CREDIT_LOW);
  expect(failureOf(second.run.id)).toMatch(PINNED_KEY_OUT_OF_CREDIT);
  expect(
    (await credentialsOf()).find((c) => c.name === "api-key:backup")
      ?.outOfCredit,
  ).toBe(true);
});

test("with two keys in credit, an environment pinned to one launches on that key even when another ranks first and the subscription is limited", async () => {
  markLimited(db, "default", new Date(Date.now() + 3_600_000));
  await putOrder(["api-key", "api-key:backup", "api-key:spare", "default"]);
  const pinned = await launchedRun(
    readyEnv({ claudeCredential: "api-key:spare" }),
  );
  expect(pinned.file).toMatchObject({
    SKY_CLAUDE_AUTH: "api-key",
    SKY_CLAUDE_API_KEY: SPARE_KEY,
  });
  expect(runRow(pinned.run.id)?.claudeCredential).toBe("api-key:spare");

  // an environment pinned to nothing takes the first key in that order
  const unpinned = await launchedRun(readyEnv());
  expect(unpinned.file.SKY_CLAUDE_API_KEY).toBe(PLAIN_KEY);
});

test("a pinned key's run that runs out of credit once its environment is no longer ready is not retried on another key, and keeps its own error", async () => {
  const envId = readyEnv({ claudeCredential: "api-key:backup" });
  const r = await launchedRun(envId);
  db.update(environments)
    .set({ status: "provisioning" })
    .where(eq(environments.id, envId))
    .run();
  await failWith(r, CREDIT_LOW);
  await vi.waitFor(() => expect(runRow(r.run.id)?.status).toBe("failed"));
  expect(failureOf(r.run.id)).toBe(CREDIT_LOW);
  expect(wire.sessions).toHaveLength(1);
  // the key is still marked, so a live read ran
  expect(
    (await credentialsOf()).find((c) => c.name === "api-key:backup")
      ?.outOfCredit,
  ).toBe(true);
});

test("an environment pinned to a key the server no longer holds fails claude_credential_missing naming its secret, on no other key", async () => {
  buildApp({ anthropicApiKeys: { spare: SPARE_KEY } });
  const named = await refused(readyEnv({ claudeCredential: "api-key:backup" }));
  expect(named).toMatch(/^claude_credential_missing: /);
  expect(named).toContain(
    'no SKY_ANTHROPIC_API_KEY_BACKUP for the Anthropic API key "api-key:backup"',
  );

  buildApp({ anthropicApiKey: undefined });
  const plain = await refused(readyEnv({ claudeCredential: "api-key" }));
  expect(plain).toMatch(/^claude_credential_missing: /);
  expect(plain).toContain(
    'no SKY_ANTHROPIC_API_KEY for the Anthropic API key "api-key"',
  );
  expect(wire.sessions).toHaveLength(0);
});

const CHALLENGE =
  "Claude Code returned an error result: Failed to authenticate. API Error: 403 Attention Required! | Cloudflare";
const CHALLENGE_DELAY_MS = 60_000;

test("a challenge retry on a pinned key that ran out of credit meanwhile fails claude_unavailable, on no other key", async () => {
  const envId = readyEnv({ claudeCredential: "api-key:backup" });
  const a = await launchedRun(envId);
  const b = await launchedRun(envId);
  vi.useFakeTimers({ toFake: ["setTimeout"] });
  await failWith(a, CREDIT_LOW);
  await failWith(b, CHALLENGE);
  await vi.advanceTimersByTimeAsync(CHALLENGE_DELAY_MS);

  const retry = await vi.waitFor(() => {
    const row = db
      .select()
      .from(runs)
      .where(eq(runs.retryOf, b.run.id as RunId))
      .get();
    expect(row?.status).toBe("failed");
    return row as NonNullable<typeof row>;
  });
  expect(failureOf(retry.id)).toMatch(
    /^claude_unavailable: this environment is pinned to the Anthropic API key "api-key:backup", which is out of credit/,
  );
  expect(wire.sessions).toHaveLength(2);
  expect(
    wire.sessions.map((s) => envFileOf(wire, s).SKY_CLAUDE_API_KEY),
  ).toEqual([BACKUP_KEY, BACKUP_KEY]);
});

test("a limited subscription falls back on the first key with credit", async () => {
  const envId = readyEnv();
  markLimited(db, "default", new Date(Date.now() + 3_600_000));
  const a = await launchedRun(readyEnv());
  await failWith(a, CREDIT_LOW);
  await sessionOpened(2);

  const r = await launchedRun(envId);
  expect(r.file.SKY_CLAUDE_API_KEY).toBe(BACKUP_KEY);
  expect(runRow(r.run.id)?.claudeCredential).toBe("api-key:backup");
});

test("with every key out of credit the run fails claude_unavailable with the switch command, and the next launch fails at once", async () => {
  const envId = keyEnv();
  const first = await launchedRun(envId);
  await failWith(first, CREDIT_LOW);
  await sessionOpened(2);
  const second = {
    run: { id: String(wire.sessions[1]?.env.RUN_ID) },
    file: envFileOf(wire, wire.sessions[1]),
  };
  await failWith(second as Awaited<ReturnType<typeof launchedRun>>, CREDIT_LOW);
  await sessionOpened(3);
  const third = {
    run: { id: String(wire.sessions[2]?.env.RUN_ID) },
    file: envFileOf(wire, wire.sessions[2]),
  };
  expect(third.file.SKY_CLAUDE_API_KEY).toBe(SPARE_KEY);
  await failWith(third as Awaited<ReturnType<typeof launchedRun>>, CREDIT_LOW);

  const error = failureOf(third.run.id);
  expect(error).toMatch(/^claude_unavailable: /);
  expect(error).toContain("all Anthropic API keys are out of credit");
  expect(error.endsWith(`sky env set-runtime ${envId} codex`)).toBe(true);
  // no fourth runner
  expect(wire.sessions).toHaveLength(3);

  // the next launch finds the default subscription limited and every key out
  const next = await refused(envId);
  expect(next).toMatch(/^claude_unavailable: /);
  expect(next).toContain("API keys it falls back on are out of credit");
  expect(next.endsWith(`sky env set-runtime ${envId} codex`)).toBe(true);
  expect(wire.sessions).toHaveLength(3);
  const data = await credentialsOf();
  expect(
    data.filter((c) => c.kind === "api-key").map((c) => c.outOfCredit),
  ).toEqual([true, true, true]);
});

test("a retry skips a key its chain already tried, even once that key's mark is cleared", async () => {
  const envId = keyEnv();
  const first = await launchedRun(envId);
  expect(first.file.SKY_CLAUDE_API_KEY).toBe(PLAIN_KEY);
  await failWith(first, CREDIT_LOW);
  await sessionOpened(2);
  const second = {
    run: { id: String(wire.sessions[1]?.env.RUN_ID) },
    file: envFileOf(wire, wire.sessions[1]),
  };
  expect(second.file.SKY_CLAUDE_API_KEY).toBe(BACKUP_KEY);

  // the plain key is topped up and cleared while the retry is running on backup
  expect((await clearCredit("api-key")).status).toBe(200);
  await failWith(second as Awaited<ReturnType<typeof launchedRun>>, CREDIT_LOW);

  await sessionOpened(3);
  expect(envFileOf(wire, wire.sessions[2]).SKY_CLAUDE_API_KEY).toBe(SPARE_KEY);
  expect(wire.sessions).toHaveLength(3);
});

test("a run finishing on a key does not clear its mark, and clear-credit clears only that key", async () => {
  const envId = keyEnv({ concurrency: 2 });
  const old = await launchedRun(envId);
  const failing = await launchedRun(envId);
  await postEvent(old.file.AGENT_TOKEN, {
    runId: old.run.id,
    type: "run.started",
    payload: { sessionId: "sess-old" },
  });
  await failWith(failing, CREDIT_LOW);
  await sessionOpened(3);

  // `old` began on the plain key before it ran out and finishes after
  const finished = await postEvent(old.file.AGENT_TOKEN, {
    runId: old.run.id,
    type: "run.finished",
    payload: {
      summary: "done",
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
  const marks = async () =>
    (await credentialsOf())
      .filter((c) => c.kind === "api-key")
      .map((c) => [c.name, c.outOfCredit]);
  expect(await marks()).toEqual([
    ["api-key", true],
    ["api-key:backup", false],
    ["api-key:spare", false],
  ]);

  const cleared = await clearCredit("api-key");
  expect(cleared.status).toBe(200);
  expect(await cleared.json()).toEqual({
    name: "api-key",
    outOfCredit: false,
    wasOutOfCredit: true,
  });
  expect((await marks()).map(([, out]) => out)).toEqual([false, false, false]);
  // clearing a key that wasn't marked says so
  expect(await (await clearCredit("api-key")).json()).toMatchObject({
    wasOutOfCredit: false,
  });
});

test("clear-credit takes a named key by its bare name or its credential, and refuses one the server doesn't hold", async () => {
  const envId = readyEnv({ claudeCredential: "api-key:backup" });
  const r = await launchedRun(envId);
  await failWith(r, CREDIT_LOW);
  const marked = async () =>
    (await credentialsOf()).find((c) => c.name === "api-key:backup")
      ?.outOfCredit;
  expect(await marked()).toBe(true);
  expect((await clearCredit("backup")).status).toBe(200);
  expect(await marked()).toBe(false);

  expect(await (await clearCredit("api-key:backup")).json()).toMatchObject({
    name: "api-key:backup",
    wasOutOfCredit: false,
  });
  const unknown = await clearCredit("nope");
  expect(unknown.status).toBe(404);
  expect(await unknown.text()).toContain("api-key:backup");
});

test("no API key value reaches an API response, a stored error or the log", async () => {
  const envId = keyEnv();
  const r = await launchedRun(envId);
  await failWith(r, `${CREDIT_LOW} (key ${BACKUP_KEY}, key ${SPARE_KEY})`);
  await sessionOpened(2);
  const second = {
    run: { id: String(wire.sessions[1]?.env.RUN_ID) },
    file: envFileOf(wire, wire.sessions[1]),
  };
  await failWith(
    second as Awaited<ReturnType<typeof launchedRun>>,
    `${CREDIT_LOW} (key ${PLAIN_KEY})`,
  );
  const stored = [failureOf(r.run.id), failureOf(second.run.id)].join("\n");
  const api = [
    JSON.stringify(await credentialsOf()),
    await (await call("GET", "/v1/environments")).text(),
  ].join("\n");
  for (const value of [PLAIN_KEY, BACKUP_KEY, SPARE_KEY]) {
    expect(stored).not.toContain(value);
    expect(api).not.toContain(value);
    expect(logs.join("\n")).not.toContain(value);
  }
});

// --- keys in the saved order ------------------------------------------------------------------------------

const putOrder = async (order: string[]) =>
  expect(
    (await call("PUT", "/v1/claude-credentials/order", { order })).status,
  ).toBe(200);

/** The run of the `index`th runner session, to fail as `failWith` does. */
const session = (index: number) =>
  ({
    run: { id: String(wire.sessions[index]?.env.RUN_ID) },
    file: envFileOf(wire, wire.sessions[index]),
  }) as Awaited<ReturnType<typeof launchedRun>>;

const keyOf = (index: number) => session(index).file.SKY_CLAUDE_API_KEY;

test("the keys a Pool reaches come in the saved order, skipping one out of credit; with no order, the fixed one", async () => {
  const pick = (out: string[] = []) =>
    nextApiKey(
      config,
      { outOfCredit: (c) => out.includes(c) },
      [],
      undefined,
      credentialWeights(db),
    );
  expect(pick()).toBe("api-key");
  expect(pick(["api-key"])).toBe("api-key:backup");
  await putOrder(["default", "api-key:spare", "api-key", "api-key:backup"]);
  expect(pick()).toBe("api-key:spare");
  expect(pick(["api-key:spare"])).toBe("api-key");
});

test("a credit failure retries on the next key in the saved order, skipping one out of credit", async () => {
  await putOrder(["default", "api-key:spare", "api-key:backup", "api-key"]);
  // the Pool takes the keys in the saved order: spare first, where the fixed order would start on api-key
  const onSpare = await launchedRun(keyEnv());
  expect(keyOf(0)).toBe(SPARE_KEY);
  await failWith(onSpare, CREDIT_LOW);
  await sessionOpened(2);
  expect(keyOf(1)).toBe(BACKUP_KEY);
  // spare is out of credit, so a new launch starts on backup, and its failure goes on to api-key
  const onBackup = await launchedRun(keyEnv());
  expect(keyOf(2)).toBe(BACKUP_KEY);
  await failWith(onBackup, CREDIT_LOW);
  await sessionOpened(4);
  expect(keyOf(3)).toBe(PLAIN_KEY);
});

test("a run that hits its limit retries on the next account with room; with every subscription limited a launch takes the keys in the saved order, skipping one out of credit", async () => {
  buildApp({ claudeOauthTokens: { work: "work-subscription-opaque-5" } });
  const first = await launchedRun(readyEnv());
  await failWith(first, fiveHourLimit().text);
  await sessionOpened(2);
  // the other subscription has room, and outranks the keys
  expect(session(1).file.CLAUDE_CODE_OAUTH_TOKEN).toBe(
    "work-subscription-opaque-5",
  );
  await putOrder([
    "default",
    "work",
    "api-key:spare",
    "api-key:backup",
    "api-key",
  ]);
  // with work limited too, a launch goes on to the keys in the saved order: spare, then backup
  markLimited(db, "work", new Date(Date.now() + 3_600_000));
  const onSpare = await launchedRun(readyEnv());
  expect(keyOf(2)).toBe(SPARE_KEY);
  await failWith(onSpare, CREDIT_LOW);
  await sessionOpened(4);
  // the fixed order would go to api-key
  expect(keyOf(3)).toBe(BACKUP_KEY);
});

test("a run that hits its limit on the last subscription with room retries on the keys in the saved order", async () => {
  buildApp({ claudeOauthTokens: { work: "work-subscription-opaque-5" } });
  await putOrder([
    "default",
    "work",
    "api-key:spare",
    "api-key:backup",
    "api-key",
  ]);
  markLimited(db, "default", new Date(Date.now() + 3_600_000));
  const onWork = await launchedRun(readyEnv({ claudeCredential: "work" }));
  expect(session(0).file.CLAUDE_CODE_OAUTH_TOKEN).toBe(
    "work-subscription-opaque-5",
  );
  await failWith(onWork, fiveHourLimit().text);
  await sessionOpened(2);
  // spare, where the fixed order would go to api-key
  expect(keyOf(1)).toBe(SPARE_KEY);
  expect(runRow(String(wire.sessions[1]?.env.RUN_ID))).toMatchObject({
    claudeCredential: "api-key:spare",
    retryOf: onWork.run.id,
  });
});

test("a key running out of credit, and its mark cleared, reach an admin's stream as credit changes", async () => {
  const res = await app.request("/v1/stream?types=claude_credentials.changed", {
    headers: { Authorization: admin },
  });
  const s = sseReader(res);
  try {
    // the open's id-only frame: the stream is subscribed once it is written
    await s.next();
    /** The next credit frame's mark on the plain key. */
    const plainKeyMark = async () => {
      for (;;) {
        const frame = await s.event();
        const changed = CredentialsLiveEvent.parse(
          JSON.parse(frame?.data ?? ""),
        );
        if (changed.reason !== "credit") continue;
        return changed.data.data.find((c) => c.name === "api-key")?.outOfCredit;
      }
    };
    const envId = readyEnv({ claudeCredential: "api-key" });
    await failWith(await launchedRun(envId), CREDIT_LOW);
    expect(await plainKeyMark()).toBe(true);
    expect((await clearCredit("api-key")).status).toBe(200);
    expect(await plainKeyMark()).toBe(false);
  } finally {
    await s.cancel();
  }
});
