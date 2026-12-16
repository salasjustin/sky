import { z } from "zod";
import { EnvironmentId } from "./ids.js";

/** Explicit opt-in Codex auth value for using an environment's `SKY_CODEX_OPENAI_API_KEY` secret. */
export const CODEX_API_KEY_AUTH = "api-key";

/** Explicit CLI sentinel for clearing an environment's Codex authentication selection. */
export const CODEX_AUTH_NONE = "none";

const RESERVED_CODEX_ACCOUNT_NAMES = new Set([
  CODEX_API_KEY_AUTH,
  CODEX_AUTH_NONE,
  "gateway",
  "default",
  "pool",
]);

/**
 * A named ChatGPT subscription connected for Sky Codex: lowercase letters, digits, `_` and `-`,
 * starting with a letter or digit, up to 64 characters. Reserved mode names (`api-key`, `none`,
 * `gateway`, `default`, `pool`) are rejected so account names never collide with explicit mode switches.
 */
export const CodexAccountName = z
  .string()
  .regex(
    /^[a-z0-9][a-z0-9_-]{0,63}$/,
    "expected an account name: lowercase letters, digits, _ or - (starting with a letter or digit, up to 64 characters)",
  )
  .refine(
    (name) => !RESERVED_CODEX_ACCOUNT_NAMES.has(name),
    "api-key, none, gateway, default and pool are reserved and can't be a Codex account name",
  );
export type CodexAccountName = z.infer<typeof CodexAccountName>;

/**
 * What an environment's Codex authentication may select: a connected ChatGPT subscription by name,
 * or explicit opt-in `api-key` mode (using the environment's `SKY_CODEX_OPENAI_API_KEY` secret).
 */
export const CodexEnvironmentAuth = z.union([
  z.literal(CODEX_API_KEY_AUTH),
  CodexAccountName,
]);
export type CodexEnvironmentAuth = z.infer<typeof CodexEnvironmentAuth>;

/** Stored health of a named ChatGPT Codex account in the control plane. */
export const CodexAccountStatus = z.enum(["connected", "revoked", "expired"]);
export type CodexAccountStatus = z.infer<typeof CodexAccountStatus>;

/** Safe account metadata returned by admin API endpoints; never carries tokens or device codes. */
export const CodexAccountSummary = z.object({
  name: CodexAccountName,
  status: CodexAccountStatus,
  /** Redacted explanation when status is `revoked` or `expired`; null while connected. */
  statusReason: z.string().nullable().default(null),
  /** ChatGPT account/workspace identifier reported by Codex or read from managed sign-in data. */
  chatgptAccountId: z.string().min(1),
  /** Account email returned by the official Codex sign-in, when present. */
  email: z.string().nullable().default(null),
  /** Actual subscription plan returned by Codex/OpenAI (e.g. plus, pro, team, unknown). */
  planType: z.string().min(1),
  /** Workspace display name when returned by the backend; null otherwise. */
  workspaceName: z.string().nullable().default(null),
  /** When the current access token expires; null if unknown or wiped on revocation. */
  accessTokenExpiresAt: z.iso.datetime().nullable().default(null),
  /** End of Sky's hold after a limit, estimated when OpenAI supplies no reset time. Null otherwise. */
  limitedUntil: z.iso.datetime().nullable().default(null),
  /** Short safe reason recorded with `limitedUntil`; null when not limited. */
  limitReason: z.string().nullable().default(null),
  connectedAt: z.iso.datetime(),
  lastCheckedAt: z.iso.datetime().nullable().default(null),
  lastRefreshedAt: z.iso.datetime().nullable().default(null),
  /** Environments currently configured to run Codex on this account. */
  environments: z
    .array(z.object({ id: EnvironmentId, name: z.string() }))
    .default(() => []),
});
export type CodexAccountSummary = z.infer<typeof CodexAccountSummary>;

/** Response of `GET /v1/codex-accounts`. */
export const CodexAccountList = z.object({
  data: z.array(CodexAccountSummary),
});
export type CodexAccountList = z.infer<typeof CodexAccountList>;

/**
 * Response of `POST /v1/codex-accounts/:name/login`. Returned only to the initiating admin so they
 * can complete the fresh official Codex device sign-in without handling raw tokens.
 */
export const CodexDeviceLoginStart = z.object({
  loginId: z.string().min(1),
  name: CodexAccountName,
  verificationUrl: z.url({ protocol: /^https?$/ }),
  userCode: z.string().min(1),
  intervalSeconds: z.int().positive(),
  expiresAt: z.iso.datetime(),
});
export type CodexDeviceLoginStart = z.infer<typeof CodexDeviceLoginStart>;

/** Response of `POST /v1/codex-accounts/:name/login/:loginId/poll`; never repeats the user code. */
export const CodexDeviceLoginPoll = z.discriminatedUnion("status", [
  z.object({
    status: z.literal("pending"),
    intervalSeconds: z.int().positive(),
    expiresAt: z.iso.datetime(),
  }),
  z.object({
    status: z.literal("connected"),
    account: CodexAccountSummary,
  }),
  z.object({
    status: z.literal("expired"),
    error: z.string().min(1),
  }),
  z.object({
    status: z.literal("failed"),
    error: z.string().min(1),
  }),
]);
export type CodexDeviceLoginPoll = z.infer<typeof CodexDeviceLoginPoll>;

/** Optional body of `POST /v1/codex-accounts/:name/check`. */
export const CodexAccountCheckInput = z.strictObject({
  /** Force a serialized managed token refresh even if the current access token has not expired yet. */
  refresh: z.boolean().optional(),
  /** Clear a recorded usage/rate limit mark before reporting usability. */
  clearLimit: z.boolean().optional(),
});
export type CodexAccountCheckInput = z.infer<typeof CodexAccountCheckInput>;

/** Response of `POST /v1/codex-accounts/:name/check`. */
export const CodexAccountCheck = z.object({
  account: CodexAccountSummary,
  refreshed: z.boolean(),
  usable: z.boolean(),
  problem: z.string().nullable().default(null),
});
export type CodexAccountCheck = z.infer<typeof CodexAccountCheck>;

/** Response of `DELETE /v1/codex-accounts/:name`. */
export const CodexAccountDisconnected = z.object({
  name: CodexAccountName,
  disconnected: z.literal(true),
  /** Affected environments need this name reconnected or another billing choice before their next Codex run. */
  environments: z
    .array(z.object({ id: EnvironmentId, name: z.string() }))
    .default(() => []),
});
export type CodexAccountDisconnected = z.infer<typeof CodexAccountDisconnected>;

/** Body of `PUT /v1/environments/:id/codex-account`; null clears the environment's Codex auth selection. */
export const CodexAccountSelectInput = z.strictObject({
  account: CodexEnvironmentAuth.nullable(),
});
export type CodexAccountSelectInput = z.infer<typeof CodexAccountSelectInput>;

/**
 * Safe provider, model and billing-mode evidence recorded on `run.started` and run details for
 * Codex and fx runs. Carries only non-secret identifiers: never tokens, keys or emails.
 */
export const RunRoutingEvidence = z.object({
  provider: z.enum(["openai", "gateway", "google"]),
  billingMode: z.enum([
    "chatgpt-subscription",
    "openai-api-key",
    "vercel-gateway",
    "google-oauth",
    "google-api-key",
  ]),
  model: z.string().min(1).max(200),
  accountName: CodexAccountName.optional(),
  planType: z.string().min(1).max(64).optional(),
});
export type RunRoutingEvidence = z.infer<typeof RunRoutingEvidence>;
