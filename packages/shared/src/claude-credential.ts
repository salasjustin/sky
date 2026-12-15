import { z } from "zod";
import { EnvironmentId } from "./ids.js";

/** The credential every environment without an assignment uses: the server's `CLAUDE_CODE_OAUTH_TOKEN`. */
export const DEFAULT_CLAUDE_CREDENTIAL = "default";

/**
 * The plain pay-per-use Anthropic API key (`SKY_ANTHROPIC_API_KEY`); the API keys are the only
 * fallback for a limited subscription. It is the key named `default`; a named key
 * `SKY_ANTHROPIC_API_KEY_<NAME>` is {@link apiKeyCredential}`(name)`, `api-key:<name>`.
 */
export const API_KEY_CREDENTIAL = "api-key";

/** The credential recorded for the API key called `name`; the plain key, `default`, stays `api-key`. */
export const apiKeyCredential = (name: string): string =>
  name === DEFAULT_CLAUDE_CREDENTIAL
    ? API_KEY_CREDENTIAL
    : `${API_KEY_CREDENTIAL}:${name}`;

/** Whether a credential is one of the API keys, the plain one or a named one. */
export const isApiKeyCredential = (credential: string): boolean =>
  credential === API_KEY_CREDENTIAL ||
  credential.startsWith(`${API_KEY_CREDENTIAL}:`);

/** The name of the API key a credential is (`default` for the plain key); undefined for a subscription. */
export const apiKeyNameOf = (credential: string): string | undefined =>
  credential === API_KEY_CREDENTIAL
    ? DEFAULT_CLAUDE_CREDENTIAL
    : credential.startsWith(`${API_KEY_CREDENTIAL}:`)
      ? credential.slice(API_KEY_CREDENTIAL.length + 1)
      : undefined;

/**
 * The assignment that lets an environment's runs move between subscriptions, and the only one that
 * does. Off unless an environment is assigned it.
 */
export const POOL_CREDENTIAL = "pool";

/**
 * A subscription's name: up to 64 lowercase letters, digits and `_`. `default` is the server's
 * `CLAUDE_CODE_OAUTH_TOKEN`; any other is its `CLAUDE_OAUTH_TOKEN_<NAME>`. Never `pool`, which is the
 * assignment {@link POOL_CREDENTIAL}.
 */
export const ClaudeSubscriptionName = z
  .string()
  .regex(
    /^[a-z0-9_]{1,64}$/,
    "expected a subscription name: lowercase letters, digits and _",
  )
  .refine(
    (name) => name !== POOL_CREDENTIAL && name !== GOOGLE_CREDENTIAL,
    "pool and google are reserved and can't be a subscription name",
  );

/**
 * What an environment is assigned: the name of a subscription token (`CLAUDE_OAUTH_TOKEN_<NAME>`,
 * lowercased), `default`, `pool`, `api-key` or `api-key:<name>`. Names only; no value ever travels
 * with one.
 */
export const ClaudeCredentialName = z
  .string()
  .regex(
    /^(?:[a-z0-9_]{1,64}|api-key(?::[a-z0-9_]{1,64})?|gemini-api-key)$/,
    "expected a credential name: a subscription (lowercase letters, digits, _), default, pool, api-key, api-key:<name>, google or gemini-api-key",
  );

/** Whether a limited subscription's environment may spend the API keys until the reset. */
export const ClaudeFallback = z.enum([API_KEY_CREDENTIAL, "none"]);
export type ClaudeFallback = z.infer<typeof ClaudeFallback>;

/** Last-seen usage of one window: the fraction of it used, where 1 or more is full, and when it resets. */
export const ClaudeUsageWindow = z.object({
  utilization: z.number().min(0),
  resetsAt: z.iso.datetime().nullable(),
});
export type ClaudeUsageWindow = z.infer<typeof ClaudeUsageWindow>;

/** An account's last-seen usage by window, from its latest probe: Claude's 5-hour and 7-day, Google's daily when it reports one. */
export const ClaudeUsage = z.object({
  fiveHour: ClaudeUsageWindow.nullable(),
  sevenDay: ClaudeUsageWindow.nullable(),
  /** Google's daily window; null for Claude, and for Google while it reports none. */
  daily: ClaudeUsageWindow.nullable().optional(),
  probedAt: z.iso.datetime(),
});
export type ClaudeUsage = z.infer<typeof ClaudeUsage>;

/** A subscription's weight: with exhaust-first on a pool uses up the higher weights first; off, a weight scales the room left. A subscription with none set counts as 1. */
export const ClaudeWeight = z.int().min(1).max(100);

/**
 * The weight the server gives the credential at `index` (0 is the top) of `total` ranked ones:
 * `100 * (total - index) / total`, rounded, and never under 1 so a long order stays a valid
 * {@link ClaudeWeight}. Throws a `RangeError` for an index outside `0..total-1` or a total under 1.
 */
export const weightForPosition = (index: number, total: number): number => {
  if (!Number.isInteger(total) || total < 1) {
    throw new RangeError(`expected a total of 1 or more, got ${total}`);
  }
  if (!Number.isInteger(index) || index < 0 || index >= total) {
    throw new RangeError(
      `expected an index from 0 to ${total - 1}, got ${index}`,
    );
  }
  return Math.max(1, Math.round((100 * (total - index)) / total));
};

/**
 * The Google AI Ultra account agy signs in with (an environment's `AGY_OAUTH_TOKEN` secret), as a
 * credential in the one weighted list. Held by environments, not by the server.
 */
export const GOOGLE_CREDENTIAL = "google";

/** The Gemini API key agy (or fx) uses (an environment's `GEMINI_API_KEY` secret), as a credential in the one weighted list. */
export const GEMINI_KEY_CREDENTIAL = "gemini-api-key";

/** The Vercel AI Gateway key Codex (or fx) uses (an environment's `AI_GATEWAY_API_KEY` secret). */
export const GATEWAY_CREDENTIAL = "ai-gateway";

/** Whether a credential is one of the two Google ones, an account or the key. */
export const isGeminiCredential = (credential: string): boolean =>
  credential === GOOGLE_CREDENTIAL || credential === GEMINI_KEY_CREDENTIAL;

/** Whether a credential is held by environments themselves, rather than by the server. */
export const isEnvironmentHeldCredential = (credential: string): boolean =>
  isGeminiCredential(credential) || credential === GATEWAY_CREDENTIAL;

/** The provider whose runs a credential serves: Claude Code's, agy's, or Codex's and fx's. */
export const CredentialProvider = z.enum(["claude", "gemini", "gateway"]);
export type CredentialProvider = z.infer<typeof CredentialProvider>;

/** A day of the month an account renews on. A month without it renews on its last day. */
export const RenewalDay = z.int().min(1).max(31);

/** The body of `PUT /v1/claude-credentials/:name/renewal`. */
export const ClaudeRenewalInput = z.strictObject({ day: RenewalDay });
export type ClaudeRenewalInput = z.infer<typeof ClaudeRenewalInput>;

/** What `PUT` and `DELETE /v1/claude-credentials/:name/renewal` answer: the day now stored, null once cleared. */
export const ClaudeRenewalSet = z.object({
  name: z.string(),
  renewalDay: RenewalDay.nullable(),
});
export type ClaudeRenewalSet = z.infer<typeof ClaudeRenewalSet>;

/** One credential as `GET /v1/claude-credentials` lists it. */
export const ClaudeCredentialSummary = z.object({
  /** A subscription, API key, Google credential, or the `ai-gateway` credential. */
  name: z.string(),
  kind: z.enum(["subscription", "api-key"]),
  /** Whose runs it serves: Claude Code's, agy's, or Codex's and fx's. */
  provider: CredentialProvider.default("claude"),
  /** The day of the month it renews on, set through the API or the CLI; null when none is on file. */
  renewalDay: RenewalDay.nullable().default(null),
  /**
   * The account's email: one set in the server's env, else a subscription's profile email once looked
   * up; null when neither is known, and the name is all there is to show.
   */
  email: z.string().nullable().default(null),
  /**
   * Environments assigned to a server-held row, or able to use an environment-held row: Codex and fx
   * holders for the gateway, agy holders for the Google rows.
   */
  environments: z.array(z.object({ id: EnvironmentId, name: z.string() })),
  /** While a subscription is at its usage limit, when it resets; null otherwise. */
  limitedUntil: z.iso.datetime().nullable(),
  /** An API key whose run failed with "Credit balance is too low", until it is cleared; false for a subscription. */
  outOfCredit: z.boolean().default(false),
  /** Runs started on it since midnight UTC. */
  runsToday: z.int().nonnegative(),
  /** An account's last-seen usage; null before it has been probed, for an API key, and for a Google account while Google reports none. */
  usage: ClaudeUsage.nullable().default(null),
  /**
   * Its weight: a subscription's is 1 when none is set; an API key's is a number once one was
   * ranked, and null while none is recorded.
   */
  weight: ClaudeWeight.nullable().default(null),
  /** Its 1-based place in the order Sky uses every credential, API keys included; null only when a server predating the order omits it. */
  position: z.int().positive().nullable().default(null),
  /** When a subscription's stored weight was last set; null with none stored, and for an API key no order has ranked. */
  weightChangedAt: z.iso.datetime().nullable().default(null),
  /** The pool environments that may use this subscription. */
  poolEnvironments: z
    .array(z.object({ id: EnvironmentId, name: z.string() }))
    .default(() => []),
});
export type ClaudeCredentialSummary = z.infer<typeof ClaudeCredentialSummary>;

/** What `GET /v1/claude-credentials` answers. */
export const ClaudeCredentialList = z.object({
  data: z.array(ClaudeCredentialSummary),
  /** Whether a pool spends each credential to its limit before moving to the next one down. */
  exhaustFirst: z.boolean().default(false),
});
export type ClaudeCredentialList = z.infer<typeof ClaudeCredentialList>;

/** What `POST /v1/claude-credentials/:name/clear-credit` answers: the key's credential and whether it was marked. */
export const ClaudeCreditCleared = z.object({
  name: z.string(),
  outOfCredit: z.literal(false),
  wasOutOfCredit: z.boolean(),
});
export type ClaudeCreditCleared = z.infer<typeof ClaudeCreditCleared>;

/** The body of `PUT /v1/claude-credentials/:name/weight`. */
export const ClaudeWeightInput = z.strictObject({ weight: ClaudeWeight });
export type ClaudeWeightInput = z.infer<typeof ClaudeWeightInput>;

/** What `PUT` and `DELETE /v1/claude-credentials/:name/weight` answer: the subscription and the weight it now has. */
export const ClaudeWeightSet = z.object({
  name: z.string(),
  weight: ClaudeWeight,
  /** For a `DELETE`: whether a weight was set before; always true for a `PUT`. */
  wasSet: z.boolean(),
});
export type ClaudeWeightSet = z.infer<typeof ClaudeWeightSet>;

const firstRepeat = (names: readonly string[]) =>
  names.find((name, index) => names.indexOf(name) !== index);

/**
 * The body that ranks the credentials: the ones it names, top first, by their
 * {@link ClaudeCredentialSummary} `name` (a subscription, `api-key`, `api-key:<name>`, `google`,
 * `gemini-api-key` or `ai-gateway`); each once. Any it leaves out keep their relative order after them.
 */
export const ClaudeOrderInput = z.strictObject({
  order: z
    .array(z.string())
    .min(1)
    .refine((names) => firstRepeat(names) === undefined, {
      error: (issue) =>
        `the order names ${firstRepeat(issue.input as string[])} more than once; list each credential once`,
    }),
});
export type ClaudeOrderInput = z.infer<typeof ClaudeOrderInput>;

/** What setting the order answers: the order now recorded, top first. */
export const ClaudeOrderSet = z.object({ order: z.array(z.string()) });
export type ClaudeOrderSet = z.infer<typeof ClaudeOrderSet>;

/** The body that sets how a pool spends the ranked credentials. */
export const ClaudePoolInput = z.strictObject({ exhaustFirst: z.boolean() });
export type ClaudePoolInput = z.infer<typeof ClaudePoolInput>;

/** What setting the pool answers: the setting now recorded. */
export const ClaudePoolSet = z.object({ exhaustFirst: z.boolean() });
export type ClaudePoolSet = z.infer<typeof ClaudePoolSet>;

/** Whether a credential is a key: an Anthropic API key, the Gemini key, or the Vercel AI Gateway key. */
export const isKeyCredential = (credential: string): boolean =>
  isApiKeyCredential(credential) ||
  credential === GEMINI_KEY_CREDENTIAL ||
  credential === GATEWAY_CREDENTIAL;
