import { zValidator } from "@hono/zod-validator";
import { agents, type Db, events, runRequests, runs } from "@sky/db";
import {
  canTransition,
  EnvRefresh,
  EVENT_TEXT_MAX,
  type EventType,
  type PendingRequest,
  PluginRefresh,
  RequestId,
  RunId,
  RunnerEventPost,
  RunRollup,
  type RunStatus,
  type StoredDecision,
  TOOL_INPUT_MAX,
} from "@sky/shared";
import { and, desc, eq, inArray } from "drizzle-orm";
import { z } from "zod";
import { isAgentTokenFor } from "./agent-token.js";
import { pullRequestChange } from "./building.js";
import {
  isCloudflareChallenge,
  UPSTREAM_BLOCKED,
} from "./claude-credentials.js";
import { apiError } from "./errors.js";
import { factory } from "./factory.js";
import { cut, redactDeep } from "./redact.js";
import {
  openRequest,
  openRequestOf,
  requestDecisions,
  withdrawRequest,
} from "./requests.js";
import {
  activeRunStatuses,
  agentStatusFor,
  isActive,
  liveAgentTokens,
  NO_LAUNCH,
  recordEvent,
  runError,
  type Tx,
} from "./runs.js";
import { body, jsonBody } from "./validation.js";

// the status each event moves its run to; claude.* events leave it, and decideRequest moves it on run.resumed
const statusAfter: Record<EventType, RunStatus | null> = {
  "run.started": "running",
  "run.waiting": "waiting",
  "run.resumed": null,
  // withdrawRequest moves the run back to running
  "run.withdrawn": null,
  "run.finished": "finished",
  "run.failed": "failed",
  "run.stopped": "stopped",
  "run.probed": null,
  "runner.warning": null,
  "runner.heartbeat": null,
  "claude.PreToolUse": null,
  "claude.PostToolUse": null,
  "claude.PostToolUseFailure": null,
  "claude.SubagentStart": null,
  "claude.SubagentStop": null,
  "claude.TaskCreated": null,
  "claude.TaskCompleted": null,
  "claude.TaskNotification": null,
  "claude.BackgroundTasksChanged": null,
  "claude.Notification": null,
  "claude.PreCompact": null,
  "claude.FileChanged": null,
  "claude.Message": null,
};

/** Most of an approval's `toolSummary` stored after redaction, before the truncation marker. */
const TOOL_SUMMARY_MAX = 2_000;

/** Cuts each string field of a flat payload to `EVENT_TEXT_MAX`, marking how much it dropped. */
function trimText<T extends object>(payload: T): T {
  return Object.fromEntries(
    Object.entries(payload).map(([k, v]) => [
      k,
      typeof v === "string" ? cut(v, EVENT_TEXT_MAX) : v,
    ]),
  ) as T;
}

/** `request` with an approval's `toolSummary` cut to `TOOL_SUMMARY_MAX` and its `toolInput` to `TOOL_INPUT_MAX`. */
const trimRequest = (request: PendingRequest): PendingRequest =>
  request.kind === "approval"
    ? {
        ...request,
        toolSummary: cut(request.toolSummary, TOOL_SUMMARY_MAX),
        ...(request.toolInput !== undefined && {
          toolInput: cut(request.toolInput, TOOL_INPUT_MAX),
        }),
      }
    : request;

const bearer = (header: string | undefined) =>
  /^Bearer ([A-Za-z0-9_-]+)$/.exec(header ?? "")?.[1];

/** `runId`'s row when `token` is its agent token; else whether the token is a stranger's or another live run's. */
function runForToken(tx: Db | Tx, apiKey: string, runId: RunId, token: string) {
  const run = tx.select().from(runs).where(eq(runs.id, runId)).get();
  if (run && isAgentTokenFor(apiKey, runId, token)) {
    return { kind: "authorized", run } as const;
  }
  // a live run's token posting for another run is a runner bug, not a stranger
  const otherRun = tx
    .select({ id: runs.id })
    .from(runs)
    .where(inArray(runs.status, activeRunStatuses))
    .all()
    .some((r) => isAgentTokenFor(apiKey, r.id, token));
  return { kind: otherRun ? "forbidden" : "unauthorized" } as const;
}

const requestParam = zValidator(
  "param",
  z.object({ runId: RunId, requestId: RequestId }),
  (result, c) => {
    if (!result.success)
      return apiError(c, 404, "not_found", "no such request");
  },
);

/** `decision` unless it is empty or the runner's withdrawal. */
const answered = (decision: StoredDecision | null | undefined) =>
  decision && decision.decision !== "withdrawn" ? decision : undefined;

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

/**
 * `RunnerEventPost`, except a rollup that fails `RunRollup`, or a `run.started`'s plugin or refresh
 * record that fails `PluginRefresh` or `EnvRefresh`, is dropped with a log line rather than failing the event.
 */
const eventPost = (log: (line: string) => void) =>
  z.preprocess((raw) => {
    if (!isRecord(raw) || !isRecord(raw.payload)) return raw;
    if (raw.type === "run.started") {
      const { plugins, refresh, ...payload } = raw.payload;
      const kept: Record<string, unknown> = { ...payload };
      for (const [name, label, value, schema] of [
        ["plugins", "plugin", plugins, PluginRefresh],
        ["refresh", "env refresh", refresh, EnvRefresh],
      ] as const) {
        if (value === undefined) continue;
        const parsed = schema.safeParse(value);
        if (parsed.success) kept[name] = value;
        else
          log(
            `dropped unparseable ${label} record on run.started for ${JSON.stringify(raw.runId)}: ${z.prettifyError(parsed.error)}`,
          );
      }
      return { ...raw, payload: kept };
    }
    if (raw.type !== "run.finished" && raw.type !== "run.failed") return raw;
    const { rollup, ...payload } = raw.payload;
    if (rollup === undefined) return raw;
    const parsed = RunRollup.safeParse(rollup);
    if (parsed.success) return raw;
    // runs before the token check, so the unverified runId is quoted to keep it on one line
    log(
      `dropped unparseable rollup on ${raw.type} for ${JSON.stringify(raw.runId)}: ${z.prettifyError(parsed.error)}`,
    );
    return { ...raw, payload };
  }, RunnerEventPost);

/** Whether `runId` or a run along its chain of retries failed on Cloudflare's challenge. */
function challengedEarlier(tx: Tx, runId: RunId | null): boolean {
  let next = runId;
  // a chain is at most a run per subscription, one on the key and its challenge retry
  for (let i = 0; next !== null && i < 64; i++) {
    if (isCloudflareChallenge(runError(tx, next) ?? "")) return true;
    next =
      tx
        .select({ retryOf: runs.retryOf })
        .from(runs)
        .where(eq(runs.id, next))
        .get()?.retryOf ?? null;
  }
  return false;
}

/**
 * The id of `run`'s stored `run.started` when a `run.started` for `sessionId` repeats it: the run
 * is past `starting` and its agent holds that session. Undefined for any other start.
 */
function repeatedStartOf(
  tx: Tx,
  run: typeof runs.$inferSelect,
  sessionId: string,
): number | undefined {
  if (run.status === "starting") return undefined;
  const agent = tx
    .select({ sessionId: agents.sessionId })
    .from(agents)
    .where(eq(agents.id, run.agentId))
    .get();
  if (agent?.sessionId !== sessionId) return undefined;
  return tx
    .select({ id: events.id })
    .from(events)
    .where(and(eq(events.runId, run.id), eq(events.type, "run.started")))
    .orderBy(desc(events.id))
    .limit(1)
    .get()?.id;
}

/** `longPollMs`: how long the decision long-poll waits before answering pending. */
export function internalRoutes(
  longPollMs: number,
  log: (line: string) => void,
  /** Told of every run that failed, with its stored (redacted) error, once the failure is committed. */
  onRunFailed: (runId: RunId, error: string) => void = () => {},
  hooks: {
    /** The error a failed run is stored with, given the redacted one it reported; inside the commit. */
    failureError?: (runId: RunId, error: string) => string;
  } = {},
) {
  const requireToken = factory.createMiddleware(async (c, next) => {
    if (!bearer(c.req.header("authorization"))) {
      return apiError(c, 401, "unauthorized", "missing agent token");
    }
    await next();
  });
  return factory
    .createApp()
    .use("/events", requireToken)
    .use("/runs/*", requireToken)
    .post("/events", jsonBody, body(eventPost(log)), (c) => {
      const event = c.req.valid("json");
      const { db, config, secrets } = c.var;
      const token = bearer(c.req.header("authorization")) ?? "";
      const outcome = db.transaction(
        (tx) => {
          const auth = runForToken(tx, config.apiKey, event.runId, token);
          if (auth.kind !== "authorized") return auth;
          const { run } = auth;
          if (!isActive(run.status)) return { kind: "ended" } as const;
          // a runner retries a start whose answer it lost; the retry gets the stored answer, not
          // a 409
          if (event.type === "run.started") {
            const id = repeatedStartOf(tx, run, event.payload.sessionId);
            if (id !== undefined) return { kind: "repeat", id } as const;
          }
          if (event.type === "run.waiting" && openRequestOf(tx, run.id)) {
            return { kind: "request_open" } as const;
          }
          // Claude's output can echo its own environment, or any other live runner's on its sprite
          const redacted = redactDeep(event, [
            ...secrets.values(),
            ...liveAgentTokens(tx, config.apiKey),
          ]);
          let enqueued = 0;
          if (redacted.type === "run.withdrawn") {
            const withdrawn = withdrawRequest(
              tx,
              run,
              redacted.payload.requestId,
              redacted.payload.reason,
            );
            // a decision that landed first stands, and so does a request that was never stored
            if (withdrawn.kind === "noop") return { kind: "noop" } as const;
            return {
              kind: "stored",
              id: withdrawn.id,
              enqueued: withdrawn.enqueued,
              failure: undefined,
            } as const;
          }
          // a run ending while it waits withdraws its open request in the same commit, so the ending
          // lands whatever the runner knew of the request; every other ending needs no such help
          let status = run.status;
          if (event.type === "run.finished" && status === "waiting") {
            const open = openRequestOf(tx, run.id);
            if (open) {
              const withdrawn = withdrawRequest(
                tx,
                run,
                open.request.requestId,
                "run_finished",
              );
              if (withdrawn.kind === "withdrawn") {
                status = "running";
                enqueued += withdrawn.enqueued;
              }
            }
          }
          const next = statusAfter[event.type];
          if (next && !canTransition(status, next)) {
            return { kind: "illegal", from: status, to: next } as const;
          }
          // trimmed only after redaction, so a cut can't split a secret out of its match
          if (redacted.type === "run.waiting") {
            const request = trimRequest(redacted.payload.request);
            // the request row keeps the full input; the event, and so the webhooks, carry only the summary
            openRequest(tx, run.id, request);
            if (request.kind === "approval") {
              const { toolInput: _full, ...summarized } = request;
              redacted.payload.request = summarized;
            } else redacted.payload.request = request;
          }
          // a chain of retries gets one challenge retry: a challenge after one is final
          if (
            redacted.type === "run.failed" &&
            isCloudflareChallenge(redacted.payload.error) &&
            challengedEarlier(tx, run.retryOf)
          ) {
            redacted.payload.error = UPSTREAM_BLOCKED;
          }
          // a runtime that can't run says so, and names the command that switches the environment
          if (redacted.type === "run.failed" && hooks.failureError) {
            redacted.payload.error = hooks.failureError(
              run.id,
              redacted.payload.error,
            );
          }
          // a failed commit or worktree setup quotes git's or a hook's whole stderr
          if (redacted.type === "run.failed") {
            redacted.payload.error = cut(
              redacted.payload.error,
              EVENT_TEXT_MAX,
            );
          }
          const { id, enqueued: recorded } = recordEvent(
            tx,
            run.id,
            event.type,
            event.type.startsWith("claude.") || event.type === "runner.warning"
              ? trimText(redacted.payload)
              : redacted.payload,
          );
          const ended =
            redacted.type === "run.finished" || redacted.type === "run.failed"
              ? redacted.payload
              : undefined;
          if (next) {
            tx.update(runs)
              .set({
                status: next,
                // a finished run is never retried; a failed one keeps its launch until `onRunFailed` decides
                ...(redacted.type === "run.finished"
                  ? { summary: redacted.payload.summary, ...NO_LAUNCH }
                  : {}),
                ...(ended?.usage ?? {}),
                ...(ended?.rollup ? { rollup: ended.rollup } : {}),
              })
              .where(eq(runs.id, run.id))
              .run();
          }
          const pullRequest = ended?.rollup?.published?.pullRequest;
          tx.update(agents)
            .set({
              status: agentStatusFor(next ?? run.status),
              ...(pullRequest
                ? pullRequestChange(tx, run.agentId, pullRequest)
                : {}),
              // the runtime the session runs on, so a follow-up on the other one doesn't try to resume it
              ...(event.type === "run.started"
                ? {
                    sessionId: event.payload.sessionId,
                    sessionRuntime: run.runtime,
                    sessionCodexAuth:
                      run.runtime === "codex" ? run.codexAuth : null,
                  }
                : {}),
            })
            .where(eq(agents.id, run.agentId))
            .run();
          return {
            kind: "stored",
            id,
            enqueued: enqueued + recorded,
            failure:
              redacted.type === "run.failed"
                ? { runId: run.id, error: redacted.payload.error }
                : undefined,
          } as const;
        },
        { behavior: "immediate" },
      );
      switch (outcome.kind) {
        case "unauthorized":
          return apiError(c, 401, "unauthorized", "invalid agent token");
        case "forbidden":
          return apiError(c, 403, "forbidden", "token belongs to another run");
        case "ended":
          return apiError(c, 401, "run_ended", "the run has ended");
        case "illegal":
          // its own code, so the runner can tell a lost run.started from a real illegal move
          if (outcome.from === "starting" && outcome.to === "waiting")
            return apiError(
              c,
              409,
              "run_not_started",
              "the run is still starting: no run.started has been stored for it",
            );
          return apiError(
            c,
            409,
            "invalid_transition",
            `a ${outcome.from} run cannot become ${outcome.to}`,
          );
        case "request_open":
          return apiError(
            c,
            409,
            "request_open",
            "the run already has an open request",
          );
        case "repeat":
          return c.json({ id: outcome.id }, 201);
        case "noop":
          return c.json({}, 200);
      }
      // after the commit, so the dispatcher sees the rows; never awaited, so delivery can't slow the runner
      if (outcome.enqueued > 0) c.var.nudgeDeliveries();
      if (outcome.failure) {
        try {
          onRunFailed(outcome.failure.runId, outcome.failure.error);
        } catch (err) {
          log(
            `handling the failure of ${outcome.failure.runId} failed: ${err}`,
          );
        }
      }
      return c.json({ id: outcome.id }, 201);
    })
    .get("/runs/:runId/requests/:requestId", requestParam, async (c) => {
      const { runId, requestId } = c.req.valid("param");
      const { db, config } = c.var;
      const token = bearer(c.req.header("authorization")) ?? "";
      const auth = runForToken(db, config.apiKey, runId, token);
      switch (auth.kind) {
        case "unauthorized":
          return apiError(c, 401, "unauthorized", "invalid agent token");
        case "forbidden":
          return apiError(c, 403, "forbidden", "token belongs to another run");
      }
      if (!isActive(auth.run.status)) {
        return apiError(c, 401, "run_ended", "the run has ended");
      }
      const decisionOf = () =>
        db
          .select({ decision: runRequests.decision })
          .from(runRequests)
          .where(
            and(eq(runRequests.id, requestId), eq(runRequests.runId, runId)),
          )
          .get();
      // subscribed before the first read, so a decision landing in between still wakes it
      let wake = () => {};
      const woken = new Promise<void>((resolve) => {
        wake = resolve;
      });
      const unsubscribe = requestDecisions.subscribe(requestId, wake);
      const timer = setTimeout(wake, longPollMs);
      const signal = c.req.raw.signal;
      signal.addEventListener("abort", wake, { once: true });
      try {
        const first = decisionOf();
        if (!first) return apiError(c, 404, "not_found", "no such request");
        // a withdrawn request is no one's to answer: the runner that withdrew it has stopped asking
        // `?wait=0` answers at once: a runner whose sprite is free to sleep holds no connection open
        if (!answered(first.decision) && c.req.query("wait") !== "0")
          await woken;
        const decision = answered(first.decision ?? decisionOf()?.decision);
        return decision
          ? c.json({ status: "decided" as const, decision }, 200)
          : c.json({ status: "pending" as const }, 200);
      } finally {
        unsubscribe();
        clearTimeout(timer);
        signal.removeEventListener("abort", wake);
      }
    });
}
