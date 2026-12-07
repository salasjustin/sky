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

/** The code at the start of a run's error text ("runner_lost: its runner is gone"), or null. */
export function errorCodeOf(error: unknown) {
  return typeof error === "string"
    ? (/^([a-z][a-z0-9_]*)(?::|$)/.exec(error)?.[1] ?? null)
    : null;
}

/** The words for a failure code, as a short reason and as the clause after "because"; none for a code the page doesn't know. */
const REASONS: Record<string, { short: string; because: string }> = {
  runner_killed: { short: "out of memory", because: "it ran out of memory" },
  runner_lost: { short: "runner lost", because: "its runner was lost" },
  runner_timeout: {
    short: "runner timed out",
    because: "its runner timed out",
  },
  sandbox_restarted: {
    short: "sandbox restarted",
    because: "its sandbox restarted",
  },
  launch_timeout: {
    short: "did not start in time",
    because: "it did not start in time",
  },
  waiting_timeout: {
    short: "waited too long for an answer",
    because: "it waited too long for an answer",
  },
  settings_redirect: {
    short: "settings redirect Claude",
    because: "its settings redirect Claude to another credential",
  },
};

export const failureReason = (code: string | null | undefined) =>
  code && Object.hasOwn(REASONS, code) ? REASONS[code] : undefined;

export const WINDOW_MS = 4 * 60 * 60 * 1000;
/** A running run with no event for this long has made no progress. */
export const STALL_MS = 20 * 60 * 1000;
/** An environment provisioning for this long has a problem. */
export const PROVISION_MS = 15 * 60 * 1000;

export type Group = "waiting" | "stuck" | "problems" | "working";
export const GROUPS: { group: Group; title: string }[] = [
  { group: "waiting", title: "Waiting on the PM" },
  { group: "stuck", title: "Stuck" },
  { group: "problems", title: "Environment problems" },
  { group: "working", title: "Working" },
];

/** What a lane draws: running, waiting on the PM, failed, no progress, provisioning, finished. */
export type Mark =
  | "running"
  | "waiting"
  | "failed"
  | "stalled"
  | "provisioning"
  | "finished";
export type Segment = { mark: Mark; from: number; to: number };

export type Item = {
  env: EnvironmentRow;
  group: Group;
  /** The PM's name, or null when none is set. */
  owner: string | null;
  /** The state in plain words, with how long or since when. */
  state: string;
  tone: "wait" | "fail" | "plain";
  /** What to send the PM; null for an item that needs no attention. */
  message: string | null;
  since: number;
  /** Within a group, a failure comes before a stall; then the longest-standing first. */
  order: number;
  segments: Segment[];
};

/** When the environment's status last changed, from the API; its creation for a server that doesn't say. */
const statusAt = (env: EnvironmentRow) =>
  Date.parse(env.statusChangedAt ?? env.createdAt);

const dedicated = (owner: string | null | undefined) => {
  const name = owner?.trim();
  return name ? name : null;
};

/** The words a number takes in a sentence: "Six", then digits past twelve. */
const WORDS = [
  "Zero",
  "One",
  "Two",
  "Three",
  "Four",
  "Five",
  "Six",
  "Seven",
  "Eight",
  "Nine",
  "Ten",
  "Eleven",
  "Twelve",
];
export const numberWord = (n: number) => WORDS[n] ?? String(n);

type Candidate = Omit<Item, "env" | "owner" | "segments">;

/** The message to a PM, or about an environment with none. */
function say(owner: string | null, env: string, rest: string) {
  return owner ? `${owner}, ${env} ${rest}` : `The ${env} environment ${rest}`;
}

const pick = (list: Candidate[]) =>
  list.slice().sort((a, b) => a.order - b.order || a.since - b.since)[0];

const toRun = (row: AgentRow) => {
  const run = row.run;
  return run
    ? {
        run,
        created: Date.parse(run.createdAt),
        last: Date.parse(run.lastEventAt),
        ended: run.endedAt ? Date.parse(run.endedAt) : null,
      }
    : null;
};

export type Options = {
  now: number;
  /** Set while the connection is down: the time the page last had data, and every duration reads "since". */
  offlineAt?: number | undefined;
};

/** The agent's runs and the environment's own provisioning, as the marks of its lane. */
function lane(
  env: EnvironmentRow,
  rows: AgentRow[],
  { now }: Options,
): Segment[] {
  const start = now - WINDOW_MS;
  const out: Segment[] = [];
  const add = (mark: Mark, from: number, to: number) => {
    const a = Math.max(from, start);
    const b = Math.min(to, now);
    if (b >= a && (b > a || mark === "failed"))
      out.push({ mark, from: a, to: b });
  };
  for (const row of rows) {
    const r = toRun(row);
    if (!r) continue;
    const state = r.run.state;
    if (state === "waiting_approval" || state === "waiting_answer") {
      const since = r.run.waitingSince
        ? Date.parse(r.run.waitingSince)
        : r.last;
      add("running", r.created, since);
      add("waiting", since, now);
    } else if (state === "failed") add("failed", r.created, r.ended ?? r.last);
    else if (state === "finished" || state === "stopped")
      add("finished", r.created, r.ended ?? r.last);
    else if (now - r.last >= STALL_MS) {
      add("running", r.created, r.last);
      add("stalled", r.last, now);
    } else add("running", r.created, now);
  }
  if (env.status === "provisioning") add("provisioning", statusAt(env), now);
  if (env.status === "failed") add("failed", statusAt(env), statusAt(env));
  return out;
}

/** The environment's most pressing state, or null when it is idle. */
function stateOf(
  env: EnvironmentRow,
  rows: AgentRow[],
  { now, offlineAt }: Options,
  owner: string | null,
): Candidate | null {
  const name = env.name;
  const since = (ms: number) => `since ${clock(ms)}`;
  const waiting: Candidate[] = [];
  const stuck: Candidate[] = [];
  const working: Candidate[] = [];
  for (const row of rows) {
    const r = toRun(row);
    if (!r) continue;
    const state = r.run.state;
    if (state === "waiting_approval" || state === "waiting_answer") {
      const at = r.run.waitingSince ? Date.parse(r.run.waitingSince) : r.last;
      const what = state === "waiting_approval" ? "an approval" : "an answer";
      const how = minutes(now - at);
      waiting.push({
        group: "waiting",
        tone: "wait",
        since: at,
        order: 0,
        state: offlineAt
          ? `Waiting on ${what} ${since(at)}`
          : `Waiting on ${what}, ${how}`,
        message: offlineAt
          ? say(
              owner,
              name,
              `has been waiting on ${what} ${since(at)}. Please pick it up.`,
            )
          : say(
              owner,
              name,
              `has waited ${how} on ${what}. Please pick it up.`,
            ),
      });
    } else if (state === "failed") {
      const at = r.ended ?? r.last;
      if (now - at > WINDOW_MS) continue;
      const reason = failureReason(r.run.errorCode);
      stuck.push({
        group: "stuck",
        tone: "fail",
        since: at,
        order: 0,
        state: `Failed at ${clock(at)}${reason ? `, ${reason.short}` : ""}`,
        message: say(
          owner,
          name,
          `failed at ${clock(at)}${reason ? ` because ${reason.because}` : ""}. Please take a look.`,
        ),
      });
    } else if (state === "finished" || state === "stopped") {
      // nothing to do
    } else if (now - r.last >= STALL_MS) {
      const how = minutes(now - r.last);
      stuck.push({
        group: "stuck",
        tone: "fail",
        since: r.last,
        order: 1,
        state: offlineAt
          ? `No progress ${since(r.last)}`
          : `No progress for ${how}`,
        message: offlineAt
          ? say(
              owner,
              name,
              `has made no progress ${since(r.last)}. Please take a look.`,
            )
          : say(
              owner,
              name,
              `has made no progress for ${how}. Please take a look.`,
            ),
      });
    } else {
      working.push({
        group: "working",
        tone: "plain",
        since: r.created,
        order: 0,
        state: offlineAt
          ? `Running ${since(r.created)}`
          : `Running for ${minutes(now - r.created)}`,
        message: null,
      });
    }
  }
  const problems: Candidate[] = [];
  if (env.status === "failed") {
    const at = statusAt(env);
    const time = ` at ${clock(at)}`;
    problems.push({
      group: "problems",
      tone: "fail",
      since: at,
      order: 0,
      state: `Provisioning failed${time}`,
      message: say(
        owner,
        name,
        `could not start its sprite${time}. Please take a look.`,
      ),
    });
  } else if (env.status === "provisioning") {
    const at = statusAt(env);
    const how = minutes(now - at);
    if (now - at >= PROVISION_MS) {
      problems.push({
        group: "problems",
        tone: "fail",
        since: at,
        order: 1,
        state: offlineAt
          ? `Provisioning ${since(at)}`
          : `Provisioning for ${how}`,
        message: say(
          owner,
          name,
          `has been provisioning ${offlineAt ? since(at) : `for ${how}`}. Please take a look.`,
        ),
      });
    } else {
      working.push({
        group: "working",
        tone: "plain",
        since: at,
        order: 0,
        state: offlineAt
          ? `Provisioning ${since(at)}`
          : `Provisioning for ${how}`,
        message: null,
      });
    }
  }
  return (
    pick(waiting) ?? pick(stuck) ?? pick(problems) ?? pick(working) ?? null
  );
}

export type Overview = {
  groups: Record<Group, Item[]>;
  idle: EnvironmentRow[];
  attention: number;
  working: number;
  total: number;
  /** The one sentence at the top: what needs attention, and who has waited longest. */
  finding: string;
};

export function overview(
  envs: EnvironmentRow[],
  agents: AgentRow[],
  options: Options,
): Overview {
  const groups: Record<Group, Item[]> = {
    waiting: [],
    stuck: [],
    problems: [],
    working: [],
  };
  const idle: EnvironmentRow[] = [];
  const byEnv = new Map<string, AgentRow[]>();
  for (const row of agents) {
    const list = byEnv.get(row.envId) ?? [];
    list.push(row);
    byEnv.set(row.envId, list);
  }
  for (const env of envs) {
    const rows = byEnv.get(env.id) ?? [];
    const owner = dedicated(env.owner);
    const state = stateOf(env, rows, options, owner);
    if (!state) {
      idle.push(env);
      continue;
    }
    groups[state.group].push({
      ...state,
      env,
      owner,
      segments: lane(env, rows, options),
    });
  }
  for (const list of Object.values(groups))
    list.sort(
      (a, b) =>
        a.order - b.order ||
        a.since - b.since ||
        a.env.name.localeCompare(b.env.name),
    );
  const attention =
    groups.waiting.length + groups.stuck.length + groups.problems.length;
  return {
    groups,
    idle,
    attention,
    working: groups.working.length,
    total: envs.length,
    finding: finding(groups.waiting, attention, options),
  };
}

function finding(waiting: Item[], attention: number, o: Options) {
  const past = o.offlineAt !== undefined;
  if (attention === 0)
    return past
      ? "Nothing needed attention at the last update."
      : "Nothing needs attention.";
  const noun = attention === 1 ? "environment" : "environments";
  const verb = past ? "needed" : attention === 1 ? "needs" : "need";
  const first = `${numberWord(attention)} ${noun} ${verb} attention${past ? " at the last update" : ""}.`;
  const n = waiting.length;
  if (n === 0) return first;
  const longest = waiting[0];
  const who = `${numberWord(n)} ${n === 1 ? (past ? "was" : "is") : past ? "were" : "are"} waiting on a PM`;
  if (past || !longest) return `${first} ${who}.`;
  const for_ = minutes(o.now - longest.since);
  const lead = n === 1 ? "for" : n === 2 ? "the longer for" : "the longest for";
  return `${first} ${who}, ${lead} ${for_}.`;
}
