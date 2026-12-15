import type {
  AgentId,
  AgentStatus,
  ApiKeyId,
  EnvironmentId,
  EnvironmentStatus,
  EventType,
  PendingRequest,
  PreviewState,
  RequestId,
  RunId,
  RunRollup,
  RunStatus,
  StoredDecision,
  WebhookId,
} from "@sky/shared";
import { type AnyColumn, sql } from "drizzle-orm";
import {
  type AnySQLiteColumn,
  blob,
  check,
  index,
  integer,
  primaryKey,
  real,
  sqliteTable,
  text,
  uniqueIndex,
} from "drizzle-orm/sqlite-core";

// bare column name: drizzle qualifies `${t.col}` with the table, which breaks the `__new_<table>` copy a rebuild creates
const c = (column: AnyColumn) => sql.identifier(column.name);

// UTC ISO-8601, the form `z.iso.datetime()` accepts
const isoUtc = (column: AnyColumn) =>
  sql`${c(column)} glob '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]T[0-9][0-9]:[0-9][0-9]:[0-9][0-9]*Z'`;

// the provisioning step that failed; the CHECK on `failure_step` spells the same list
export const environmentFailureSteps = [
  "create",
  "clone",
  "setup",
  "checkpoint",
] as const;

// what an environment does while its subscription is at its limit; no CHECK on the column, which would make drizzle-kit rebuild the table, so the API validates it
export const claudeFallbacks = ["api-key", "none"] as const;

// an environment's sandbox layout; no CHECK, for the same reason, and the API refuses "per-agent" on a v1 environment
export const isolations = ["shared", "per-agent"] as const;

// a Codex ChatGPT account's stored health; the CHECK on `status` spells the same list
export const codexAccountStatuses = [
  "connected",
  "revoked",
  "expired",
] as const;

// what an API key may do; the CHECK on `role` spells the same list
export const apiKeyRoles = ["admin", "runs"] as const;

// a webhook delivery's lifecycle; the CHECK on `status` spells the same list
export const deliveryStatuses = ["pending", "delivered", "failed"] as const;

// what a run waits on; the CHECK on `kind` spells the same list
export const requestKinds = ["question", "approval"] as const;

// a stored env value, a plain setting (sealed like a value but never hidden from output), or a Sprites connector whose connection id the runner gets under the name; the CHECK on `kind` spells the same list
export const secretKinds = ["value", "plain", "connector"] as const;

// a pull request's state as GitHub last showed it; no CHECK on `pr_state`, for the same reason as agents.archived_at
export const pullRequestStates = ["open", "draft", "merged", "closed"] as const;

// an env-var name, the rule `^[A-Za-z_][A-Za-z0-9_]*$` in glob form
const envVarName = (column: AnyColumn) =>
  sql`${c(column)} glob '[A-Za-z_]*' and ${c(column)} not glob '*[^A-Za-z0-9_]*'`;

// stamped by the database, so no insert path can omit or misformat it
const stampedAt = (name: string) =>
  text(name).notNull().default(sql`(strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))`);

const createdAt = () => stampedAt("created_at");

export const environments = sqliteTable(
  "environments",
  {
    id: text().$type<EnvironmentId>().primaryKey(),
    name: text().notNull(),
    repo: text().notNull(),
    setup: text().notNull(),
    // the script every run's runner runs first; '' is none
    refresh: text().notNull().default(""),
    // the name of a base profile in the API's config; null applies none
    base: text(),
    status: text().$type<EnvironmentStatus>().notNull(),
    // when `status` last changed; the API sets it with every change
    statusChangedAt: stampedAt("status_changed_at"),
    spriteName: text("sprite_name").notNull(),
    checkpointId: text("checkpoint_id"),
    concurrency: integer().notNull().default(3),
    // the Sprites generation hosting the sandbox, fixed at create; no CHECK, for the same reason as claude_fallback
    sprites: text({ enum: ["v1", "v2"] })
      .notNull()
      .default("v1"),
    // a v2 sprite's size, fixed at create; null on v1. No CHECK, so the API's limits can move with Fly's
    memoryGb: integer("memory_gb"),
    cpus: integer(),
    // the sprite's real host memory limit in MB as the operator knows it; null uses the server's SPRITE_MEMORY_LIMIT_MB. No CHECK, for the same reason as claude_fallback
    memoryMb: integer("memory_mb"),
    // how the environment's agents are laid out: "shared" runs every one in a worktree on sprite_name, "per-agent" is to give each its own sprite and launches as "shared" until the forking lands; a change reaches agents created after it
    isolation: text({ enum: isolations }).notNull().default("shared"),
    approvalPolicy: text("approval_policy", { mode: "json" })
      .$type<string[]>()
      .notNull()
      .default([]),
    autoApprove: text("auto_approve", { mode: "json" })
      .$type<{ defaults: boolean; commands: string[] }>()
      .notNull()
      .default({ defaults: true, commands: [] }),
    // a subscription name, "api-key", "pool", or null for the default token; names only, never a value
    claudeCredential: text("claude_credential"),
    // with claude_credential "pool": the subscription names it may use, in order; null means every one. No CHECK, for the same reason
    claudePool: text("claude_pool", { mode: "json" }).$type<string[] | null>(),
    claudeFallback: text("claude_fallback", { enum: claudeFallbacks })
      .notNull()
      .default("api-key"),
    // "claude-code", "codex", "fx" or "agy", set by `sky env set-runtime`; null follows the env's SKY_RUNTIME secret. No CHECK, for the same reason as claude_fallback
    runtime: text({ enum: ["claude-code", "codex", "fx", "agy"] }),
    // ChatGPT account name or explicit API billing set by `sky env set-codex`; null leaves Codex unconfigured. No CHECK, for the same reason as claude_fallback
    codexAccount: text("codex_account"),
    // the PM's name, free text capped by OWNER_MAX in @sky/shared; null is not set. No CHECK, for the same reason as claude_fallback
    owner: text(),
    // set when the sprite stopped answering ("unreachable") after three failed calls in a row, with the last error and when; cleared by the next call that gets through and by every reprovision. status stays the provisioning status. No CHECK, for the same reason as claude_fallback
    health: text({ enum: ["unreachable"] }),
    healthError: text("health_error"),
    healthAt: text("health_at"),
    // the webhook `sky apply` keeps for this environment; null has none. The webhook row is deleted on its own, which clears this
    webhookId: text("webhook_id")
      .$type<WebhookId>()
      .references((): AnySQLiteColumn => webhooks.id, { onDelete: "set null" }),
    failureStep: text("failure_step", { enum: environmentFailureSteps }),
    // redacted and truncated by the API before it lands here
    failureStderr: text("failure_stderr"),
    createdAt: createdAt(),
  },
  (t) => [
    uniqueIndex("environments_name").on(t.name),
    check(
      "environments_status",
      sql`${c(t.status)} in ('provisioning', 'ready', 'failed')`,
    ),
    check("environments_concurrency", sql`${c(t.concurrency)} > 0`),
    check(
      "environments_approval_policy",
      sql`json_type(${c(t.approvalPolicy)}) = 'array'`,
    ),
    check(
      "environments_auto_approve",
      sql`json_type(${c(t.autoApprove)}) = 'object'`,
    ),
    check(
      "environments_failure_step",
      sql`${c(t.failureStep)} in ('create', 'clone', 'setup', 'checkpoint')`,
    ),
    check(
      "environments_failure_stderr",
      sql`length(${c(t.failureStderr)}) <= 4000`,
    ),
    check("environments_created_at", isoUtc(t.createdAt)),
    check("environments_status_changed_at", isoUtc(t.statusChangedAt)),
  ],
);

// keys are revoked, never deleted, so the agents and webhooks that reference one need no ON DELETE
export const apiKeys = sqliteTable(
  "api_keys",
  {
    id: text().$type<ApiKeyId>().primaryKey(),
    name: text().notNull(),
    // lowercase-hex sha-256 of the secret; the secret itself is never stored
    keyHash: text("key_hash").notNull(),
    role: text({ enum: apiKeyRoles }).notNull(),
    environmentIds: text("environment_ids", { mode: "json" })
      .$type<EnvironmentId[]>()
      .notNull(),
    createdAt: createdAt(),
    revokedAt: text("revoked_at"),
    lastUsedAt: text("last_used_at"),
  },
  (t) => [
    uniqueIndex("api_keys_key_hash").on(t.keyHash),
    check("api_keys_role", sql`${c(t.role)} in ('admin', 'runs')`),
    check(
      "api_keys_environment_ids",
      sql`json_type(${c(t.environmentIds)}) = 'array'`,
    ),
    check("api_keys_created_at", isoUtc(t.createdAt)),
    check("api_keys_revoked_at", isoUtc(t.revokedAt)),
    check("api_keys_last_used_at", isoUtc(t.lastUsedAt)),
  ],
);

export const agents = sqliteTable(
  "agents",
  {
    id: text().$type<AgentId>().primaryKey(),
    envId: text("env_id")
      .$type<EnvironmentId>()
      .notNull()
      .references(() => environments.id),
    sessionId: text("session_id"),
    // the runtime ("claude-code", "codex", "fx" or "agy") session_id belongs to; null for a session started before it was recorded. No CHECK, for the same reason as archivedAt
    sessionRuntime: text("session_runtime", {
      enum: ["claude-code", "codex", "fx", "agy"],
    }),
    // the Codex auth binding ("api-key" or "chatgpt:<name>") session_id belongs to; null for non-Codex or pre-migration sessions. No CHECK, for the same reason as archivedAt
    sessionCodexAuth: text("session_codex_auth"),
    branch: text().$type<`claude/${AgentId}`>().notNull(),
    status: text().$type<AgentStatus>().notNull(),
    createdAt: createdAt(),
    // no CHECK: adding one makes drizzle-kit rebuild the table; the API writes toISOString() only
    archivedAt: text("archived_at"),
    // the existing GitHub branch the agent started from and publishes to; null means it uses `branch`.
    // no CHECK, for the same reason as archivedAt; the API validates the name
    remoteBranch: text("remote_branch"),
    // the pull request a run's publish reported, or a lookup found from the branch; a new number clears the cache below.
    // No CHECK on any pr_ column, for the same reason as archivedAt
    prNumber: integer("pr_number"),
    prUrl: text("pr_url"),
    // the PR as the last lookup found it; all null until one has
    prTitle: text("pr_title"),
    prState: text("pr_state", { enum: pullRequestStates }),
    // when it was merged or closed; null while open
    prClosedAt: text("pr_closed_at"),
    prLookedUpAt: text("pr_looked_up_at"),
    // when a rebuild or retry of the environment kept this unarchived agent and dropped its worktree; its next run starts a new one and says so, and creating that run clears it. No CHECK, for the same reason as archivedAt
    rebuiltAt: text("rebuilt_at"),
    // the key that started the agent; null means an admin did
    ownerKeyId: text("owner_key_id")
      .$type<ApiKeyId>()
      .references(() => apiKeys.id),
  },
  (t) => [
    index("agents_env_id").on(t.envId),
    index("agents_owner_key_id").on(t.ownerKeyId),
    check(
      "agents_status",
      sql`${c(t.status)} in ('idle', 'running', 'waiting')`,
    ),
    check("agents_branch", sql`${c(t.branch)} = 'claude/' || ${c(t.id)}`),
    check("agents_created_at", isoUtc(t.createdAt)),
  ],
);

// the one running preview of an environment: its sprite has a single HTTP port, so env_id is the key and
// starting another agent's preview replaces the row
export const previews = sqliteTable(
  "previews",
  {
    envId: text("env_id")
      .$type<EnvironmentId>()
      .primaryKey()
      .references(() => environments.id),
    agentId: text("agent_id")
      .$type<AgentId>()
      .notNull()
      .references(() => agents.id),
    port: integer().notNull(),
    // the commands as run; no build when null
    buildCmd: text("build_cmd"),
    startCmd: text("start_cmd").notNull(),
    // how far the start is; the CHECK on `state` spells the shared `PreviewState` list
    state: text().$type<PreviewState>().notNull(),
    // why a failed preview failed (redacted, cut), and whose fault: "command" is the user's build or start
    // command, "sprite" the platform's. Both null until it fails
    detail: text(),
    failure: text({ enum: ["command", "sprite"] }),
    // lowercase-hex sha-256 of the link's token; the token itself is never stored
    tokenHash: text("token_hash").notNull(),
    // minutes while the start is under way, the TTL once it is ready, soon after it fails
    expiresAt: text("expires_at").notNull(),
    createdAt: createdAt(),
  },
  (t) => [
    // the archive's lookup by agent, and the FK lookup on every agents delete
    index("previews_agent_id").on(t.agentId),
    check("previews_port", sql`${c(t.port)} between 1 and 65535`),
    check(
      "previews_state",
      sql`${c(t.state)} in ('building', 'starting', 'ready', 'failed')`,
    ),
    check(
      "previews_failure",
      sql`(${c(t.state)} = 'failed') = (${c(t.failure)} is not null)`,
    ),
    check("previews_expires_at", isoUtc(t.expiresAt)),
    check("previews_created_at", isoUtc(t.createdAt)),
  ],
);

export const runs = sqliteTable(
  "runs",
  {
    id: text().$type<RunId>().primaryKey(),
    agentId: text("agent_id")
      .$type<AgentId>()
      .notNull()
      .references(() => agents.id),
    status: text().$type<RunStatus>().notNull(),
    summary: text(),
    // shared `Usage`, null until the run reports it; all five or none
    inputTokens: integer("input_tokens"),
    outputTokens: integer("output_tokens"),
    costUsd: real("cost_usd"),
    turns: integer(),
    durationMs: integer("duration_ms"),
    // no CHECK: adding one makes drizzle-kit rebuild the table; the API parses with the shared RunRollup first
    rollup: text({ mode: "json" }).$type<RunRollup>(),
    // names of the env secrets and envVars injected into the run; no CHECK, for the same reason as rollup
    secretNames: text("secret_names", { mode: "json" }).$type<string[]>(),
    // the credential the launch used, by name ("default", a subscription's name or "api-key"; "google" or "gemini-api-key" for an agy run whose environment is assigned one); null before it picks one. No CHECK, for the same reason as rollup
    claudeCredential: text("claude_credential"),
    // the runtime ("claude-code", "codex", "fx" or "agy") the launch ran it on; null before it is resolved. No CHECK, for the same reason as rollup
    runtime: text({ enum: ["claude-code", "codex", "fx", "agy"] }),
    // the Codex auth binding ("api-key" or "chatgpt:<name>") this run is authorized for; null for non-Codex runs. No CHECK, for the same reason as rollup
    codexAuth: text("codex_auth"),
    // the failed run this one retries after a usage limit, on the API key or a pool's next subscription; null for any other run
    retryOf: text("retry_of").$type<RunId>(),
    // what a retry of this run needs from its launch (JSON: the prompt and the run's ids and settings, never its env vars or a credential), so one survives an API restart. Sealed by the API like a run's env values, AAD bound to the run id; the three are all null when none is kept (before the launch is recorded, and once a retry takes it or it is cleared). No CHECK, for the same reason as rollup
    launchCiphertext: blob("launch_ciphertext", { mode: "buffer" }),
    launchNonce: blob("launch_nonce", { mode: "buffer" }),
    launchKeyVersion: integer("launch_key_version"),
    createdAt: createdAt(),
  },
  (t) => [
    // an agent's runs newest first: the latest run is the first entry; also serves the agent_id foreign key
    index("runs_agent_id_created_at").on(t.agentId, t.createdAt),
    check(
      "runs_status",
      sql`${c(t.status)} in ('queued', 'starting', 'running', 'waiting', 'finished', 'failed', 'stopped')`,
    ),
    check(
      "runs_usage",
      sql`(${c(t.inputTokens)} is null and ${c(t.outputTokens)} is null and ${c(t.costUsd)} is null and ${c(t.turns)} is null and ${c(t.durationMs)} is null)
        or (${c(t.inputTokens)} >= 0 and ${c(t.outputTokens)} >= 0 and ${c(t.costUsd)} >= 0 and ${c(t.turns)} >= 0 and ${c(t.durationMs)} >= 0)`,
    ),
    check("runs_created_at", isoUtc(t.createdAt)),
  ],
);

export const events = sqliteTable(
  "events",
  {
    // AUTOINCREMENT: never reuses a deleted id, so it is safe as the SSE Last-Event-ID
    id: integer().primaryKey({ autoIncrement: true }),
    runId: text("run_id")
      .$type<RunId>()
      .notNull()
      .references(() => runs.id),
    ts: text().notNull(),
    type: text().$type<EventType>().notNull(),
    payload: text({ mode: "json" }).notNull(),
  },
  (t) => [
    // a run's stream resumes with `run_id = ? and id > ?`
    index("events_run_id_id").on(t.runId, t.id),
    // a run's latest event of one type (`run.started`'s plugin record, once per run in a list) without walking all its events
    index("events_run_id_type_id").on(t.runId, t.type, t.id),
    // the 7-day prune: the query must spell `type glob 'claude.*'` verbatim for the planner to pick a partial index
    index("events_claude_ts")
      .on(t.ts)
      .where(sql`${c(t.type)} glob 'claude.*'`),
    // the heartbeat prune: the query must spell `type = 'runner.heartbeat'` as a literal, not a bound parameter
    index("events_heartbeat_ts")
      .on(t.ts)
      .where(sql`${c(t.type)} = 'runner.heartbeat'`),
    // No CHECK on `type`: the API validates every event against the shared `EventType` schema before it
    // inserts, and a type list here meant rebuilding this table (a copy of every row, ~2x the file on disk)
    // at boot for each new event type. Never put one back.
    check("events_ts", isoUtc(t.ts)),
    check("events_payload", sql`json_type(${c(t.payload)}) = 'object'`),
  ],
);

export const webhooks = sqliteTable(
  "webhooks",
  {
    id: text().$type<WebhookId>().primaryKey(),
    url: text().notNull(),
    eventTypes: text("event_types", { mode: "json" })
      .$type<[EventType, ...EventType[]]>()
      .notNull(),
    format: text({ enum: ["sky", "standard", "openbot"] })
      .notNull()
      .default("sky"),
    // the signing secret of a standard or openbot webhook, sealed like an env secret; all three or none
    secretCiphertext: blob("secret_ciphertext", { mode: "buffer" }),
    secretNonce: blob("secret_nonce", { mode: "buffer" }),
    secretKeyVersion: integer("secret_key_version"),
    // only events from agents in these environments are delivered; null means all. No CHECK: the API validates it
    environmentIds: text("environment_ids", { mode: "json" }).$type<
      [EnvironmentId, ...EnvironmentId[]]
    >(),
    createdAt: createdAt(),
    // the key that created the webhook; null means an admin did
    ownerKeyId: text("owner_key_id")
      .$type<ApiKeyId>()
      .references(() => apiKeys.id),
    // when the current failing stretch began: the first give-up to flag the webhook since the last delivered
    // attempt (which give-ups flag is decided in apps/api/src/deliveries.ts), kept by later give-ups and
    // cleared by the next delivered one.
    // Stored, not derived, so pruning old deliveries never hides a dead webhook
    // no CHECK: adding one makes drizzle-kit rebuild the table; the API writes it from its clock
    failingSince: text("failing_since"),
  },
  (t) => [
    check(
      "webhooks_event_types",
      sql`json_type(${c(t.eventTypes)}) = 'array' and json_array_length(${c(t.eventTypes)}) > 0`,
    ),
    check(
      "webhooks_format",
      sql`${c(t.format)} in ('sky', 'standard', 'openbot')`,
    ),
    check("webhooks_created_at", isoUtc(t.createdAt)),
  ],
);

export const webhookDeliveries = sqliteTable(
  "webhook_deliveries",
  {
    id: integer().primaryKey({ autoIncrement: true }),
    webhookId: text("webhook_id")
      .$type<WebhookId>()
      .notNull()
      .references(() => webhooks.id, { onDelete: "cascade" }),
    eventId: integer("event_id")
      .notNull()
      .references(() => events.id),
    status: text({ enum: deliveryStatuses }).notNull(),
    attempts: integer().notNull().default(0),
    nextAttemptAt: text("next_attempt_at").notNull(),
    // HTTP status of the latest attempt; null until one gets a response
    lastStatus: integer("last_status"),
    lastError: text("last_error"),
    // when the latest attempt ran (next_attempt_at is when the next one is due); null until one has. No CHECK, for the same reason as failing_since
    lastAttemptAt: text("last_attempt_at"),
    createdAt: createdAt(),
  },
  (t) => [
    // a webhook's newest attempt, as `webhook_id = ? and last_attempt_at is not null`, newest first
    index("webhook_deliveries_webhook_id_last_attempt_at").on(
      t.webhookId,
      t.lastAttemptAt,
    ),
    // a webhook's deliveries by outcome and time: the dispatcher's delivered-since check
    // (`webhook_id = ? and status = 'delivered' and last_attempt_at >= ?`, then, when it asks after one
    // type, each match's event type from `events`), and the summary's `max(last_attempt_at)` of its
    // delivered ones, read from the index alone, as is the summary's failed-streak count
    // (`status in ('failed', 'pending') and last_attempt_at > ?`), which reads the other statuses, so
    // the index can't be partial on 'delivered'
    index("webhook_deliveries_webhook_id_status_last_attempt_at").on(
      t.webhookId,
      t.status,
      t.lastAttemptAt,
    ),
    // one delivery per (subscriber, event); also serves the webhook_id foreign key
    uniqueIndex("webhook_deliveries_webhook_id_event_id").on(
      t.webhookId,
      t.eventId,
    ),
    // the prune's delete by event, and the FK lookup on every events delete
    index("webhook_deliveries_event_id").on(t.eventId),
    // the worker's due scan: `status = 'pending' and next_attempt_at <= ?`
    index("webhook_deliveries_status_next_attempt_at").on(
      t.status,
      t.nextAttemptAt,
    ),
    check(
      "webhook_deliveries_status",
      sql`${c(t.status)} in ('pending', 'delivered', 'failed')`,
    ),
    check("webhook_deliveries_attempts", sql`${c(t.attempts)} >= 0`),
    check("webhook_deliveries_next_attempt_at", isoUtc(t.nextAttemptAt)),
    check(
      "webhook_deliveries_last_status",
      sql`${c(t.lastStatus)} between 100 and 599`,
    ),
    check(
      "webhook_deliveries_last_error",
      sql`length(${c(t.lastError)}) <= 1000`,
    ),
    check("webhook_deliveries_created_at", isoUtc(t.createdAt)),
  ],
);

// a run's question or approval; the decision lives here so a long-polling runner survives an API restart
export const runRequests = sqliteTable(
  "run_requests",
  {
    id: text().$type<RequestId>().primaryKey(),
    runId: text("run_id")
      .$type<RunId>()
      .notNull()
      .references(() => runs.id),
    kind: text({ enum: requestKinds }).notNull(),
    request: text({ mode: "json" }).$type<PendingRequest>().notNull(),
    decision: text({ mode: "json" }).$type<StoredDecision>(),
    decidedAt: text("decided_at"),
    createdAt: createdAt(),
  },
  (t) => [
    // the run's open request: `run_id = ? and decided_at is null`; also serves the run_id foreign key
    index("run_requests_run_id_decided_at").on(t.runId, t.decidedAt),
    // at most one undecided request per run
    uniqueIndex("run_requests_run_id_open")
      .on(t.runId)
      .where(sql`${c(t.decidedAt)} is null`),
    check("run_requests_kind", sql`${c(t.kind)} in ('question', 'approval')`),
    check(
      "run_requests_request",
      sql`json_valid(${c(t.request)}) and json_type(${c(t.request)}) = 'object'
        and json_extract(${c(t.request)}, '$.kind') = ${c(t.kind)}
        and json_extract(${c(t.request)}, '$.requestId') = ${c(t.id)}`,
    ),
    check(
      "run_requests_decision",
      sql`json_valid(${c(t.decision)}) and json_type(${c(t.decision)}) = 'object'
        and json_extract(${c(t.decision)}, '$.requestId') = ${c(t.id)}`,
    ),
    check(
      "run_requests_decided",
      sql`(${c(t.decision)} is null) = (${c(t.decidedAt)} is null)`,
    ),
    check("run_requests_decided_at", isoUtc(t.decidedAt)),
    check("run_requests_created_at", isoUtc(t.createdAt)),
  ],
);

// values are encrypted by the API before they reach this table; there is no plaintext column
export const secrets = sqliteTable(
  "secrets",
  {
    envId: text("env_id")
      .$type<EnvironmentId>()
      .notNull()
      .references(() => environments.id, { onDelete: "cascade" }),
    name: text().notNull(),
    kind: text({ enum: secretKinds }).notNull(),
    connector: text(),
    ciphertext: blob({ mode: "buffer" }),
    nonce: blob({ mode: "buffer" }),
    keyVersion: integer("key_version"),
  },
  (t) => [
    primaryKey({ columns: [t.envId, t.name] }),
    check("secrets_name", envVarName(t.name)),
    check("secrets_kind", sql`${c(t.kind)} in ('value', 'plain', 'connector')`),
    check(
      "secrets_shape",
      sql`(${c(t.kind)} in ('value', 'plain') and ${c(t.connector)} is null
          and ${c(t.ciphertext)} is not null and ${c(t.nonce)} is not null and ${c(t.keyVersion)} is not null)
        or (${c(t.kind)} = 'connector' and ${c(t.connector)} is not null and ${c(t.connector)} <> ''
          and ${c(t.ciphertext)} is null and ${c(t.nonce)} is null and ${c(t.keyVersion)} is null)`,
    ),
    check("secrets_key_version", sql`${c(t.keyVersion)} > 0`),
  ],
);

// a subscription's usage limit and when it resets; a row past its time is spent, and kept so a restart loses nothing
export const claudeLimits = sqliteTable(
  "claude_limits",
  {
    credential: text().primaryKey(),
    limitedUntil: text("limited_until").notNull(),
    createdAt: createdAt(),
  },
  (t) => [
    check("claude_limits_limited_until", isoUtc(t.limitedUntil)),
    check("claude_limits_created_at", isoUtc(t.createdAt)),
  ],
);

// a subscription's last-seen usage from the latest probe, for pool environments to pick by
export const claudeUsage = sqliteTable(
  "claude_usage",
  {
    credential: text().primaryKey(),
    // fractions of the window used, with when it resets; null when the probe didn't report that window
    fiveHourUtilization: real("five_hour_utilization"),
    fiveHourResetsAt: text("five_hour_resets_at"),
    sevenDayUtilization: real("seven_day_utilization"),
    sevenDayResetsAt: text("seven_day_resets_at"),
    probedAt: text("probed_at").notNull(),
  },
  (t) => [check("claude_usage_probed_at", isoUtc(t.probedAt))],
);

// the account email behind a subscription's token, cached so the API doesn't ask Anthropic per request
export const claudeAccountEmails = sqliteTable(
  "claude_account_emails",
  {
    credential: text().primaryKey(),
    // null when the token has no profile scope or the lookup failed, so the API retries by checked_at rather than per request
    email: text(),
    checkedAt: text("checked_at").notNull(),
  },
  (t) => [check("claude_account_emails_checked_at", isoUtc(t.checkedAt))],
);

// a subscription's weight: a pool uses the higher-weight subscriptions up first; no row counts as 1
export const claudeWeights = sqliteTable(
  "claude_weights",
  {
    credential: text().primaryKey(),
    weight: integer().notNull(),
    createdAt: createdAt(),
    // when the weight was last set; the API sets it on every update, which keeps created_at
    updatedAt: stampedAt("updated_at"),
  },
  (t) => [
    check("claude_weights_weight", sql`${c(t.weight)} between 1 and 100`),
    check("claude_weights_created_at", isoUtc(t.createdAt)),
    check("claude_weights_updated_at", isoUtc(t.updatedAt)),
  ],
);

// the day of the month an account renews on; no row means none is on file. Set through the API or the CLI only
export const credentialRenewals = sqliteTable(
  "credential_renewals",
  {
    credential: text().primaryKey(),
    day: integer().notNull(),
    updatedAt: stampedAt("updated_at"),
  },
  (t) => [
    check("credential_renewals_day", sql`${c(t.day)} between 1 and 31`),
    check("credential_renewals_updated_at", isoUtc(t.updatedAt)),
  ],
);

// the pool's own settings, one row at most; no row means every setting is off
export const claudePool = sqliteTable(
  "claude_pool",
  {
    id: integer().primaryKey(),
    exhaustFirst: integer("exhaust_first", { mode: "boolean" })
      .notNull()
      .default(false),
    updatedAt: stampedAt("updated_at"),
  },
  (t) => [
    check("claude_pool_singleton", sql`${c(t.id)} = 1`),
    check("claude_pool_exhaust_first", sql`${c(t.exhaustFirst)} in (0, 1)`),
    check("claude_pool_updated_at", isoUtc(t.updatedAt)),
  ],
);

// a run's own env values, encrypted by the API like secrets and purged once expired
export const runEnvVars = sqliteTable(
  "run_env_vars",
  {
    runId: text("run_id")
      .$type<RunId>()
      .notNull()
      .references(() => runs.id, { onDelete: "cascade" }),
    name: text().notNull(),
    ciphertext: blob({ mode: "buffer" }).notNull(),
    nonce: blob({ mode: "buffer" }).notNull(),
    keyVersion: integer("key_version").notNull(),
    expiresAt: text("expires_at").notNull(),
    createdAt: createdAt(),
  },
  (t) => [
    primaryKey({ columns: [t.runId, t.name] }),
    // the purge scan: `expires_at <= ?`
    index("run_env_vars_expires_at").on(t.expiresAt),
    check("run_env_vars_name", envVarName(t.name)),
    check("run_env_vars_key_version", sql`${c(t.keyVersion)} > 0`),
    check("run_env_vars_expires_at", isoUtc(t.expiresAt)),
    check("run_env_vars_created_at", isoUtc(t.createdAt)),
  ],
);

// named ChatGPT subscriptions for Sky Codex; OAuth tokens (access, refresh, id) are AES-256-GCM sealed inside `ciphertext` with AAD bound to `name` and never stored in plaintext
export const codexAccounts = sqliteTable(
  "codex_accounts",
  {
    name: text().primaryKey(),
    status: text({ enum: codexAccountStatuses }).notNull().default("connected"),
    statusReason: text("status_reason"),
    chatgptAccountId: text("chatgpt_account_id").notNull(),
    chatgptUserId: text("chatgpt_user_id"),
    email: text(),
    planType: text("plan_type").notNull(),
    workspaceName: text("workspace_name"),
    accessTokenExpiresAt: text("access_token_expires_at"),
    limitedUntil: text("limited_until"),
    limitReason: text("limit_reason"),
    // sealed JSON of { accessToken, refreshToken, idToken?, accessTokenExpiresAt }; all three present while tokens are held, all three null once wiped on revocation
    ciphertext: blob({ mode: "buffer" }),
    nonce: blob({ mode: "buffer" }),
    keyVersion: integer("key_version"),
    connectedAt: stampedAt("connected_at"),
    lastCheckedAt: text("last_checked_at"),
    lastRefreshedAt: text("last_refreshed_at"),
    updatedAt: stampedAt("updated_at"),
  },
  (t) => [
    check(
      "codex_accounts_status",
      sql`${c(t.status)} in ('connected', 'revoked', 'expired')`,
    ),
    check(
      "codex_accounts_sealed",
      sql`(${c(t.ciphertext)} is not null and ${c(t.nonce)} is not null and ${c(t.keyVersion)} is not null and ${c(t.keyVersion)} > 0)
        or (${c(t.ciphertext)} is null and ${c(t.nonce)} is null and ${c(t.keyVersion)} is null)`,
    ),
    check(
      "codex_accounts_access_token_expires_at",
      isoUtc(t.accessTokenExpiresAt),
    ),
    check("codex_accounts_limited_until", isoUtc(t.limitedUntil)),
    check("codex_accounts_connected_at", isoUtc(t.connectedAt)),
    check("codex_accounts_last_checked_at", isoUtc(t.lastCheckedAt)),
    check("codex_accounts_last_refreshed_at", isoUtc(t.lastRefreshedAt)),
    check("codex_accounts_updated_at", isoUtc(t.updatedAt)),
  ],
);
