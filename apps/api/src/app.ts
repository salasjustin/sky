import { readFile } from "node:fs/promises";
import type { SpritesClient } from "@fly/sprites";
import { agents, type Db, environments, events, runs } from "@sky/db";
import { createMcpHandler } from "@sky/mcp";
import {
  CODEX_API_KEY_AUTH,
  CODEX_OPENAI_API_KEY_SECRET,
  RunId,
} from "@sky/shared";
import { and, eq, gte, sql } from "drizzle-orm";
import { HTTPException } from "hono/http-exception";
import { logger } from "hono/logger";
import { accountEventRoutes } from "./account-events.js";
import { adminRoutes } from "./admin.js";
import { isAgentTokenFor } from "./agent-token.js";
import { agentRoutes } from "./agents.js";
import { apiKeyGuard } from "./auth.js";
import { createBranchChecker } from "./branch-check.js";
import {
  claudeCredentialRoutes,
  credentialList,
} from "./claude-credential-routes.js";
import { createAccountEmails } from "./claude-email.js";
import { createUsageProbe } from "./claude-usage.js";
import { codexAccountRoutes } from "./codex-account-routes.js";
import {
  createCodexAccountService,
  registerStoredCodexSecrets,
} from "./codex-accounts.js";
import type { Config } from "./config.js";
import { environmentRoutes } from "./environments.js";
import { apiError } from "./errors.js";
import { factory } from "./factory.js";
import { internalRoutes } from "./internal.js";
import { keyRoutes } from "./keys.js";
import { laneRoutes } from "./lanes.js";
import { createLauncher } from "./launch.js";
import { createLeases, type Leases } from "./leases.js";
import { createPrLookup } from "./pr-lookup.js";
import { createPreviews } from "./previews.js";
import { wakeLaunch } from "./probe.js";
import { createProvisioner } from "./provision.js";
import { KnownSecrets } from "./redact.js";
import { createBundleInstaller } from "./runner-bundle.js";
import {
  openEnvSecrets,
  registerStoredValues,
  secretRoutes,
} from "./secrets.js";
import { createSpriteHealth, type SpriteHealth } from "./sprite-health.js";
import { SPRITES_TIMEOUT_MS, type SpriteOps } from "./sprites.js";
import { uiRoutes } from "./ui.js";
import { webhookRoutes } from "./webhooks.js";

export type AppDeps = {
  db: Db;
  config: Config;
  sprites: SpritesClient;
  /** The Sprites 2 beta client; absent when the server has no beta key, and v2 environments are then refused at create. */
  spritesBeta?: SpritesClient;
  log: (line: string) => void;
  /** Wakes the delivery loop after ingestion enqueues webhook deliveries; must not block. */
  nudgeDeliveries: () => void;
  /** Quiet time before an event stream sends a `: ping` comment; 15 s unless a test shortens it. */
  heartbeatMs?: number;
  /** How long the runner's decision long-poll waits before answering pending; 25 s unless a test shortens it. */
  longPollMs?: number;
  /** How long a launch watches its runner for an exit at start; 3 s unless a test shortens it. */
  launchWatchMs?: number;
  /** How long after its runner starts a run that hasn't reported in gets its sprite woken; 90 s unless a test shortens it. */
  launchWakeMs?: number;
  /** The pauses between a retry's waits for the failed run's runner to exit, one per extra wait; 5, 15, 30 and 60 s unless a test shortens them. */
  runnerExitBackoffMs?: number[];
  /** How often a v2 sprite's memory is read again while under the floor, and for how long; 5 s and 60 s unless a test shortens them. */
  memoryRereadMs?: number;
  memoryRereadWindowMs?: number;
  /** Holds v2 sprites with working runs; `boot` renews its leases on a timer, and the default made here is never renewed. */
  leases?: Leases;
  /** The bound on a Sprites call that should answer promptly; 60 s unless a test shortens it. */
  spritesTimeoutMs?: number;
  /** How long the sprite calls before a launch may take (the follow-up's wait for the previous runner, the branch check); 20 s, inside the CLI's 30 s request timeout, unless a test shortens it. */
  preLaunchDeadlineMs?: number;
  /** How long `GET /v1/environments/:id/building?wait=true` may spend refreshing pull requests, waking the sprite included; 25 s unless a test shortens it. */
  prLookupTimeoutMs?: number;
  /** How long a preview's production build may run; 15 minutes unless a test shortens it. */
  previewBuildCapMs?: number;
  /** How long a preview's app has to listen on its port once started; 2 minutes unless a test shortens it. */
  previewReadyTimeoutMs?: number;
  /** How often a starting preview's port is asked; 2 s unless a test shortens it. */
  previewReadyPollMs?: number;
  /** Called with a sprite's name when an exec on it exits 137; `boot` probes that sprite's running runs. */
  onExecKilled?: (spriteName: string) => void;
  /** Marks an environment whose sprite stops answering; one that writes to `db` by default. */
  health?: SpriteHealth;
  /** The redaction registry, shared with whatever else purges from it; one from `config` by default. */
  secrets?: KnownSecrets;
  /** Aborted at shutdown: event streams send a final `server.shutdown` frame and end, parked event polls answer. */
  closing?: AbortSignal;
};

export function createApp({
  db,
  config,
  sprites,
  spritesBeta,
  log,
  nudgeDeliveries,
  heartbeatMs = 15_000,
  longPollMs = 25_000,
  launchWatchMs = 3_000,
  launchWakeMs = 90_000,
  runnerExitBackoffMs,
  memoryRereadMs,
  memoryRereadWindowMs,
  leases = createLeases({ db, log, nudgeDeliveries }),
  spritesTimeoutMs = SPRITES_TIMEOUT_MS,
  preLaunchDeadlineMs = 20_000,
  prLookupTimeoutMs = 25_000,
  previewBuildCapMs,
  previewReadyTimeoutMs,
  previewReadyPollMs,
  onExecKilled,
  secrets = KnownSecrets.fromConfig(config),
  health = createSpriteHealth({ db, secrets, log }),
  closing = new AbortController().signal,
}: AppDeps) {
  const { baseProfiles } = config;
  registerStoredValues(db, config.secretEncryptionKey, secrets, baseProfiles);
  registerStoredCodexSecrets(db, config.secretEncryptionKey, secrets);
  // All launches and sign-ins share one refresh queue per account.
  const codexAccounts = createCodexAccountService({ db, config, secrets, log });
  closing.addEventListener(
    "abort",
    () => {
      void codexAccounts.close().catch(() => {
        log("Codex sign-in cleanup failed during shutdown");
      });
    },
    { once: true },
  );
  const spriteOps: SpriteOps = {
    client: sprites,
    betaClient: spritesBeta,
    log,
    secrets,
    timeoutMs: spritesTimeoutMs,
    longTimeoutMs: config.spritesLongTimeoutMs,
    onExecKilled,
    health,
    leases,
  };
  const ensureBundle = createBundleInstaller(
    spriteOps,
    config.runnerBundlePath,
  );
  const provisioner = createProvisioner({
    db,
    secretEncryptionKey: config.secretEncryptionKey,
    secrets,
    sprites: spriteOps,
    ensureBundle,
    baseProfiles: config.baseProfiles,
    memory: config,
    log,
  });
  const usage = createUsageProbe({ db, config, log });
  const emails = createAccountEmails({ db, config, log });
  const launcher = createLauncher({
    db,
    config,
    secrets,
    usage,
    codexAccounts,
    sprites: spriteOps,
    ensureBundle,
    log,
    nudgeDeliveries,
    watchMs: launchWatchMs,
    wakeAfterMs: launchWakeMs,
    runnerExitBackoffMs,
    memoryRereadMs,
    memoryRereadWindowMs,
    wake: (runId, spriteName) => wakeLaunch(spriteOps, runId, spriteName, log),
  });
  // a drain lives in one process, so launches a previous one held are released as this one comes up
  const released = launcher.releaseQueued();
  if (released > 0)
    log(`released ${released} launches held before the restart`);
  const checkBranch = createBranchChecker({
    db,
    secretEncryptionKey: config.secretEncryptionKey,
    secrets,
    sprites: spriteOps,
    ensureBundle,
    log,
  });
  const prLookup = createPrLookup({
    db,
    secretEncryptionKey: config.secretEncryptionKey,
    secrets,
    sprites: spriteOps,
    ensureBundle,
    log,
    timeoutMs: prLookupTimeoutMs,
  });
  const previews = createPreviews({
    db,
    config,
    secrets,
    sprites: spriteOps,
    ensureBundle,
    log,
    buildCapMs: previewBuildCapMs,
    readyTimeoutMs: previewReadyTimeoutMs,
    readyPollMs: previewReadyPollMs,
  });
  const guard = apiKeyGuard(db, config.apiKey);
  // the MCP tools call /v1 in-process through the whole app with the caller's own header, so its
  // guard checks them too and an issued key keeps its limits
  const mcp = createMcpHandler({
    baseUrl: "http://sky.internal",
    fetch: (request) => app.fetch(request),
  });
  const v1 = factory
    .createApp()
    .route(
      "/environments",
      environmentRoutes(
        provisioner,
        spriteOps,
        log,
        previews,
        prLookup,
        codexAccounts,
      ),
    )
    .route("/environments", secretRoutes())
    .route(
      "/agents",
      agentRoutes(
        launcher,
        checkBranch,
        spriteOps,
        log,
        heartbeatMs,
        preLaunchDeadlineMs,
        previews,
      ),
    )
    .route("/lanes", laneRoutes())
    .route("/admin", adminRoutes(launcher))
    .route("/webhooks", webhookRoutes())
    .route("/keys", keyRoutes())
    .route("/codex-accounts", codexAccountRoutes(codexAccounts))
    .route("/claude-credentials", claudeCredentialRoutes(launcher, emails))
    .route(
      "/",
      accountEventRoutes(heartbeatMs, log, () =>
        credentialList(db, config, launcher, emails),
      ),
    );

  const accessLog = logger(log);
  const app = factory
    .createApp()
    .use((c, next) => {
      // Login polling paths include a private challenge identifier.
      if (c.req.path.startsWith("/v1/codex-accounts")) {
        c.header("Cache-Control", "no-store");
        return next();
      }
      return accessLog(c, next);
    })
    .use(async (c, next) => {
      c.set("db", db);
      c.set("config", config);
      c.set("secrets", secrets);
      c.set("nudgeDeliveries", nudgeDeliveries);
      c.set("closing", closing);
      await next();
    })
    // public so a fresh machine can install the CLI before it has a key; the bundle holds no credentials
    .get("/cli/sky.mjs", async (c) => {
      try {
        const bytes = await readFile(config.cliBundlePath);
        return c.body(bytes, 200, {
          "content-type": "text/javascript; charset=utf-8",
        });
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
        return apiError(c, 404, "not_found", "this server has no CLI bundle");
      }
    })
    // public like the CLI bundle: the files hold nothing, and the page reads /v1 with the key typed into it
    .route("/", uiRoutes(config.uiDir))
    .get("/healthz", (c) => {
      try {
        db.$client.prepare("select 1").get();
      } catch {
        return apiError(c, 503, "db_unreachable", "database is unreachable");
      }
      return c.json({ status: "ok", db: "ok" } as const, 200);
    })
    // Only a live runner can request its own launch binding. The caller never
    // supplies an account, environment, provider address, or secret name.
    .post("/internal/runs/:runId/codex-login", async (c) => {
      c.header("Cache-Control", "no-store");
      const denied = () =>
        apiError(
          c,
          403,
          "codex_access_denied",
          "Codex sign-in unavailable for this run",
        );
      const id = RunId.safeParse(c.req.param("runId"));
      const token = /^Bearer ([A-Za-z0-9_-]+)$/.exec(
        c.req.header("authorization") ?? "",
      )?.[1];
      if (
        !id.success ||
        !token ||
        !isAgentTokenFor(config.apiKey, id.data, token)
      )
        return denied();

      const previous = c.req.header("x-sky-previous-fingerprint");
      if (previous !== undefined && !/^[a-f0-9]{64}$/.test(previous))
        return denied();

      const binding = () => {
        const row = db
          .select({
            envId: environments.id,
            selected: environments.codexAccount,
            agentId: agents.id,
            sessionId: agents.sessionId,
            auth: runs.codexAuth,
            status: runs.status,
            createdAt: runs.createdAt,
          })
          .from(runs)
          .innerJoin(agents, eq(runs.agentId, agents.id))
          .innerJoin(environments, eq(agents.envId, environments.id))
          .where(and(eq(runs.id, id.data), eq(runs.runtime, "codex")))
          .get();
        if (!row?.selected || row.status === "queued") return;
        if (
          row.status !== "starting" &&
          !(previous && (row.status === "running" || row.status === "waiting"))
        )
          return;
        const expected =
          row.selected === CODEX_API_KEY_AUTH
            ? CODEX_API_KEY_AUTH
            : `chatgpt:${row.selected}`;
        return row.auth === expected ? row : undefined;
      };

      try {
        const run = binding();
        if (!run?.selected) return denied();
        if (run.selected === CODEX_API_KEY_AUTH) {
          if (previous) return denied();
          const apiKey = openEnvSecrets(
            db,
            config.secretEncryptionKey,
            run.envId,
            [CODEX_OPENAI_API_KEY_SECRET],
          ).get(CODEX_OPENAI_API_KEY_SECRET);
          if (!apiKey) return denied();
          return c.json({ type: "apiKey" as const, apiKey });
        }

        const name = run.selected;
        const account = codexAccounts.get(name);
        if (
          account?.status !== "connected" ||
          account.connectedAt > run.createdAt
        )
          return denied();
        const issued = await codexAccounts.issueForRun(name, {
          forceRefresh: previous !== undefined,
          previousTokenFingerprint: previous,
        });
        // The run could have ended or the account been replaced during renewal.
        const current = codexAccounts.get(name);
        if (
          closing.aborted ||
          binding()?.auth !== run.auth ||
          current?.status !== "connected" ||
          current.limitedUntil ||
          current.connectedAt !== account.connectedAt ||
          current.chatgptAccountId !== issued.chatgptAccountId ||
          issued.accountName !== name
        )
          return denied();

        // A reconnect may reuse a display name. Only resume a thread we can
        // positively tie to this connection, even after event retention expires.
        const resumeAllowed =
          !!run.sessionId &&
          !!db
            .select({ id: events.id })
            .from(events)
            .innerJoin(runs, eq(events.runId, runs.id))
            .where(
              and(
                eq(runs.agentId, run.agentId),
                eq(runs.codexAuth, `chatgpt:${name}`),
                gte(runs.createdAt, current.connectedAt),
                eq(events.type, "run.started"),
                sql`json_extract(${events.payload}, '$.sessionId') = ${run.sessionId}`,
              ),
            )
            .get();
        return c.json({
          type: "chatgptAuthTokens" as const,
          accountName: name,
          accessToken: issued.accessToken,
          chatgptAccountId: issued.chatgptAccountId,
          chatgptPlanType: issued.chatgptPlanType,
          tokenFingerprint: issued.tokenFingerprint,
          resumeAllowed,
        });
      } catch {
        // Neither upstream responses nor material from the credential store
        // belongs in a run failure, access log, or error tracker.
        return denied();
      }
    })
    // the runner's own channel, authenticated per run by its agent token rather than the API key
    .route(
      "/internal",
      internalRoutes(longPollMs, log, launcher.onRunFailed, {
        failureError: launcher.failureError,
      }),
    )
    .use("/v1/*", guard)
    .route("/v1", v1)
    .use("/mcp", guard)
    .all("/mcp", (c) => mcp(c.req.raw));

  app.onError((err, c) => {
    // a thrown HTTPException (bearerAuth's 401) already carries its enveloped response
    if (err instanceof HTTPException) return err.getResponse();
    if (c.req.path.startsWith("/v1/codex-accounts")) {
      log("Codex account request failed");
    } else {
      log(`${c.req.method} ${c.req.path} failed: ${err.stack ?? err}`);
    }
    return apiError(c, 500, "internal", "internal server error");
  });
  app.notFound((c) => apiError(c, 404, "not_found", "no such route"));
  return app;
}

export type AppType = ReturnType<typeof createApp>;
