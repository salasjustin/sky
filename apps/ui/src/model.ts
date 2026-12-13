import type { AgentState, EnvironmentStatus, RunStatus } from "@sky/shared";
import { clock, minutes } from "./time.js";

/** What the API answers; only the fields the page reads. */
export type EnvironmentRow = {
  id: string;
  name: string;
  status: EnvironmentStatus;
  /** The PM's name, when one is set. */
  owner?: string | null;
  createdAt: string;
  /** When the status last changed. */
  statusChangedAt?: string;
  /** The runtime its runs use; null (or absent) is Claude Code. */
  runtime?: "claude-code" | "codex" | "fx" | "agy" | null;
  /** The account its runs use: a name, `pool`, or null for the default subscription. */
  claudeCredential?: string | null;
  /** Whether the pool may reach API key rows: `api-key` is on, `none` is off. */
  claudeFallback?: "api-key" | "none";
  /** Its agents with an active run or an open or draft pull request, from Sky's stored state. */
  buildingCount?: number;
  /** Whether it has a GitHub connector, without which no pull request can be looked up. */
  hasGithub?: boolean;
};

export type AgentRun = {
  id: string;
  status: RunStatus;
  state: AgentState;
  createdAt: string;
  lastEventAt: string;
  endedAt: string | null;
  /** Why a failed run failed: a code, never the raw error. */
  errorCode?: string | null;
  /** When the page saw the run begin waiting; the list doesn't carry it. */
  waitingSince?: string;
  /** The account the run actually ran on; absent until the run's launch has picked one. */
  claudeCredential?: string | null;
};

export type AgentRow = {
  id: string;
  envId: string;
  archivedAt: string | null;
  run: AgentRun | null;
};

export type StreamEvent = {
  id: string;
  agentId: string;
  environmentId: string;
  runId: string;
  ts: string;
  type: string;
  payload: Record<string, unknown>;
};

/**
 * Applies one account event to the rows. `refetch` is set when the event names something the rows
 * can't place (an agent the page hasn't listed yet), so the caller reads the list again.
 */
export function applyEvent(
  rows: AgentRow[],
  event: StreamEvent,
): { rows: AgentRow[]; refetch: boolean } {
  const at = rows.findIndex((r) => r.id === event.agentId);
  const row = rows[at];
  if (!row) return { rows, refetch: true };
  let run = row.run;
  let refetch = false;
  if (run?.id !== event.runId) {
    // an event of an older run than the one listed changes nothing about the agent now
    if (run && event.ts < run.createdAt) return { rows, refetch: false };
    run = {
      id: event.runId,
      status: "running",
      state: "running",
      createdAt: event.ts,
      lastEventAt: event.ts,
      endedAt: null,
    };
    // the real start time and state come with the list
    refetch = true;
  }
  const next: AgentRun = { ...run, lastEventAt: event.ts };
  switch (event.type) {
    case "run.started":
    case "run.resumed":
    case "run.withdrawn":
      next.status = "running";
      next.state = "running";
      delete next.waitingSince;
      break;
    case "run.waiting": {
      const kind = (event.payload.request as { kind?: string } | undefined)
        ?.kind;
      if (kind !== "approval" && kind !== "question") break;
      next.status = "waiting";
      next.state = kind === "approval" ? "waiting_approval" : "waiting_answer";
      next.waitingSince = event.ts;
      break;
    }
    case "run.finished":
    case "run.failed":
    case "run.stopped": {
      const status = event.type.slice("run.".length) as RunStatus;
      next.status = status;
      next.state = status as AgentState;
      next.endedAt = event.ts;
      if (status === "failed")
        next.errorCode = errorCodeOf(event.payload.error);
      delete next.waitingSince;
      break;
    }
  }
  const out = rows.slice();
  out[at] = { ...row, run: next };
  return { rows: out, refetch };
}

/**
 * A list read replaces the rows, but keeps what the page learned that the list doesn't carry: when
 * a run began waiting, while it is still waiting.
 */
export function mergeList(prev: AgentRow[], next: AgentRow[]): AgentRow[] {
  const known = new Map(prev.map((r) => [r.id, r]));
  return next.map((row) => {
    const old = known.get(row.id)?.run;
    const run = row.run;
    if (!run || !old?.waitingSince || old.id !== run.id) return row;
    if (run.state !== "waiting_approval" && run.state !== "waiting_answer")
      return row;
    return { ...row, run: { ...run, waitingSince: old.waitingSince } };
  });
}

/** How a run in the lane history ended, or that it hasn't. */
export type LaneOutcome =
  | "queued"
  | "starting"
  | "running"
  | "waiting"
  | "finished"
  | "failed"
  | "stopped";

/** One run that overlaps the last four hours, as `GET /v1/lanes` lists it. */
export type LaneRun = {
  runId: string;
  agentId: string;
  startedAt: string;
  endedAt: string | null;
  outcome: LaneOutcome;
  errorCode?: string | null;
  /** For a waiting run: when the open request began. */
  waitingSince?: string | null;
};

export type LaneEnv = { environmentId: string; runs: LaneRun[] };

/** The code at the start of a run's error text ("runner_lost: its runner is gone"), or null. */
export function errorCodeOf(error: unknown) {
  return typeof error === "string"
    ? (/^([a-z][a-z0-9_]*)(?::|$)/.exec(error)?.[1] ?? null)
    : null;
}

type Reason = { detail: string; because: string };

/** The words for a failure code: a line for the state, and the clause after "because". None for a code the page doesn't know. */
const REASONS: Record<string, Reason> = {
  runner_killed: {
    detail: "Ran out of memory",
    because: "it ran out of memory",
  },
  runner_lost: { detail: "Runner lost", because: "its runner was lost" },
  runner_timeout: {
    detail: "Runner timed out",
    because: "its runner timed out",
  },
  sandbox_restarted: {
    detail: "Sandbox restarted",
    because: "its sandbox restarted",
  },
  launch_timeout: {
    detail: "Did not start in time",
    because: "it did not start in time",
  },
  waiting_timeout: {
    detail: "Waited too long for an answer",
    because: "it waited too long for an answer",
  },
  settings_redirect: {
    detail: "Settings redirect Claude",
    because: "its settings redirect Claude to another credential",
  },
};

export const failureReason = (code: string | null | undefined) =>
  code && Object.hasOwn(REASONS, code) ? REASONS[code] : undefined;
