import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { SpritesClient } from "@fly/sprites";
import { apiKeys, type Db, environments, migrate, openDb } from "@sky/db";
import type {
  AgentId,
  ApiKeyId,
  EnvironmentBuilding,
  EnvironmentId,
} from "@sky/shared";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { createApp } from "./app.js";
import { keyHashOf } from "./auth.js";
import { spriteNameFor } from "./sprites.js";
import {
  type SpritesWire,
  spritesToken,
  stubSprites,
  testConfig,
} from "./testing/sprites.js";

const CONNECTOR = "VPpb7xConnectorId";
const NOW = Date.now();
const ago = (minutes: number) => new Date(NOW - minutes * 60_000).toISOString();

let dir: string;
let db: Db;
let logs: string[];
let app: ReturnType<typeof createApp>;
let wire: SpritesWire;

const buildApp = (prLookupTimeoutMs?: number) =>
  createApp({
    db,
    config: testConfig({ runnerBundlePath: join(dir, "runner.mjs") }),
    sprites: new SpritesClient(spritesToken),
    log: (line) => logs.push(line),
    nudgeDeliveries: () => {},
    prLookupTimeoutMs,
  });

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "sky-building-"));
  writeFileSync(join(dir, "runner.mjs"), "// runner bundle v1\n");
  db = openDb(":memory:");
  migrate(db);
  wire = stubSprites();
  logs = [];
  app = buildApp();
});
afterEach(async () => {
  await wire.cleanedUp();
  if (db.$client.open) db.$client.close();
  rmSync(dir, { recursive: true, force: true });
});

const auth = { Authorization: `Bearer ${testConfig().apiKey}` };

const run = (stmt: string, ...params: unknown[]) =>
  db.$client.prepare(stmt).run(...params);

function readyEnv(name = `e${Math.random().toString(36).slice(2, 8)}`) {
  const id = `env_${name}` as EnvironmentId;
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
  wire.sprites.add(spriteNameFor(id));
  return id;
}

async function connect(envId: EnvironmentId) {
  const res = await app.request(
    `/v1/environments/${envId}/secrets/GITHUB_CONNECTOR`,
    {
      method: "PUT",
      headers: { ...auth, "Content-Type": "application/json" },
      body: JSON.stringify({ connector: CONNECTOR }),
    },
  );
  expect(res.status).toBe(200);
}

type Seed = {
  /** The latest run's status; `waiting` needs `request`. */
  status: "queued" | "running" | "waiting" | "finished" | "failed";
  request?: "question" | "approval";
  /** When the latest run's last event landed, in minutes ago. */
  at?: number;
  pr?: {
    number: number;
    state?: "open" | "draft" | "merged" | "closed";
    title?: string;
    closedAt?: string;
    lookedUpAt?: string;
  };
  remoteBranch?: string;
  publishedBranch?: string;
  archived?: boolean;
};

let seq = 0;
/** An agent of `envId` whose latest run is as `seed` says, written straight to the database. */
function seedAgent(envId: EnvironmentId, seed: Seed) {
  seq++;
  const agentId = `agt_s${seq}` as AgentId;
  const runId = `run_s${seq}`;
  run(
    `insert into agents (id, env_id, branch, status, remote_branch, archived_at, pr_number, pr_url, pr_title, pr_state, pr_closed_at, pr_looked_up_at)
     values (?, ?, ?, 'idle', ?, ?, ?, ?, ?, ?, ?, ?)`,
    agentId,
    envId,
    `claude/${agentId}`,
    seed.remoteBranch ?? null,
    seed.archived ? ago(1) : null,
    seed.pr?.number ?? null,
    seed.pr ? `https://github.com/acme/kru/pull/${seed.pr.number}` : null,
    seed.pr?.title ?? null,
    seed.pr?.state ?? null,
    seed.pr?.closedAt ?? null,
    seed.pr?.lookedUpAt ?? null,
  );
  const at = ago(seed.at ?? 5);
  const rollup = seed.publishedBranch
    ? JSON.stringify({
        base: "b".repeat(40),
        run: { commits: [], files: 0, added: 0, removed: 0 },
        cumulative: { commits: [], files: 0, added: 0, removed: 0 },
        published: { head: "1".repeat(40), branch: seed.publishedBranch },
      })
    : null;
  run(
    "insert into runs (id, agent_id, status, rollup, created_at) values (?, ?, ?, ?, ?)",
    runId,
    agentId,
    seed.status,
    rollup,
    ago((seed.at ?? 5) + 1),
  );
  run(
    "insert into events (run_id, ts, type, payload) values (?, ?, 'run.started', '{}')",
    runId,
    at,
  );
  if (seed.request) {
    const requestId = `req_s${seq}`;
    run(
      "insert into run_requests (id, run_id, kind, request) values (?, ?, ?, ?)",
      requestId,
      runId,
      seed.request,
      JSON.stringify({ kind: seed.request, requestId }),
    );
  }
  return agentId;
}

type Listed = { id: string; buildingCount: number; hasGithub: boolean };
const listEnvironments = async (headers: Record<string, string> = auth) => {
  const res = await app.request("/v1/environments", { headers });
  expect(res.status).toBe(200);
  return ((await res.json()) as { data: Listed[] }).data;
};

test("the environment list counts each environment's building agents from stored state alone, and says which have GitHub", async () => {
  const busy = readyEnv("busy");
  await connect(busy);
  const quiet = readyEnv("quiet");
  seedAgent(busy, { status: "running" });
  seedAgent(busy, { status: "waiting", request: "approval" });
  // a running agent with an open pull request is one
  seedAgent(busy, { status: "queued", pr: { number: 1, state: "open" } });
  seedAgent(busy, { status: "finished", pr: { number: 2, state: "draft" } });
  // never looked up: counts as open
  seedAgent(busy, { status: "failed", pr: { number: 3 } });
  // landed, listed but not counted
  seedAgent(busy, {
    status: "finished",
    pr: { number: 4, state: "merged", closedAt: ago(60) },
  });
  seedAgent(busy, { status: "finished" });
  seedAgent(busy, { status: "running", archived: true });
  seedAgent(quiet, {
    status: "finished",
    pr: { number: 5, state: "closed", closedAt: ago(60 * 25) },
  });
  const calls = wire.calls.length;

  expect(
    (await listEnvironments()).map(({ id, buildingCount, hasGithub }) => ({
      id,
      buildingCount,
      hasGithub,
    })),
  ).toEqual([
    { id: busy, buildingCount: 5, hasGithub: true },
    { id: quiet, buildingCount: 0, hasGithub: false },
  ]);
  expect(wire.calls).toHaveLength(calls);
});

test("listing many environments reads the counts in a fixed number of statements", async () => {
  const statements = () => {
    const before = db.$client.prepare;
    let n = 0;
    db.$client.prepare = ((sql: string) => {
      n++;
      return before.call(db.$client, sql);
    }) as typeof before;
    return {
      count: () => n,
      restore: () => {
        db.$client.prepare = before;
      },
    };
  };
  readyEnv();
  const one = statements();
  await listEnvironments();
  one.restore();
  for (let i = 0; i < 5; i++) seedAgent(readyEnv(), { status: "running" });
  const many = statements();
  await listEnvironments();
  many.restore();
  expect(many.count()).toBe(one.count());
});

test("an environment's own GET and a PATCH answer with its count too", async () => {
  const envId = readyEnv();
  seedAgent(envId, { status: "running" });
  const got = await app.request(`/v1/environments/${envId}`, { headers: auth });
  expect(await got.json()).toMatchObject({
    buildingCount: 1,
    hasGithub: false,
  });
  const patched = await app.request(`/v1/environments/${envId}`, {
    method: "PATCH",
    headers: { ...auth, "Content-Type": "application/json" },
    body: JSON.stringify({ owner: "pat" }),
  });
  expect(patched.status).toBe(200);
  expect(await patched.json()).toMatchObject({
    buildingCount: 1,
    hasGithub: false,
  });
});

const building = async (
  envId: string,
  query = "",
  headers: Record<string, string> = auth,
) => {
  const res = await app.request(`/v1/environments/${envId}/building${query}`, {
    headers,
  });
  return {
    status: res.status,
    body: (await res.json()) as EnvironmentBuilding,
  };
};

test("building lists waiting, then running, then an ended run's open pull request, then landed, newest first in each, from stored state without the sprite", async () => {
  const envId = readyEnv();
  await connect(envId);
  const finishedOpen = seedAgent(envId, {
    status: "finished",
    at: 3,
    pr: {
      number: 12,
      state: "open",
      title: "Add login",
      lookedUpAt: ago(2),
    },
  });
  const landed = seedAgent(envId, {
    status: "finished",
    at: 1,
    pr: {
      number: 11,
      state: "merged",
      title: "Fix it",
      closedAt: ago(30),
      lookedUpAt: ago(4),
    },
  });
  const runningOld = seedAgent(envId, { status: "running", at: 20 });
  const queued = seedAgent(envId, {
    status: "queued",
    at: 10,
    remoteBranch: "feature/a#b",
  });
  const waiting = seedAgent(envId, {
    status: "waiting",
    request: "question",
    at: 30,
    pr: { number: 13 },
  });
  seedAgent(envId, { status: "finished" });
  seedAgent(envId, {
    status: "finished",
    pr: { number: 9, state: "closed", closedAt: ago(60 * 25) },
  });
  // an old merged pull request, and a final one with no close time: neither is listed
  seedAgent(envId, {
    status: "finished",
    pr: { number: 8, state: "merged", closedAt: ago(60 * 24 * 10) },
  });
  seedAgent(envId, { status: "finished", pr: { number: 7, state: "closed" } });
  seedAgent(envId, { status: "running", archived: true });
  const calls = wire.calls.length;

  const { status, body } = await building(envId);

  expect(status).toBe(200);
  expect(wire.calls).toHaveLength(calls);
  expect(body.items.map((i) => i.agentId)).toEqual([
    waiting,
    queued,
    runningOld,
    finishedOpen,
    landed,
  ]);
  expect(body.items[0]).toEqual({
    agentId: waiting,
    branch: `claude/${waiting}`,
    branchUrl: `https://github.com/acme/kru/tree/claude/${waiting}`,
    run: { state: "waiting_answer", changedAt: ago(30) },
    pr: {
      number: 13,
      url: "https://github.com/acme/kru/pull/13",
      title: null,
      state: null,
      mergedAt: null,
      closedAt: null,
    },
    landed: false,
  });
  expect(body.items[1]).toMatchObject({
    branch: "feature/a#b",
    branchUrl: "https://github.com/acme/kru/tree/feature/a%23b",
    run: { state: "queued" },
    pr: null,
  });
  expect(body.items[4]).toMatchObject({
    landed: true,
    pr: { state: "merged", mergedAt: ago(30), closedAt: ago(30) },
  });
  expect(body.lookedUpAt).toBe(ago(2));
  expect(body.lookup).toBe("ok");
  // the environment's count is the panel's items not yet landed: 4 of the 5
  const [row] = await listEnvironments();
  expect(row?.buildingCount).toBe(4);
  expect(row?.buildingCount).toBe(body.items.filter((i) => !i.landed).length);
});

test("an environment with no GitHub connector lists branches and run states, and says no-connector without a call", async () => {
  const envId = readyEnv();
  const agentId = seedAgent(envId, { status: "running" });
  const calls = wire.calls.length;
  for (const query of ["", "?wait=true"]) {
    const { status, body } = await building(envId, query);
    expect(status).toBe(200);
    expect(body).toEqual({
      items: [expect.objectContaining({ agentId, pr: null })],
      lookedUpAt: null,
      lookup: "no-connector",
    });
  }
  expect(wire.calls).toHaveLength(calls);
});

test("building answers 404 for an unknown environment and one the key may not use, and refuses a bad wait", async () => {
  const mine = readyEnv();
  const theirs = readyEnv();
  const secret = "sky_runs_key_for_building_test";
  db.insert(apiKeys)
    .values({
      id: "key_b1" as ApiKeyId,
      name: "ci",
      keyHash: keyHashOf(secret),
      role: "runs",
      environmentIds: [mine],
    })
    .run();
  const key = { Authorization: `Bearer ${secret}` };
  expect((await building(mine, "", key)).status).toBe(200);
  expect((await building(theirs, "", key)).body).toMatchObject({
    error: { code: "not_found" },
  });
  expect((await building(theirs, "", key)).status).toBe(404);
  expect((await building("env_nope")).status).toBe(404);
  expect((await building("not an id")).status).toBe(404);
  expect((await building(mine, "?wait=soon")).status).toBe(400);
  expect((await app.request(`/v1/environments/${mine}/building`)).status).toBe(
    401,
  );
});

const isLookup = (argv: string[]) =>
  argv[0] === "sh" && argv[2]?.includes(" pr-lookup ") === true;

/** The two files a lookup wrote to the sprite (env, then input), from the wire's call log. */
const writtenLookupFiles = () =>
  wire.calls
    .filter((c) => /^write \S+ \/tmp\/sky-pr-lookup-/.test(c))
    .map((c) => c.split(" ")[2] ?? "");

const removeCall = (envId: EnvironmentId, envFilePath = "", inputPath = "") =>
  `exec ${spriteNameFor(envId)} - rm -f ${envFilePath} ${inputPath}`;

type LookupCall = {
  argv: string[];
  input: { items: { key: string; number: number | null; branch: string }[] };
  envFile: string;
};

/** Answers the runner's `pr-lookup` with what `answer` makes of its input; every other exec as the stub does. */
function lookupAnswers(
  answer: (input: LookupCall["input"]) => {
    exitCode: number;
    stdout?: string;
    stderr?: string;
  },
) {
  const fallback = wire.exec;
  const calls: LookupCall[] = [];
  wire.exec = (argv, sprite) => {
    if (!isLookup(argv)) return fallback(argv, sprite);
    const read = (path: string | undefined) =>
      new TextDecoder().decode(wire.files.get(path ?? "") ?? new Uint8Array());
    const input = JSON.parse(read(argv[5]));
    calls.push({ argv, input, envFile: read(argv[4]) });
    return answer(input);
  };
  return calls;
}

const found = (
  key: string,
  number: number,
  state: string,
  closedAt: string | null = null,
) => ({
  key,
  status: "found",
  number,
  url: `https://github.com/acme/kru/pull/${number}`,
  title: `PR ${number}`,
  state,
  mergedAt: state === "merged" ? closedAt : null,
  closedAt,
});

test("wait=true asks about every agent in ONE exec, writes what it found, and answers from it", async () => {
  const envId = readyEnv();
  await connect(envId);
  const byNumber = seedAgent(envId, {
    status: "finished",
    at: 1,
    pr: { number: 21, state: "open", title: "old title" },
  });
  const merged = seedAgent(envId, {
    status: "finished",
    at: 2,
    pr: { number: 22 },
  });
  const running = seedAgent(envId, { status: "running", at: 3 });
  const published = seedAgent(envId, {
    status: "finished",
    at: 4,
    publishedBranch: "feature/published",
  });
  const errored = seedAgent(envId, {
    status: "finished",
    at: 5,
    pr: { number: 25, state: "draft", title: "kept" },
  });
  // final, and nothing to look up: never asked
  seedAgent(envId, {
    status: "finished",
    pr: { number: 26, state: "merged", closedAt: ago(10) },
  });
  seedAgent(envId, { status: "finished" });
  const mergedAt = "2026-12-12T09:30:00Z";
  const calls = lookupAnswers(() => ({
    exitCode: 0,
    stdout: `${JSON.stringify({
      results: [
        found(byNumber, 21, "open"),
        found(merged, 22, "merged", mergedAt),
        found(running, 30, "draft"),
        { key: published, status: "none" },
        { key: errored, status: "error" },
      ],
    })}\n`,
  }));

  const { status, body } = await building(envId, "?wait=true");

  expect(status).toBe(200);
  expect(calls).toHaveLength(1);
  expect(calls[0]?.input.items).toEqual([
    { key: byNumber, number: 21, branch: `claude/${byNumber}` },
    { key: merged, number: 22, branch: `claude/${merged}` },
    { key: running, number: null, branch: `claude/${running}` },
    { key: published, number: null, branch: "feature/published" },
    { key: errored, number: 25, branch: `claude/${errored}` },
  ]);
  expect(body.lookup).toBe("ok");
  const byId = new Map(body.items.map((i) => [i.agentId, i]));
  expect(byId.get(byNumber)).toMatchObject({
    pr: { number: 21, title: "PR 21", state: "open" },
  });
  expect(byId.get(merged)).toMatchObject({
    landed: true,
    pr: {
      state: "merged",
      mergedAt: "2026-12-12T09:30:00.000Z",
      closedAt: "2026-12-12T09:30:00.000Z",
    },
  });
  expect(byId.get(running)).toMatchObject({
    pr: { number: 30, state: "draft", title: "PR 30" },
  });
  expect(byId.get(errored)).toMatchObject({
    pr: { number: 25, state: "draft", title: "kept" },
  });
  expect(byId.has(published)).toBe(false);
  expect(body.lookedUpAt).toEqual(expect.any(String));
  expect(Date.parse(body.lookedUpAt ?? "")).toBeGreaterThan(NOW - 1000);
  // the files carry the connector, so they go 0600 and never outlive the call
  const [, , , , envFilePath, inputPath] = calls[0]?.argv ?? [];
  expect(wire.modes.get(envFilePath ?? "")).toBe("0600");
  expect(wire.modes.get(inputPath ?? "")).toBe("0600");
  expect(wire.calls).toContain(
    `exec ${spriteNameFor(envId)} - rm -f ${envFilePath} ${inputPath}`,
  );
  expect(calls[0]?.envFile).toContain(CONNECTOR);
  expect(calls[0]?.argv[2]).toContain(' pr-lookup --deadline-ms "$3" "$2"');

  // a later read answers from what was stored, with no call
  const after = wire.calls.length;
  const cached = await building(envId);
  expect(cached.body).toEqual(body);
  expect(wire.calls).toHaveLength(after);
});

test("an environment with nothing to look up refreshes without waking its sprite", async () => {
  const envId = readyEnv();
  await connect(envId);
  seedAgent(envId, { status: "finished" });
  const calls = wire.calls.length;
  const { body } = await building(envId, "?wait=true");
  expect(body).toEqual({ items: [], lookedUpAt: null, lookup: "ok" });
  expect(wire.calls).toHaveLength(calls);
});

test("a lookup whose every item errored, or whose exec fails, answers the last known items as failed, and wait=false says so after", async () => {
  const envId = readyEnv();
  await connect(envId);
  const agentId = seedAgent(envId, {
    status: "finished",
    pr: { number: 4, state: "open", title: "known", lookedUpAt: ago(60) },
  });
  const known = await building(envId);
  for (const outcome of [
    {
      exitCode: 1,
      stdout: `${JSON.stringify({ results: [{ key: agentId, status: "error" }] })}\n`,
      stderr: "pr-lookup: gateway down\n",
    },
    { exitCode: 2, stderr: "usage\n" },
    { exitCode: 0, stdout: "not json\n" },
  ]) {
    const calls = lookupAnswers(() => outcome);
    const { status, body } = await building(envId, "?wait=true");
    expect(status).toBe(200);
    expect(body).toEqual({ ...known.body, lookup: "failed" });
    // the files carry the connector, so a failed lookup removes them too
    expect(calls).toHaveLength(1);
    expect(wire.calls).toContain(
      removeCall(envId, calls[0]?.argv[4], calls[0]?.argv[5]),
    );
    expect((await building(envId)).body.lookup).toBe("failed");
  }
  expect(logs.some((l) => l.includes("gateway down"))).toBe(true);

  lookupAnswers(() => ({
    exitCode: 0,
    stdout: `${JSON.stringify({ results: [found(agentId, 4, "open")] })}\n`,
  }));
  expect((await building(envId, "?wait=true")).body.lookup).toBe("ok");
  expect((await building(envId)).body.lookup).toBe("ok");
});

test("a lookup past its time box answers the last known items as failed, keeps what was stored, removes its files, and never throws", async () => {
  app = buildApp(150);
  const envId = readyEnv();
  await connect(envId);
  seedAgent(envId, {
    status: "running",
    pr: { number: 4, state: "open", title: "known", lookedUpAt: ago(60) },
  });
  const known = await building(envId);
  wire.hangs = (call) => call.includes(" pr-lookup ");
  const started = Date.now();
  const { status, body } = await building(envId, "?wait=true");
  expect(Date.now() - started).toBeLessThan(3000);
  expect(status).toBe(200);
  expect(body).toEqual({ ...known.body, lookup: "failed" });
  expect((await building(envId)).body).toEqual(body);
  await wire.hangsSettled();
  expect(
    logs.some((l) => l.includes("pr lookup") && l.includes("failed")),
  ).toBe(true);
  const [envFilePath, inputPath] = writtenLookupFiles();
  expect(envFilePath).toMatch(/\.env$/);
  await vi.waitFor(() =>
    expect(wire.calls).toContain(removeCall(envId, envFilePath, inputPath)),
  );
});

test("an exec that finishes after the time box with a found pull request changes nothing stored", async () => {
  app = buildApp(150);
  const envId = readyEnv();
  await connect(envId);
  const agentId = seedAgent(envId, {
    status: "running",
    pr: { number: 4, state: "open", title: "known", lookedUpAt: ago(60) },
  });
  const known = await building(envId);
  let release = () => {};
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  wire.gate = (call) => (call.includes(" pr-lookup ") ? held : undefined);
  const late = lookupAnswers(() => ({
    exitCode: 0,
    stdout: `${JSON.stringify({
      results: [{ ...found(agentId, 4, "merged", ago(1)), title: "late" }],
    })}\n`,
  }));

  expect((await building(envId, "?wait=true")).body.lookup).toBe("failed");
  release();
  // the runner's answer is produced after the caller was told `failed`
  await vi.waitFor(() => expect(late).toHaveLength(1));
  const after = await building(envId);
  expect(after.body).toEqual({ ...known.body, lookup: "failed" });
  expect(after.body.items[0]?.pr?.title).toBe("known");
});

test("the runner is handed what is left of the refresh's budget once the sprite is ready, less its start-up", async () => {
  const envId = readyEnv();
  await connect(envId);
  seedAgent(envId, { status: "running" });
  const calls = lookupAnswers(() => ({ exitCode: 1, stderr: "down\n" }));
  // every exec before the lookup's (the bundle check and install) is slow
  wire.gate = (call) => (call.includes(" pr-lookup ") ? undefined : sleep(300));
  await building(envId, "?wait=true");
  const runnerMs = Number(calls[0]?.argv[6]);
  // 25 s in all, 3 s of it the runner's start and output, 300 ms or more spent before the exec
  expect(runnerMs).toBeLessThanOrEqual(21_700);
  expect(runnerMs).toBeGreaterThan(15_000);
});

test("a lookup abandoned at its time box keeps its slot until it ends: a caller meanwhile is answered failed at once and starts none", async () => {
  app = buildApp(150);
  const envId = readyEnv();
  await connect(envId);
  const agentId = seedAgent(envId, { status: "running" });
  const ENV_FILE = /^write \S+ \/tmp\/sky-pr-lookup-.+\.env$/;
  const lookups = () => wire.calls.filter((c) => ENV_FILE.test(c)).length;
  const cleaningUp = () =>
    wire.calls.some((c) => c.includes(" rm -f /tmp/sky-pr-lookup-"));
  wire.hangs = (call) => call.includes(" pr-lookup ");
  let release = () => {};
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  // the abandoned lookup is still removing its files in the sprite
  wire.gate = (call) =>
    call.includes(" rm -f /tmp/sky-pr-lookup-") ? held : undefined;

  expect((await building(envId, "?wait=true")).body.lookup).toBe("failed");
  await vi.waitFor(() => expect(cleaningUp()).toBe(true));
  const started = Date.now();
  const meanwhile = await building(envId, "?wait=true");
  expect(Date.now() - started).toBeLessThan(1000);
  expect(meanwhile.body.lookup).toBe("failed");
  expect(lookups()).toBe(1);

  release();
  wire.hangs = () => false;
  lookupAnswers(() => ({
    exitCode: 0,
    stdout: `${JSON.stringify({ results: [found(agentId, 8, "open")] })}\n`,
  }));
  await vi.waitFor(async () => {
    expect((await building(envId, "?wait=true")).body.lookup).toBe("ok");
  });
  expect(lookups()).toBe(2);
});

test("concurrent wait=true callers share one lookup", async () => {
  const envId = readyEnv();
  await connect(envId);
  const agentId = seedAgent(envId, { status: "running" });
  const calls = lookupAnswers(() => ({
    exitCode: 0,
    stdout: `${JSON.stringify({ results: [found(agentId, 8, "open")] })}\n`,
  }));
  const [a, b] = await Promise.all([
    building(envId, "?wait=true"),
    building(envId, "?wait=true"),
  ]);
  expect(calls).toHaveLength(1);
  expect(a.body).toEqual(b.body);
  // once it has ended the slot is free: the next caller looks up afresh
  await vi.waitFor(async () => {
    await building(envId, "?wait=true");
    expect(calls).toHaveLength(2);
  });
});

test("neither the connector nor the gateway's credentials reach a response, a log line, an exec's argv or a file written to the sprite", async () => {
  const GATEWAY_PASSWORD = "gw-s3cret-pass";
  const GATEWAY = `https://sky:${GATEWAY_PASSWORD}@gateway.test/v1/gateway/github`;
  const envId = readyEnv("leak");
  await connect(envId);
  const put = await app.request(
    `/v1/environments/${envId}/secrets/GITHUB_GATEWAY_URL`,
    {
      method: "PUT",
      headers: { ...auth, "Content-Type": "application/json" },
      body: JSON.stringify({ value: GATEWAY }),
    },
  );
  expect(put.status).toBe(200);
  const agentId = seedAgent(envId, { status: "running" });
  const failing = lookupAnswers(() => ({
    exitCode: 1,
    stderr: `pr-lookup: ${agentId}: fetch ${GATEWAY}/${CONNECTOR}/repos failed\n`,
  }));
  const failed = await building(envId, "?wait=true");
  expect(failed.body.lookup).toBe("failed");
  const succeeding = lookupAnswers(() => ({
    exitCode: 0,
    stdout: `${JSON.stringify({ results: [found(agentId, 8, "open")] })}\n`,
  }));
  const ok = await building(envId, "?wait=true");
  expect(ok.body.lookup).toBe("ok");
  const listed = await app.request("/v1/environments", { headers: auth });

  // the lookup does hand the env file the secrets, so the scan below can fail
  for (const call of [failing[0], succeeding[0]]) {
    expect(call?.envFile).toContain(CONNECTOR);
    expect(call?.envFile).toContain(GATEWAY_PASSWORD);
  }
  const inputs = [...failing, ...succeeding].map((c) =>
    JSON.stringify(c.input),
  );
  const sentToSprite = [...wire.files.entries()]
    .filter(([path]) => !path.endsWith(".env"))
    .map(([, bytes]) => new TextDecoder().decode(bytes));
  for (const text of [
    JSON.stringify(failed.body),
    JSON.stringify(ok.body),
    await listed.text(),
    ...logs,
    ...wire.calls,
    ...wire.execUrls,
    ...failing.flatMap((c) => c.argv),
    ...inputs,
    ...sentToSprite,
  ]) {
    for (const secret of [CONNECTOR, GATEWAY_PASSWORD, GATEWAY]) {
      expect(text).not.toContain(secret);
    }
  }
  // the failed lookup's stderr quoted both, and the log has them taken out
  expect(logs).toContain(
    `pr lookup in environment leak failed: pr-lookup: ${agentId}: fetch [redacted]/[redacted]/repos failed`,
  );
});

test("a refresh that changes the count wakes the environment's live stream", async () => {
  const { liveEvents } = await import("./live-events.js");
  const envId = readyEnv();
  await connect(envId);
  const agentId = seedAgent(envId, {
    status: "finished",
    publishedBranch: "feature/x",
  });
  const signals: unknown[] = [];
  const stop = liveEvents.subscribe((s) => signals.push(s));
  try {
    lookupAnswers(() => ({
      exitCode: 0,
      stdout: `${JSON.stringify({ results: [found(agentId, 3, "open")] })}\n`,
    }));
    await building(envId, "?wait=true");
    expect(signals).toEqual([
      { kind: "environment", environmentId: envId, change: "updated" },
    ]);
    // the same answer again changes no count
    await building(envId, "?wait=true");
    expect(signals).toHaveLength(1);
  } finally {
    stop();
  }
  const [listed] = await listEnvironments();
  expect(listed?.buildingCount).toBe(1);
});
