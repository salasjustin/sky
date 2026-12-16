import type { EnvironmentRow } from "./model.js";
import {
  type Credential,
  inOrder,
  type Provider,
  providerOf,
} from "./subscriptions.js";

export type ProviderMark =
  | { src: string; name: string }
  | { inline: "vercel"; name: string };

/** What an environment's `claudeCredential` holds for the pool, and for the default subscription (stored as null, written as `default`). */
export const POOL = "pool";
export const DEFAULT = "default";

/**
 * Whose accounts an environment can run on: Claude Code's for a plain environment, Google's for agy.
 * Codex and fx take no account from this list, so their names open nothing.
 */
export function providerFor(
  env: Pick<EnvironmentRow, "runtime">,
): Provider | null {
  if (env.runtime === "agy") return "gemini";
  if (env.runtime === "codex" || env.runtime === "fx") return null;
  return "claude";
}

/** The mark a runtime carries on an environment row: Gemini for agy, OpenAI for Codex; Claude Code stays unmarked. */
export function runtimeMark(
  env: Pick<EnvironmentRow, "runtime">,
): { src: string; name: string } | null {
  if (env.runtime === "agy") return { src: "/ui/gemini.svg", name: "agy" };
  if (env.runtime === "codex") return { src: "/ui/openai.svg", name: "Codex" };
  return null;
}

export const markOf = (provider: Provider): ProviderMark =>
  provider === "gemini"
    ? { src: "/ui/gemini.svg", name: "Gemini" }
    : provider === "gateway"
      ? { inline: "vercel", name: "Vercel" }
      : { src: "/ui/claude.svg", name: "Claude" };

/** The credential an environment names for its runs: null is the default subscription, which is what a Claude environment with none set uses. */
export const assignedOf = (env: Pick<EnvironmentRow, "claudeCredential">) =>
  env.claudeCredential ?? DEFAULT;

/** What the control offers: Pool, then every account that fits the environment's runtime, in weight order. */
export type Option =
  | { kind: "pool"; value: typeof POOL }
  | { kind: "account"; value: string; credential: Credential };

export function optionsFor(
  env: Pick<EnvironmentRow, "runtime">,
  creds: Credential[],
): Option[] {
  const provider = providerFor(env);
  if (!provider) return [];
  return [
    { kind: "pool", value: POOL },
    ...inOrder(creds)
      .filter((c) => providerOf(c) === provider)
      .map((credential) => ({
        kind: "account" as const,
        // the default subscription is written as `default`, which the server stores as null
        value: credential.name,
        credential,
      })),
  ];
}

/**
 * Which option is checked: the pool, or the account the environment names. A Claude environment with
 * none set has the default subscription; an agy one has no pin, so none is checked.
 */
export function selectedValue(
  env: Pick<EnvironmentRow, "runtime" | "claudeCredential">,
): string | null {
  if (env.claudeCredential === POOL) return POOL;
  if (providerFor(env) === "gemini") return env.claudeCredential ?? null;
  return assignedOf(env);
}

/**
 * The account an environment is pinned to, for the line under its name: none for the pool, and none
 * for the default subscription, which nothing chose.
 */
export function pinnedOf(
  env: Pick<EnvironmentRow, "runtime" | "claudeCredential">,
  creds: Credential[],
): Credential | null {
  const assigned = env.claudeCredential;
  if (assigned === null || assigned === undefined || assigned === POOL)
    return null;
  return creds.find((c) => c.name === assigned) ?? null;
}

/**
 * The account a run actually ran on, for the line under "Running": only when it isn't the one the
 * environment is pinned to, as when the pinned one had no room and the run fell through to the pool.
 */
export function ranOn(
  env: Pick<EnvironmentRow, "claudeCredential">,
  credential: string | null | undefined,
  creds: Credential[],
): Credential | null {
  if (!credential) return null;
  if (credential === assignedOf(env)) return null;
  return creds.find((c) => c.name === credential) ?? null;
}

/** Whether the pool may reach API key rows: `api-key` is on, `none` is off. */
export const poolUsesKeys = (env: Pick<EnvironmentRow, "claudeFallback">) =>
  env.claudeFallback !== "none";
