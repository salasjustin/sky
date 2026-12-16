import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SpritesClient } from "@fly/sprites";
import {
  agents,
  codexAccounts,
  type Db,
  environments,
  events,
  migrate,
  openDb,
  runs,
} from "@sky/db";
import {
  type AgentId,
  CreatedApiKey,
  type EnvironmentId,
  type RunId,
  type Runtime,
} from "@sky/shared";
import { and, eq } from "drizzle-orm";
import { HttpResponse, http } from "msw";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { server } from "../../../test/msw.js";
import { createApp } from "./app.js";
import { limitedUntil, markLimited } from "./claude-credentials.js";
import { createCodexAccountService } from "./codex-accounts.js";
import type { Config } from "./config.js";
import { codexAccountAad, seal } from "./crypto.js";
import { KnownSecrets } from "./redact.js";
import {
  crossRuntimePrompt,
  effectiveRuntime,
  switchCommand,
} from "./runtime.js";
import { spriteNameFor } from "./sprites.js";
import { fiveHourLimit } from "./testing/limits.js";
import {
  envFileOf,
  type SpritesWire,
  spritesToken,
  stubSprites,
  testConfig,
} from "./testing/sprites.js";

const DEFAULT_TOKEN = "default-subscription-opaque-1";
const PERSONAL_TOKEN = "personal-subscription-opaque-2";
const API_KEY = "anthropic-api-key-opaque-4";
const GATEWAY_KEY = "gateway-key-opaque-5";
const DIRECT_KEY = "direct-key-fixture";
const CREDIT_LOW =
  "Claude Code returned an error result: Credit balance is too low";

let dir: string;
let db: Db;
let logs: string[];
let app: ReturnType<typeof createApp>;
let wire: SpritesWire;

const buildApp = (over: Partial<Config> = {}) => {
  app = createApp({
    db,
    config: testConfig({
      runnerBundlePath: join(dir, "runner.mjs"),
      claudeOauthToken: DEFAULT_TOKEN,
      claudeOauthTokens: { personal: PERSONAL_TOKEN },
      anthropicApiKey: API_KEY,
      ...over,
    }),
    sprites: new SpritesClient(spritesToken),
    log: (line) => logs.push(line),
    nudgeDeliveries: () => {},
    launchWatchMs: 50,
  });
};

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "sky-runtime-switch-"));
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

const setGatewayKey = async (envId: string) =>
  expect(
    (
      await call(
        "PUT",
        `/v1/environments/${envId}/secrets/AI_GATEWAY_API_KEY`,
        {
          value: GATEWAY_KEY,
        },
      )
    ).status,
  ).toBe(200);

const selectOpenAI = async (envId: string) => {
  await setSecret(envId, "SKY_CODEX_OPENAI_API_KEY", DIRECT_KEY);
  const selected = await call(
    "PUT",
    `/v1/environments/${envId}/codex-account`,
    {
      account: "api-key",
    },
  );
  expect(selected.status).toBe(200);
};

type Launched = { agent: { id: AgentId }; run: { id: RunId } };

const sessionOpened = (count: number) =>
  vi.waitFor(() => expect(wire.sessions).toHaveLength(count));

/** Launches a run, or a follow-up of `agentId`, and returns what its runner was handed. */
async function launched(
  envId: string,
  agentId?: AgentId,
  prompt = "go",
  envVars?: Record<string, string>,
) {
  const before = wire.sessions.length;
  const res = agentId
    ? await call("POST", `/v1/agents/${agentId}/runs`, { prompt, envVars })
    : await call("POST", "/v1/agents", { envId, prompt, envVars });
  expect(res.status).toBe(202);
  const ids = (await res.json()) as Launched;
  await sessionOpened(before + 1);
  const session = wire.sessions[before];
  const promptBytes = wire.files.get(`/workspace/runs/${ids.run.id}.prompt`);
  return {
    ...ids,
    session,
    file: envFileOf(wire, session),
    prompt: new TextDecoder().decode(promptBytes),
  };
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

type Run = Awaited<ReturnType<typeof launched>>;

const start = async (r: Run, sessionId = "sess-1") =>
  expect(
    (
      await postEvent(r.file.AGENT_TOKEN, {
        runId: r.run.id,
        type: "run.started",
        payload: { sessionId },
      })
    ).status,
  ).toBe(201);

const fail = async (r: Run, error: string) =>
  expect(
    (
      await postEvent(r.file.AGENT_TOKEN, {
        runId: r.run.id,
        type: "run.failed",
        payload: { error },
      })
    ).status,
  ).toBe(201);

const finish = async (r: Run, summary: string) =>
  expect(
    (
      await postEvent(r.file.AGENT_TOKEN, {
        runId: r.run.id,
        type: "run.finished",
        payload: {
          summary,
          usage: {
            inputTokens: 1,
            outputTokens: 1,
            costUsd: 0,
            turns: 1,
            durationMs: 1,
          },
        },
      })
    ).status,
  ).toBe(201);

const runRow = (id: string) =>
  db
    .select()
    .from(runs)
    .where(eq(runs.id, id as RunId))
    .get();

const failureOf = (runId: string) => {
  const row = db
    .select({ payload: events.payload })
    .from(events)
    .where(and(eq(events.runId, runId as RunId), eq(events.type, "run.failed")))
    .get();
  return String((row?.payload as { error?: string } | undefined)?.error);
};

// --- the helpers ---------------------------------------------------------------------------------

test("the stored runtime wins over the secret; an unset or unknown secret is Claude Code", () => {
  expect(effectiveRuntime("codex", "claude-code")).toBe("codex");
  expect(effectiveRuntime(null, "codex")).toBe("codex");
  expect(effectiveRuntime(null, undefined)).toBe("claude-code");
  expect(effectiveRuntime(null, "gpt")).toBe("claude-code");
});

test("the switch command quotes an environment name a shell would split", () => {
  expect(switchCommand("web", "codex")).toBe("sky env set-runtime web codex");
  expect(switchCommand("my app's env", "claude-code")).toBe(
    "sky env set-runtime 'my app'\\''s env' claude-code",
  );
});

// --- named failures ------------------------------------------------------------------------------

test("a run whose only API key is out of credit fails claude_unavailable with the switch command, and the next launch fails fast", async () => {
  const envId = readyEnv({ claudeCredential: "api-key" });
  const r = await launched(envId);
  expect(r.file.SKY_CLAUDE_AUTH).toBe("api-key");
  await start(r);
  await fail(r, CREDIT_LOW);
  const error = failureOf(r.run.id);
  expect(error).toBe(
    `claude_unavailable: this environment is pinned to the Anthropic API key "api-key", which is out of credit (Anthropic answered "Credit balance is too low"); top the key up, then clear its mark with sky claude-credentials clear-credit default; to run this environment on Codex instead: sky env set-runtime ${envId} codex`,
  );

  // no runner is started for a launch that would die the same way
  const next = await refused(envId);
  expect(next).toMatch(/^claude_unavailable: /);
  expect(next).toContain("pinned to the Anthropic API key");
  expect(next.endsWith(`sky env set-runtime ${envId} codex`)).toBe(true);
  expect(wire.sessions).toHaveLength(1);

  // nor for one whose subscription is limited, with no other left, and would fall through to the key
  const other = readyEnv({ claudeCredential: "personal" });
  markLimited(db, "personal", new Date(Date.now() + 3_600_000));
  markLimited(db, "default", new Date(Date.now() + 3_600_000));
  const fallback = await refused(other);
  expect(fallback).toMatch(/^claude_unavailable: /);
  expect(fallback).toContain("falls back on are out of credit");
  expect(fallback).toContain(`sky env set-runtime ${other} codex`);
  expect(wire.sessions).toHaveLength(1);
});

test("a run on the API key that finishes does not clear the out-of-credit mark; clear-credit does", async () => {
  const envId = readyEnv({ claudeCredential: "api-key", concurrency: 2 });
  const a = await launched(envId);
  const b = await launched(envId);
  await start(a);
  await start(b, "sess-2");
  await fail(a, CREDIT_LOW);
  expect(await refused(envId)).toMatch(/^claude_unavailable: /);
  // b started before the credit ran out and finishes after: it says nothing of the key's credit now
  await finish(b, "done");
  expect(await refused(envId)).toMatch(/^claude_unavailable: /);
  const listed = await (await call("GET", "/v1/claude-credentials")).json();
  expect(
    (listed as { data: { name: string; outOfCredit: boolean }[] }).data.find(
      (c) => c.name === "api-key",
    )?.outOfCredit,
  ).toBe(true);

  const cleared = await call(
    "POST",
    "/v1/claude-credentials/api-key/clear-credit",
  );
  expect(cleared.status).toBe(200);
  expect(await cleared.json()).toEqual({
    name: "api-key",
    outOfCredit: false,
    wasOutOfCredit: true,
  });
  const c = await launched(envId);
  expect(c.file.SKY_CLAUDE_AUTH).toBe("api-key");
});

test("clear-credit refuses a key the server doesn't hold", async () => {
  const unknown = await call(
    "POST",
    "/v1/claude-credentials/api-key%3Aspare/clear-credit",
  );
  expect(unknown.status).toBe(404);
});

test("clear-credit is admin only: an issued runs key gets 403 and the key stays out of credit", async () => {
  const envId = readyEnv({ claudeCredential: "api-key" });
  const r = await launched(envId);
  await start(r);
  await fail(r, CREDIT_LOW);
  const minted = await call("POST", "/v1/keys", {
    name: "ci",
    role: "runs",
    environmentIds: [envId],
  });
  expect(minted.status).toBe(201);
  const { secret } = CreatedApiKey.parse(await minted.json());

  const denied = await app.request(
    "/v1/claude-credentials/api-key/clear-credit",
    { method: "POST", headers: { Authorization: `Bearer ${secret}` } },
  );
  expect(denied.status).toBe(403);
  // the mark held: a launch still fails at once, with no runner started
  expect(await refused(envId)).toMatch(/^claude_unavailable: /);
  expect(wire.sessions).toHaveLength(1);
});

test("a subscription run finishing leaves the out-of-credit mark on the API key", async () => {
  const keyEnv = readyEnv({ claudeCredential: "api-key" });
  const subscriptionEnv = readyEnv({ claudeCredential: "personal" });
  const onKey = await launched(keyEnv);
  const onSubscription = await launched(subscriptionEnv);
  expect(onSubscription.file.SKY_CLAUDE_AUTH).toBe("oauth");
  await start(onKey);
  await start(onSubscription, "sess-2");
  await fail(onKey, CREDIT_LOW);
  await finish(onSubscription, "done");
  const next = await refused(keyEnv);
  expect(next).toMatch(/^claude_unavailable: /);
  expect(next).toContain("out of credit");
  expect(wire.sessions).toHaveLength(2);
});

test("a run on the API key failing for another reason does not mark the key out of credit", async () => {
  const envId = readyEnv({ claudeCredential: "api-key" });
  const a = await launched(envId);
  await start(a);
  await fail(a, "the turn failed");
  expect(failureOf(a.run.id)).toBe("the turn failed");
  const b = await launched(envId);
  expect(b.file.SKY_CLAUDE_AUTH).toBe("api-key");
});

test("a run that hits its limit with nothing left to retry on fails claude_unavailable, naming the reset and the switch command", async () => {
  buildApp({ anthropicApiKey: undefined });
  markLimited(db, "default", new Date(Date.now() + 3_600_000));
  const envId = readyEnv({ claudeCredential: "personal" });
  const r = await launched(envId);
  await start(r);
  const limit = fiveHourLimit();
  await fail(r, limit.text);
  const error = failureOf(r.run.id);
  expect(error).toMatch(/^claude_unavailable: /);
  expect(error).toContain('"personal" is at its usage limit');
  expect(error).toContain("UTC");
  expect(error).toContain(`sky env set-runtime ${envId} codex`);
  expect(wire.sessions).toHaveLength(1);
});

test("a Codex run OpenAI refused fails codex_unavailable with the command back to Claude Code", async () => {
  const envId = readyEnv({ runtime: "codex" });
  await selectOpenAI(envId);
  const r = await launched(envId);
  await start(r, "thread-1");
  await fail(
    r,
    "codex_unavailable: OpenAI rejected the request (Codex said: unexpected status 402 Payment Required)",
  );
  const error = failureOf(r.run.id);
  expect(error).toMatch(/^codex_unavailable: OpenAI rejected the request/);
  expect(error).toContain(`sky env set-runtime ${envId} claude-code`);
  // a Codex failure never touches a Claude credential, nor retries on one
  expect(wire.sessions).toHaveLength(1);
});

test("a Codex run's other failures keep their words", async () => {
  const envId = readyEnv({ runtime: "codex" });
  await selectOpenAI(envId);
  const r = await launched(envId);
  await start(r, "thread-1");
  await fail(r, "the turn failed");
  expect(failureOf(r.run.id)).toBe("the turn failed");
});

test("a Codex run failing with Claude's usage-limit wording keeps it, limits no credential and starts no retry", async () => {
  const envId = readyEnv({ runtime: "codex", claudeCredential: "personal" });
  await selectOpenAI(envId);
  const r = await launched(envId);
  await start(r, "thread-1");
  const limit = fiveHourLimit();
  await fail(r, limit.text);
  expect(failureOf(r.run.id)).toBe(limit.text);
  for (const name of ["default", "personal"]) {
    expect(limitedUntil(db, name)).toBeUndefined();
  }
  expect(db.select().from(runs).all()).toHaveLength(1);
  expect(wire.sessions).toHaveLength(1);
});

test("the same usage-limit wording on a Claude run limits its credential", async () => {
  buildApp({ anthropicApiKey: undefined });
  const envId = readyEnv({ claudeCredential: "personal" });
  const r = await launched(envId);
  await start(r);
  const limit = fiveHourLimit();
  await fail(r, limit.text);
  expect(limitedUntil(db, "personal")).toEqual(new Date(limit.at));
});

test("Codex refuses an old gateway model before opening a session", async () => {
  const envId = readyEnv({ runtime: "codex" });
  await selectOpenAI(envId);
  await setSecret(envId, "SKY_CODEX_MODEL", "vendor/model");
  expect(await refused(envId)).toContain("native GPT model");
  expect(wire.sessions).toHaveLength(0);
});

function deviceFixture() {
  const codexBin = join(dir, "codex.cjs");
  writeFileSync(
    codexBin,
    String.raw`#!/usr/bin/env node
const fs = require("node:fs");
const send = value => process.stdout.write(JSON.stringify(value) + "\n");
require("node:readline").createInterface({input:process.stdin}).on("line", line => {
  const {id,method,params} = JSON.parse(line);
  if (id == null) return;
  if (method === "initialize") return send({id,result:{}});
  if (method === "account/login/start" && params.type === "chatgptDeviceCode") {
    const result = {type:params.type, loginId:"fixture", verificationUrl:"https://auth.openai.com/codex/device", userCode:"TEST-ONLY"};
    const completed = {method:"account/login/completed",params:{loginId:"fixture",success:true}};
    process.stdout.write(JSON.stringify({id,result})+"\n"+JSON.stringify(completed)+"\n");
    return;
  }
  if (method === "account/rateLimits/read") {
    if (fs.existsSync(__dirname+"/stall")) return;
    if (fs.existsSync(__dirname+"/limits")) return send({id,result:JSON.parse(fs.readFileSync(__dirname+"/limits","utf8"))});
    return send({id,result:fs.existsSync(__dirname+"/unknown") ? {} : {rateLimits:{primary:{usedPercent:10}}}});
  }
  if (method === "account/read") {
    if (params.refreshToken && fs.existsSync(__dirname+"/hold") && !fs.existsSync(__dirname+"/release")) {
      fs.writeFileSync(__dirname+"/started","");
      const timer = setInterval(() => {
        if (!fs.existsSync(__dirname+"/release")) return;
        clearInterval(timer);
        send({id,error:{code:-1,message:"revoked"}});
      },10);
      return;
    }
    const tokens = {account_id:"fixture-workspace", access_token:params.refreshToken?"fixture-renewed":"fixture-first", refresh_token:"private-refresh-fixture"};
    fs.writeFileSync("auth.json", JSON.stringify({tokens}));
    return send({id,result:{account:{type:"chatgpt",planType:"pro"}}});
  }
  send({id,result:{}});
});
`,
    { mode: 0o700 },
  );
  return codexBin;
}

function accountService(deviceLoginTtlMs?: number) {
  const config = testConfig({ codexBin: deviceFixture() });
  return createCodexAccountService({
    db,
    config,
    secrets: KnownSecrets.fromConfig(config),
    log: (line) => logs.push(line),
    ...(deviceLoginTtlMs ? { deviceLoginTtlMs } : {}),
  });
}

test("an old renewal cannot revoke the replacement connection", async () => {
  const service = accountService();
  try {
    connectFixture("team-a");
    writeFileSync(join(dir, "hold"), "");
    const rejection = expect(
      service.issueForRun("team-a", { forceRefresh: true }),
    ).rejects.toMatchObject({ code: "codex_account_missing" });
    await vi.waitFor(
      () => expect(existsSync(join(dir, "started"))).toBe(true),
      { timeout: 3000 },
    );
    const login = service.startLogin("team-a");
    await expect(service.startLogin("team-a")).rejects.toMatchObject({
      httpStatus: 409,
    });
    const { loginId } = await login;
    await vi.waitFor(
      async () =>
        expect((await service.pollLogin("team-a", loginId))?.status).toBe(
          "connected",
        ),
      { timeout: 3000 },
    );
    writeFileSync(join(dir, "release"), "");
    await rejection;
    expect(service.get("team-a")?.status).toBe("connected");
    expect((await service.issueForRun("team-a")).accessToken).toBe(
      "fixture-first",
    );
    writeFileSync(join(dir, "unknown"), "");
    expect(
      await service.checkAccount("team-a", { refresh: true }),
    ).toMatchObject({ usable: false, refreshed: true });
  } finally {
    writeFileSync(join(dir, "release"), "");
    await service.close();
  }
});

test("a live check shares a renewal and respects the last exhausted window", async () => {
  const service = accountService();
  try {
    connectFixture("team-a");
    const [renew, check] = await Promise.all([
      service.issueForRun("team-a", { forceRefresh: true }),
      service.checkAccount("team-a", { refresh: true }),
    ]);
    expect(renew.refreshed).toBe(true);
    expect(check?.usable).toBe(true);
    const now = Math.floor(Date.now() / 1000);
    const setLimits = (primary: number, secondary: number) =>
      writeFileSync(
        join(dir, "limits"),
        JSON.stringify({
          rateLimits: {
            primary: { usedPercent: 100, resetsAt: primary },
            secondary: { usedPercent: 100, resetsAt: secondary },
          },
        }),
      );
    setLimits(now + 600, now + 3600);
    await expect(
      service.issueForRun("team-a", { forceRefresh: true }),
    ).rejects.toMatchObject({ code: "codex_account_limited" });
    expect(service.get("team-a")?.limitedUntil).toBe(
      new Date((now + 3600) * 1000).toISOString(),
    );
    setLimits(now + 120, now + 300);
    const shorter = await service.checkAccount("team-a", { refresh: true });
    expect(shorter?.account.limitedUntil).toBe(
      new Date((now + 3600) * 1000).toISOString(),
    );
    setLimits(now - 60, now - 10);
    const stale = await service.checkAccount("team-a", {
      refresh: true,
      clearLimit: true,
    });
    expect(stale?.usable).toBe(false);
    expect(
      Date.parse(stale?.account.limitedUntil ?? ""),
    ).toBeGreaterThanOrEqual((now + 900) * 1000);
  } finally {
    await service.close();
  }
});

test("a stalled usage lookup does not prevent a successful renewal", async () => {
  const service = accountService();
  try {
    connectFixture("team-a");
    writeFileSync(join(dir, "stall"), "");
    const [renewal, check] = await Promise.all([
      service.issueForRun("team-a", { forceRefresh: true }),
      service.checkAccount("team-a", { refresh: true }),
    ]);
    expect(renewal.refreshed).toBe(true);
    expect(check).toMatchObject({ refreshed: true, usable: false });
  } finally {
    await service.close();
  }
}, 7000);

test("an abandoned completed challenge is eventually forgotten", async () => {
  const service = accountService(500);
  try {
    const { loginId } = await service.startLogin("team-a");
    await vi.waitFor(
      () => expect(service.get("team-a")?.status).toBe("connected"),
      { timeout: 3000 },
    );
    await new Promise((resolve) => setTimeout(resolve, 550));
    expect(await service.pollLogin("team-a", loginId)).toBeUndefined();
  } finally {
    await service.close();
  }
});

test("a device sign-in can finish in the same batch as the challenge and renew privately", async () => {
  buildApp({ codexBin: deviceFixture() });
  const path = "/v1/codex-accounts/team-a";
  const challenge = await call("POST", `${path}/login`);
  expect(challenge.status).toBe(201);
  expect(challenge.headers.get("cache-control")).toBe("no-store");
  const { loginId } = (await challenge.json()) as { loginId: string };
  const poll = `${path}/login/${loginId}/poll`;
  try {
    await vi.waitFor(
      async () => {
        const response = await call("POST", poll);
        expect(await response.json()).toMatchObject({
          status: "connected",
          account: { name: "team-a", planType: "pro" },
        });
      },
      { timeout: 3000 },
    );
    const check = await call("POST", `${path}/check`, { refresh: true });
    expect(await check.json()).toMatchObject({ usable: true, refreshed: true });
    const r = await launched(
      readyEnv({ runtime: "codex", codexAccount: "team-a" }),
    );
    expect(await (await loginFor(r)).json()).toMatchObject({
      accessToken: "fixture-renewed",
    });
    expect(logs.join(" ")).not.toMatch(
      /TEST-ONLY|fixture-first|fixture-renewed|private-refresh-fixture/,
    );
  } finally {
    await call("DELETE", path);
  }
});

// Synthetic fixtures only. A valid, unexpired account needs no provider request.
function connectFixture(name: string) {
  const bundle = {
    authJson: { tokens: { refresh_token: "private-refresh-fixture" } },
    accessToken: "short-lived-fixture",
    chatgptAccountId: "fixture-workspace",
    accessTokenExpiresAt: new Date(Date.now() + 3_600_000).toISOString(),
  };
  db.insert(codexAccounts)
    .values({
      name,
      chatgptAccountId: bundle.chatgptAccountId,
      planType: "pro",
      accessTokenExpiresAt: bundle.accessTokenExpiresAt,
      ...seal(
        testConfig().secretEncryptionKey,
        JSON.stringify(bundle),
        codexAccountAad(name),
      ),
    })
    .run();
}

const loginFor = (r: Run, previous?: string) =>
  app.request(`/internal/runs/${r.run.id}/codex-login`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${r.file.AGENT_TOKEN}`,
      ...(previous && { "x-sky-previous-fingerprint": previous }),
    },
  });

test("a billing switch waits for active work to finish", async () => {
  connectFixture("team-a");
  connectFixture("team-b");
  const envId = readyEnv({ runtime: "codex", codexAccount: "team-a" });
  const path = `/v1/environments/${envId}/codex-account`;
  const change = (account: string | null) => call("PUT", path, { account });
  const first = await launched(envId);
  expect((await change("team-b")).status).toBe(409);
  expect((await change("team-a")).status).toBe(200);
  expect(await (await loginFor(first)).json()).toMatchObject({
    accountName: "team-a",
  });
  await start(first);
  expect((await change(null)).status).toBe(409);
  await finish(first, "done");
  expect((await change("team-b")).status).toBe(200);
  const next = await launched(envId, first.agent.id);
  expect(await (await loginFor(next)).json()).toMatchObject({
    accountName: "team-b",
    resumeAllowed: false,
  });
});

test("a subscription stays bound to its run, resumes the same account and stops on disconnect", async () => {
  connectFixture("team-a");
  const envId = readyEnv({ runtime: "codex", codexAccount: "team-a" });
  const first = await launched(envId);
  expect(first.file.SKY_CODEX_ACCOUNT).toBe("team-a");
  expect(JSON.stringify(first.file)).not.toContain("short-lived-fixture");
  const response = await loginFor(first);
  expect(response.status).toBe(200);
  expect(response.headers.get("cache-control")).toBe("no-store");
  expect(await response.json()).toEqual({
    type: "chatgptAuthTokens",
    accountName: "team-a",
    chatgptAccountId: "fixture-workspace",
    accessToken: "short-lived-fixture",
    chatgptPlanType: "pro",
    tokenFingerprint: expect.stringMatching(/^[a-f0-9]{64}$/),
    resumeAllowed: false,
  });
  await start(first);
  expect((await loginFor(first)).status).toBe(403);
  await finish(first, "done");
  expect((await loginFor(first, "0".repeat(64))).status).toBe(403);
  const next = await launched(envId, first.agent.id);
  expect(await (await loginFor(next)).json()).toMatchObject({
    resumeAllowed: true,
  });
  expect((await call("DELETE", "/v1/codex-accounts/team-a")).status).toBe(200);
  expect((await loginFor(next)).status).toBe(403);
  expect(logs.join(" ")).not.toMatch(
    /short-lived-fixture|private-refresh-fixture/,
  );
});

test.each([false, true])(
  "subscription reset applies only to the original connection (replaced %s)",
  async (replaced) => {
    connectFixture("team-a");
    const r = await launched(
      readyEnv({ runtime: "codex", codexAccount: "team-a" }),
    );
    await start(r);
    if (replaced)
      db.update(codexAccounts)
        .set({ connectedAt: new Date(Date.now() + 1000).toISOString() })
        .run();
    const reset = new Date(Date.now() + 3600000).toISOString();
    await fail(
      r,
      `codex_unavailable: ChatGPT account reached its usage limit, resets at ${reset}`,
    );
    expect(db.select().from(codexAccounts).get()?.limitedUntil).toBe(
      replaced ? null : reset,
    );
  },
);

test("a startup key stays available when the run selects Codex", async () => {
  const envId = readyEnv();
  await selectOpenAI(envId);
  const r = await launched(envId, undefined, "go", { SKY_RUNTIME: "codex" });
  const remove = () =>
    call(
      "DELETE",
      `/v1/environments/${envId}/secrets/SKY_CODEX_OPENAI_API_KEY`,
    );
  const replacement = await call(
    "PUT",
    `/v1/environments/${envId}/secrets/SKY_CODEX_OPENAI_API_KEY`,
    { value: "replacement-fixture" },
  );
  expect(replacement.status).toBe(409);
  expect((await remove()).status).toBe(409);
  expect(await (await loginFor(r)).json()).toEqual({
    type: "apiKey",
    apiKey: DIRECT_KEY,
  });
  await start(r);
  await finish(r, "done");
  expect((await remove()).ok).toBe(true);
});

test("a reconnected subscription starts fresh with the last available summary", async () => {
  connectFixture("team-a");
  const envId = readyEnv({ runtime: "codex", codexAccount: "team-a" });
  const first = await launched(envId);
  await start(first, "earlier-session");
  await finish(first, "Finished the first section.");
  db.update(codexAccounts).set({ connectedAt: new Date().toISOString() }).run();
  const next = await launched(envId, first.agent.id, "continue");
  expect(next.session?.env).not.toHaveProperty("SESSION_ID");
  expect(next.prompt).toContain("Finished the first section.");
  expect(next.prompt).toContain("continue");
  expect(await (await loginFor(next)).json()).toMatchObject({
    resumeAllowed: false,
  });
});

test("an API key cannot change while a Codex run is starting", async () => {
  const envId = readyEnv({ runtime: "codex" });
  await selectOpenAI(envId);
  const r = await launched(envId);
  const replace = () =>
    call("PUT", `/v1/environments/${envId}/secrets/SKY_CODEX_OPENAI_API_KEY`, {
      value: "replacement-fixture",
    });
  expect((await replace()).status).toBe(409);
  expect(await (await loginFor(r)).json()).toEqual({
    type: "apiKey",
    apiKey: DIRECT_KEY,
  });
  await start(r);
  await finish(r, "done");
  expect((await replace()).status).toBe(200);
});

test("explicit key billing is only available during startup and never for renewal", async () => {
  const envId = readyEnv({ runtime: "codex" });
  await selectOpenAI(envId);
  const r = await launched(envId);
  expect((await loginFor(r, "0".repeat(64))).status).toBe(403);
  expect(await (await loginFor(r)).json()).toEqual({
    type: "apiKey",
    apiKey: DIRECT_KEY,
  });
  await start(r);
  expect((await loginFor(r)).status).toBe(403);
  expect(logs.join(" ")).not.toContain(DIRECT_KEY);
});

test("an unavailable subscription cannot fall back to a stored API key or gateway", async () => {
  const envId = readyEnv({ runtime: "codex", codexAccount: "disconnected" });
  await setGatewayKey(envId);
  await setSecret(envId, "SKY_CODEX_OPENAI_API_KEY", DIRECT_KEY);
  expect(await refused(envId)).toMatch(/^codex_unavailable: /);
  expect(wire.sessions).toHaveLength(0);
  expect(db.select().from(runs).all()).toHaveLength(1);
});

test("an admin can check accounts without caching the list or logging a login id", async () => {
  const accounts = await call("GET", "/v1/codex-accounts");
  expect(accounts.status).toBe(200);
  expect(accounts.headers.get("cache-control")).toBe("no-store");
  expect(await accounts.json()).toEqual({ data: [] });
  const poll = await call(
    "POST",
    "/v1/codex-accounts/work/login/private-id/poll",
  );
  expect(poll.status).toBe(404);
  expect(logs.join("\n")).not.toContain("private-id");
});

// --- Codex launches -------------------------------------------------------------------------------

test("a Codex launch with every subscription limited and the fallback off never resolves a Claude credential", async () => {
  const envId = readyEnv({
    claudeCredential: "pool",
    claudeFallback: "none",
    runtime: "codex",
  });
  for (const name of ["default", "personal"]) {
    markLimited(db, name, new Date(Date.now() + 3_600_000));
  }
  await setGatewayKey(envId);
  await selectOpenAI(envId);
  const r = await launched(envId);
  expect(r.file.SKY_RUNTIME).toBe("codex");
  expect(r.file.SKY_CODEX_AUTH).toBe("api-key");
  expect(r.file).not.toHaveProperty("AI_GATEWAY_API_KEY");
  expect(r.file).not.toHaveProperty("SKY_CODEX_OPENAI_API_KEY");
  expect(JSON.stringify(r.file)).not.toContain(DIRECT_KEY);
  expect(JSON.stringify(r.file)).not.toContain(GATEWAY_KEY);
  expect(r.file).not.toHaveProperty("SKY_CLAUDE_AUTH");
  expect(r.file).not.toHaveProperty("CLAUDE_CODE_OAUTH_TOKEN");
  expect(r.file).not.toHaveProperty("SKY_CLAUDE_API_KEY");
  const text = JSON.stringify(r.file);
  for (const value of [DEFAULT_TOKEN, PERSONAL_TOKEN, API_KEY]) {
    expect(text).not.toContain(value);
  }
  expect(runRow(r.run.id)).toMatchObject({
    runtime: "codex",
    claudeCredential: null,
  });
});

test("the SKY_RUNTIME secret still picks Codex for an environment with no stored runtime", async () => {
  const envId = readyEnv();
  await selectOpenAI(envId);
  expect(
    (
      await call("PUT", `/v1/environments/${envId}/secrets/SKY_RUNTIME`, {
        value: "codex",
      })
    ).status,
  ).toBe(200);
  const r = await launched(envId);
  expect(r.file.SKY_RUNTIME).toBe("codex");
  expect(r.file).not.toHaveProperty("SKY_CLAUDE_AUTH");
});

test("the stored runtime goes to the runner over the SKY_RUNTIME secret", async () => {
  const envId = readyEnv({ runtime: "claude-code" });
  await setGatewayKey(envId);
  expect(
    (
      await call("PUT", `/v1/environments/${envId}/secrets/SKY_RUNTIME`, {
        value: "codex",
      })
    ).status,
  ).toBe(200);
  const r = await launched(envId);
  expect(r.file.SKY_RUNTIME).toBe("claude-code");
  expect(r.file.SKY_CLAUDE_AUTH).toBe("oauth");
});

test("a Codex launch on a sprite without Codex installs it before the runner starts", async () => {
  const envId = readyEnv({ runtime: "codex" });
  await selectOpenAI(envId);
  const base = wire.exec;
  const ensures: string[] = [];
  wire.exec = (argv, sprite) => {
    if (argv[0] === "sh" && argv[2]?.includes("npm install")) {
      ensures.push(argv[2]);
      // the binary was missing, and npm put the pinned version in
      return { exitCode: 3 };
    }
    return base(argv, sprite);
  };
  await launched(envId);
  expect(ensures).toHaveLength(1);
  expect(ensures[0]).toContain("@openai/codex@0.172.0");
  expect(ensures[0]).toContain("/opt/sky");
  const order = wire.calls.filter(
    (line) => line.includes("npm install") || line.startsWith("session "),
  );
  expect(order[0]).toContain("npm install");
  expect(order[1]).toMatch(/^session /);
});

test("a Codex launch whose install fails fails the run naming why, before any runner", async () => {
  const envId = readyEnv({ runtime: "codex" });
  await selectOpenAI(envId);
  const base = wire.exec;
  wire.exec = (argv, sprite) =>
    argv[0] === "sh" && argv[2]?.includes("npm install")
      ? { exitCode: 1, stderr: "npm ERR! network unreachable\n" }
      : base(argv, sprite);
  const error = await refused(envId);
  expect(error).toMatch(/^codex_unavailable: /);
  expect(error).toContain("installing Codex 0.172.0 failed");
  expect(error).toContain("network unreachable");
  expect(error.endsWith(`sky env set-runtime ${envId} claude-code`)).toBe(true);
  expect(wire.sessions).toHaveLength(0);
});

test("a Codex install exec that fails for the sprite's sake is not codex_unavailable: the run fails launch_failed and the gone sprite fails the environment", async () => {
  const envId = readyEnv({ runtime: "codex" });
  await selectOpenAI(envId);
  const base = wire.exec;
  wire.exec = (argv, sprite) => {
    if (argv[0] === "sh" && argv[2]?.includes("npm install")) {
      // the sprite vanishes under the install, and its exec stream ends with no exit frame
      if (sprite) wire.sprites.delete(sprite);
      wire.execDrops = true;
      return { exitCode: 0 };
    }
    return base(argv, sprite);
  };
  const error = await refused(envId);
  expect(error).toMatch(/^launch_failed: /);
  expect(error).not.toContain("codex_unavailable");
  await vi.waitFor(() =>
    expect(
      db.select().from(environments).where(eq(environments.id, envId)).get(),
    ).toMatchObject({ status: "failed", failureStep: "create" }),
  );
  expect(wire.sessions).toHaveLength(0);
});

test("a Codex launch with no direct account fails at once, saying how to fix it", async () => {
  const envId = readyEnv({ runtime: "codex" });
  const error = await refused(envId);
  expect(error).toMatch(/^codex_unavailable: /);
  expect(error).toContain(`sky env set-codex ${envId}`);
  expect(error).toContain(`sky env set-runtime ${envId} claude-code`);
  expect(wire.calls).toEqual([]);
});

test("an fx launch installs the pinned release before the runner starts and hands it the runtime", async () => {
  const envId = readyEnv({ runtime: "fx" });
  await setGatewayKey(envId);
  const base = wire.exec;
  const ensures: string[] = [];
  wire.exec = (argv, sprite) => {
    if (argv[0] === "sh" && argv[2]?.includes("fx-linux-x86_64")) {
      ensures.push(argv[2]);
      return { exitCode: 3 };
    }
    return base(argv, sprite);
  };
  const r = await launched(envId);
  expect(ensures).toHaveLength(1);
  expect(ensures[0]).toContain("v0.0.20");
  expect(r.file.SKY_RUNTIME).toBe("fx");
  expect(r.file.AI_GATEWAY_API_KEY).toBe(GATEWAY_KEY);
  expect(r.file.SKY_CLAUDE_AUTH).toBeUndefined();
});

test("an fx launch whose install fails fails the run fx_unavailable, naming the way back to Claude Code", async () => {
  const envId = readyEnv({ runtime: "fx" });
  await setGatewayKey(envId);
  const base = wire.exec;
  wire.exec = (argv, sprite) =>
    argv[0] === "sh" && argv[2]?.includes("fx-linux-x86_64")
      ? { exitCode: 1, stderr: "fx 0.0.20 checksum mismatch\n" }
      : base(argv, sprite);
  const error = await refused(envId);
  expect(error).toMatch(/^fx_unavailable: /);
  expect(error).toContain("checksum mismatch");
  expect(error.endsWith(`sky env set-runtime ${envId} claude-code`)).toBe(true);
  expect(wire.sessions).toHaveLength(0);
});

test("an fx launch in an environment with no gateway key fails at once, saying how to fix it", async () => {
  const envId = readyEnv({ runtime: "fx" });
  const error = await refused(envId);
  expect(error).toMatch(/^fx_unavailable: /);
  expect(error).toContain("AI_GATEWAY_API_KEY");
  expect(error).toContain(`sky env set-runtime ${envId} claude-code`);
  expect(wire.calls).toEqual([]);
});

// --- set-runtime ---------------------------------------------------------------------------------

test("Codex rejects a gateway key and never opts in to direct billing by key presence", async () => {
  const envId = readyEnv();
  const res = await call("PUT", `/v1/environments/${envId}/runtime`, {
    runtime: "codex",
  });
  expect(res.status).toBe(409);
  const body = (await res.json()) as {
    error: { code: string; message: string };
  };
  expect(body.error.code).toBe("codex_auth_missing");
  expect(body.error.message).toContain(`sky env set-codex ${envId}`);
  await setGatewayKey(envId);
  await setSecret(envId, "SKY_CODEX_OPENAI_API_KEY", DIRECT_KEY);
  const blocked = await call("PUT", `/v1/environments/${envId}/runtime`, {
    runtime: "codex",
  });
  expect(blocked.status).toBe(409);
  expect(await blocked.json()).toMatchObject({
    error: { code: "codex_gateway_unsupported" },
  });
  expect(
    db.select().from(environments).where(eq(environments.id, envId)).get()
      ?.runtime,
  ).toBeNull();
});

test("a project key and a gateway key cannot select Codex API billing", async () => {
  const envId = readyEnv({ runtime: "fx" });
  await setGatewayKey(envId);
  await setSecret(envId, "OPENAI_API_KEY", "project-only-fixture");
  const path = `/v1/environments/${envId}/codex-account`;
  const response = await call("PUT", path, { account: "api-key" });
  expect(response.status).toBe(409);
  expect(await response.json()).toMatchObject({
    error: { code: "codex_api_key_missing" },
  });
  const current = await call("GET", `/v1/environments/${envId}`);
  expect(await current.json()).toMatchObject({
    runtime: "fx",
    codexAccount: null,
  });
  expect(wire.sessions).toHaveLength(0);
});

test("a failed account change keeps the selection until explicitly cleared", async () => {
  const envId = readyEnv({ runtime: "codex" });
  await selectOpenAI(envId);
  const path = `/v1/environments/${envId}/codex-account`;
  const missing = await call("PUT", path, { account: "not-connected" });
  expect(missing.status).toBe(404);
  expect(await missing.json()).toMatchObject({
    error: { code: "unknown_codex_account" },
  });
  const current = await call("GET", `/v1/environments/${envId}`);
  expect(await current.json()).toMatchObject({
    runtime: "codex",
    codexAccount: "api-key",
  });
  const cleared = await call("PUT", path, { account: null });
  expect(cleared.status).toBe(200);
  expect(await cleared.json()).toMatchObject({
    runtime: "codex",
    codexAccount: null,
  });
  expect(await refused(envId)).toContain("sky env set-codex");
  expect(wire.sessions).toHaveLength(0);
});

test("switching to Codex installs it on the live sprite, stores the runtime and shows it", async () => {
  const envId = readyEnv();
  await selectOpenAI(envId);
  const before = wire.calls.length;
  const res = await call("PUT", `/v1/environments/${envId}/runtime`, {
    runtime: "codex",
  });
  expect(res.status).toBe(200);
  expect(await res.json()).toMatchObject({ id: envId, runtime: "codex" });
  const made = wire.calls.slice(before);
  // one exec, the pinned install, and nothing that reprovisions or touches a worktree
  expect(made).toHaveLength(1);
  expect(made[0]).toContain("@openai/codex@0.172.0");
  expect(made.join("\n")).not.toMatch(/worktree|rm -rf|checkpoint|create /);
  const shown = await call("GET", `/v1/environments/${envId}`);
  expect(await shown.json()).toMatchObject({ runtime: "codex" });
});

test("switching back to Claude Code needs no gateway key and no sprite work", async () => {
  const envId = readyEnv({ runtime: "codex" });
  const res = await call("PUT", `/v1/environments/${envId}/runtime`, {
    runtime: "claude-code",
  });
  expect(res.status).toBe(200);
  expect(await res.json()).toMatchObject({ runtime: "claude-code" });
  expect(wire.calls).toEqual([]);
});

test("a switch that can't install Codex leaves the runtime as it was", async () => {
  const envId = readyEnv();
  await selectOpenAI(envId);
  wire.exec = () => ({ exitCode: 1, stderr: "npm ERR! disk full\n" });
  const res = await call("PUT", `/v1/environments/${envId}/runtime`, {
    runtime: "codex",
  });
  expect(res.status).toBe(502);
  const body = (await res.json()) as {
    error: { code: string; message: string };
  };
  expect(body.error.code).toBe("codex_install_failed");
  expect(body.error.message).toContain("disk full");
  expect(
    db.select().from(environments).where(eq(environments.id, envId)).get()
      ?.runtime,
  ).toBeNull();
});

test("switching to fx is refused without the gateway key, installs the pinned release on the live sprite and stores the runtime", async () => {
  const envId = readyEnv();
  const refusedSwitch = await call("PUT", `/v1/environments/${envId}/runtime`, {
    runtime: "fx",
  });
  expect(refusedSwitch.status).toBe(409);
  expect(
    ((await refusedSwitch.json()) as { error: { message: string } }).error
      .message,
  ).toContain("which fx runs need");
  await setGatewayKey(envId);
  const before = wire.calls.length;
  const res = await call("PUT", `/v1/environments/${envId}/runtime`, {
    runtime: "fx",
  });
  expect(res.status).toBe(200);
  expect(await res.json()).toMatchObject({ id: envId, runtime: "fx" });
  const made = wire.calls.slice(before);
  expect(made).toHaveLength(1);
  expect(made[0]).toContain(
    "vercel-labs/fx/releases/download/v0.0.20/fx-linux-x86_64.tar.gz",
  );
  expect(made[0]).toContain(".sha256");
  expect(made[0]).toContain("/opt/sky/bin/fx");
  expect(made[0]).not.toContain("npm install");
});

const setSecret = async (envId: string, name: string, value: string) =>
  expect(
    (await call("PUT", `/v1/environments/${envId}/secrets/${name}`, { value }))
      .status,
  ).toBe(200);

test("an fx launch with no credential names Google AI Ultra and the gateway key", async () => {
  const envId = readyEnv({ runtime: "fx" });
  const error = await refused(envId);
  expect(error).toMatch(/^fx_unavailable: /);
  expect(error).toContain("FX_GOOGLE_AUTH_JSON (Google AI Ultra");
  expect(error).toContain("GEMINI_API_KEY");
  expect(error).toContain("AI_GATEWAY_API_KEY");
});

test.each([
  [
    "google",
    "AI_GATEWAY_API_KEY",
    /SKY_FX_PROVIDER is google but .*FX_GOOGLE_AUTH_JSON or GEMINI_API_KEY/,
  ],
  [
    "gateway",
    "FX_GOOGLE_AUTH_JSON",
    /SKY_FX_PROVIDER is gateway but .*AI_GATEWAY_API_KEY/,
  ],
  ["Google", "GEMINI_API_KEY", /SKY_FX_PROVIDER is not google or gateway/],
])(
  "an fx launch with SKY_FX_PROVIDER=%s and only %s fails at once, before any sandbox work",
  async (provider, name, message) => {
    const envId = readyEnv({ runtime: "fx" });
    await setSecret(envId, name, "some-credential-value");
    await setSecret(envId, "SKY_FX_PROVIDER", provider);
    expect(await refused(envId)).toMatch(message);
    expect(wire.calls).toEqual([]);
  },
);

test.each(["FX_GOOGLE_AUTH_JSON", "GEMINI_API_KEY"])(
  "an fx launch and a switch to fx take %s in place of the gateway key",
  async (name) => {
    const envId = readyEnv();
    const res = await call("PUT", `/v1/environments/${envId}/runtime`, {
      runtime: "fx",
    });
    expect(res.status).toBe(409);
    expect(
      ((await res.json()) as { error: { message: string } }).error.message,
    ).toContain("FX_GOOGLE_AUTH_JSON (Google AI Ultra");
    const value = name === "GEMINI_API_KEY" ? "gem-key-value" : '{"a":"b"}';
    await setSecret(envId, name, value);
    expect(
      (
        await call("PUT", `/v1/environments/${envId}/runtime`, {
          runtime: "fx",
        })
      ).status,
    ).toBe(200);
    const r = await launched(envId);
    expect(r.file.SKY_RUNTIME).toBe("fx");
    expect(r.file[name]).toBe(value);
    expect(r.file.AI_GATEWAY_API_KEY).toBeUndefined();
  },
);

test("a switch that can't install fx is refused fx_install_failed and leaves the runtime as it was", async () => {
  const envId = readyEnv();
  await setGatewayKey(envId);
  wire.exec = () => ({ exitCode: 1, stderr: "fx 0.0.20 checksum mismatch\n" });
  const res = await call("PUT", `/v1/environments/${envId}/runtime`, {
    runtime: "fx",
  });
  expect(res.status).toBe(502);
  const body = (await res.json()) as {
    error: { code: string; message: string };
  };
  expect(body.error.code).toBe("fx_install_failed");
  expect(body.error.message).toContain("checksum mismatch");
  expect(
    db.select().from(environments).where(eq(environments.id, envId)).get()
      ?.runtime,
  ).toBeNull();
});

test("switching to default stores no runtime, so the environment follows its SKY_RUNTIME secret again", async () => {
  const envId = readyEnv({ runtime: "codex" });
  expect(
    (
      await call("PUT", `/v1/environments/${envId}/secrets/SKY_RUNTIME`, {
        value: "claude-code",
      })
    ).status,
  ).toBe(200);
  const before = wire.calls.length;
  const res = await call("PUT", `/v1/environments/${envId}/runtime`, {
    runtime: null,
  });
  expect(res.status).toBe(200);
  expect(await res.json()).toMatchObject({ id: envId, runtime: null });
  expect(wire.calls.slice(before)).toEqual([]);
  expect(
    db.select().from(environments).where(eq(environments.id, envId)).get()
      ?.runtime,
  ).toBeNull();
  // the secret now decides
  expect((await launched(envId)).file.SKY_RUNTIME).toBe("claude-code");
});

test("an unknown runtime is a 400", async () => {
  const envId = readyEnv();
  const res = await call("PUT", `/v1/environments/${envId}/runtime`, {
    runtime: "gpt",
  });
  expect(res.status).toBe(400);
});

test("a runs key cannot change the runtime, list accounts or select billing", async () => {
  const envId = readyEnv();
  await setGatewayKey(envId);
  const minted = await call("POST", "/v1/keys", {
    name: "ci",
    role: "runs",
    environmentIds: [envId],
  });
  expect(minted.status).toBe(201);
  const { secret } = CreatedApiKey.parse(await minted.json());
  const res = await app.request(`/v1/environments/${envId}/runtime`, {
    method: "PUT",
    headers: {
      Authorization: `Bearer ${secret}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ runtime: "codex" }),
  });
  expect(res.status).toBe(403);
  const headers = {
    Authorization: `Bearer ${secret}`,
    "Content-Type": "application/json",
  };
  const accounts = await app.request("/v1/codex-accounts", { headers });
  expect(accounts.status).toBe(403);
  const selection = await app.request(
    `/v1/environments/${envId}/codex-account`,
    {
      method: "PUT",
      headers,
      body: JSON.stringify({ account: "api-key" }),
    },
  );
  expect(selection.status).toBe(403);
  expect(
    db.select().from(environments).where(eq(environments.id, envId)).get()
      ?.runtime,
  ).toBeNull();
});

test("switching an unknown environment is a 404", async () => {
  const res = await call("PUT", "/v1/environments/env_missing/runtime", {
    runtime: "claude-code",
  });
  expect(res.status).toBe(404);
});

test("switching to Codex on an environment still provisioning stores it with no sprite work", async () => {
  const envId = readyEnv({ status: "provisioning", checkpointId: null });
  await selectOpenAI(envId);
  const before = wire.calls.length;
  const res = await call("PUT", `/v1/environments/${envId}/runtime`, {
    runtime: "codex",
  });
  expect(res.status).toBe(200);
  expect(await res.json()).toMatchObject({ id: envId, runtime: "codex" });
  expect(wire.calls.slice(before)).toEqual([]);
  expect(
    db.select().from(environments).where(eq(environments.id, envId)).get()
      ?.runtime,
  ).toBe("codex");
});

// --- follow-ups after a switch --------------------------------------------------------------------

test("a follow-up after a switch starts a fresh session on the agent's branch, told what came before", async () => {
  const envId = readyEnv();
  await selectOpenAI(envId);
  const first = await launched(envId, undefined, "build the thing");
  await start(first, "claude-session");
  await finish(first, "Built half the thing; the API routes are in.");
  expect(
    db.select().from(agents).where(eq(agents.id, first.agent.id)).get(),
  ).toMatchObject({
    sessionId: "claude-session",
    sessionRuntime: "claude-code",
  });

  expect(
    (
      await call("PUT", `/v1/environments/${envId}/runtime`, {
        runtime: "codex",
      })
    ).status,
  ).toBe(200);
  const next = await launched(envId, first.agent.id, "finish the thing");
  expect(next.session?.env).not.toHaveProperty("SESSION_ID");
  expect(next.file.SKY_RUNTIME).toBe("codex");
  expect(next.prompt).toBe(
    crossRuntimePrompt({
      prompt: "finish the thing",
      from: "claude-code",
      to: "codex",
      branch: `claude/${first.agent.id}`,
      summary: "Built half the thing; the API routes are in.",
    }),
  );
  expect(next.prompt).toMatch(
    /^Note from Sky: this agent's earlier work ran on Claude Code/,
  );
  expect(next.prompt).toContain(`claude/${first.agent.id}`);
  expect(next.prompt).toContain("Built half the thing");
  expect(next.prompt.endsWith("finish the thing")).toBe(true);

  // once the Codex run starts, its session is the one the next Codex follow-up resumes
  await start(next, "codex-thread");
  await finish(next, "Finished it.");
  const third = await launched(envId, first.agent.id, "polish");
  expect(third.session?.env.SESSION_ID).toBe("codex-thread");
  expect(third.prompt).toBe("polish");
});

test("a same-runtime follow-up resumes its session as before", async () => {
  const envId = readyEnv();
  const first = await launched(envId);
  await start(first, "claude-session");
  await finish(first, "done");
  const next = await launched(envId, first.agent.id, "more");
  expect(next.session?.env.SESSION_ID).toBe("claude-session");
  expect(next.prompt).toBe("more");
});

// --- sessions from before runtimes were recorded --------------------------------------------------

/** An agent of `envId` whose session's runtime is unrecorded, like one from before runtimes were recorded. */
async function unrecordedSession(envId: EnvironmentId, summary = "done") {
  const first = await launched(envId);
  await start(first, "old-session");
  await finish(first, summary);
  db.update(agents)
    .set({ sessionRuntime: null, sessionCodexAuth: null })
    .where(eq(agents.id, first.agent.id))
    .run();
  return first.agent.id;
}

const storeRuntime = (envId: EnvironmentId, runtime: Runtime) =>
  db
    .update(environments)
    .set({ runtime })
    .where(eq(environments.id, envId))
    .run();

const setRuntimeSecret = async (envId: EnvironmentId) =>
  expect(
    (
      await call("PUT", `/v1/environments/${envId}/secrets/SKY_RUNTIME`, {
        value: "codex",
      })
    ).status,
  ).toBe(200);

test("with no runtime stored or set, an unrecorded session is resumed, as before", async () => {
  const envId = readyEnv();
  const agentId = await unrecordedSession(envId);
  const next = await launched(envId, agentId, "more");
  expect(next.session?.env.SESSION_ID).toBe("old-session");
  expect(next.prompt).toBe("more");
});

test("an unrecorded session in an environment switched to Codex ran on Claude Code: a fresh session, told so", async () => {
  const envId = readyEnv();
  await selectOpenAI(envId);
  const agentId = await unrecordedSession(envId, "Did the first half.");
  storeRuntime(envId, "codex");
  const next = await launched(envId, agentId, "more");
  expect(next.session?.env).not.toHaveProperty("SESSION_ID");
  expect(next.file.SKY_RUNTIME).toBe("codex");
  expect(next.prompt).toBe(
    crossRuntimePrompt({
      prompt: "more",
      from: "claude-code",
      to: "codex",
      branch: `claude/${agentId}`,
      summary: "Did the first half.",
    }),
  );
});

test("a legacy gateway session starts fresh on direct Codex", async () => {
  const envId = readyEnv();
  await selectOpenAI(envId);
  await setRuntimeSecret(envId);
  const agentId = await unrecordedSession(envId);
  storeRuntime(envId, "codex");
  const next = await launched(envId, agentId, "more");
  expect(next.session?.env).not.toHaveProperty("SESSION_ID");
  expect(next.prompt).toContain("Vercel AI Gateway (legacy)");
  expect(next.prompt.endsWith("more")).toBe(true);
});

test("an unrecorded session from a SKY_RUNTIME=codex environment switched to Claude Code ran on Codex: a fresh session, told so", async () => {
  const envId = readyEnv();
  await selectOpenAI(envId);
  await setRuntimeSecret(envId);
  const agentId = await unrecordedSession(envId, "Did the first half.");
  storeRuntime(envId, "claude-code");
  const next = await launched(envId, agentId, "more");
  expect(next.session?.env).not.toHaveProperty("SESSION_ID");
  expect(next.file.SKY_RUNTIME).toBe("claude-code");
  expect(next.prompt).toBe(
    crossRuntimePrompt({
      prompt: "more",
      from: "codex",
      to: "claude-code",
      branch: `claude/${agentId}`,
      summary: "Did the first half.",
    }),
  );
});

// --- where the runtime comes from -----------------------------------------------------------------

test("a run's SKY_RUNTIME envVar picks Codex for an environment with no stored runtime", async () => {
  const envId = readyEnv();
  await selectOpenAI(envId);
  const r = await launched(envId, undefined, "go", { SKY_RUNTIME: "codex" });
  expect(r.file.SKY_RUNTIME).toBe("codex");
  expect(r.file).not.toHaveProperty("SKY_CLAUDE_AUTH");
  expect(runRow(r.run.id)?.runtime).toBe("codex");
});

test("a run's SKY_RUNTIME envVar beats a conflicting SKY_RUNTIME secret", async () => {
  const envId = readyEnv();
  await setGatewayKey(envId);
  await setRuntimeSecret(envId);
  const r = await launched(envId, undefined, "go", {
    SKY_RUNTIME: "claude-code",
  });
  expect(r.file.SKY_RUNTIME).toBe("claude-code");
  expect(r.file.SKY_CLAUDE_AUTH).toBe("oauth");
});

test("the stored runtime beats both a SKY_RUNTIME envVar and the secret", async () => {
  const envId = readyEnv({ runtime: "claude-code" });
  await setGatewayKey(envId);
  await setRuntimeSecret(envId);
  const r = await launched(envId, undefined, "go", { SKY_RUNTIME: "codex" });
  expect(r.file.SKY_RUNTIME).toBe("claude-code");
  expect(r.file.SKY_CLAUDE_AUTH).toBe("oauth");
});

const AGY_INSTALL = "antigravity.google/cli/install.sh";

test("switching to agy is refused without AGY_OAUTH_TOKEN or GEMINI_API_KEY, installs agy on the live sprite and stores the runtime", async () => {
  const envId = readyEnv();
  const refusedSwitch = await call("PUT", `/v1/environments/${envId}/runtime`, {
    runtime: "agy",
  });
  expect(refusedSwitch.status).toBe(409);
  const message = (
    (await refusedSwitch.json()) as { error: { message: string } }
  ).error.message;
  expect(message).toContain("AGY_OAUTH_TOKEN");
  expect(message).toContain("GEMINI_API_KEY");
  // the gateway key is no agy credential
  await setGatewayKey(envId);
  expect(
    (
      await call("PUT", `/v1/environments/${envId}/runtime`, {
        runtime: "agy",
      })
    ).status,
  ).toBe(409);
  await setSecret(envId, "AGY_OAUTH_TOKEN", "agy-oauth-token-value");
  const before = wire.calls.length;
  const res = await call("PUT", `/v1/environments/${envId}/runtime`, {
    runtime: "agy",
  });
  expect(res.status).toBe(200);
  expect(await res.json()).toMatchObject({ id: envId, runtime: "agy" });
  const made = wire.calls.slice(before);
  expect(made).toHaveLength(1);
  expect(made[0]).toContain(AGY_INSTALL);
  expect(made[0]).toContain("flock -w 600");
  expect(made[0]).toContain("/opt/sky/bin/agy --version");
  expect(made[0]).toContain("--dir /opt/sky/bin");
});

test("a Gemini key alone is enough to switch to agy", async () => {
  const envId = readyEnv();
  await setSecret(envId, "GEMINI_API_KEY", "gem-key-value");
  expect(
    (
      await call("PUT", `/v1/environments/${envId}/runtime`, {
        runtime: "agy",
      })
    ).status,
  ).toBe(200);
});

test("an agy launch takes GEMINI_API_KEY in place of the OAuth token, and a run envVar counts too", async () => {
  const envId = readyEnv({ runtime: "agy" });
  await setSecret(envId, "GEMINI_API_KEY", "gem-key-value");
  const r = await launched(envId);
  expect(r.file.SKY_RUNTIME).toBe("agy");
  expect(r.file.GEMINI_API_KEY).toBe("gem-key-value");
  expect(r.file.AGY_OAUTH_TOKEN).toBeUndefined();
  const viaEnvVar = readyEnv({ runtime: "agy" });
  const second = await launched(viaEnvVar, undefined, "go", {
    AGY_OAUTH_TOKEN: "agy-oauth-var-value",
  });
  expect(second.file.AGY_OAUTH_TOKEN).toBe("agy-oauth-var-value");
});

test("a switch that can't install agy is refused agy_install_failed and leaves the runtime as it was", async () => {
  const envId = readyEnv();
  await setSecret(envId, "GEMINI_API_KEY", "gem-key-value");
  wire.exec = () => ({ exitCode: 1, stderr: "curl: (22) 404\n" });
  const res = await call("PUT", `/v1/environments/${envId}/runtime`, {
    runtime: "agy",
  });
  expect(res.status).toBe(502);
  const body = (await res.json()) as {
    error: { code: string; message: string };
  };
  expect(body.error.code).toBe("agy_install_failed");
  expect(
    db.select().from(environments).where(eq(environments.id, envId)).get()
      ?.runtime,
  ).toBeNull();
});

test("an agy launch installs agy before the runner starts, hands it its credential and no Claude one", async () => {
  const envId = readyEnv({ runtime: "agy" });
  await setSecret(envId, "AGY_OAUTH_TOKEN", "agy-oauth-token-value");
  const base = wire.exec;
  const ensures: string[] = [];
  wire.exec = (argv, sprite) => {
    if (argv[0] === "sh" && argv[2]?.includes(AGY_INSTALL)) {
      ensures.push(argv[2]);
      return { exitCode: 3 };
    }
    return base(argv, sprite);
  };
  const r = await launched(envId);
  expect(ensures).toHaveLength(1);
  expect(r.file.SKY_RUNTIME).toBe("agy");
  expect(r.file.AGY_OAUTH_TOKEN).toBe("agy-oauth-token-value");
  expect(r.file.SKY_CLAUDE_AUTH).toBeUndefined();
  expect(r.file.CLAUDE_CODE_OAUTH_TOKEN).toBeUndefined();
  expect(r.file.SKY_CLAUDE_API_KEY).toBeUndefined();
});

test("an agy environment holding both credentials signs in with the one it is pinned to, and with the token when pinned to none", async () => {
  const withBoth = async (claudeCredential: string | null) => {
    const envId = readyEnv({ runtime: "agy", claudeCredential });
    await setSecret(envId, "AGY_OAUTH_TOKEN", "agy-oauth-token-value");
    await setSecret(envId, "GEMINI_API_KEY", "gem-key-value");
    return (await launched(envId)).file;
  };
  const key = await withBoth("gemini-api-key");
  expect(key.GEMINI_API_KEY).toBe("gem-key-value");
  expect(key.AGY_OAUTH_TOKEN).toBeUndefined();
  const account = await withBoth("google");
  expect(account.AGY_OAUTH_TOKEN).toBe("agy-oauth-token-value");
  expect(account.GEMINI_API_KEY).toBeUndefined();
  // no pin: both go to the runner, which prefers the token as before
  const unpinned = await withBoth(null);
  expect(unpinned.AGY_OAUTH_TOKEN).toBe("agy-oauth-token-value");
  expect(unpinned.GEMINI_API_KEY).toBe("gem-key-value");
});

test.each([
  ["google", "GEMINI_API_KEY", "gem-key-value", "AGY_OAUTH_TOKEN"],
  [
    "gemini-api-key",
    "AGY_OAUTH_TOKEN",
    "agy-oauth-token-value",
    "GEMINI_API_KEY",
  ],
])(
  "an agy environment pinned to %s that holds only %s fails agy_unavailable naming %s, and never signs in with the other",
  async (pin, held, value, missing) => {
    const envId = readyEnv({ runtime: "agy", claudeCredential: pin });
    await setSecret(envId, held, value);
    const error = await refused(envId);
    expect(error).toMatch(/^agy_unavailable: /);
    expect(error).toContain(`assigned ${pin}`);
    expect(error).toContain(`sky secret set ${envId} ${missing}`);
    expect(error).not.toContain(value);
    expect(wire.sessions).toHaveLength(0);
  },
);

test("a pinned agy run is recorded on the credential it signed in with, which runs today and the agent list show, and an unpinned one stays null", async () => {
  const withBoth = async (claudeCredential: string | null) => {
    const envId = readyEnv({ runtime: "agy", claudeCredential });
    await setSecret(envId, "AGY_OAUTH_TOKEN", "agy-oauth-token-value");
    await setSecret(envId, "GEMINI_API_KEY", "gem-key-value");
    return launched(envId);
  };
  const google = await withBoth("google");
  const key = await withBoth("gemini-api-key");
  const unpinned = await withBoth(null);
  expect(runRow(google.run.id)?.claudeCredential).toBe("google");
  expect(runRow(key.run.id)?.claudeCredential).toBe("gemini-api-key");
  expect(runRow(unpinned.run.id)?.claudeCredential).toBeNull();

  const credentials = (
    (await (await call("GET", "/v1/claude-credentials")).json()) as {
      data: { name: string; runsToday: number }[];
    }
  ).data;
  const todays = (name: string) =>
    credentials.find((c) => c.name === name)?.runsToday;
  expect(todays("google")).toBe(1);
  expect(todays("gemini-api-key")).toBe(1);
  expect(todays("default")).toBe(0);

  const agents = (
    (await (await call("GET", "/v1/agents")).json()) as {
      data: { id: string; run: { claudeCredential: string | null } | null }[];
    }
  ).data;
  const credentialOf = (id: AgentId) =>
    agents.find((a) => a.id === id)?.run?.claudeCredential;
  expect(credentialOf(google.agent.id)).toBe("google");
  expect(credentialOf(key.agent.id)).toBe("gemini-api-key");
  expect(credentialOf(unpinned.agent.id)).toBeNull();
});

test("a Claude Code environment still pinned to a Google credential runs on the default subscription", async () => {
  const envId = readyEnv({ claudeCredential: "google" });
  const r = await launched(envId);
  expect(r.file.CLAUDE_CODE_OAUTH_TOKEN).toBe(DEFAULT_TOKEN);
});

test("an agy launch whose install fails fails the run agy_unavailable, naming the way back to Claude Code", async () => {
  const envId = readyEnv({ runtime: "agy" });
  await setSecret(envId, "GEMINI_API_KEY", "gem-key-value");
  const base = wire.exec;
  wire.exec = (argv, sprite) =>
    argv[0] === "sh" && argv[2]?.includes(AGY_INSTALL)
      ? { exitCode: 1, stderr: "installer failed\n" }
      : base(argv, sprite);
  const error = await refused(envId);
  expect(error).toMatch(/^agy_unavailable: /);
  expect(error).toContain("installer failed");
  expect(error.endsWith(`sky env set-runtime ${envId} claude-code`)).toBe(true);
  expect(wire.sessions).toHaveLength(0);
});

test("an agy launch with no credential fails at once, naming both and the way back", async () => {
  const envId = readyEnv({ runtime: "agy" });
  const error = await refused(envId);
  expect(error).toMatch(/^agy_unavailable: /);
  expect(error).toContain("AGY_OAUTH_TOKEN");
  expect(error).toContain("GEMINI_API_KEY");
  expect(error).toContain(`sky env set-runtime ${envId} claude-code`);
  expect(wire.calls).toEqual([]);
});
