import { SpritesClient } from "@fly/sprites";
import { agents, type Db, environments, migrate, openDb, runs } from "@sky/db";
import {
  type AgentId,
  CreatedApiKey,
  type Environment,
  type EnvironmentId,
  LiveEvent,
  type RunId,
} from "@sky/shared";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { mintAgentToken } from "./agent-token.js";
import { createApp } from "./app.js";
import { markLimited } from "./claude-credentials.js";
import { createUsageProbe } from "./claude-usage.js";
import { liveEvents } from "./live-events.js";
import { KnownSecrets } from "./redact.js";
import { createSpriteHealth } from "./sprite-health.js";
import { spriteNameFor } from "./sprites.js";
import {
  type SpritesWire,
  spritesToken,
  stubSprites,
  testConfig,
} from "./testing/sprites.js";
import { type Frame, sseReader } from "./testing/sse.js";

const config = testConfig({ claudeOauthTokens: { work: "work-opaque-1" } });
const admin = `Bearer ${config.apiKey}`;
let db: Db;
let app: ReturnType<typeof createApp>;
let wire: SpritesWire;
const readers: ReturnType<typeof sseReader>[] = [];

vi.setConfig({ testTimeout: 20_000 });

beforeEach(() => {
  db = openDb(":memory:");
  migrate(db);
  wire = stubSprites();
  app = createApp({
    db,
    config,
    sprites: new SpritesClient(spritesToken),
    log: () => {},
    nudgeDeliveries: () => {},
    heartbeatMs: 50,
  });
});
afterEach(async () => {
  for (const reader of readers.splice(0)) await reader.cancel();
  if (db.$client.open) db.$client.close();
});

const call = (method: string, path: string, body?: unknown, bearer = admin) =>
  app.request(path, {
    method,
    headers: {
      Authorization: bearer,
      ...(body === undefined ? {} : { "Content-Type": "application/json" }),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });

const open = async (query = "", bearer = admin) => {
  const res = await app.request(`/v1/stream${query}`, {
    headers: { Authorization: bearer },
  });
  expect(res.status).toBe(200);
  const reader = sseReader(res);
  readers.push(reader);
  // the open's id-only frame: the stream is subscribed once it is written
  await reader.next();
  return reader;
};

/** The next frame that dispatches an event of `type`, past any other; parsed as a LiveEvent. */
async function nextOf<T extends LiveEvent["type"]>(
  s: ReturnType<typeof sseReader>,
  type: T,
) {
  for (;;) {
    const frame = await s.event();
    if (!frame) throw new Error(`the stream ended before a ${type} frame`);
    if (frame.event === type) {
      const event = LiveEvent.parse(JSON.parse(frame.data ?? ""));
      return { frame, event: event as LiveEvent & { type: T } };
    }
  }
}

/** Every event frame within `ms`. */
async function framesWithin(s: ReturnType<typeof sseReader>, ms: number) {
  const frames: Frame[] = [];
  const deadline = Date.now() + ms;
  for (;;) {
    const left = deadline - Date.now();
    if (left <= 0) return frames;
    const next = await Promise.race([
      s.event(),
      new Promise<"time">((resolve) => setTimeout(() => resolve("time"), left)),
    ]);
    if (next === "time" || next === null) return frames;
    frames.push(next);
  }
}

const listed = async () =>
  (await call("GET", "/v1/environments")).json() as Promise<{
    data: { id: string }[];
  }>;

function readyEnv(
  id = `env_${Math.random().toString(36).slice(2)}`,
  runtime: Environment["runtime"] = null,
) {
  const envId = id as EnvironmentId;
  db.insert(environments)
    .values({
      id: envId,
      name: envId,
      repo: "acme/kru",
      setup: "",
      runtime,
      status: "ready",
      spriteName: spriteNameFor(envId),
      checkpointId: "v1",
    })
    .run();
  wire.sprites.add(spriteNameFor(envId));
  return envId;
}

async function issuedKey(environmentIds: EnvironmentId[]) {
  const res = await call("POST", "/v1/keys", {
    name: "ci",
    role: "runs",
    environmentIds,
  });
  expect(res.status).toBe(201);
  return `Bearer ${CreatedApiKey.parse(await res.json()).secret}`;
}

// --- environments ---------------------------------------------------------------------------------------

test("a created environment reaches an open stream as GET /v1/environments lists it, with no id, and its provisioning follows as updates", async () => {
  const s = await open();
  const res = await call("POST", "/v1/environments", {
    name: "kru",
    repo: "acme/kru",
    setup: "",
  });
  expect(res.status).toBe(202);
  const { id } = (await res.json()) as { id: EnvironmentId };

  const created = await nextOf(s, "environment.created");
  expect(created.frame.id).toBeUndefined();
  expect(created.event).toMatchObject({
    type: "environment.created",
    environmentId: id,
    environment: { id, name: "kru" },
  });
  for (;;) {
    const updated = await nextOf(s, "environment.updated");
    expect(updated.frame.id).toBeUndefined();
    if (updated.event.environment?.status !== "ready") continue;
    // the same item GET lists
    expect(updated.event.environment).toEqual(
      (await listed()).data.find((e) => e.id === id),
    );
    break;
  }
});

test("a change of owner reaches the stream as an update, and a delete as deleted with no environment", async () => {
  const envId = readyEnv();
  const s = await open();
  expect(
    (await call("PATCH", `/v1/environments/${envId}`, { owner: "Ada" })).status,
  ).toBe(200);
  const updated = await nextOf(s, "environment.updated");
  expect(updated.event).toMatchObject({
    environmentId: envId,
    environment: { owner: "Ada" },
  });

  expect((await call("DELETE", `/v1/environments/${envId}`)).status).toBe(204);
  const deleted = await nextOf(s, "environment.deleted");
  expect(deleted.event).toEqual({
    type: "environment.deleted",
    environmentId: envId,
    environment: null,
  });
});

test("a refused write publishes nothing", async () => {
  const envId = readyEnv();
  const s = await open("?types=environment.updated");
  const res = await call("PATCH", `/v1/environments/${envId}`, {
    concurrency: 0,
  });
  expect(res.status).toBe(400);
  expect(await framesWithin(s, 200)).toEqual([]);
});

test("a sprite that stops answering, and answers again, reaches the stream as updates of its health", async () => {
  const envId = readyEnv();
  const s = await open();
  const health = createSpriteHealth({
    db,
    secrets: KnownSecrets.fromConfig(config),
    log: () => {},
    markAfter: 1,
  });
  health.failed(spriteNameFor(envId), new Error("fetch failed"), true);
  const marked = await nextOf(s, "environment.updated");
  expect(marked.event.environment?.health).toMatchObject({
    status: "unreachable",
  });
  health.contact(spriteNameFor(envId));
  const cleared = await nextOf(s, "environment.updated");
  expect(cleared.event.environment?.health).toBeNull();
});

test("failures past the mark publish once: a sprite still not answering is no change", async () => {
  const envId = readyEnv();
  const changed: unknown[] = [];
  const unsubscribe = liveEvents.subscribe((signal) => changed.push(signal));
  try {
    const health = createSpriteHealth({
      db,
      secrets: KnownSecrets.fromConfig(config),
      log: () => {},
      markAfter: 1,
    });
    for (let i = 0; i < 3; i++) {
      health.failed(spriteNameFor(envId), new Error("fetch failed"), true);
    }
    expect(changed).toEqual([
      { kind: "environment", environmentId: envId, change: "updated" },
    ]);
  } finally {
    unsubscribe();
  }
});

test("changes to one environment waiting on the stream go out as one frame: a delete wins, then a create", async () => {
  const [churned, gone, made] = [readyEnv(), readyEnv(), readyEnv()];
  const s = await open(
    "?types=environment.created,environment.updated,environment.deleted",
  );
  // published in one tick, so all wait on the stream together
  for (let i = 0; i < 5; i++) liveEvents.environmentChanged(churned);
  liveEvents.environmentChanged(gone);
  liveEvents.environmentChanged(gone, "deleted");
  liveEvents.environmentChanged(gone);
  liveEvents.environmentChanged(made, "created");
  liveEvents.environmentChanged(made);
  const frames = await framesWithin(s, 300);
  expect(
    frames.map((f) => [f.event, JSON.parse(f.data ?? "").environmentId]),
  ).toEqual([
    ["environment.updated", churned],
    ["environment.deleted", gone],
    ["environment.created", made],
  ]);
});

test("an issued key's stream gets the environments on its list only, and no credentials", async () => {
  const mine = readyEnv();
  const other = readyEnv();
  const s = await open("", await issuedKey([mine]));
  await call("PATCH", `/v1/environments/${other}`, { owner: "Bo" });
  await call("PUT", "/v1/claude-credentials/pool", { exhaustFirst: true });
  await call("PATCH", `/v1/environments/${mine}`, { owner: "Ada" });
  const frames = await framesWithin(s, 500);
  expect(
    frames.map((f) => [f.event, JSON.parse(f.data ?? "").environmentId]),
  ).toEqual([["environment.updated", mine]]);
});

test("a key revoked while its stream is open gets no environment frame after", async () => {
  const mine = readyEnv();
  const res = await call("POST", "/v1/keys", {
    name: "ci",
    role: "runs",
    environmentIds: [mine],
  });
  const key = CreatedApiKey.parse(await res.json());
  const s = await open("", `Bearer ${key.secret}`);
  expect((await call("DELETE", `/v1/keys/${key.id}`)).status).toBe(200);
  await call("PATCH", `/v1/environments/${mine}`, { owner: "Ada" });
  expect(await framesWithin(s, 300)).toEqual([]);
});

test("an issued key's environment frame counts only its own building agents; the admin's counts every owner's", async () => {
  const envId = readyEnv();
  const res = await call("POST", "/v1/keys", {
    name: "ci",
    role: "runs",
    environmentIds: [envId],
  });
  const key = CreatedApiKey.parse(await res.json());
  for (const ownerKeyId of [key.id, null, null]) {
    const n = Math.random().toString(36).slice(2);
    const agentId = `agt_${n}` as AgentId;
    db.insert(agents)
      .values({
        id: agentId,
        envId,
        branch: `claude/${agentId}`,
        status: "running",
        ownerKeyId,
      })
      .run();
    db.insert(runs)
      .values({ id: `run_${n}` as RunId, agentId, status: "running" })
      .run();
  }
  const issued = await open("", `Bearer ${key.secret}`);
  const all = await open();
  await call("PATCH", `/v1/environments/${envId}`, { owner: "Ada" });
  expect(
    (await nextOf(issued, "environment.updated")).event.environment,
  ).toMatchObject({ buildingCount: 1 });
  expect(
    (await nextOf(all, "environment.updated")).event.environment,
  ).toMatchObject({ buildingCount: 3 });
});

// --- credentials ----------------------------------------------------------------------------------------

const credentials = async () =>
  (await call("GET", "/v1/claude-credentials")).json();

test("setting the order and the pool reach an admin stream as the credentials GET answers them", async () => {
  const s = await open();
  await call("PUT", "/v1/claude-credentials/order", {
    order: ["work", "default"],
  });
  const ordered = await nextOf(s, "claude_credentials.changed");
  expect(ordered.frame.id).toBeUndefined();
  expect(ordered.event).toEqual({
    type: "claude_credentials.changed",
    reason: "order",
    data: await credentials(),
  });

  await call("PUT", "/v1/claude-credentials/pool", { exhaustFirst: true });
  const pooled = await nextOf(s, "claude_credentials.changed");
  expect(pooled.event).toMatchObject({
    reason: "pool",
    data: { exhaustFirst: true },
  });
});

test("a weight set and cleared reach the stream as order changes", async () => {
  const s = await open();
  await call("PUT", "/v1/claude-credentials/work/weight", { weight: 7 });
  const set = await nextOf(s, "claude_credentials.changed");
  expect(set.event).toMatchObject({ reason: "order" });
  await call("DELETE", "/v1/claude-credentials/work/weight");
  expect((await nextOf(s, "claude_credentials.changed")).event).toMatchObject({
    reason: "order",
  });
});

test("setting and deleting a credential-list secret refresh an open stream, while an unrelated secret stays silent", async () => {
  const envId = readyEnv(undefined, "codex");
  const s = await open("?types=claude_credentials.changed");
  const gatewaySecret = `/v1/environments/${envId}/secrets/AI_GATEWAY_API_KEY`;

  expect(
    (await call("PUT", gatewaySecret, { value: "test-only" })).status,
  ).toBe(200);
  const set = await nextOf(s, "claude_credentials.changed");
  expect(set.event).toEqual({
    type: "claude_credentials.changed",
    reason: "secret",
    data: await credentials(),
  });
  expect(set.event.data.data).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        name: "ai-gateway",
        environments: [{ id: envId, name: envId }],
      }),
    ]),
  );

  expect(
    (
      await call("PUT", `/v1/environments/${envId}/secrets/FOO`, {
        value: "unrelated",
      })
    ).status,
  ).toBe(200);
  expect(await framesWithin(s, 400)).toEqual([]);
  expect(
    (await call("DELETE", `/v1/environments/${envId}/secrets/FOO`)).status,
  ).toBe(204);
  expect(await framesWithin(s, 400)).toEqual([]);

  expect((await call("DELETE", gatewaySecret)).status).toBe(204);
  const deleted = await nextOf(s, "claude_credentials.changed");
  expect(deleted.event).toEqual({
    type: "claude_credentials.changed",
    reason: "secret",
    data: await credentials(),
  });
  expect(
    deleted.event.data.data.some(({ name }) => name === "ai-gateway"),
  ).toBe(false);
  expect(await framesWithin(s, 300)).toEqual([]);
});

test("a Google presence secret refreshes an open credentials stream", async () => {
  const envId = readyEnv(undefined, "agy");
  const s = await open("?types=claude_credentials.changed");
  expect(
    (
      await call("PUT", `/v1/environments/${envId}/secrets/AGY_OAUTH_TOKEN`, {
        value: "test-only",
      })
    ).status,
  ).toBe(200);
  const changed = await nextOf(s, "claude_credentials.changed");
  expect(changed.event).toEqual({
    type: "claude_credentials.changed",
    reason: "secret",
    data: await credentials(),
  });
  expect(changed.event.data.data).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        name: "google",
        environments: [{ id: envId, name: envId }],
      }),
    ]),
  );
});

test("deleting an environment refreshes credentials only when it held a presence secret", async () => {
  const envId = readyEnv(undefined, "codex");
  const unrelated = readyEnv();
  expect(
    (
      await call(
        "PUT",
        `/v1/environments/${envId}/secrets/AI_GATEWAY_API_KEY`,
        {
          value: "test-only",
        },
      )
    ).status,
  ).toBe(200);
  const s = await open("?types=claude_credentials.changed");

  expect((await call("DELETE", `/v1/environments/${unrelated}`)).status).toBe(
    204,
  );
  expect(await framesWithin(s, 400)).toEqual([]);

  expect((await call("DELETE", `/v1/environments/${envId}`)).status).toBe(204);
  const deleted = await nextOf(s, "claude_credentials.changed");
  expect(deleted.event).toEqual({
    type: "claude_credentials.changed",
    reason: "secret",
    data: await credentials(),
  });
  expect(
    deleted.event.data.data.some(({ name }) => name === "ai-gateway"),
  ).toBe(false);
});

test("switching a presence holder's runtime refreshes its eligible credential holders", async () => {
  const envId = readyEnv(undefined, "codex");
  expect(
    (
      await call(
        "PUT",
        `/v1/environments/${envId}/secrets/AI_GATEWAY_API_KEY`,
        {
          value: "test-only",
        },
      )
    ).status,
  ).toBe(200);
  const s = await open("?types=claude_credentials.changed");

  expect(
    (
      await call("PUT", `/v1/environments/${envId}/runtime`, {
        runtime: "claude-code",
      })
    ).status,
  ).toBe(200);
  const changed = await nextOf(s, "claude_credentials.changed");
  expect(changed.event).toEqual({
    type: "claude_credentials.changed",
    reason: "secret",
    data: await credentials(),
  });
  expect(changed.event.data.data).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ name: "ai-gateway", environments: [] }),
    ]),
  );
});

test("a burst of changes goes out as one frame, with the last change's reason", async () => {
  const s = await open("?types=claude_credentials.changed");
  await call("PUT", "/v1/claude-credentials/order", {
    order: ["work", "default"],
  });
  await call("PUT", "/v1/claude-credentials/pool", { exhaustFirst: true });
  const frames = await framesWithin(s, 600);
  expect(frames.map((f) => JSON.parse(f.data ?? "").reason)).toEqual(["pool"]);
});

const untilTrue = async (check: () => boolean) => {
  for (let i = 0; i < 200 && !check(); i++) {
    await new Promise((r) => setTimeout(r, 5));
  }
  expect(check()).toBe(true);
};

test("a disconnected stream releases its live subscription and its pending credentials timer", async () => {
  const before = liveEvents.listenerCount();
  const coalesce: unknown[] = [];
  const realSetTimeout = globalThis.setTimeout;
  vi.spyOn(globalThis, "setTimeout").mockImplementation(((
    fn: () => void,
    ms?: number,
  ) => {
    const handle = realSetTimeout(fn, ms);
    if (ms === 250) coalesce.push(handle);
    return handle;
  }) as typeof setTimeout);
  const clear = vi.spyOn(globalThis, "clearTimeout");
  const s = await open("?types=claude_credentials.changed");
  expect(liveEvents.listenerCount()).toBe(before + 1);
  // a change inside the coalesce window leaves the stream's timer pending
  liveEvents.credentialsChanged("order");
  expect(coalesce).toHaveLength(1);
  await s.cancel();
  await untilTrue(() => liveEvents.listenerCount() === before);
  expect(clear).toHaveBeenCalledWith(coalesce[0]);
});

test("a usage probe storing a reading reaches the stream with the reading", async () => {
  const s = await open("?types=claude_credentials.changed");
  const probe = createUsageProbe({
    db,
    config,
    log: () => {},
    probe: async () => ({
      kind: "usage",
      usage: {
        fiveHour: { utilization: 0.4, resetsAt: null },
        sevenDay: null,
        probedAt: new Date().toISOString(),
      },
    }),
  });
  await probe.refresh("work");
  const changed = await nextOf(s, "claude_credentials.changed");
  expect(changed.event.reason).toBe("usage");
  const work = changed.event.data.data.find((c) => c.name === "work");
  expect(work?.usage).toMatchObject({ fiveHour: { utilization: 0.4 } });
});

test("a subscription marked limited reaches the stream with its reset", async () => {
  const s = await open("?types=claude_credentials.changed");
  const until = new Date(Date.now() + 60 * 60_000);
  markLimited(db, "work", until);
  const changed = await nextOf(s, "claude_credentials.changed");
  expect(changed.event.reason).toBe("limit");
  const work = changed.event.data.data.find((c) => c.name === "work");
  expect(work?.limitedUntil).toBe(until.toISOString());
});

// --- filters --------------------------------------------------------------------------------------------

/** A running run on a fresh agent, inserted directly so no sprite is involved. */
function runningRun() {
  const envId = readyEnv();
  const n = Math.random().toString(36).slice(2);
  const agentId = `agt_${n}` as AgentId;
  const runId = `run_${n}` as RunId;
  db.insert(agents)
    .values({
      id: agentId,
      envId,
      branch: `claude/${agentId}`,
      status: "running",
    })
    .run();
  db.insert(runs).values({ id: runId, agentId, status: "running" }).run();
  return { envId, agentId, runId };
}

const say = async (runId: RunId) => {
  const res = await app.request("/internal/events", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${mintAgentToken(config.apiKey, runId)}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      runId,
      type: "claude.Message",
      payload: { text: "hi" },
    }),
  });
  expect(res.status).toBe(201);
};

test("a stream filtered by agentId, or by run types alone, gets run events and no live frames", async () => {
  const { envId, agentId, runId } = runningRun();
  for (const query of [`?agentId=${agentId}`, "?types=claude.Message"]) {
    const s = await open(query);
    await call("PATCH", `/v1/environments/${envId}`, { owner: "Ada" });
    await call("PUT", "/v1/claude-credentials/pool", { exhaustFirst: true });
    await new Promise((resolve) => setTimeout(resolve, 350));
    await say(runId);
    const frames = await framesWithin(s, 300);
    expect(frames.map((f) => f.event)).toEqual(["claude.Message"]);
  }
});

test("a stream whose types name a live frame gets that frame and no run events of other types", async () => {
  const { envId, runId } = runningRun();
  const s = await open("?types=environment.updated");
  await say(runId);
  await call("PATCH", `/v1/environments/${envId}`, { owner: "Ada" });
  await call("PUT", "/v1/claude-credentials/pool", { exhaustFirst: true });
  const frames = await framesWithin(s, 500);
  expect(frames.map((f) => f.event)).toEqual(["environment.updated"]);
});

test("?types= naming no known run or live type is refused", async () => {
  const res = await app.request("/v1/stream?types=environment.renamed", {
    headers: { Authorization: admin },
  });
  expect(res.status).toBe(400);
});

test("a live frame leaves the cursor where it was: the next ping carries the same id", async () => {
  const envId = readyEnv();
  const s = await open();
  const before = await s.next();
  liveEvents.environmentChanged(envId);
  await nextOf(s, "environment.updated");
  const after = await s.next();
  expect(after?.comment).toBe("ping");
  expect(after?.id).toBe(before?.id);
});
