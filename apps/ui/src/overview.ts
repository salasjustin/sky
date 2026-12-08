import {
  type AgentRow,
  type EnvironmentRow,
  failureReason,
  type LaneEnv,
  type LaneRun,
} from "./model.js";
import { clock, minutes, shortSpan } from "./time.js";

export const WINDOW_MS = 4 * 60 * 60 * 1000;
/** A running run with no event for this long has made no progress. */
export const STALL_MS = 20 * 60 * 1000;
/** An environment provisioning for this long is blocked. */
export const PROVISION_MS = 30 * 60 * 1000;

/** What a lane draws: a run (solid when current, hollow when past), a wait, a failure's end, a stall, provisioning. */
export type Mark =
  | "running"
  | "past"
  | "waiting"
  | "failed"
  | "stalled"
  | "provisioning";
export type Segment = { mark: Mark; from: number; to: number };

export type Kind =
  | "waiting"
  | "failed"
  | "stalled"
  | "provision-failed"
  | "provisioning"
  | "running";
export type Icon = "clock" | "circle-x" | "hourglass" | "play";

export type Item = {
  env: EnvironmentRow;
  /** The PM's name, or null when none is set. */
  owner: string | null;
  kind: Kind;
  /** Blocked: needs a person. Running: needs nothing. */
  blocked: boolean;
  /** The state in plain words: "Waiting on approval". */
  state: string;
  /** A line under it, for a failure's reason. */
  detail: string | null;
  icon: Icon;
  tone: "wait" | "fail" | "plain";
  /** How long, as the For column reads: "42 min", or "since 10:02" while offline. */
  forText: string;
  /** What to send the PM; null for an item that needs no attention. */
  message: string | null;
  since: number;
  /** Within the blocked rows: waiting, then failed, then stalled, then provisioning. */
  order: number;
  segments: Segment[];
};

const statusAt = (env: EnvironmentRow) =>
  Date.parse(env.statusChangedAt ?? env.createdAt);

const owned = (owner: string | null | undefined) => {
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

/** The message to a PM, or about an environment with none. */
function say(owner: string | null, env: string, rest: string) {
  return owner ? `${owner}, ${env} ${rest}` : `The ${env} environment ${rest}`;
}

type Candidate = Omit<Item, "env" | "owner" | "segments">;

export type Options = {
  now: number;
  /** Set while the connection is down: the time the page last had data. Every duration reads "since". */
  offlineAt?: number | undefined;
};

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

const WAITING = new Set(["waiting_approval", "waiting_answer"]);
const OVER = new Set(["finished", "stopped"]);

/** The runs of the lane history that aren't a run the agent list shows now. */
function pastRuns(history: LaneRun[], rows: AgentRow[]) {
  const current = new Set(rows.flatMap((r) => (r.run ? [r.run.id] : [])));
  return history.filter((r) => !current.has(r.runId));
}

function lane(
  env: EnvironmentRow,
  rows: AgentRow[],
  history: LaneRun[],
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
  const capped = (at: number) => add("failed", at, at);
  for (const r of pastRuns(history, rows)) {
    const from = Date.parse(r.startedAt);
    const to = r.endedAt ? Date.parse(r.endedAt) : now;
    add("past", from, to);
    if (r.outcome === "failed") capped(to);
  }
  for (const row of rows) {
    const r = toRun(row);
    if (!r) continue;
    const state = r.run.state;
    if (WAITING.has(state)) {
      const since = r.run.waitingSince
        ? Date.parse(r.run.waitingSince)
        : r.last;
      add("running", r.created, since);
      add("waiting", since, now);
    } else if (state === "failed") {
      const end = r.ended ?? r.last;
      add("running", r.created, end);
      capped(end);
    } else if (OVER.has(state)) {
      add("past", r.created, r.ended ?? r.last);
    } else if (now - r.last >= STALL_MS) {
      add("running", r.created, r.last);
      add("stalled", r.last, now);
    } else add("running", r.created, now);
  }
  if (env.status === "provisioning") add("provisioning", statusAt(env), now);
  if (env.status === "failed") {
    capped(statusAt(env));
  }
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
  const off = offlineAt !== undefined;
  const since = (ms: number) => `since ${clock(ms)}`;
  const forText = (ms: number) => (off ? since(ms) : shortSpan(now - ms));
  const waiting: Candidate[] = [];
  const failed: Candidate[] = [];
  const stalled: Candidate[] = [];
  const problems: Candidate[] = [];
  const running: Candidate[] = [];
  for (const row of rows) {
    const r = toRun(row);
    if (!r) continue;
    const state = r.run.state;
    if (WAITING.has(state)) {
      const at = r.run.waitingSince ? Date.parse(r.run.waitingSince) : r.last;
      const what = state === "waiting_approval" ? "an approval" : "an answer";
      waiting.push({
        blocked: true,
        kind: "waiting",
        tone: "wait",
        icon: "clock",
        since: at,
        order: 0,
        state:
          state === "waiting_approval"
            ? "Waiting on approval"
            : "Waiting on answer",
        detail: null,
        forText: forText(at),
        message: off
          ? say(
              owner,
              name,
              `has been waiting on ${what} ${since(at)}. Please pick it up.`,
            )
          : say(
              owner,
              name,
              `has waited ${minutes(now - at)} on ${what}. Please pick it up.`,
            ),
      });
    } else if (state === "failed") {
      const at = r.ended ?? r.last;
      if (now - at > WINDOW_MS) continue;
      const reason = failureReason(r.run.errorCode);
      failed.push({
        blocked: true,
        kind: "failed",
        tone: "fail",
        icon: "circle-x",
        since: at,
        order: 1,
        state: "Failed",
        detail: reason?.detail ?? null,
        forText: forText(at),
        message: say(
          owner,
          name,
          `failed at ${clock(at)}${reason ? ` because ${reason.because}` : ""}. Please take a look.`,
        ),
      });
    } else if (OVER.has(state)) {
      // nothing to do
    } else if (now - r.last >= STALL_MS) {
      stalled.push({
        blocked: true,
        kind: "stalled",
        tone: "fail",
        icon: "circle-x",
        since: r.last,
        order: 2,
        state: "No progress",
        detail: null,
        forText: forText(r.last),
        message: off
          ? say(
              owner,
              name,
              `has made no progress ${since(r.last)}. Please take a look.`,
            )
          : say(
              owner,
              name,
              `has made no progress for ${minutes(now - r.last)}. Please take a look.`,
            ),
      });
    } else {
      running.push({
        blocked: false,
        kind: "running",
        tone: "plain",
        icon: "play",
        since: r.created,
        order: 0,
        state: "Running",
        detail: null,
        forText: forText(r.created),
        message: null,
      });
    }
  }
  const at = statusAt(env);
  if (env.status === "failed") {
    problems.push({
      blocked: true,
      kind: "provision-failed",
      tone: "fail",
      icon: "circle-x",
      since: at,
      order: 3,
      state: "Provisioning failed",
      detail: null,
      forText: forText(at),
      message: say(
        owner,
        name,
        `could not start its sprite at ${clock(at)}. Please take a look.`,
      ),
    });
  } else if (env.status === "provisioning") {
    if (now - at >= PROVISION_MS) {
      problems.push({
        blocked: true,
        kind: "provisioning",
        tone: "plain",
        icon: "hourglass",
        since: at,
        order: 4,
        state: "Provisioning",
        detail: null,
        forText: forText(at),
        message: say(
          owner,
          name,
          `has been provisioning ${off ? since(at) : `for ${minutes(now - at)}`}. Please take a look.`,
        ),
      });
    } else {
      running.push({
        blocked: false,
        kind: "provisioning",
        tone: "plain",
        icon: "hourglass",
        since: at,
        order: 1,
        state: "Provisioning",
        detail: null,
        forText: forText(at),
        message: null,
      });
    }
  }
  const best = (list: Candidate[]) =>
    list.slice().sort((a, b) => a.since - b.since)[0];
  return (
    best(waiting) ??
    best(failed) ??
    best(stalled) ??
    best(problems) ??
    best(running) ??
    null
  );
}

export type Overview = {
  blocked: Item[];
  running: Item[];
  idle: EnvironmentRow[];
  total: number;
  /** The one sentence at the top. */
  finding: string;
};

export function overview(
  envs: EnvironmentRow[],
  agents: AgentRow[],
  history: LaneEnv[],
  options: Options,
): Overview {
  const byEnv = new Map<string, AgentRow[]>();
  for (const row of agents) {
    const list = byEnv.get(row.envId) ?? [];
    list.push(row);
    byEnv.set(row.envId, list);
  }
  const runsOf = new Map(history.map((h) => [h.environmentId, h.runs]));
  const blocked: Item[] = [];
  const running: Item[] = [];
  const idle: EnvironmentRow[] = [];
  for (const env of envs) {
    const rows = byEnv.get(env.id) ?? [];
    const owner = owned(env.owner);
    const state = stateOf(env, rows, options, owner);
    if (!state) {
      idle.push(env);
      continue;
    }
    const item: Item = {
      ...state,
      env,
      owner,
      segments: lane(env, rows, runsOf.get(env.id) ?? [], options),
    };
    (state.blocked ? blocked : running).push(item);
  }
  const byOrder = (a: Item, b: Item) =>
    a.order - b.order ||
    a.since - b.since ||
    a.env.name.localeCompare(b.env.name);
  blocked.sort(byOrder);
  running.sort(
    (a, b) => a.since - b.since || a.env.name.localeCompare(b.env.name),
  );
  return {
    blocked,
    running,
    idle,
    total: envs.length,
    finding: finding(blocked.length, envs.length, options),
  };
}

function finding(blocked: number, total: number, o: Options) {
  const past = o.offlineAt !== undefined;
  if (total === 0) return "No environments yet";
  if (blocked === 0)
    return past
      ? "Nothing needed attention at the last update"
      : "Nothing needs attention";
  // "of 20 environments" is always plural; the verb agrees with the count before it
  const verb = past
    ? blocked === 1
      ? "was"
      : "were"
    : blocked === 1
      ? "is"
      : "are";
  return `${numberWord(blocked)} of ${total} environments ${verb} blocked or not running${past ? " at the last update" : ""}`;
}
