import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SpritesClient } from "@fly/sprites";
import { claudeWeights, type Db, environments, migrate, openDb } from "@sky/db";
import { CreatedApiKey, type EnvironmentId } from "@sky/shared";
import { HttpResponse, http } from "msw";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { server } from "../../../test/msw.js";
import { createApp } from "./app.js";
import { PROFILE_URL } from "./claude-email.js";
import type { Config } from "./config.js";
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

test.each([
  {
    case: "a credential left out",
    order: ["default", "personal", "api-key", "api-key:backup"],
    message: 'leaves out "work"',
  },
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
  {
    case: "an empty list",
    order: [],
    message:
      'leaves out "default", "personal", "work", "api-key", "api-key:backup"',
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

test("an API key's weight is set only through the order: its own weight route is a 404 and leaves the ranked weight alone", async () => {
  await putOrder(ALL);
  const put = await call(
    admin,
    "PUT",
    "/v1/claude-credentials/api-key/weight",
    {
      weight: 7,
    },
  );
  expect(put.status).toBe(404);
  const del = await call(
    admin,
    "DELETE",
    "/v1/claude-credentials/api-key/weight",
  );
  expect(del.status).toBe(404);
  expect(storedWeightsByName()["api-key"]).toBe(40);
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
