import {
  claudeLimits,
  claudeWeights,
  credentialRenewals,
  type Db,
  environments,
  secrets,
} from "@sky/db";
import {
  AGY_OAUTH_SECRET,
  API_KEY_CREDENTIAL,
  apiKeyCredential,
  apiKeyNameOf,
  type ClaudeFallback,
  CODEX_GATEWAY_SECRET,
  DEFAULT_CLAUDE_CREDENTIAL,
  type EnvironmentId,
  GATEWAY_CREDENTIAL,
  GEMINI_API_SECRET,
  GEMINI_KEY_CREDENTIAL,
  GOOGLE_CREDENTIAL,
  isApiKeyCredential,
  isGeminiCredential,
  isKeyCredential,
  POOL_CREDENTIAL,
  weightForPosition,
} from "@sky/shared";
import { asc, eq, inArray, sql } from "drizzle-orm";
import type { Config } from "./config.js";
import { liveEvents } from "./live-events.js";
import { hasSecret } from "./secrets.js";

/** What a run's Claude session authenticates with; `credential` is the name recorded on the run. */
export type ClaudeAuth =
  | { kind: "subscription"; credential: string; token: string }
  | { kind: "api-key"; credential: string; key: string };

/** The env's assignment as it reaches a launch. */
export type ClaudeAssignment = {
  claudeCredential: string | null;
  claudeFallback: ClaudeFallback;
};

/** A launch refused for want of a usable credential; its message is the run's error. */
export class ClaudeCredentialError extends Error {}

/**
 * Whether an API key, by the credential recorded for it (`api-key`, `api-key:<name>`), is out of
 * credit: set when a run on it fails with Anthropic's "Credit balance is too low". Cleared only by
 * a restart of the API (with a new key, or the old one topped up) or by a command that clears that
 * one key; a run finishing on the key doesn't, since it may have started before the credit ran out.
 * In memory.
 */
export type ApiKeyCredit = { outOfCredit: (credential: string) => boolean };

const CREDITED: ApiKeyCredit = { outOfCredit: () => false };

/** Anthropic's answer to a request on an API key with no credit left. */
export const isCreditExhausted = (error: string): boolean =>
  /credit balance is too low/i.test(error);

/**
 * How every API key this server holds comes back once all are out of credit: a top-up alone doesn't,
 * each mark has to be cleared, so this names the command for each key.
 */
export function creditRecovery(config: Config): string {
  const commands = apiKeyCredentials(config).map(
    (credential) =>
      `sky claude-credentials clear-credit ${apiKeyNameOf(credential)}`,
  );
  const last = commands.pop();
  const steps =
    commands.length === 0
      ? `top the key up, then clear its mark with ${last}`
      : `top the keys up, then clear their marks with ${commands.join(", ")} and ${last}`;
  return `${steps} (or restart the API, which a new key secret does)`;
}

/** What every API key being out of credit is called in an error. */
export const ALL_KEYS_OUT = `all Anthropic API keys are out of credit (Anthropic answered "Credit balance is too low")`;

/** What a launch refused for want of an API key with credit says; `role` names what the key was for. */
const outOfCredit = (config: Config, role: string) =>
  new ClaudeCredentialError(
    `claude_unavailable: ${role} needs an Anthropic API key, and ${ALL_KEYS_OUT}; ${creditRecovery(config)}`,
  );

/**
 * The API keys this server holds as credentials, in the fixed order used for keys no saved order has
 * ranked: the plain key first, then the named keys by name.
 */
export const apiKeyCredentials = (config: Config): string[] => [
  ...(config.anthropicApiKey ? [API_KEY_CREDENTIAL] : []),
  ...Object.keys(config.anthropicApiKeys)
    .sort()
    .map((name) => apiKeyCredential(name)),
];

/** The value of the API key a credential names; undefined when this server holds none by that name. */
export const apiKeyValue = (
  config: Config,
  credential: string,
): string | undefined => {
  const name = apiKeyNameOf(credential);
  if (name === undefined) return undefined;
  return name === DEFAULT_CLAUDE_CREDENTIAL
    ? config.anthropicApiKey
    : config.anthropicApiKeys[name];
};

/** The secret an API key credential is read from. */
const apiKeySecretOf = (credential: string): string =>
  credential === API_KEY_CREDENTIAL
    ? "SKY_ANTHROPIC_API_KEY"
    : `SKY_ANTHROPIC_API_KEY_${(apiKeyNameOf(credential) ?? "").toUpperCase()}`;

/** Why an environment pinned to the API key `name` can't launch while that key is out of credit. */
export const pinnedKeyOutOfCredit = (name: string): string =>
  `this environment is pinned to the Anthropic API key ${JSON.stringify(name)}, which is out of credit (Anthropic answered "Credit balance is too low"); top the key up, then clear its mark with sky claude-credentials clear-credit ${apiKeyNameOf(name)}`;

/**
 * The key a launch in an environment pinned to the API key `name` runs on. It never moves to another
 * key: one this server no longer holds, or one out of credit, throws a `ClaudeCredentialError`.
 */
export function pinnedKeyAuth(
  config: Config,
  credit: ApiKeyCredit,
  name: string,
): ClaudeAuth {
  const key = apiKeyValue(config, name);
  if (!key) {
    throw new ClaudeCredentialError(
      `claude_credential_missing: this server has no ${apiKeySecretOf(name)} for the Anthropic API key ${JSON.stringify(name)} this environment is pinned to`,
    );
  }
  if (credit.outOfCredit(name)) {
    throw new ClaudeCredentialError(
      `claude_unavailable: ${pinnedKeyOutOfCredit(name)}`,
    );
  }
  return { kind: "api-key", credential: name, key };
}

/**
 * The first API key that has credit and isn't in `skip`, by the saved order (`byRank` over `weights`,
 * so with none stored, `apiKeyCredentials`' order); `preferred` goes first when it is held. Undefined
 * when every key is out of credit, tried or not held.
 */
export function nextApiKey(
  config: Config,
  credit: ApiKeyCredit,
  skip: Iterable<string> = [],
  preferred?: string,
  weights: ReadonlyMap<string, number> = new Map(),
): string | undefined {
  const skipped = new Set(skip);
  const held = apiKeyCredentials(config)
    .map((name) => rankOf(name, weights))
    .sort(byRank)
    .map(({ name }) => name);
  const order =
    preferred && held.includes(preferred)
      ? [preferred, ...held.filter((c) => c !== preferred)]
      : held;
  return order.find((c) => !skipped.has(c) && !credit.outOfCredit(c));
}

/**
 * `default` and unset are the same assignment, and so is a Google account or key: it serves agy runs
 * only, and a Claude Code run on an environment that still names one uses the default subscription.
 */
export const credentialNameOf = (assigned: string | null) =>
  assigned === null || isGeminiCredential(assigned)
    ? DEFAULT_CLAUDE_CREDENTIAL
    : assigned;

/** The environments holding each Google credential's secret, by credential; one nobody holds has no entry. */
export function geminiHolders(
  db: Db,
): Map<string, { id: EnvironmentId; name: string }[]> {
  const rows = db
    .select({
      id: environments.id,
      name: environments.name,
      secret: secrets.name,
    })
    .from(secrets)
    .innerJoin(environments, eq(secrets.envId, environments.id))
    .where(inArray(secrets.name, [AGY_OAUTH_SECRET, GEMINI_API_SECRET]))
    .orderBy(asc(environments.createdAt), asc(sql`${environments}.rowid`))
    .all();
  const held = new Map<string, { id: EnvironmentId; name: string }[]>();
  for (const [secret, credential] of [
    [AGY_OAUTH_SECRET, GOOGLE_CREDENTIAL],
    [GEMINI_API_SECRET, GEMINI_KEY_CREDENTIAL],
  ] as const) {
    const holders = rows
      .filter((r) => r.secret === secret)
      .map(({ id, name }) => ({ id, name }));
    if (holders.length > 0) held.set(credential, holders);
  }
  return held;
}

/** The Google credentials some environment holds a secret for: the account first, then the key. */
export const geminiCredentials = (db: Db): string[] => [
  ...geminiHolders(db).keys(),
];

const credentialListSecrets = [
  CODEX_GATEWAY_SECRET,
  AGY_OAUTH_SECRET,
  GEMINI_API_SECRET,
] as const;
const credentialListSecretNames: ReadonlySet<string> = new Set(
  credentialListSecrets,
);

/** Whether this secret's presence determines a row in the credential list. */
export const isCredentialListSecret = (name: string): boolean =>
  credentialListSecretNames.has(name);

/** Whether the environment holds a secret whose presence determines a credential-list row. */
export const hasCredentialListSecret = (db: Db, envId: EnvironmentId) =>
  credentialListSecrets.some((name) => hasSecret(db, envId, name));

/** The environments with a gateway secret, in the credential list's order; values are never opened. */
export const gatewayHolders = (db: Db) =>
  db
    .select({
      id: environments.id,
      name: environments.name,
      runtime: environments.runtime,
    })
    .from(environments)
    .orderBy(asc(environments.createdAt), asc(sql`${environments}.rowid`))
    .all()
    .filter((env) => hasSecret(db, env.id, CODEX_GATEWAY_SECRET));

/** The gateway credential once at least one environment holds its secret. */
export const gatewayCredentials = (db: Db): string[] =>
  gatewayHolders(db).length > 0 ? [GATEWAY_CREDENTIAL] : [];

/** Every credential this server can rank: subscriptions, API keys, then environment-held credentials. */
export const heldCredentials = (config: Config, db: Db): string[] => [
  ...subscriptionNames(config),
  ...apiKeyCredentials(config),
  ...geminiCredentials(db),
  ...gatewayCredentials(db),
];

/** The subscription names this server holds a token for, the default first. */
export const subscriptionNames = (config: Config) => [
  DEFAULT_CLAUDE_CREDENTIAL,
  ...Object.keys(config.claudeOauthTokens).sort(),
];

/** Why `assigned` can't be given to an environment on this server; undefined when it can. */
export function assignmentProblem(
  config: Config,
  assigned: string | null,
): string | undefined {
  if (
    assigned === null ||
    assigned === DEFAULT_CLAUDE_CREDENTIAL ||
    assigned === POOL_CREDENTIAL ||
    // a Google credential is held by the environment's own secret; whether the environment runs agy is the caller's to check
    isGeminiCredential(assigned)
  ) {
    return undefined;
  }
  if (isApiKeyCredential(assigned)) {
    if (apiKeyValue(config, assigned)) return undefined;
    return `this server has no ${apiKeySecretOf(assigned)}`;
  }
  return Object.hasOwn(config.claudeOauthTokens, assigned)
    ? undefined
    : `unknown Claude credential ${JSON.stringify(assigned)}; this server has: ${[...subscriptionNames(config), ...apiKeyCredentials(config)].join(", ")}`;
}

export const tokenOf = (config: Config, name: string): string | undefined =>
  name === DEFAULT_CLAUDE_CREDENTIAL
    ? config.claudeOauthToken
    : config.claudeOauthTokens[name];

/** When the subscription's limit lifts, if it is limited at `now`. */
export function limitedUntil(
  db: Db,
  credential: string,
  now: Date = new Date(),
): Date | undefined {
  const row = db
    .select({ until: claudeLimits.limitedUntil })
    .from(claudeLimits)
    .where(eq(claudeLimits.credential, credential))
    .get();
  if (!row) return undefined;
  const until = new Date(row.until);
  return until > now ? until : undefined;
}

/** A subscription's weight when none is set. */
export const DEFAULT_WEIGHT = 1;

/** Every stored weight by credential name, with when it was last set. */
export function storedWeights(
  db: Db,
): Map<string, { weight: number; updatedAt: string }> {
  return new Map(
    db
      .select({
        credential: claudeWeights.credential,
        weight: claudeWeights.weight,
        updatedAt: claudeWeights.updatedAt,
      })
      .from(claudeWeights)
      .all()
      .map(({ credential, ...stored }) => [credential, stored]),
  );
}

/** The weight of every credential with one stored, by name; see `effectiveWeight` for the rest. */
export function credentialWeights(db: Db): Map<string, number> {
  return new Map(
    [...storedWeights(db)].map(([name, { weight }]) => [name, weight]),
  );
}

/**
 * What a credential weighs: its stored weight, else `DEFAULT_WEIGHT` for an account and 0 for a key,
 * so a key nobody ranked sits below every account. A ranked key weighs what its place says, like any row.
 */
export const effectiveWeight = (
  credential: string,
  stored: number | undefined,
): number => stored ?? (isKeyCredential(credential) ? 0 : DEFAULT_WEIGHT);

/** What places a credential in the order: see `byRank`. */
export type Rank = {
  name: string;
  weight: number;
  /** Whether its weight is stored, rather than the default for its kind. */
  stored: boolean;
  isKey: boolean;
};

export const rankOf = (
  name: string,
  weights: ReadonlyMap<string, number>,
): Rank => {
  const stored = weights.get(name);
  return {
    name,
    weight: effectiveWeight(name, stored),
    stored: stored !== undefined,
    isKey: isKeyCredential(name),
  };
};

/**
 * The order the credential list's `position` and every pick follow: weight descending, then a stored
 * weight before none, then a subscription before an API key, then name ascending. So a subscription
 * added after an order was saved sits below every ranked subscription and above every unranked key.
 */
export const byRank = (a: Rank, b: Rank): number =>
  b.weight - a.weight ||
  Number(b.stored) - Number(a.stored) ||
  Number(a.isKey) - Number(b.isKey) ||
  (a.name < b.name ? -1 : a.name > b.name ? 1 : 0);

/** Sets a subscription's weight, persisted so a restart keeps it; each set moves its `updatedAt`. */
export function setWeight(db: Db, credential: string, weight: number): void {
  const updatedAt = new Date().toISOString();
  db.insert(claudeWeights)
    .values({ credential, weight, updatedAt })
    .onConflictDoUpdate({
      target: claudeWeights.credential,
      set: { weight, updatedAt },
    })
    .run();
}

/**
 * Why `order` can't rank this server's credentials: each name must be a subscription, API key,
 * `google`, `gemini-api-key` or `ai-gateway` it holds, and appear once; a credential it leaves out
 * keeps its relative place after the ones named (see `completeOrder`). Undefined when it can.
 */
export function orderProblem(
  config: Config,
  order: readonly string[],
  google: readonly string[] = [],
): string | undefined {
  const held = [
    ...subscriptionNames(config),
    ...apiKeyCredentials(config),
    ...google,
  ];
  const quoted = (names: string[]) =>
    names.map((n) => JSON.stringify(n)).join(", ");
  const repeated = [
    ...new Set(order.filter((name, i) => order.indexOf(name) !== i)),
  ];
  if (repeated.length > 0) {
    return `the order names ${quoted(repeated)} more than once; list each credential once`;
  }
  const unknown = order.filter((name) => !held.includes(name));
  if (unknown.length > 0) {
    return `the order names ${quoted(unknown)}, which this server holds no credential for; it has: ${held.join(", ")}`;
  }
  return undefined;
}

/**
 * The whole order a partial one means: the credentials it names take the top places in that order,
 * and every credential it leaves out keeps its place relative to the others, after them.
 */
export function completeOrder(
  order: readonly string[],
  current: readonly string[],
): string[] {
  const named = new Set(order);
  return [...order, ...current.filter((name) => !named.has(name))];
}

/**
 * Ranks credentials top first: the one at index i of n gets `weightForPosition(i, n)`. Written in
 * one transaction, so a reader sees the old order or the new one whole. With `write`, only those
 * credentials are stored: a credential outside it keeps its place in the order without a weight.
 */
export function setOrder(
  db: Db,
  order: readonly string[],
  write?: ReadonlySet<string>,
): void {
  const updatedAt = new Date().toISOString();
  db.transaction((tx) => {
    order.forEach((credential, index) => {
      if (write && !write.has(credential)) return;
      const weight = weightForPosition(index, order.length);
      tx.insert(claudeWeights)
        .values({ credential, weight, updatedAt })
        .onConflictDoUpdate({
          target: claudeWeights.credential,
          set: { weight, updatedAt },
        })
        .run();
    });
  });
}

/** The day of the month each account renews on, by credential; one with none on file has no entry. */
export function renewalDays(db: Db): Map<string, number> {
  return new Map(
    db
      .select({
        credential: credentialRenewals.credential,
        day: credentialRenewals.day,
      })
      .from(credentialRenewals)
      .all()
      .map(({ credential, day }) => [credential, day]),
  );
}

/** Stores the day of the month `credential` renews on, replacing one already stored. */
export function setRenewalDay(db: Db, credential: string, day: number): void {
  const updatedAt = new Date().toISOString();
  db.insert(credentialRenewals)
    .values({ credential, day, updatedAt })
    .onConflictDoUpdate({
      target: credentialRenewals.credential,
      set: { day, updatedAt },
    })
    .run();
}

/** Deletes the stored renewal day; whether there was one. */
export const clearRenewalDay = (db: Db, credential: string): boolean =>
  db
    .delete(credentialRenewals)
    .where(eq(credentialRenewals.credential, credential))
    .run().changes > 0;

/** Takes a subscription back to `DEFAULT_WEIGHT`; whether it had one set. */
export function clearWeight(db: Db, credential: string): boolean {
  return (
    db
      .delete(claudeWeights)
      .where(eq(claudeWeights.credential, credential))
      .run().changes > 0
  );
}

/** The furthest a reset can be: no Claude window resets later than its weekly one. */
export const MAX_RESET_MS = 7 * 24 * 3_600_000;

/** `at`, held to at most `MAX_RESET_MS` after `now`: a reset read from runner output or headers is not trusted further. */
export const boundedReset = (at: Date, now: Date = new Date()): Date =>
  at.getTime() - now.getTime() > MAX_RESET_MS
    ? new Date(now.getTime() + MAX_RESET_MS)
    : at;

/** An all-digit time: up to 10 whole digits is epoch seconds, more is milliseconds. */
export function epochDate(digits: string): Date {
  const n = Number(digits);
  return new Date((digits.split(".")[0] ?? "").length <= 10 ? n * 1000 : n);
}

/** Marks the subscription limited until `until`, at most `MAX_RESET_MS` ahead, persisted so a restart keeps it. */
export function markLimited(db: Db, credential: string, until: Date): void {
  const limitedUntil = boundedReset(until).toISOString();
  db.insert(claudeLimits)
    .values({ credential, limitedUntil })
    .onConflictDoUpdate({
      target: claudeLimits.credential,
      set: { limitedUntil },
    })
    .run();
  liveEvents.credentialsChanged("limit");
}

/** Deletes the subscription's stored limit; whether it had one. */
export function clearLimit(db: Db, credential: string): boolean {
  const cleared =
    db.delete(claudeLimits).where(eq(claudeLimits.credential, credential)).run()
      .changes > 0;
  if (cleared) liveEvents.credentialsChanged("limit");
  return cleared;
}

/**
 * The credential a launch in an environment pinned to one account runs on: that subscription, or
 * that API key whatever the environment's key switch says. A subscription at its usage limit has no
 * room, and the launch is the Pool's then (see `placedByPool`); asked directly, this throws a
 * `ClaudeCredentialError` naming the reset time.
 */
export function resolveClaudeAuth(
  db: Db,
  config: Config,
  env: ClaudeAssignment,
  now: Date = new Date(),
  credit: ApiKeyCredit = CREDITED,
): ClaudeAuth {
  const name = credentialNameOf(env.claudeCredential);
  // a pool is resolved by `resolvePoolAuth`; reaching here with one would use a subscription by luck
  if (name === POOL_CREDENTIAL) {
    throw new Error("a pool assignment goes through resolvePoolAuth");
  }
  // a pinned key is the only key this environment runs on: unset or out of credit, the launch fails
  if (isApiKeyCredential(name)) return pinnedKeyAuth(config, credit, name);
  const token = tokenOf(config, name);
  if (!token) {
    throw new ClaudeCredentialError(
      `claude_credential_missing: this server has no token for the Claude credential ${JSON.stringify(name)} this environment is assigned`,
    );
  }
  const until = limitedUntil(db, name, now);
  if (!until) return { kind: "subscription", credential: name, token };
  // a launch whose pinned subscription has no room goes on to the Pool (`resolvePoolAuth`) before this
  throw new ClaudeCredentialError(
    `claude_unavailable: the Claude credential ${JSON.stringify(name)} is at its usage limit and resets ${until.toISOString()} (UTC)`,
  );
}

/**
 * Whether a launch in an environment with this assignment is the Pool's to place: it is assigned the
 * Pool, or its pinned subscription (the default one, for none) is at its usage limit, so the run falls
 * through to the Pool. An API key pinned directly stays on that key.
 */
export function placedByPool(
  db: Db,
  env: ClaudeAssignment,
  now: Date = new Date(),
): boolean {
  const name = credentialNameOf(env.claudeCredential);
  if (name === POOL_CREDENTIAL) return true;
  return !isApiKeyCredential(name) && limitedUntil(db, name, now) !== undefined;
}

/** A subscription as a credential, by name; throws when this server holds no token for it. */
export function subscriptionAuth(config: Config, name: string): ClaudeAuth {
  const token = tokenOf(config, name);
  if (!token) {
    throw new ClaudeCredentialError(
      `claude_credential_missing: this server has no token for the Claude credential ${JSON.stringify(name)}`,
    );
  }
  return { kind: "subscription", credential: name, token };
}

/**
 * An API key as a credential, for an env assigned one or a launch that fell back to them. Starts at
 * `preferred` (default: the first key) and moves on to the next key with credit in the saved order
 * (see `nextApiKey`); throws when every key is out of credit, or when this server holds none.
 */
export function apiKeyAuth(
  config: Config,
  role: string,
  credit: ApiKeyCredit = CREDITED,
  preferred?: string,
  weights?: ReadonlyMap<string, number>,
): ClaudeAuth {
  if (apiKeyCredentials(config).length === 0) {
    throw new ClaudeCredentialError(
      `claude_credential_missing: ${role} is the Anthropic API key, but this server has no SKY_ANTHROPIC_API_KEY`,
    );
  }
  const credential = nextApiKey(config, credit, [], preferred, weights);
  const key = credential && apiKeyValue(config, credential);
  if (!credential || !key) throw outOfCredit(config, role);
  return { kind: "api-key", credential, key };
}

/** A usage-limit failure of a Claude subscription, and when it lifts if the message said. */
export type UsageLimit = { window: "5-hour" | "weekly"; resetsAt: Date | null };

// Claude's wordings: "You've hit your 5-hour limit · resets 10:20am (UTC)", "You've hit your weekly
// limit · resets Nov 15, 10am (UTC)", "5-hour limit reached ∙ resets 3pm", and the older
// "Claude AI usage limit reached|1731432000"
const LIMIT_MESSAGE =
  /\bhit your\b[^.\n·∙|]*\blimit\b|\busage limit reached\b|\b(?:5-hour|weekly|session)\s+limit\s+reached\b/i;

const MONTHS = [
  "jan",
  "feb",
  "mar",
  "apr",
  "may",
  "jun",
  "jul",
  "aug",
  "sep",
  "oct",
  "nov",
  "dec",
];

/** The wall-clock parts `date` shows in `timeZone`; throws a RangeError for a zone it doesn't know. */
function partsIn(date: Date, timeZone: string) {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat("en-US", {
      timeZone,
      hourCycle: "h23",
      year: "numeric",
      month: "numeric",
      day: "numeric",
      hour: "numeric",
      minute: "numeric",
      second: "numeric",
    })
      .formatToParts(date)
      .map((p) => [p.type, Number(p.value)]),
  ) as Record<"year" | "month" | "day" | "hour" | "minute" | "second", number>;
  return parts;
}

/** The instant the wall clock in `timeZone` shows `year-month-day hour:minute`. */
function zonedInstant(
  timeZone: string,
  year: number,
  month: number,
  day: number,
  hour: number,
  minute: number,
): Date {
  const wall = Date.UTC(year, month - 1, day, hour, minute);
  let instant = wall;
  // twice: the zone's offset at the first guess may differ from its offset at the answer
  for (let i = 0; i < 2; i++) {
    const shown = partsIn(new Date(instant), timeZone);
    const offset =
      Date.UTC(
        shown.year,
        shown.month - 1,
        shown.day,
        shown.hour,
        shown.minute,
        shown.second,
      ) -
      Math.floor(instant / 60_000) * 60_000;
    instant = wall - offset;
  }
  return new Date(instant);
}

/** When the limit lifts, from the text after "resets"; null when it names no time this can read. */
function resetTime(text: string, now: Date): Date | null {
  const epoch = /\|(\d{9,13})\b/.exec(text)?.[1];
  if (epoch) return epochDate(epoch);
  const m =
    /\bresets?\s+(?:at\s+)?(?:([A-Za-z]{3})[a-z]*\.?\s+(\d{1,2})(?:st|nd|rd|th)?(?:,|\s+at)?\s+)?(\d{1,2})(?::(\d{2}))?\s*(am|pm)\b(?:\s*\(([^)]+)\))?/i.exec(
      text,
    );
  if (!m) return null;
  const [, monthName, dayText, hourText, minuteText, meridiem, zone] = m;
  let hour = Number(hourText) % 12;
  if (meridiem?.toLowerCase() === "pm") hour += 12;
  const minute = Number(minuteText ?? 0);
  const timeZone = zone?.trim() || "UTC";
  try {
    const today = partsIn(now, timeZone);
    const at = (year: number, month: number, day: number) =>
      zonedInstant(timeZone, year, month, day, hour, minute);
    if (monthName) {
      const month = MONTHS.indexOf(monthName.toLowerCase()) + 1;
      if (month === 0) return null;
      const dated = at(today.year, month, Number(dayText));
      // a date already past in this year is next year's
      return dated.getTime() < now.getTime() - 86_400_000
        ? at(today.year + 1, month, Number(dayText))
        : dated;
    }
    const sameDay = at(today.year, today.month, today.day);
    return sameDay > now ? sameDay : at(today.year, today.month, today.day + 1);
  } catch {
    // an unknown zone name
    return null;
  }
}

/** The usage limit in a run's error, or null when the error is something else. */
export function parseUsageLimit(
  error: string,
  now: Date = new Date(),
): UsageLimit | null {
  const found = LIMIT_MESSAGE.exec(error);
  if (!found) return null;
  const window = /weekly|7-day/i.test(error) ? "weekly" : "5-hour";
  const resetsAt = resetTime(error, now);
  return {
    window,
    resetsAt: resetsAt && resetsAt > now ? boundedReset(resetsAt, now) : null,
  };
}

/**
 * Whether a run's error is Claude's login meeting a Cloudflare challenge in front of Anthropic's API:
 * a transient block on the path, neither a usage limit nor a bad credential.
 */
export const isCloudflareChallenge = (error: string): boolean =>
  /Failed to authenticate/i.test(error) &&
  /\b403\b/.test(error) &&
  /Attention Required! \| Cloudflare/i.test(error);

/** The error of a run that met the Cloudflare challenge after an earlier run in its chain of retries did. */
export const UPSTREAM_BLOCKED =
  "upstream_blocked: Anthropic's API answered with a Cloudflare challenge twice; retry later";

/** How long a limit whose reset the message didn't give is held: short, so a wrong guess costs one failed launch. */
export const UNKNOWN_RESET_MS = 15 * 60_000;
