import { z } from "zod";
import { commandEntryProblem } from "./auto-approve.js";
import { BaseProfileName } from "./base-profile.js";
import {
  ClaudeCredentialName,
  ClaudeFallback,
  ClaudeSubscriptionName,
} from "./claude-credential.js";
import { CodexEnvironmentAuth } from "./codex-account.js";
import { EventType } from "./event.js";
import { EnvironmentId, WebhookId } from "./ids.js";
import { Webhook } from "./webhook.js";

export const EnvironmentStatus = z.enum(["provisioning", "ready", "failed"]);
export type EnvironmentStatus = z.infer<typeof EnvironmentStatus>;

/** Which agent drives an environment's runs: Claude Code, Codex, fx or Google's Antigravity CLI (`agy`). */
export const Runtime = z.enum(["claude-code", "codex", "fx", "agy"]);
export type Runtime = z.infer<typeof Runtime>;

/** The env secret an fx run's Vercel AI Gateway calls carry; Vercel AI Gateway belongs exclusively to fx. */
export const FX_GATEWAY_SECRET = "AI_GATEWAY_API_KEY";
/** Compatibility alias for `FX_GATEWAY_SECRET`. */
export const CODEX_GATEWAY_SECRET = FX_GATEWAY_SECRET;

/** The opt-in env secret holding a direct OpenAI API key for Codex runs, distinct from project `OPENAI_API_KEY` and Vercel. */
export const CODEX_OPENAI_API_KEY_SECRET = "SKY_CODEX_OPENAI_API_KEY";

/** The env secret holding fx's `google-auth.json` (from `fx login google`, a Google AI Ultra sign-in). */
export const FX_GOOGLE_AUTH_SECRET = "FX_GOOGLE_AUTH_JSON";
/** The env secret holding a Gemini API key, which fx can use as its Google credential and agy as its model key. */
export const GEMINI_API_SECRET = "GEMINI_API_KEY";
/** The secrets an fx run can reach its model with, any one of them: Google AI Ultra, a Gemini key or the AI Gateway key. */
export const FX_CREDENTIAL_SECRETS = [
  FX_GOOGLE_AUTH_SECRET,
  GEMINI_API_SECRET,
  CODEX_GATEWAY_SECRET,
] as const;

/** The env secret holding the Antigravity CLI's OAuth token, written to its token file for the run. */
export const AGY_OAUTH_SECRET = "AGY_OAUTH_TOKEN";
/** The secrets an `agy` run can reach its model with, any one of them: the OAuth token or a Gemini key. */
export const AGY_CREDENTIAL_SECRETS = [
  AGY_OAUTH_SECRET,
  GEMINI_API_SECRET,
] as const;

/** Which Bash commands run without an approval request; see `isAutoApproved`. */
export const AutoApproveConfig = z.strictObject({
  /** Keep the built-in read-only commands; false leaves only `commands` (none turns it off). */
  defaults: z.boolean().default(true),
  /** Commands added to the built-ins, each the leading words of a command, e.g. `git tag --list`. */
  commands: z
    .array(
      z
        .string()
        .max(200)
        .superRefine((entry, ctx) => {
          const problem = commandEntryProblem(entry);
          if (problem) ctx.addIssue({ code: "custom", message: problem });
        }),
    )
    .max(64)
    .default(() => []),
});

/** The longest `refresh` script, in characters; it rides in the runner's env file. */
export const REFRESH_MAX = 20_000;

/** The longest environment `owner`, in characters, after trimming. */
export const OWNER_MAX = 60;

/** What an environment's webhook delivers when `events` is left out. */
export const DEFAULT_ENVIRONMENT_WEBHOOK_EVENTS: [EventType, ...EventType[]] = [
  "run.waiting",
  "run.finished",
  "run.failed",
  "run.stopped",
  "runner.warning",
];

/**
 * The one webhook an environment owns, as `env.yaml` writes it. The signing secret is no field: it is
 * the environment's `SKY_WEBHOOK_SECRET` secret, copied into the webhook when the environment is applied.
 */
export const EnvironmentWebhookSpec = z.strictObject({
  /** https only, like any webhook: payloads carry tool input and output */
  url: Webhook.shape.url,
  format: z.enum(["openbot", "standard"]),
  events: z
    .array(EventType)
    .nonempty()
    .default(() => [...DEFAULT_ENVIRONMENT_WEBHOOK_EVENTS]),
});
export type EnvironmentWebhookSpec = z.infer<typeof EnvironmentWebhookSpec>;

/** The env secret an environment's webhook is signed with. */
export const WEBHOOK_SECRET_NAME = "SKY_WEBHOOK_SECRET";

/** Which Sprites generation hosts an environment's sandbox: `v2` is Fly's beta. Fixed when the environment is created. */
export const SpritesVersion = z.enum(["v1", "v2"]);
export type SpritesVersion = z.infer<typeof SpritesVersion>;

/** What a v2 sprite is created with when the environment names no size. */
export const V2_DEFAULT_MEMORY_GB = 16;
export const V2_DEFAULT_CPUS = 8;
/** The most a v2 sprite takes: `max_ram_gb` up to 32, `max_cpus` 1 to 16. */
export const V2_MAX_MEMORY_GB = 32;
export const V2_MAX_CPUS = 16;
/**
 * How an environment lays out its agents: `shared` runs every one in a git worktree on the environment's
 * one sprite; `per-agent` is to give each agent its own sprite, forked from the environment's checkpoint,
 * which needs Sprites 2, and launches as `shared` until the forking lands. A change reaches agents created
 * after it; an agent keeps the sprite it is on.
 */
export const Isolation = z.enum(["shared", "per-agent"]);
export type Isolation = z.infer<typeof Isolation>;

/** Why an environment on `sprites` can't take `isolation`, or null when it can: forking needs Sprites 2. */
export const isolationProblem = (
  sprites: SpritesVersion,
  isolation: Isolation,
): string | null =>
  isolation === "per-agent" && sprites !== "v2"
    ? "isolation: per-agent needs Sprites 2; create a new environment with sprites: v2 to use it"
    : null;

/** The least `memoryMb` an environment may name. */
export const MEMORY_MB_MIN = 1024;

/** The memory limit an environment's work is capped below, as the API reports it; `limitMb` 0 is the cap off. */
export const EnvironmentMemory = z.object({
  limitMb: z.int().min(0),
  source: z.enum(["environment", "server"]),
});
export type EnvironmentMemory = z.infer<typeof EnvironmentMemory>;

export const Environment = z.object({
  id: EnvironmentId,
  name: z.string().trim().min(1).max(100),
  /** GitHub `owner/name`; reaches a `git clone` inside the sprite, so nothing beyond the slug charset. */
  repo: z
    .string()
    .regex(
      /^[A-Za-z0-9-]+\/[A-Za-z0-9._-]+$/,
      "expected a GitHub repo as owner/name",
    ),
  /** Shell script run once after clone, before the checkpoint. */
  setup: z.string(),
  /**
   * Shell script the runner runs before every run, on every runtime, with the agent's own env and
   * rights (see `runner/src/refresh.ts`): it brings what `setup` installed up to date without a
   * reprovision. Empty is none; changing it never reprovisions.
   */
  refresh: z.string().max(REFRESH_MAX).default(""),
  /** Name of a server-side base profile applied before `setup`; null applies none. */
  base: BaseProfileName.nullable().default(null),
  status: EnvironmentStatus,
  /** When `status` last changed: its creation, then each move between provisioning, ready and failed. */
  statusChangedAt: z.iso.datetime(),
  spriteName: z.string().min(1),
  /** Null until the post-setup checkpoint exists. */
  checkpointId: z.string().min(1).nullable(),
  /** The Sprites generation of the sandbox; `v1` unless the environment was created on the beta. */
  sprites: SpritesVersion.default("v1"),
  /** A v2 sprite's memory in GB (1 to 32); null on v1, and on v2 until create fills in the default. Fixed at create. */
  memoryGb: z.int().min(1).max(V2_MAX_MEMORY_GB).nullable().default(null),
  /** A v2 sprite's vCPUs (1 to 16); null on v1, and on v2 until create fills in the default. Fixed at create. */
  cpus: z.int().min(1).max(V2_MAX_CPUS).nullable().default(null),
  /** Max agents running at once in this environment's sprite. */
  concurrency: z.int().positive().default(3),
  /**
   * The sprite's real host memory limit in MB, as the operator knows it; null uses the server's
   * `SPRITE_MEMORY_LIMIT_MB`. Sky never sets it on Sprites: it only caps its work below it, so a value
   * above the sprite's real limit lets the host kill the sprite.
   */
  memoryMb: z.int().min(MEMORY_MB_MIN).nullable().default(null),
  /** How the environment's agents are laid out; `per-agent` only on `sprites: v2`. Changes without a reprovision. */
  isolation: Isolation.default("shared"),
  /** Tool-name patterns whose calls wait for an approval decision. */
  approvalPolicy: z.array(z.string().min(1)).default(() => []),
  /** Read-only Bash commands that skip `approvalPolicy`; anything unlisted keeps asking. */
  autoApprove: AutoApproveConfig.default(() => ({
    defaults: true,
    commands: [],
  })),
  /** Which Claude credential this environment's runs use: a subscription name, `api-key` or `pool`; null is the default token, and `default` is stored as null. */
  claudeCredential: ClaudeCredentialName.nullable().default(null),
  /** With `claudeCredential: pool`, the subscriptions it may use, in failover order; null is every one the server holds. */
  claudePool: z
    .array(ClaudeSubscriptionName)
    .min(1)
    .max(32)
    .refine((names) => new Set(names).size === names.length, {
      error: "a subscription is named once",
    })
    .nullable()
    .default(null),
  /** What a run does while its subscription is at its usage limit: use the API key, or fail the launch. */
  claudeFallback: ClaudeFallback.default("api-key"),
  /** The runtime set by `PUT /v1/environments/:id/runtime`; null follows the env's `SKY_RUNTIME` secret, else Claude Code. */
  runtime: Runtime.nullable().default(null),
  /** The Codex auth selected by `PUT /v1/environments/:id/codex-account`: a ChatGPT account name, `api-key`, or null (unconfigured). */
  codexAccount: CodexEnvironmentAuth.nullable().default(null),
  /** The PM's name, free text shown on the dashboard as "PM"; null is not set, and a blank one parses to null. */
  owner: z
    .string()
    .trim()
    .max(OWNER_MAX)
    .transform((owner) => owner || null)
    .nullable()
    .default(null),
  /** The environment's one webhook, kept by `sky apply`; null has none. Never carries the signing secret. */
  webhook: EnvironmentWebhookSpec.extend({ id: WebhookId })
    .nullable()
    .default(null),
});
export type Environment = z.infer<typeof Environment>;
