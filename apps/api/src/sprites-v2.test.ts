import { SpritesClient } from "@fly/sprites";
import { type Db, migrate, openDb } from "@sky/db";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { createApp } from "./app.js";
import { loadConfig } from "./config.js";
import { wakeDecidedRun } from "./launch.js";
import { KnownSecrets, redact } from "./redact.js";
import {
  checkpointSprite,
  clientFor,
  execCapped,
  keepSpriteAwake,
  listSpriteDir,
  NO_BETA_TOKEN,
  readSpriteText,
  removeSpritePath,
  restoreSprite,
  type SpriteOps,
  spriteNameFor,
  spriteNameIn,
  spriteVersionOf,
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
  expect(created.spriteName).toMatch(/^sky2-[0-9a-f]{24}$/);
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

test("file reads, lists and deletes on a v2 sprite go through exec, never the filesystem endpoints", async () => {
  wire.sprites.add(v2);
  wire.files.set("/tmp/d/a.txt", new TextEncoder().encode("hello"));
  wire.files.set("/tmp/d/b/c.txt", new TextEncoder().encode("deep"));
  const ops = opsFor();

  expect(await readSpriteText(ops, v2, "/tmp/d/a.txt")).toBe("hello");
  await expect(readSpriteText(ops, v2, "/tmp/d/none")).rejects.toMatchObject({
    code: "ENOENT",
  });
  expect(await listSpriteDir(ops, v2, "/tmp/d", { op: "list" })).toEqual([
    "a.txt",
    "b",
  ]);
  await removeSpritePath(ops, v2, "/tmp/d", { op: "rm" });
  expect(wire.files.has("/tmp/d/a.txt")).toBe(false);
  expect(wire.files.has("/tmp/d/b/c.txt")).toBe(false);
  // removing what is gone counts as removed
  await removeSpritePath(ops, v2, "/tmp/d", { op: "rm" });

  expect(wire.calls.filter((c) => /^(read|rm|list) /.test(c))).toEqual([]);
  expect(wire.calls.filter((c) => c.startsWith(`exec ${v2} `))).toHaveLength(5);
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

test("a keep-awake lease and a restore reach a v2 sprite on its own paths", async () => {
  wire.sprites.add(v2);
  await keepSpriteAwake(opsFor(), v2, 120_000, { op: "hold" });
  expect(wire.keepAwake).toEqual([{ sprite: v2, durationMs: 120_000 }]);
  await restoreSprite(opsFor(), v2, "v3");
  expect(wire.restores).toEqual([{ sprite: v2, id: "v3" }]);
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
  expect(wire.keepAwake).toEqual([{ sprite: v2, durationMs: 120_000 }]);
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
