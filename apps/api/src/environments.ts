import { zValidator } from "@hono/zod-validator";
import {
  agents,
  type Db,
  environments,
  events,
  previews as previewRows,
  runRequests,
  runs,
  webhookDeliveries,
  webhooks,
} from "@sky/db";
import {
  AGY_CREDENTIAL_SECRETS,
  AGY_OAUTH_SECRET,
  apiKeyCredential,
  apiKeyNameOf,
  CODEX_API_KEY_AUTH,
  CODEX_OPENAI_API_KEY_SECRET,
  CodexAccountSelectInput,
  DEFAULT_CLAUDE_CREDENTIAL,
  describeUnpublished,
  Environment,
  type EnvironmentBuilding,
  type EnvironmentHealth,
  EnvironmentId,
  type EnvironmentMemory,
  EnvironmentWebhookSpec,
  FX_CREDENTIAL_SECRETS,
  FX_GATEWAY_SECRET,
  FX_GOOGLE_AUTH_SECRET,
  GEMINI_API_SECRET,
  isGeminiCredential,
  isolationProblem,
  POOL_CREDENTIAL,
  RebuildInput,
  Runtime,
  V2_DEFAULT_CPUS,
  V2_DEFAULT_MEMORY_GB,
} from "@sky/shared";
import { and, asc, eq, inArray, isNull, sql } from "drizzle-orm";
import { z } from "zod";
import { adminOnly, canUseEnv, ownAgents } from "./auth.js";
import {
  agentFactsIn,
  type BuildingSummary,
  buildingItems,
  buildingSummaries,
  buildingSummaryOf,
} from "./building.js";
import {
  assignmentProblem,
  hasCredentialListSecret,
} from "./claude-credentials.js";
import { poolProblem } from "./claude-pool.js";
import type { CodexAccountService } from "./codex-accounts.js";
import { applyEnvWebhook } from "./environment-webhook.js";
import { apiError } from "./errors.js";
import { factory } from "./factory.js";
import { mintId } from "./ids.js";
import { liveEvents } from "./live-events.js";
import type { PrLookup } from "./pr-lookup.js";
import type { Previews } from "./previews.js";
import {
  ensureAgy,
  ensureCodex,
  ensureFx,
  type Provisioner,
  statusTo,
} from "./provision.js";
import { redact } from "./redact.js";
import { activeRunStatuses, type Tx } from "./runs.js";
import { codexDirectAccessMessage, runtimeName } from "./runtime.js";
import { hasConnectorSecret, hasSecret } from "./secrets.js";
import {
  destroySprite,
  NO_BETA_TOKEN,
  type SpriteOps,
  spriteNameIn,
} from "./sprites.js";
import { findUnpublishedWork, type UnpublishedWork } from "./unpublished.js";
import { body, jsonBody } from "./validation.js";

const {
  name,
  repo,
  setup,
  refresh,
  base,
  sprites: spritesVersion,
  memoryGb,
  cpus,
  concurrency,
  memoryMb,
  isolation,
  approvalPolicy,
  autoApprove,
  claudeCredential,
  claudePool,
  claudeFallback,
  owner,
} = Environment.shape;
// the same fields the environment presents, less the id the webhook row gets
const webhookInput = EnvironmentWebhookSpec.nullable();
const EnvironmentInput = z.strictObject({
  name,
  repo,
  setup,
  refresh,
  base,
  sprites: spritesVersion,
  memoryGb,
  cpus,
  concurrency,
  memoryMb,
  isolation,
  approvalPolicy,
  autoApprove,
  claudeCredential,
  claudePool,
  claudeFallback,
  owner,
  webhook: webhookInput.default(null),
});
// unwrapped: zod 4 applies a default even inside .optional(), which would reset omitted fields;
// autoApprove's own fields too, so the handler merges what was sent over the stored value
const autoApproveFields = autoApprove.unwrap().shape;
const EnvironmentPatch = z.strictObject({
  name: name.optional(),
  repo: repo.optional(),
  setup: setup.optional(),
  refresh: refresh.unwrap().optional(),
  base: base.unwrap().optional(),
  // accepted only to refuse a change in a sentence that says why; see `FIXED_AT_CREATE`
  sprites: spritesVersion.unwrap().optional(),
  memoryGb: memoryGb.unwrap().optional(),
  cpus: cpus.unwrap().optional(),
  concurrency: concurrency.unwrap().optional(),
  // null returns the environment to the server's limit
  memoryMb: memoryMb.unwrap().optional(),
  // reaches agents created after it; one that exists keeps its sprite, so no reprovision and no agents_exist
  isolation: isolation.unwrap().optional(),
  approvalPolicy: approvalPolicy.unwrap().optional(),
  autoApprove: z
    .strictObject({
      defaults: autoApproveFields.defaults.unwrap().optional(),
      commands: autoApproveFields.commands.unwrap().optional(),
    })
    .optional(),
  claudeCredential: claudeCredential.unwrap().optional(),
  claudePool: claudePool.unwrap().optional(),
  claudeFallback: claudeFallback.unwrap().optional(),
  // null or blank clears it
  owner: owner.unwrap().optional(),
  // null deletes the environment's webhook
  webhook: webhookInput.optional(),
});

/**
 * What a request changes by itself without reprovisioning, so one may land while a run is active: a run
 * reads `refresh` as it launches, and the webhook as each event is delivered; no run reads `owner`; and
 * a launch reads the Claude assignment (`claudeCredential`, `claudePool`, `claudeFallback`) fresh, so
 * one change reaches the next launch or retry and leaves a run already going on the account it has; a
 * launch reads `isolation` as it starts too, so a run already going keeps the sprite it is on.
 */
const liveFields = new Set([
  "refresh",
  "webhook",
  "owner",
  "claudeCredential",
  "claudePool",
  "claudeFallback",
  "isolation",
]);

const FIXED_AT_CREATE = ["sprites", "memoryGb", "cpus"] as const;

/** Whether a body names a Sprites generation or size that differs from what the environment has, for a refusal. */
const fixedFieldChange = (
  patch: Partial<Record<(typeof FIXED_AT_CREATE)[number], unknown>>,
  env: EnvRow,
) =>
  FIXED_AT_CREATE.find(
    (key) => patch[key] !== undefined && patch[key] !== env[key],
  );

/** The refusal for `sprites`, `memoryGb` and `cpus` on a request that isn't a create: they pick the sandbox itself. */
const fixedAtCreate = (field: string) =>
  `${field} is fixed when an environment is created: the sprite's generation and size can't change afterward, so create a new environment instead`;

/** `null` returns the environment to following its `SKY_RUNTIME` secret. */
const RuntimeInput = z.strictObject({ runtime: Runtime.nullable() });

type EnvRow = typeof environments.$inferSelect;

/** The environment's webhook as the spec writes it, with its id; never the signing secret. */
const webhookOf = (db: Db | Tx, row: EnvRow): Environment["webhook"] => {
  if (row.webhookId === null) return null;
  const hook = db
    .select()
    .from(webhooks)
    .where(eq(webhooks.id, row.webhookId))
    .get();
  return hook && hook.format !== "sky"
    ? {
        id: hook.id,
        url: hook.url,
        format: hook.format,
        events: hook.eventTypes,
      }
    : null;
};

/**
 * One environment as `GET /v1/environments` lists it; `summary` is read for it alone when not given,
 * counting every owner's agents as the admin sees them.
 */
export const presentEnvironment = (
  db: Db | Tx,
  row: EnvRow,
  serverMemoryLimitMb: number,
  summary: BuildingSummary = buildingSummaryOf(db, row.id),
) => ({
  ...({
    id: row.id,
    name: row.name,
    repo: row.repo,
    setup: row.setup,
    refresh: row.refresh,
    base: row.base,
    status: row.status,
    statusChangedAt: row.statusChangedAt,
    spriteName: row.spriteName,
    checkpointId: row.checkpointId,
    sprites: row.sprites,
    memoryGb: row.memoryGb,
    cpus: row.cpus,
    concurrency: row.concurrency,
    memoryMb: row.memoryMb ?? null,
    isolation: row.isolation,
    approvalPolicy: row.approvalPolicy,
    autoApprove: row.autoApprove,
    claudeCredential: row.claudeCredential,
    claudePool: row.claudePool ?? null,
    claudeFallback: row.claudeFallback,
    runtime: row.runtime ?? null,
    codexAccount: row.codexAccount ?? null,
    owner: row.owner ?? null,
    webhook: webhookOf(db, row),
  } satisfies Environment),
  // the limit Sky caps this environment's work below, and whose it is; 0 is the cap off, for the whole server
  // or for a v2 sprite, where neither the server's limit nor `memoryMb` is applied (its limit is `memoryGb`)
  memory: (row.sprites === "v2"
    ? { limitMb: 0, source: "server" }
    : serverMemoryLimitMb <= 0 || row.memoryMb == null
      ? { limitMb: serverMemoryLimitMb, source: "server" }
      : {
          limitMb: row.memoryMb,
          source: "environment",
        }) satisfies EnvironmentMemory,
  // set while the env's sprite isn't answering; `status` stays what provisioning left it
  health:
    row.health === null
      ? null
      : ({
          status: row.health,
          error: row.healthError ?? "",
          at: row.healthAt ?? row.createdAt,
          message: `the environment's sprite isn't answering (${row.healthError ?? "no detail"}); if it stays that way, sky env rebuild ${row.name} rebuilds it, though while the sprite can't be read that is refused for any agent that has run unless --force, which loses whatever exists only on the sprite`,
        } satisfies EnvironmentHealth),
  // while provisioning, failure_step holds the step in progress
  failure:
    row.status !== "failed" || row.failureStep === null
      ? null
      : { step: row.failureStep, stderr: row.failureStderr ?? "" },
  createdAt: row.createdAt,
  // from stored state only: a lookup refreshes it through `GET /:id/building?wait=true`
  buildingCount: summary.buildingCount,
  hasGithub: summary.hasGithub,
});

const unknownBase = (base: string, known: string[]) =>
  `unknown base profile ${JSON.stringify(base)}; ${
    known.length === 0
      ? "this server has none configured"
      : `this server has: ${known.join(", ")}`
  }`;

/**
 * `default` is the unset assignment, stored as null, and `api-key:default` is the plain key, stored
 * as `api-key`, so no two spellings of one credential differ.
 */
const normalizeCredential = (value: string | null | undefined) => {
  if (value == null || value === DEFAULT_CLAUDE_CREDENTIAL) return null;
  const keyName = apiKeyNameOf(value);
  return keyName === undefined ? value : apiKeyCredential(keyName);
};

const nameTakenResult = { kind: "name_taken" } as const;

const isNameConflict = (err: unknown): boolean =>
  err instanceof Error &&
  (((err as { code?: unknown }).code === "SQLITE_CONSTRAINT_UNIQUE" &&
    err.message.includes("environments.name")) ||
    isNameConflict(err.cause));

/** Runs a write, mapping a unique violation on name (a writer that won after our check) to name_taken. */
function nameTakenOnConflict<T>(write: () => T): T | typeof nameTakenResult {
  try {
    return write();
  } catch (err) {
    if (isNameConflict(err)) return nameTakenResult;
    throw err;
  }
}

const findEnv = (tx: Db | Tx, id: EnvironmentId) =>
  tx.select().from(environments).where(eq(environments.id, id)).get();

const nameTaken = (tx: Tx, envName: string) =>
  tx
    .select({ id: environments.id })
    .from(environments)
    .where(eq(environments.name, envName))
    .get() !== undefined;

const hasActiveRun = (tx: Db | Tx, id: EnvironmentId) =>
  tx
    .select({ id: runs.id })
    .from(runs)
    .innerJoin(agents, eq(runs.agentId, agents.id))
    .where(and(eq(agents.envId, id), inArray(runs.status, activeRunStatuses)))
    .get() !== undefined;

const unarchivedAgentIds = (tx: Tx, id: EnvironmentId) =>
  tx
    .select({ id: agents.id })
    .from(agents)
    .where(and(eq(agents.envId, id), isNull(agents.archivedAt)))
    .orderBy(asc(agents.createdAt), asc(sql`rowid`))
    .all()
    .map((a) => a.id);

/** What a reprovision leaves the env's agents with: no session to resume and no worktree, which their next run makes. */
const dropWorktrees = (tx: Tx, id: EnvironmentId) => {
  tx.update(agents).set({ sessionId: null }).where(eq(agents.envId, id)).run();
  tx.update(agents)
    .set({ rebuiltAt: new Date().toISOString() })
    .where(and(eq(agents.envId, id), isNull(agents.archivedAt)))
    .run();
};

const notFound = "no such environment";
const runActive = "a run on this environment is active; wait for it or stop it";
/** The 409's message: each agent, its branch and what is at risk, and how to go on. */
function unpublishedMessage(work: UnpublishedWork): string {
  const lines = work.agents.map(describeUnpublished);
  const where =
    work.source === "sprite"
      ? "found in the agents' worktrees"
      : `the sprite could not be read (${work.unreachable}), so every agent that has run is listed, its commits and uncommitted changes unknown`;
  const have = work.source === "sprite" ? "have" : "may have";
  return `rebuilding removes every worktree, and these agents ${have} work that exists only on the sprite (${where}): ${lines.join("; ")}. Publish it first, or send force: true to rebuild anyway and lose it`;
}

const nameTakenMessage = "an environment with this name already exists";
const stillProvisioning =
  "environment is still provisioning; wait for it to finish";

const reprovisioning = () => ({
  ...statusTo("provisioning"),
  checkpointId: null,
  failureStep: null,
  failureStderr: null,
  // the rebuild is the answer to a sprite that wasn't answering
  health: null,
  healthError: null,
  healthAt: null,
});

const envParam = zValidator(
  "param",
  z.object({ id: EnvironmentId }),
  (result, c) => {
    if (!result.success) {
      return apiError(c, 404, "not_found", notFound);
    }
  },
);

const buildingQuery = zValidator(
  "query",
  z.object({
    wait: z
      .enum(["true", "false"])
      .default("false")
      .transform((wait) => wait === "true"),
    /**
     * Asks GitHub even when an ok lookup answered in the last 60 s; implies
     * `wait`.
     */
    refresh: z
      .enum(["true", "false"])
      .default("false")
      .transform((refresh) => refresh === "true"),
  }),
  (result, c) => {
    if (!result.success) {
      return apiError(c, 400, "invalid_query", z.prettifyError(result.error));
    }
  },
);

/**
 * Publishes the environment a write route on `/:id` changed. Each write here answers 2xx only after its
 * change commits, and refuses with anything else before writing, so the answer says whether to. A
 * create publishes from its own handler.
 */
const publishChange = factory.createMiddleware(async (c, next) => {
  await next();
  if (!c.res.ok) return;
  const id = c.req.param("id") as EnvironmentId | undefined;
  if (!id) return;
  liveEvents.environmentChanged(
    id,
    c.req.method === "DELETE" ? "deleted" : "updated",
  );
});

/** `/v1/environments`; an issued key reads the ones on its list and changes none. */
export function environmentRoutes(
  provisioner: Provisioner,
  sprites: SpriteOps,
  log: (line: string) => void,
  previews: Previews,
  prLookup: PrLookup,
  codexAccounts: CodexAccountService,
) {
  return (
    factory
      .createApp()
      .on("POST", ["/", "/:id/retry", "/:id/rebuild"], adminOnly)
      .on(["PATCH", "DELETE"], "/:id", adminOnly)
      .on("PUT", ["/:id/runtime", "/:id/codex-account"], adminOnly)
      .on("POST", ["/:id/retry", "/:id/rebuild"], publishChange)
      .on(["PATCH", "DELETE"], "/:id", publishChange)
      .on("PUT", ["/:id/runtime", "/:id/codex-account"], publishChange)
      .get("/", (c) => {
        const { principal } = c.var;
        const rows = c.var.db
          .select()
          .from(environments)
          .where(
            principal.role === "admin"
              ? undefined
              : inArray(environments.id, principal.environmentIds),
          )
          // ties within a millisecond go by insert order (rowid); ids are random
          .orderBy(asc(environments.createdAt), asc(sql`rowid`))
          .all();
        const summaries = buildingSummaries(
          c.var.db,
          rows.map((row) => row.id),
          ownAgents(principal),
        );
        return c.json(
          {
            data: rows.map((row) =>
              presentEnvironment(
                c.var.db,
                row,
                c.var.config.spriteMemoryLimitMb,
                summaries.get(row.id),
              ),
            ),
          },
          200,
        );
      })
      .post("/", jsonBody, body(EnvironmentInput), (c) => {
        const { webhook: sentWebhook, ...input } = c.req.valid("json");
        // the webhook is signed with an env secret, and a new environment has none yet
        if (sentWebhook !== null) {
          return apiError(
            c,
            400,
            "webhook_secret_missing",
            "a new environment has no SKY_WEBHOOK_SECRET secret yet; create it without a webhook, set the secret, then apply the webhook",
          );
        }
        input.claudeCredential = normalizeCredential(input.claudeCredential);
        const credentialProblem = assignmentProblem(
          c.var.config,
          input.claudeCredential,
        );
        if (credentialProblem) {
          return apiError(c, 400, "unknown_credential", credentialProblem);
        }
        if (
          input.claudeCredential !== null &&
          isGeminiCredential(input.claudeCredential)
        ) {
          return apiError(
            c,
            400,
            "unknown_credential",
            `${input.claudeCredential} is a Google credential, which only an environment on the agy runtime can be assigned; create the environment, set its runtime to agy, then assign it`,
          );
        }
        const poolIssue = poolProblem(
          c.var.config,
          input.claudeCredential,
          input.claudePool,
        );
        if (poolIssue) return apiError(c, 400, "invalid_pool", poolIssue);
        const profiles = Object.keys(c.var.config.baseProfiles);
        if (input.base !== null && !profiles.includes(input.base)) {
          return apiError(
            c,
            400,
            "unknown_base",
            unknownBase(input.base, profiles),
          );
        }
        if (input.sprites === "v2" && !sprites.betaClient) {
          return apiError(c, 400, "sprites_v2_unavailable", NO_BETA_TOKEN);
        }
        if (
          input.sprites === "v1" &&
          (input.memoryGb !== null || input.cpus !== null)
        ) {
          return apiError(
            c,
            400,
            "invalid_size",
            "memoryGb and cpus size a Sprites 2 sandbox; set sprites: v2 to use them",
          );
        }
        const isolationIssue = isolationProblem(input.sprites, input.isolation);
        if (isolationIssue) {
          return apiError(c, 400, "invalid_isolation", isolationIssue);
        }
        const id = mintId("env");
        const row = nameTakenOnConflict(() =>
          c.var.db.transaction(
            (tx) => {
              if (nameTaken(tx, input.name)) return nameTakenResult;
              return tx
                .insert(environments)
                .values({
                  ...input,
                  // a v2 sprite's size is stored as created, so a later change of the defaults moves no environment
                  ...(input.sprites === "v2"
                    ? {
                        memoryGb: input.memoryGb ?? V2_DEFAULT_MEMORY_GB,
                        cpus: input.cpus ?? V2_DEFAULT_CPUS,
                      }
                    : {}),
                  id,
                  status: "provisioning",
                  statusChangedAt: new Date().toISOString(),
                  spriteName: spriteNameIn(input.sprites, id),
                  checkpointId: null,
                })
                .returning()
                .get();
            },
            { behavior: "immediate" },
          ),
        );
        if ("kind" in row) {
          return apiError(c, 409, "name_taken", nameTakenMessage);
        }
        c.var.secrets.setRepo(id, row.repo);
        // before the start, whose first updates can publish without an await
        liveEvents.environmentChanged(id, "created");
        provisioner.start(row);
        c.header("Location", `/v1/environments/${id}`);
        return c.json(
          presentEnvironment(c.var.db, row, c.var.config.spriteMemoryLimitMb),
          202,
        );
      })
      .get("/:id", envParam, (c) => {
        const { id } = c.req.valid("param");
        const row = canUseEnv(c.var.principal, id)
          ? findEnv(c.var.db, id)
          : undefined;
        if (!row) return apiError(c, 404, "not_found", notFound);
        return c.json(
          presentEnvironment(
            c.var.db,
            row,
            c.var.config.spriteMemoryLimitMb,
            buildingSummaryOf(c.var.db, id, ownAgents(c.var.principal)),
          ),
          200,
        );
      })
      .get("/:id/building", envParam, buildingQuery, async (c) => {
        const { id } = c.req.valid("param");
        const { wait, refresh } = c.req.valid("query");
        const { db, principal } = c.var;
        const row = canUseEnv(principal, id) ? findEnv(db, id) : undefined;
        if (!row) return apiError(c, 404, "not_found", notFound);
        const lookup = !hasConnectorSecret(db, id, "GITHUB_CONNECTOR")
          ? "no-connector"
          : !wait && !refresh
            ? prLookup.lastOutcome(id)
            : row.status !== "ready"
              ? "failed"
              : await prLookup.refresh(row, { force: refresh });
        return c.json(
          {
            ...buildingItems(
              agentFactsIn(db, [id], ownAgents(principal)),
              row.repo,
            ),
            lookup,
          } satisfies EnvironmentBuilding,
          200,
        );
      })
      .patch("/:id", envParam, jsonBody, body(EnvironmentPatch), (c) => {
        const { id } = c.req.valid("param");
        const { webhook: sentWebhook, ...patch } = c.req.valid("json");
        if (patch.claudeCredential !== undefined) {
          patch.claudeCredential = normalizeCredential(patch.claudeCredential);
          const credentialProblem = assignmentProblem(
            c.var.config,
            patch.claudeCredential,
          );
          if (credentialProblem) {
            return apiError(c, 400, "unknown_credential", credentialProblem);
          }
        }
        const profiles = Object.keys(c.var.config.baseProfiles);
        if (
          patch.base !== undefined &&
          patch.base !== null &&
          !profiles.includes(patch.base)
        ) {
          return apiError(
            c,
            400,
            "unknown_base",
            unknownBase(patch.base, profiles),
          );
        }
        const outcome = nameTakenOnConflict(() =>
          c.var.db.transaction(
            (tx) => {
              const env = findEnv(tx, id);
              if (!env) return { kind: "not_found" } as const;
              const fixed = fixedFieldChange(patch, env);
              if (fixed) return { kind: "fixed", field: fixed } as const;
              const isolationIssue =
                patch.isolation === undefined
                  ? null
                  : isolationProblem(env.sprites, patch.isolation);
              if (isolationIssue)
                return { kind: "invalid_isolation", isolationIssue } as const;
              // a run takes `refresh` into its env file at launch, so one already going keeps the script it
              // started with: a body carrying only `refresh` may land mid-run, and later launches take the new one.
              // The webhook is read as each event is delivered, and no run reads `owner`, so both are as safe to change.
              const sent = [
                ...Object.keys(patch),
                ...(sentWebhook === undefined ? [] : ["webhook"]),
              ];
              const liveOnly =
                sent.length > 0 && sent.every((key) => liveFields.has(key));
              if (!liveOnly && hasActiveRun(tx, id))
                return { kind: "run_active" } as const;
              // `refresh` is not here: it runs before each run, so a change reaches the next one as it is
              const reprovision =
                (patch.repo !== undefined && patch.repo !== env.repo) ||
                (patch.setup !== undefined && patch.setup !== env.setup) ||
                (patch.base !== undefined && patch.base !== env.base);
              if (reprovision && env.status === "provisioning") {
                return { kind: "provisioning" } as const;
              }
              // reprovisioning removes the repo and every worktree, and the agents' branches exist nowhere else
              const agentIds = reprovision ? unarchivedAgentIds(tx, id) : [];
              if (agentIds.length > 0) {
                return { kind: "agents_exist", agentIds } as const;
              }
              if (
                patch.name !== undefined &&
                patch.name !== env.name &&
                nameTaken(tx, patch.name)
              ) {
                return nameTakenResult;
              }
              // a pool list goes with the pool assignment, and leaves with it
              const credential =
                patch.claudeCredential !== undefined
                  ? patch.claudeCredential
                  : env.claudeCredential;
              const poolIssue = poolProblem(
                c.var.config,
                credential,
                patch.claudePool !== undefined
                  ? patch.claudePool
                  : credential === POOL_CREDENTIAL
                    ? env.claudePool
                    : null,
              );
              if (poolIssue)
                return { kind: "invalid_pool", poolIssue } as const;
              // the Google account and the Gemini key are for agy runs only
              if (
                credential !== null &&
                isGeminiCredential(credential) &&
                env.runtime !== "agy"
              ) {
                return {
                  kind: "unknown_credential",
                  problem: `${credential} is a Google credential, which only an environment on the agy runtime can be assigned; set one with sky env set-runtime <env> agy first`,
                } as const;
              }
              // checked before anything is written: a refusal leaves the whole patch unapplied
              const webhook =
                sentWebhook === undefined
                  ? undefined
                  : applyEnvWebhook(
                      tx,
                      c.var.config.secretEncryptionKey,
                      c.var.principal,
                      env,
                      sentWebhook,
                    );
              if (webhook && !webhook.ok) {
                return { kind: "webhook", problem: webhook } as const;
              }
              const { autoApprove: sentAutoApprove, ...rest } = patch;
              if (credential !== POOL_CREDENTIAL) rest.claudePool = null;
              const fields =
                sentAutoApprove === undefined
                  ? rest
                  : {
                      ...rest,
                      autoApprove: { ...env.autoApprove, ...sentAutoApprove },
                    };
              const changes = reprovision
                ? { ...fields, ...reprovisioning() }
                : fields;
              // drizzle refuses an update with nothing to set
              if (Object.keys(changes).length > 0) {
                tx.update(environments)
                  .set(changes)
                  .where(eq(environments.id, id))
                  .run();
              }
              // read back: the webhook step may have set webhook_id
              const row = findEnv(tx, id) ?? env;
              return {
                kind: "updated",
                row,
                reprovision,
                webhookChange: webhook?.ok ? webhook.change : undefined,
              } as const;
            },
            { behavior: "immediate" },
          ),
        );
        switch (outcome.kind) {
          case "not_found":
            return apiError(c, 404, "not_found", notFound);
          case "fixed":
            return apiError(
              c,
              400,
              "field_fixed",
              fixedAtCreate(outcome.field),
            );
          case "run_active":
            return apiError(c, 409, "run_active", runActive);
          case "provisioning":
            return apiError(c, 409, "provisioning", stillProvisioning);
          case "name_taken":
            return apiError(c, 409, "name_taken", nameTakenMessage);
          case "invalid_isolation":
            return apiError(
              c,
              400,
              "invalid_isolation",
              outcome.isolationIssue,
            );
          case "invalid_pool":
            return apiError(c, 400, "invalid_pool", outcome.poolIssue);
          case "unknown_credential":
            return apiError(c, 400, "unknown_credential", outcome.problem);
          case "webhook":
            return apiError(
              c,
              outcome.problem.code === "webhook_owned" ? 409 : 400,
              outcome.problem.code,
              outcome.problem.message,
            );
          case "agents_exist":
            return apiError(
              c,
              409,
              "agents_exist",
              `changing repo, setup or base replaces every agent's worktree and branch; archive agents ${outcome.agentIds.join(", ")} first`,
            );
        }
        c.var.secrets.setRepo(id, outcome.row.repo);
        // what a webhook in the body did, so `sky apply` can tell a change from a no-op
        const presented = {
          ...presentEnvironment(
            c.var.db,
            outcome.row,
            c.var.config.spriteMemoryLimitMb,
          ),
          ...(outcome.webhookChange && {
            webhookChange: outcome.webhookChange,
          }),
        };
        if (outcome.reprovision) {
          provisioner.start(outcome.row);
          return c.json(presented, 202);
        }
        return c.json(presented, 200);
      })
      // only later launches change: a run in progress keeps its runtime, and an agent whose session ran on
      // the other one starts its next run fresh (`launch.ts`)
      .put(
        "/:id/runtime",
        envParam,
        jsonBody,
        body(RuntimeInput),
        async (c) => {
          const { id } = c.req.valid("param");
          const { runtime } = c.req.valid("json");
          const db = c.var.db;
          const env = findEnv(db, id);
          if (!env) return apiError(c, 404, "not_found", notFound);
          if (runtime === "codex" || runtime === "fx" || runtime === "agy") {
            const label = runtimeName(runtime);
            if (runtime === "agy") {
              if (!AGY_CREDENTIAL_SECRETS.some((n) => hasSecret(db, id, n))) {
                return apiError(
                  c,
                  409,
                  "gateway_key_missing",
                  `this environment has neither ${AGY_OAUTH_SECRET} nor ${GEMINI_API_SECRET}, which agy runs need one of; set one with sky secret set ${env.name} <name>, then switch again`,
                );
              }
            } else if (runtime === "fx") {
              if (!FX_CREDENTIAL_SECRETS.some((n) => hasSecret(db, id, n))) {
                return apiError(
                  c,
                  409,
                  "gateway_key_missing",
                  `this environment has none of ${FX_GOOGLE_AUTH_SECRET} (Google AI Ultra, from fx login google), ${GEMINI_API_SECRET} or ${FX_GATEWAY_SECRET}, which fx runs need one of; set one with sky secret set ${env.name} <name>, then switch again`,
                );
              }
            } else {
              // Codex uses native OpenAI only: either a connected ChatGPT subscription or explicit opt-in SKY_CODEX_OPENAI_API_KEY
              if (env.codexAccount === null) {
                const hasGateway = hasSecret(db, id, FX_GATEWAY_SECRET);
                return apiError(
                  c,
                  409,
                  hasGateway
                    ? "codex_gateway_unsupported"
                    : "codex_auth_missing",
                  codexDirectAccessMessage(env.name, hasGateway),
                );
              }
              if (env.codexAccount === CODEX_API_KEY_AUTH) {
                if (!hasSecret(db, id, CODEX_OPENAI_API_KEY_SECRET)) {
                  return apiError(
                    c,
                    409,
                    "codex_api_key_missing",
                    `this environment selects Codex api-key mode but has no ${CODEX_OPENAI_API_KEY_SECRET} secret; set it with sky secret set ${env.name} ${CODEX_OPENAI_API_KEY_SECRET} (distinct from project OPENAI_API_KEY and Vercel ${FX_GATEWAY_SECRET}), then switch again`,
                  );
                }
              } else {
                const account = codexAccounts.get(env.codexAccount);
                if (!account) {
                  return apiError(
                    c,
                    409,
                    "codex_account_missing",
                    `this environment selects Codex ChatGPT account ${JSON.stringify(env.codexAccount)}, which is not connected; connect it with sky codex-accounts connect ${env.codexAccount} or choose another with sky env set-codex ${env.name} <account|api-key>`,
                  );
                }
                if (account.status === "revoked") {
                  return apiError(
                    c,
                    409,
                    "codex_account_revoked",
                    `Codex ChatGPT account ${JSON.stringify(account.name)} was revoked; reconnect with sky codex-accounts connect ${account.name} or choose another with sky env set-codex ${env.name} <account|api-key>`,
                  );
                }
                if (account.status === "expired") {
                  return apiError(
                    c,
                    409,
                    "codex_account_expired",
                    `Codex ChatGPT account ${JSON.stringify(account.name)} has expired; reconnect with sky codex-accounts connect ${account.name} or choose another with sky env set-codex ${env.name} <account|api-key>`,
                  );
                }
              }
            }
            // a sprite provisioned before Codex was lacks it, and fx and agy are never part of provisioning;
            // provisioning installs Codex on one still provisioning
            if (env.status === "ready") {
              try {
                const installed = await (runtime === "agy"
                  ? ensureAgy
                  : runtime === "fx"
                    ? ensureFx
                    : ensureCodex)(sprites, env.spriteName);
                if (installed === "installed") {
                  log(`installed ${label} on ${env.spriteName} for ${id}`);
                }
              } catch (err) {
                log(`installing ${label} on ${env.spriteName} failed: ${err}`);
                return apiError(
                  c,
                  502,
                  `${runtime}_install_failed`,
                  `could not install ${label} on the environment's sprite; the runtime is unchanged: ${redact(err instanceof Error ? err.message : String(err), [...c.var.secrets.values()])}`,
                );
              }
            }
          }
          const row = db
            .update(environments)
            .set({ runtime })
            .where(eq(environments.id, id))
            .returning()
            .get();
          if (!row) return apiError(c, 404, "not_found", notFound);
          if (hasCredentialListSecret(db, id)) {
            liveEvents.credentialsChanged("secret");
          }
          return c.json(
            presentEnvironment(c.var.db, row, c.var.config.spriteMemoryLimitMb),
            200,
          );
        },
      )
      .put(
        "/:id/codex-account",
        envParam,
        jsonBody,
        body(CodexAccountSelectInput),
        (c) => {
          const { id } = c.req.valid("param");
          const { account } = c.req.valid("json");
          const db = c.var.db;
          const env = findEnv(db, id);
          if (!env) return apiError(c, 404, "not_found", notFound);
          // A run's renewal must stay bound to its original billing choice.
          // Never silently redirect an active run or revoke its selection mid-turn.
          if (account !== env.codexAccount && hasActiveRun(db, id)) {
            return apiError(c, 409, "run_active", runActive);
          }
          if (account === CODEX_API_KEY_AUTH) {
            if (!hasSecret(db, id, CODEX_OPENAI_API_KEY_SECRET)) {
              return apiError(
                c,
                409,
                "codex_api_key_missing",
                `this environment has no ${CODEX_OPENAI_API_KEY_SECRET} secret; set it with sky secret set ${env.name} ${CODEX_OPENAI_API_KEY_SECRET} (distinct from project OPENAI_API_KEY and Vercel ${FX_GATEWAY_SECRET}), then opt into api-key mode again`,
              );
            }
          } else if (account !== null) {
            const stored = codexAccounts.get(account);
            if (!stored) {
              return apiError(
                c,
                404,
                "unknown_codex_account",
                `no Codex ChatGPT account named ${JSON.stringify(account)}; connect it with sky codex-accounts connect ${account}`,
              );
            }
            if (stored.status === "revoked") {
              return apiError(
                c,
                409,
                "codex_account_revoked",
                `Codex ChatGPT account ${JSON.stringify(account)} was revoked; reconnect with sky codex-accounts connect ${account}`,
              );
            }
            if (stored.status === "expired") {
              return apiError(
                c,
                409,
                "codex_account_expired",
                `Codex ChatGPT account ${JSON.stringify(account)} has expired; reconnect with sky codex-accounts connect ${account}`,
              );
            }
          }
          const row = db
            .update(environments)
            .set({ codexAccount: account })
            .where(eq(environments.id, id))
            .returning()
            .get();
          if (!row) return apiError(c, 404, "not_found", notFound);
          return c.json(
            presentEnvironment(c.var.db, row, c.var.config.spriteMemoryLimitMb),
            200,
          );
        },
      )
      .post("/:id/retry", envParam, (c) => {
        const { id } = c.req.valid("param");
        const outcome = c.var.db.transaction(
          (tx) => {
            const env = findEnv(tx, id);
            if (!env) return { kind: "not_found" } as const;
            if (env.status !== "failed") return { kind: "not_failed" } as const;
            const row = tx
              .update(environments)
              .set(reprovisioning())
              .where(eq(environments.id, id))
              .returning()
              .get();
            // reprovisioning wipes the sprite's sessions and worktrees, so a resume would name a
            // session that is gone, and the next run makes a worktree anew
            dropWorktrees(tx, id);
            return { kind: "retrying", row } as const;
          },
          { behavior: "immediate" },
        );
        switch (outcome.kind) {
          case "not_found":
            return apiError(c, 404, "not_found", notFound);
          case "not_failed":
            return apiError(
              c,
              409,
              "not_failed",
              "only a failed environment can be retried",
            );
        }
        provisioner.start(outcome.row);
        return c.json(
          presentEnvironment(
            c.var.db,
            outcome.row,
            c.var.config.spriteMemoryLimitMb,
          ),
          202,
        );
      })
      // reprovisions a ready or failed env and keeps its agents: each starts a new worktree on its
      // next run (`agents.ts`), so work that exists only on the sprite is refused unless `force`
      .post(
        "/:id/rebuild",
        envParam,
        jsonBody,
        body(RebuildInput),
        async (c) => {
          const { id } = c.req.valid("param");
          const { force } = c.req.valid("json");
          const db = c.var.db;
          const gate = (tx: Db | Tx) => {
            const env = findEnv(tx, id);
            if (!env) return { kind: "not_found" } as const;
            if (env.status === "provisioning") {
              return { kind: "provisioning" } as const;
            }
            if (hasActiveRun(tx, id)) return { kind: "run_active" } as const;
            return { kind: "open", env } as const;
          };
          const refuse = (outcome: ReturnType<typeof gate>) => {
            switch (outcome.kind) {
              case "not_found":
                return apiError(c, 404, "not_found", notFound);
              case "provisioning":
                return apiError(c, 409, "provisioning", stillProvisioning);
              case "run_active":
                return apiError(c, 409, "run_active", runActive);
              case "open":
                return undefined;
            }
          };
          const first = gate(db);
          const refused = refuse(first);
          if (refused) return refused;
          if (first.kind !== "open") throw new Error("unreachable");
          // asked even under force, to tell the caller when the sprite could not be read
          const work = await findUnpublishedWork(db, sprites, first.env, log);
          if (!force && work.agents.length > 0) {
            return c.json(
              {
                error: {
                  code: "unpublished_work",
                  message: unpublishedMessage(work),
                  checked: work.source,
                  ...(work.unreachable !== undefined && {
                    unreachable: work.unreachable,
                  }),
                  agents: work.agents,
                },
              },
              409,
            );
          }
          // the records can't show uncommitted changes, so the caller is told what was checked
          const rebuildCheck =
            work.unreachable === undefined
              ? undefined
              : { checked: "records", unreachable: work.unreachable };
          // the checks run again where nothing can slip in between them and the update: a run may have
          // started while the sprite was asked
          const outcome = db.transaction(
            (tx) => {
              const again = gate(tx);
              if (again.kind !== "open") return again;
              const row = tx
                .update(environments)
                .set(reprovisioning())
                .where(eq(environments.id, id))
                .returning()
                .get();
              dropWorktrees(tx, id);
              return { kind: "rebuilding", row } as const;
            },
            { behavior: "immediate" },
          );
          if (outcome.kind !== "rebuilding") {
            return refuse(outcome) ?? apiError(c, 409, "conflict", runActive);
          }
          // after the transaction, so a rebuild refused there leaves the preview up. The app runs in
          // a worktree, so it and its public URL end with the rebuild; a sprite that can't be reached
          // leaves the row for the sweep, as it does for an expiry
          try {
            await previews.stopForEnv(id);
          } catch (err) {
            log(
              `stopping the preview of ${id} before its rebuild failed: ${err}`,
            );
          }
          provisioner.start(outcome.row);
          return c.json(
            {
              ...presentEnvironment(
                c.var.db,
                outcome.row,
                c.var.config.spriteMemoryLimitMb,
              ),
              ...(rebuildCheck && { rebuildCheck }),
            },
            202,
          );
        },
      )
      .delete("/:id", envParam, async (c) => {
        const { id } = c.req.valid("param");
        const db = c.var.db;
        const env = findEnv(db, id);
        if (!env) return apiError(c, 404, "not_found", notFound);
        if (hasActiveRun(db, id)) {
          return apiError(c, 409, "run_active", runActive);
        }
        if (env.status === "provisioning") {
          return apiError(c, 409, "provisioning", stillProvisioning);
        }
        const filtering = db
          .select({ id: webhooks.id, environmentIds: webhooks.environmentIds })
          .from(webhooks)
          .all()
          // the environment's own webhook goes with it
          .filter(
            (w) => w.id !== env.webhookId && w.environmentIds?.includes(id),
          );
        if (filtering.length > 0) {
          const webhookIds = filtering.map((w) => w.id);
          return c.json(
            {
              error: {
                code: "webhooks_filter",
                message: `webhooks filter on this environment: ${webhookIds.join(", ")}; delete them first`,
                webhookIds,
              },
            },
            409,
          );
        }
        // the preview's public URL and services end with the env, and its token with them
        try {
          await previews.stopForEnv(id);
        } catch (err) {
          log(`stopping the preview of ${id} failed: ${err}`);
          return apiError(
            c,
            502,
            "preview_stop_failed",
            "could not stop the environment's preview; retry the delete",
          );
        }
        try {
          await destroySprite(sprites, env.spriteName);
        } catch (err) {
          log(`destroying sprite ${env.spriteName} failed: ${err}`);
          return apiError(
            c,
            502,
            "sprite_destroy_failed",
            "could not destroy the environment's sprite; retry the delete",
          );
        }
        // committed on its own: if the row delete below fails, the env must not stay ready on a destroyed sprite
        db.update(environments)
          .set(statusTo("failed"))
          .where(eq(environments.id, id))
          .run();
        const hadCredentialListSecret = hasCredentialListSecret(db, id);
        db.transaction(
          (tx) => {
            const envAgents = tx
              .select({ id: agents.id })
              .from(agents)
              .where(eq(agents.envId, id));
            const envRuns = tx
              .select({ id: runs.id })
              .from(runs)
              .where(inArray(runs.agentId, envAgents));
            const envEvents = tx
              .select({ id: events.id })
              .from(events)
              .where(inArray(events.runId, envRuns));
            // both pin their parent without cascade (db/src/schema.ts), so they go first
            tx.delete(webhookDeliveries)
              .where(inArray(webhookDeliveries.eventId, envEvents))
              .run();
            tx.delete(runRequests)
              .where(inArray(runRequests.runId, envRuns))
              .run();
            tx.delete(events).where(inArray(events.runId, envRuns)).run();
            tx.delete(previewRows).where(eq(previewRows.envId, id)).run();
            tx.delete(runs).where(inArray(runs.agentId, envAgents)).run();
            tx.delete(agents).where(eq(agents.envId, id)).run();
            tx.delete(environments).where(eq(environments.id, id)).run();
            // after the env: a delivery pins its event, and the webhook's own deliveries cascade with it
            if (env.webhookId !== null) {
              tx.delete(webhooks).where(eq(webhooks.id, env.webhookId)).run();
            }
          },
          { behavior: "immediate" },
        );
        c.var.secrets.removeRepo(id);
        if (hadCredentialListSecret) liveEvents.credentialsChanged("secret");
        return c.body(null, 204);
      })
  );
}
