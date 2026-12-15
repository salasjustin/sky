import { expect, test } from "vitest";
import {
  apiKeyCredential,
  apiKeyNameOf,
  ClaudeCredentialList,
  ClaudeCredentialName,
  ClaudeOrderInput,
  ClaudePoolInput,
  ClaudeRenewalInput,
  ClaudeSubscriptionName,
  CredentialProvider,
  GATEWAY_CREDENTIAL,
  GEMINI_KEY_CREDENTIAL,
  GOOGLE_CREDENTIAL,
  isApiKeyCredential,
  isEnvironmentHeldCredential,
  isGeminiCredential,
  isKeyCredential,
  weightForPosition,
} from "./claude-credential.js";
import { Environment } from "./environment.js";

const env = {
  id: "env_1",
  name: "kru",
  repo: "ap-justin/kru",
  setup: "pnpm install",
  status: "ready",
  spriteName: "sky-kru",
  checkpointId: "cp_abc",
  statusChangedAt: "2026-12-06T10:00:00.000Z",
};

test("pool is reserved and can't be a subscription name or a pool member", () => {
  expect(ClaudeSubscriptionName.safeParse("pool").success).toBe(false);
  const parsed = Environment.safeParse({
    ...env,
    claudeCredential: "pool",
    claudePool: ["work", "pool"],
  });
  expect(parsed.error?.issues.map((issue) => issue.path)).toEqual([
    ["claudePool", 1],
  ]);
});

test("default is a pool member", () => {
  expect(
    Environment.parse({
      ...env,
      claudeCredential: "pool",
      claudePool: ["default", "work"],
    }).claudePool,
  ).toEqual(["default", "work"]);
});

test("pool is an assignment", () => {
  expect(ClaudeCredentialName.parse("pool")).toBe("pool");
  expect(
    Environment.parse({ ...env, claudeCredential: "pool" }).claudeCredential,
  ).toBe("pool");
});

test.each([
  { label: "a token", name: "sk-ant-oat01-abc" },
  { label: "a 65-character name", name: "a".repeat(65) },
])("rejects $label as a subscription and as a credential name", ({ name }) => {
  expect(ClaudeSubscriptionName.safeParse(name).success).toBe(false);
  expect(ClaudeCredentialName.safeParse(name).success).toBe(false);
});

test("an invalid credential name lists every kind of name", () => {
  expect(
    ClaudeCredentialName.safeParse("Default").error?.issues[0]?.message,
  ).toBe(
    "expected a credential name: a subscription (lowercase letters, digits, _), default, pool, api-key, api-key:<name>, google or gemini-api-key",
  );
});

test("the Google credentials are names an environment can be assigned, google is reserved, and the key counts as a key", () => {
  for (const name of [GOOGLE_CREDENTIAL, GEMINI_KEY_CREDENTIAL]) {
    expect(ClaudeCredentialName.safeParse(name).success).toBe(true);
    expect(isGeminiCredential(name)).toBe(true);
  }
  expect(ClaudeSubscriptionName.safeParse("google").success).toBe(false);
  expect(isKeyCredential(GEMINI_KEY_CREDENTIAL)).toBe(true);
  expect(isKeyCredential("api-key:backup")).toBe(true);
  expect(isKeyCredential(GOOGLE_CREDENTIAL)).toBe(false);
  expect(isKeyCredential("personal")).toBe(false);
});

test("a renewal day is a day of the month, 1 to 31", () => {
  for (const day of [1, 17, 31]) {
    expect(ClaudeRenewalInput.safeParse({ day }).success).toBe(true);
  }
  for (const day of [0, 32, 1.5, "6"]) {
    expect(ClaudeRenewalInput.safeParse({ day }).success).toBe(false);
  }
  expect(ClaudeRenewalInput.safeParse({ day: 6, extra: 1 }).success).toBe(
    false,
  );
});

test("the plain API key stays api-key and a named one is api-key:<name>", () => {
  expect(apiKeyCredential("default")).toBe("api-key");
  expect(apiKeyCredential("backup")).toBe("api-key:backup");
  expect(apiKeyNameOf("api-key")).toBe("default");
  expect(apiKeyNameOf("api-key:backup")).toBe("backup");
  expect(apiKeyNameOf("work")).toBeUndefined();
  expect(isApiKeyCredential("api-key:backup")).toBe(true);
  expect(isApiKeyCredential("api-keys")).toBe(false);
});

test("an environment can be assigned a named API key", () => {
  expect(ClaudeCredentialName.parse("api-key:backup")).toBe("api-key:backup");
  expect(ClaudeCredentialName.safeParse("api-key:Backup").success).toBe(false);
  expect(ClaudeCredentialName.safeParse("api-key:").success).toBe(false);
});

test("the gateway is an environment-held key, but not an assignable Claude credential", () => {
  expect(CredentialProvider.parse("gateway")).toBe("gateway");
  expect(isEnvironmentHeldCredential(GATEWAY_CREDENTIAL)).toBe(true);
  expect(isEnvironmentHeldCredential(GEMINI_KEY_CREDENTIAL)).toBe(true);
  expect(isEnvironmentHeldCredential("personal")).toBe(false);
  expect(isKeyCredential(GATEWAY_CREDENTIAL)).toBe(true);
  expect(ClaudeCredentialName.safeParse(GATEWAY_CREDENTIAL).success).toBe(
    false,
  );
});

test.each([
  { total: 1, weights: [100] },
  { total: 2, weights: [100, 50] },
  { total: 3, weights: [100, 67, 33] },
  { total: 4, weights: [100, 75, 50, 25] },
  { total: 5, weights: [100, 80, 60, 40, 20] },
])(
  "the $total ranked credentials weigh $weights from the top",
  ({ total, weights }) => {
    expect(
      Array.from({ length: total }, (_, index) =>
        weightForPosition(index, total),
      ),
    ).toEqual(weights);
  },
);

test("every one of 200 ranked credentials weighs at least 1", () => {
  const weights = Array.from({ length: 200 }, (_, index) =>
    weightForPosition(index, 200),
  );
  expect(weights[0]).toBe(100);
  expect(weights[199]).toBe(1);
  expect(Math.min(...weights)).toBe(1);
});

test.each([
  { label: "an index past the last row", index: 3, total: 3 },
  { label: "a negative index", index: -1, total: 3 },
  { label: "a fractional index", index: 0.5, total: 3 },
  { label: "no rows", index: 0, total: 0 },
])("weightForPosition throws for $label", ({ index, total }) => {
  expect(() => weightForPosition(index, total)).toThrow(RangeError);
});

test("an order names subscriptions and API keys from the top", () => {
  expect(
    ClaudeOrderInput.parse({ order: ["work", "api-key:backup", "api-key"] }),
  ).toEqual({ order: ["work", "api-key:backup", "api-key"] });
});

test.each([
  { label: "an empty order", body: { order: [] } },
  { label: "an unknown field", body: { order: ["work"], exhaustFirst: true } },
])("an order rejects $label", ({ body }) => {
  expect(ClaudeOrderInput.safeParse(body).success).toBe(false);
});

test("an order that names a credential twice says which", () => {
  expect(
    ClaudeOrderInput.safeParse({ order: ["work", "api-key", "work"] }).error
      ?.issues[0]?.message,
  ).toBe("the order names work more than once; list each credential once");
});

test("the pool setting takes exhaustFirst and nothing else", () => {
  expect(ClaudePoolInput.parse({ exhaustFirst: true })).toEqual({
    exhaustFirst: true,
  });
  expect(ClaudePoolInput.safeParse({}).success).toBe(false);
  expect(ClaudePoolInput.safeParse({ exhaustFirst: "yes" }).success).toBe(
    false,
  );
  expect(
    ClaudePoolInput.safeParse({ exhaustFirst: false, order: [] }).success,
  ).toBe(false);
});

const apiKey = {
  name: "api-key",
  kind: "api-key",
  environments: [],
  limitedUntil: null,
  runsToday: 0,
};

test("a list from before ranking reads as unranked with exhaustFirst off", () => {
  const list = ClaudeCredentialList.parse({ data: [apiKey] });
  expect(list.exhaustFirst).toBe(false);
  expect(list.data[0]?.position).toBeNull();
  expect(list.data[0]?.weight).toBeNull();
});

test("a ranked API key carries its position and weight", () => {
  const list = ClaudeCredentialList.parse({
    data: [{ ...apiKey, position: 2, weight: 50 }],
    exhaustFirst: true,
  });
  expect(list.exhaustFirst).toBe(true);
  expect(list.data[0]).toMatchObject({ position: 2, weight: 50 });
});

test("the gateway provider parses, while a credential without one defaults to Claude", () => {
  const gateway = ClaudeCredentialList.parse({
    data: [{ ...apiKey, provider: "gateway" }],
  });
  expect(gateway.data[0]?.provider).toBe("gateway");
  const older = ClaudeCredentialList.parse({ data: [apiKey] });
  expect(older.data[0]?.provider).toBe("claude");
});

test.each([0, 1.5])("a position of %s is rejected", (position) => {
  expect(
    ClaudeCredentialList.safeParse({ data: [{ ...apiKey, position }] }).success,
  ).toBe(false);
});

test("a credential's account email is null when a server predating it omits it", () => {
  const list = ClaudeCredentialList.parse({ data: [apiKey] });
  expect(list.data[0]?.email).toBeNull();
  const withEmail = ClaudeCredentialList.parse({
    data: [{ ...apiKey, email: "billing@example.com" }],
  });
  expect(withEmail.data[0]?.email).toBe("billing@example.com");
});
