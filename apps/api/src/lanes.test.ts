import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SpritesClient } from "@fly/sprites";
import {
  agents,
  type Db,
  environments,
  events,
  migrate,
  openDb,
  runRequests,
  runs,
} from "@sky/db";
import {
  type AgentId,
  type ApiKeyId,
  CreatedApiKey,
  type EnvironmentId,
  type EventType,
  type RunId,
  type RunStatus,
} from "@sky/shared";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { createApp } from "./app.js";
import { mintId } from "./ids.js";
import type { Lanes } from "./lanes.js";
import { spriteNameFor } from "./sprites.js";
import { spritesToken, stubSprites, testConfig } from "./testing/sprites.js";

const config = testConfig();
const admin = config.apiKey;
let dir: string;
let db: Db;
let app: ReturnType<typeof createApp>;

// every time is fixed, so no test depends on the date or the clock
const at = (minutes: number) =>
  new Date(Date.UTC(2026, 0, 1, 0, minutes)).toISOString();
const NOW = 600;
const SINCE = NOW - 4 * 60;

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date(at(NOW)));
  dir = mkdtempSync(join(tmpdir(), "sky-lanes-"));
  writeFileSync(join(dir, "runner.mjs"), "// runner bundle v1\n");
  db = openDb(":memory:");
  migrate(db);
  stubSprites();
  app = createApp({
    db,
    config: { ...config, runnerBundlePath: join(dir, "runner.mjs") },
    sprites: new SpritesClient(spritesToken),
    log: () => {},
    nudgeDeliveries: () => {},
  });
});
afterEach(() => {
  vi.useRealTimers();
  if (db.$client.open) db.$client.close();
  rmSync(dir, { recursive: true, force: true });
});

const get = (query = "", token = admin) =>
  Promise.resolve(
    app.request(`/v1/lanes${query}`, {
      headers: { Authorization: `Bearer ${token}` },
    }),
  );

async function lanes(query = "", token = admin) {
  const res = await get(query, token);
  expect(res.status).toBe(200);
  return (await res.json()) as Lanes;
}

/** Each lane's run ids in order, by environment. */
const runIdsOf = (l: Lanes) =>
  Object.fromEntries(
    l.data.map((lane) => [lane.environmentId, lane.runs.map((r) => r.runId)]),
  );

function readyEnv(name: string): EnvironmentId {
  const id = mintId("env");
  db.insert(environments)
    .values({
      id,
      name,
      repo: "acme/kru",
      setup: "",
      status: "ready",
      spriteName: spriteNameFor(id),
      checkpointId: "v1",
    })
    .run();
  return id;
}

type SeedRun = {
  status: RunStatus;
  createdAt: number;
  events?: { type: EventType; at: number; payload?: object }[];
  /** An open request made at this minute. */
  openRequestAt?: number;
};

/** An agent with the runs given oldest first; returns its id and its runs' ids in that order. */
function seed(
  envId: EnvironmentId,
  runList: SeedRun[],
  s: { ownerKeyId?: ApiKeyId; archivedAt?: string } = {},
) {
  const id = mintId("agt");
  db.insert(agents)
    .values({
      id,
      envId,
      branch: `claude/${id}`,
      status: "idle",
      createdAt: at(0),
      archivedAt: s.archivedAt ?? null,
      ownerKeyId: s.ownerKeyId ?? null,
    })
    .run();
  const runIds: RunId[] = [];
  for (const r of runList) {
    const runId = mintId("run");
    runIds.push(runId);
    db.insert(runs)
      .values({
        id: runId,
        agentId: id,
        status: r.status,
        createdAt: at(r.createdAt),
      })
      .run();
    for (const e of r.events ?? []) {
      db.insert(events)
        .values({ runId, ts: at(e.at), type: e.type, payload: e.payload ?? {} })
        .run();
    }
    if (r.openRequestAt !== undefined) {
      const requestId = mintId("req");
      db.insert(runRequests)
        .values({
          id: requestId,
          runId,
          kind: "question",
          request: { kind: "question", requestId, prompt: "which branch?" },
          createdAt: at(r.openRequestAt),
        })
        .run();
    }
  }
  return { id: id as AgentId, runIds };
}

test("a lane holds the runs that overlap the window: started in it, ended in it, or not ended", async () => {
  const env = readyEnv("trail");
  const a = seed(env, [
    // ended before the window opened
    {
      status: "finished",
      createdAt: SINCE - 100,
      events: [{ type: "run.finished", at: SINCE - 1 }],
    },
    // started before the window, ended inside it
    {
      status: "stopped",
      createdAt: SINCE - 50,
      events: [{ type: "run.stopped", at: SINCE + 10 }],
    },
    // started long before and still running
    { status: "running", createdAt: SINCE - 200 },
    // started inside the window
    {
      status: "finished",
      createdAt: SINCE + 30,
      events: [
        { type: "run.started", at: SINCE + 31 },
        { type: "run.finished", at: SINCE + 90 },
      ],
    },
  ]);

  const l = await lanes();
  expect(l.since).toBe(at(SINCE));
  expect(l.data).toEqual([
    {
      environmentId: env,
      runs: [
        {
          runId: a.runIds[2],
          agentId: a.id,
          startedAt: at(SINCE - 200),
          endedAt: null,
          outcome: "running",
          errorCode: null,
          waitingSince: null,
        },
        {
          runId: a.runIds[1],
          agentId: a.id,
          startedAt: at(SINCE - 50),
          endedAt: at(SINCE + 10),
          outcome: "stopped",
          errorCode: null,
          waitingSince: null,
        },
        {
          runId: a.runIds[3],
          agentId: a.id,
          startedAt: at(SINCE + 30),
          endedAt: at(SINCE + 90),
          outcome: "finished",
          errorCode: null,
          waitingSince: null,
        },
      ],
    },
  ]);
});

test("a failed run carries its error's leading code, and a waiting run when its open request began", async () => {
  const env = readyEnv("trail");
  const a = seed(env, [
    {
      status: "failed",
      createdAt: SINCE + 1,
      events: [
        {
          type: "run.failed",
          at: SINCE + 5,
          payload: { error: "runner_lost: the sprite stopped answering" },
        },
      ],
    },
    {
      status: "failed",
      createdAt: SINCE + 2,
      events: [
        {
          type: "run.failed",
          at: SINCE + 6,
          payload: { error: "Something broke" },
        },
      ],
    },
    {
      status: "waiting",
      createdAt: SINCE + 3,
      events: [{ type: "run.started", at: SINCE + 4 }],
      openRequestAt: SINCE + 20,
    },
  ]);

  const [lane] = (await lanes()).data;
  expect(lane?.runs).toEqual([
    {
      runId: a.runIds[0],
      agentId: a.id,
      startedAt: at(SINCE + 1),
      endedAt: at(SINCE + 5),
      outcome: "failed",
      errorCode: "runner_lost",
      waitingSince: null,
    },
    {
      runId: a.runIds[1],
      agentId: a.id,
      startedAt: at(SINCE + 2),
      endedAt: at(SINCE + 6),
      outcome: "failed",
      errorCode: null,
      waitingSince: null,
    },
    {
      runId: a.runIds[2],
      agentId: a.id,
      startedAt: at(SINCE + 3),
      endedAt: null,
      outcome: "waiting",
      errorCode: null,
      waitingSince: at(SINCE + 20),
    },
  ]);
});

async function mintKey(environmentIds: EnvironmentId[]) {
  const res = await app.request("/v1/keys", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${admin}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ name: "pm", role: "runs", environmentIds }),
  });
  expect(res.status).toBe(201);
  return CreatedApiKey.parse(await res.json());
}

test("a runs key sees only its own agents' runs in its environments; the admin key sees every run", async () => {
  const trail = readyEnv("trail");
  const sky = readyEnv("sky");
  const mine = await mintKey([trail]);
  const theirs = await mintKey([trail, sky]);
  const running = [{ status: "running" as const, createdAt: SINCE + 1 }];
  const a = seed(trail, running, { ownerKeyId: mine.id });
  const b = seed(trail, running, { ownerKeyId: theirs.id });
  const c = seed(sky, running, { ownerKeyId: theirs.id });
  // an agent the key owns in an environment it may no longer use
  const d = seed(sky, running, { ownerKeyId: mine.id });
  const e = seed(trail, running);

  expect(runIdsOf(await lanes("", mine.secret))).toEqual({
    [trail]: a.runIds,
  });
  expect(runIdsOf(await lanes("", theirs.secret))).toEqual({
    [trail]: b.runIds,
    [sky]: c.runIds,
  });
  expect(runIdsOf(await lanes("", admin))).toEqual({
    [trail]: [...a.runIds, ...b.runIds, ...e.runIds],
    [sky]: [...c.runIds, ...d.runIds],
  });
});

test("an environment with no run in the window has no lane; an archived agent's runs still count", async () => {
  const idle = readyEnv("idle");
  const busy = readyEnv("busy");
  readyEnv("never");
  seed(idle, [
    {
      status: "finished",
      createdAt: SINCE - 60,
      events: [{ type: "run.finished", at: SINCE - 30 }],
    },
  ]);
  const archived = seed(
    busy,
    [
      {
        status: "finished",
        createdAt: SINCE + 10,
        events: [{ type: "run.finished", at: SINCE + 20 }],
      },
    ],
    { archivedAt: at(SINCE + 30) },
  );
  expect(runIdsOf(await lanes())).toEqual({ [busy]: archived.runIds });
});

test("a lane holds its 50 most recent runs, oldest first", async () => {
  const crowded = readyEnv("crowded");
  const quiet = readyEnv("quiet");
  const many = seed(
    crowded,
    Array.from({ length: 55 }, (_, i) => ({
      status: "finished" as const,
      createdAt: SINCE + i,
      events: [{ type: "run.finished" as const, at: SINCE + i + 1 }],
    })),
  );
  const few = seed(quiet, [{ status: "running", createdAt: SINCE }]);
  expect(runIdsOf(await lanes())).toEqual({
    [crowded]: many.runIds.slice(5),
    [quiet]: few.runIds,
  });
});

test("hours widens or narrows the window, from 1 to 24", async () => {
  const env = readyEnv("trail");
  const a = seed(env, [
    {
      status: "finished",
      createdAt: NOW - 600,
      events: [{ type: "run.finished", at: NOW - 500 }],
    },
    {
      status: "finished",
      createdAt: NOW - 120,
      events: [{ type: "run.finished", at: NOW - 90 }],
    },
  ]);
  const wide = await lanes("?hours=24");
  expect(wide.since).toBe(at(NOW - 24 * 60));
  expect(runIdsOf(wide)).toEqual({ [env]: a.runIds });
  const narrow = await lanes("?hours=1");
  expect(narrow.since).toBe(at(NOW - 60));
  expect(narrow.data).toEqual([]);
  for (const bad of ["0", "25", "-1", "2.5", "four", ""]) {
    const res = await get(`?hours=${bad}`);
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({
      error: { code: "invalid_query" },
    });
  }
});

test("the lanes need a valid key", async () => {
  const res = await get("", "nope");
  expect(res.status).toBe(401);
});
