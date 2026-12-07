import { expect, test } from "vitest";
import {
  type AgentRow,
  applyEvent,
  type EnvironmentRow,
  mergeList,
  overview,
  PROVISION_MS,
  STALL_MS,
  type StreamEvent,
  trackStatus,
  WINDOW_MS,
} from "./model.js";
import { clock } from "./time.js";

const NOW = new Date(2026, 11, 6, 10, 44, 12).getTime();
const MIN = 60_000;
const ago = (ms: number) => new Date(NOW - ms).toISOString();

const env = (
  name: string,
  over: Partial<EnvironmentRow> = {},
): EnvironmentRow => ({
  id: `env_${name}`,
  name,
  status: "ready",
  owner: null,
  createdAt: ago(48 * 60 * MIN),
  ...over,
});

type RunOver = {
  state?: NonNullable<AgentRow["run"]>["state"];
  startedMin: number;
  lastMin?: number;
  endedMin?: number;
  waitingMin?: number;
};
const agent = (envName: string, o: RunOver): AgentRow => {
  const state = o.state ?? "running";
  return {
    id: `agt_${envName}`,
    envId: `env_${envName}`,
    archivedAt: null,
    run: {
      id: `run_${envName}`,
      status: state.startsWith("waiting")
        ? "waiting"
        : (state as "running" | "failed" | "finished"),
      state,
      createdAt: ago(o.startedMin * MIN),
      lastEventAt: ago((o.lastMin ?? 1) * MIN),
      endedAt: o.endedMin === undefined ? null : ago(o.endedMin * MIN),
      ...(o.waitingMin === undefined
        ? {}
        : { waitingSince: ago(o.waitingMin * MIN) }),
    },
  };
};

const look = (
  envs: EnvironmentRow[],
  agents: AgentRow[],
  extra: { offlineAt?: number; seen?: ReturnType<typeof trackStatus> } = {},
) =>
  overview(envs, agents, {
    now: extra.offlineAt ?? NOW,
    offlineAt: extra.offlineAt,
    seen: extra.seen ?? trackStatus(new Map(), envs, NOW),
  });

test("an agent waiting on an approval is in the PM's group with how long it has waited, and its message", () => {
  const web = env("design-system", { owner: "Pia" });
  const o = look(
    [web],
    [
      agent("design-system", {
        state: "waiting_approval",
        startedMin: 90,
        lastMin: 42,
        waitingMin: 42,
      }),
    ],
  );
  const [item] = o.groups.waiting;
  expect(o.groups.stuck).toEqual([]);
  expect(item?.state).toBe("Waiting on an approval, 42 minutes");
  expect(item?.tone).toBe("wait");
  expect(item?.message).toBe(
    "Pia, design-system has waited 42 minutes on an approval. Please pick it up.",
  );
  expect(o.attention).toBe(1);
});

test("a question reads as an answer, and without waitingSince the last event is when the wait began", () => {
  const kru = env("kru", { owner: "Kai" });
  const o = look(
    [kru],
    [agent("kru", { state: "waiting_answer", startedMin: 30, lastMin: 13 })],
  );
  expect(o.groups.waiting[0]?.state).toBe("Waiting on an answer, 13 minutes");
  expect(o.groups.waiting[0]?.message).toBe(
    "Kai, kru has waited 13 minutes on an answer. Please pick it up.",
  );
});

test("without a PM the message drops the name", () => {
  const o = look(
    [env("bg-app")],
    [agent("bg-app", { startedMin: 80, lastMin: 51 })],
  );
  expect(o.groups.stuck[0]?.state).toBe("No progress for 51 minutes");
  expect(o.groups.stuck[0]?.message).toBe(
    "The bg-app environment has made no progress for 51 minutes. Please take a look.",
  );
  // a blank owner is the same as none
  const blank = look(
    [env("bg-app", { owner: "  " })],
    [agent("bg-app", { startedMin: 80, lastMin: 51 })],
  );
  expect(blank.groups.stuck[0]?.owner).toBeNull();
});

test("a running run with no event for 20 minutes is stuck; one minute short of that is working", () => {
  const edge = look(
    [env("a")],
    [agent("a", { startedMin: 60, lastMin: STALL_MS / MIN })],
  );
  expect(edge.groups.stuck.map((i) => i.env.name)).toEqual(["a"]);
  expect(edge.groups.stuck[0]?.state).toBe("No progress for 20 minutes");
  const under = look(
    [env("a")],
    [agent("a", { startedMin: 60, lastMin: STALL_MS / MIN - 1 })],
  );
  expect(under.groups.stuck).toEqual([]);
  expect(under.groups.working[0]?.state).toBe("Running for 1 hour");
});

test("a run that failed in the last four hours is stuck, with the time it failed; an older one is idle", () => {
  const rina = env("pru-unit", { owner: "Rina" });
  const failedAt = 47;
  const o = look(
    [rina],
    [
      agent("pru-unit", {
        state: "failed",
        startedMin: 70,
        endedMin: failedAt,
      }),
    ],
  );
  const at = clock(NOW - failedAt * MIN);
  expect(o.groups.stuck[0]?.state).toBe(`Failed at ${at}`);
  expect(o.groups.stuck[0]?.message).toBe(
    `Rina, pru-unit failed at ${at}. Please take a look.`,
  );
  const old = look(
    [rina],
    [
      agent("pru-unit", {
        state: "failed",
        startedMin: 400,
        endedMin: WINDOW_MS / MIN + 1,
      }),
    ],
  );
  expect(old.groups.stuck).toEqual([]);
  expect(old.idle.map((e) => e.name)).toEqual(["pru-unit"]);
});

test("an environment provisioning for 15 minutes is a problem; one minute short of that is working", () => {
  const seenAt = (minutes: number) =>
    trackStatus(
      new Map(),
      [
        env("offeria", {
          status: "provisioning",
          createdAt: ago(minutes * MIN),
        }),
      ],
      NOW,
    );
  const e = (minutes: number) =>
    env("offeria", { status: "provisioning", createdAt: ago(minutes * MIN) });
  const over = look([e(PROVISION_MS / MIN)], [], {
    seen: seenAt(PROVISION_MS / MIN),
  });
  expect(over.groups.problems[0]?.state).toBe("Provisioning for 15 minutes");
  expect(over.groups.problems[0]?.message).toBe(
    "The offeria environment has been provisioning for 15 minutes. Please take a look.",
  );
  const under = look([e(14)], [], { seen: seenAt(14) });
  expect(under.groups.problems).toEqual([]);
  expect(under.groups.working[0]?.state).toBe("Provisioning for 14 minutes");
});

test("a failed provisioning is a problem; the time is the page's own sighting, and absent when the page never saw it change", () => {
  const failed = env("raincheck-ph", { status: "failed" });
  // first sighting: the API carries no time for it
  const first = look([failed], []);
  expect(first.groups.problems[0]?.state).toBe("Provisioning failed");
  expect(first.groups.problems[0]?.message).toBe(
    "The raincheck-ph environment could not start its sprite. Please take a look.",
  );
  const before = new Map([
    [
      "env_raincheck-ph",
      { status: "provisioning" as const, at: NOW - 5 * MIN },
    ],
  ]);
  const changed = trackStatus(before, [failed], NOW - MIN);
  expect(changed.get("env_raincheck-ph")?.at).toBe(NOW - MIN);
  const kept = trackStatus(changed, [failed], NOW);
  expect(kept.get("env_raincheck-ph")?.at).toBe(NOW - MIN);
});

test("a running run is working with how long it has run; idle environments are one list of names", () => {
  const o = look(
    [env("sky-dogfood4", { owner: "Skye" }), env("trail"), env("doop")],
    [agent("sky-dogfood4", { startedMin: 33, lastMin: 2 })],
  );
  expect(o.groups.working[0]?.state).toBe("Running for 33 minutes");
  expect(o.groups.working[0]?.message).toBeNull();
  expect(o.idle.map((e) => e.name)).toEqual(["trail", "doop"]);
  expect(o.attention).toBe(0);
  expect(o.finding).toBe("Nothing needs attention.");
});

test("an environment in two states takes the one that needs the PM most; groups keep their order and the figures add up", () => {
  const o = look(
    [env("a", { owner: "Ana" }), env("b"), env("c"), env("d"), env("e")],
    [
      agent("a", {
        state: "waiting_approval",
        startedMin: 90,
        lastMin: 42,
        waitingMin: 42,
      }),
      { ...agent("a", { startedMin: 60, lastMin: 50 }), id: "agt_a2" },
      agent("b", { state: "failed", startedMin: 60, endedMin: 30 }),
      agent("c", { startedMin: 60, lastMin: 3 }),
    ],
  );
  expect(o.groups.waiting.map((i) => i.env.name)).toEqual(["a"]);
  expect(o.groups.stuck.map((i) => i.env.name)).toEqual(["b"]);
  expect(o.groups.working.map((i) => i.env.name)).toEqual(["c"]);
  expect(o.idle.map((e) => e.name)).toEqual(["d", "e"]);
  expect([o.attention, o.working, o.idle.length, o.total]).toEqual([
    2, 1, 2, 5,
  ]);
});

test("the finding names how many need attention and who has waited longest", () => {
  const envs = ["a", "b", "c", "d", "e", "f"].map((n) => env(n));
  const agents = [
    agent("a", { state: "waiting_approval", startedMin: 90, lastMin: 42 }),
    agent("b", { state: "waiting_answer", startedMin: 30, lastMin: 13 }),
    agent("c", { state: "failed", startedMin: 70, endedMin: 47 }),
    agent("d", { startedMin: 80, lastMin: 51 }),
  ];
  const o = look(envs, agents);
  expect(o.finding).toBe(
    "Four environments need attention. Two are waiting on a PM, the longer for 42 minutes.",
  );
  expect(look([env("a")], [agents[0] as AgentRow]).finding).toBe(
    "One environment needs attention. One is waiting on a PM, for 42 minutes.",
  );
});

test("offline, every duration reads since a time, in the message too, and the finding goes to the past", () => {
  const web = env("design-system", { owner: "Pia" });
  const o = look(
    [web, env("bg-app")],
    [
      agent("design-system", {
        state: "waiting_approval",
        startedMin: 90,
        lastMin: 42,
        waitingMin: 42,
      }),
      agent("bg-app", { startedMin: 80, lastMin: 51 }),
    ],
    { offlineAt: NOW },
  );
  const since = clock(NOW - 42 * MIN);
  expect(o.groups.waiting[0]?.state).toBe(
    `Waiting on an approval since ${since}`,
  );
  expect(o.groups.waiting[0]?.message).toBe(
    `Pia, design-system has been waiting on an approval since ${since}. Please pick it up.`,
  );
  expect(o.groups.stuck[0]?.state).toBe(
    `No progress since ${clock(NOW - 51 * MIN)}`,
  );
  expect(o.finding).toBe(
    "Two environments needed attention at the last update. One was waiting on a PM.",
  );
});

test("a lane draws running, then waiting; a stall as a dashed line after the last event; and clips to four hours", () => {
  const o = look(
    [env("a"), env("b"), env("c")],
    [
      agent("a", {
        state: "waiting_approval",
        startedMin: 90,
        lastMin: 42,
        waitingMin: 42,
      }),
      agent("b", { startedMin: 60, lastMin: 51 }),
      agent("c", { state: "finished", startedMin: 500, endedMin: 200 }),
    ],
  );
  const marks = (name: string) =>
    [...o.groups.waiting, ...o.groups.stuck, ...o.groups.working, ...[]]
      .find((i) => i.env.name === name)
      ?.segments.map((s) => s.mark);
  expect(marks("a")).toEqual(["running", "waiting"]);
  expect(marks("b")).toEqual(["running", "stalled"]);
  // a run that ended before the window never shows
  const c = look(
    [env("c")],
    [agent("c", { state: "finished", startedMin: 500, endedMin: 300 })],
  );
  expect(c.idle.map((e) => e.name)).toEqual(["c"]);
  const first = o.groups.waiting[0]?.segments[0];
  expect(first && NOW - first.from).toBeLessThanOrEqual(WINDOW_MS);
});

const event = (type: string, over: Partial<StreamEvent> = {}): StreamEvent => ({
  id: "1",
  agentId: "agt_a",
  environmentId: "env_a",
  runId: "run_a",
  ts: ago(0),
  type,
  payload: {},
  ...over,
});

test("a stream event moves the run: a request makes it wait, an end finishes it, and any event is progress", () => {
  const rows = [agent("a", { startedMin: 60, lastMin: 30 })];
  const waiting = applyEvent(
    rows,
    event("run.waiting", { payload: { request: { kind: "approval" } } }),
  );
  expect(waiting.rows[0]?.run?.state).toBe("waiting_approval");
  expect(waiting.rows[0]?.run?.waitingSince).toBe(ago(0));
  const back = applyEvent(waiting.rows, event("run.resumed"));
  expect(back.rows[0]?.run?.state).toBe("running");
  expect(back.rows[0]?.run?.waitingSince).toBeUndefined();
  const message = applyEvent(rows, event("message"));
  expect(message.rows[0]?.run?.lastEventAt).toBe(ago(0));
  const failed = applyEvent(rows, event("run.failed"));
  expect(failed.rows[0]?.run?.state).toBe("failed");
  expect(failed.rows[0]?.run?.endedAt).toBe(ago(0));
});

test("an event for an agent the page hasn't listed asks for a re-read, and an older run's event changes nothing", () => {
  const rows = [agent("a", { startedMin: 60 })];
  expect(applyEvent(rows, event("message", { agentId: "agt_zz" }))).toEqual({
    rows,
    refetch: true,
  });
  const stale = applyEvent(
    rows,
    event("message", { runId: "run_old", ts: ago(120 * MIN) }),
  );
  expect(stale).toEqual({ rows, refetch: false });
});

test("a list read keeps when a run began waiting, while it is still the same wait", () => {
  const prev = [
    agent("a", { state: "waiting_approval", startedMin: 60, waitingMin: 40 }),
  ];
  const next = [
    agent("a", { state: "waiting_approval", startedMin: 60, lastMin: 1 }),
  ];
  expect(mergeList(prev, next)[0]?.run?.waitingSince).toBe(ago(40 * MIN));
  const resumed = [agent("a", { startedMin: 60 })];
  expect(mergeList(prev, resumed)[0]?.run?.waitingSince).toBeUndefined();
});
