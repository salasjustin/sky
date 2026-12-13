import { expect, test } from "vitest";
import {
  optionsFor,
  pinnedOf,
  poolUsesKeys,
  providerFor,
  ranOn,
  runtimeMark,
  selectedValue,
} from "./accounts.js";
import type { Credential } from "./subscriptions.js";

const cred = (name: string, over: Partial<Credential> = {}): Credential => ({
  name,
  kind: "subscription",
  email: null,
  limitedUntil: null,
  outOfCredit: false,
  usage: null,
  ...over,
});

// the weighted list as the Subscriptions page shows it: Claude, Google, then the keys
const creds: Credential[] = [
  cred("work", { position: 1 }),
  cred("proton", { position: 2 }),
  cred("google", { position: 3, provider: "gemini" }),
  cred("default", { position: 4 }),
  cred("api-key", { kind: "api-key", position: 5 }),
  cred("gemini-api-key", {
    kind: "api-key",
    provider: "gemini",
    position: 6,
  }),
];

test("a Claude Code environment is offered Pool, then every Claude account and key in weight order", () => {
  const options = optionsFor({ runtime: null }, creds);
  expect(
    options.map((o) => (o.kind === "pool" ? "pool" : o.credential.name)),
  ).toEqual(["pool", "work", "proton", "default", "api-key"]);
});

test("an agy environment is offered Pool, then the Google account and the Gemini key", () => {
  const options = optionsFor({ runtime: "agy" }, creds);
  expect(
    options.map((o) => (o.kind === "pool" ? "pool" : o.credential.name)),
  ).toEqual(["pool", "google", "gemini-api-key"]);
});

test("Codex and fx take no account from this list, so offer nothing", () => {
  expect(optionsFor({ runtime: "codex" }, creds)).toEqual([]);
  expect(optionsFor({ runtime: "fx" }, creds)).toEqual([]);
  expect(providerFor({ runtime: "codex" })).toBeNull();
});

test("an environment with no account set has the default subscription checked, not the pool", () => {
  expect(selectedValue({ runtime: null, claudeCredential: null })).toBe(
    "default",
  );
  expect(selectedValue({ runtime: "claude-code" })).toBe("default");
  expect(selectedValue({ runtime: null, claudeCredential: "pool" })).toBe(
    "pool",
  );
  expect(selectedValue({ runtime: null, claudeCredential: "proton" })).toBe(
    "proton",
  );
  // agy has no default account: with no pin, none is checked
  expect(selectedValue({ runtime: "agy", claudeCredential: null })).toBeNull();
  expect(selectedValue({ runtime: "agy", claudeCredential: "google" })).toBe(
    "google",
  );
});

test("the line under a name shows a pinned account only: none for the default, none for the pool", () => {
  expect(pinnedOf({ runtime: null, claudeCredential: null }, creds)).toBeNull();
  expect(
    pinnedOf({ runtime: null, claudeCredential: "pool" }, creds),
  ).toBeNull();
  expect(
    pinnedOf({ runtime: null, claudeCredential: "proton" }, creds)?.name,
  ).toBe("proton");
});

test("the account a run is on shows only when it isn't the one the environment is pinned to", () => {
  const pinned = { claudeCredential: "work" };
  expect(ranOn(pinned, "work", creds)).toBeNull();
  expect(ranOn(pinned, "proton", creds)?.name).toBe("proton");
  expect(ranOn(pinned, null, creds)).toBeNull();
  // the default subscription is what an unset environment runs on
  expect(ranOn({ claudeCredential: null }, "default", creds)).toBeNull();
  // a pool has no one account, so the run's own is shown
  expect(ranOn({ claudeCredential: "pool" }, "proton", creds)?.name).toBe(
    "proton",
  );
});

test("only agy and Codex carry a runtime mark; Claude Code stays unmarked", () => {
  expect(runtimeMark({ runtime: "agy" })).toEqual({
    src: "/ui/gemini.svg",
    name: "agy",
  });
  expect(runtimeMark({ runtime: "codex" })).toEqual({
    src: "/ui/openai.svg",
    name: "Codex",
  });
  expect(runtimeMark({ runtime: null })).toBeNull();
  expect(runtimeMark({ runtime: "claude-code" })).toBeNull();
});

test("the pool may use API keys unless the fallback is none", () => {
  expect(poolUsesKeys({ claudeFallback: "api-key" })).toBe(true);
  expect(poolUsesKeys({})).toBe(true);
  expect(poolUsesKeys({ claudeFallback: "none" })).toBe(false);
});
