import { expect, test } from "vitest";
import {
  accountName,
  type Credential,
  displayName,
  inOrder,
  isLimited,
  leftOf,
  leftTone,
  move,
  rowName,
  sameOrder,
  statusOf,
  summaryLabel,
  windowsOf,
} from "./subscriptions.js";

const NOW = new Date(2026, 11, 6, 10, 44, 12).getTime();
const cred = (name: string, over: Partial<Credential> = {}): Credential => ({
  name,
  kind: "subscription",
  email: null,
  limitedUntil: null,
  outOfCredit: false,
  position: null,
  usage: null,
  ...over,
});
const key = (name: string, over: Partial<Credential> = {}) =>
  cred(name, { kind: "api-key", ...over });
const window = (utilization: number, resetsAt: string | null = null) => ({
  utilization,
  resetsAt,
});

test("credentials come in the order the server gives them, every provider's included, as listed when it gives none", () => {
  const ranked = [
    key("api-key", { position: 5 }),
    cred("work", { position: 3 }),
    cred("default (hi@)", { position: 1 }),
    cred("google", { position: 2, provider: "gemini" }),
    key("gemini-api-key", { position: 4, provider: "gemini" }),
  ];
  expect(inOrder(ranked).map((c) => c.name)).toEqual([
    "default (hi@)",
    "google",
    "work",
    "gemini-api-key",
    "api-key",
  ]);
  const unranked = [cred("a"), cred("b"), key("api-key")];
  expect(inOrder(unranked).map((c) => c.name)).toEqual(["a", "b", "api-key"]);
});

test("move takes one item out and puts it at a place, and stays within the list", () => {
  const names = ["a", "b", "c", "d"];
  expect(move(names, 1, 0)).toEqual(["b", "a", "c", "d"]);
  expect(move(names, 0, 3)).toEqual(["b", "c", "d", "a"]);
  expect(move(names, 2, 99)).toEqual(["a", "b", "d", "c"]);
  expect(move(names, 9, 0)).toEqual(names);
  expect(names).toEqual(["a", "b", "c", "d"]);
  expect(sameOrder(names, ["a", "b", "c", "d"])).toBe(true);
  expect(sameOrder(names, ["b", "a", "c", "d"])).toBe(false);
});

test("an API key reads as API key, or API key with its name; the Google rows have their own names", () => {
  expect(displayName(key("api-key"))).toBe("API key");
  expect(displayName(key("api-key:backup"))).toBe("API key backup");
  expect(displayName(cred("default (hi@)"))).toBe("default (hi@)");
  expect(displayName(cred("google", { provider: "gemini" }))).toBe(
    "Google account",
  );
  expect(displayName(key("gemini-api-key", { provider: "gemini" }))).toBe(
    "Gemini API key",
  );
  expect(displayName(key("ai-gateway", { provider: "gateway" }))).toBe(
    "Vercel AI Gateway",
  );
});

test("a credential is shown by its account's email, and by its name while the email is unknown", () => {
  expect(accountName(cred("default", { email: "justin@better.giving" }))).toBe(
    "justin@better.giving",
  );
  expect(accountName(key("api-key", { email: "hi@justinsalas.dev" }))).toBe(
    "hi@justinsalas.dev",
  );
  expect(accountName(cred("default (hi@)"))).toBe("default (hi@)");
  expect(accountName(key("api-key:backup"))).toBe("API key backup");
});

test("a row's name never says API key twice: its tag already does", () => {
  expect(rowName(key("api-key"))).toBe("Default");
  expect(rowName(key("api-key:backup"))).toBe("backup");
  expect(rowName(key("gemini-api-key"))).toBe("Gemini");
  expect(rowName(key("ai-gateway", { provider: "gateway" }))).toBe(
    "Vercel AI Gateway",
  );
  expect(rowName(key("api-key", { email: "hi@justinsalas.dev" }))).toBe(
    "hi@justinsalas.dev",
  );
  expect(rowName(cred("proton", { email: "salasjustin@proton.me" }))).toBe(
    "salasjustin@proton.me",
  );
});

test("a status is available, limited until a moment, or out of credit", () => {
  const until = new Date(2026, 11, 7, 2, 10).toISOString();
  expect(statusOf(cred("a"), NOW)).toEqual({ kind: "available" });
  expect(statusOf(cred("a", { limitedUntil: until }), NOW)).toEqual({
    kind: "limited",
    until: Date.parse(until),
  });
  // a limit that has passed is no limit
  expect(
    statusOf(
      cred("a", { limitedUntil: new Date(NOW - 1000).toISOString() }),
      NOW,
    ),
  ).toEqual({
    kind: "available",
  });
  expect(statusOf(key("api-key", { outOfCredit: true }), NOW)).toEqual({
    kind: "no-credit",
  });
  expect(isLimited(cred("a", { limitedUntil: until }), NOW)).toBe(true);
});

test("usage colour by the share left: 0 and 19 are low, 20 and 79 are mid, 80 and 100 are full", () => {
  expect(leftTone(0)).toBe("low");
  expect(leftTone(19)).toBe("low");
  expect(leftTone(20)).toBe("mid");
  expect(leftTone(79)).toBe("mid");
  expect(leftTone(80)).toBe("full");
  expect(leftTone(100)).toBe("full");
  // 80.4% used rounds to 80% used, which leaves 20: mid
  expect(leftTone(leftOf(window(0.804), NOW))).toBe("mid");
  expect(leftTone(leftOf(window(0.806), NOW))).toBe("low");
  expect(leftTone(leftOf(window(0.2), NOW))).toBe("full");
  expect(leftTone(leftOf(window(0.21), NOW))).toBe("mid");
});

test("the share left is 100 minus the rounded share used, clamped; a window whose reset has passed reads 100% left", () => {
  const past = new Date(NOW - 60_000).toISOString();
  expect(leftOf(window(0.9, past), NOW)).toBe(100);
  expect(leftOf(window(0.9, new Date(NOW + 60_000).toISOString()), NOW)).toBe(
    10,
  );
  expect(leftOf(window(0), NOW)).toBe(100);
  expect(leftOf(window(1), NOW)).toBe(0);
  expect(leftOf(window(1.4), NOW)).toBe(0);
  expect(leftOf(window(-0.2), NOW)).toBe(100);
});

test("an account's windows read as its provider labels them, and an API key or an unreported usage has none", () => {
  const claude = cred("a", {
    usage: { fiveHour: window(1), sevenDay: window(0.61), daily: null },
  });
  expect(windowsOf(claude).map((w) => w.label)).toEqual(["5-hour", "7-day"]);
  const google = cred("google", {
    provider: "gemini",
    usage: { fiveHour: null, sevenDay: null, daily: window(0.47) },
  });
  expect(windowsOf(google).map((w) => w.label)).toEqual(["Daily"]);
  expect(windowsOf(cred("b"))).toEqual([]);
  expect(windowsOf(key("api-key"))).toEqual([]);
});

test("the small summary names each window and what is left, or says the usage isn't reported", () => {
  const claude = cred("a", {
    usage: { fiveHour: window(0.4), sevenDay: window(0.88), daily: null },
  });
  expect(summaryLabel(claude, NOW)).toBe("5-hour 60% left, 7-day 12% left");
  expect(summaryLabel(cred("google", { provider: "gemini" }), NOW)).toBe(
    "Usage not reported",
  );
});
