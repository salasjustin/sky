import { expect, test } from "vitest";
import {
  accountName,
  type Credential,
  displayName,
  grouped,
  heading,
  inOrder,
  isLimited,
  move,
  sameOrder,
  statusOf,
  switchNote,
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

test("credentials come in the order the server gives them, API keys included, as listed when it gives none", () => {
  const ranked = [
    key("api-key", { position: 4 }),
    cred("work", { position: 3 }),
    cred("default (hi@)", { position: 1 }),
    cred("proton", { position: 2 }),
  ];
  expect(inOrder(ranked).map((c) => c.name)).toEqual([
    "default (hi@)",
    "proton",
    "work",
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

test("an API key reads as API key, or API key with its name", () => {
  expect(displayName(key("api-key"))).toBe("API key");
  expect(displayName(key("api-key:backup"))).toBe("API key backup");
  expect(displayName(cred("default (hi@)"))).toBe("default (hi@)");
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

test("the heading names the top row as it is shown: used first with the switch on, preferred with it off", () => {
  const rows = [
    cred("default", { email: "justin@better.giving" }),
    cred("proton"),
  ];
  expect(heading(rows, true)).toEqual({
    name: "justin@better.giving",
    rest: " is used first",
  });
  expect(heading(rows, false)).toEqual({
    name: "justin@better.giving",
    rest: " is preferred",
  });
  // no address is cut from a name the server has no email for
  expect(heading([cred("default (hi@)")], true)).toEqual({
    name: "default (hi@)",
    rest: " is used first",
  });
  // with the switch off an API key is the last resort, so it is never named the preferred one
  expect(heading([key("api-key")], false)).toEqual({
    name: null,
    rest: "Subscriptions are preferred",
  });
  expect(heading([], true)).toEqual({ name: null, rest: "No credentials" });
});

test("the line under the switch follows the switch and names nobody", () => {
  const top = cred("proton", { email: "salasjustin@proton.me" });
  expect(switchNote(top, true)).toBe("Used until it's limited, then the next");
  expect(switchNote(top, false)).toBe(
    "Use is spread by what each has left, and API keys are used only once every subscription is out",
  );
  expect(switchNote(key("api-key"), false)).toContain(
    "only once every subscription is out",
  );
});

test("the order splits into subscriptions, then API keys, each keeping its order", () => {
  const order = [key("api-key:b"), cred("a"), key("api-key"), cred("c")];
  const { subscriptions, apiKeys } = grouped(order);
  expect(subscriptions.map((c) => c.name)).toEqual(["a", "c"]);
  expect(apiKeys.map((c) => c.name)).toEqual(["api-key:b", "api-key"]);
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
