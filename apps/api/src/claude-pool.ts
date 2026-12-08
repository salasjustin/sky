import { claudePool, type Db, runs } from "@sky/db";
import { POOL_CREDENTIAL } from "@sky/shared";
import { eq } from "drizzle-orm";
import {
  type ApiKeyCredit,
  apiKeyAuth,
  apiKeyCredentials,
  byRank,
  type ClaudeAssignment,
  type ClaudeAuth,
  ClaudeCredentialError,
  credentialWeights,
  limitedUntil,
  type Rank,
  rankOf,
  subscriptionAuth,
  subscriptionNames,
} from "./claude-credentials.js";
import { storedUsage, type UsageProbe, usageScore } from "./claude-usage.js";
import type { Config } from "./config.js";

/** An environment's pool assignment: the subscriptions it may use; null is every one. */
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
 * by Anthropic, and the earliest limit lifts at the time named. API keys are candidates the pick
 * has already considered; this is what is left when none can run.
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

/** A subscription a pool may pick, with what ranks it. */
type Subscription = Rank & {
  /**
   * The share of it left: 1 less the larger of its 5-hour and 7-day use, floored at 0; 1 when its
   * usage was never read or its last probe failed, so it gets used and read.
   */
  room: number;
};

/** What a pool environment may pick, its subscriptions apart from its API keys. */
type Candidates = { subscriptions: Subscription[]; keys: Rank[] };

/**
 * What a pool environment may pick: its subscriptions that aren't limited and whose token the probe
 * didn't find refused, with the room their stored usage leaves; and, unless its fallback is off,
 * each API key with credit. Any name in `tried` is left out.
 */
function candidates(
  deps: { db: Db; config: Config; usage: UsageProbe; credit?: ApiKeyCredit },
  env: PoolAssignment,
  now: Date,
  tried: ReadonlySet<string> = new Set(),
): Candidates {
  const { db, config, usage, credit } = deps;
  const weights = credentialWeights(db);
  const subscriptions = poolMembers(config, env.claudePool)
    .filter(
      (name) =>
        !tried.has(name) &&
        limitedUntil(db, name, now) === undefined &&
        !usage.refusedRecently(name, now),
    )
    .map((name) => {
      const used = usage.failedRecently(name, now)
        ? undefined
        : usageScore(storedUsage(db, name), now);
      return {
        ...rankOf(name, weights),
        room: used === undefined ? 1 : Math.max(0, 1 - used),
      };
    });
  const keys =
    env.claudeFallback === "none"
      ? []
      : apiKeyCredentials(config)
          .filter((name) => !tried.has(name) && !credit?.outOfCredit(name))
          .map((name) => rankOf(name, weights));
  return { subscriptions, keys };
}

/**
 * The best candidate. With `exhaustFirst` on, the top by `byRank` of subscriptions and keys
 * together, room never asked, so each is used until it is limited. Off, the subscription with the
 * highest weight times room, ties by `byRank`; an API key only when no subscription is left, the
 * top key by `byRank`, wherever the saved order puts it against the subscriptions.
 */
function bestOf(
  { subscriptions, keys }: Candidates,
  exhaustFirst: boolean,
): Rank | undefined {
  if (exhaustFirst) return [...subscriptions, ...keys].sort(byRank)[0];
  const score = (s: Subscription) => s.weight * s.room;
  return (
    [...subscriptions].sort((a, b) => score(b) - score(a) || byRank(a, b))[0] ??
    [...keys].sort(byRank)[0]
  );
}

/**
 * The credential a launch in a pool environment runs on, after probing every member whose reading
 * is stale, limited ones too, so one whose limit has lifted rejoins at once. Of the subscriptions in
 * its pool that aren't limited, and the API keys with credit when the environment's fallback allows
 * them, the best by `bestOf` (a subscription with no weight set weighs 1, a key 0; see `setWeight`,
 * `setOrder`): with `exhaustsFirst` the top-ranked, subscription or key; else the subscription with
 * the highest weight times room, from usage no older than `USAGE_STALE_MS`, and a key only once no
 * subscription is left. One whose token the probe found refused is left out, like a limited one.
 * With nothing left, an error naming the earliest reset in UTC.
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
 * twice. The pick is `bestOf`'s, as at launch (see `resolvePoolAuth`): with `exhaustsFirst` the
 * top-ranked; else a subscription by weight times room, from the stored usage with no new probe,
 * and a key only once no subscription is left.
 */
export function nextInPool(
  deps: { db: Db; config: Config; usage: UsageProbe; credit?: ApiKeyCredit },
  env: PoolAssignment,
  tried: Set<string>,
  now: Date = new Date(),
): string | undefined {
  return bestOf(candidates(deps, env, now, tried), exhaustsFirst(deps.db))
    ?.name;
}
