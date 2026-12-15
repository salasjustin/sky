import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import {
  BaseProfiles,
  DEFAULT_CLAUDE_CREDENTIAL,
  GEMINI_KEY_CREDENTIAL,
  GOOGLE_CREDENTIAL,
  POOL_CREDENTIAL,
} from "@sky/shared";
import { z } from "zod";

// the build copies the runner bundle next to the API bundle, which is where this module lands
const bundledRunner = fileURLToPath(new URL("./runner.mjs", import.meta.url));

// likewise the CLI bundle, which GET /cli/sky.mjs serves
const bundledCli = fileURLToPath(new URL("./sky.mjs", import.meta.url));

// and the dashboard's files, which GET /ui serves
const bundledUi = fileURLToPath(new URL("./ui", import.meta.url));

/** Default pinned Codex binary for control-plane managed auth; deploy config overrides with `SKY_CODEX_BIN`. */
const defaultCodexBin = (): string => {
  for (const candidate of [
    fileURLToPath(new URL("../node_modules/.bin/codex", import.meta.url)),
    "/app/node_modules/.bin/codex",
    "/opt/sky/node_modules/.bin/codex",
  ]) {
    if (existsSync(candidate)) return candidate;
  }
  return "codex";
};

/** Default OpenAI ChatGPT backend URL pinned on Codex runs; deploy config overrides with `CODEX_CHATGPT_BASE_URL`. */
export const DEFAULT_CODEX_CHATGPT_BASE_URL =
  "https://chatgpt.com/backend-api/";
/** Default OpenAI API base URL pinned on opt-in Codex API-key runs; deploy config overrides with `CODEX_OPENAI_BASE_URL`. */
export const DEFAULT_CODEX_OPENAI_BASE_URL = "https://api.openai.com/v1";

const json = z.string().transform((s, ctx) => {
  try {
    return JSON.parse(s) as unknown;
  } catch {
    ctx.issues.push({ code: "custom", message: "expected JSON", input: s });
    return z.NEVER;
  }
});

const configSchema = z
  .object({
    /** Token68 only: bearerAuth rejects any token outside RFC 6750's token68 charset, so a key outside it could never match. */
    SKY_API_KEY: z
      .string()
      .min(32)
      .regex(/^[A-Za-z0-9._~+/-]+=*$/),
    SPRITES_TOKEN: z.string().min(1),
    /** The Sprites 2 beta org's key; without it the server starts and refuses to create a v2 environment. */
    SPRITES_TOKEN_BETA: z.string().min(1).optional(),
    DATA_DIR: z.string().min(1),
    PORT: z.coerce.number().int().min(1).max(65535).default(8080),
    CLAUDE_CODE_OAUTH_TOKEN: z.string().min(1),
    /** How a sprite reaches this API; the runner posts its events here. */
    PUBLIC_BASE_URL: z.url({ protocol: /^https?$/ }),
    RUNNER_BUNDLE_PATH: z.string().min(1).default(bundledRunner),
    CLI_BUNDLE_PATH: z.string().min(1).default(bundledCli),
    UI_DIR: z.string().min(1).default(bundledUi),
    /** A run with no event for this long is failed with `runner_timeout`. */
    RUN_TIMEOUT_MINUTES: z.coerce.number().positive().default(30),
    /**
     * A `running` run with no event for this long has its runner checked on its sprite, and is failed
     * with `runner_lost` if the runner is gone; the check repeats at most once per window. Must be
     * below RUN_TIMEOUT_MINUTES, or the timeout would fail the run first. Defaults to 5, or half of a
     * shorter timeout.
     */
    RUN_PROBE_MINUTES: z.coerce.number().positive().optional(),
    /**
     * A run still starting with no event this long after it was created is failed with `launch_timeout`
     * and its runner signalled. The runner gets what is left of it at launch and bounds its queue for
     * the repo lock by that, so a run queued too long fails with its own error naming the lock. Keep it
     * past a store lock wait (10 minutes) plus the plugin refresh.
     */
    LAUNCH_DEADLINE_MINUTES: z.coerce.number().positive().default(15),
    /**
     * A launch is refused with `sprite_low_memory` when its sprite has less memory available (MB) than
     * this: the headroom under the memory cap when the cap is on, else (or when the cap's cgroup can't
     * be read) what `free -m` reports. 0 turns the check off.
     */
    SPRITE_MIN_FREE_MB: z.coerce.number().int().min(0).default(1024),
    /**
     * The memory (MB) the sprite's host lets a machine use, which the guest is not told: Sky's work on a
     * sprite is capped below the smaller of this and the guest's own total, so the kernel kills a runaway
     * process before the host kills the whole sprite. 0 turns the cap off.
     */
    SPRITE_MEMORY_LIMIT_MB: z.coerce.number().int().min(0).default(8192),
    /** MB of the limit kept back from the cap for the sprite's own processes. */
    SPRITE_MEMORY_RESERVE_MB: z.coerce.number().int().min(0).default(768),
    /** How long a runner waits on a permission request or a question before giving up; the runner gets it at launch. */
    APPROVAL_WAIT_MINUTES: z.coerce.number().positive().default(5),
    /** How long a runner waits on a publish or sync before giving up; the runner gets it at launch. */
    PUBLISH_WAIT_MINUTES: z.coerce.number().positive().default(60),
    /** The bound on a sprite's clone, installs, setup script, store steps and checkpoint. */
    SPRITES_LONG_TIMEOUT_MINUTES: z.coerce.number().positive().default(30),
    /** Base profiles by name, as JSON; an environment's `base` names one. Holds no secret values. */
    SKY_BASE_PROFILES: json.pipe(BaseProfiles).default({}),
    /** HMAC key every outbound webhook delivery is signed with. */
    WEBHOOK_SIGNING_KEY: z.string().min(32),
    /** AES-256 key, base64, that env secrets and run envVars are encrypted under. */
    SECRET_ENCRYPTION_KEY: z
      .base64()
      .refine((s) => Buffer.from(s, "base64").length === 32, {
        error: "must decode to 32 bytes",
      }),
    /** Pinned Codex CLI executable used by the control plane for official managed ChatGPT device sign-in and refresh. */
    SKY_CODEX_BIN: z.string().min(1).optional(),
    /** Trusted ChatGPT backend base URL pinned on Codex ChatGPT runs so repo settings can never redirect auth calls. */
    CODEX_CHATGPT_BASE_URL: z
      .url({ protocol: /^https?$/ })
      .default(DEFAULT_CODEX_CHATGPT_BASE_URL),
    /** Trusted OpenAI API base URL pinned on opt-in Codex API-key runs so repo settings can never redirect auth calls. */
    CODEX_OPENAI_BASE_URL: z
      .url({ protocol: /^https?$/ })
      .default(DEFAULT_CODEX_OPENAI_BASE_URL),
  })
  .refine(
    (e) =>
      e.RUN_PROBE_MINUTES === undefined ||
      e.RUN_PROBE_MINUTES < e.RUN_TIMEOUT_MINUTES,
    { path: ["RUN_PROBE_MINUTES"], error: "must be below RUN_TIMEOUT_MINUTES" },
  );

export type Config = {
  apiKey: string;
  spritesToken: string;
  /** The Sprites 2 beta key; undefined when the server has none. */
  spritesTokenBeta?: string;
  dataDir: string;
  port: number;
  /** The default credential, `CLAUDE_CODE_OAUTH_TOKEN`. */
  claudeOauthToken: string;
  /** Named subscription tokens, `CLAUDE_OAUTH_TOKEN_<NAME>` by lowercased name; the default is not among them. */
  claudeOauthTokens: Record<string, string>;
  /** The pay-per-use key named `default`, `SKY_ANTHROPIC_API_KEY`; undefined when unset. */
  anthropicApiKey: string | undefined;
  /** Named pay-per-use keys, `SKY_ANTHROPIC_API_KEY_<NAME>` by lowercased name; the plain key is not among them. */
  anthropicApiKeys: Record<string, string>;
  /**
   * Account emails set by hand, by credential name (`default`, a subscription's, `api-key`,
   * `api-key:<name>`): `CLAUDE_OAUTH_EMAIL[_<NAME>]` and `SKY_ANTHROPIC_API_KEY_EMAIL[_<NAME>]`.
   */
  accountEmails: Record<string, string>;
  publicBaseUrl: string;
  runnerBundlePath: string;
  cliBundlePath: string;
  uiDir: string;
  runTimeoutMs: number;
  runProbeMs: number;
  launchDeadlineMs: number;
  spriteMinFreeMb: number;
  spriteMemoryLimitMb: number;
  spriteMemoryReserveMb: number;
  /** How long a permission request or a question may wait before its run fails. */
  approvalWaitMs: number;
  /** How long a publish or sync may wait before its run fails. */
  publishWaitMs: number;
  /** Settings that are set but no longer read, which the boot says it ignores. */
  retiredSettings: string[];
  spritesLongTimeoutMs: number;
  baseProfiles: BaseProfiles;
  webhookSigningKey: string;
  secretEncryptionKey: Buffer;
  /** Pinned Codex executable path for control-plane managed ChatGPT sign-in and token refresh. */
  codexBin: string;
  /** Trusted ChatGPT backend base URL pinned on ChatGPT-authenticated Codex runs. */
  codexChatgptBaseUrl: string;
  /** Trusted OpenAI API base URL pinned on direct API-key Codex runs. */
  codexOpenaiBaseUrl: string;
};

type Env = Record<string, string | undefined>;

/** Settings the API once read and no longer does; one that is still set is named at boot. */
const RETIRED_SETTINGS = ["WAIT_TIMEOUT_MINUTES"];

const NAMED_TOKEN = /^CLAUDE_OAUTH_TOKEN_(.+)$/;
// SKY_ANTHROPIC_API_KEY_EMAIL[_<NAME>] is a key's account email, not a key named `email`
const NAMED_API_KEY = /^SKY_ANTHROPIC_API_KEY_(?!EMAIL(?:_|$))(.+)$/;
const NAMED_EMAIL = /^CLAUDE_OAUTH_EMAIL_(.+)$/;
const NAMED_API_KEY_EMAIL = /^SKY_ANTHROPIC_API_KEY_EMAIL_(.+)$/;

/**
 * The named credentials in `env` that `pattern` matches, by lowercased name, and the variables whose
 * names can't be a credential's. Empty values are skipped: a secret set to nothing holds no credential.
 */
function namedClaudeTokens(env: Env, pattern: RegExp = NAMED_TOKEN) {
  const tokens: Record<string, string> = {};
  const invalid: string[] = [];
  for (const [variable, value] of Object.entries(env)) {
    const suffix = pattern.exec(variable)?.[1];
    if (suffix === undefined || !value) continue;
    const name = suffix.toLowerCase();
    if (
      !/^[a-z0-9_]{1,64}$/.test(name) ||
      name === DEFAULT_CLAUDE_CREDENTIAL ||
      name === POOL_CREDENTIAL ||
      // the Google account's credential name; a named API key may still be called google
      (name === GOOGLE_CREDENTIAL &&
        pattern !== NAMED_API_KEY &&
        pattern !== NAMED_API_KEY_EMAIL)
    ) {
      invalid.push(variable);
    } else {
      tokens[name] = value;
    }
  }
  return { tokens, invalid };
}

/** Hand-set account emails by credential name, and the variables whose names can't be a credential's. */
function accountEmails(env: Env) {
  const subscriptions = namedClaudeTokens(env, NAMED_EMAIL);
  const keys = namedClaudeTokens(env, NAMED_API_KEY_EMAIL);
  const emails: Record<string, string> = { ...subscriptions.tokens };
  for (const [name, email] of Object.entries(keys.tokens)) {
    emails[`api-key:${name}`] = email;
  }
  if (env.CLAUDE_OAUTH_EMAIL)
    emails[DEFAULT_CLAUDE_CREDENTIAL] = env.CLAUDE_OAUTH_EMAIL;
  if (env.SKY_ANTHROPIC_API_KEY_EMAIL) {
    emails["api-key"] = env.SKY_ANTHROPIC_API_KEY_EMAIL;
  }
  // the Google AI Ultra account agy signs in with, and the label of the Gemini key
  if (env.SKY_GOOGLE_EMAIL) emails[GOOGLE_CREDENTIAL] = env.SKY_GOOGLE_EMAIL;
  if (env.SKY_GEMINI_API_KEY_EMAIL) {
    emails[GEMINI_KEY_CREDENTIAL] = env.SKY_GEMINI_API_KEY_EMAIL;
  }
  return { emails, invalid: [...subscriptions.invalid, ...keys.invalid] };
}

/**
 * A union no branch matched reports one issue at the union, "Invalid input"; its branches' own
 * issues, with their full paths, are what name the field that's wrong.
 */
function unionBranchIssues(issue: z.core.$ZodIssue): z.core.$ZodIssue[] {
  if (issue.code !== "invalid_union" || issue.errors.length === 0) {
    return [issue];
  }
  return issue.errors
    .flat()
    .flatMap((inner) =>
      unionBranchIssues({ ...inner, path: [...issue.path, ...inner.path] }),
    );
}

/** Names each bad variable; values stay out of the message since some are secrets. */
export function loadConfig(
  env: Env,
): { ok: true; config: Config } | { ok: false; message: string } {
  const parsed = configSchema.safeParse(env);
  const named = namedClaudeTokens(env);
  const namedKeys = namedClaudeTokens(env, NAMED_API_KEY);
  const emails = accountEmails(env);
  if (
    parsed.success &&
    named.invalid.length === 0 &&
    namedKeys.invalid.length === 0 &&
    emails.invalid.length === 0
  ) {
    const e = parsed.data;
    return {
      ok: true,
      config: {
        apiKey: e.SKY_API_KEY,
        spritesToken: e.SPRITES_TOKEN,
        spritesTokenBeta: e.SPRITES_TOKEN_BETA,
        dataDir: e.DATA_DIR,
        port: e.PORT,
        claudeOauthToken: e.CLAUDE_CODE_OAUTH_TOKEN,
        claudeOauthTokens: named.tokens,
        anthropicApiKey: env.SKY_ANTHROPIC_API_KEY || undefined,
        anthropicApiKeys: namedKeys.tokens,
        accountEmails: emails.emails,
        publicBaseUrl: e.PUBLIC_BASE_URL,
        runnerBundlePath: e.RUNNER_BUNDLE_PATH,
        cliBundlePath: e.CLI_BUNDLE_PATH,
        uiDir: e.UI_DIR,
        runTimeoutMs: e.RUN_TIMEOUT_MINUTES * 60_000,
        runProbeMs:
          (e.RUN_PROBE_MINUTES ?? Math.min(5, e.RUN_TIMEOUT_MINUTES / 2)) *
          60_000,
        launchDeadlineMs: e.LAUNCH_DEADLINE_MINUTES * 60_000,
        spriteMinFreeMb: e.SPRITE_MIN_FREE_MB,
        spriteMemoryLimitMb: e.SPRITE_MEMORY_LIMIT_MB,
        spriteMemoryReserveMb: e.SPRITE_MEMORY_RESERVE_MB,
        approvalWaitMs: e.APPROVAL_WAIT_MINUTES * 60_000,
        publishWaitMs: e.PUBLISH_WAIT_MINUTES * 60_000,
        retiredSettings: RETIRED_SETTINGS.filter((name) => name in env),
        spritesLongTimeoutMs: e.SPRITES_LONG_TIMEOUT_MINUTES * 60_000,
        baseProfiles: e.SKY_BASE_PROFILES,
        webhookSigningKey: e.WEBHOOK_SIGNING_KEY,
        secretEncryptionKey: Buffer.from(e.SECRET_ENCRYPTION_KEY, "base64"),
        codexBin: e.SKY_CODEX_BIN ?? defaultCodexBin(),
        codexChatgptBaseUrl: e.CODEX_CHATGPT_BASE_URL,
        codexOpenaiBaseUrl: e.CODEX_OPENAI_BASE_URL,
      },
    };
  }
  // zod's default issue messages describe the rule, never the input
  const problems = (parsed.success ? [] : parsed.error.issues)
    .flatMap(unionBranchIssues)
    .map((issue) => {
      const name = String(issue.path[0]);
      // a nested path names the field inside a JSON variable, never its value
      const field = issue.path.slice(1).map(String).join(".");
      return env[name] === undefined
        ? `${name} is missing`
        : `${name}${field ? `.${field}` : ""} is invalid: ${issue.message}`;
    });
  // a name is all that is said of a token variable; its value never is
  problems.push(
    ...named.invalid.map(
      (variable) =>
        `${variable} is invalid: a name is lowercase letters, digits and _ (up to 64), and not "default" (which is CLAUDE_CODE_OAUTH_TOKEN), "pool" or "google" (the Google account's)`,
    ),
  );
  problems.push(
    ...namedKeys.invalid.map(
      (variable) =>
        `${variable} is invalid: a name is lowercase letters, digits and _ (up to 64), and not "default" (which is SKY_ANTHROPIC_API_KEY) or "pool"`,
    ),
  );
  problems.push(
    ...emails.invalid.map(
      (variable) =>
        `${variable} is invalid: a name is lowercase letters, digits and _ (up to 64), and not "default" (which is the variable without a name) or "pool", nor "google" (the Google account's) for a subscription`,
    ),
  );
  return { ok: false, message: `invalid config: ${problems.join("; ")}` };
}
