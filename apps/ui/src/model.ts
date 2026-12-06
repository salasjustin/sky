import type { AgentState, EnvironmentStatus, RunStatus } from "@sky/shared";

/** What the API answers; only the fields the page reads. */
export type EnvironmentRow = {
  id: string;
  name: string;
  repo: string;
  status: EnvironmentStatus;
  runtime: string | null;
  claudeCredential: string | null;
  health: { status: string } | null;
};

export type PendingRequest =
  | { kind: "question"; requestId: string; prompt: string }
  | {
      kind: "approval";
      requestId: string;
      toolName: string;
      toolSummary: string;
    };

export type AgentRun = {
  id: string;
  status: RunStatus;
  state: AgentState;
  createdAt: string;
  lastEventAt: string;
  endedAt: string | null;
  openRequests: number;
  /** The open request, once the page knows it: from the stream's `run.waiting`, else a read of the run. */
  pending?: PendingRequest;
  /** When the page saw the run begin waiting. */
  waitingSince?: string;
};

export type AgentRow = {
  id: string;
  envId: string;
  envName: string;
  branch: string;
  remoteBranch: string | null;
  createdAt: string;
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

/** What a badge says; an agent with no run is idle. */
export type Badge =
  | "running"
  | "waiting_approval"
  | "waiting_answer"
  | "finished"
  | "failed"
  | "stopped"
  | "idle";

export const BADGE_LABEL: Record<Badge, string> = {
  running: "running",
  waiting_approval: "waiting on approval",
  waiting_answer: "waiting on answer",
  finished: "finished",
  failed: "failed",
  stopped: "stopped",
  idle: "idle",
};

export function badgeOf(row: Pick<AgentRow, "run">): Badge {
  const state = row.run?.state;
  if (!state) return "idle";
  if (state === "queued" || state === "starting") return "running";
  return state;
}

export const isWaiting = (row: Pick<AgentRow, "run">) => {
  const badge = badgeOf(row);
  return badge === "waiting_approval" || badge === "waiting_answer";
};

const ENDED: ReadonlySet<string> = new Set(["finished", "failed", "stopped"]);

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
      openRequests: 0,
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
      next.openRequests = 0;
      delete next.pending;
      delete next.waitingSince;
      break;
    case "run.waiting": {
      const request = event.payload.request as PendingRequest | undefined;
      if (!request) break;
      next.status = "waiting";
      next.state =
        request.kind === "approval" ? "waiting_approval" : "waiting_answer";
      next.openRequests = 1;
      next.pending = request;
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
      next.openRequests = 0;
      delete next.pending;
      delete next.waitingSince;
      break;
    }
  }
  const out = rows.slice();
  out[at] = { ...row, run: next };
  return { rows: out, refetch };
}

/**
 * A list read replaces the rows, but keeps what the page learned that the list doesn't carry: the
 * open request and when it began waiting, while the run is still waiting on the same request.
 */
export function mergeList(prev: AgentRow[], next: AgentRow[]): AgentRow[] {
  const known = new Map(prev.map((r) => [r.id, r]));
  return next.map((row) => {
    const old = known.get(row.id)?.run;
    const run = row.run;
    if (!run || !old || old.id !== run.id || !old.pending) return row;
    if (run.state !== "waiting_approval" && run.state !== "waiting_answer")
      return row;
    return {
      ...row,
      run: {
        ...run,
        pending: old.pending,
        ...(old.waitingSince ? { waitingSince: old.waitingSince } : {}),
      },
    };
  });
}

export type StateFilter =
  | "recent"
  | "all"
  | "running"
  | "waiting"
  | "finished"
  | "failed"
  | "idle";

export type Filters = { env: string; state: StateFilter; text: string };

export const DAY_MS = 24 * 60 * 60 * 1000;

export function matches(row: AgentRow, f: Filters, now: number): boolean {
  if (f.env && row.envId !== f.env) return false;
  const badge = badgeOf(row);
  switch (f.state) {
    case "recent": {
      // everything except what finished over a day ago
      const ended = row.run?.endedAt;
      if (badge === "finished" && ended && now - Date.parse(ended) > DAY_MS)
        return false;
      break;
    }
    case "running":
      if (badge !== "running") return false;
      break;
    case "waiting":
      if (!isWaiting(row)) return false;
      break;
    case "failed":
      if (badge !== "failed" && badge !== "stopped") return false;
      break;
    case "finished":
    case "idle":
      if (badge !== f.state) return false;
      break;
    case "all":
      break;
  }
  const q = f.text.trim().toLowerCase();
  if (!q) return true;
  return [row.envName, row.id, row.branch, row.remoteBranch ?? ""].some((s) =>
    s.toLowerCase().includes(q),
  );
}

/** Newest first, by when the agent's latest run began. */
export function newestFirst(rows: AgentRow[]): AgentRow[] {
  return rows
    .slice()
    .sort((a, b) =>
      (b.run?.createdAt ?? b.createdAt).localeCompare(
        a.run?.createdAt ?? a.createdAt,
      ),
    );
}

export function countByBadge(rows: AgentRow[]): Partial<Record<Badge, number>> {
  const counts: Partial<Record<Badge, number>> = {};
  for (const row of rows) {
    const b = badgeOf(row);
    counts[b] = (counts[b] ?? 0) + 1;
  }
  return counts;
}

export const isEnded = (state: string) => ENDED.has(state);

/** "12 min ago"; `now` is injected so tests don't read the clock. */
export function ago(iso: string, now: number): string {
  const s = Math.max(0, Math.round((now - Date.parse(iso)) / 1000));
  if (s < 45) return "just now";
  const m = Math.round(s / 60);
  if (m < 60) return `${m} min ago`;
  const h = Math.round(m / 60);
  if (h < 48) return `${h} h ago`;
  return `${Math.round(h / 24)} d ago`;
}

/** How long something has lasted: "3 min", "1 h 5 min". */
export function span(ms: number): string {
  const m = Math.floor(ms / 60_000);
  if (m < 1) return `${Math.max(0, Math.round(ms / 1000))} s`;
  if (m < 60) return `${m} min`;
  const h = Math.floor(m / 60);
  return `${h} h ${m % 60} min`;
}

/** The browser's local time. */
export const localTime = (iso: string) => new Date(iso).toLocaleString();

export function truncate(text: string, max: number) {
  return text.length > max
    ? { head: text.slice(0, max), rest: text.slice(max) }
    : { head: text, rest: "" };
}
