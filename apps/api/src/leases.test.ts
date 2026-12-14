import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SpritesClient } from "@fly/sprites";
import { type Db, environments, migrate, openDb, runs } from "@sky/db";
import type { EnvironmentId, RunId } from "@sky/shared";
import { eq } from "drizzle-orm";
import { HttpResponse, http } from "msw";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { server } from "../../../test/msw.js";
import { createApp } from "./app.js";
import { RUNNER_ENV_NAMES, V2_RUNNER_START } from "./launch.js";
import { createLeases, LEASE_MS, type Leases } from "./leases.js";
import { KnownSecrets } from "./redact.js";
import { type SpriteOps, spriteNameFor, spriteNameIn } from "./sprites.js";
import {
  type SpritesWire,
  spritesBetaToken,
  spritesToken,
  stubSprites,
  testConfig,
} from "./testing/sprites.js";

vi.setConfig({ testTimeout: 30_000 });

let dir: string;
let db: Db;
let wire: SpritesWire;
let logs: string[];
let leases: Leases;
let app: ReturnType<typeof createApp>;

const config = () =>
  testConfig({
    runnerBundlePath: join(dir, "runner.mjs"),
    spritesTokenBeta: spritesBetaToken,
  });
const json = {
  Authorization: `Bearer ${testConfig().apiKey}`,
  "Content-Type": "application/json",
};

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "sky-leases-"));
  writeFileSync(join(dir, "runner.mjs"), "// runner bundle\n");
  db = openDb(":memory:");
  migrate(db);
  wire = stubSprites();
  logs = [];
  leases = createLeases({
    db,
    log: (line) => logs.push(line),
    nudgeDeliveries: () => {},
  });
  app = createApp({
    db,
    config: config(),
    sprites: new SpritesClient(spritesToken),
    spritesBeta: new SpritesClient(spritesBetaToken),
    log: (line) => logs.push(line),
    nudgeDeliveries: () => {},
    launchWatchMs: 50,
    memoryRereadMs: 5,
    memoryRereadWindowMs: 120,
    leases,
  });
});
afterEach(async () => {
  await wire.cleanedUp();
  if (db.$client.open) db.$client.close();
  rmSync(dir, { recursive: true, force: true });
});

const opsFor = (): SpriteOps => ({
  client: new SpritesClient(spritesToken),
  betaClient: new SpritesClient(spritesBetaToken),
  log: (line) => logs.push(line),
  secrets: new KnownSecrets(),
  timeoutMs: 5_000,
  longTimeoutMs: 10_000,
});

function readyEnv(version: "v1" | "v2"): {
  envId: EnvironmentId;
  sprite: string;
} {
  const envId = `env_${Math.random().toString(36).slice(2)}` as EnvironmentId;
  const sprite =
    version === "v2" ? spriteNameIn("v2", envId) : spriteNameFor(envId);
  db.insert(environments)
    .values({
      id: envId,
      name: envId,
      repo: "acme/kru",
      setup: "",
      status: "ready",
      spriteName: sprite,
      checkpointId: "v1",
      concurrency: 4,
    })
    .run();
  wire.sprites.add(sprite);
  return { envId, sprite };
}

const launch = async (envId: string) => {
  const res = await app.request("/v1/agents", {
    method: "POST",
    headers: json,
    body: JSON.stringify({ envId, prompt: "fix the flaky test" }),
  });
  expect(res.status).toBe(202);
  return (await res.json()) as { run: { id: RunId } };
};

const sessionOpened = (count = 1) =>
  vi.waitFor(() => expect(wire.sessions).toHaveLength(count));

const setStatus = (runId: RunId, status: "running" | "waiting" | "finished") =>
  db.update(runs).set({ status }).where(eq(runs.id, runId)).run();

const leaseCalls = () => wire.calls.filter((c) => c.startsWith("keep-awake"));

const warningsOf = (runId: string) =>
  (
    db.$client
      .prepare(
        "select payload from events where run_id = ? and type = 'runner.warning' order by id",
      )
      .all(runId) as { payload: string }[]
  ).map((e) => (JSON.parse(e.payload) as { message: string }).message);

const freeOutput = (availableMb: number) =>
  `               total        used        free      shared  buff/cache   available
Mem:           16000        9019        1500         100        5000        ${availableMb}
Swap:              0           0           0
`;

/** `free` answers each figure in turn, then the last one for good. */
const freeAnswers = (...figures: number[]) => {
  const exec = wire.exec;
  let read = 0;
  wire.exec = (argv) =>
    argv[0] === "free"
      ? {
          exitCode: 0,
          stdout: freeOutput(
            figures[Math.min(read++, figures.length - 1)] ?? 0,
          ),
        }
      : exec(argv);
  return () => read;
};

test("a v2 launch takes the lease before the runner starts, tells the runner it is on v2, and sends nothing to the sprite's Tasks socket", async () => {
  const { envId, sprite } = readyEnv("v2");
  await launch(envId);
  await sessionOpened();
  expect(wire.keepAwake).toEqual([{ sprite, durationMs: LEASE_MS }]);
  expect(LEASE_MS).toBe(15 * 60_000);
  const lease = wire.calls.findIndex((c) => c === `keep-awake ${sprite}`);
  const session = wire.calls.findIndex((c) => c.startsWith("session "));
  expect(lease).toBeGreaterThanOrEqual(0);
  expect(lease).toBeLessThan(session);
  expect(wire.sessions[0]?.env.SKY_SPRITES_VERSION).toBe("v2");
  expect(wire.calls.some((c) => c.includes("curl"))).toBe(false);
});

test("a v1 launch is unchanged: the Tasks API task by curl, no lease, and no v2 marker for the runner", async () => {
  const { envId } = readyEnv("v1");
  await launch(envId);
  await sessionOpened();
  expect(wire.keepAwake).toEqual([]);
  expect(
    wire.calls.filter((c) => c.includes(" curl ") && c.includes("-X PUT")),
  ).toHaveLength(1);
  expect(wire.sessions[0]?.env.SKY_SPRITES_VERSION).toBeUndefined();
  await leases.renew(opsFor());
  expect(leaseCalls()).toEqual([]);
});

test("a lease is renewed while a run works, not while every run waits, and ended once when the last run is over", async () => {
  const { envId, sprite } = readyEnv("v2");
  const { run } = await launch(envId);
  await sessionOpened();
  const ops = opsFor();
  expect(wire.keepAwake).toHaveLength(1);

  // starting counts as working
  await leases.renew(ops);
  expect(wire.keepAwake).toHaveLength(2);
  expect(wire.keepAwake.at(-1)).toEqual({ sprite, durationMs: LEASE_MS });
  setStatus(run.id, "running");
  await leases.renew(ops);
  expect(wire.keepAwake).toHaveLength(3);
  expect(wire.keepAwakeEnded).toEqual([]);

  // a run waiting on a person lets the sprite go, once, and then nothing more is sent
  setStatus(run.id, "waiting");
  await leases.renew(ops);
  expect(wire.keepAwakeEnded).toEqual([sprite]);
  const before = leaseCalls().length;
  await leases.renew(ops);
  await leases.renew(ops);
  expect(leaseCalls()).toHaveLength(before);
  expect(wire.leaseUntil.has(sprite)).toBe(false);

  // the decision comes: the sprite is held again, and let go once when the run ends
  setStatus(run.id, "running");
  await leases.renew(ops);
  expect(wire.keepAwake).toHaveLength(4);
  expect(wire.leaseUntil.has(sprite)).toBe(true);
  setStatus(run.id, "finished");
  await leases.renew(ops);
  await leases.renew(ops);
  expect(wire.keepAwakeEnded).toEqual([sprite, sprite]);
});

test("a sprite with one run waiting and another working stays held", async () => {
  const { envId, sprite } = readyEnv("v2");
  const first = await launch(envId);
  await sessionOpened();
  const second = await launch(envId);
  await sessionOpened(2);
  const ops = opsFor();
  setStatus(first.run.id, "waiting");
  setStatus(second.run.id, "running");
  await leases.renew(ops);
  expect(wire.keepAwakeEnded).toEqual([]);
  expect(wire.leaseUntil.has(sprite)).toBe(true);
  setStatus(second.run.id, "waiting");
  await leases.renew(ops);
  expect(wire.keepAwakeEnded).toEqual([sprite]);
});

test("a restarted API picks up the active runs from their rows on its first renewal, and ends the lease when they end", async () => {
  const { envId, sprite } = readyEnv("v2");
  const { run } = await launch(envId);
  await sessionOpened();
  setStatus(run.id, "running");
  const restarted = createLeases({
    db,
    log: (line) => logs.push(line),
    nudgeDeliveries: () => {},
  });
  const before = wire.keepAwake.length;
  await restarted.renew(opsFor());
  expect(wire.keepAwake).toHaveLength(before + 1);
  expect(wire.keepAwake.at(-1)).toEqual({ sprite, durationMs: LEASE_MS });
  setStatus(run.id, "finished");
  await restarted.renew(opsFor());
  expect(wire.keepAwakeEnded).toEqual([sprite]);
});

test("v1 sprites and sprites with no active run are never sent a lease call", async () => {
  const v1 = readyEnv("v1");
  readyEnv("v2");
  await launch(v1.envId);
  await sessionOpened();
  await leases.renew(opsFor());
  await leases.renew(opsFor());
  expect(leaseCalls()).toEqual([]);
});

test("a renewal that keeps failing leaves one warning per streak on the run, naming the sprite and the error, and never fails the run", async () => {
  const { envId, sprite } = readyEnv("v2");
  const { run } = await launch(envId);
  await sessionOpened();
  setStatus(run.id, "running");
  const ops = opsFor();
  wire.keepAwakeStatus = 500;
  await leases.renew(ops);
  await leases.renew(ops);
  await leases.renew(ops);
  const first = warningsOf(run.id);
  expect(first).toHaveLength(1);
  expect(first[0]).toContain(sprite);
  expect(first[0]).toContain("500");
  expect(first[0]).not.toContain(spritesBetaToken);
  expect(
    logs.some((l) =>
      l.includes(`renewing the keep-awake lease of ${sprite} failed`),
    ),
  ).toBe(true);
  expect(
    db.$client.prepare("select status from runs where id = ?").get(run.id),
  ).toEqual({ status: "running" });

  // it recovers, then fails again: a new streak, warned of again
  wire.keepAwakeStatus = 200;
  await leases.renew(ops);
  expect(warningsOf(run.id)).toHaveLength(1);
  wire.keepAwakeStatus = 500;
  await leases.renew(ops);
  expect(warningsOf(run.id)).toHaveLength(2);
});

test("a lease that can't be taken at launch never fails the launch, and the next renewal tries again", async () => {
  const { envId, sprite } = readyEnv("v2");
  wire.keepAwakeStatus = 503;
  const { run } = await launch(envId);
  await sessionOpened();
  expect(logs.some((l) => l.includes("hold sprite failed"))).toBe(true);
  expect(
    db.$client.prepare("select status from runs where id = ?").get(run.id),
  ).toEqual({ status: "starting" });
  wire.keepAwakeStatus = 200;
  await leases.renew(opsFor());
  expect(wire.leaseUntil.has(sprite)).toBe(true);
});

test("a failed DELETE is logged, not retried every renewal, and fails nothing", async () => {
  const { envId, sprite } = readyEnv("v2");
  const { run } = await launch(envId);
  await sessionOpened();
  const ops = opsFor();
  setStatus(run.id, "finished");
  wire.keepAwakeEndStatus = 500;
  await leases.renew(ops);
  await leases.renew(ops);
  expect(wire.keepAwakeEnded).toEqual([sprite]);
  expect(
    logs.some((l) =>
      l.includes(`ending the keep-awake lease of ${sprite} failed`),
    ),
  ).toBe(true);
});

test("the stand-in reads a lease with GET and ends it with DELETE", async () => {
  const { sprite } = readyEnv("v2");
  const { betaClient } = opsFor();
  const base = `${betaClient?.baseURL}/v1/sprites/${sprite}/keep-awake`;
  const headers = { Authorization: `Bearer ${spritesBetaToken}` };
  await fetch(base, {
    method: "POST",
    headers,
    body: JSON.stringify({ duration_ms: 60_000 }),
  });
  const read = await fetch(base, { headers });
  expect(
    ((await read.json()) as { keep_awake_until_ms: number })
      .keep_awake_until_ms,
  ).toBeGreaterThan(Date.now());
  expect((await fetch(base, { method: "DELETE", headers })).status).toBe(204);
  const after = await fetch(base, { headers });
  expect(
    ((await after.json()) as { keep_awake_until_ms: number | null })
      .keep_awake_until_ms,
  ).toBeNull();
});

test("a v2 sprite whose memory reads low right after a wake is read again, and launches once it recovers", async () => {
  const { envId } = readyEnv("v2");
  const reads = freeAnswers(845, 845, 15_700);
  await launch(envId);
  await sessionOpened();
  expect(reads()).toBe(3);
});

test("a v2 sprite whose memory stays under the floor for the whole window is refused with sprite_low_memory, after more than one read", async () => {
  const { envId } = readyEnv("v2");
  const reads = freeAnswers(500);
  const { run } = await launch(envId);
  await vi.waitFor(() =>
    expect(
      db.$client.prepare("select status from runs where id = ?").get(run.id),
    ).toEqual({ status: "failed" }),
  );
  expect(reads()).toBeGreaterThan(2);
  expect(wire.sessions).toHaveLength(0);
});

test("a v1 sprite under the floor is refused on the first read, with no second one", async () => {
  const { envId } = readyEnv("v1");
  const reads = freeAnswers(500, 15_700);
  const { run } = await launch(envId);
  await vi.waitFor(() =>
    expect(
      db.$client.prepare("select status from runs where id = ?").get(run.id),
    ).toEqual({ status: "failed" }),
  );
  expect(reads()).toBe(1);
  expect(wire.sessions).toHaveLength(0);
});

// what `sky-v2-test`, an idle 16 GB v2 sprite, printed: `free -m` all but full, its processes nearly idle
const freeRow = (availableMb: number) =>
  `               total        used        free      shared  buff/cache   available
Mem:           16015       15000         643           3         723        ${availableMb}
Swap:              0           0           0
`;
const MEASURED_FREE = freeRow(1015);
const MiB = 1024 * 1024;
/** The committed read's output: meminfo and `memory.current` as measured, `memory.stat` with no file cache unless given. */
const committedOutput = ({
  committedKb = 427_328,
  current = 41_029_632,
  stat = "file 0\nshmem 0\nfile_dirty 0\nfile_writeback 0",
  max = "max",
}: {
  committedKb?: number;
  current?: number;
  stat?: string;
  max?: string;
} = {}) =>
  `== meminfo
MemTotal:       16400128 kB
MemAvailable:    5239856 kB
Committed_AS:     ${committedKb} kB
== memory.current and memory.stat
${current}
${stat}
== memory.max
${max}
`;

type Answer = string | { exitCode: number; stderr: string };

/**
 * `free -m` prints `free` (the measured reading by default), and the committed read answers each of
 * `committed` in turn, then the last one for good: a string as its stdout, or an exit as given.
 */
const measuredSprite = ({
  free = MEASURED_FREE,
  committed,
}: {
  free?: string;
  committed: Answer[];
}) => {
  const exec = wire.exec;
  const reads = { free: 0, committed: 0 };
  wire.exec = (argv, sprite) => {
    if (argv[0] === "free") {
      reads.free++;
      return { exitCode: 0, stdout: free };
    }
    if (argv[0] === "bash" && argv[2]?.includes("== meminfo")) {
      const answer =
        committed[Math.min(reads.committed++, committed.length - 1)] ?? "";
      return typeof answer === "string"
        ? { exitCode: 0, stdout: answer }
        : answer;
    }
    return exec(argv, sprite);
  };
  return reads;
};

const failureOf = (runId: RunId) =>
  (
    db.$client
      .prepare(
        "select json_extract(payload, '$.error') as error from events where run_id = ? and type = 'run.failed'",
      )
      .get(runId) as { error: string } | undefined
  )?.error;

const failed = (runId: RunId) =>
  vi.waitFor(() =>
    expect(
      db.$client.prepare("select status from runs where id = ?").get(runId),
    ).toEqual({ status: "failed" }),
  );

const FREE_ONLY = (sprite: string) =>
  `sprite_low_memory: sprite ${sprite} has 1015 MB of memory available (of 16015 MB), below the 1024 MB floor; wait for a run on it to finish or lower the environment's concurrency, then retry`;

test("a v2 sprite whose free -m is under the floor but whose processes committed 417 MB with no cgroup limit launches, logging both figures", async () => {
  const { envId, sprite } = readyEnv("v2");
  const reads = measuredSprite({ committed: [committedOutput()] });
  const { run } = await launch(envId);
  await sessionOpened();
  expect(reads).toEqual({ free: 1, committed: 1 });
  expect(logs).toContain(
    `launching ${run.id}: ${sprite} has 1015 MB of memory available (of 16015 MB) by free -m, below the 1024 MB floor, but 15597 MB left after 418 MB committed (Committed_AS) of its 16015 MB MemTotal; launching`,
  );
});

test("a v2 sprite under the floor by free -m and by what it has committed is refused, the message naming both", async () => {
  const { envId, sprite } = readyEnv("v2");
  // 16,015 MB less 15,137 MB committed leaves 878 MB
  const reads = measuredSprite({
    committed: [committedOutput({ committedKb: 15_500_000 })],
  });
  const { run } = await launch(envId);
  await failed(run.id);
  expect(failureOf(run.id)).toBe(
    `sprite_low_memory: sprite ${sprite} has 1015 MB of memory available (of 16015 MB) and 878 MB left after 15137 MB committed (Committed_AS) of its 16015 MB MemTotal, both below the 1024 MB floor; wait for a run on it to finish or lower the environment's concurrency, then retry`,
  );
  expect(reads.committed).toBeGreaterThan(1);
  expect(wire.sessions).toHaveLength(0);
});

test("a v2 sprite low by both that recovers by what it has committed on a later read launches", async () => {
  const { envId } = readyEnv("v2");
  const reads = measuredSprite({
    committed: [
      committedOutput({ committedKb: 15_500_000 }),
      committedOutput(),
    ],
  });
  await launch(envId);
  await sessionOpened();
  expect(reads).toEqual({ free: 2, committed: 2 });
});

test("the floor is inclusive: free -m at 1024 MB launches without the committed read, at 1023 MB it reads it", async () => {
  const at = readyEnv("v2");
  const atReads = measuredSprite({
    free: freeRow(1024),
    committed: [committedOutput({ committedKb: 15_500_000 })],
  });
  await launch(at.envId);
  await sessionOpened();
  expect(atReads).toEqual({ free: 1, committed: 0 });

  const under = readyEnv("v2");
  const underReads = measuredSprite({
    free: freeRow(1023),
    committed: [committedOutput({ committedKb: 15_500_000 })],
  });
  const { run } = await launch(under.envId);
  await failed(run.id);
  expect(underReads.committed).toBeGreaterThan(0);
});

test("a committed headroom of exactly the floor launches", async () => {
  const { envId } = readyEnv("v2");
  // 16,015 MB less 14,991 MB committed leaves 1,024 MB
  measuredSprite({
    committed: [committedOutput({ committedKb: 14_991 * 1024 })],
  });
  await launch(envId);
  await sessionOpened();
});

test("against a numeric memory.max, a cgroup holding more than Committed_AS decides, and the message names memory.current and memory.max", async () => {
  const { envId, sprite } = readyEnv("v2");
  measuredSprite({
    committed: [
      committedOutput({ current: 7500 * MiB, max: String(8192 * MiB) }),
    ],
  });
  const { run } = await launch(envId);
  await failed(run.id);
  expect(failureOf(run.id)).toContain(
    `sprite ${sprite} has 1015 MB of memory available (of 16015 MB) and 692 MB left after 7500 MB held by its cgroup (memory.current less file cache) of its 8192 MB memory.max, both below the 1024 MB floor`,
  );
});

test("a cgroup whose memory.current is mostly file cache launches: the cache isn't counted against it", async () => {
  const { envId, sprite } = readyEnv("v2");
  // after a clone and a build: 15,000 MB charged, 14,000 MB of it file cache, 100 MB of that shmem and 50 dirty
  measuredSprite({
    committed: [
      committedOutput({
        current: 15_000 * MiB,
        stat: `file ${14_000 * MiB}\nshmem ${100 * MiB}\nfile_dirty ${50 * MiB}\nfile_writeback 0`,
      }),
    ],
  });
  const { run } = await launch(envId);
  await sessionOpened();
  expect(logs).toContain(
    `launching ${run.id}: ${sprite} has 1015 MB of memory available (of 16015 MB) by free -m, below the 1024 MB floor, but 14865 MB left after 1150 MB held by its cgroup (memory.current less file cache) of its 16015 MB MemTotal; launching`,
  );
});

test("a v2 sprite whose committed read exits nonzero falls back to free -m, logging the exit and its stderr", async () => {
  const { envId, sprite } = readyEnv("v2");
  const reads = measuredSprite({
    committed: [
      { exitCode: 1, stderr: "cat: /proc/meminfo: Permission denied\n" },
    ],
  });
  const { run } = await launch(envId);
  await failed(run.id);
  expect(failureOf(run.id)).toBe(FREE_ONLY(sprite));
  expect(reads.committed).toBeGreaterThan(0);
  expect(logs).toContain(
    `launching ${run.id}: the committed memory of ${sprite} could not be used, exit 1: "cat: /proc/meminfo: Permission denied"; free -m alone decides`,
  );
});

test("a v2 sprite whose committed read is unrecognised falls back to free -m, logging what came back", async () => {
  const { envId, sprite } = readyEnv("v2");
  // as on a root cgroup, which has no memory.current or memory.max
  const out = "== meminfo\n== memory.current and memory.stat\n== memory.max\n";
  const reads = measuredSprite({ committed: [out] });
  const { run } = await launch(envId);
  await failed(run.id);
  expect(failureOf(run.id)).toBe(FREE_ONLY(sprite));
  expect(reads.committed).toBeGreaterThan(0);
  expect(logs).toContain(
    `launching ${run.id}: the committed memory of ${sprite} could not be used, unrecognised output: ${JSON.stringify(out.trim())}; free -m alone decides`,
  );
});

test("a v2 sprite whose committed read fails at the Sprites API falls back to free -m, logging the failure", async () => {
  const { envId, sprite } = readyEnv("v2");
  measuredSprite({ committed: [committedOutput()] });
  server.use(
    http.post("https://api.sprites.dev/v1/sprites/:name/exec", ({ request }) =>
      new URL(request.url).searchParams
        .getAll("cmd")
        .some((c) => c.includes("== meminfo"))
        ? HttpResponse.json({ error: "upstream unavailable" }, { status: 503 })
        : undefined,
    ),
  );
  const { run } = await launch(envId);
  await failed(run.id);
  expect(failureOf(run.id)).toBe(FREE_ONLY(sprite));
  expect(
    logs.some((l) =>
      l.startsWith(
        `launching ${run.id}: reading the committed memory of ${sprite} failed: `,
      ),
    ),
  ).toBe(true);
});

test("a v2 sprite whose free -m can't be read launches without reading the committed figures", async () => {
  const { envId } = readyEnv("v2");
  const reads = measuredSprite({ committed: [committedOutput()] });
  const exec = wire.exec;
  wire.exec = (argv, sprite) =>
    argv[0] === "free" ? { exitCode: 1 } : exec(argv, sprite);
  await launch(envId);
  await sessionOpened();
  expect(reads.committed).toBe(0);
});

test("a v1 sprite under the floor is refused by free -m alone, as before, with no committed read", async () => {
  const { envId, sprite } = readyEnv("v1");
  const reads = measuredSprite({ committed: [committedOutput()] });
  const { run } = await launch(envId);
  await failed(run.id);
  expect(failureOf(run.id)).toBe(FREE_ONLY(sprite));
  expect(reads).toEqual({ free: 1, committed: 0 });
});

test("a v2 runner is started under setsid nohup inside the session, a v1 runner as before", async () => {
  const v2 = readyEnv("v2");
  const v1 = readyEnv("v1");
  await launch(v2.envId);
  await sessionOpened();
  await launch(v1.envId);
  await sessionOpened(2);
  const [second, first] = [wire.sessions[1], wire.sessions[0]];
  const v2Session = first?.argv.includes(V2_RUNNER_START) ? first : second;
  const v1Session = v2Session === first ? second : first;
  expect(v2Session?.argv.slice(0, 4)).toEqual([
    "bash",
    "-c",
    V2_RUNNER_START,
    "bash",
  ]);
  expect(V2_RUNNER_START).toContain("setsid nohup");
  expect(v2Session?.argv.at(-1)).toMatch(/^\d+(\.\d+)?$/);
  expect(v1Session?.argv.join(" ")).not.toContain("setsid");
});

test("a v2 runner that exits inside the launch window fails the launch with its output", async () => {
  const { envId } = readyEnv("v2");
  wire.sessionExit = { output: "node: bad option\r\n", code: 1 };
  const { run } = await launch(envId);
  await vi.waitFor(() =>
    expect(
      db.$client.prepare("select status from runs where id = ?").get(run.id),
    ).toEqual({ status: "failed" }),
  );
  expect(logs.join("\n")).toMatch(
    /launching \S+ failed: runner exited 1 at launch: node: bad option/,
  );
});

const CAPABILITIES =
  "-all,+chown,+dac_override,+fowner,+fsetid,+kill,+setgid,+setuid,+setpcap,+net_bind_service,+net_admin,+net_raw,+sys_chroot,+sys_admin,+mknod,+audit_write,+setfcap";

describe("the v2 start script's shape", () => {
  test("it starts the runner through absolute sudo -n and setpriv, with one capability set in all three flags and the ids read at run time", () => {
    expect(V2_RUNNER_START).toContain("SUDO=/usr/bin/sudo");
    expect(V2_RUNNER_START).toContain("SETPRIV=/usr/bin/setpriv");
    expect(V2_RUNNER_START).toContain(`\nC=${CAPABILITIES}\n`);
    expect(V2_RUNNER_START).toContain(
      'setsid nohup "$SUDO" -n "$SETPRIV" --reuid="$(id -u)" --regid="$(id -g)" --init-groups --inh-caps="$C" --ambient-caps="$C" --bounding-set="$C" -- /usr/bin/env -i',
    );
    expect(V2_RUNNER_START).not.toContain("sys_ptrace");
    expect(V2_RUNNER_START).not.toContain("dac_read_search");
    expect(V2_RUNNER_START).not.toMatch(/\b1001\b/);
  });

  test("the argv carries no secret: the command, the window and the run's own paths only", async () => {
    const { envId } = readyEnv("v2");
    await launch(envId);
    await sessionOpened();
    const session = wire.sessions[0];
    expect(session?.argv.slice(0, 4)).toEqual([
      "bash",
      "-c",
      V2_RUNNER_START,
      "bash",
    ]);
    expect(session?.argv).toHaveLength(6);
    expect(session?.argv[4]).toContain('. "$ENV_FILE" && set +a && rm -f');
    expect(session?.argv.join(" ")).not.toMatch(/token|secret|api_key/i);
  });

  test("every variable the launch gives the runner is one the start hands across sudo", async () => {
    const { envId } = readyEnv("v2");
    await launch(envId);
    await sessionOpened();
    const names = Object.keys(wire.sessions[0]?.env ?? {});
    expect(names).toContain("ENV_FILE");
    for (const name of names) expect(RUNNER_ENV_NAMES).toContain(name);
  });
});

describe("the v2 start script, run by a real shell", () => {
  const sudoReset =
    '#!/bin/bash\n[ "$1" = -n ] && shift\nexec /usr/bin/env -i PATH=/usr/sbin:/usr/bin:/sbin:/bin HOME=/root LOGNAME=root USER=root SUDO_USER=sprite SUDO_UID=1001 MAIL=/var/mail/root "$@"\n';
  const setprivExec = (record: string) =>
    `#!/bin/bash\n[ "$1" = --version ] && exit 0\nprintf '%s\\n' "$@" >"${record}"\nwhile [ "$1" != -- ]; do shift; done; shift\nexec "$@"\n`;

  const stand = (name: string, body: string) => {
    const path = join(dir, name);
    writeFileSync(path, body, { mode: 0o755 });
    return path;
  };

  const runnerEnv = {
    PATH: "/usr/local/share/mise/bin:/usr/bin:/bin",
    HOME: "/home/sprite",
    USER: "sprite",
    RUN_ID: "run_x",
    ENV_FILE: "/workspace/runs/run_x.env",
    PROMPT_FILE: "/workspace/runs/run_x.prompt",
    AGENT_ID: "agt_1",
    APPROVAL_POLICY: '{"mode":"ask first"}',
    SKY_SPRITES_VERSION: "v2",
  };

  const runStart = (
    runnerCommand: string,
    {
      sudo = stand("sudo", sudoReset),
      setpriv = stand("setpriv", setprivExec(join(dir, "setpriv.args"))),
      env = runnerEnv,
    }: { sudo?: string; setpriv?: string; env?: Record<string, string> } = {},
  ) =>
    spawnSync(
      "bash",
      [
        "-c",
        V2_RUNNER_START.replaceAll("/workspace/runs", dir)
          .replaceAll("/usr/bin/sudo", sudo)
          .replaceAll("/usr/bin/setpriv", setpriv),
        "bash",
        runnerCommand,
        "0.3",
      ],
      { env, encoding: "utf8", timeout: 10_000 },
    );

  test("a runner still alive after the window ends the session cleanly and keeps running", () => {
    const result = runStart(`echo $$ >"${dir}/pid"; exec sleep 3`);
    expect(result.status).toBe(0);
    const pid = Number(readFileSync(join(dir, "pid"), "utf8"));
    expect(() => process.kill(pid, 0)).not.toThrow();
    process.kill(pid, "SIGKILL");
  });

  test("the runner gets the environment it gets without sudo, and the ids and capabilities setpriv is given", () => {
    const result = runStart(
      `env | sort >"${dir}/seen"; echo $$ >"${dir}/pid"; exec sleep 3`,
      { env: { ...runnerEnv, UNLISTED: "x" } },
    );
    expect(result.status).toBe(0);
    process.kill(Number(readFileSync(join(dir, "pid"), "utf8")), "SIGKILL");
    const seen = Object.fromEntries(
      readFileSync(join(dir, "seen"), "utf8")
        .trim()
        .split("\n")
        .map((line) => [
          line.slice(0, line.indexOf("=")),
          line.slice(line.indexOf("=") + 1),
        ]),
    );
    for (const [name, value] of Object.entries(runnerEnv)) {
      expect(seen[name]).toBe(value);
    }
    expect(seen.UNLISTED).toBeUndefined();
    expect(seen.SUDO_USER).toBeUndefined();
    expect(seen.MAIL).toBeUndefined();
    const args = readFileSync(join(dir, "setpriv.args"), "utf8").split("\n");
    expect(args).toContain(`--reuid=${process.getuid?.()}`);
    expect(args).toContain(`--regid=${process.getgid?.()}`);
    expect(args).toContain("--init-groups");
    for (const flag of ["--inh-caps", "--ambient-caps", "--bounding-set"]) {
      expect(args).toContain(`${flag}=${CAPABILITIES}`);
    }
  });

  test("a runner gone inside the window fails the session with the tail of its output", () => {
    const result = runStart("echo boom >&2; exit 3");
    expect(result.status).toBe(1);
    expect(result.stdout).toContain("boom");
  });

  test("a setpriv that is missing fails the start, and no runner starts", () => {
    const result = runStart(`touch "${dir}/started"`, {
      setpriv: join(dir, "no-such-setpriv"),
    });
    expect(result.status).toBe(1);
    expect(result.stdout).toMatch(/no-such-setpriv is missing/);
    expect(() => readFileSync(join(dir, "started"))).toThrow();
  });

  test("a sudo that is missing fails the start, and no runner starts", () => {
    const result = runStart(`touch "${dir}/started"`, {
      sudo: join(dir, "no-such-sudo"),
    });
    expect(result.status).toBe(1);
    expect(result.stdout).toMatch(/no-such-sudo is missing/);
    expect(() => readFileSync(join(dir, "started"))).toThrow();
  });

  test("a sudo -n that refuses fails the start with its message, and no runner starts", () => {
    const result = runStart(`touch "${dir}/started"`, {
      sudo: stand(
        "refusing-sudo",
        '#!/bin/bash\necho "sudo: a password is required" >&2\nexit 1\n',
      ),
    });
    expect(result.status).toBe(1);
    expect(result.stdout).toMatch(/was refused/);
    expect(result.stdout).toContain("a password is required");
    expect(() => readFileSync(join(dir, "started"))).toThrow();
  });
});
