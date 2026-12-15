import { SpritesClient } from "@fly/sprites";
import { agents, type Db, migrate, openDb, runs } from "@sky/db";
import type { AgentId, EnvironmentId, RunId } from "@sky/shared";
import { HttpResponse, http } from "msw";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { server } from "../../../test/msw.js";
import { createApp } from "./app.js";
import { loadConfig } from "./config.js";
import { wakeDecidedRun } from "./launch.js";
import { ENSURE_WORKSPACE, MOVE_ASIDE } from "./provision.js";
import { KnownSecrets, redact } from "./redact.js";
import {
  checkpointSprite,
  clientFor,
  ensureSprite,
  execCapped,
  execLogged,
  keepSpriteAwake,
  NO_BETA_TOKEN,
  putV2Service,
  readSpriteText,
  removeSpritePath,
  type SpriteOps,
  spriteNameFor,
  spriteNameIn,
  spriteVersionOf,
  V2_MAKE_PARENTS,
  V2_TAKE_FILE,
  v2ServiceLogs,
  v2ServiceRuntime,
  v2ServiceStatus,
  writeSpriteFile,
} from "./sprites.js";
import {
  type SpritesWire,
  spritesBetaToken,
  spritesToken,
  stubSprites,
  testConfig,
} from "./testing/sprites.js";

const apiKey = "k".repeat(40);
const auth = { Authorization: `Bearer ${apiKey}` };
const json = { ...auth, "Content-Type": "application/json" };

vi.setConfig({ testTimeout: 30_000 });

let db: Db;
let wire: SpritesWire;
const appWith = (beta: boolean) =>
  createApp({
    db,
    config: testConfig({
      spritesTokenBeta: beta ? spritesBetaToken : undefined,
    }),
    sprites: new SpritesClient(spritesToken),
    spritesBeta: beta ? new SpritesClient(spritesBetaToken) : undefined,
    log: () => {},
    nudgeDeliveries: () => {},
  });
beforeEach(() => {
  db = openDb(":memory:");
  migrate(db);
  wire = stubSprites();
});
afterEach(() => {
  if (db.$client.open) db.$client.close();
});

const post = (app: ReturnType<typeof createApp>, body: unknown) =>
  app.request("/v1/environments", {
    method: "POST",
    headers: json,
    body: JSON.stringify(body),
  });
const settled = (app: ReturnType<typeof createApp>, id: string) =>
  vi.waitFor(
    async () => {
      const res = await app.request(`/v1/environments/${id}`, {
        headers: auth,
      });
      const body = (await res.json()) as Record<string, unknown>;
      expect(body.status).not.toBe("provisioning");
      return body;
    },
    { timeout: 20_000 },
  );

const base = { name: "kru", repo: "acme/kru", setup: "true" };

test("a v2 environment provisions with its memory and CPU in config, on the beta key, and never calls the dropped endpoints", async () => {
  const app = appWith(true);
  const res = await post(app, {
    ...base,
    sprites: "v2",
    memoryGb: 24,
    cpus: 4,
  });
  expect(res.status).toBe(202);
  const created = (await res.json()) as { id: string; spriteName: string };
  expect(created.spriteName).toBe(spriteNameIn("v2", created.id));
  expect(created.spriteName).toMatch(/^sky-v2-[0-9a-f]{24}$/);
  const done = await settled(app, created.id);
  expect(done).toMatchObject({
    status: "ready",
    sprites: "v2",
    memoryGb: 24,
    cpus: 4,
  });
  expect(wire.createBodies.get(created.spriteName)?.config).toEqual({
    max_ram_gb: 24,
    max_cpus: 4,
    // over 16 GB a sprite can't suspend
    auto_idle: "warm",
  });
  // the stub answers 401 to a v2 sprite's call that carries the main key, so a ready env used the beta one
  expect(wire.calls).toContain(`checkpoint ${created.spriteName}`);
  expect(wire.calls.filter((c) => /^(policy|read|rm|list) /.test(c))).toEqual(
    [],
  );
});

test("a v2 environment with no size gets 16 GB and 8 CPUs, stored as created", async () => {
  const app = appWith(true);
  const res = await post(app, { ...base, sprites: "v2" });
  const created = (await res.json()) as { id: string; spriteName: string };
  await settled(app, created.id);
  expect(wire.createBodies.get(created.spriteName)?.config).toMatchObject({
    max_ram_gb: 16,
    max_cpus: 8,
  });
  const shown = await app.request(`/v1/environments/${created.id}`, {
    headers: auth,
  });
  expect(await shown.json()).toMatchObject({ memoryGb: 16, cpus: 8 });
});

test("a v2 sprite's repo label goes out without the `/` Sprites 2 refuses, and the environment gets ready", async () => {
  const app = appWith(true);
  const res = await post(app, { ...base, sprites: "v2" });
  const created = (await res.json()) as { id: string; spriteName: string };
  expect(await settled(app, created.id)).toMatchObject({ status: "ready" });
  const labels = ["sky", `env:${created.id}`, "repo:acme_kru", "role:base"];
  expect(wire.createBodies.get(created.spriteName)?.labels).toEqual(labels);
  expect(wire.stored.get(created.spriteName)?.labels).toEqual(labels);
});

test("a v2 environment reports no memory cap, even with a memoryMb, which is stored but not applied", async () => {
  const app = appWith(true);
  const res = await post(app, { ...base, sprites: "v2", memoryMb: 12288 });
  expect(res.status).toBe(202);
  const created = (await res.json()) as { id: string };
  const shown = await app.request(`/v1/environments/${created.id}`, {
    headers: auth,
  });
  expect(await shown.json()).toMatchObject({
    memoryMb: 12288,
    memory: { limitMb: 0, source: "server" },
  });
  await settled(app, created.id);
});

test("a size past v2's limits, or a size on a v1 environment, is a 400 and creates nothing", async () => {
  const app = appWith(true);
  for (const body of [
    { ...base, sprites: "v2", memoryGb: 33 },
    { ...base, sprites: "v2", memoryGb: 0 },
    { ...base, sprites: "v2", cpus: 17 },
    { ...base, sprites: "v2", cpus: 0 },
    { ...base, memoryGb: 8 },
    { ...base, sprites: "v1", cpus: 2 },
    { ...base, sprites: "v3" },
  ]) {
    expect((await post(app, body)).status).toBe(400);
  }
  expect(wire.calls).toEqual([]);
});

test("a v2 create on a server with no beta key is refused with a clear message, before any sprite call", async () => {
  const app = appWith(false);
  const res = await post(app, { ...base, sprites: "v2" });
  expect(res.status).toBe(400);
  expect(await res.json()).toMatchObject({
    error: { code: "sprites_v2_unavailable", message: NO_BETA_TOKEN },
  });
  expect(wire.calls).toEqual([]);
  const list = await app.request("/v1/environments", { headers: auth });
  expect(((await list.json()) as { data: unknown[] }).data).toEqual([]);
});

test("a v2 sprite gets a /workspace its user owns before the repo is moved aside or cloned, and a v1 sprite doesn't", async () => {
  const app = appWith(true);
  const v2Res = await post(app, { ...base, sprites: "v2" });
  const v2 = (await v2Res.json()) as { id: string };
  const v1Res = await post(app, { ...base, name: "kru-v1" });
  const v1 = (await v1Res.json()) as { id: string };
  expect(await settled(app, v2.id)).toMatchObject({ status: "ready" });
  expect(await settled(app, v1.id)).toMatchObject({ status: "ready" });
  const callsOn = (sprite: string) =>
    wire.calls.filter((c) => c.startsWith(`exec ${sprite} `));
  const onV2 = callsOn(spriteNameIn("v2", v2.id));
  const made = onV2.findIndex((c) => c.includes(ENSURE_WORKSPACE));
  expect(made).toBeGreaterThanOrEqual(0);
  expect(made).toBeLessThan(onV2.findIndex((c) => c.includes(MOVE_ASIDE)));
  expect(
    callsOn(spriteNameFor(v1.id)).some((c) => c.includes(ENSURE_WORKSPACE)),
  ).toBe(false);
});

test("a v1 environment is unchanged: the main key, a bare create, no size, no lease", async () => {
  const app = appWith(true);
  const res = await post(app, base);
  const created = (await res.json()) as { id: string; spriteName: string };
  expect(created.spriteName).toBe(spriteNameFor(created.id));
  const done = await settled(app, created.id);
  expect(done).toMatchObject({
    status: "ready",
    sprites: "v1",
    memoryGb: null,
    cpus: null,
  });
  expect(wire.createBodies.get(created.spriteName)).toEqual({
    name: created.spriteName,
  });
  expect(wire.keepAwake).toEqual([]);
  expect(
    wire.calls.filter((c) => /^(policy|keep-awake|restore) /.test(c)),
  ).toEqual([]);
});

test("the generation and size are fixed once the environment exists", async () => {
  const app = appWith(true);
  const created = (await (
    await post(app, { ...base, sprites: "v2", memoryGb: 8 })
  ).json()) as { id: string };
  await settled(app, created.id);
  for (const patch of [{ sprites: "v1" }, { memoryGb: 12 }, { cpus: 2 }]) {
    const res = await app.request(`/v1/environments/${created.id}`, {
      method: "PATCH",
      headers: json,
      body: JSON.stringify(patch),
    });
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({
      error: { code: "field_fixed" },
    });
  }
  // naming what it already has is no change
  const same = await app.request(`/v1/environments/${created.id}`, {
    method: "PATCH",
    headers: json,
    body: JSON.stringify({ sprites: "v2", memoryGb: 8 }),
  });
  expect(same.status).toBe(200);
});

test("a v2 environment takes either isolation, at create and on PATCH, and a change after agents exist reprovisions nothing", async () => {
  const app = appWith(true);
  const res = await post(app, { ...base, sprites: "v2" });
  const created = (await res.json()) as { id: EnvironmentId };
  expect(created).toMatchObject({ isolation: "shared" });
  await settled(app, created.id);
  db.insert(agents)
    .values({
      id: "agt_a" as AgentId,
      envId: created.id,
      branch: "claude/agt_a",
      status: "idle",
    })
    .run();
  const callsBefore = wire.calls.length;
  for (const isolation of ["per-agent", "shared", "per-agent"]) {
    const patched = await app.request(`/v1/environments/${created.id}`, {
      method: "PATCH",
      headers: json,
      body: JSON.stringify({ isolation }),
    });
    expect(patched.status).toBe(200);
    expect(await patched.json()).toMatchObject({ isolation, status: "ready" });
  }
  expect(wire.calls.slice(callsBefore)).toEqual([]);

  const perAgent = await post(app, {
    ...base,
    name: "kru-forked",
    sprites: "v2",
    isolation: "per-agent",
  });
  expect(perAgent.status).toBe(202);
  const forked = (await perAgent.json()) as { id: string };
  expect(forked).toMatchObject({ isolation: "per-agent" });
  await settled(app, forked.id);
});

test("a PATCH changing only isolation lands while a run is active", async () => {
  const app = appWith(true);
  const res = await post(app, { ...base, sprites: "v2" });
  const created = (await res.json()) as { id: EnvironmentId };
  await settled(app, created.id);
  db.insert(agents)
    .values({
      id: "agt_a" as AgentId,
      envId: created.id,
      branch: "claude/agt_a",
      status: "running",
    })
    .run();
  db.insert(runs)
    .values({
      id: "run_a" as RunId,
      agentId: "agt_a" as AgentId,
      status: "running",
    })
    .run();
  const patched = await app.request(`/v1/environments/${created.id}`, {
    method: "PATCH",
    headers: json,
    body: JSON.stringify({ isolation: "per-agent" }),
  });
  expect(patched.status).toBe(200);
  expect(await patched.json()).toMatchObject({ isolation: "per-agent" });
});

test("a PATCH naming another generation with isolation per-agent is field_fixed, not invalid_isolation", async () => {
  const app = appWith(true);
  const res = await post(app, { ...base, sprites: "v2" });
  const created = (await res.json()) as { id: EnvironmentId };
  await settled(app, created.id);
  const patched = await app.request(`/v1/environments/${created.id}`, {
    method: "PATCH",
    headers: json,
    body: JSON.stringify({ sprites: "v1", isolation: "per-agent" }),
  });
  expect(patched.status).toBe(400);
  expect(await patched.json()).toMatchObject({
    error: { code: "field_fixed" },
  });
});

const opsFor = (): SpriteOps => ({
  client: new SpritesClient(spritesToken),
  betaClient: new SpritesClient(spritesBetaToken),
  log: () => {},
  secrets: new KnownSecrets(),
  timeoutMs: 5_000,
  longTimeoutMs: 10_000,
});
const v2 = spriteNameIn("v2", "env_a");

test("a sprite's name says which generation hosts it, and picks the client", () => {
  expect(spriteVersionOf(v2)).toBe("v2");
  expect(spriteVersionOf(spriteNameFor("env_a"))).toBe("v1");
  expect(spriteNameIn("v1", "env_a")).toBe(spriteNameFor("env_a"));
  const ops = opsFor();
  expect(clientFor(ops, v2).token).toBe(spritesBetaToken);
  expect(clientFor(ops, spriteNameFor("env_a")).token).toBe(spritesToken);
  expect(() => clientFor({ ...ops, betaClient: undefined }, v2)).toThrow(
    NO_BETA_TOKEN,
  );
});

test("file reads and deletes on a v2 sprite go through exec, never the filesystem endpoints", async () => {
  wire.sprites.add(v2);
  wire.files.set("/tmp/d/a.txt", new TextEncoder().encode("hello"));
  wire.files.set("/tmp/d/b/c.txt", new TextEncoder().encode("deep"));
  const ops = opsFor();

  expect(await readSpriteText(ops, v2, "/tmp/d/a.txt")).toBe("hello");
  await expect(readSpriteText(ops, v2, "/tmp/d/none")).rejects.toMatchObject({
    code: "ENOENT",
  });
  await removeSpritePath(ops, v2, "/tmp/d", { op: "rm" });
  expect(wire.files.has("/tmp/d/a.txt")).toBe(false);
  expect(wire.files.has("/tmp/d/b/c.txt")).toBe(false);
  // removing what is gone counts as removed
  await removeSpritePath(ops, v2, "/tmp/d", { op: "rm" });

  expect(wire.calls.filter((c) => /^(read|rm|list) /.test(c))).toEqual([]);
  expect(wire.calls.filter((c) => c.startsWith(`exec ${v2} `))).toHaveLength(4);
});

test("a v2 read past its bound stops at it, as the filesystem read does", async () => {
  wire.sprites.add(v2);
  wire.files.set("/tmp/big", new Uint8Array(100).fill(97));
  await expect(readSpriteText(opsFor(), v2, "/tmp/big", 50)).rejects.toThrow(
    /holds more than 50 bytes/,
  );
  expect(await readSpriteText(opsFor(), v2, "/tmp/big", 100)).toBe(
    "a".repeat(100),
  );
});

test("a capped exec on a v2 sprite reads its output back over exec and cleans up over exec", async () => {
  wire.sprites.add(v2);
  wire.exec = (argv) =>
    argv[0] === "git" ? { exitCode: 0, stdout: "one\ntwo\n" } : { exitCode: 0 };
  const out = await execCapped(opsFor(), v2, ["git", "log"], {
    op: "log",
    maxBytes: 1000,
  });
  expect(out).toMatchObject({ exitCode: 0, stdout: "one\ntwo\n", size: 8 });
  await wire.cleanedUp();
  expect(wire.calls.filter((c) => /^(read|rm|list) /.test(c))).toEqual([]);
});

test("a write on a v2 sprite keeps PUT fs/write, with the beta key", async () => {
  wire.sprites.add(v2);
  await writeSpriteFile(opsFor(), v2, "/tmp/w", "data", { op: "write" });
  expect(wire.calls).toContain(`write ${v2} /tmp/w`);
  expect(new TextDecoder().decode(wire.files.get("/tmp/w"))).toBe("data");
});

test("a v2 write makes the parents as the sprite's user first and gives it the file after, since fs/write writes as root", async () => {
  wire.sprites.add(v2);
  await writeSpriteFile(opsFor(), v2, "/tmp/w", "data", { op: "write" });
  const onV2 = wire.calls.filter(
    (c) => c.startsWith(`exec ${v2} `) || c.startsWith(`write ${v2} `),
  );
  expect(onV2).toEqual([
    `exec ${v2} - sh -c ${V2_MAKE_PARENTS} sh /tmp/w`,
    `write ${v2} /tmp/w`,
    `exec ${v2} - sh -c ${V2_TAKE_FILE} sh /tmp/w`,
  ]);
  // a v1 write is the PUT alone
  const v1 = spriteNameFor("env_a");
  wire.sprites.add(v1);
  await writeSpriteFile(opsFor(), v1, "/tmp/w1", "data", { op: "write" });
  expect(wire.calls.filter((c) => c.startsWith(`exec ${v1} `))).toEqual([]);
});

test("a keep-awake lease reaches a v2 sprite on its own path", async () => {
  wire.sprites.add(v2);
  await keepSpriteAwake(opsFor(), v2, 120_000, { op: "hold" });
  expect(wire.keepAwake).toEqual([{ sprite: v2, durationMs: 120_000 }]);
});

test("a v2 checkpoint is named by the stream's closing `ID:` info line, and a v1 one by its complete message", async () => {
  wire.sprites.add(v2);
  const time = "2026-12-08T00:00:00Z";
  wire.checkpointLines = [
    { type: "info", data: "Creating checkpoint...", time },
    { type: "info", data: "  ID: v7", time },
  ];
  expect(await checkpointSprite(opsFor(), v2, "sky setup")).toBe("v7");
  wire.checkpointLines = undefined;
  wire.sprites.add(spriteNameFor("env_a"));
  expect(
    await checkpointSprite(opsFor(), spriteNameFor("env_a"), "sky setup"),
  ).toMatch(/^v\d+$/);
});

test("a run's hold on a v2 sprite is the lease, not an exec to the sprite's own socket", async () => {
  wire.sprites.add(v2);
  const logged: string[] = [];
  expect(
    await wakeDecidedRun(
      { ...opsFor(), log: (l) => logged.push(l) },
      v2,
      "run_a",
      (l) => logged.push(l),
    ),
  ).toBe("alive");
  expect(wire.keepAwake).toEqual([{ sprite: v2, durationMs: 900_000 }]);
  expect(wire.calls.some((c) => c.includes("curl"))).toBe(false);
  // the runner is told its decision by the same touch as on v1
  expect(
    wire.calls.some((c) => / touch \/workspace\/runs\/run_a\.wake$/.test(c)),
  ).toBe(true);
});

test("the beta key is redacted wherever it would be logged", () => {
  const config = testConfig({ spritesTokenBeta: spritesBetaToken });
  const known = KnownSecrets.fromConfig(config);
  expect(known.values()).toContain(spritesBetaToken);
  expect(redact(`refused ${spritesBetaToken}`, known.values())).toBe(
    "refused [redacted]",
  );
  expect(KnownSecrets.fromConfig(testConfig()).values()).not.toContain(
    spritesBetaToken,
  );
});

test("SPRITES_TOKEN_BETA is optional: the server starts without it, and takes it when set", () => {
  const env = {
    SKY_API_KEY: apiKey,
    SPRITES_TOKEN: spritesToken,
    DATA_DIR: "/data",
    CLAUDE_CODE_OAUTH_TOKEN: "sk-ant-oat01-x",
    PUBLIC_BASE_URL: "https://sky.test",
    WEBHOOK_SIGNING_KEY: "w".repeat(32),
    SECRET_ENCRYPTION_KEY: Buffer.alloc(32, 7).toString("base64"),
  };
  const without = loadConfig(env);
  expect(without).toMatchObject({ ok: true });
  expect(without.ok && without.config.spritesTokenBeta).toBeUndefined();
  const withIt = loadConfig({ ...env, SPRITES_TOKEN_BETA: spritesBetaToken });
  expect(withIt.ok && withIt.config.spritesTokenBeta).toBe(spritesBetaToken);
});

test("a v2 sprite suspends when idle up to 16 GB, and warm-stops above, which can't suspend", async () => {
  const app = appWith(true);
  const configs = new Map<number, unknown>();
  for (const memoryGb of [4, 16, 17, 32]) {
    const res = await post(app, {
      ...base,
      name: `env-${memoryGb}`,
      sprites: "v2",
      memoryGb,
    });
    const created = (await res.json()) as { id: string; spriteName: string };
    await settled(app, created.id);
    configs.set(memoryGb, wire.createBodies.get(created.spriteName)?.config);
  }
  expect(
    [...configs].map(([gb, c]) => [gb, (c as { auto_idle: string }).auto_idle]),
  ).toEqual([
    [4, "suspend"],
    [16, "suspend"],
    [17, "warm"],
    [32, "warm"],
  ]);
});

test("a v2 sprite is named sky-v2- and the hash, inside the connector's sky- prefix, and v1 names never read as it", () => {
  for (const id of ["env_a", "env_Zq9", "x"]) {
    expect(spriteNameIn("v2", id)).toBe(
      `sky-v2-${spriteNameFor(id).slice("sky-".length)}`,
    );
    expect(spriteNameIn("v2", id).startsWith("sky-")).toBe(true);
    expect(spriteVersionOf(spriteNameIn("v2", id))).toBe("v2");
    expect(spriteVersionOf(spriteNameFor(id))).toBe("v1");
  }
});

test("a v2 create is bounded by the long timeout, which a v1 create's short one would cut", async () => {
  let release = () => {};
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  wire.gate = (call) => (call.startsWith("create ") ? held : undefined);
  const ops = { ...opsFor(), timeoutMs: 40, longTimeoutMs: 5_000 };
  const slow = ensureSprite(ops, v2, ["sky"], { memoryGb: 8, cpus: 2 });
  await new Promise((r) => setTimeout(r, 150));
  release();
  await slow;
  expect(wire.sprites.has(v2)).toBe(true);

  const v1 = spriteNameFor("env_a");
  const held1 = new Promise<void>(() => {});
  wire.gate = (call) => (call.startsWith("create ") ? held1 : undefined);
  await expect(ensureSprite(ops, v1, ["sky"])).rejects.toThrow(
    /create timed out after 40 ms/,
  );
});

// the v2 service helpers. What the stub answers follows the beta-2026-12-01 spec, not a recorded live answer
const SERVICES = `https://api.sprites.dev/v1/sprites/${v2}/services`;
const never = new AbortController().signal;

test("a v2 service PUT that the stream fails under a 200 throws its code and message", async () => {
  wire.sprites.add(v2);
  wire.serviceEvents = () => [
    { type: "error", error: { code: "spawn_failed", message: "no bash" } },
  ];
  await expect(
    putV2Service(opsFor(), v2, "web", { process: { argv: ["x"] } }, never),
  ).rejects.toThrow("creating service web failed: spawn_failed: no bash");
});

test("a refused v2 PUT keeps no fragment of a secret its 300-character cut would split", async () => {
  wire.sprites.add(v2);
  const secret = "s3cr3t-value-0123456789abcdefghijklmnop";
  // the body echoes the definition, with the secret across character 300
  server.use(
    http.put(
      `${SERVICES}/web`,
      () =>
        new HttpResponse(`${"x".repeat(290)}${secret} refused`, {
          status: 400,
        }),
    ),
  );
  const err = await putV2Service(
    opsFor(),
    v2,
    "web",
    { process: { argv: ["x"], env: { KEY: secret } } },
    never,
    [secret],
  ).then(
    () => undefined,
    (e: unknown) => e as Error,
  );
  expect(err?.message).toContain("failed with status 400");
  expect(err?.message).toContain(`${"x".repeat(290)}[redacted]`);
  expect(err?.message).not.toContain(secret.slice(0, 10));
});

test("a v2 service's runtime: the object, {} for one not an object, undefined for no such service", async () => {
  wire.sprites.add(v2);
  wire.services.set(v2, new Map([["web", { process: { argv: ["x"] } }]]));
  wire.serviceRuntime = () => ({ running: false, error: "exited 1" });
  expect(await v2ServiceRuntime(opsFor(), v2, "web", never)).toEqual({
    running: false,
    error: "exited 1",
  });
  expect(await v2ServiceRuntime(opsFor(), v2, "gone", never)).toBeUndefined();
  server.use(
    http.get(`${SERVICES}/web`, () =>
      HttpResponse.json({ data: { runtime: null } }),
    ),
  );
  expect(await v2ServiceRuntime(opsFor(), v2, "web", never)).toEqual({});
});

test.each([
  [undefined, "missing"],
  [{ running: true }, "running"],
  [{ running: false }, "stopped"],
  [{ running: false, status: "running" }, "stopped"],
  [{ status: "starting" }, "starting"],
  [{ state: "failed" }, "failed"],
  [{ status: 3 }, "unknown"],
  [{}, "unknown"],
])("a v2 runtime of %j reads as %s", (runtime, status) => {
  expect(v2ServiceStatus(runtime)).toBe(status);
});

test("a v2 runtime's own status string is redacted, then cut to 64 characters with a marker", () => {
  const secret = "q7Zr2mK9vX-preview-secret-value";
  expect(v2ServiceStatus({ status: `crashed: ${secret}` }, [secret])).toBe(
    "crashed: [redacted]",
  );
  // redacted before it is cut: a secret across the cut leaves no fragment. 60 + `[redacted]` is 70
  expect(
    v2ServiceStatus({ status: `${"s".repeat(60)}${secret}` }, [secret]),
  ).toBe(`${"s".repeat(60)}[red\n…[truncated 6 chars]`);
  expect(v2ServiceStatus({ state: "x".repeat(500) })).toBe(
    `${"x".repeat(64)}\n…[truncated 436 chars]`,
  );
  expect(v2ServiceStatus({ state: "x".repeat(64) })).toBe("x".repeat(64));
});

test("a v2 service's log is its entries as the sprite sent them, newlines kept; an error event under a 200 throws", async () => {
  wire.sprites.add(v2);
  wire.serviceLogs = () => ["first\n", "second", "third\n"];
  expect(await v2ServiceLogs(opsFor(), v2, "web", never)).toEqual({
    entries: ["first\n", "second", "third\n"],
    cut: false,
  });
  server.use(
    http.get(
      `${SERVICES}/web/logs`,
      () =>
        new HttpResponse(
          `${JSON.stringify({ type: "log", data: "one" })}\n${JSON.stringify({ type: "error", error: { code: "vm_not_running", message: "stopped" } })}\n`,
        ),
    ),
  );
  await expect(v2ServiceLogs(opsFor(), v2, "web", never)).rejects.toThrow(
    "reading the log of web failed: vm_not_running: stopped",
  );
});

test("a v2 runtime read that fails with anything but a 404 throws, rather than reading as no such service", async () => {
  wire.sprites.add(v2);
  server.use(
    http.get(`${SERVICES}/web`, () =>
      HttpResponse.json({ error: { code: "internal" } }, { status: 500 }),
    ),
  );
  await expect(v2ServiceRuntime(opsFor(), v2, "web", never)).rejects.toThrow(
    "failed with status 500",
  );
});

test.each([
  ["runtime", `${SERVICES}/web`, v2ServiceRuntime],
  ["log", `${SERVICES}/web/logs`, v2ServiceLogs],
] as const)(
  "a failed v2 %s read keeps no fragment of a known value its 300-character cut would split",
  async (_, url, read) => {
    wire.sprites.add(v2);
    const secret = "q7Zr2mK9vX-preview-secret-value";
    const head = "x".repeat(290);
    server.use(
      http.get(
        url,
        () => new HttpResponse(`${head}${secret} failed`, { status: 503 }),
      ),
    );
    const err = await read(opsFor(), v2, "web", never, [secret]).then(
      () => undefined,
      (e: unknown) => e as Error,
    );
    expect(err?.message).toContain("failed with status 503");
    expect(err?.message).toContain(`${head}[redacted]`);
    expect(err?.message).not.toContain(secret.slice(0, 300 - head.length));
  },
);

test("a v2 log read parses only the lines in its last 1 MiB of NDJSON, dropping the line the cut went through", async () => {
  wire.sprites.add(v2);
  const lines = [
    "FIRST-LINE",
    ...Array.from({ length: 12_000 }, (_, i) => `line ${i} ${"z".repeat(90)}`),
  ];
  wire.serviceLogs = () => lines;
  const { entries: read, cut } = await v2ServiceLogs(
    opsFor(),
    v2,
    "web",
    never,
  );
  expect(cut).toBe(true);
  expect(read).not.toContain("FIRST-LINE");
  expect(read.at(-1)).toBe(`line 11999 ${"z".repeat(90)}`);
  // whole lines only: the first one kept is one the cut didn't touch
  expect(read[0]).toMatch(/^line \d+ z{90}$/);
  expect(read.length).toBeLessThan(lines.length);
});

test("a v2 log read is cut when Sky's cap cut it, or when its output reaches the floor, counted in output characters", async () => {
  wire.sprites.add(v2);
  // one-character lines: the most JSON around the least output, past Sky's 1 MiB cap
  wire.serviceLogs = () => Array.from({ length: 30_000 }, () => "x");
  const capped = await v2ServiceLogs(opsFor(), v2, "sky-preview-app", never);
  expect(capped.cut).toBe(true);
  expect(capped.entries.length).toBeLessThan(30_000);
  // `chars` characters of output over two log events, beside a `started` event and framing that make the
  // reply itself far longer: only the output counts toward the floor
  const reply = (chars: number) =>
    [
      JSON.stringify({ type: "started", pad: "p".repeat(20_000) }),
      JSON.stringify({ type: "log", data: "d".repeat(chars - 100) }),
      JSON.stringify({
        type: "log",
        data: "e".repeat(100),
        pad: "p".repeat(20_000),
      }),
    ].join("\n");
  for (const [chars, cut] of [
    [16_383, false],
    [16_384, true],
  ] as const) {
    const body = reply(chars);
    expect(body.length).toBeGreaterThan(16_384);
    server.use(http.get(`${SERVICES}/web/logs`, () => new HttpResponse(body)));
    const read = await v2ServiceLogs(opsFor(), v2, "web", never);
    expect(read.cut).toBe(cut);
    // under Sky's own cap, nothing of the reply is dropped either way
    expect(read.entries.join("")).toHaveLength(chars);
  }
});

test("a v2 log line that isn't valid JSON is skipped and counted, by its position, and the rest still reads", async () => {
  wire.sprites.add(v2);
  const logged: string[] = [];
  const ops = { ...opsFor(), log: (line: string) => logged.push(line) };
  const secret = "MYSECRETVALUE-0123456789";
  const good = (data: string) => JSON.stringify({ type: "log", data });
  server.use(
    http.get(
      `${SERVICES}/web/logs`,
      () =>
        new HttpResponse(
          [
            good("one"),
            `{"type":"log","data":${secret}`,
            good("two"),
            `{"type":"log","data":"${secret}`,
            good("three"),
          ].join("\n"),
        ),
    ),
  );
  expect(await v2ServiceLogs(ops, v2, "web", never)).toEqual({
    entries: ["one", "two", "three"],
    cut: false,
  });
  // the first bad line is the read's second, after the first line's bytes and its newline
  expect(logged).toContain(
    `sprite ${v2} reading the log of web: skipped 2 lines that weren't valid JSON, the first at line 2 (byte ${Buffer.byteLength(good("one")) + 1}) of what was read`,
  );
  expect(logged.join("\n")).not.toContain(secret);
});

test("a v2 service PUT whose stream holds a line that isn't valid JSON still creates, and says it skipped one", async () => {
  wire.sprites.add(v2);
  const logged: string[] = [];
  const ops = { ...opsFor(), log: (line: string) => logged.push(line) };
  server.use(
    http.put(
      `${SERVICES}/web`,
      () => new HttpResponse(`not json\n{"type":"sprite","name":"x"}\n`),
    ),
  );
  await putV2Service(ops, v2, "web", { process: { argv: ["x"] } }, never);
  expect(logged).toContain(
    `sprite ${v2} creating service web: skipped 1 line that wasn't valid JSON, the first at line 1 (byte 0) of what was read`,
  );
});

// a preview build's tail: 1,500 characters to show and the 8,192-byte margin
const TAIL_BYTES = 1_500 + 8_192;
const logged = (name: string) =>
  execLogged(opsFor(), name, ["pnpm", "build"], {
    op: "build",
    log: "/tmp/sky-build.log",
    tailBytes: TAIL_BYTES,
  });

test.each([
  ["v1", spriteNameFor("env_a")],
  ["v2", v2],
])(
  "a %s logged exec's tail is cut exactly when its log is longer than tailBytes",
  async (_, name) => {
    wire.sprites.add(name);
    wire.exec = () => ({ exitCode: 1, stderr: "x".repeat(TAIL_BYTES) });
    expect(await logged(name)).toEqual({
      exitCode: 1,
      tail: "x".repeat(TAIL_BYTES),
      cut: false,
    });
    // one byte more: the byte past tailBytes comes back, and says so
    wire.exec = () => ({ exitCode: 1, stderr: "x".repeat(TAIL_BYTES + 1) });
    expect(await logged(name)).toEqual({
      exitCode: 1,
      tail: "x".repeat(TAIL_BYTES + 1),
      cut: true,
    });
  },
);

test("a logged exec's tail cut inside a character starts at the next whole one", async () => {
  const name = spriteNameFor("env_a");
  wire.sprites.add(name);
  // 12,000 bytes of a two-byte character: the 9,693 bytes kept start on the second byte of one
  wire.exec = () => ({ exitCode: 1, stderr: "é".repeat(6_000) });
  const out = await logged(name);
  expect(out.cut).toBe(true);
  expect(out.tail).toBe("é".repeat(4_846));
});

test("a short log whose bytes aren't valid UTF-8 is not read as cut", async () => {
  const name = spriteNameFor("env_a");
  wire.sprites.add(name);
  wire.exec = () => ({ exitCode: 1, stderr: "a" });
  // 9,000 bytes, a thousand of them invalid: decoded, each becomes a three-byte replacement character
  const bytes = Buffer.concat([
    Buffer.alloc(8_000, "a"),
    Buffer.alloc(1_000, 0xff),
  ]);
  wire.afterExec = (call) => {
    if (call.includes("pnpm build")) {
      wire.files.set("/tmp/sky-build.log.tail", new Uint8Array(bytes));
    }
  };
  const out = await logged(name);
  expect(out.cut).toBe(false);
  expect(out.tail).toBe(bytes.toString("utf8"));
});

test("a v2 service PUT whose reply isn't valid JSON is skipped by its position, quoting none of the reply", async () => {
  wire.sprites.add(v2);
  const logged: string[] = [];
  const ops = { ...opsFor(), log: (line: string) => logged.push(line) };
  const secret = "MYSECRETVALUE-0123456789";
  server.use(
    http.put(
      `${SERVICES}/web`,
      () =>
        new HttpResponse(`{"type":"sprite","data":${secret}"}\n`, {
          status: 200,
        }),
    ),
  );
  await putV2Service(
    ops,
    v2,
    "web",
    { process: { argv: ["x"], env: { KEY: secret } } },
    never,
    [secret],
  );
  expect(logged).toContain(
    `sprite ${v2} creating service web: skipped 1 line that wasn't valid JSON, the first at line 1 (byte 0) of what was read`,
  );
  expect(logged.join("\n")).not.toContain("MYSECRET");
});

test("a v2 runtime read whose reply isn't valid JSON fails with a fixed message, quoting none of the reply", async () => {
  wire.sprites.add(v2);
  const secret = "MYSECRETVALUE-0123456789";
  server.use(
    http.get(
      `${SERVICES}/web`,
      () => new HttpResponse(`{"data":{"runtime":${secret}}}`, { status: 200 }),
    ),
  );
  const err = await v2ServiceRuntime(opsFor(), v2, "web", never, [secret]).then(
    () => undefined,
    (e: unknown) => e as Error,
  );
  expect(err?.message).toBe(
    "reading service web failed: the sprite replied with invalid JSON",
  );
});

test("a malformed v2 log line's position is counted in bytes, past a line that isn't ASCII", async () => {
  wire.sprites.add(v2);
  const logged: string[] = [];
  const ops = { ...opsFor(), log: (line: string) => logged.push(line) };
  const first = JSON.stringify({ type: "log", data: "日本語のログ" });
  // its bytes and its characters differ, so only a byte count lands the offset on the second line's start
  expect(Buffer.byteLength(first)).not.toBe(first.length);
  server.use(
    http.get(
      `${SERVICES}/web/logs`,
      () => new HttpResponse(`${first}\n{"type":"log","data":\n`),
    ),
  );
  expect(await v2ServiceLogs(ops, v2, "web", never)).toEqual({
    entries: ["日本語のログ"],
    cut: false,
  });
  expect(logged).toContain(
    `sprite ${v2} reading the log of web: skipped 1 line that wasn't valid JSON, the first at line 2 (byte ${Buffer.byteLength(first) + 1}) of what was read`,
  );
});

test("a v2 log read of exactly 1 MiB keeps all of it, and one a character longer drops its first line", async () => {
  wire.sprites.add(v2);
  const rest = Array.from({ length: 100 }, (_, i) =>
    JSON.stringify({ type: "log", data: `l${i}` }),
  ).join("\n");
  // a first line whose data is padded so the whole reply is `size` characters
  const padFor = (size: number) =>
    "h".repeat(
      size - rest.length - 1 - JSON.stringify({ type: "log", data: "" }).length,
    );
  for (const [size, capped] of [
    [1_048_576, false],
    [1_048_577, true],
  ] as const) {
    const body = `${JSON.stringify({ type: "log", data: padFor(size) })}\n${rest}`;
    expect(body).toHaveLength(size);
    server.use(http.get(`${SERVICES}/web/logs`, () => new HttpResponse(body)));
    const read = await v2ServiceLogs(opsFor(), v2, "web", never);
    // both are past the floor, so both read as cut; Sky's own cap shows in the line it dropped, which the
    // cut went through
    expect(read.cut).toBe(true);
    expect(read.entries[0]).toBe(capped ? "l0" : padFor(size));
    expect(read.entries.at(-1)).toBe("l99");
  }
});

test("the stub refuses a stderr entry in a Sprites 2 log rather than dropping it", async () => {
  wire.sprites.add(v2);
  wire.serviceLogs = () => ["out\n", { type: "stderr", data: "err\n" }];
  await expect(v2ServiceLogs(opsFor(), v2, "web", never)).rejects.toThrow(
    "the stub's Sprites 2 log takes strings only",
  );
});

test("a v2 log read's floor counts trimmed output characters, not whitespace and not bytes", async () => {
  wire.sprites.add(v2);
  // 23 characters of output and 16,400 newlines: the floor counts what is left after trimming
  wire.serviceLogs = () => ["boot failed: bad config\n", "\n".repeat(16_400)];
  expect((await v2ServiceLogs(opsFor(), v2, "web", never)).cut).toBe(false);
  // the same flood leading: trimming takes off both ends, not only the trailing one
  wire.serviceLogs = () => ["\n".repeat(16_400), "boot failed: bad config\n"];
  expect((await v2ServiceLogs(opsFor(), v2, "web", never)).cut).toBe(false);
  // 6,000 three-byte characters: 18,000 bytes, but 6,000 characters, under the floor
  wire.serviceLogs = () => ["日".repeat(6_000)];
  expect((await v2ServiceLogs(opsFor(), v2, "web", never)).cut).toBe(false);
});
