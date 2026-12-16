import {
  AGY_CREDENTIAL_SECRETS,
  AGY_OAUTH_SECRET,
  AgentId,
  type AutoApprove,
  AutoApproveConfig,
  BaseProfileMcpServer,
  CODEX_OPENAI_API_KEY_SECRET,
  CodexAccountName,
  FX_CREDENTIAL_SECRETS,
  FX_GATEWAY_SECRET,
  isPublishRequest,
  RunId,
} from "@sky/shared";
import { z } from "zod";
import { PolicyPattern } from "./policy.js";

const json = z.string().transform((s, ctx) => {
  try {
    return JSON.parse(s) as unknown;
  } catch {
    ctx.issues.push({ code: "custom", message: "expected JSON", input: s });
    return z.NEVER;
  }
});

/** A Codex plugin id, `<plugin>@<marketplace>`: written into Codex's config as a TOML key, so it holds nothing that could quote out of one. */
const CODEX_PLUGIN_ID =
  /^[A-Za-z0-9][A-Za-z0-9._-]*@[A-Za-z0-9][A-Za-z0-9._-]*$/;

const Env = z.object({
  AGENT_ID: AgentId,
  RUN_ID: RunId,
  PROMPT: z.string().min(1),
  SESSION_ID: z
    .string()
    .optional()
    .transform((s) => s || undefined),
  API_BASE_URL: z.url(),
  AGENT_TOKEN: z.string().min(1),
  // which agent drives the session: Claude Code through the Agent SDK, or Codex through its app server
  // (`codex.ts`) with direct OpenAI access, fx through `fx acp` (`fx.ts`) with Google or Vercel,
  // or Google's Antigravity CLI
  // through `agy acp` (`agy.ts`), which runs on its own OAuth token or a Gemini key
  SKY_RUNTIME: z
    .enum(["claude-code", "codex", "fx", "agy"])
    .default("claude-code"),
  // the agy session's model and reasoning effort, passed to `agy acp` as --model and --effort; agy's own default when unset
  SKY_AGY_MODEL: z
    .string()
    .optional()
    .transform((s) => s || undefined),
  SKY_AGY_EFFORT: z
    .string()
    .optional()
    .transform((s) => s || undefined),
  // The launcher supplies a native GPT model ID or leaves selection to Codex.
  SKY_CODEX_MODEL: z
    .string()
    .optional()
    .transform((s) => s || undefined),
  // the fx session's model, as its provider names it; the provider's default when unset
  SKY_FX_MODEL: z
    .string()
    .optional()
    .transform((s) => s || undefined),
  // the fx provider: `google` (Google AI Ultra or a Gemini key) or `gateway`; inferred from the credentials when unset
  SKY_FX_PROVIDER: z
    .enum(["google", "gateway"])
    .optional()
    .or(z.literal("").transform(() => undefined)),
  // the Codex plugins a run turns on, as `<plugin>@<marketplace>` separated by commas; the environment's
  // setup installs them under the run's Codex home. Their hooks run without Codex's per-hook trust
  SKY_CODEX_PLUGINS: z
    .string()
    .optional()
    .transform((s) =>
      (s ?? "")
        .split(",")
        .map((name) => name.trim())
        .filter(Boolean),
    )
    .pipe(z.array(z.string().regex(CODEX_PLUGIN_ID))),
  // the environment's `refresh` script, run before the session (`refresh.ts`); absent when it has none
  SKY_REFRESH: z
    .string()
    .optional()
    .transform((s) => s || undefined),
  // how long that script may run, in seconds; an env secret may set it, and what isn't a positive number is ignored
  SKY_REFRESH_TIMEOUT_SECONDS: z
    .string()
    .optional()
    .transform((s) => {
      const seconds = Number(s);
      return s && Number.isFinite(seconds) && seconds > 0 ? seconds : undefined;
    }),
  // which credential the Claude session uses, and its value, which only the Claude subprocess reads,
  // so it never enters Config: the subscription token for `oauth`, `SKY_CLAUDE_API_KEY` for `api-key`
  SKY_CLAUDE_AUTH: z.enum(["oauth", "api-key"]).default("oauth"),
  CLAUDE_CODE_OAUTH_TOKEN: z.string().min(1).optional(),
  SKY_CLAUDE_API_KEY: z.string().min(1).optional(),
  REPO_DIR: z.string().min(1).default("/workspace/repo"),
  WORKTREES_DIR: z.string().min(1).default("/workspace/worktrees"),
  APPROVAL_POLICY: json.pipe(z.array(PolicyPattern)).default([]),
  AUTO_APPROVE: json.pipe(AutoApproveConfig).default({
    defaults: true,
    commands: [],
  }),
  // a permission request or a question waits this long; a publish or sync, the second
  APPROVAL_WAIT_MINUTES: z.coerce.number().positive().default(5),
  PUBLISH_WAIT_MINUTES: z.coerce.number().positive().default(60),
  // what is left of the launch's deadline when the API starts the runner; the API fails a run that hasn't
  // reported by then, so worktree setup's wait for the repo lock ends inside it
  LAUNCH_DEADLINE_MINUTES: z.coerce.number().positive().default(15),
  // the env's base profile: variables for the session, and the lines it is told to follow before finishing
  SKY_SESSION_ENV: json.pipe(z.record(z.string(), z.string())).default({}),
  SKY_CHECKS: json.pipe(z.array(z.string().min(1))).default([]),
  SKY_MCP_SERVERS: json
    .pipe(z.record(z.string(), BaseProfileMcpServer))
    .default({}),
  // the store checkout's directory below $HOME; the API sets it with the base profile's store, so it is absent without one
  SKY_STORE_HOME: z
    .string()
    .optional()
    .transform((s) => s || undefined),
  START_BRANCH: z
    .string()
    .optional()
    .transform((s) => s || undefined),
  // the memory cap in MB of the sprite's Sky cgroup, which the API set up before starting this runner;
  // absent when the cap is off or could not be set, and then the run is not capped
  SKY_MEMORY_CAP_MB: z.coerce
    .number()
    .int()
    .positive()
    .optional()
    .or(z.literal("").transform(() => undefined)),
});

/**
 * The variable holding the credential the run's session can't start without: for Claude Code, the one
 * `SKY_CLAUDE_AUTH` names. Codex takes an explicit selection, checked separately. For
 * fx, the first of its three credentials the env holds (`fx.ts` picks among them), else the gateway key;
 * for agy, its OAuth token or else a Gemini key (`agy.ts`), the token when neither is held.
 */
const credentialVariable = (env: NodeJS.ProcessEnv) =>
  env.SKY_RUNTIME === "agy"
    ? (AGY_CREDENTIAL_SECRETS.find((name) => env[name]) ?? AGY_OAUTH_SECRET)
    : env.SKY_RUNTIME === "fx"
      ? (FX_CREDENTIAL_SECRETS.find((name) => env[name]) ?? CODEX_KEY_ENV)
      : env.SKY_RUNTIME === "codex"
        ? "SKY_CODEX_AUTH"
        : env.SKY_CLAUDE_AUTH === "api-key"
          ? "SKY_CLAUDE_API_KEY"
          : "CLAUDE_CODE_OAUTH_TOKEN";

/** Legacy export used by the fx gateway and refresh filters. */
export const CODEX_KEY_ENV = FX_GATEWAY_SECRET;

type CodexSelection =
  | { mode: "chatgpt"; account: string }
  | { mode: "api-key" };

// The API chooses billing. Only the choice belongs in the launch file.
function codexSelection(env: NodeJS.ProcessEnv): CodexSelection {
  if (env[FX_GATEWAY_SECRET] || env[CODEX_OPENAI_API_KEY_SECRET]) {
    throw new ConfigError("unexpected model credential in Codex launch");
  }
  if (env.SKY_CODEX_AUTH === "api-key" && !env.SKY_CODEX_ACCOUNT)
    return { mode: "api-key" };
  if (env.SKY_CODEX_AUTH === "chatgpt") {
    const account = CodexAccountName.safeParse(env.SKY_CODEX_ACCOUNT);
    if (account.success) return { mode: "chatgpt", account: account.data };
  }
  throw new ConfigError("invalid SKY_CODEX_AUTH or SKY_CODEX_ACCOUNT");
}

export type Config = {
  /**
   * `codex` when `SKY_RUNTIME=codex`, which runs through `runCodexSession`, or `fx` when it is `fx`
   * (`runFxSession`); absent for Claude Code, so a Claude Code run's config holds no runtime field at all.
   */
  runtime?: "codex" | "fx" | "agy";
  /** The agy session's model, from `SKY_AGY_MODEL`; set only on an agy run that names one. */
  agyModel?: string;
  /** The agy reasoning effort, from `SKY_AGY_EFFORT`; set only on an agy run that names one. */
  agyEffort?: string;
  /** The fx session's model, from `SKY_FX_MODEL`; set only on an fx run that names one. */
  fxModel?: string;
  /** The fx provider, from `SKY_FX_PROVIDER`; set only on an fx run that names one. */
  fxProvider?: "google" | "gateway";
  codexAuth?: CodexSelection;
  /** The Codex session's model, from `SKY_CODEX_MODEL`; set only on a Codex run that names one. */
  codexModel?: string;
  /** The Codex plugins the run turns on, from `SKY_CODEX_PLUGINS`; set only on a Codex run that names some. */
  codexPlugins?: string[];
  /** The environment's refresh script, from `SKY_REFRESH`; set only when the env has one. */
  refresh?: string;
  /** What `SKY_REFRESH_TIMEOUT_SECONDS` asks the refresh's budget to be, in ms; `refresh.ts` bounds it. */
  refreshTimeoutMs?: number;
  agentId: AgentId;
  runId: RunId;
  prompt: string;
  sessionId: string | undefined;
  apiBaseUrl: string;
  agentToken: string;
  /** The credential the session authenticates with; its value is read from the env by `claudeProcessEnv`. */
  claudeAuth: "oauth" | "api-key";
  repoDir: string;
  worktreesDir: string;
  /** Tool-call patterns that wait for a person's approval; see `matchesPolicy`. */
  approvalPolicy: string[];
  /** Read-only Bash commands that skip `approvalPolicy`; see `isAutoApproved`. */
  autoApprove: AutoApprove;
  /** Variables set in the session on top of the runner's own env. */
  sessionEnv: Record<string, string>;
  /** Instruction lines or commands the agent is told to run before it finishes; none when empty. */
  checks: string[];
  /** The base profile's MCP servers, secrets as names; passed to every session whatever the sprite's config holds. */
  mcpServers: Record<string, BaseProfileMcpServer>;
  /** How long one wait for an answer or a permission request may last before the run fails. */
  approvalWaitMs: number;
  /** How long one wait for the person on the agent's own publish or sync may last before the run fails. */
  publishWaitMs: number;
  /**
   * The time the launch has left, counted from this process's start, before the API fails the run
   * as `launch_timeout`; the wait for the repo lock ends early enough inside it to report its own failure.
   */
  launchDeadlineMs: number;
  /** The store checkout's directory below the session's home, from `SKY_STORE_HOME`; none without a base profile's store. */
  storeHome?: string | undefined;
  /** An existing GitHub branch the agent's work continues; `publish` updates it instead of `claude/<agentId>`. */
  startBranch: string | undefined;
  /** The memory cap in MB of the cgroup the run's work is in, from `SKY_MEMORY_CAP_MB`; none when the run is not capped. */
  memoryCapMb?: number;
};

export class ConfigError extends Error {}

export function loadConfig(env: NodeJS.ProcessEnv): Config {
  const parsed = Env.safeParse(env);
  const credential = credentialVariable(env);
  if (!parsed.success || !env[credential]) {
    // keys only: issue messages can quote the received value, and two of these are secrets
    const keys = [
      ...new Set([
        ...(parsed.success
          ? []
          : parsed.error.issues.map((i) => String(i.path[0]))),
        ...(env[credential] ? [] : [credential]),
      ]),
    ];
    const hint =
      env.SKY_RUNTIME === "codex" && !env.SKY_CODEX_AUTH
        ? ". Select a ChatGPT account or direct API billing. AI_GATEWAY_API_KEY is for fx only."
        : "";
    throw new ConfigError(`missing or invalid env: ${keys.join(", ")}${hint}`);
  }
  const e = parsed.data;
  if (
    e.SKY_RUNTIME === "codex" &&
    e.SKY_CODEX_MODEL &&
    !/^gpt-[a-z0-9][a-z0-9._-]{0,194}$/.test(e.SKY_CODEX_MODEL)
  )
    throw new ConfigError("SKY_CODEX_MODEL requires a native GPT model ID");
  return {
    ...(e.SKY_RUNTIME === "fx" && {
      runtime: e.SKY_RUNTIME,
      ...(e.SKY_FX_MODEL && { fxModel: e.SKY_FX_MODEL }),
      ...(e.SKY_FX_PROVIDER && { fxProvider: e.SKY_FX_PROVIDER }),
    }),
    ...(e.SKY_RUNTIME === "agy" && {
      runtime: e.SKY_RUNTIME,
      ...(e.SKY_AGY_MODEL && { agyModel: e.SKY_AGY_MODEL }),
      ...(e.SKY_AGY_EFFORT && { agyEffort: e.SKY_AGY_EFFORT }),
    }),
    ...(e.SKY_RUNTIME === "codex" && {
      runtime: e.SKY_RUNTIME,
      codexAuth: codexSelection(env),
      ...(e.SKY_CODEX_MODEL && { codexModel: e.SKY_CODEX_MODEL }),
      ...(e.SKY_CODEX_PLUGINS.length > 0 && {
        codexPlugins: e.SKY_CODEX_PLUGINS,
      }),
    }),
    ...(e.SKY_REFRESH && { refresh: e.SKY_REFRESH }),
    ...(e.SKY_REFRESH_TIMEOUT_SECONDS !== undefined && {
      refreshTimeoutMs: e.SKY_REFRESH_TIMEOUT_SECONDS * 1000,
    }),
    agentId: e.AGENT_ID,
    runId: e.RUN_ID,
    prompt: e.PROMPT,
    sessionId: e.SESSION_ID,
    apiBaseUrl: e.API_BASE_URL,
    agentToken: e.AGENT_TOKEN,
    claudeAuth: e.SKY_CLAUDE_AUTH,
    repoDir: e.REPO_DIR,
    worktreesDir: e.WORKTREES_DIR,
    approvalPolicy: e.APPROVAL_POLICY,
    autoApprove: e.AUTO_APPROVE,
    sessionEnv: e.SKY_SESSION_ENV,
    checks: e.SKY_CHECKS,
    mcpServers: e.SKY_MCP_SERVERS,
    approvalWaitMs: e.APPROVAL_WAIT_MINUTES * 60_000,
    publishWaitMs: e.PUBLISH_WAIT_MINUTES * 60_000,
    launchDeadlineMs: e.LAUNCH_DEADLINE_MINUTES * 60_000,
    storeHome: e.SKY_STORE_HOME,
    startBranch: e.START_BRANCH,
    ...(e.SKY_MEMORY_CAP_MB !== undefined && {
      memoryCapMb: e.SKY_MEMORY_CAP_MB,
    }),
  };
}

/** How long a wait on this request may last: a publish or sync has its own, longer limit. */
export const waitMsFor = (
  config: Pick<Config, "approvalWaitMs" | "publishWaitMs">,
  request: { kind: string; toolName?: string },
) => (isPublishRequest(request) ? config.publishWaitMs : config.approvalWaitMs);

/** The longest any one wait may last, which bounds what must outlast every wait. */
export const longestWaitMs = (
  config: Pick<Config, "approvalWaitMs" | "publishWaitMs">,
) => Math.max(config.approvalWaitMs, config.publishWaitMs);
