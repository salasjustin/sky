import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SpritesClient } from "@fly/sprites";
import {
  claudeWeights,
  credentialRenewals,
  type Db,
  environments,
  migrate,
  openDb,
} from "@sky/db";
import { CreatedApiKey, type EnvironmentId } from "@sky/shared";
import { HttpResponse, http } from "msw";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { server } from "../../../test/msw.js";
import { createApp } from "./app.js";
import { PROFILE_URL } from "./claude-email.js";
import { type Config, loadConfig } from "./config.js";
import { spritesToken, stubSprites, testConfig } from "./testing/sprites.js";

let dir: string;
let db: Db;
let app: ReturnType<typeof createApp>;

const buildApp = (over: Partial<Config> = {}) => {
  app = createApp({
    db,
    config: testConfig({
      runnerBundlePath: join(dir, "runner.mjs"),
      claudeOauthToken: "default-subscription-opaque-1",
      claudeOauthTokens: {
        personal: "personal-subscription-opaque-2",
        work: "work-subscription-opaque-3",
      },
      anthropicApiKey: "anthropic-api-key-opaque-4",
      anthropicApiKeys: { backup: "anthropic-api-key-opaque-5" },
      ...over,
    }),
    sprites: new SpritesClient(spritesToken),
    log: () => {},
    nudgeDeliveries: () => {},
    launchWatchMs: 50,
  });
};

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "sky-claude-routes-"));
  writeFileSync(join(dir, "runner.mjs"), "// runner bundle\n");
  db = openDb(":memory:");
  migrate(db);
  stubSprites();
  buildApp();
});
afterEach(() => {
  if (db.$client.open) db.$client.close();
  rmSync(dir, { recursive: true, force: true });
});

const admin = `Bearer ${testConfig().apiKey}`;
const call = (bearer: string, method: string, path: string, body?: unknown) =>
  app.request(path, {
    method,
    headers: {
      ...(bearer ? { Authorization: bearer } : {}),
      ...(body === undefined ? {} : { "Content-Type": "application/json" }),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
const putOrder = (order: unknown, bearer = admin) =>
  call(bearer, "PUT", "/v1/claude-credentials/order", { order });

const storedWeightsByName = () =>
  Object.fromEntries(
    db
      .select({ name: claudeWeights.credential, weight: claudeWeights.weight })
      .from(claudeWeights)
      .all()
      .map(({ name, weight }) => [name, weight]),
  );

const ALL = ["default", "personal", "work", "api-key", "api-key:backup"];

test.each<{
  n: number;
  over: Partial<Config>;
  order: string[];
  weights: Record<string, number>;
}>([
  {
    n: 1,
    over: {
      claudeOauthTokens: {},
      anthropicApiKey: undefined,
      anthropicApiKeys: {},
    },
    order: ["default"],
    weights: { default: 100 },
  },
  {
    n: 2,
    over: { claudeOauthTokens: {}, anthropicApiKeys: {} },
    order: ["api-key", "default"],
    weights: { "api-key": 100, default: 50 },
  },
  {
    n: 3,
    over: { claudeOauthTokens: { personal: "p" }, anthropicApiKeys: {} },
    order: ["personal", "api-key", "default"],
    weights: { personal: 100, "api-key": 67, default: 33 },
  },
  {
    n: 4,
    over: { anthropicApiKeys: {} },
    order: ["work", "default", "api-key", "personal"],
    weights: { work: 100, default: 75, "api-key": 50, personal: 25 },
  },
  {
    n: 5,
    over: {},
    order: ["api-key:backup", "work", "default", "api-key", "personal"],
    weights: {
      "api-key:backup": 100,
      work: 80,
      default: 60,
      "api-key": 40,
      personal: 20,
    },
  },
])(
  "an order of $n credentials writes a weight to each, from 100 at the top down in even steps",
  async ({ over, order, weights }) => {
    buildApp(over);
    const res = await putOrder(order);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ order });
    expect(storedWeightsByName()).toEqual(weights);
  },
);

test("an order that leaves credentials out ranks the ones it names first, and the rest keep their relative order after them", async () => {
  // nothing ranked yet: config order, subscriptions then keys
  const first = await putOrder(["work", "api-key"]);
  expect(first.status).toBe(200);
  const firstOrder = [
    "work",
    "api-key",
    "default",
    "personal",
    "api-key:backup",
  ];
  expect(await first.json()).toEqual({ order: firstOrder });
  expect(positions(await listed())).toEqual(
    Object.fromEntries(firstOrder.map((name, i) => [name, i + 1])),
  );
  // every subscription is stored from its place; the one key nobody ranked stays unranked, below them all
  expect(storedWeightsByName()).toEqual({
    work: 100,
    "api-key": 80,
    default: 60,
    personal: 40,
  });
  // a later partial order moves one row to the top and leaves the others where they stood
  const second = await putOrder(["api-key:backup"]);
  expect(second.status).toBe(200);
  // the named row, then every subscription and the ranked key in their place after it
  expect(storedWeightsByName()).toEqual({
    "api-key:backup": 100,
    work: 80,
    "api-key": 60,
    default: 40,
    personal: 20,
  });
  expect(await second.json()).toEqual({
    order: ["api-key:backup", "work", "api-key", "default", "personal"],
  });
  expect(positions(await listed())).toMatchObject({
    "api-key:backup": 1,
    work: 2,
    "api-key": 3,
    default: 4,
    personal: 5,
  });
});

test("a subscription a partial order left out gets a stored weight below the named row and above every unranked key, and the keys stay unstored", async () => {
  expect((await putOrder(["personal"])).status).toBe(200);
  const data = await listed();
  const weight = (name: string) => data.find((c) => c.name === name)?.weight;
  expect(weight("personal")).toBe(100);
  expect(weight("default")).toBe(80);
  expect(weight("work")).toBe(60);
  // the left-out subscriptions keep their relative order after the named one, and the keys sit below them
  const byPosition = [...data].sort(
    (a, b) => (a.position ?? 0) - (b.position ?? 0),
  );
  expect(byPosition.map((c) => c.name)).toEqual([
    "personal",
    "default",
    "work",
    "api-key",
    "api-key:backup",
  ]);
  // no key was ranked, so none has a stored weight
  expect(weight("api-key")).toBeNull();
  expect(weight("api-key:backup")).toBeNull();
  expect(Object.keys(storedWeightsByName()).sort()).toEqual([
    "default",
    "personal",
    "work",
  ]);
});

test("a key a partial order left out stays unranked, so a subscription added later still sits above it", async () => {
  expect((await putOrder(["work"])).status).toBe(200);
  expect(storedWeightsByName()).toEqual({
    work: 100,
    default: 80,
    personal: 60,
  });
  buildApp({
    claudeOauthTokens: {
      personal: "personal-subscription-opaque-2",
      work: "work-subscription-opaque-3",
      extra: "extra-subscription-opaque-6",
    },
  });
  const at = positions(await listed());
  expect(at.work).toBe(1);
  expect(at.extra).toBeLessThan(at["api-key"] ?? 0);
  expect(at.extra).toBeLessThan(at["api-key:backup"] ?? 0);
});

test("a partial order on a server with rows added since the last order ranks the named first, then the ranked rows, then the new subscription, then the new key", async () => {
  expect(
    (
      await putOrder([
        "api-key:backup",
        "work",
        "default",
        "api-key",
        "personal",
      ])
    ).status,
  ).toBe(200);
  // a subscription and a key arrive with no weight stored
  buildApp({
    claudeOauthTokens: {
      personal: "personal-subscription-opaque-2",
      work: "work-subscription-opaque-3",
      extra: "extra-subscription-opaque-6",
    },
    anthropicApiKeys: {
      backup: "anthropic-api-key-opaque-5",
      spare: "anthropic-api-key-opaque-7",
    },
  });
  const res = await putOrder(["personal"]);
  expect(res.status).toBe(200);
  const whole = [
    "personal",
    "api-key:backup",
    "work",
    "default",
    "api-key",
    "extra",
    "api-key:spare",
  ];
  expect(await res.json()).toEqual({ order: whole });
  expect(positions(await listed())).toEqual(
    Object.fromEntries(whole.map((name, i) => [name, i + 1])),
  );
});

test.each([
  {
    case: "a name the server doesn't hold",
    order: [...ALL, "spare"],
    message: 'names "spare", which this server holds no credential for',
  },
  {
    case: "a name given twice",
    order: [...ALL, "work"],
    message: '"work" more than once',
  },
])(
  "an order with $case is invalid_order naming it, and writes nothing",
  async ({ order, message }) => {
    const res = await putOrder(order);
    expect(res.status).toBe(400);
    const { error } = (await res.json()) as {
      error: { code: string; message: string };
    };
    expect(error.code).toBe("invalid_order");
    expect(error.message).toContain(message);
    expect(storedWeightsByName()).toEqual({});
  },
);

test("an empty order names nothing to rank and is invalid_body", async () => {
  const res = await putOrder([]);
  expect(res.status).toBe(400);
  expect(await res.json()).toMatchObject({ error: { code: "invalid_body" } });
  expect(storedWeightsByName()).toEqual({});
});

test("an order body that isn't a list of names is invalid_body", async () => {
  const res = await call(admin, "PUT", "/v1/claude-credentials/order", {
    order: ALL,
    extra: true,
  });
  expect(res.status).toBe(400);
  expect(await res.json()).toMatchObject({ error: { code: "invalid_body" } });
  expect((await putOrder("default")).status).toBe(400);
});

async function issuedKey() {
  const id = "env_routes" as EnvironmentId;
  db.insert(environments)
    .values({
      id,
      name: id,
      repo: "acme/kru",
      setup: "",
      status: "ready",
      spriteName: "sky-env-routes",
    })
    .run();
  const res = await call(admin, "POST", "/v1/keys", {
    name: "ci",
    role: "runs",
    environmentIds: [id],
  });
  expect(res.status).toBe(201);
  return `Bearer ${CreatedApiKey.parse(await res.json()).secret}`;
}

test("the order and the pool setting are set by the admin key only: an issued key is refused, and no key is unauthorized", async () => {
  const issued = await issuedKey();
  expect((await putOrder(ALL, issued)).status).toBe(403);
  expect((await putOrder(ALL, "")).status).toBe(401);
  const pool = (bearer: string) =>
    call(bearer, "PUT", "/v1/claude-credentials/pool", { exhaustFirst: true });
  expect((await pool(issued)).status).toBe(403);
  expect((await pool("")).status).toBe(401);
  expect(storedWeightsByName()).toEqual({});
  const list = await call(admin, "GET", "/v1/claude-credentials");
  expect(await list.json()).toMatchObject({ exhaustFirst: false });
});

const reversed = [...ALL].reverse();
const asWeights = (order: string[]) =>
  Object.fromEntries(order.map((name, i) => [name, [100, 80, 60, 40, 20][i]]));

test("of two orders sent one after the other, the later is the one in force, whole", async () => {
  await putOrder(ALL);
  await putOrder(reversed);
  expect(storedWeightsByName()).toEqual(asWeights(reversed));
});

test("of two orders sent together, one is in force whole, never a mix of the two", async () => {
  const [a, b] = await Promise.all([putOrder(ALL), putOrder(reversed)]);
  expect([a.status, b.status]).toEqual([200, 200]);
  expect([asWeights(ALL), asWeights(reversed)]).toContainEqual(
    storedWeightsByName(),
  );
});

test("the pool spends credentials by headroom until exhaustFirst is set, and the list shows the setting", async () => {
  const listed = async () =>
    (
      (await (await call(admin, "GET", "/v1/claude-credentials")).json()) as {
        exhaustFirst: boolean;
      }
    ).exhaustFirst;
  expect(await listed()).toBe(false);
  const on = await call(admin, "PUT", "/v1/claude-credentials/pool", {
    exhaustFirst: true,
  });
  expect(on.status).toBe(200);
  expect(await on.json()).toEqual({ exhaustFirst: true });
  expect(await listed()).toBe(true);
  const off = await call(admin, "PUT", "/v1/claude-credentials/pool", {
    exhaustFirst: false,
  });
  expect(await off.json()).toEqual({ exhaustFirst: false });
  expect(await listed()).toBe(false);
  const bad = await call(admin, "PUT", "/v1/claude-credentials/pool", {
    exhaustFirst: "yes",
  });
  expect(bad.status).toBe(400);
  expect(await listed()).toBe(false);
});

type Listed = {
  name: string;
  provider?: string;
  kind?: string;
  renewalDay?: number | null;
  environments?: { id: string; name: string }[];
  usage?: unknown;
  limitedUntil?: string | null;
  outOfCredit?: boolean;
  poolEnvironments?: { id: string; name: string }[];
  weight: number | null;
  position: number | null;
  weightChangedAt: string | null;
};
const listed = async () =>
  (
    (await (await call(admin, "GET", "/v1/claude-credentials")).json()) as {
      data: Listed[];
    }
  ).data;
const positions = (data: Listed[]) =>
  Object.fromEntries(data.map(({ name, position }) => [name, position]));

test("with nothing ranked, every subscription weighs 1 and comes first in config order, then the keys with no weight", async () => {
  const data = await listed();
  expect(data.map(({ name, weight }) => [name, weight])).toEqual([
    ["default", 1],
    ["personal", 1],
    ["work", 1],
    ["api-key", null],
    ["api-key:backup", null],
  ]);
  expect(positions(data)).toEqual({
    default: 1,
    personal: 2,
    work: 3,
    "api-key": 4,
    "api-key:backup": 5,
  });
  expect(data.every((e) => e.weightChangedAt === null)).toBe(true);
});

test("after an order, each credential shows its weight, when it was set, and its place in the order, keys included", async () => {
  const order = ["api-key:backup", "work", "default", "api-key", "personal"];
  const before = Date.now();
  await putOrder(order);
  const data = await listed();
  expect(data.map((e) => e.name)).toEqual(ALL);
  expect(positions(data)).toEqual({
    "api-key:backup": 1,
    work: 2,
    default: 3,
    "api-key": 4,
    personal: 5,
  });
  expect(
    Object.fromEntries(data.map(({ name, weight }) => [name, weight])),
  ).toEqual(asWeights(order));
  for (const { weightChangedAt } of data) {
    expect(Date.parse(String(weightChangedAt))).toBeGreaterThanOrEqual(
      before - 1000,
    );
  }
});

test("a weight set on one subscription moves it up the positions; equal weights go by name", async () => {
  await call(admin, "PUT", "/v1/claude-credentials/work/weight", {
    weight: 5,
  });
  expect(positions(await listed())).toEqual({
    work: 1,
    default: 2,
    personal: 3,
    "api-key": 4,
    "api-key:backup": 5,
  });
});

test("an API key is an ordinary row: its weight route sets and clears a weight like a subscription's", async () => {
  await putOrder(ALL);
  const put = await call(
    admin,
    "PUT",
    "/v1/claude-credentials/api-key/weight",
    { weight: 7 },
  );
  expect(put.status).toBe(200);
  expect(await put.json()).toEqual({
    name: "api-key",
    weight: 7,
    wasSet: true,
  });
  expect(storedWeightsByName()["api-key"]).toBe(7);
  const listedKey = (await listed()).find((c) => c.name === "api-key");
  expect(listedKey).toMatchObject({ weight: 7, kind: "api-key" });
  const del = await call(
    admin,
    "DELETE",
    "/v1/claude-credentials/api-key/weight",
  );
  expect(del.status).toBe(200);
  expect(await del.json()).toMatchObject({ name: "api-key", wasSet: true });
  expect(storedWeightsByName()["api-key"]).toBeUndefined();
  // a key the server doesn't hold is still a 404
  const none = await call(
    admin,
    "PUT",
    "/v1/claude-credentials/api-key:ghost/weight",
    { weight: 7 },
  );
  expect(none.status).toBe(404);
});

const readyEnv = (over: Partial<typeof environments.$inferInsert> = {}) => {
  const id = `env_${Math.random().toString(36).slice(2)}` as EnvironmentId;
  db.insert(environments)
    .values({
      id,
      name: id,
      repo: "acme/kru",
      setup: "",
      status: "ready",
      spriteName: `sky-${id}`,
      checkpointId: "v1",
      ...over,
    })
    .run();
  return id;
};

const putSecret = (envId: string, name: string, value = "opaque-google") =>
  call(admin, "PUT", `/v1/environments/${envId}/secrets/${name}`, { value });

test("the gateway is one row with exactly its Codex and fx secret holders", async () => {
  expect((await listed()).some((c) => c.name === "ai-gateway")).toBe(false);
  const first = readyEnv({ name: "codex-one", runtime: "codex" });
  const second = readyEnv({ name: "fx-two", runtime: "fx" });
  readyEnv({ name: "codex-without-key", runtime: "codex" });
  const claude = readyEnv({ name: "claude-with-key", runtime: "claude-code" });
  expect((await putSecret(first, "AI_GATEWAY_API_KEY")).status).toBe(200);
  expect((await putSecret(first, "SKY_RUNTIME", "claude-code")).status).toBe(
    200,
  );
  expect((await putSecret(second, "AI_GATEWAY_API_KEY")).status).toBe(200);
  expect((await putSecret(claude, "AI_GATEWAY_API_KEY")).status).toBe(200);
  db.insert(credentialRenewals)
    .values({
      credential: "ai-gateway",
      day: 17,
      updatedAt: new Date().toISOString(),
    })
    .run();
  const summary = (await (
    await call(admin, "GET", "/v1/claude-credentials")
  ).json()) as { data: Listed[]; exhaustFirst: boolean };
  console.info(`credential summary: ${JSON.stringify(summary)}`);
  const gateways = summary.data.filter((c) => c.name === "ai-gateway");
  expect(gateways).toHaveLength(1);
  const gateway = gateways[0];
  expect(gateway).toMatchObject({
    kind: "api-key",
    provider: "gateway",
    environments: [
      { id: first, name: "codex-one" },
      { id: second, name: "fx-two" },
    ],
    usage: null,
    limitedUntil: null,
    outOfCredit: false,
    renewalDay: null,
    poolEnvironments: [],
    weight: null,
  });
});

test("the Google account and the Gemini key are rows once an environment holds their secret, with the environments using them", async () => {
  const none = await listed();
  expect(none.map((c) => c.name)).toEqual(ALL);
  expect(none.every((c) => c.provider === "claude")).toBe(true);

  const kru = readyEnv({ name: "kru", runtime: "agy" });
  const other = readyEnv({ name: "other", runtime: "agy" });
  const plain = readyEnv({ name: "plain" });
  expect((await putSecret(kru, "AGY_OAUTH_TOKEN")).status).toBe(200);
  expect((await putSecret(other, "GEMINI_API_KEY")).status).toBe(200);
  // a Claude Code environment holding the secret is not an agy one
  expect((await putSecret(plain, "AGY_OAUTH_TOKEN")).status).toBe(200);

  const data = await listed();
  const google = data.find((c) => c.name === "google");
  const key = data.find((c) => c.name === "gemini-api-key");
  expect(google).toMatchObject({
    kind: "subscription",
    provider: "gemini",
    environments: [{ id: kru, name: "kru" }],
    usage: null,
    limitedUntil: null,
    weight: 1,
    email: null,
  });
  expect(key).toMatchObject({
    kind: "api-key",
    provider: "gemini",
    environments: [{ id: other, name: "other" }],
    usage: null,
    weight: null,
  });
  // after the Claude ones, in the one weighted list
  expect(data.map((c) => c.name)).toEqual([...ALL, "google", "gemini-api-key"]);
  // the account is a subscription by weight, so it sits among them, and the key below every account
  expect(positions(data)).toEqual({
    default: 1,
    google: 2,
    personal: 3,
    work: 4,
    "api-key": 5,
    "api-key:backup": 6,
    "gemini-api-key": 7,
  });
});

test("the Google rows take the order and weights like any other, and an order that leaves them out, as a script written before them does, still works", async () => {
  const kru = readyEnv({ name: "kru", runtime: "agy" });
  await putSecret(kru, "AGY_OAUTH_TOKEN");
  await putSecret(kru, "GEMINI_API_KEY");
  // the Claude rows only: the Google rows keep their relative order after them
  const partial = await putOrder(ALL);
  expect(partial.status).toBe(200);
  expect(await partial.json()).toEqual({
    order: [...ALL, "google", "gemini-api-key"],
  });
  // weights come from the place in all 7 rows; google is a subscription so it is stored, the unranked Gemini key is not
  expect(storedWeightsByName()).toEqual({
    default: 100,
    personal: 86,
    work: 71,
    "api-key": 57,
    "api-key:backup": 43,
    google: 29,
  });
  const order = [
    "gemini-api-key",
    "google",
    "work",
    "default",
    "personal",
    "api-key",
    "api-key:backup",
  ];
  expect((await putOrder(order)).status).toBe(200);
  expect(positions(await listed())).toEqual(
    Object.fromEntries(order.map((name, i) => [name, i + 1])),
  );
  const put = await call(admin, "PUT", "/v1/claude-credentials/google/weight", {
    weight: 100,
  });
  expect(put.status).toBe(200);
  expect(positions(await listed()).google).toBe(1);
});

test("the gateway takes an order and a stored weight like every other key", async () => {
  const kru = readyEnv({ name: "codex-weight", runtime: "codex" });
  await putSecret(kru, "AI_GATEWAY_API_KEY");
  const order = ["ai-gateway", ...ALL];
  const ranked = await putOrder(order);
  expect(ranked.status).toBe(200);
  expect(await ranked.json()).toEqual({ order });
  expect((await listed()).find((c) => c.name === "ai-gateway")).toMatchObject({
    weight: 100,
    position: 1,
    weightChangedAt: expect.any(String),
  });
  const weighted = await call(
    admin,
    "PUT",
    "/v1/claude-credentials/ai-gateway/weight",
    { weight: 7 },
  );
  expect(weighted.status).toBe(200);
  expect(await weighted.json()).toEqual({
    name: "ai-gateway",
    weight: 7,
    wasSet: true,
  });
  expect((await listed()).find((c) => c.name === "ai-gateway")?.weight).toBe(7);
});

test("an environment with no credential set is listed under the default row, and one pinned elsewhere under its own", async () => {
  const plain = readyEnv({ name: "plain" });
  const pinned = readyEnv({ name: "pinned", claudeCredential: "work" });
  const data = await listed();
  const envsOf = (name: string) =>
    data.find((c) => c.name === name)?.environments;
  expect(envsOf("default")).toEqual([{ id: plain, name: "plain" }]);
  expect(envsOf("work")).toEqual([{ id: pinned, name: "pinned" }]);
});

test("a Google row shows the email set for it, and the environments pinned to it", async () => {
  buildApp({ accountEmails: { google: "me@gmail.com" } });
  const kru = readyEnv({ name: "kru", runtime: "agy" });
  await putSecret(kru, "AGY_OAUTH_TOKEN");
  await putSecret(kru, "GEMINI_API_KEY");
  const pin = await call(admin, "PATCH", `/v1/environments/${kru}`, {
    claudeCredential: "gemini-api-key",
  });
  expect(pin.status).toBe(200);
  const data = await listed();
  expect(data.find((c) => c.name === "google")).toMatchObject({
    email: "me@gmail.com",
    environments: [],
  });
  expect(data.find((c) => c.name === "gemini-api-key")).toMatchObject({
    environments: [{ id: kru, name: "kru" }],
  });
});

test("only an environment on the agy runtime can be pinned to a Google credential", async () => {
  const claude = readyEnv({ name: "claude" });
  const res = await call(admin, "PATCH", `/v1/environments/${claude}`, {
    claudeCredential: "google",
  });
  expect(res.status).toBe(400);
  expect(await res.json()).toMatchObject({
    error: { code: "unknown_credential" },
  });
  const created = await call(admin, "POST", "/v1/environments", {
    name: "fresh",
    repo: "acme/kru",
    setup: "true",
    claudeCredential: "gemini-api-key",
  });
  expect(created.status).toBe(400);
  const agy = readyEnv({ name: "agy", runtime: "agy" });
  const ok = await call(admin, "PATCH", `/v1/environments/${agy}`, {
    claudeCredential: "google",
  });
  expect(ok.status).toBe(200);
  expect(await ok.json()).toMatchObject({ claudeCredential: "google" });
});

test("a variable named google can't be a subscription token, while an API key may still be called google", () => {
  const base = {
    SKY_API_KEY: "k".repeat(40),
    SPRITES_TOKEN: "t",
    DATA_DIR: "/d",
    CLAUDE_CODE_OAUTH_TOKEN: "x",
    PUBLIC_BASE_URL: "https://sky.example.com",
    WEBHOOK_SIGNING_KEY: "w".repeat(32),
    SECRET_ENCRYPTION_KEY: Buffer.alloc(32, 7).toString("base64"),
  };
  expect(loadConfig({ ...base, CLAUDE_OAUTH_TOKEN_GOOGLE: "t" })).toEqual({
    ok: false,
    message: expect.stringContaining("CLAUDE_OAUTH_TOKEN_GOOGLE is invalid"),
  });
  for (const variable of [
    "CLAUDE_OAUTH_TOKEN_GOOGLE",
    "CLAUDE_OAUTH_EMAIL_GOOGLE",
  ]) {
    const refused = loadConfig({ ...base, [variable]: "t" });
    expect(refused).toMatchObject({ ok: false });
    if (!refused.ok) {
      expect(refused.message).toContain(`${variable} is invalid`);
      expect(refused.message).toContain('"google"');
    }
  }
  expect(
    loadConfig({
      ...base,
      SKY_ANTHROPIC_API_KEY_GOOGLE: "k",
      SKY_GOOGLE_EMAIL: "me@gmail.com",
      SKY_GEMINI_API_KEY_EMAIL: "key@gmail.com",
    }),
  ).toMatchObject({
    ok: true,
    config: {
      anthropicApiKeys: { google: "k" },
      accountEmails: {
        google: "me@gmail.com",
        "gemini-api-key": "key@gmail.com",
      },
    },
  });
});

test("the gateway alone refuses renewal days, while Google rows still set and clear", async () => {
  const codex = readyEnv({ name: "codex-renewal", runtime: "codex" });
  await putSecret(codex, "AI_GATEWAY_API_KEY");
  db.insert(credentialRenewals)
    .values({
      credential: "ai-gateway",
      day: 17,
      updatedAt: new Date().toISOString(),
    })
    .run();
  for (const method of ["PUT", "DELETE"] as const) {
    const refused = await call(
      admin,
      method,
      "/v1/claude-credentials/ai-gateway/renewal",
      method === "PUT" ? { day: 17 } : undefined,
    );
    expect(refused.status).toBe(400);
    expect(await refused.json()).toMatchObject({
      error: {
        code: "invalid_renewal",
        message: expect.stringContaining(
          "a gateway key has no renewal day to set",
        ),
      },
    });
  }
  expect(db.select().from(credentialRenewals).all()).toEqual([
    { credential: "ai-gateway", day: 17, updatedAt: expect.any(String) },
  ]);
  const agy = readyEnv({ name: "agy-renewal", runtime: "agy" });
  await putSecret(agy, "AGY_OAUTH_TOKEN");
  await putSecret(agy, "GEMINI_API_KEY");
  for (const name of ["google", "gemini-api-key"]) {
    const path = `/v1/claude-credentials/${name}/renewal`;
    expect((await call(admin, "PUT", path, { day: 17 })).status).toBe(200);
    expect((await listed()).find((c) => c.name === name)?.renewalDay).toBe(17);
    expect((await call(admin, "DELETE", path)).status).toBe(200);
    expect(
      (await listed()).find((c) => c.name === name)?.renewalDay,
    ).toBeNull();
  }
});

test("a renewal day is stored per credential, listed, replaced and cleared; admin only", async () => {
  const put = await call(
    admin,
    "PUT",
    "/v1/claude-credentials/personal/renewal",
    { day: 18 },
  );
  expect(put.status).toBe(200);
  expect(await put.json()).toEqual({ name: "personal", renewalDay: 18 });
  expect((await listed()).find((c) => c.name === "personal")).toMatchObject({
    renewalDay: 18,
  });
  expect(
    (await listed()).filter((c) => c.renewalDay !== null).map((c) => c.name),
  ).toEqual(["personal"]);
  // an API key and a Google account renew too
  await call(admin, "PUT", "/v1/claude-credentials/api-key%3Abackup/renewal", {
    day: 31,
  });
  expect(
    (await listed()).find((c) => c.name === "api-key:backup")?.renewalDay,
  ).toBe(31);
  const again = await call(
    admin,
    "PUT",
    "/v1/claude-credentials/personal/renewal",
    { day: 3 },
  );
  expect(await again.json()).toEqual({ name: "personal", renewalDay: 3 });
  const del = await call(
    admin,
    "DELETE",
    "/v1/claude-credentials/personal/renewal",
  );
  expect(del.status).toBe(200);
  expect(await del.json()).toEqual({ name: "personal", renewalDay: null });
  expect(
    (await listed()).find((c) => c.name === "personal")?.renewalDay,
  ).toBeNull();
  // clearing none on file is fine for a credential the server holds
  const none = await call(
    admin,
    "DELETE",
    "/v1/claude-credentials/personal/renewal",
  );
  expect(none.status).toBe(200);
});

test("a renewal day outside 1 to 31, a stray field, or a credential the server doesn't hold is refused", async () => {
  for (const body of [
    { day: 0 },
    { day: 32 },
    { day: 1.5 },
    { day: "5" },
    {},
  ]) {
    const res = await call(
      admin,
      "PUT",
      "/v1/claude-credentials/personal/renewal",
      body,
    );
    expect(res.status).toBe(400);
  }
  const ghost = await call(
    admin,
    "PUT",
    "/v1/claude-credentials/ghost/renewal",
    { day: 5 },
  );
  expect(ghost.status).toBe(404);
  expect(
    (await call(admin, "DELETE", "/v1/claude-credentials/ghost/renewal"))
      .status,
  ).toBe(404);
  const keyed = await call(
    "",
    "PUT",
    "/v1/claude-credentials/personal/renewal",
    { day: 5 },
  );
  expect(keyed.status).toBe(401);
  expect(
    db.$client.prepare("select count(*) as n from credential_renewals").get(),
  ).toEqual({ n: 0 });
});

test("each credential carries its account email: one set in the env, else a subscription's looked-up profile email, else null", async () => {
  const asked: (string | null)[] = [];
  server.use(
    http.get(PROFILE_URL, ({ request }) => {
      asked.push(request.headers.get("authorization"));
      return request.headers.get("authorization") ===
        "Bearer personal-email-opaque"
        ? HttpResponse.json({ account: { email: "me@example.com" } })
        : new HttpResponse(null, { status: 403 });
    }),
  );
  // tokens of their own: lookups the earlier tests' apps started can land during this one
  buildApp({
    claudeOauthToken: "default-email-opaque",
    claudeOauthTokens: {
      personal: "personal-email-opaque",
      work: "work-email-opaque",
    },
    accountEmails: {
      work: "work@example.com",
      "api-key:backup": "backup@example.com",
    },
  });
  const emails = async () => {
    const res = await call(admin, "GET", "/v1/claude-credentials");
    const { data } = (await res.json()) as {
      data: { name: string; email: string | null }[];
    };
    return Object.fromEntries(data.map((e) => [e.name, e.email]));
  };
  // the first list never waits on Anthropic
  expect(await emails()).toEqual({
    default: null,
    personal: null,
    work: "work@example.com",
    "api-key": null,
    "api-key:backup": "backup@example.com",
  });
  await vi.waitFor(async () =>
    expect((await emails()).personal).toBe("me@example.com"),
  );
  // the env's email is never looked up, and neither is an API key's
  expect(asked.filter((a) => a?.includes("email-opaque")).sort()).toEqual([
    "Bearer default-email-opaque",
    "Bearer personal-email-opaque",
  ]);
});
