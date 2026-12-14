import { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { SpritesClient } from "@fly/sprites";
import {
  agents,
  type Db,
  environments,
  migrate,
  openDb,
  previews,
  runs,
  secrets,
} from "@sky/db";
import {
  type AgentId,
  BaseProfile,
  CreatedApiKey,
  type EnvironmentId,
  PREVIEW_APP_SERVICE,
  PREVIEW_PROXY_SERVICE,
  type RunId,
} from "@sky/shared";
import { eq } from "drizzle-orm";
import { HttpResponse, http } from "msw";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { server } from "../../../test/msw.js";
import { mintAgentToken } from "./agent-token.js";
import { createApp } from "./app.js";
import type { Config } from "./config.js";
import { envSecretAad, seal } from "./crypto.js";
import { failInterruptedPreviews, sweepExpiredPreviews } from "./previews.js";
import { RUNNER } from "./provision.js";
import { KnownSecrets } from "./redact.js";
import { LOGGED_EXEC, spriteNameFor, spriteNameIn } from "./sprites.js";
import {
  type ServiceLogEntry,
  type ServiceRecord,
  type SpritesWire,
  spritesBetaToken,
  spritesToken,
  spriteUrlOf,
  stubSprites,
  testConfig,
} from "./testing/sprites.js";

let dir: string;
let db: Db;
let config: Config;
let logs: string[];
let app: ReturnType<typeof createApp>;
let wire: SpritesWire;

const team = BaseProfile.parse({ sessionEnv: { PLUGIN_SWITCH: "1" } });

// the lockfile check's exit status: 0 none, 10 pnpm, 11 yarn, 12 bun, 13 npm
let lockfile: number;
// whether the app, once its service exists, listens on its port; and ports something else holds
let appUp: boolean;
let busy: Set<number>;
// lets go of the calls a test holds with `holdCalls`
let releaseHeld = () => {};

/** The sprite as the preview's checks see it: its lockfile, and which ports listen (the proxy's 8080 while its service exists). */
function modelSprite(argv: string[], sprite = "") {
  if (argv[0] === "sh" && argv[1] === "-c") {
    if (String(argv[2]).includes("pnpm-lock.yaml"))
      return { exitCode: lockfile };
    if (String(argv[2]).includes("/proc/net/tcp")) {
      const ports = new Set(busy);
      const services = wire.services.get(sprite);
      if (services?.has(PREVIEW_PROXY_SERVICE)) ports.add(8080);
      const app = services?.get(PREVIEW_APP_SERVICE);
      const port = app?.env?.PORT ?? app?.process?.env?.PORT;
      if (port && appUp) ports.add(Number(port));
      return { exitCode: ports.has(Number(argv.at(-1))) ? 10 : 0 };
    }
  }
  return { exitCode: 0 };
}

function makeApp(overrides: Partial<Parameters<typeof createApp>[0]> = {}) {
  return createApp({
    db,
    config,
    sprites: new SpritesClient(spritesToken),
    log: (line) => logs.push(line),
    nudgeDeliveries: () => {},
    // the app has a few polls to come up in, not two minutes
    previewReadyPollMs: 5,
    previewReadyTimeoutMs: 400,
    ...overrides,
  });
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "sky-previews-"));
  writeFileSync(join(dir, "runner.mjs"), "// runner bundle\n");
  db = openDb(":memory:");
  migrate(db);
  wire = stubSprites();
  lockfile = 0;
  appUp = true;
  busy = new Set();
  wire.exec = modelSprite;
  logs = [];
  config = testConfig({
    runnerBundlePath: join(dir, "runner.mjs"),
    baseProfiles: { team },
    anthropicApiKey: "sk-ant-api03-the-pay-per-use-key",
  });
  app = makeApp();
});
afterEach(async () => {
  // a test that failed before it released its held calls must not leave the wait below to time out in its place
  releaseHeld();
  releaseHeld = () => {};
  // a start's build and wait for its port go on after its answer: let each finish before the stub goes
  await vi.waitFor(() =>
    expect(
      db
        .select()
        .from(previews)
        .all()
        .filter((p) => p.state === "building" || p.state === "starting"),
    ).toEqual([]),
  );
  await wire.cleanedUp();
  if (db.$client.open) db.$client.close();
  rmSync(dir, { recursive: true, force: true });
});

const admin = testConfig().apiKey;
const headers = (key = admin) => ({
  Authorization: `Bearer ${key}`,
  "Content-Type": "application/json",
});

function readyEnv(overrides: Partial<typeof environments.$inferInsert> = {}) {
  const id = `env_${Math.random().toString(36).slice(2)}` as EnvironmentId;
  db.insert(environments)
    .values({
      id,
      name: id,
      repo: "acme/web",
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

let counter = 0;
function seedAgent(
  envId: EnvironmentId,
  extra: Partial<typeof agents.$inferInsert> = {},
) {
  const id = `agt_seed${++counter}` as AgentId;
  db.insert(agents)
    .values({
      id,
      envId,
      branch: `claude/${id}`,
      status: "idle",
      ...extra,
    })
    .run();
  return id;
}

/** Both commands given, so no lockfile is looked for. */
const BODY = { build: "pnpm build", start: "pnpm start --host", port: 5173 };

const start = (agentId: string, body: unknown = BODY, key = admin) =>
  app.request(`/v1/agents/${agentId}/preview`, {
    method: "POST",
    headers: headers(key),
    body: JSON.stringify(body),
  });
const stop = (agentId: string, key = admin) =>
  app.request(`/v1/agents/${agentId}/preview`, {
    method: "DELETE",
    headers: headers(key),
  });
const state = (agentId: string, key = admin) =>
  app.request(`/v1/agents/${agentId}/preview`, { headers: headers(key) });

type Started = {
  preview: {
    agentId: string;
    envId: string;
    port: number;
    build: string | null;
    start: string;
    state: string;
    link: string;
    startedAt: string;
    expiresAt: string;
    replaced: string | null;
  };
};
/** Starts a preview and answers with what the start answered, at once (202, still building). */
const startedBuilding = async (
  agentId: string,
  body?: unknown,
  key?: string,
) => {
  const res = await start(agentId, body, key);
  expect(res.status).toBe(202);
  return (await res.json()) as Started;
};
const rowOf = (agentId: string) =>
  db
    .select()
    .from(previews)
    .where(eq(previews.agentId, agentId as AgentId))
    .get();
/** Waits until the agent's preview is in `state`, read off its row. */
const reaches = (agentId: string, state: string) =>
  vi.waitFor(() => expect(rowOf(agentId)?.state).toBe(state), {
    timeout: 5000,
  });
/** Starts a preview and waits until it is ready. */
const started = async (agentId: string, body?: unknown, key?: string) => {
  const out = await startedBuilding(agentId, body, key);
  await reaches(agentId, "ready");
  return out;
};

const sprite = (envId: string) => spriteNameFor(envId);
const servicesOf = (envId: string) =>
  wire.services.get(sprite(envId)) ?? new Map<string, ServiceRecord>();
const authOf = (envId: string) => wire.stored.get(sprite(envId))?.url_settings;
const tokenOf = (link: string) => new URL(link).searchParams.get("t") ?? "";
const sha256 = (value: string) =>
  createHash("sha256").update(value).digest("hex");
/** The sprite directory of one preview's build files (env, log, pid), named by its token's hash, never its agent. */
const previewDir = (tokenHash: string) =>
  `/tmp/sky-preview-${tokenHash.slice(0, 16)}`;

/** Of the calls since `wire.calls` was last cleared: the env's URL went private before either service was deleted. */
function expectPrivateBeforeServicesGo(envId: string) {
  const label = `label ${sprite(envId)}`;
  const teardown = wire.calls.filter(
    (c) => c === label || c.startsWith(`service-delete ${sprite(envId)} `),
  );
  // either service may go first; both go after the URL
  expect(teardown).toHaveLength(3);
  expect(teardown[0]).toBe(label);
  for (const service of [PREVIEW_APP_SERVICE, PREVIEW_PROXY_SERVICE]) {
    expect(teardown).toContain(`service-delete ${sprite(envId)} ${service}`);
  }
  expect(wire.updates.get(sprite(envId))).toEqual({
    url_settings: { auth: "sprite" },
  });
}

test("starting a preview creates the proxy and the app, flips the URL public and returns the link", async () => {
  const envId = readyEnv();
  const agentId = seedAgent(envId);
  const { preview } = await started(agentId, {
    build: "none",
    start: "pnpm dev --host",
    port: 5173,
  });

  const proxy = servicesOf(envId).get(PREVIEW_PROXY_SERVICE);
  const appService = servicesOf(envId).get(PREVIEW_APP_SERVICE);
  expect(proxy).toMatchObject({
    cmd: "bash",
    args: [
      expect.any(String),
      expect.stringContaining(`node ${RUNNER} preview-proxy`),
    ].flat(),
    http_port: 8080,
    env: {
      PREVIEW_UPSTREAM_PORT: "5173",
      PREVIEW_LISTEN_PORT: "8080",
      PREVIEW_EXPIRES_AT: preview.expiresAt,
    },
  });
  expect(appService).toMatchObject({
    cmd: "bash",
    dir: `/workspace/worktrees/${agentId}`,
    needs: [PREVIEW_PROXY_SERVICE],
    env: { PORT: "5173" },
  });
  // the command is the shell's $1, run by a shell of its own, never spliced into the script
  expect(appService?.args).toEqual([
    "-c",
    expect.stringMatching(/&& exec bash -c "\$1"$/),
    "bash",
    "pnpm dev --host",
  ]);

  // the proxy holds 8080 before the app opens its own port
  const created = wire.calls.filter((c) => c.startsWith("service-create"));
  expect(created).toEqual([
    `service-create ${sprite(envId)} ${PREVIEW_PROXY_SERVICE}`,
    `service-create ${sprite(envId)} ${PREVIEW_APP_SERVICE}`,
  ]);
  expect(authOf(envId)).toEqual({ auth: "public" });

  expect(preview).toMatchObject({ agentId, envId, port: 5173 });
  expect(preview.link).toMatch(
    new RegExp(
      `^${spriteUrlOf(sprite(envId))}/__sky/preview\\?t=[A-Za-z0-9_-]{43}$`,
    ),
  );
  expect(preview.replaced).toBeNull();
});

test("with the memory limit on, a preview is set up without touching cgroups, so the sprite keeps tracking its services", async () => {
  config = testConfig({
    runnerBundlePath: join(dir, "runner.mjs"),
    baseProfiles: { team },
    anthropicApiKey: "sk-ant-api03-the-pay-per-use-key",
    spriteMemoryLimitMb: 8192,
    spriteMemoryReserveMb: 768,
  });
  app = makeApp();
  const sudos: string[][] = [];
  const model = wire.exec;
  wire.exec = (argv, name) => {
    if (argv[0] === "cat" && argv[1] === "/proc/meminfo")
      return { exitCode: 0, stdout: "MemTotal:       16379764 kB\n" };
    if (argv[0] === "sudo") {
      sudos.push(argv);
      return { exitCode: 0 };
    }
    return model(argv, name);
  };
  const envId = readyEnv();
  const agentId = seedAgent(envId);
  await started(agentId, BODY);

  // both services and the build ran, so the absences below are not a preview that never started
  const proxy = servicesOf(envId).get(PREVIEW_PROXY_SERVICE);
  const appService = servicesOf(envId).get(PREVIEW_APP_SERVICE);
  expect(proxy?.args?.[1]).toContain(`node ${RUNNER} preview-proxy`);
  expect(appService?.args).toContain(BODY.start);
  const builds = buildsOn(envId);
  expect(builds).toHaveLength(1);
  expect(builds[0]).toContain(` ${BODY.build} &> `);

  expect(sudos).toEqual([]);
  expect(wire.calls.filter((c) => c.includes(" sudo -n bash -c "))).toEqual([]);
  const commands = [
    JSON.stringify(proxy?.args),
    JSON.stringify(appService?.args),
    ...builds,
  ];
  for (const command of commands) {
    expect(command).not.toContain("cgroup.procs");
    expect(command).not.toContain("capped/sky");
  }
});

test.each([
  ["a cd first", "cd web && pwd > ../ran", (dir: string) => `${dir}/web\n`],
  ["a variable set for it", `FOO=1 sh -c 'echo "$FOO"' > ran`, () => "1\n"],
  ["two commands", "echo one > ran && echo two >> ran", () => "one\ntwo\n"],
  ["quotes", `echo "it's" 'a "test"' > ran`, () => `it's a "test"\n`],
])(
  "a command with %s runs whole, as written, in the worktree",
  async (_, cmd, expected) => {
    const envId = readyEnv();
    const agentId = seedAgent(envId);
    await started(agentId, { build: "none", start: cmd, port: 5173 });
    const service = servicesOf(envId).get(PREVIEW_APP_SERVICE);
    expect(service?.cmd).toBe("bash");
    // what the sprite would run, run here by a real bash in a stand-in worktree
    mkdirSync(join(dir, "worktree", "web"), { recursive: true });
    // as `pwd` prints it, where the temp dir is behind a symlink
    const worktree = realpathSync(join(dir, "worktree"));
    execFileSync("bash", service?.args ?? [], { cwd: worktree });
    expect(readFileSync(join(worktree, "ran"), "utf8")).toBe(
      expected(worktree),
    );
  },
);

test("only the token's hash is kept: in the row and on the proxy, never the token", async () => {
  const envId = readyEnv();
  const agentId = seedAgent(envId);
  const { preview } = await started(agentId);
  const token = tokenOf(preview.link);
  // 32 random bytes, base64url
  expect(Buffer.from(token, "base64url")).toHaveLength(32);

  const [row] = db.select().from(previews).all();
  expect(row?.tokenHash).toBe(sha256(token));
  expect(JSON.stringify(row)).not.toContain(token);
  expect(
    servicesOf(envId).get(PREVIEW_PROXY_SERVICE)?.env?.PREVIEW_TOKEN_HASH,
  ).toBe(sha256(token));
  // nothing sent to the sprite carries the token, nor does a log line
  expect(JSON.stringify([...servicesOf(envId)])).not.toContain(token);
  expect(logs.join("\n")).not.toContain(token);
  // and the state read back has no link to give
  const read = (await (await state(agentId)).json()) as { preview: object };
  expect(JSON.stringify(read)).not.toContain(token);
  expect(read.preview).not.toHaveProperty("link");
});

test("the TTL defaults to 24 hours and takes up to 7 days; the proxy is given the same expiry", async () => {
  const envId = readyEnv();
  const agentId = seedAgent(envId);
  const before = Date.now();
  const day = await started(agentId);
  const at = Date.parse(day.preview.expiresAt);
  expect(at).toBeGreaterThanOrEqual(before + 24 * 3600_000 - 1000);
  expect(at).toBeLessThanOrEqual(Date.now() + 24 * 3600_000);
  expect(
    servicesOf(envId).get(PREVIEW_PROXY_SERVICE)?.env?.PREVIEW_EXPIRES_AT,
  ).toBe(day.preview.expiresAt);

  const week = await started(agentId, {
    build: "none",
    start: "pnpm dev",
    port: 5173,
    ttlSeconds: 7 * 24 * 3600,
  });
  expect(Date.parse(week.preview.expiresAt)).toBeGreaterThan(
    before + 6.9 * 24 * 3600_000,
  );
});

test.each([
  ["a blank build command", { build: "  ", start: "pnpm start", port: 5173 }],
  ["a blank command", { build: "none", start: "  ", port: 5173 }],
  ["no port", { build: "none", start: "pnpm dev" }],
  ["the proxy's own port", { build: "none", start: "pnpm dev", port: 8080 }],
  ["a privileged port", { build: "none", start: "pnpm dev", port: 80 }],
  ["a port past 65535", { build: "none", start: "pnpm dev", port: 70000 }],
  [
    "a TTL over 7 days",
    {
      build: "none",
      start: "pnpm dev",
      port: 5173,
      ttlSeconds: 7 * 24 * 3600 + 1,
    },
  ],
  [
    "a TTL under a minute",
    { build: "none", start: "pnpm dev", port: 5173, ttlSeconds: 5 },
  ],
  [
    "an unknown field",
    { build: "none", start: "pnpm dev", port: 5173, public: true },
  ],
])(
  "a start with %s is refused before anything reaches the sprite",
  async (_, body) => {
    const envId = readyEnv();
    const agentId = seedAgent(envId);
    const res = await start(agentId, body);
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ error: { code: "invalid_body" } });
    expect(wire.calls).toEqual([]);
    expect(authOf(envId)).toBeUndefined();
  },
);

test("the app's env is the environment's secrets and profile, with no Claude credential and no Sky token", async () => {
  const envId = readyEnv({ base: "team" });
  const agentId = seedAgent(envId);
  const seedSecret = (name: string, value: string) =>
    db
      .insert(secrets)
      .values({
        envId,
        name,
        kind: "value",
        connector: null,
        ...seal(config.secretEncryptionKey, value, envSecretAad(envId, name)),
      })
      .run();
  seedSecret("DATABASE_URL", "postgres://db.test/app");
  seedSecret("STRIPE_KEY", "sk_test_stripe_value");
  // names Sky reserves for itself, as an older version could have stored them
  seedSecret("CLAUDE_CODE_OAUTH_TOKEN", "sk-ant-oat01-stored-oauth-value");
  seedSecret("AGENT_TOKEN", "stored-agent-token-value");
  seedSecret("SKY_CLAUDE_API_KEY", "stored-claude-key-value");
  seedSecret("PATH", "/evil/bin");
  // the GitHub connector, which the gateway honors on its id alone: the app's build and server run the
  // agent's branch, and never get it, whatever the secret is named, nor the gateway's URL
  seedSecret("GITHUB_GATEWAY_URL", "https://gateway.test/v1/gateway/github");
  for (const name of ["GITHUB_CONNECTOR", "OTHER_CONNECTOR"]) {
    db.insert(secrets)
      .values({
        envId,
        name,
        kind: "connector",
        connector: `conn_${name.toLowerCase()}`,
        ciphertext: null,
        nonce: null,
        keyVersion: null,
      })
      .run();
  }
  await started(agentId, { build: "none", start: "pnpm dev", port: 3000 });

  const env = servicesOf(envId).get(PREVIEW_APP_SERVICE)?.env ?? {};
  expect(env).toEqual({
    DATABASE_URL: "postgres://db.test/app",
    STRIPE_KEY: "sk_test_stripe_value",
    PLUGIN_SWITCH: "1",
    NODE_ENV: "production",
    PORT: "3000",
  });
  const everything = JSON.stringify([...servicesOf(envId)]);
  const sky = [
    config.claudeOauthToken,
    config.anthropicApiKey,
    config.apiKey,
    config.spritesToken,
    config.webhookSigningKey,
    // a run's own token, which the runner holds and its commands never do
    mintAgentToken(config.apiKey, "run_anything" as RunId),
  ];
  for (const secret of sky) {
    expect(everything).not.toContain(secret as string);
  }
  for (const name of [
    "CLAUDE_CODE_OAUTH_TOKEN",
    "SKY_CLAUDE_API_KEY",
    "SKY_CLAUDE_AUTH",
    "ANTHROPIC_API_KEY",
    "AGENT_TOKEN",
    "RUN_ID",
    "ENV_FILE",
  ]) {
    expect(env).not.toHaveProperty(name);
  }
  // the proxy holds the token's hash and ports, no secret of the environment's
  expect(
    JSON.stringify(servicesOf(envId).get(PREVIEW_PROXY_SERVICE)?.env),
  ).not.toContain("postgres://");
});

test("a second preview in the environment replaces the first and names the agent it replaced", async () => {
  const envId = readyEnv();
  const first = seedAgent(envId);
  const second = seedAgent(envId);
  const one = await started(first);
  const two = await started(second, {
    build: "none",
    start: "npm run dev",
    port: 4000,
  });

  expect(two.preview.replaced).toBe(first);
  expect(tokenOf(two.preview.link)).not.toBe(tokenOf(one.preview.link));
  // one preview per environment: the first's services were deleted before the second's were made
  const calls = wire.calls.filter((c) => /^service-(create|delete)/.test(c));
  const deletes = calls.filter((c) => c.startsWith("service-delete"));
  expect(deletes).toHaveLength(2);
  expect(calls.indexOf(deletes[1] as string)).toBeLessThan(
    calls.lastIndexOf(
      `service-create ${sprite(envId)} ${PREVIEW_PROXY_SERVICE}`,
    ),
  );
  expect(servicesOf(envId).size).toBe(2);
  expect(servicesOf(envId).get(PREVIEW_APP_SERVICE)?.dir).toBe(
    `/workspace/worktrees/${second}`,
  );
  expect(db.select().from(previews).all()).toHaveLength(1);
  expect(db.select().from(previews).get()?.agentId).toBe(second);
  expect(authOf(envId)).toEqual({ auth: "public" });
  // the first agent has none now
  expect(await (await state(first)).json()).toEqual({ preview: null });
  const stopFirst = await stop(first);
  expect(stopFirst.status).toBe(200);
  expect(await stopFirst.json()).toEqual({ preview: null, stopped: null });
  // and stopping it did not touch the second's
  expect(servicesOf(envId).size).toBe(2);
});

test("restarting an agent's own preview replaces it without naming anyone", async () => {
  const envId = readyEnv();
  const agentId = seedAgent(envId);
  const one = await started(agentId);
  const two = await started(agentId, {
    build: "none",
    start: "pnpm dev",
    port: 4000,
  });
  expect(two.preview.replaced).toBeNull();
  expect(tokenOf(two.preview.link)).not.toBe(tokenOf(one.preview.link));
  expect(db.select().from(previews).all()).toHaveLength(1);
});

test("replacing a preview sets the old one's URL private before its services go", async () => {
  const envId = readyEnv();
  const first = seedAgent(envId);
  const second = seedAgent(envId);
  await started(first);
  wire.calls.length = 0;
  await started(second);
  // the first `label` after the clear is the old preview's teardown, the new URL going public comes last
  expectPrivateFirst(envId);
});

test("a preview in another environment is not replaced", async () => {
  const a = readyEnv();
  const b = readyEnv();
  const agentA = seedAgent(a);
  const agentB = seedAgent(b);
  await started(agentA);
  const two = await started(agentB);
  expect(two.preview.replaced).toBeNull();
  expect(db.select().from(previews).all()).toHaveLength(2);
  expect(servicesOf(a).size).toBe(2);
  expect(servicesOf(b).size).toBe(2);
});

test("stopping removes both services, sets the URL back to sprite auth and ends the token", async () => {
  const envId = readyEnv();
  const agentId = seedAgent(envId);
  await started(agentId);
  const res = await stop(agentId);
  expect(res.status).toBe(200);
  expect(await res.json()).toMatchObject({
    preview: null,
    stopped: { agentId, port: 5173 },
  });
  expect(servicesOf(envId).size).toBe(0);
  expect(authOf(envId)).toEqual({ auth: "sprite" });
  expect(db.select().from(previews).all()).toEqual([]);
  expect(await (await state(agentId)).json()).toEqual({ preview: null });
});

test("stopping with no preview running succeeds, changes nothing and says so", async () => {
  const envId = readyEnv();
  const agentId = seedAgent(envId);
  const res = await stop(agentId);
  expect(res.status).toBe(200);
  expect(await res.json()).toEqual({ preview: null, stopped: null });
  // a retried stop after a real one is the same
  await started(agentId);
  expect((await stop(agentId)).status).toBe(200);
  wire.calls.length = 0;
  const again = await stop(agentId);
  expect(again.status).toBe(200);
  expect(await again.json()).toEqual({ preview: null, stopped: null });
  expect(wire.calls).toEqual([]);
  // an agent that doesn't exist is still a 404
  expect((await stop("agt_nope")).status).toBe(404);
});

test("the URL goes private before the services go, the app before the proxy it needs, then the build and its files", async () => {
  const envId = readyEnv();
  const agentId = seedAgent(envId);
  const { preview } = await started(agentId);
  const filesDir = previewDir(sha256(tokenOf(preview.link)));
  wire.calls.length = 0;
  await stop(agentId);
  const kills = killsOf(envId, filesDir);
  expect(kills).toHaveLength(1);
  expect(wire.calls).toEqual([
    `label ${sprite(envId)}`,
    `service-delete ${sprite(envId)} ${PREVIEW_APP_SERVICE}`,
    `service-delete ${sprite(envId)} ${PREVIEW_PROXY_SERVICE}`,
    kills[0],
    `rm ${sprite(envId)} ${filesDir}`,
  ]);
  expect(wire.updates.get(sprite(envId))).toEqual({
    url_settings: { auth: "sprite" },
  });
});

test("a stop the sprite can't finish keeps the preview, so a retry finishes it", async () => {
  const envId = readyEnv();
  const agentId = seedAgent(envId);
  await started(agentId);
  wire.serviceDeleteStatus = 503;
  const res = await stop(agentId);
  expect(res.status).toBe(502);
  expect(await res.json()).toMatchObject({
    error: { code: "preview_stop_failed" },
  });
  expect(db.select().from(previews).all()).toHaveLength(1);
  wire.serviceDeleteStatus = 204;
  expect((await stop(agentId)).status).toBe(200);
  expect(servicesOf(envId).size).toBe(0);
  expect(db.select().from(previews).all()).toEqual([]);
});

test("a stop that can't set the URL private deletes no service and keeps the preview, so a retry finishes it", async () => {
  const envId = readyEnv();
  const agentId = seedAgent(envId);
  await started(agentId);
  refusePrivate();
  wire.calls.length = 0;
  const res = await stop(agentId);
  expect(res.status).toBe(502);
  expect(await res.json()).toMatchObject({
    error: { code: "preview_stop_failed" },
  });
  // the update was tried, and nothing that could leave the URL public with no app behind it ran after it
  expect(callsMatching(/^label /).length).toBeGreaterThan(0);
  expect(callsMatching(/^service-delete /)).toEqual([]);
  expect(callsMatching(/kill -TERM/)).toEqual([]);
  expect(callsMatching(/^rm /)).toEqual([]);
  expect(servicesOf(envId).size).toBe(2);
  expect(authOf(envId)).toEqual({ auth: "public" });
  expect(db.select().from(previews).all()).toHaveLength(1);

  wire.updateRefused = () => false;
  expect((await stop(agentId)).status).toBe(200);
  expect(servicesOf(envId).size).toBe(0);
  expect(authOf(envId)).toEqual({ auth: "sprite" });
  expect(db.select().from(previews).all()).toEqual([]);
});

test("a start whose running preview can't be ended is refused as preview_stop_failed, not as an unreachable sprite", async () => {
  const envId = readyEnv();
  const first = seedAgent(envId);
  const second = seedAgent(envId);
  const { preview } = await started(first);
  wire.serviceDeleteStatus = 503;
  wire.calls.length = 0;
  const res = await start(second);
  expect(res.status).toBe(502);
  expect(await res.json()).toMatchObject({
    error: { code: "preview_stop_failed" },
  });
  // nothing new was started, and the old row stays for a retry to finish
  expect(callsMatching(/^service-create /)).toEqual([]);
  expect(db.select().from(previews).all()).toMatchObject([
    { agentId: first, tokenHash: sha256(tokenOf(preview.link)) },
  ]);
});

test("an expired preview is ended by the sweep: services removed, URL private, token dead", async () => {
  const envId = readyEnv();
  const other = readyEnv();
  const agentId = seedAgent(envId);
  const keeps = seedAgent(other);
  const { preview } = await started(agentId, {
    build: "none",
    start: "pnpm dev",
    port: 5173,
    ttlSeconds: 60,
  });
  await started(keeps);
  const ops = {
    client: new SpritesClient(spritesToken),
    log: (line: string) => logs.push(line),
    secrets: new KnownSecrets(),
    timeoutMs: 5_000,
    longTimeoutMs: 5_000,
  };

  // not yet due
  expect(await sweepExpiredPreviews(db, ops, ops.log, new Date())).toBe(0);
  expect(servicesOf(envId).size).toBe(2);

  wire.calls.length = 0;
  const later = new Date(Date.parse(preview.expiresAt) + 1000);
  expect(await sweepExpiredPreviews(db, ops, ops.log, later)).toBe(1);
  expectPrivateBeforeServicesGo(envId);
  expect(servicesOf(envId).size).toBe(0);
  expect(authOf(envId)).toEqual({ auth: "sprite" });
  expect(
    db.select().from(previews).where(eq(previews.envId, envId)).all(),
  ).toEqual([]);
  // another environment's preview, not yet due, is untouched
  expect(servicesOf(other).size).toBe(2);
  expect(authOf(other)).toEqual({ auth: "public" });
  expect(logs.join("\n")).toContain(
    `preview of ${agentId} ended: its TTL passed`,
  );
});

test("archiving the agent ends its preview before its worktree goes", async () => {
  const envId = readyEnv();
  const agentId = seedAgent(envId);
  await started(agentId);
  wire.calls.length = 0;
  const res = await app.request(`/v1/agents/${agentId}/archive`, {
    method: "POST",
    headers: headers(),
  });
  expect(res.status).toBe(200);
  expectPrivateBeforeServicesGo(envId);
  expect(servicesOf(envId).size).toBe(0);
  expect(authOf(envId)).toEqual({ auth: "sprite" });
  expect(db.select().from(previews).all()).toEqual([]);
  const worktree = wire.calls.findIndex((c) => c.includes("worktree remove"));
  const lastDelete = wire.calls.findLastIndex((c) =>
    c.startsWith("service-delete"),
  );
  expect(lastDelete).toBeGreaterThanOrEqual(0);
  expect(lastDelete).toBeLessThan(worktree);
});

test("archiving an agent whose environment hosts another agent's preview leaves it running", async () => {
  const envId = readyEnv();
  const other = seedAgent(envId);
  const mine = seedAgent(envId);
  await started(other);
  const res = await app.request(`/v1/agents/${mine}/archive`, {
    method: "POST",
    headers: headers(),
  });
  expect(res.status).toBe(200);
  expect(servicesOf(envId).size).toBe(2);
  expect(authOf(envId)).toEqual({ auth: "public" });
});

test("deleting the environment ends its preview, the URL, the services and the token", async () => {
  const envId = readyEnv();
  const agentId = seedAgent(envId);
  await started(agentId);
  wire.calls.length = 0;
  const res = await app.request(`/v1/environments/${envId}`, {
    method: "DELETE",
    headers: headers(),
  });
  expect(res.status).toBe(204);
  expectPrivateBeforeServicesGo(envId);
  expect(servicesOf(envId).size).toBe(0);
  expect(authOf(envId)).toEqual({ auth: "sprite" });
  expect(db.select().from(previews).all()).toEqual([]);
  // the services and the URL go before the sprite does
  const del = wire.calls.indexOf(`delete ${sprite(envId)}`);
  expect(
    wire.calls.lastIndexOf(
      `service-delete ${sprite(envId)} ${PREVIEW_APP_SERVICE}`,
    ),
  ).toBeLessThan(del);
});

test("a preview that can't be stopped holds the environment's delete, and nothing is destroyed", async () => {
  const envId = readyEnv();
  const agentId = seedAgent(envId);
  await started(agentId);
  wire.serviceDeleteStatus = 503;
  const res = await app.request(`/v1/environments/${envId}`, {
    method: "DELETE",
    headers: headers(),
  });
  expect(res.status).toBe(502);
  expect(wire.calls).not.toContain(`delete ${sprite(envId)}`);
  expect(
    db.select().from(environments).where(eq(environments.id, envId)).all(),
  ).toHaveLength(1);
});

async function mintKey(environmentIds: EnvironmentId[]) {
  const res = await app.request("/v1/keys", {
    method: "POST",
    headers: headers(),
    body: JSON.stringify({ name: "pm", role: "runs", environmentIds }),
  });
  expect(res.status).toBe(201);
  return CreatedApiKey.parse(await res.json());
}

test("a runs key can't preview, read or stop an agent outside its own", async () => {
  const mineEnv = readyEnv();
  const otherEnv = readyEnv();
  const key = await mintKey([mineEnv]);
  const mine = seedAgent(mineEnv, { ownerKeyId: key.id });
  // an agent in an environment the key can't use, and one in its own environment started by someone else
  const outside = seedAgent(otherEnv, { ownerKeyId: key.id });
  const notMine = seedAgent(mineEnv);
  const theirs = await mintKey([otherEnv]);
  const strangers = seedAgent(otherEnv, { ownerKeyId: theirs.id });
  await started(strangers);
  wire.calls.length = 0;

  for (const agentId of [outside, notMine]) {
    const res = await start(agentId, undefined, key.secret);
    expect(res.status).toBe(404);
    expect(await res.json()).toMatchObject({ error: { code: "not_found" } });
  }
  expect((await state(strangers, key.secret)).status).toBe(404);
  expect((await stop(strangers, key.secret)).status).toBe(404);
  // nothing reached any sprite, and the stranger's preview still runs
  expect(wire.calls).toEqual([]);
  expect(servicesOf(otherEnv).size).toBe(2);
  expect(
    db.select().from(previews).where(eq(previews.agentId, strangers)).all(),
  ).toHaveLength(1);

  // its own agent works
  const ok = await started(mine, undefined, key.secret);
  expect(ok.preview.agentId).toBe(mine);
  expect((await state(mine, key.secret)).status).toBe(200);
  expect((await stop(mine, key.secret)).status).toBe(200);
});

// the other guard of `find`, `canUseEnv`, has no input here: an agent is created in an environment its key may use, and a
// key's environments are fixed when it is minted, so a key never owns an agent in an environment it can't use
test("a runs key can't read or stop an agent it didn't start, in an environment it may use", async () => {
  const envId = readyEnv();
  const key = await mintKey([envId]);
  const mine = seedAgent(envId, { ownerKeyId: key.id });
  const theirs = seedAgent(envId);
  await started(theirs);
  wire.calls.length = 0;

  expect((await state(theirs, key.secret)).status).toBe(404);
  expect((await stop(theirs, key.secret)).status).toBe(404);
  expect(wire.calls).toEqual([]);
  expect(rowOf(theirs)?.state).toBe("ready");
  expect(servicesOf(envId).size).toBe(2);
  expect(authOf(envId)).toEqual({ auth: "public" });

  // its own agent has no preview: nothing to read or stop, and the other agent's is left running
  expect(await (await state(mine, key.secret)).json()).toEqual({
    preview: null,
  });
  const own = await stop(mine, key.secret);
  expect(own.status).toBe(200);
  expect(await own.json()).toEqual({ preview: null, stopped: null });
  expect(wire.calls).toEqual([]);
  expect(servicesOf(envId).size).toBe(2);
  expect(rowOf(theirs)?.state).toBe("ready");
});

test("a runs key can't replace a preview another key started, and the refusal names no agent", async () => {
  const envId = readyEnv();
  const first = await mintKey([envId]);
  const second = await mintKey([envId]);
  const a = seedAgent(envId, { ownerKeyId: first.id });
  const b = seedAgent(envId, { ownerKeyId: second.id });
  const { preview } = await started(a, undefined, first.secret);
  wire.calls.length = 0;

  const res = await start(b, undefined, second.secret);
  expect(res.status).toBe(409);
  const body = (await res.json()) as {
    error: { code: string; message: string };
  };
  expect(body.error.code).toBe("preview_busy");
  expect(JSON.stringify(body)).not.toContain(a);
  // nothing reached the sprite, and the first key's preview is exactly as it was
  expect(wire.calls).toEqual([]);
  expect(servicesOf(envId).size).toBe(2);
  expect(authOf(envId)).toEqual({ auth: "public" });
  expect(db.select().from(previews).get()).toMatchObject({
    agentId: a,
    tokenHash: sha256(tokenOf(preview.link)),
  });
});

test("a preview the admin key started is not replaceable by a runs key either", async () => {
  const envId = readyEnv();
  const key = await mintKey([envId]);
  const theirs = seedAgent(envId);
  const mine = seedAgent(envId, { ownerKeyId: key.id });
  await started(theirs);
  const res = await start(mine, undefined, key.secret);
  expect(res.status).toBe(409);
  expect(await res.json()).toMatchObject({ error: { code: "preview_busy" } });
  expect(db.select().from(previews).get()?.agentId).toBe(theirs);
});

test("the admin key replaces any key's preview and the answer names the agent replaced", async () => {
  const envId = readyEnv();
  const key = await mintKey([envId]);
  const a = seedAgent(envId, { ownerKeyId: key.id });
  const b = seedAgent(envId);
  await started(a, undefined, key.secret);
  const two = await started(b);
  expect(two.preview.replaced).toBe(a);
  expect(db.select().from(previews).get()?.agentId).toBe(b);
});

test("a runs key replaces its own preview, on the same agent or another of its own", async () => {
  const envId = readyEnv();
  const key = await mintKey([envId]);
  const a = seedAgent(envId, { ownerKeyId: key.id });
  const b = seedAgent(envId, { ownerKeyId: key.id });
  await started(a, undefined, key.secret);
  const again = await started(a, undefined, key.secret);
  expect(again.preview.replaced).toBeNull();
  const other = await started(b, undefined, key.secret);
  expect(other.preview.replaced).toBe(a);
  expect(db.select().from(previews).get()?.agentId).toBe(b);
});

test("an agent that doesn't exist, or is archived, can't be previewed", async () => {
  const envId = readyEnv();
  const gone = seedAgent(envId, { archivedAt: new Date().toISOString() });
  expect((await start("agt_nope")).status).toBe(404);
  expect((await state("agt_nope")).status).toBe(404);
  const res = await start(gone);
  expect(res.status).toBe(409);
  expect(await res.json()).toMatchObject({ error: { code: "agent_archived" } });
  expect(wire.calls).toEqual([]);
});

test("an agent with no worktree yet is refused and the running preview is left alone", async () => {
  const envId = readyEnv();
  const agentId = seedAgent(envId);
  const running = seedAgent(envId);
  await started(running);
  wire.exec = (argv) =>
    argv[0] === "test" ? { exitCode: 1 } : { exitCode: 0 };
  const res = await start(agentId);
  expect(res.status).toBe(409);
  expect(await res.json()).toMatchObject({ error: { code: "no_worktree" } });
  expect(db.select().from(previews).get()?.agentId).toBe(running);
  expect(servicesOf(envId).size).toBe(2);
});

test("something already holding the sprite's port 8080 is not broken: nothing is started", async () => {
  const envId = readyEnv();
  const agentId = seedAgent(envId);
  wire.exec = (argv) =>
    argv[0] === "sh" && argv.at(-1) === "8080"
      ? { exitCode: 10 }
      : { exitCode: 0 };
  const res = await start(agentId);
  expect(res.status).toBe(409);
  const { error } = (await res.json()) as {
    error: { code: string; message: string };
  };
  expect(error.code).toBe("port_busy");
  expect(error.message).toContain("8080");
  expect(wire.calls.filter((c) => c.startsWith("service-"))).toEqual([]);
  expect(authOf(envId)).toBeUndefined();
  expect(db.select().from(previews).all()).toEqual([]);
});

test("a dev port already in use is refused, naming the port", async () => {
  const envId = readyEnv();
  const agentId = seedAgent(envId);
  wire.exec = (argv) =>
    argv[0] === "sh" && argv.at(-1) === "5173"
      ? { exitCode: 10 }
      : { exitCode: 0 };
  const res = await start(agentId);
  expect(res.status).toBe(409);
  expect(await res.json()).toMatchObject({
    error: { code: "port_busy", message: expect.stringContaining("5173") },
  });
  expect(wire.calls.filter((c) => c.startsWith("service-"))).toEqual([]);
});

test("the port check runs after the replaced preview's services are gone, so it never counts its own proxy", async () => {
  const envId = readyEnv();
  const first = seedAgent(envId);
  const second = seedAgent(envId);
  await started(first);
  wire.calls.length = 0;
  await started(second);
  const firstDelete = wire.calls.findIndex((c) =>
    c.startsWith("service-delete"),
  );
  const check = wire.calls.findIndex(
    (c) => c.includes("/proc/net/tcp") || /exec .* sh -c .* sh 8080/.test(c),
  );
  expect(firstDelete).toBeGreaterThanOrEqual(0);
  expect(check).toBeGreaterThan(firstDelete);
});

/** Starts `agentId`'s preview and returns a check, for after a refused start, that the preview still runs untouched. */
async function runningPreviewOf(envId: EnvironmentId, agentId: AgentId) {
  await started(agentId);
  const row = db.select().from(previews).get();
  wire.calls.length = 0;
  return async () => {
    expect(db.select().from(previews).all()).toEqual([row]);
    expect(servicesOf(envId).size).toBe(2);
    expect(servicesOf(envId).get(PREVIEW_APP_SERVICE)?.dir).toBe(
      `/workspace/worktrees/${agentId}`,
    );
    expect(authOf(envId)).toEqual({ auth: "public" });
    const touched = wire.calls.filter((c) => /^(service-|label )/.test(c));
    expect(touched).toEqual([]);
    expect(await (await state(agentId)).json()).toMatchObject({
      preview: { agentId, services: { app: "running", proxy: "running" } },
    });
  };
}

test("a start refused for a busy port other than the running preview's leaves that preview running", async () => {
  const envId = readyEnv();
  const a = seedAgent(envId);
  const b = seedAgent(envId);
  const untouched = await runningPreviewOf(envId, a);
  wire.exec = (argv) =>
    argv[0] === "sh" && argv.at(-1) === "4000"
      ? { exitCode: 10 }
      : { exitCode: 0 };
  const res = await start(b, {
    build: "none",
    start: "npm run dev",
    port: 4000,
  });
  expect(res.status).toBe(409);
  expect(await res.json()).toMatchObject({
    error: { code: "port_busy", message: expect.stringContaining("4000") },
  });
  await untouched();
});

test("a start refused because the sprite has no URL leaves the running preview running", async () => {
  const envId = readyEnv();
  const a = seedAgent(envId);
  const b = seedAgent(envId);
  const untouched = await runningPreviewOf(envId, a);
  server.use(
    http.get("https://api.sprites.dev/v1/sprites/:name", ({ params }) =>
      HttpResponse.json({
        id: `spr_${String(params.name)}`,
        name: String(params.name),
        status: "warm",
      }),
    ),
  );
  const res = await start(b, {
    build: "none",
    start: "npm run dev",
    port: 4000,
  });
  expect(res.status).toBe(502);
  expect(await res.json()).toMatchObject({ error: { code: "preview_failed" } });
  await untouched();
});

function seedSecret(
  envId: EnvironmentId,
  name: string,
  value: string,
  kind: "value" | "plain" = "value",
) {
  db.insert(secrets)
    .values({
      envId,
      name,
      kind,
      connector: null,
      ...seal(config.secretEncryptionKey, value, envSecretAad(envId, name)),
    })
    .run();
}

/** The one-off build execs on the env's sprite so far: the logged exec whose log is the build's. */
const buildsOn = (envId: string) =>
  wire.calls.filter(
    (c) =>
      c.startsWith(`exec ${sprite(envId)} `) &&
      c.includes(" &> /tmp/sky-preview-"),
  );
const callsMatching = (pattern: RegExp) =>
  wire.calls.filter((c) => pattern.test(c));
/** The execs that signal the process group of the build whose files are in `dir`. */
const killsOf = (envId: string, dir: string) =>
  wire.calls.filter(
    (c) =>
      c.startsWith(`exec ${sprite(envId)} - bash -c `) &&
      c.includes('kill -TERM -- "-$pid"') &&
      c.endsWith(` bash ${dir}`),
  );
/** Waits until the preview's directory, the env file of secrets with it, has been removed from the sprite. */
const filesRemoved = (envId: string, tokenHash: string) =>
  vi.waitFor(() => {
    const dir = previewDir(tokenHash);
    expect(wire.calls).toContain(`rm ${sprite(envId)} ${dir}`);
    expect(
      [...wire.files.keys()].filter((p) => p.startsWith(`${dir}/`)),
    ).toEqual([]);
  });
/** Holds every call `matches` until `release()`, which the test's end does too. */
function holdCalls(matches: (call: string) => boolean) {
  let release = () => {};
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  wire.gate = (call) => (matches(call) ? held : undefined);
  releaseHeld = release;
  return release;
}
/** Holds every build until `release()`. */
const holdBuilds = () => holdCalls((call) => call.includes("/build.log"));
const sweepOps = () => ({
  client: new SpritesClient(spritesToken),
  log: (line: string) => logs.push(line),
  secrets: new KnownSecrets(),
  timeoutMs: 5_000,
  longTimeoutMs: 5_000,
});
type StateBody = {
  preview: {
    state: string;
    detail: string | null;
    failure: string | null;
    build: string | null;
    start: string;
    services?: { app: string; proxy: string };
  } | null;
};
const stateBody = async (agentId: string, key?: string) => {
  const res = await state(agentId, key);
  return { status: res.status, body: (await res.json()) as StateBody };
};

/** Of `calls`: the env's URL is set private, and before any of its services is deleted. */
function expectPrivateFirst(envId: string, calls: string[] = wire.calls) {
  const privateAt = calls.indexOf(`label ${sprite(envId)}`);
  const firstDelete = calls.findIndex((c) =>
    c.startsWith(`service-delete ${sprite(envId)} `),
  );
  expect(privateAt).toBeGreaterThanOrEqual(0);
  expect(firstDelete).toBeGreaterThan(privateAt);
}
/** The sprite refuses the URL going private; going public, and anything else, still works. */
const refusePrivate = () => {
  wire.updateRefused = (body) =>
    (body.url_settings as { auth?: string } | undefined)?.auth === "sprite";
};
/**
 * Records each state any preview row is written to from now on, by whichever writer, as the returned
 * function reads it: a write that lands on a row the same instant it is deleted can't be seen from its end state.
 */
function watchStateWrites() {
  db.$client.exec(`
    CREATE TABLE state_writes (n INTEGER PRIMARY KEY AUTOINCREMENT, state TEXT NOT NULL);
    CREATE TRIGGER state_written AFTER UPDATE ON previews
    BEGIN INSERT INTO state_writes (state) VALUES (NEW.state); END;
  `);
  return () =>
    (
      db.$client.prepare("SELECT state FROM state_writes ORDER BY n").all() as {
        state: string;
      }[]
    ).map((row) => row.state);
}
const appCreateOf = (envId: string) =>
  `service-create ${sprite(envId)} ${PREVIEW_APP_SERVICE}`;

test.each([
  [10, "pnpm build", "pnpm start"],
  [11, "yarn build", "yarn start"],
  [12, "bun run build", "bun run start"],
  [13, "npm run build", "npm start"],
])(
  "with lockfile status %i and no flags the commands are %s and %s",
  async (status, build, startCmd) => {
    const envId = readyEnv();
    const agentId = seedAgent(envId);
    lockfile = status;
    await started(agentId, { port: 5173 });
    expect(rowOf(agentId)).toMatchObject({ buildCmd: build, startCmd });
    // the lockfile is looked for in the agent's worktree
    expect(
      callsMatching(
        new RegExp(`/workspace/worktrees/${agentId} sh -c .*pnpm-lock.yaml`),
      ),
    ).toHaveLength(1);
    // the build ran the default build, the service the default start
    expect(buildsOn(envId)[0]).toContain(` ${build} &> `);
    expect(servicesOf(envId).get(PREVIEW_APP_SERVICE)?.args?.at(-1)).toBe(
      startCmd,
    );
  },
);

test("the lockfile check takes pnpm, then yarn, then bun, then npm, for the first it finds", async () => {
  let text = "";
  wire.exec = (argv, s) => {
    if (String(argv[2]).includes("pnpm-lock.yaml")) text = String(argv[2]);
    return modelSprite(argv, s);
  };
  // refused for want of a lockfile, which is all this reads: the script the sprite was asked to run
  await start(seedAgent(readyEnv()), { port: 5173 });
  const order = [
    "pnpm-lock.yaml",
    "yarn.lock",
    "bun.lock",
    "package-lock.json",
  ];
  expect(order.map((f) => text.indexOf(f))).toEqual(
    [...order.map((f) => text.indexOf(f))].sort((a, b) => a - b),
  );
  expect(text).toContain("bun.lockb");
});

test("flags override the defaults, and with both given no lockfile is looked for", async () => {
  const envId = readyEnv();
  const agentId = seedAgent(envId);
  lockfile = 10;
  await started(agentId, {
    build: "make site",
    start: "node dist/server.js",
    port: 5173,
  });
  expect(rowOf(agentId)).toMatchObject({
    buildCmd: "make site",
    startCmd: "node dist/server.js",
  });
  expect(buildsOn(envId)[0]).toContain(" make site &> ");
  expect(callsMatching(/pnpm-lock\.yaml/)).toEqual([]);

  // one flag given: the other comes from the lockfile
  const second = seedAgent(readyEnv());
  await started(second, { start: "node dist/server.js", port: 5173 });
  expect(rowOf(second)).toMatchObject({
    buildCmd: "pnpm build",
    startCmd: "node dist/server.js",
  });
});

test("--build=none skips the build: the state goes straight to starting, and no build runs", async () => {
  const envId = readyEnv();
  const agentId = seedAgent(envId);
  lockfile = 10;
  appUp = false;
  const { preview } = await startedBuilding(agentId, {
    build: "none",
    port: 5173,
  });
  expect(preview.state).toBe("starting");
  expect(preview.build).toBeNull();
  expect(preview.start).toBe("pnpm start");
  await reaches(agentId, "starting");
  appUp = true;
  await reaches(agentId, "ready");
  expect(buildsOn(envId)).toEqual([]);
  expect(rowOf(agentId)?.buildCmd).toBeNull();
});

test.each([
  ["neither command", { port: 5173 }, ["build", "start"]],
  ["no start", { build: "none", port: 5173 }, ["start"]],
  ["no build", { start: "node server.js", port: 5173 }, ["build"]],
])(
  "with no lockfile and %s, the start is refused, 400, naming what to send",
  async (_, body, missing) => {
    const envId = readyEnv();
    const agentId = seedAgent(envId);
    const res = await start(agentId, body);
    expect(res.status).toBe(400);
    const { error } = (await res.json()) as {
      error: { code: string; message: string };
    };
    expect(error.code).toBe("preview_commands_needed");
    expect(error.message).toContain(
      missing.map((m) => `\`${m}\``).join(" and "),
    );
    expect(error.message).toContain("--build");
    expect(error.message).toContain("--start");
    expect(error.message).toContain('"none"');
    // nothing was started, made public or stored
    expect(wire.calls.filter((c) => /^(service-|label )/.test(c))).toEqual([]);
    expect(authOf(envId)).toBeUndefined();
    expect(db.select().from(previews).all()).toEqual([]);
  },
);

test("the build runs once, as a one-off exec in the worktree with the app's env, and its secrets stay out of the request", async () => {
  const envId = readyEnv({ base: "team" });
  const agentId = seedAgent(envId);
  seedSecret(envId, "DATABASE_URL", "postgres://user:pw-9f8e7d@db.test/app");
  // held, so the env file is read while the build would be reading it
  const release = holdBuilds();
  const { preview } = await startedBuilding(agentId, {
    build: "pnpm build",
    start: "pnpm start",
    port: 3000,
  });
  const tokenHash = sha256(tokenOf(preview.link));
  const filesDir = previewDir(tokenHash);
  await vi.waitFor(() => expect(buildsOn(envId)).toHaveLength(1));

  const builds = buildsOn(envId);
  // in the worktree, in a session of its own, as a script given the preview's directory and the command, whole
  expect(builds[0]).toMatch(
    new RegExp(
      `^exec ${sprite(envId)} /workspace/worktrees/${agentId} setsid -w bash -c .* bash ${filesDir} pnpm build &> ${filesDir}/build\\.log$`,
    ),
  );
  // the env file holds the app's env, in production, and is private to its owner
  const envPath = `${filesDir}/env`;
  expect(wire.calls).toContain(`write ${sprite(envId)} ${envPath}`);
  const written = new TextDecoder().decode(wire.files.get(envPath));
  expect(written).toContain("export NODE_ENV='production'");
  expect(written).toContain("export PORT='3000'");
  expect(written).toContain("export PLUGIN_SWITCH='1'");
  expect(written).toContain(
    "export DATABASE_URL='postgres://user:pw-9f8e7d@db.test/app'",
  );
  expect(wire.modes.get(envPath)).toMatch(/600$/);
  // and removed, with the rest of the preview's files, once the build is over
  release();
  await reaches(agentId, "ready");
  await filesRemoved(envId, tokenHash);
  expect(buildsOn(envId)).toHaveLength(1);
  // an exec's argv and env reach the sprite as URL query params, which no secret rides in
  expect(wire.execUrls.join("\n")).not.toContain("pw-9f8e7d");
  expect(wire.execUrls.join("\n")).not.toContain("hunter");
  expect(logs.join("\n")).not.toContain("pw-9f8e7d");
});

test("the app's service runs only the start command, so a sprite that wakes restarts it without a build", async () => {
  const envId = readyEnv();
  const agentId = seedAgent(envId);
  await started(agentId, {
    build: "pnpm build:prod",
    start: "pnpm start:prod",
    port: 5173,
  });
  const service = servicesOf(envId).get(PREVIEW_APP_SERVICE);
  // the service is what the sprite runs again on every wake: the start command and nothing else
  expect(service?.args).toEqual([
    "-c",
    expect.stringMatching(/&& exec bash -c "\$1"$/),
    "bash",
    "pnpm start:prod",
  ]);
  expect(JSON.stringify(service)).not.toContain("build:prod");
  expect(service?.env).toMatchObject({ NODE_ENV: "production", PORT: "5173" });
  // the job is over once the preview is ready, so the one build is all there will be
  expect(buildsOn(envId)).toHaveLength(1);
});

test("the state follows the build: building, starting, ready", async () => {
  const envId = readyEnv();
  const agentId = seedAgent(envId);
  const release = holdBuilds();
  appUp = false;
  const { preview } = await startedBuilding(agentId);
  // answered at once, with the link, while the build runs
  expect(preview.state).toBe("building");
  expect(preview.link).toContain("/__sky/preview?t=");
  expect(authOf(envId)).toEqual({ auth: "public" });
  expect(servicesOf(envId).has(PREVIEW_PROXY_SERVICE)).toBe(true);
  expect(servicesOf(envId).has(PREVIEW_APP_SERVICE)).toBe(false);
  expect(await stateBody(agentId)).toMatchObject({
    status: 200,
    body: {
      preview: {
        state: "building",
        build: "pnpm build",
        start: "pnpm start --host",
      },
    },
  });

  release();
  await reaches(agentId, "starting");
  const starting = await stateBody(agentId);
  expect(starting).toMatchObject({
    status: 200,
    body: { preview: { state: "starting" } },
  });
  expect(servicesOf(envId).has(PREVIEW_APP_SERVICE)).toBe(true);

  appUp = true;
  await reaches(agentId, "ready");
  expect(await stateBody(agentId)).toMatchObject({
    status: 200,
    body: {
      preview: {
        state: "ready",
        detail: null,
        services: { app: "running", proxy: "running" },
      },
    },
  });
});

test("a build that fails leaves the preview failed, read back 200 with the redacted tail of its output, and nothing public", async () => {
  const envId = readyEnv();
  const agentId = seedAgent(envId);
  seedSecret(
    envId,
    "DATABASE_URL",
    "postgres://user:hunter2hunter2@db.test/app",
  );
  wire.exec = (argv, s) =>
    argv.at(-1) === "pnpm build"
      ? {
          exitCode: 1,
          stderr:
            "error TS2304: cannot find name\nconnecting to postgres://user:hunter2hunter2@db.test/app\n",
        }
      : modelSprite(argv, s);
  await startedBuilding(agentId);
  await reaches(agentId, "failed");

  const { status, body } = await stateBody(agentId);
  // the read succeeded; what failed is the preview, which says so itself
  expect(status).toBe(200);
  expect(body).not.toHaveProperty("error");
  expect(body.preview).toMatchObject({ state: "failed", failure: "command" });
  const detail = body.preview?.detail ?? "";
  expect(detail).toContain("the build exited 1");
  expect(detail).toContain("error TS2304: cannot find name");
  expect(detail).toContain("connecting to [redacted]");
  expect(detail).not.toContain("hunter2");
  expect(logs.join("\n")).not.toContain("hunter2");
  // the app was never started, the proxy and the public URL are gone, and so are the build's files
  expect(servicesOf(envId).size).toBe(0);
  expect(authOf(envId)).toEqual({ auth: "sprite" });
  expect(rowOf(agentId)?.failure).toBe("command");
  await filesRemoved(envId, rowOf(agentId)?.tokenHash ?? "");
});

test("an app that exits as it starts leaves the preview failed, read back 200 with its redacted output", async () => {
  const envId = readyEnv({ base: "team" });
  const agentId = seedAgent(envId);
  seedSecret(envId, "STRIPE_KEY", "stripe-value-9f8e7d");
  wire.serviceEvents = (_, service) =>
    service === PREVIEW_APP_SERVICE
      ? [
          {
            type: "stderr",
            data: "attempt 1: listen EADDRINUSE :::5173 (key stripe-value-9f8e7d)\n",
            timestamp: 1,
          },
          { type: "exit", exit_code: 1, timestamp: 2 },
        ]
      : [{ type: "complete", timestamp: 1 }];
  await startedBuilding(agentId);
  await reaches(agentId, "failed");
  const { status, body } = await stateBody(agentId);
  expect(status).toBe(200);
  expect(body.preview).toMatchObject({ state: "failed", failure: "command" });
  const detail = body.preview?.detail ?? "";
  expect(detail).toContain(PREVIEW_APP_SERVICE);
  // the port and the profile's switches are not redacted; the secret is
  expect(detail).toContain(
    "attempt 1: listen EADDRINUSE :::5173 (key [redacted])",
  );
  expect(detail).not.toContain("stripe-value-9f8e7d");
  expect(servicesOf(envId).size).toBe(0);
  expect(authOf(envId)).toEqual({ auth: "sprite" });
});

test("an app's failed output keeps a plain setting and hides a value secret", async () => {
  const envId = readyEnv();
  const agentId = seedAgent(envId);
  seedSecret(envId, "STAGE_NAME", "checkout-staging", "plain");
  seedSecret(envId, "STRIPE_KEY", "stripe-value-9f8e7d");
  wire.serviceEvents = (_, service) =>
    service === PREVIEW_APP_SERVICE
      ? [
          {
            type: "stderr",
            data: "checkout-staging refused key stripe-value-9f8e7d\n",
            timestamp: 1,
          },
          { type: "exit", exit_code: 1, timestamp: 2 },
        ]
      : [{ type: "complete", timestamp: 1 }];
  await startedBuilding(agentId);
  await reaches(agentId, "failed");
  const detail = (await stateBody(agentId)).body.preview?.detail ?? "";
  expect(detail).toContain("checkout-staging refused key [redacted]");
  expect(detail).not.toContain("stripe-value-9f8e7d");
});

test("an app that never listens fails the preview, read back 200 with the tail of its output", async () => {
  const envId = readyEnv();
  const agentId = seedAgent(envId);
  seedSecret(
    envId,
    "DATABASE_URL",
    "postgres://user:hunter2hunter2@db.test/app",
  );
  appUp = false;
  wire.serviceLogs = () => [
    "starting up\n",
    "cannot reach postgres://user:hunter2hunter2@db.test/app\n",
  ];
  await startedBuilding(agentId);
  await reaches(agentId, "failed");
  const { status, body } = await stateBody(agentId);
  expect(status).toBe(200);
  expect(body.preview).toMatchObject({ state: "failed", failure: "command" });
  const detail = body.preview?.detail ?? "";
  expect(detail).toContain("the app didn't listen on port 5173");
  expect(detail).toContain("starting up");
  expect(detail).toContain("cannot reach [redacted]");
  expect(detail).not.toContain("hunter2");
  expect(servicesOf(envId).size).toBe(0);
  expect(authOf(envId)).toEqual({ auth: "sprite" });
});

test("a build that runs past its cap is stopped, its process group signalled, and fails the preview", async () => {
  app = makeApp({ previewBuildCapMs: 1000 });
  const envId = readyEnv();
  const agentId = seedAgent(envId);
  wire.hangs = (call) => call.includes("/build.log");
  const { preview } = await startedBuilding(agentId);
  const tokenHash = sha256(tokenOf(preview.link));
  await vi.waitFor(() => expect(rowOf(agentId)?.state).toBe("failed"), {
    timeout: 5000,
  });
  const { status, body } = await stateBody(agentId);
  expect(status).toBe(200);
  expect(body.preview).toMatchObject({
    state: "failed",
    failure: "command",
    detail: "the build ran past its 1-second limit and was stopped",
  });
  // what was left running on the sprite, the whole of it, is told to stop
  expect(killsOf(envId, previewDir(tokenHash))).toHaveLength(1);
  expect(servicesOf(envId).size).toBe(0);
  expect(authOf(envId)).toEqual({ auth: "sprite" });
  await filesRemoved(envId, tokenHash);
});

test("the build is bounded at 15 minutes", async () => {
  const { BUILD_CAP_MS } = await import("./previews.js");
  expect(BUILD_CAP_MS).toBe(15 * 60_000);
});

test.each([
  [
    "the sprite can't spawn the app",
    (_: string, service: string) =>
      service === PREVIEW_APP_SERVICE
        ? [{ type: "error", data: "spawn failed", timestamp: 1 }]
        : [{ type: "complete", timestamp: 1 }],
  ],
])(
  "a preview that fails because %s is the sprite's failure, not the user's",
  async (_, events) => {
    const envId = readyEnv();
    const agentId = seedAgent(envId);
    wire.serviceEvents = events;
    await startedBuilding(agentId);
    await reaches(agentId, "failed");
    const { status, body } = await stateBody(agentId);
    expect(status).toBe(200);
    expect(body.preview).toMatchObject({ state: "failed", failure: "sprite" });
    expect(rowOf(agentId)?.failure).toBe("sprite");
    expect(servicesOf(envId).size).toBe(0);
  },
);

test("checking the app's port failing is the sprite's failure", async () => {
  const agentId = seedAgent(readyEnv());
  let checks = 0;
  wire.exec = (argv, s) => {
    const out = modelSprite(argv, s);
    // the checks before the start pass; the one that waits for the app can't be answered
    if (String(argv[2]).includes("/proc/net/tcp") && ++checks > 2) {
      return { exitCode: 2 };
    }
    return out;
  };
  appUp = false;
  await startedBuilding(agentId);
  await reaches(agentId, "failed");
  expect(await stateBody(agentId)).toMatchObject({
    status: 200,
    body: { preview: { state: "failed", failure: "sprite" } },
  });
});

test("a proxy that exits fails the start itself, 502, and nothing is left", async () => {
  const envId = readyEnv();
  const agentId = seedAgent(envId);
  wire.serviceEvents = (_, service) =>
    service === PREVIEW_PROXY_SERVICE
      ? [{ type: "exit", exit_code: 1, timestamp: 1 }]
      : [{ type: "complete", timestamp: 1 }];
  const res = await start(agentId);
  expect(res.status).toBe(502);
  expect(await res.json()).toMatchObject({ error: { code: "preview_failed" } });
  expect(servicesOf(envId).size).toBe(0);
  expect(authOf(envId)).toEqual({ auth: "sprite" });
  expect(db.select().from(previews).all()).toEqual([]);
  expect(buildsOn(envId)).toEqual([]);
});

test("a start that fails after its proxy is up sets the URL private before it deletes either service", async () => {
  const envId = readyEnv();
  const agentId = seedAgent(envId);
  wire.serviceEvents = (_, service) =>
    service === PREVIEW_PROXY_SERVICE
      ? [{ type: "exit", exit_code: 1, timestamp: 1 }]
      : [{ type: "complete", timestamp: 1 }];
  wire.calls.length = 0;
  expect((await start(agentId)).status).toBe(502);
  expectPrivateFirst(envId);
  expect(servicesOf(envId).size).toBe(0);
});

test("a sprite that refuses the service fails the start and the URL never went public", async () => {
  const envId = readyEnv();
  const agentId = seedAgent(envId);
  wire.serviceStatus = 500;
  const res = await start(agentId);
  expect(res.status).toBe(502);
  expect(await res.json()).toMatchObject({ error: { code: "preview_failed" } });
  expect(authOf(envId)).toEqual({ auth: "sprite" });
  expect(db.select().from(previews).all()).toEqual([]);
});

test("the row lives minutes while the start is under way and gets the full TTL once it is ready", async () => {
  const envId = readyEnv();
  const agentId = seedAgent(envId);
  const release = holdBuilds();
  const before = Date.now();
  const { preview } = await startedBuilding(agentId, {
    ...BODY,
    ttlSeconds: 7 * 24 * 3600,
  });
  // the answer names the TTL's end; the row holds the build's cap and five minutes
  expect(Date.parse(preview.expiresAt)).toBeGreaterThan(
    before + 6.9 * 24 * 3600_000,
  );
  const during = Date.parse(rowOf(agentId)?.expiresAt ?? "");
  expect(during).toBeGreaterThan(before);
  expect(during).toBeLessThanOrEqual(Date.now() + 20 * 60_000);
  release();
  await reaches(agentId, "ready");
  expect(rowOf(agentId)?.expiresAt).toBe(preview.expiresAt);
  expect(
    servicesOf(envId).get(PREVIEW_PROXY_SERVICE)?.env?.PREVIEW_EXPIRES_AT,
  ).toBe(preview.expiresAt);
});

test("a start that dies and can't clean up leaves a row the sweep ends within minutes, not days", async () => {
  const envId = readyEnv();
  const agentId = seedAgent(envId);
  wire.serviceEvents = (_, service) =>
    service === PREVIEW_PROXY_SERVICE
      ? [{ type: "exit", exit_code: 1, timestamp: 1 }]
      : [{ type: "complete", timestamp: 1 }];
  // the cleanup's own calls fail too
  wire.serviceDeleteStatus = 503;
  const before = Date.now();
  const res = await start(agentId, { ...BODY, ttlSeconds: 7 * 24 * 3600 });
  expect(res.status).toBe(502);
  const row = rowOf(agentId);
  expect(row).toBeDefined();
  expect(Date.parse(row?.expiresAt ?? "")).toBeLessThanOrEqual(
    Date.now() + 20 * 60_000,
  );
  expect(Date.parse(row?.expiresAt ?? "")).toBeGreaterThan(before);

  wire.serviceDeleteStatus = 204;
  const ops = sweepOps();
  const later = new Date(Date.now() + 21 * 60_000);
  expect(await sweepExpiredPreviews(db, ops, ops.log, later)).toBe(1);
  expect(db.select().from(previews).all()).toEqual([]);
  expect(servicesOf(envId).size).toBe(0);
  expect(authOf(envId)).toEqual({ auth: "sprite" });
});

test("a failed preview stays readable ten minutes, anyone may start over it, and the sweep then removes it", async () => {
  const envId = readyEnv();
  const key = await mintKey([envId]);
  const failed = seedAgent(envId);
  const mine = seedAgent(envId, { ownerKeyId: key.id });
  wire.exec = (argv, s) =>
    argv.at(-1) === "pnpm build"
      ? { exitCode: 1, stderr: "boom\n" }
      : modelSprite(argv, s);
  await startedBuilding(failed);
  await reaches(failed, "failed");
  const left = Date.parse(rowOf(failed)?.expiresAt ?? "") - Date.now();
  expect(left).toBeGreaterThan(9 * 60_000);
  expect(left).toBeLessThanOrEqual(10 * 60_000);

  // it runs nothing, so a runs key may start over it, and nobody is named as replaced
  wire.exec = modelSprite;
  const over = await started(mine, BODY, key.secret);
  expect(over.preview.replaced).toBeNull();
  expect(rowOf(mine)?.state).toBe("ready");
  expect(rowOf(failed)).toBeUndefined();

  // and one left alone is swept
  wire.exec = (argv, s) =>
    argv.at(-1) === "pnpm build"
      ? { exitCode: 1, stderr: "boom\n" }
      : modelSprite(argv, s);
  await startedBuilding(mine, BODY, key.secret);
  await reaches(mine, "failed");
  const ops = sweepOps();
  expect(
    await sweepExpiredPreviews(
      db,
      ops,
      ops.log,
      new Date(Date.now() + 11 * 60_000),
    ),
  ).toBe(1);
  expect(db.select().from(previews).all()).toEqual([]);
});

test("starting again on the same agent rebuilds and replaces the running preview", async () => {
  const envId = readyEnv();
  const agentId = seedAgent(envId);
  const one = await started(agentId);
  wire.calls.length = 0;
  const two = await started(agentId);
  // a new link, and the first one's token is gone with its row
  expect(tokenOf(two.preview.link)).not.toBe(tokenOf(one.preview.link));
  expect(rowOf(agentId)?.tokenHash).toBe(sha256(tokenOf(two.preview.link)));
  // built again: a new commit is a new build
  expect(buildsOn(envId)).toHaveLength(1);
  // the old services went before the new ones were made
  const services = wire.calls.filter((c) => c.startsWith("service-"));
  expect(services).toEqual([
    `service-delete ${sprite(envId)} ${PREVIEW_APP_SERVICE}`,
    `service-delete ${sprite(envId)} ${PREVIEW_PROXY_SERVICE}`,
    `service-create ${sprite(envId)} ${PREVIEW_PROXY_SERVICE}`,
    `service-create ${sprite(envId)} ${PREVIEW_APP_SERVICE}`,
  ]);
  expect(db.select().from(previews).all()).toHaveLength(1);
});

test("starting again while the first is still building stops its build and builds once more", async () => {
  const envId = readyEnv();
  const agentId = seedAgent(envId);
  const release = holdBuilds();
  const one = await startedBuilding(agentId);
  await vi.waitFor(() => expect(buildsOn(envId)).toHaveLength(1));
  const two = await startedBuilding(agentId);
  expect(tokenOf(two.preview.link)).not.toBe(tokenOf(one.preview.link));
  // the first build is cut and its process group told to stop, by its own files: the second's are not touched
  const first = sha256(tokenOf(one.preview.link));
  const second = sha256(tokenOf(two.preview.link));
  expect(killsOf(envId, previewDir(first))).toHaveLength(1);
  expect(killsOf(envId, previewDir(second))).toEqual([]);
  await vi.waitFor(() => expect(wire.cutExecs).toEqual([buildsOn(envId)[0]]));
  await filesRemoved(envId, first);
  expect(wire.calls).not.toContain(`rm ${sprite(envId)} ${previewDir(second)}`);
  release();
  await reaches(agentId, "ready");
  expect(rowOf(agentId)?.tokenHash).toBe(sha256(tokenOf(two.preview.link)));
  // only the second preview's app was ever created: the first's job let go of the sprite before the second began
  expect(
    callsMatching(new RegExp(`service-create .* ${PREVIEW_APP_SERVICE}$`)),
  ).toHaveLength(1);
  expect(buildsOn(envId)).toHaveLength(2);
});

test("stopping a preview that is still building stops its build, and its app is never started", async () => {
  const envId = readyEnv();
  const agentId = seedAgent(envId);
  const release = holdBuilds();
  const { preview } = await startedBuilding(agentId);
  const tokenHash = sha256(tokenOf(preview.link));
  await vi.waitFor(() => expect(buildsOn(envId)).toHaveLength(1));
  const res = await stop(agentId);
  expect(res.status).toBe(200);
  expect(await res.json()).toMatchObject({
    stopped: { agentId, state: "building" },
  });
  // the build's exec is cut, as the cap cuts it, and its whole process group is told to stop
  await vi.waitFor(() => expect(wire.cutExecs).toEqual(buildsOn(envId)));
  expect(killsOf(envId, previewDir(tokenHash))).toHaveLength(1);
  await filesRemoved(envId, tokenHash);
  release();
  // the stop answered only once the job had let go of the sprite, so the released build starts nothing
  expect(
    callsMatching(new RegExp(`service-create .* ${PREVIEW_APP_SERVICE}$`)),
  ).toEqual([]);
  expect(servicesOf(envId).size).toBe(0);
  expect(authOf(envId)).toEqual({ auth: "sprite" });
  expect(db.select().from(previews).all()).toEqual([]);
});

/** The pids of this machine's live processes whose argv is exactly `argv`, read off /proc; a zombie's is empty. */
function pidsOf(argv: string[]): number[] {
  const cmdline = `${argv.join("\0")}\0`;
  return readdirSync("/proc")
    .filter((entry) => /^\d+$/.test(entry))
    .filter((pid) => {
      try {
        return readFileSync(`/proc/${pid}/cmdline`, "utf8") === cmdline;
      } catch {
        return false;
      }
    })
    .map(Number);
}

test("stopping a build ends every process the build started, not only the wrapper that logs it", async () => {
  const envId = readyEnv();
  const agentId = seedAgent(envId);
  const release = holdBuilds();
  // a duration nothing else here sleeps, to find the build's own process by
  const duration = `300.${process.pid}`;
  await startedBuilding(agentId, { ...BODY, build: `sleep ${duration}` });
  await vi.waitFor(() => expect(buildsOn(envId)).toHaveLength(1));
  const argvOf = (href: string) => new URL(href).searchParams.getAll("cmd");
  const build = wire.execUrls.map(argvOf).find((a) => a[2] === LOGGED_EXEC);
  if (!build) throw new Error("no logged build exec");

  // what the sprite would run, run here by a real shell: the preview's files where the build looks for
  // them, then the exec's argv as the sprite was sent it
  const log = build[4] ?? "";
  const made = new Set<string>([log, `${log}.tail`]);
  for (const [path, bytes] of wire.files) {
    if (!path.startsWith("/tmp/sky-preview-")) continue;
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, bytes);
    made.add(path);
    if (dirname(path) !== "/tmp") made.add(dirname(path));
  }
  const sleeper = ["sleep", duration];
  const wrapper = spawn(build[0] ?? "", build.slice(1), {
    cwd: dir,
    stdio: "ignore",
  });
  try {
    await vi.waitFor(() => expect(pidsOf(sleeper)).toHaveLength(1), {
      timeout: 5000,
    });
    const before = wire.execUrls.length;
    expect((await stop(agentId)).status).toBe(200);
    // the execs the stop sent the sprite, other than removing files, run here as the sprite would run them
    const kills = wire.execUrls
      .slice(before)
      .map(argvOf)
      .filter((a) => a[0] !== "rm");
    expect(kills).not.toEqual([]);
    for (const [file = "", ...args] of kills) {
      execFileSync(file, args, { stdio: "ignore" });
    }
    await vi.waitFor(() => expect(pidsOf(sleeper)).toEqual([]), {
      timeout: 5000,
    });
  } finally {
    for (const pid of pidsOf(sleeper)) process.kill(pid, "SIGKILL");
    wrapper.kill("SIGKILL");
    release();
    for (const path of made) {
      if (path.startsWith("/tmp/sky-preview-")) {
        rmSync(path, { recursive: true, force: true });
      }
    }
  }
}, 20_000);

/** A build that exits 1, every other command as the sprite model answers it. */
const failingBuild = () => {
  wire.exec = (argv, s) =>
    argv.at(-1) === "pnpm build"
      ? { exitCode: 1, stderr: "boom\n" }
      : modelSprite(argv, s);
};

test("a job that fails sets the URL private before it deletes either service", async () => {
  const envId = readyEnv();
  const agentId = seedAgent(envId);
  failingBuild();
  const release = holdBuilds();
  await startedBuilding(agentId);
  // the start is over: its proxy is up and its URL public; what follows is the job's own teardown
  const afterStart = wire.calls.length;
  release();
  await reaches(agentId, "failed");
  expectPrivateFirst(envId, wire.calls.slice(afterStart));
  expect(authOf(envId)).toEqual({ auth: "sprite" });
});

test("a job that fails with the URL unable to go private deletes nothing, is read as failed, and is finished by the sweep", async () => {
  const envId = readyEnv();
  const agentId = seedAgent(envId);
  failingBuild();
  const release = holdBuilds();
  await startedBuilding(agentId);
  const tokenHash = rowOf(agentId)?.tokenHash ?? "";
  refusePrivate();
  release();
  await reaches(agentId, "failed");
  expect(rowOf(agentId)).toMatchObject({ failure: "command" });
  expect(logs.join("\n")).toContain(
    `taking down the failed preview of ${agentId} failed`,
  );
  // the teardown stopped at the URL: the public proxy and its link are still there for the sweep
  expect(callsMatching(/^service-delete /)).toEqual([]);
  expect(callsMatching(/kill -TERM/)).toEqual([]);
  expect(callsMatching(/^rm /)).toEqual([]);
  expect(authOf(envId)).toEqual({ auth: "public" });
  expect(servicesOf(envId).has(PREVIEW_PROXY_SERVICE)).toBe(true);

  wire.updateRefused = () => false;
  const ops = sweepOps();
  const later = new Date(Date.now() + 11 * 60_000);
  expect(await sweepExpiredPreviews(db, ops, ops.log, later)).toBe(1);
  expect(authOf(envId)).toEqual({ auth: "sprite" });
  expect(servicesOf(envId).size).toBe(0);
  expect(db.select().from(previews).all()).toEqual([]);
  await filesRemoved(envId, tokenHash);
});

test("the sweep of an expired preview still building stops its job, sets the URL private first and leaves nothing started", async () => {
  const envId = readyEnv();
  const agentId = seedAgent(envId);
  const release = holdBuilds();
  const writes = watchStateWrites();
  const { preview } = await startedBuilding(agentId);
  const tokenHash = sha256(tokenOf(preview.link));
  await vi.waitFor(() => expect(buildsOn(envId)).toHaveLength(1));
  const before = wire.calls.length;

  // past the row's own expiry, the build's cap and a grace, not the TTL
  const ops = sweepOps();
  const later = new Date(Date.now() + 21 * 60_000);
  expect(await sweepExpiredPreviews(db, ops, ops.log, later)).toBe(1);
  expectPrivateFirst(envId, wire.calls.slice(before));
  await vi.waitFor(() => expect(wire.cutExecs).toEqual(buildsOn(envId)));
  expect(killsOf(envId, previewDir(tokenHash))).toHaveLength(1);
  await filesRemoved(envId, tokenHash);

  release();
  // the sweep went on only once the job had let go of the sprite: the released build starts and writes nothing
  expect(wire.calls).not.toContain(appCreateOf(envId));
  expect(writes()).toEqual([]);
  expect(servicesOf(envId).size).toBe(0);
  expect(authOf(envId)).toEqual({ auth: "sprite" });
  expect(db.select().from(previews).all()).toEqual([]);
});

test("stopping while the app's service is being created: the job writes nothing more and the service it made is torn down", async () => {
  // the app never listens, so a job that outlives its stop could only end by writing `failed` or timing out
  app = makeApp({ previewReadyTimeoutMs: 30_000 });
  const envId = readyEnv();
  const agentId = seedAgent(envId);
  appUp = false;
  const release = holdCalls((call) => call === appCreateOf(envId));
  const writes = watchStateWrites();
  try {
    await startedBuilding(agentId, { ...BODY, build: "none" });
    await vi.waitFor(() => expect(wire.calls).toContain(appCreateOf(envId)));
    const stopping = stop(agentId);
    release();
    const res = await stopping;
    expect(res.status).toBe(200);
    // `starting` is the job's own write before the create; neither `ready` nor `failed` follows the stop
    expect(writes()).toEqual(["starting"]);
    expect(servicesOf(envId).size).toBe(0);
    expect(authOf(envId)).toEqual({ auth: "sprite" });
    expect(db.select().from(previews).all()).toEqual([]);
  } finally {
    // a job left polling by a failed assertion ends here instead of outliving the test
    appUp = true;
  }
});

test("stopping while the app's port is polled: the job writes neither ready nor failed and no service is left", async () => {
  app = makeApp({ previewReadyTimeoutMs: 30_000 });
  const envId = readyEnv();
  const agentId = seedAgent(envId);
  appUp = false;
  const writes = watchStateWrites();
  try {
    await startedBuilding(agentId, { ...BODY, build: "none" });
    await vi.waitFor(() => expect(wire.calls).toContain(appCreateOf(envId)));
    // polling is live: port checks keep coming after the app's service exists, and it is still `starting`
    const polls = () =>
      wire.calls
        .slice(wire.calls.indexOf(appCreateOf(envId)) + 1)
        .filter((c) => c.includes("/proc/net/tcp")).length;
    await vi.waitFor(() => expect(polls()).toBeGreaterThan(1));
    expect(rowOf(agentId)?.state).toBe("starting");

    const res = await stop(agentId);
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({
      stopped: { agentId, state: "starting" },
    });
    expect(writes()).toEqual(["starting"]);
    expect(servicesOf(envId).size).toBe(0);
    expect(authOf(envId)).toEqual({ auth: "sprite" });
    expect(db.select().from(previews).all()).toEqual([]);
  } finally {
    appUp = true;
  }
});

test("previews a restart interrupted are failed at boot and taken down by the sweep", async () => {
  const envId = readyEnv();
  const agentId = seedAgent(envId);
  db.insert(previews)
    .values({
      envId,
      agentId,
      port: 5173,
      buildCmd: "pnpm build",
      startCmd: "pnpm start",
      state: "building",
      tokenHash: sha256("t"),
      expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
    })
    .run();
  // the env file the interrupted build was given, which no `finally` of the dead process will remove
  wire.files.set(
    `${previewDir(sha256("t"))}/env`,
    new TextEncoder().encode("export DATABASE_URL='postgres://x'\n"),
  );
  const ready = seedAgent(readyEnv());
  expect(failInterruptedPreviews(db, new Date())).toBe(1);
  expect(rowOf(agentId)).toMatchObject({ state: "failed", failure: "sprite" });
  expect(rowOf(agentId)?.detail).toContain("interrupted");
  expect(rowOf(ready)).toBeUndefined();
  const ops = sweepOps();
  wire.calls.length = 0;
  expect(
    await sweepExpiredPreviews(db, ops, ops.log, new Date(Date.now() + 1000)),
  ).toBe(1);
  // the dead process may have left the URL public: it goes private before any service is touched
  expectPrivateFirst(envId);
  expect(db.select().from(previews).all()).toEqual([]);
  expect(authOf(envId)).toEqual({ auth: "sprite" });
  await filesRemoved(envId, sha256("t"));
});

test("state reports the preview's commands, state and the two services' status", async () => {
  const envId = readyEnv();
  const agentId = seedAgent(envId);
  const { preview } = await started(agentId);
  const res = await state(agentId);
  expect(res.status).toBe(200);
  expect(await res.json()).toEqual({
    preview: {
      agentId,
      envId,
      port: 5173,
      build: "pnpm build",
      start: "pnpm start --host",
      state: "ready",
      detail: null,
      failure: null,
      startedAt: expect.any(String),
      expiresAt: preview.expiresAt,
      services: { app: "running", proxy: "running" },
    },
  });
});

test("a follow-up run on the agent leaves its preview running", async () => {
  const envId = readyEnv();
  const agentId = seedAgent(envId);
  db.insert(runs)
    .values({ id: "run_first" as RunId, agentId, status: "finished" })
    .run();
  const one = await started(agentId);
  wire.calls.length = 0;
  const res = await app.request(`/v1/agents/${agentId}/runs`, {
    method: "POST",
    headers: headers(),
    body: JSON.stringify({ prompt: "tweak the header" }),
  });
  expect(res.status).toBe(202);
  // the follow-up has reached the sprite and opened its session: whatever it was going to do to the preview, it has done
  await vi.waitFor(() =>
    expect(
      wire.calls.filter((c) => c.startsWith(`session ${sprite(envId)} `)),
    ).toHaveLength(1),
  );
  // no service was touched and the URL was not made private; the follow-up's edits reach the running
  // app service through the worktree they share
  expect(wire.calls.filter((c) => /^(service-|label )/.test(c))).toEqual([]);
  expect(servicesOf(envId).size).toBe(2);
  expect(authOf(envId)).toEqual({ auth: "public" });
  expect(servicesOf(envId).get(PREVIEW_APP_SERVICE)?.dir).toBe(
    `/workspace/worktrees/${agentId}`,
  );
  expect(db.select().from(previews).get()?.tokenHash).toBe(
    sha256(tokenOf(one.preview.link)),
  );
});

// Sprites 2. The service bodies are what Sky sends, checked whole; what the stub answers (the PUT's `sprite`
// event, a service's `runtime`, `log` lines) follows the beta-2026-12-01 spec, not a recorded live answer.
// Each start waits out the 2 s watch on both services, so these tests run longer than the rest.
const V2_TEST_MS = 20_000;

/** A ready Sprites 2 environment, served by an app that holds the beta key; its sprite takes no other key. */
function readyV2Env(overrides: Partial<Parameters<typeof createApp>[0]> = {}) {
  app = makeApp({
    config: { ...config, spritesTokenBeta: spritesBetaToken },
    spritesBeta: new SpritesClient(spritesBetaToken),
    ...overrides,
  });
  const envId = `env_${Math.random().toString(36).slice(2)}` as EnvironmentId;
  const name = spriteNameIn("v2", envId);
  db.insert(environments)
    .values({
      id: envId,
      name: envId,
      repo: "acme/web",
      setup: "",
      status: "ready",
      spriteName: name,
      checkpointId: "v1",
      sprites: "v2",
      memoryGb: 16,
      cpus: 8,
    })
    .run();
  wire.sprites.add(name);
  return { envId, name };
}
const v2ServicesOf = (name: string) =>
  wire.services.get(name) ?? new Map<string, ServiceRecord>();

test(
  "on Sprites 2 the proxy and the app go out as v2 definitions, and the sprite's URL is made public",
  async () => {
    const { envId, name: sprite2 } = readyV2Env();
    const agentId = seedAgent(envId);
    const { preview } = await started(agentId, {
      build: "none",
      start: "pnpm dev --host",
      port: 5173,
    });

    const services = v2ServicesOf(sprite2);
    expect(services.get(PREVIEW_PROXY_SERVICE)).toEqual({
      process: {
        argv: [
          "bash",
          "-c",
          expect.stringMatching(
            new RegExp(`&& exec node ${RUNNER} preview-proxy$`),
          ),
        ],
        env: {
          PREVIEW_TOKEN_HASH: sha256(tokenOf(preview.link)),
          PREVIEW_UPSTREAM_PORT: "5173",
          PREVIEW_EXPIRES_AT: preview.expiresAt,
          PREVIEW_LISTEN_PORT: "8080",
        },
      },
    });
    expect(services.get(PREVIEW_APP_SERVICE)).toEqual({
      process: {
        argv: [
          "bash",
          "-c",
          expect.stringMatching(/&& exec bash -c "\$1"$/),
          "bash",
          "pnpm dev --host",
        ],
        cwd: `/workspace/worktrees/${agentId}`,
        env: expect.objectContaining({ PORT: "5173", NODE_ENV: "production" }),
      },
      needs: [PREVIEW_PROXY_SERVICE],
    });

    // each create is followed by a read of the service once the watch is over; the proxy goes first
    expect(wire.calls.filter((c) => /^service-(create|get) /.test(c))).toEqual([
      `service-create ${sprite2} ${PREVIEW_PROXY_SERVICE}`,
      `service-get ${sprite2} ${PREVIEW_PROXY_SERVICE}`,
      `service-create ${sprite2} ${PREVIEW_APP_SERVICE}`,
      `service-get ${sprite2} ${PREVIEW_APP_SERVICE}`,
    ]);
    // the read waits out the 2 s watch after its create was answered, for each service
    const at = (call: string) =>
      wire.serviceTimes.find((t) => t.call === call)?.at ?? Number.NaN;
    for (const service of [PREVIEW_PROXY_SERVICE, PREVIEW_APP_SERVICE]) {
      const gap =
        at(`service-get ${sprite2} ${service}`) -
        at(`service-create ${sprite2} ${service}`);
      expect(gap).toBeGreaterThanOrEqual(1_950);
    }
    expect(wire.updates.get(sprite2)).toEqual({
      url_settings: { auth: "public" },
    });
    expect(preview.link).toMatch(
      new RegExp(
        `^${spriteUrlOf(sprite2)}/__sky/preview\\?t=[A-Za-z0-9_-]{43}$`,
      ),
    );
  },
  V2_TEST_MS,
);

test(
  "on Sprites 2 an app that stops within the watch fails the preview with its own redacted output",
  async () => {
    const { envId, name } = readyV2Env();
    const agentId = seedAgent(envId);
    seedSecret(envId, "STRIPE_KEY", "stripe-value-9f8e7d");
    wire.serviceRuntime = (_, service) =>
      service === PREVIEW_APP_SERVICE
        ? { running: false, error: "exited with status 1" }
        : { running: true };
    wire.serviceLogs = (_, service) =>
      service === PREVIEW_APP_SERVICE
        ? ["listen EADDRINUSE :::5173 (key stripe-value-9f8e7d)\n"]
        : [];
    await startedBuilding(agentId, {
      build: "none",
      start: "pnpm start",
      port: 5173,
    });
    await reaches(agentId, "failed");
    const { body } = await stateBody(agentId);
    expect(body.preview).toMatchObject({ state: "failed", failure: "command" });
    expect(body.preview?.detail).toBe(
      `${PREVIEW_APP_SERVICE} was stopped within 2s of starting (exited with status 1): listen EADDRINUSE :::5173 (key [redacted])`,
    );
    expect(wire.calls).toContain(`service-logs ${name} ${PREVIEW_APP_SERVICE}`);
    expect(v2ServicesOf(name).size).toBe(0);
    expect(wire.stored.get(name)?.url_settings).toEqual({ auth: "sprite" });
  },
  V2_TEST_MS,
);

test(
  "on Sprites 2 a proxy that stops within the watch fails the start, 502, and the URL never goes public",
  async () => {
    const { envId, name } = readyV2Env();
    const agentId = seedAgent(envId);
    seedSecret(envId, "STRIPE_KEY", "stripe-value-9f8e7d");
    wire.serviceRuntime = (_, service) =>
      service === PREVIEW_PROXY_SERVICE
        ? { running: false, error: "exited with status 1" }
        : { running: true };
    wire.serviceLogs = (_, service) =>
      service === PREVIEW_PROXY_SERVICE
        ? ["proxy start\n", "proxy refused key stripe-value-9f8e7d\n"]
        : [];
    const res = await start(agentId);
    expect(res.status).toBe(502);
    expect(await res.json()).toMatchObject({
      error: {
        code: "preview_failed",
        message: `${PREVIEW_PROXY_SERVICE} was stopped within 2s of starting (exited with status 1): proxy start\nproxy refused key [redacted]`,
      },
    });
    // the proxy's own log is read, never the app's, which was never created
    expect(wire.calls).toContain(
      `service-logs ${name} ${PREVIEW_PROXY_SERVICE}`,
    );
    expect(wire.calls).not.toContain(
      `service-create ${name} ${PREVIEW_APP_SERVICE}`,
    );
    expect(v2ServicesOf(name).size).toBe(0);
    expect(wire.updates.get(name)).toEqual({
      url_settings: { auth: "sprite" },
    });
    expect(db.select().from(previews).all()).toEqual([]);
  },
  V2_TEST_MS,
);

test(
  "on Sprites 2 stopping sets the URL private before it deletes the app, then the proxy",
  async () => {
    const { envId, name } = readyV2Env();
    const agentId = seedAgent(envId);
    await started(agentId, { build: "none", start: "pnpm start", port: 5173 });
    expect(wire.stored.get(name)?.url_settings).toEqual({ auth: "public" });
    expect(await (await state(agentId)).json()).toMatchObject({
      preview: { services: { app: "running", proxy: "running" } },
    });
    wire.calls.length = 0;
    expect((await stop(agentId)).status).toBe(200);
    expect(
      wire.calls.filter(
        (c) => c === `label ${name}` || c.startsWith("service-delete "),
      ),
    ).toEqual([
      `label ${name}`,
      `service-delete ${name} ${PREVIEW_APP_SERVICE}`,
      `service-delete ${name} ${PREVIEW_PROXY_SERVICE}`,
    ]);
    expect(wire.updates.get(name)).toEqual({
      url_settings: { auth: "sprite" },
    });
    expect(wire.stored.get(name)?.url_settings).toEqual({ auth: "sprite" });
    expect(v2ServicesOf(name).size).toBe(0);
    expect(db.select().from(previews).all()).toEqual([]);
  },
  V2_TEST_MS,
);

/** Answers `GET` on the app service's own path, or its log, with `status`, ahead of the stub. */
const appServiceAnswers = (status: number, logs = false) =>
  server.use(
    http.get(
      `https://api.sprites.dev/v1/sprites/:name/services/${PREVIEW_APP_SERVICE}${logs ? "/logs" : ""}`,
      () => HttpResponse.json({ error: { code: "x" } }, { status }),
    ),
  );

test.each([
  ["a v1 build that fails", "v1", "build"],
  ["a v1 app that exits in the watch", "v1", "watch"],
  ["a v1 app that never listens", "v1", "port"],
  ["a v2 build that fails", "v2", "build"],
  ["a v2 app that stops in the watch", "v2", "watch"],
  ["a v2 app that never listens", "v2", "port"],
] as const)(
  "%s: a secret the output's 1500-character tail would split is redacted whole",
  async (_, version, path) => {
    const { envId } = version === "v2" ? readyV2Env() : { envId: readyEnv() };
    const agentId = seedAgent(envId);
    const secret = "stripe-value-9f8e7d6c5b4a39281706f5e4d3c2b1a0";
    seedSecret(envId, "STRIPE_KEY", secret);
    const pad = "a".repeat(100);
    const output = `${pad}${secret}${"b".repeat(1480)}`;
    // what a raw 1500-character cut would leave of the secret: it starts inside it
    const rawCut = output.length - 1500;
    expect(rawCut).toBeGreaterThan(pad.length);
    expect(rawCut).toBeLessThan(pad.length + secret.length);
    const fragment = secret.slice(rawCut - pad.length);
    if (path === "build") {
      wire.exec = (argv, s) =>
        argv.at(-1) === "pnpm build"
          ? { exitCode: 1, stderr: output }
          : modelSprite(argv, s);
    } else if (path === "port") {
      appUp = false;
      wire.serviceLogs = () => [output];
    } else if (version === "v1") {
      wire.serviceEvents = (_, service) =>
        service === PREVIEW_APP_SERVICE
          ? [
              { type: "stderr", data: output, timestamp: 1 },
              { type: "exit", exit_code: 1, timestamp: 2 },
            ]
          : [{ type: "complete", timestamp: 1 }];
    } else {
      wire.serviceRuntime = (_, service) =>
        service === PREVIEW_APP_SERVICE
          ? { running: false }
          : { running: true };
      wire.serviceLogs = () => [output];
    }
    await startedBuilding(agentId, {
      build: path === "build" ? "pnpm build" : "none",
      start: "pnpm start",
      port: 5173,
    });
    await reaches(agentId, "failed");
    const detail = rowOf(agentId)?.detail ?? "";
    expect(rowOf(agentId)?.failure).toBe("command");
    expect(detail).toContain(
      {
        build: "the build exited 1",
        port: "the app didn't listen on port 5173",
        watch: PREVIEW_APP_SERVICE,
      }[path],
    );
    expect(detail).not.toContain(fragment);
    expect(detail).toContain(`${"a".repeat(10)}[redacted]${"b".repeat(1480)}`);
  },
  V2_TEST_MS,
);

test.each([
  ["v1", "ASCII", "f"],
  ["v2", "ASCII", "f"],
  // 2 bytes a character: the bytes the sprite keeps are fewer characters than the window, so only the cut
  // flag execLogged reports says the log was cut
  ["v1", "two-byte", "é"],
] as const)(
  "a %s build log of %s output longer than its tail arrives cut on the sprite, and a key that cut splits stays out of the detail",
  async (version, _, fill) => {
    const { envId } = version === "v2" ? readyV2Env() : { envId: readyEnv() };
    const agentId = seedAgent(envId);
    // a PEM-sized key, its body a run no other text here contains
    const key = `-----BEGIN PRIVATE KEY-----${"MIIJQgIBADANBgkqhkiG9w0BAQEFAASC".repeat(101)}-----END PRIVATE KEY-----`;
    seedSecret(envId, "DEPLOY_KEY", key);
    const last = "\nnpm ERR! build failed";
    // the bytes the sprite keeps (1,500 + 8,192, and one more that says the log was cut) start a quarter of
    // the way into one copy of the key; two whole copies follow it, the second crossing the margin's end,
    // then a last line
    const kept = 1_500 + 8_192 + 1;
    const split = Math.floor(key.length / 4);
    const copies = `\n${key}\n${key}`;
    const rest = kept - (key.length - split) - copies.length - last.length;
    const width = Buffer.byteLength(fill);
    const filler = `${fill.repeat(Math.floor(rest / width))}${"f".repeat(rest % width)}`;
    const output = `${"p".repeat(100)}${key}${filler}${copies}${last}`;
    const tail = Buffer.from(output).subarray(-kept).toString();
    expect(tail.startsWith(key.slice(split))).toBe(true);
    // the margin's end, in the window the tail is redacted in, falls inside the second whole copy
    const window = tail.slice(-(1_500 + 8_192));
    const second = window.lastIndexOf(key);
    expect(second).toBeLessThan(8_192);
    expect(second + key.length).toBeGreaterThan(8_192);
    wire.exec = (argv, s) =>
      argv.at(-1) === "pnpm build"
        ? { exitCode: 1, stderr: output }
        : modelSprite(argv, s);
    await startedBuilding(agentId);
    await reaches(agentId, "failed");
    expect(rowOf(agentId)).toMatchObject({
      failure: "command",
      detail: `the build exited 1: [redacted]${last}`,
    });
    expect(logs.join("\n")).not.toContain("MIIJQgIBADAN");
  },
  V2_TEST_MS,
);

test.each([
  // 12,000 bytes of a three-byte character: the 9,693 bytes kept are 3,231 characters, and the margin's
  // 8,192 bytes are 2,731 of them (the character that holds the 8,192nd included), leaving 500
  ["v1", "a three-byte character", "日".repeat(4_000), "日".repeat(500)],
  ["v2", "a three-byte character", "日".repeat(4_000), "日".repeat(500)],
  // 12,000 bytes of a two-byte character: the cut lands on the second byte of one, which is dropped, so
  // the 9,692 bytes left are 4,846 characters, and the margin's 8,192 bytes are 4,096 of them, leaving 750
  [
    "v1",
    "a two-byte character cut through",
    "é".repeat(6_000),
    "é".repeat(750),
  ],
  // the 9,693 bytes kept start on the second byte of a 日, whose two continuation bytes are dropped; then
  // `ab`, 3,229 日 and `!!`. The margin's 8,192 bytes end after `ab` and 2,730 日, leaving 499 日 and `!!`.
  // `ab` puts the margin's end where a miscount of the dropped bytes would move it by a character
  [
    "v1",
    "a three-byte character cut through",
    `${"x".repeat(100)}日ab${"日".repeat(3_229)}!!`,
    `${"日".repeat(499)}!!`,
  ],
  [
    "v2",
    "a three-byte character cut through",
    `${"x".repeat(100)}日ab${"日".repeat(3_229)}!!`,
    `${"日".repeat(499)}!!`,
  ],
  // the kept bytes start on the second byte of a 😀 (U+1F600, two UTF-16 units), whose three continuation
  // bytes are dropped; then `ab`, 2,421 😀 and `!!!!`. The margin's 8,192 bytes end after `ab` and 2,048 😀,
  // leaving 373 😀 and `!!!!`
  [
    "v1",
    "a four-byte character cut through",
    `${"x".repeat(100)}😀ab${"😀".repeat(2_421)}!!!!`,
    `${"😀".repeat(373)}!!!!`,
  ],
  [
    "v2",
    "a four-byte character cut through",
    `${"x".repeat(100)}😀ab${"😀".repeat(2_421)}!!!!`,
    `${"😀".repeat(373)}!!!!`,
  ],
] as const)(
  "a %s build log of %s, cut on the sprite, shows what follows its margin in bytes",
  async (version, _, output, shown) => {
    const { envId } = version === "v2" ? readyV2Env() : { envId: readyEnv() };
    const agentId = seedAgent(envId);
    wire.exec = (argv, s) =>
      argv.at(-1) === "pnpm build"
        ? { exitCode: 1, stderr: output }
        : modelSprite(argv, s);
    await startedBuilding(agentId);
    await reaches(agentId, "failed");
    expect(rowOf(agentId)?.detail).toBe(`the build exited 1: ${shown}`);
  },
  V2_TEST_MS,
);

test("a build log shorter than its tail keeps all of its output, redacted", async () => {
  const envId = readyEnv();
  const agentId = seedAgent(envId);
  const secret = "q7Zr2mK9vX-preview-secret-value";
  seedSecret(envId, "API_SECRET", secret);
  wire.exec = (argv, s) =>
    argv.at(-1) === "pnpm build"
      ? { exitCode: 1, stderr: `compiling\n${secret} rejected\n` }
      : modelSprite(argv, s);
  await startedBuilding(agentId);
  await reaches(agentId, "failed");
  expect(rowOf(agentId)?.detail).toBe(
    "the build exited 1: compiling\n[redacted] rejected",
  );
});

/** A 52-line PEM key, as a 4096-bit key prints, one log line each, and the key as one value. */
function pemLines() {
  const lines = [
    "-----BEGIN PRIVATE KEY-----",
    ...Array.from({ length: 50 }, (_, i) =>
      `L${String(i).padStart(2, "0")}${"Qx7Kp".repeat(13)}`.slice(0, 64),
    ),
    "-----END PRIVATE KEY-----",
  ];
  return { lines, key: lines.join("\n") };
}

test.each([
  // 150 lines, the key's 52, then 18: the 200 lines read hold the whole key, which a 40-line read would
  // split, showing the key's last 22 lines raw
  [
    "whole in the read",
    150,
    false,
    18,
    (ok: string[]) => `[redacted]\n${ok.join("\n")}`,
  ],
  // the key's 52 lines, then 155: the read's 200 entries start 7 lines into the key, and the entry margin
  // (160 entries) keeps the key's 45 lines left in the read out; a margin of 40 would show 5
  [
    "split by the read",
    0,
    false,
    155,
    (ok: string[]) => ok.slice(-40).join("\n"),
  ],
  // the key's 52 lines, a `started` entry, then 157: the sprite counts the entry as one of the 200 it was
  // asked for, so the read holds the key's last 42 lines, the entry, and 157 lines of output. Sky counts
  // the entry too: the read is cut, and its margin's 160 entries leave the last 40 to show
  [
    "split by a read that counts a started entry",
    0,
    true,
    157,
    (ok: string[]) => ok.slice(-40).join("\n"),
  ],
] as const)(
  "a Sprites 1 app that never listens, its log holding a multi-line key %s, shows none of the key",
  async (_, before, started, after, shown) => {
    const envId = readyEnv();
    const agentId = seedAgent(envId);
    const { lines, key } = pemLines();
    seedSecret(envId, "DEPLOY_KEY", key);
    appUp = false;
    const ok = Array.from({ length: after }, (_, i) => `ok ${i}`);
    wire.serviceLogs = () => [
      ...[
        ...Array.from({ length: before }, (_, i) => `line ${i}`),
        ...lines,
      ].map((line) => `${line}\n`),
      ...(started
        ? [{ type: "started", timestamp: 1 } as ServiceLogEntry]
        : []),
      ...ok.map((line) => `${line}\n`),
    ];
    await startedBuilding(agentId, {
      build: "none",
      start: "pnpm start",
      port: 5173,
    });
    await reaches(agentId, "failed");
    expect(rowOf(agentId)?.detail).toBe(
      `the app didn't listen on port 5173 within 0.4s of starting: ${shown(ok)}`,
    );
  },
);

/** Waits for a Sprites 1 preview whose app never listens, and returns what its detail shows of the log. */
async function v1PortWaitShows(
  entries: (string | ServiceLogEntry)[],
  key?: string,
) {
  const envId = readyEnv();
  const agentId = seedAgent(envId);
  if (key) seedSecret(envId, "DEPLOY_KEY", key);
  appUp = false;
  wire.serviceLogs = () => entries;
  await startedBuilding(agentId, {
    build: "none",
    start: "pnpm start",
    port: 5173,
  });
  await reaches(agentId, "failed");
  const detail = rowOf(agentId)?.detail ?? "";
  const prefix = "the app didn't listen on port 5173 within 0.4s of starting: ";
  expect(detail.startsWith(prefix)).toBe(true);
  return detail.slice(prefix.length);
}

test.each([
  // a read the sprite answered with fewer entries than Sky asked for was not cut: all of it shows
  ["well short of the 200 asked for", 6, false],
  ["just past the 160-entry margin", 161, false],
  ["one short of the 200 asked for", 199, false],
  // a read that holds all 200 may have been cut, so its first 160 entries are its margin
  ["of exactly the 200 asked for", 200, true],
  ["longer than the 200 asked for", 230, true],
] as const)(
  "a Sprites 1 log %s, %i entries, is taken as cut: %s",
  async (_, count, cut) => {
    const lines = Array.from({ length: count }, (_, i) => `l${i}`);
    const shown = await v1PortWaitShows(lines.map((line) => `${line}\n`));
    expect(shown).toBe((cut ? lines.slice(-40) : lines).join("\n"));
  },
);

/** A 5-line EC key, as `openssl ec` prints it, one log line each, and the key as one value. */
function ecKeyLines() {
  const lines = [
    "-----BEGIN EC PRIVATE KEY-----",
    "MHcCAQEEIBqE7rZ0kT3x5vYwQm2cJ8fHn4pLsA1uX9oVdRtKgWbNoAoGCCqGSM49",
    "AwEHoUQDQgAE5d3Kq0vY8sP1mZx7RbT2nLwJ4hFcA9eU6iOgK3yVtQpXsMzD1fHb",
    "N8rW2uE7lYkJ5aG0cT4vS6xPqZ3mB9nR1dKoLiUwAhFeVjCsDtXyMgQ==",
    "-----END EC PRIVATE KEY-----",
  ];
  return { lines, key: lines.join("\n") };
}

test("a Sprites 1 crash loop, its started and exit entries in the read, shows none of a key the read's cut split", async () => {
  // 14 lines, then 28 crashes, each a started entry, the key printed, an error and an exit entry, then 4
  // lines: the read's 200 entries start on the key's fourth line, and only 151 of them are lines of output
  const { lines, key } = ecKeyLines();
  const crash: (string | ServiceLogEntry)[] = [
    { type: "started", timestamp: 1 },
    ...lines.map((line) => `${line}\n`),
    "Error: boom\n",
    { type: "exit", exit_code: 1, timestamp: 2 },
  ];
  const retries = Array.from({ length: 4 }, (_, i) => `retry ${i}`);
  const shown = await v1PortWaitShows(
    [
      ...Array.from({ length: 14 }, (_, i) => `boot ${i}\n`),
      ...Array.from({ length: 28 }, () => crash).flat(),
      ...retries.map((line) => `${line}\n`),
    ],
    key,
  );
  // the margin's 160 entries end inside the 24th crash's key, which shows as one [redacted]
  expect(shown).toBe(
    `${"[redacted]\nError: boom\n".repeat(5)}${retries.join("\n")}`,
  );
});

test("a Sprites 1 progress bar, its writes ending in no newline, shows none of a key the read's cut split", async () => {
  // the key's 5 lines, then 198 dots written one at a time: the read's 200 entries start on the key's
  // fourth line, and the dots are one line of output
  const { lines, key } = ecKeyLines();
  const shown = await v1PortWaitShows(
    [
      ...lines.map((line) => `${line}\n`),
      ...Array.from({ length: 198 }, () => "."),
    ],
    key,
  );
  expect(shown).toBe(".".repeat(40));
});

/** `count` log lines, alternating between `stdout` and `stderr`, the first on `stdout`. */
const interleaved = (count: number) =>
  Array.from({ length: count }, (_, i) =>
    i % 2 === 0
      ? { line: `out ${i}`, entry: `out ${i}\n` as string | ServiceLogEntry }
      : {
          line: `err ${i}`,
          entry: { type: "stderr", data: `err ${i}\n` } as ServiceLogEntry,
        },
  );

// the secret the Sprites 2 reads below plant, whole or in part
const V2_SECRET = "q7Zr2mK9vX-preview-secret-value";
const v2LogEvent = (data: string, pad = 0) =>
  JSON.stringify({
    type: "log",
    data,
    ...(pad ? { pad: "p".repeat(pad) } : {}),
  });

/**
 * A Sprites 2 preview whose app stops in the watch or never listens, its log route answering `reply`, and the
 * failed start's detail split into what it says happened and what it shows of the log (`null` for nothing).
 */
async function v2FailureShows(path: "watch" | "port", reply: string) {
  const { envId } = readyV2Env();
  const agentId = seedAgent(envId);
  seedSecret(envId, "DEPLOY_KEY", pemLines().key);
  seedSecret(envId, "API_SECRET", V2_SECRET);
  server.use(
    http.get(
      `https://api.sprites.dev/v1/sprites/:name/services/${PREVIEW_APP_SERVICE}/logs`,
      () => new HttpResponse(reply),
    ),
  );
  if (path === "port") appUp = false;
  else {
    wire.serviceRuntime = (_, service) =>
      service === PREVIEW_APP_SERVICE ? { running: false } : { running: true };
  }
  await startedBuilding(agentId, {
    build: "none",
    start: "pnpm start",
    port: 5173,
  });
  await reaches(agentId, "failed");
  const detail = rowOf(agentId)?.detail ?? "";
  const how =
    path === "port"
      ? "the app didn't listen on port 5173 within 0.4s of starting"
      : `${PREVIEW_APP_SERVICE} was stopped within 2s of starting`;
  expect(detail.startsWith(how)).toBe(true);
  const body = JSON.stringify(await (await state(agentId)).json());
  return {
    shown: detail === how ? null : detail.slice(`${how}: `.length),
    everywhere: [detail, body, logs.join("\n")].join("\n"),
  };
}

test.each(["watch", "port"] as const)(
  "a Sprites 2 %s read capped through a multi-line key shows none of it: the read's character margin holds it",
  async (path) => {
    const { lines } = pemLines();
    // each event carries 5,000 characters of JSON beside its line, so the read's last 1 MiB holds about 200
    // events: it starts inside the key, and the lines it keeps sit inside its first 8,192 characters
    const ok = Array.from({ length: 200 }, (_, i) => `ok ${i}`);
    const reply = [...lines, ...ok]
      .map((line) => v2LogEvent(line, 5_000))
      .join("\n");
    // the cut lands inside the key's events: past the first, before the last
    const cutAt = reply.length - 1_048_576;
    expect(cutAt).toBeGreaterThan(
      reply.indexOf(v2LogEvent(lines[1] ?? "", 5_000)),
    );
    expect(cutAt).toBeLessThan(
      reply.indexOf(v2LogEvent(lines.at(-1) ?? "", 5_000)),
    );
    const { shown, everywhere } = await v2FailureShows(path, reply);
    expect(shown).toBeNull();
    expect(everywhere).not.toContain("Qx7Kp");
    expect(everywhere).not.toContain("PRIVATE KEY");
  },
  V2_TEST_MS,
);

test.each(["watch", "port"] as const)(
  "a Sprites 2 %s read under the floor is whole: a crash at boot shows its one line",
  async (path) => {
    const { shown } = await v2FailureShows(
      path,
      v2LogEvent("Error: listen EADDRINUSE: address already in use :::5173\n"),
    );
    expect(shown).toBe(
      "Error: listen EADDRINUSE: address already in use :::5173",
    );
  },
  V2_TEST_MS,
);

test.each(["watch", "port"] as const)(
  "a Sprites 2 %s read whose reply passes the floor but whose output doesn't shows its last 1,500 characters",
  async (path) => {
    // as reproduced: 200 short lines, 2,090 characters of output, in a reply past 16,384 characters. The floor
    // counts output, so the read is whole, and its tail shows rather than all of it being margin
    const lines = Array.from({ length: 200 }, (_, i) => `req ${i} ok\n`);
    const reply = lines.map((line) => v2LogEvent(line, 100)).join("\n");
    expect(reply.length).toBeGreaterThanOrEqual(16_384);
    expect(lines.join("")).toHaveLength(2_090);
    const { shown } = await v2FailureShows(path, reply);
    expect(shown).toBe(lines.join("").trim().slice(-1_500));
    expect(shown).toHaveLength(1_500);
  },
  V2_TEST_MS,
);

test.each(["watch", "port"] as const)(
  "a Sprites 2 %s read at the output floor is cut, shows its last 1,500 characters, and never the back half of a secret at its head",
  async (path) => {
    // the sprite's window may have dropped what came before, so the head, here a secret's back half that no
    // redaction can match, sits in the read's margin; at the floor, the margin leaves output to show
    const head = `${V2_SECRET.slice(10)} as the token\n`;
    const filler = Array.from(
      { length: 200 },
      (_, i) => `${String(i).padStart(3, "0")} ${"f".repeat(80)}\n`,
    );
    const lines = [head, ...filler];
    expect(lines.join("").length).toBeGreaterThanOrEqual(16_384);
    const { shown, everywhere } = await v2FailureShows(
      path,
      lines.map((line) => v2LogEvent(line)).join("\n"),
    );
    expect(shown).toBe(lines.join("").trim().slice(-1_500));
    expect(everywhere).not.toContain(V2_SECRET.slice(10));
  },
  V2_TEST_MS,
);

test.each(["watch", "port"] as const)(
  "a Sprites 2 %s read of a chunk flood shows its last 1,500 characters, not nothing",
  async (path) => {
    // 140 chunks of 8 lines of about 1,000 characters each, under the sprite's 8,192-character chunk ceiling:
    // Sky's cap keeps the last 1 MiB, about 128 chunks, which a margin of 160 entries would cover whole
    const chunks = Array.from({ length: 140 }, (_, c) =>
      Array.from(
        { length: 8 },
        (_, l) =>
          `${String(c * 8 + l).padStart(5, "0")} ${"f".repeat(1_000)}\n`,
      ).join(""),
    );
    const { shown } = await v2FailureShows(
      path,
      chunks.map((c) => v2LogEvent(c)).join("\n"),
    );
    expect(shown).toBe(chunks.join("").trim().slice(-1_500));
  },
  V2_TEST_MS,
);

test.each(["watch", "port"] as const)(
  "a Sprites 2 %s read with a secret split across two entries shows it redacted, the line read whole",
  async (path) => {
    // the prefix ends one entry and the rest starts the next, as a paused write arrives
    const { shown, everywhere } = await v2FailureShows(
      path,
      [
        "booting\n",
        `connecting with ${V2_SECRET.slice(0, 6)}`,
        `${V2_SECRET.slice(6)} as the token\n`,
      ]
        .map((data) => v2LogEvent(data))
        .join("\n"),
    );
    expect(shown).toBe("booting\nconnecting with [redacted] as the token");
    expect(everywhere).not.toContain(V2_SECRET.slice(6));
  },
  V2_TEST_MS,
);

test.each(["watch", "port"] as const)(
  "a Sprites 2 %s read with no newline at all shows a secret its chunk boundary split as [redacted]",
  async (path) => {
    // a service that wrote no newline: its output arrives as two chunks, the boundary inside the secret
    const { shown, everywhere } = await v2FailureShows(
      path,
      [
        `boot failed: token=${V2_SECRET.slice(0, 8)}`,
        `${V2_SECRET.slice(8)} rejected`,
      ]
        .map((data) => v2LogEvent(data))
        .join("\n"),
    );
    expect(shown).toBe("boot failed: token=[redacted] rejected");
    expect(everywhere).not.toContain(V2_SECRET.slice(0, 8));
    expect(everywhere).not.toContain(V2_SECRET.slice(8));
  },
  V2_TEST_MS,
);

test("a Sprites 1 log's stderr shows beside its stdout, in the order the sprite sent them", async () => {
  const lines = interleaved(30);
  const shown = await v1PortWaitShows(lines.map(({ entry }) => entry));
  expect(shown).toBe(lines.map(({ line }) => line).join("\n"));
});

test("a Sprites 1 read counts a stderr line as one entry, as it counts a stdout line", async () => {
  // 230 lines, half on each stream: the read's 200 entries are its last 200 lines whichever stream they
  // came on, and its margin's 160 leave the last 40 to show
  const lines = interleaved(230);
  const shown = await v1PortWaitShows(lines.map(({ entry }) => entry));
  expect(shown).toBe(
    lines
      .slice(-40)
      .map(({ line }) => line)
      .join("\n"),
  );
});

test.each([
  ["a v1 app that exits in the watch", "v1", "watch"],
  ["a v1 app that never listens", "v1", "port"],
  ["a v2 app that stops in the watch", "v2", "watch"],
  ["a v2 app that never listens", "v2", "port"],
] as const)(
  "%s: a key its output's window splits at the front stays out, and one crossing the margin's end is kept as [redacted]",
  async (_, version, path) => {
    const { envId } = version === "v2" ? readyV2Env() : { envId: readyEnv() };
    const agentId = seedAgent(envId);
    // a PEM-sized key, its body a run no other text here contains
    const key = `-----BEGIN PRIVATE KEY-----${"MIIJQgIBADANBgkqhkiG9w0BAQEFAASC".repeat(101)}-----END PRIVATE KEY-----`;
    seedSecret(envId, "DEPLOY_KEY", key);
    const last = "\nnpm ERR! listen EADDRINUSE";
    // the window (1,500 + 8,192 characters) starts a quarter of the way into one copy of the key; two whole
    // copies follow, the second crossing the margin's end, then a last line
    const split = Math.floor(key.length / 4);
    const copies = `\n${key}\n${key}`;
    const filler = "f".repeat(
      1_500 + 8_192 - (key.length - split) - copies.length - last.length,
    );
    const output = `${"p".repeat(100)}${key}${filler}${copies}${last}`;
    if (path === "port") {
      appUp = false;
      wire.serviceLogs = () => [output];
    } else if (version === "v1") {
      wire.serviceEvents = (_, service) =>
        service === PREVIEW_APP_SERVICE
          ? [
              { type: "stderr", data: output, timestamp: 1 },
              { type: "exit", exit_code: 1, timestamp: 2 },
            ]
          : [{ type: "complete", timestamp: 1 }];
    } else {
      wire.serviceRuntime = (_, service) =>
        service === PREVIEW_APP_SERVICE
          ? { running: false }
          : { running: true };
      wire.serviceLogs = () => [output];
    }
    await startedBuilding(agentId, {
      build: "none",
      start: "pnpm start",
      port: 5173,
    });
    await reaches(agentId, "failed");
    const how =
      path === "port"
        ? "the app didn't listen on port 5173 within 0.4s of starting"
        : `${PREVIEW_APP_SERVICE} ${version === "v1" ? "exited 1" : "was stopped"} within 2s of starting`;
    expect(rowOf(agentId)?.detail).toBe(`${how}: [redacted]${last}`);
  },
  V2_TEST_MS,
);

test.each([
  [{ status: "starting" }, null],
  // a runtime Sky can't read is not failed at the watch; the wait for the port still catches an app that never listens
  [{}, null],
  [
    { state: "failed" },
    `${PREVIEW_APP_SERVICE} was failed within 2s of starting: app log`,
  ],
  [
    { running: false },
    `${PREVIEW_APP_SERVICE} was stopped within 2s of starting: app log`,
  ],
])(
  "on Sprites 2 an app whose runtime reads %j after the watch: %s",
  async (runtime, detail) => {
    const { envId } = readyV2Env();
    const agentId = seedAgent(envId);
    wire.serviceRuntime = (_, service) =>
      service === PREVIEW_APP_SERVICE ? runtime : { running: true };
    wire.serviceLogs = () => ["app log\n"];
    await startedBuilding(agentId, {
      build: "none",
      start: "pnpm start",
      port: 5173,
    });
    if (detail === null) {
      await reaches(agentId, "ready");
      return;
    }
    await reaches(agentId, "failed");
    expect(rowOf(agentId)).toMatchObject({ failure: "command", detail });
  },
  V2_TEST_MS,
);

test.each([
  // 195 characters, then the secret: redacted first, it is `[redacted]` that the 200-character cap cuts
  [
    "a secret across its cap",
    `${"e".repeat(195)}q7Zr2mK9vX-preview-secret-value then more`,
    `${"e".repeat(195)}[reda\n…[truncated 15 chars]`,
  ],
  // a long error keeps its first 200 characters, and the log's tail still follows it
  [
    "far past its cap",
    "x".repeat(1_000),
    `${"x".repeat(200)}\n…[truncated 800 chars]`,
  ],
] as const)(
  "on Sprites 2 a runtime error %s is redacted, then cut, in front of the log's tail",
  async (_, error, reason) => {
    const { envId } = readyV2Env();
    const agentId = seedAgent(envId);
    seedSecret(envId, "API_SECRET", "q7Zr2mK9vX-preview-secret-value");
    wire.serviceRuntime = (_, service) =>
      service === PREVIEW_APP_SERVICE
        ? { running: false, error }
        : { running: true };
    wire.serviceLogs = () => ["the newest line\n"];
    await startedBuilding(agentId, {
      build: "none",
      start: "pnpm start",
      port: 5173,
    });
    await reaches(agentId, "failed");
    expect(rowOf(agentId)?.detail).toBe(
      `${PREVIEW_APP_SERVICE} was stopped within 2s of starting (${reason}): the newest line`,
    );
  },
  V2_TEST_MS,
);

// a status the sprite reports with an env secret across `V2_STATUS_MAX`: unless it is redacted before that cap,
// the cap leaves a fragment no later redaction matches. 60 + `[redacted]` is 70, 6 past the cap
const STATUS_SECRET = "q7Zr2mK9vX-preview-secret-value";
const secretStatus = `${"s".repeat(60)}${STATUS_SECRET}`;
const statusShown = `${"s".repeat(60)}[red\n…[truncated 6 chars]`;

test(
  "on Sprites 2 a status holding an env secret fails the watch with it redacted before its cap",
  async () => {
    const { envId } = readyV2Env();
    const agentId = seedAgent(envId);
    seedSecret(envId, "API_SECRET", STATUS_SECRET);
    wire.serviceRuntime = (_, service) =>
      service === PREVIEW_APP_SERVICE
        ? { status: secretStatus }
        : { running: true };
    wire.serviceLogs = () => ["app log\n"];
    await startedBuilding(agentId, {
      build: "none",
      start: "pnpm start",
      port: 5173,
    });
    await reaches(agentId, "failed");
    expect(rowOf(agentId)?.detail).toBe(
      `${PREVIEW_APP_SERVICE} was ${statusShown} within 2s of starting: app log`,
    );
  },
  V2_TEST_MS,
);

test(
  "on Sprites 2 the status route shows a status holding an env secret redacted before its cap",
  async () => {
    const { envId } = readyV2Env();
    const agentId = seedAgent(envId);
    seedSecret(envId, "API_SECRET", STATUS_SECRET);
    await started(agentId, { build: "none", start: "pnpm start", port: 5173 });
    wire.serviceRuntime = (_, service) =>
      service === PREVIEW_APP_SERVICE
        ? { status: secretStatus }
        : { running: true };
    const body = (await (await state(agentId)).json()) as {
      preview: { services: { app: string; proxy: string } };
    };
    expect(body.preview.services).toEqual({
      app: statusShown,
      proxy: "running",
    });
  },
  V2_TEST_MS,
);

test(
  "on Sprites 2 an app service the sprite no longer has after the watch is the sprite's failure, not the user's",
  async () => {
    const { envId } = readyV2Env();
    const agentId = seedAgent(envId);
    appServiceAnswers(404);
    await startedBuilding(agentId, {
      build: "none",
      start: "pnpm start",
      port: 5173,
    });
    await reaches(agentId, "failed");
    expect(rowOf(agentId)).toMatchObject({
      failure: "sprite",
      detail: `${PREVIEW_APP_SERVICE} was gone within 2s of starting`,
    });
  },
  V2_TEST_MS,
);

test(
  "on Sprites 2 an app that stops in the watch still fails the start when its log can't be read",
  async () => {
    const { envId, name } = readyV2Env();
    const agentId = seedAgent(envId);
    wire.serviceRuntime = (_, service) =>
      service === PREVIEW_APP_SERVICE
        ? { running: false, error: "exited with status 1" }
        : { running: true };
    appServiceAnswers(500, true);
    await startedBuilding(agentId, {
      build: "none",
      start: "pnpm start",
      port: 5173,
    });
    await reaches(agentId, "failed");
    expect(rowOf(agentId)).toMatchObject({
      failure: "command",
      detail: `${PREVIEW_APP_SERVICE} was stopped within 2s of starting (exited with status 1)`,
    });
    expect(v2ServicesOf(name).size).toBe(0);
    expect(wire.stored.get(name)?.url_settings).toEqual({ auth: "sprite" });
  },
  V2_TEST_MS,
);

test(
  "on Sprites 2 state reports each service's own runtime",
  async () => {
    const { envId, name } = readyV2Env();
    const agentId = seedAgent(envId);
    await started(agentId, { build: "none", start: "pnpm start", port: 5173 });
    wire.serviceRuntime = (_, service) =>
      service === PREVIEW_APP_SERVICE
        ? { running: false }
        : { status: "starting" };
    expect(await (await state(agentId)).json()).toMatchObject({
      preview: { services: { app: "stopped", proxy: "starting" } },
    });
    v2ServicesOf(name).delete(PREVIEW_APP_SERVICE);
    expect(await (await state(agentId)).json()).toMatchObject({
      preview: { services: { app: "missing", proxy: "starting" } },
    });
  },
  V2_TEST_MS,
);

test("on Sprites 1 a preview sends no v2 body and reads no service after creating it", async () => {
  const envId = readyEnv();
  const agentId = seedAgent(envId);
  await started(agentId, { build: "none", start: "pnpm start", port: 5173 });
  expect(wire.calls.filter((c) => c.startsWith("service-get "))).toEqual([]);
  for (const record of servicesOf(envId).values()) {
    expect(record).not.toHaveProperty("process");
    expect(record).not.toHaveProperty("endpoint");
    expect(record.cmd).toBe("bash");
  }
  expect(servicesOf(envId).size).toBe(2);
});

test(
  "on Sprites 2 the create's bound is the call bound plus the watch, so the watch's own wait is not charged to it",
  async () => {
    // a call bound shorter than the 2 s watch: the start still succeeds, because the create's call gets the
    // bound on top of the watch
    const { envId } = readyV2Env({ spritesTimeoutMs: 1_000 });
    const agentId = seedAgent(envId);
    await started(agentId, { build: "none", start: "pnpm start", port: 5173 });
  },
  V2_TEST_MS,
);

test(
  "on Sprites 2 a refused app create keeps no fragment of an env secret the error's 300-character cut would split",
  async () => {
    const { envId } = readyV2Env();
    const agentId = seedAgent(envId);
    const secret = "q7Zr2mK9vX-preview-secret-value";
    seedSecret(envId, "API_SECRET", secret);
    // the body echoes the definition, the secret across character 300
    const head = "x".repeat(290);
    server.use(
      http.put(
        `https://api.sprites.dev/v1/sprites/:name/services/${PREVIEW_APP_SERVICE}`,
        () => new HttpResponse(`${head}${secret} refused`, { status: 400 }),
      ),
    );
    await startedBuilding(agentId, {
      build: "none",
      start: "pnpm start",
      port: 5173,
    });
    await reaches(agentId, "failed");
    const detail = rowOf(agentId)?.detail ?? "";
    expect(rowOf(agentId)?.failure).toBe("sprite");
    expect(detail).toContain("failed with status 400");
    expect(detail).toContain(`${head}[redacted]`);
    expect(detail).not.toContain(secret.slice(0, 300 - head.length));
    expect(logs.join("\n")).toContain(`${head}[redacted]`);
    expect(logs.join("\n")).not.toContain(secret.slice(0, 300 - head.length));
  },
  V2_TEST_MS,
);

test.each([
  ["the app's runtime read after the watch", "runtime"],
  ["the app's log read after the watch", "watch-log"],
  ["the app's log read at the port wait", "port-log"],
] as const)(
  "on Sprites 2 a failed read of %s keeps no fragment of an env secret its error's 300-character cut would split",
  async (_, read) => {
    const { envId } = readyV2Env();
    const agentId = seedAgent(envId);
    const secret = "q7Zr2mK9vX-preview-secret-value";
    seedSecret(envId, "API_SECRET", secret);
    // the failed read's body echoes the secret across character 300
    const head = "x".repeat(290);
    server.use(
      http.get(
        `https://api.sprites.dev/v1/sprites/:name/services/${PREVIEW_APP_SERVICE}${read === "runtime" ? "" : "/logs"}`,
        () => new HttpResponse(`${head}${secret} unavailable`, { status: 503 }),
      ),
    );
    if (read === "watch-log") {
      wire.serviceRuntime = (_, service) =>
        service === PREVIEW_APP_SERVICE
          ? { running: false }
          : { running: true };
    }
    if (read === "port-log") appUp = false;
    await startedBuilding(agentId, {
      build: "none",
      start: "pnpm start",
      port: 5173,
    });
    await reaches(agentId, "failed");
    const fragment = secret.slice(0, 300 - head.length);
    // the read failed, and its error was logged, the echoed secret redacted in it
    expect(logs.join("\n")).toContain("failed with status 503");
    expect(logs.join("\n")).toContain(`${head}[redacted]`);
    expect(logs.join("\n")).not.toContain(fragment);
    const detail = rowOf(agentId)?.detail ?? "";
    // only the runtime read's error fails the start; a log read's is caught, and the start fails without it
    if (read === "runtime") expect(detail).toContain(`${head}[redacted]`);
    expect(detail).not.toContain(fragment);
  },
  V2_TEST_MS,
);

test(
  "on Sprites 2 a failed service read in the status route keeps no fragment of an env secret its error's 300-character cut would split",
  async () => {
    const { envId } = readyV2Env();
    const agentId = seedAgent(envId);
    const secret = "q7Zr2mK9vX-preview-secret-value";
    seedSecret(envId, "API_SECRET", secret);
    await started(agentId, { build: "none", start: "pnpm start", port: 5173 });
    const head = "x".repeat(290);
    server.use(
      http.get(
        `https://api.sprites.dev/v1/sprites/:name/services/${PREVIEW_APP_SERVICE}`,
        () => new HttpResponse(`${head}${secret} unavailable`, { status: 503 }),
      ),
    );
    const res = await state(agentId);
    expect(res.status).toBe(200);
    expect(
      ((await res.json()) as { preview: Record<string, unknown> }).preview,
    ).not.toHaveProperty("services");
    expect(logs.join("\n")).toContain(`${head}[redacted]`);
    expect(logs.join("\n")).not.toContain(secret.slice(0, 300 - head.length));
  },
  V2_TEST_MS,
);

test("on Sprites 1 a failed service list in the status route keeps an env secret its reply echoes out of the log", async () => {
  const envId = readyEnv();
  const agentId = seedAgent(envId);
  const secret = "q7Zr2mK9vX-preview-secret-value";
  seedSecret(envId, "API_SECRET", secret);
  await started(agentId, { build: "none", start: "pnpm start", port: 5173 });
  // the SDK's list error quotes the whole reply
  server.use(
    http.get(
      "https://api.sprites.dev/v1/sprites/:name/services",
      () => new HttpResponse(`listing for ${secret} failed`, { status: 503 }),
    ),
  );
  logs.length = 0;
  const res = await state(agentId);
  expect(res.status).toBe(200);
  expect(
    ((await res.json()) as { preview: Record<string, unknown> }).preview,
  ).not.toHaveProperty("services");
  const logged = logs.join("\n");
  expect(logged).toContain("listing for [redacted] failed");
  expect(logged).not.toContain(secret);
});

test(
  "on Sprites 2 a read of the app service that fails after the watch fails the start with that error, not as a service gone",
  async () => {
    const { envId } = readyV2Env();
    const agentId = seedAgent(envId);
    appServiceAnswers(500);
    await startedBuilding(agentId, {
      build: "none",
      start: "pnpm start",
      port: 5173,
    });
    await reaches(agentId, "failed");
    const detail = rowOf(agentId)?.detail ?? "";
    expect(rowOf(agentId)?.failure).toBe("sprite");
    expect(detail).toContain("failed with status 500");
    expect(detail).not.toContain("was gone");
  },
  V2_TEST_MS,
);

test(
  "on Sprites 2 state leaves the services out when a read fails, rather than reading it as missing",
  async () => {
    const { envId, name } = readyV2Env();
    const agentId = seedAgent(envId);
    await started(agentId, { build: "none", start: "pnpm start", port: 5173 });
    appServiceAnswers(500);
    const res = await state(agentId);
    expect(res.status).toBe(200);
    const body = (await res.json()) as { preview: Record<string, unknown> };
    expect(body.preview.state).toBe("ready");
    expect(body.preview).not.toHaveProperty("services");
    expect(logs.join("\n")).toContain(`listing the services of ${name} failed`);
  },
  V2_TEST_MS,
);

// each error-log site of a preview, driven to fail with an SDK error that quotes its reply whole, the reply
// carrying one of the server's own secrets: the site's line must hold it redacted
const ECHOED = "webhook-signing-key-for-tests-0123456789";
const failingDeletes = () =>
  server.use(
    http.delete(
      "https://api.sprites.dev/v1/sprites/:name/services/:service",
      () => new HttpResponse(`refused for ${ECHOED}`, { status: 503 }),
    ),
  );
const appExits = () => {
  wire.serviceEvents = (_, service) =>
    service === PREVIEW_APP_SERVICE
      ? [{ type: "exit", exit_code: 1, timestamp: 1 }]
      : [{ type: "complete", timestamp: 1 }];
};
const NO_BUILD = { build: "none", start: "pnpm start", port: 5173 };

test.each([
  [
    "taking down a start that failed in its job",
    "taking down the failed preview of",
    async (agentId: AgentId) => {
      appExits();
      failingDeletes();
      await startedBuilding(agentId, NO_BUILD);
      await reaches(agentId, "failed");
    },
  ],
  [
    "ending the running preview to start another",
    "ending the preview of",
    async (agentId: AgentId, envId: EnvironmentId) => {
      await started(agentId, NO_BUILD);
      failingDeletes();
      expect((await start(seedAgent(envId), NO_BUILD)).status).toBe(502);
    },
  ],
  [
    "ending a start that failed before its job",
    "ending the failed preview of",
    async (agentId: AgentId) => {
      wire.serviceEvents = (_, service) =>
        service === PREVIEW_PROXY_SERVICE
          ? [{ type: "exit", exit_code: 1, timestamp: 1 }]
          : [{ type: "complete", timestamp: 1 }];
      failingDeletes();
      try {
        expect((await start(agentId, NO_BUILD)).status).toBe(502);
      } finally {
        // the row stays for a retry to finish, as a failed end leaves it; this test clears it, failing or not
        db.delete(previews).run();
      }
    },
  ],
  [
    "the preview job",
    "the preview job of",
    async (agentId: AgentId) => {
      // the job's own state writes fail, so the job itself rejects
      const update = db.update.bind(db);
      const spy = vi.spyOn(db, "update").mockImplementation(((
        table: Parameters<typeof db.update>[0],
      ) => {
        if (table === previews) throw new Error(`db refused ${ECHOED}`);
        return update(table);
      }) as typeof db.update);
      try {
        await startedBuilding(agentId, NO_BUILD);
        await vi.waitFor(() =>
          expect(logs.some((l) => l.startsWith("the preview job of"))).toBe(
            true,
          ),
        );
      } finally {
        spy.mockRestore();
        db.delete(previews).run();
      }
    },
  ],
  [
    "the sweep of an expired preview",
    "ending the expired preview of",
    async (agentId: AgentId) => {
      const { preview } = await started(agentId, {
        ...NO_BUILD,
        ttlSeconds: 60,
      });
      failingDeletes();
      const ops = {
        client: new SpritesClient(spritesToken),
        log: (line: string) => logs.push(line),
        secrets: KnownSecrets.fromConfig(config),
        timeoutMs: 5_000,
        longTimeoutMs: 5_000,
      };
      const later = new Date(Date.parse(preview.expiresAt) + 1000);
      expect(await sweepExpiredPreviews(db, ops, ops.log, later)).toBe(0);
    },
  ],
  [
    "archiving the agent",
    "stopping the preview of",
    async (agentId: AgentId) => {
      await started(agentId, NO_BUILD);
      failingDeletes();
      const res = await app.request(`/v1/agents/${agentId}/archive`, {
        method: "POST",
        headers: headers(),
      });
      expect(res.ok).toBe(false);
    },
  ],
  [
    "starting through the route",
    "starting the preview of",
    async (agentId: AgentId) => {
      server.use(
        http.get(
          "https://api.sprites.dev/v1/sprites/:name",
          () => new HttpResponse(`unavailable for ${ECHOED}`, { status: 503 }),
        ),
      );
      expect((await start(agentId, NO_BUILD)).status).toBe(502);
    },
  ],
  [
    "stopping through the route",
    "stopping the preview of",
    async (agentId: AgentId) => {
      await started(agentId, NO_BUILD);
      failingDeletes();
      expect((await stop(agentId)).ok).toBe(false);
    },
  ],
] as const)(
  "%s logs its error with the server's secrets redacted",
  async (_, prefix, drive) => {
    const envId = readyEnv();
    const agentId = seedAgent(envId);
    await drive(agentId, envId);
    const line = logs.find((l) => l.startsWith(prefix));
    expect(line).toBeDefined();
    expect(line).toContain("[redacted]");
    expect(line).not.toContain(ECHOED);
  },
);

test("the preview endpoints need a valid key", async () => {
  const envId = readyEnv();
  const agentId = seedAgent(envId);
  for (const method of ["POST", "GET", "DELETE"]) {
    const res = await app.request(`/v1/agents/${agentId}/preview`, { method });
    expect(res.status).toBe(401);
  }
});
