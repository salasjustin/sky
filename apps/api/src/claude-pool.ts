import { claudePool, type Db, runs } from "@sky/db";
import { POOL_CREDENTIAL } from "@sky/shared";
import { eq } from "drizzle-orm";
import {
  type ApiKeyCredit,
  apiKeyAuth,
  apiKeyCredentials,
  type ClaudeAssignment,
  type ClaudeAuth,
  ClaudeCredentialError,
  credentialWeights,
  effectiveWeight,
  limitedUntil,
  subscriptionAuth,
  subscriptionNames,
} from "./claude-credentials.js";
import { storedUsage, type UsageProbe, usageScore } from "./claude-usage.js";
import type { Config } from "./config.js";

/** An environment's pool assignment: the subscriptions it may use, in failover order; null is every one. */
export type PoolAssignment = ClaudeAssignment & { claudePool: string[] | null };

/** Why `pool` can't be set beside `credential` on this server; undefined when it can. */
export function poolProblem(
  config: Config,
  credential: string | null | undefined,
  pool: string[] | null | undefined,
): string | undefined {
  if (!pool) return undefined;
  if (credential !== POOL_CREDENTIAL) {
    return "claudePool lists the subscriptions of a pool; it goes with claudeCredential: pool";
  }
  const held = subscriptionNames(config);
  const unknown = pool.filter((name) => !held.includes(name));
  return unknown.length === 0
    ? undefined
    : `the pool names ${unknown.map((n) => JSON.stringify(n)).join(", ")}, which this server holds no subscription token for; it has: ${held.join(", ") || "none"}`;
}

/**
 * Whether a pool spends its top-ranked credential until it is limited before moving down, with no
 * headroom tie-break; off until set.
 */
export const exhaustsFirst = (db: Db): boolean =>
  db.select().from(claudePool).get()?.exhaustFirst ?? false;

export function setExhaustFirst(db: Db, exhaustFirst: boolean): void {
  const updatedAt = new Date().toISOString();
  db.insert(claudePool)
    .values({ id: 1, exhaustFirst, updatedAt })
    .onConflictDoUpdate({
      target: claudePool.id,
      set: { exhaustFirst, updatedAt },
    })
    .run();
}

/** The subscriptions a pool environment may use, in order; one the server no longer holds is skipped. */
export function poolMembers(config: Config, pool: string[] | null): string[] {
  const held = subscriptionNames(config);
  return pool === null ? held : pool.filter((name) => held.includes(name));
}

/** The credentials a run was tried on, itself and the runs it retries, oldest last. */
export function credentialsTried(db: Db, runId: string): Set<string> {
  const tried = new Set<string>();
  let next: string | null = runId;
  // a chain is at most a run per subscription and one per API key
  for (let i = 0; next !== null && i < 64; i++) {
    const row:
      | { credential: string | null; retryOf: string | null }
      | undefined = db
      .select({ credential: runs.claudeCredential, retryOf: runs.retryOf })
      .from(runs)
      .where(eq(runs.id, next as `run_${string}`))
      .get();
    if (!row) break;
    if (row.credential) tried.add(row.credential);
    next = row.retryOf;
  }
  return tried;
}

/** When the first of `names` to reset is available again; undefined when none is limited. */
export function earliestReset(
  db: Db,
  names: string[],
  now: Date,
): Date | undefined {
  const resets = names
    .map((name) => limitedUntil(db, name, now))
    .filter((d): d is Date => d !== undefined);
  return resets.sort((a, b) => a.getTime() - b.getTime())[0];
}

/**
 * Why a pool has nothing to run on: every subscription in it is at its usage limit, or `refused`
 * by Anthropic, and the earliest limit lifts at the time named. The API key, when set and allowed,
 * is the caller's.
 */
export function poolExhausted(
  db: Db,
  members: string[],
  now: Date,
  detail: string,
  refused: string[] = [],
): ClaudeCredentialError {
  const first = earliestReset(db, members, now);
  const refusedNote =
    refused.length === 0
      ? ""
      : ` or had its token refused (${refused.map((n) => JSON.stringify(n)).join(", ")})`;
  return new ClaudeCredentialError(
    `claude_unavailable: every subscription in this environment's pool is at its usage limit${refusedNote}${first ? `; the earliest resets ${first.toISOString()} (UTC)` : ""}; ${detail}`,
  );
}

/** A credential a pool may pick, with what ranks it. */
type Candidate = {
  name: string;
  /** Its place in the pool's order, the environment's subscriptions first, then the keys. */
  order: number;
  weight: number;
  /** Its headroom, lowest is most; a key's is never compared. */
  score: number;
  isKey: boolean;
};

/**
 * What a pool environment may pick: its subscriptions that aren't limited and whose token the probe
 * didn't find refused, with their stored usage (one never read, or whose last probe failed, ranks
 * after those that were); then, unless its fallback is off, each API key with credit. A key with no
 * stored weight weighs 0, below every subscription.
 */
function candidates(
  deps: { db: Db; config: Config; usage: UsageProbe; credit?: ApiKeyCredit },
  env: PoolAssignment,
  now: Date,
): Candidate[] {
  const { db, config, usage, credit } = deps;
  const weights = credentialWeights(db);
  const members = poolMembers(config, env.claudePool);
  const subscriptions = members
    .map((name, order) => {
      const reading = usage.failedRecently(name, now)
        ? undefined
        : storedUsage(db, name);
      return {
        name,
        order,
        weight: effectiveWeight(name, weights.get(name)),
        score: usageScore(reading, now) ?? 2,
        isKey: false,
      };
    })
    .filter(
      ({ name }) =>
        limitedUntil(db, name, now) === undefined &&
        !usage.refusedRecently(name, now),
    );
  const keys =
    env.claudeFallback === "none"
      ? []
      : apiKeyCredentials(config)
          .filter((name) => !credit?.outOfCredit(name))
          .map((name, i) => ({
            name,
            order: members.length + i,
            weight: effectiveWeight(name, weights.get(name)),
            score: 0,
            isKey: true,
          }));
  return [...subscriptions, ...keys];
}

/**
 * The best candidate. By weight first; then, with `exhaustFirst` off, a subscription before a key and
 * the most headroom; then the pool's order. With it on, headroom is never asked: the top candidate
 * is used until it is limited.
 */
function bestOf(
  candidates: Candidate[],
  exhaustFirst: boolean,
): Candidate | undefined {
  return [...candidates].sort(
    (a, b) =>
      b.weight - a.weight ||
      (exhaustFirst
        ? 0
        : Number(a.isKey) - Number(b.isKey) || a.score - b.score) ||
      a.order - b.order,
  )[0];
}

/**
 * The credential a launch in a pool environment runs on, after probing every member whose reading is stale, limited ones too, so one whose limit has lifted rejoins at once. Of the subscriptions in its pool that
 * aren't limited, and the API keys with credit when the environment's fallback allows them, the
 * highest weight (a subscription with none set weighs 1, a key 0; see `setWeight`, `setOrder`), so
 * a lower weight is used only when every higher one is out. Within a weight, a subscription before
 * a key, then the subscription with the most headroom (the lowest of the larger of its 5-hour and
 * 7-day use), from usage no older than `USAGE_STALE_MS`; ties go to the earlier in the list, and a
 * subscription never probed, or whose last probe failed, ranks after those that answered. With
 * `exhaustsFirst`, headroom is skipped. One whose token the probe found refused is left out, like a
 * limited one. With nothing left, an error naming the earliest reset in UTC.
 */
export async function resolvePoolAuth(
  deps: { db: Db; config: Config; usage: UsageProbe; credit?: ApiKeyCredit },
  env: PoolAssignment,
): Promise<ClaudeAuth> {
  const { db, config, usage, credit } = deps;
  const members = poolMembers(config, env.claudePool);
  if (members.length === 0) {
    throw new ClaudeCredentialError(
      "claude_credential_missing: none of the subscriptions in this environment's pool is held by this server",
    );
  }
  // a limited member is probed too: a probe that shows headroom clears its stored limit
  await Promise.all(members.map((name) => usage.refresh(name)));
  const now = new Date();
  const best = bestOf(
    candidates({ db, config, usage, credit }, env, now),
    exhaustsFirst(db),
  );
  if (best?.isKey) return apiKeyAuth(config, "the pool", credit, best.name);
  if (best) return subscriptionAuth(config, best.name);
  const refused = members.filter((name) => usage.refusedRecently(name, now));
  throw poolExhausted(
    db,
    members,
    now,
    env.claudeFallback === "none"
      ? "this environment's API key fallback is off, so launch again after the reset"
      : apiKeyCredentials(config).length === 0
        ? "this server has no SKY_ANTHROPIC_API_KEY to fall back on, so launch again after the reset"
        : "the Anthropic API keys it falls back on are out of credit, so launch again after the reset",
    refused,
  );
}

/**
 * The credential a pool run that hit its limit goes on to. Candidates are the subscriptions not
 * limited, whose token the probe didn't find refused, and the API keys with credit when the
 * environment's fallback allows them, less whatever the run's chain has tried, so none is tried
 * twice. They rank as at launch (see `resolvePoolAuth`), from the stored usage with no new probe.
 */
export function nextInPool(
  deps: { db: Db; config: Config; usage: UsageProbe; credit?: ApiKeyCredit },
  env: PoolAssignment,
  tried: Set<string>,
  now: Date = new Date(),
): string | undefined {
  return bestOf(
    candidates(deps, env, now).filter(({ name }) => !tried.has(name)),
    exhaustsFirst(deps.db),
  )?.name;
}
