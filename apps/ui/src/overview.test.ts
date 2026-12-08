import { expect, test } from "vitest";
import type { AgentRow, EnvironmentRow, LaneEnv, LaneRun } from "./model.js";
import {
  numberWord,
  overview,
  PROVISION_MS,
  STALL_MS,
  WINDOW_MS,
} from "./overview.js";
import { clock } from "./time.js";

const NOW = new Date(2026, 11, 6, 10, 44, 12).getTime();
const MIN = 60_000;
const ago = (min: number) => new Date(NOW - min * MIN).toISOString();

const env = (
  name: string,
  over: Partial<EnvironmentRow> = {},
): EnvironmentRow => ({
  id: `env_${name}`,
  name,
  status: "ready",
  owner: null,
  createdAt: ago(48 * 60),
  ...over,
});

type RunOver = {
  state?: NonNullable<AgentRow["run"]>["state"];
  startedMin: number;
  lastMin?: number;
  endedMin?: number;
  waitingMin?: number;
  errorCode?: string;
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
      createdAt: ago(o.startedMin),
      lastEventAt: ago(o.lastMin ?? 1),
      endedAt: o.endedMin === undefined ? null : ago(o.endedMin),
      ...(o.errorCode === undefined ? {} : { errorCode: o.errorCode }),
      ...(o.waitingMin === undefined
        ? {}
        : { waitingSince: ago(o.waitingMin) }),
    },
  };
};

const pastRun = (
  envName: string,
  fromMin: number,
  toMin: number,
  outcome: LaneRun["outcome"] = "finished",
): LaneRun => ({
  runId: `run_${envName}_${fromMin}`,
  agentId: `agt_${envName}`,
  startedAt: ago(fromMin),
  endedAt: ago(toMin),
  outcome,
  errorCode: null,
  waitingSince: null,
});

const look = (
  envs: EnvironmentRow[],
  agents: AgentRow[],
  history: LaneEnv[] = [],
  offline = false,
) =>
  overview(envs, agents, history, {
    now: NOW,
    offlineAt: offline ? NOW : undefined,
  });

const marks = (item?: { segments: { mark: string }[] }) =>
  item?.segments.map((s) => s.mark);

test("an agent waiting on an approval is blocked, with how long it has waited and the message for its PM", () => {
  const o = look(
    [env("design-system", { owner: "Pia" })],
    [
      agent("design-system", {
        state: "waiting_approval",
        startedMin: 90,
        lastMin: 42,
        waitingMin: 42,
      }),
    ],
  );
  const [item] = o.blocked;
  expect(item).toMatchObject({
    state: "Waiting on approval",
    forText: "42 min",
    icon: "clock",
    tone: "wait",
    blocked: true,
    message:
      "Pia, design-system has waited 42 minutes on an approval. Please pick it up.",
  });
  expect(o.running).toEqual([]);
});

test("a question reads as an answer; without waitingSince the last event is when the wait began", () => {
  const o = look(
    [env("kru", { owner: "Kai" })],
    [agent("kru", { state: "waiting_answer", startedMin: 30, lastMin: 13 })],
  );
  expect(o.blocked[0]).toMatchObject({
    state: "Waiting on answer",
    forText: "13 min",
    message: "Kai, kru has waited 13 minutes on an answer. Please pick it up.",
  });
});

test("without a PM the message drops the name, and a blank owner counts as none", () => {
  const stalled = [agent("bg-app", { startedMin: 80, lastMin: 51 })];
  const none = look([env("bg-app")], stalled);
  expect(none.blocked[0]?.state).toBe("No progress");
  expect(none.blocked[0]?.forText).toBe("51 min");
  expect(none.blocked[0]?.message).toBe(
    "The bg-app environment has made no progress for 51 minutes. Please take a look.",
  );
  expect(
    look([env("bg-app", { owner: "  " })], stalled).blocked[0]?.owner,
  ).toBeNull();
});

test("a running run with no event for 20 minutes is blocked; one minute short of that is running", () => {
  const edge = look(
    [env("a")],
    [agent("a", { startedMin: 60, lastMin: STALL_MS / MIN })],
  );
  expect(edge.blocked.map((i) => i.env.name)).toEqual(["a"]);
  const under = look(
    [env("a")],
    [agent("a", { startedMin: 60, lastMin: STALL_MS / MIN - 1 })],
  );
  expect(under.blocked).toEqual([]);
  expect(under.running[0]).toMatchObject({
    state: "Running",
    forText: "1 h",
    blocked: false,
    message: null,
  });
});

test("a run that failed in the last four hours is blocked, with the reason in plain words; an older one is idle", () => {
  const rina = env("pru-unit", { owner: "Rina" });
  const o = look(
    [rina],
    [
      agent("pru-unit", {
        state: "failed",
        startedMin: 70,
        endedMin: 27,
        errorCode: "runner_killed",
      }),
    ],
  );
  const at = clock(NOW - 27 * MIN);
  expect(o.blocked[0]).toMatchObject({
    state: "Failed",
    detail: "Ran out of memory",
    forText: "27 min",
    icon: "circle-x",
    tone: "fail",
    message: `Rina, pru-unit failed at ${at} because it ran out of memory. Please take a look.`,
  });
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
  expect(old.blocked).toEqual([]);
  expect(old.idle.map((e) => e.name)).toEqual(["pru-unit"]);
});

test.each([
  ["runner_lost", "Runner lost", "its runner was lost"],
  ["launch_timeout", "Did not start in time", "it did not start in time"],
  [
    "waiting_timeout",
    "Waited too long for an answer",
    "it waited too long for an answer",
  ],
])(
  "a failure with code %s says why and never shows the code",
  (errorCode, detail, because) => {
    const o = look(
      [env("a")],
      [
        agent("a", {
          state: "failed",
          startedMin: 70,
          endedMin: 47,
          errorCode,
        }),
      ],
    );
    expect(o.blocked[0]?.detail).toBe(detail);
    expect(o.blocked[0]?.message).toContain(`because ${because}.`);
    expect(JSON.stringify(o.blocked[0]?.message)).not.toContain(errorCode);
  },
);

test("an unknown failure code, or none, gives no reason", () => {
  for (const errorCode of ["brand_new_failure", undefined]) {
    const o = look(
      [env("a")],
      [
        agent("a", {
          state: "failed",
          startedMin: 70,
          endedMin: 47,
          ...(errorCode ? { errorCode } : {}),
        }),
      ],
    );
    expect(o.blocked[0]?.detail).toBeNull();
    expect(o.blocked[0]?.message).toBe(
      `The a environment failed at ${clock(NOW - 47 * MIN)}. Please take a look.`,
    );
  }
});

test("an environment provisioning for 30 minutes is blocked; one minute short of that is running", () => {
  const e = (min: number) =>
    env("offeria", { status: "provisioning", statusChangedAt: ago(min) });
  const over = look([e(PROVISION_MS / MIN)], []);
  expect(over.blocked[0]).toMatchObject({
    state: "Provisioning",
    forText: "30 min",
    icon: "hourglass",
    message:
      "The offeria environment has been provisioning for 30 minutes. Please take a look.",
  });
  const under = look([e(PROVISION_MS / MIN - 1)], []);
  expect(under.blocked).toEqual([]);
  expect(under.running[0]).toMatchObject({
    state: "Provisioning",
    forText: "29 min",
  });
});

test("a failed provisioning is blocked, with the time the status changed: in the message and as a failed mark", () => {
  const failed = env("raincheck-ph", {
    status: "failed",
    createdAt: ago(40 * 24 * 60),
    statusChangedAt: ago(18),
  });
  const o = look([failed], []);
  const at = clock(NOW - 18 * MIN);
  expect(o.blocked[0]).toMatchObject({
    state: "Provisioning failed",
    forText: "18 min",
    message: `The raincheck-ph environment could not start its sprite at ${at}. Please take a look.`,
  });
  expect(marks(o.blocked[0])).toEqual(["failed"]);
});

test("blocked rows come first and in order: waiting, failed, no progress, provisioning; then running; idle is a list of names", () => {
  const names = ["w", "f", "s", "p", "r", "i1", "i2"];
  const o = look(
    names.map((n) =>
      env(
        n,
        n === "p" ? { status: "provisioning", statusChangedAt: ago(38) } : {},
      ),
    ),
    [
      agent("r", { startedMin: 33, lastMin: 2 }),
      agent("s", { startedMin: 80, lastMin: 51 }),
      agent("f", { state: "failed", startedMin: 60, endedMin: 30 }),
      agent("w", {
        state: "waiting_approval",
        startedMin: 90,
        lastMin: 42,
        waitingMin: 42,
      }),
    ],
  );
  expect(o.blocked.map((i) => i.env.name)).toEqual(["w", "f", "s", "p"]);
  expect(o.running.map((i) => i.env.name)).toEqual(["r"]);
  expect(o.idle.map((e) => e.name)).toEqual(["i1", "i2"]);
  expect(o.total).toBe(7);
});

test("an environment in two states takes the one that needs a person most", () => {
  const o = look(
    [env("a", { owner: "Ana" })],
    [
      agent("a", {
        state: "waiting_approval",
        startedMin: 90,
        lastMin: 42,
        waitingMin: 42,
      }),
      { ...agent("a", { startedMin: 60, lastMin: 50 }), id: "agt_a2" },
    ],
  );
  expect(o.blocked.map((i) => i.kind)).toEqual(["waiting"]);
});

test("the finding counts the blocked among all, and says when nothing is", () => {
  const envs = ["a", "b", "c", "d"].map((n) => env(n));
  const agents = [
    agent("a", { state: "waiting_approval", startedMin: 90, lastMin: 42 }),
    agent("b", { state: "failed", startedMin: 70, endedMin: 27 }),
  ];
  expect(look(envs, agents).finding).toBe(
    "Two of 4 environments are blocked or not running",
  );
  expect(look(envs, agents.slice(0, 1)).finding).toBe(
    "One of 4 environments is blocked or not running",
  );
  expect(look(envs, []).finding).toBe("Nothing needs attention");
  expect(numberWord(5)).toBe("Five");
  expect(numberWord(20)).toBe("20");
});

test("offline, every duration reads since a time, in the message too, and the finding goes to the past", () => {
  const o = look(
    [env("design-system", { owner: "Pia" }), env("bg-app")],
    [
      agent("design-system", {
        state: "waiting_approval",
        startedMin: 90,
        lastMin: 42,
        waitingMin: 42,
      }),
      agent("bg-app", { startedMin: 80, lastMin: 51 }),
    ],
    [],
    true,
  );
  const since = clock(NOW - 42 * MIN);
  expect(o.blocked[0]?.forText).toBe(`since ${since}`);
  expect(o.blocked[0]?.message).toBe(
    `Pia, design-system has been waiting on an approval since ${since}. Please pick it up.`,
  );
  expect(o.blocked[1]?.forText).toBe(`since ${clock(NOW - 51 * MIN)}`);
  expect(o.finding).toBe(
    "Two of 2 environments were blocked or not running at the last update",
  );
});

test("a lane draws past runs hollow, the current run solid and a wait in amber after it", () => {
  const history: LaneEnv[] = [
    {
      environmentId: "env_a",
      runs: [pastRun("a", 220, 180), pastRun("a", 100, 0, "waiting")].map(
        (r) => r,
      ),
    },
  ];
  const o = look(
    [env("a")],
    [
      agent("a", {
        state: "waiting_approval",
        startedMin: 100,
        lastMin: 42,
        waitingMin: 42,
      }),
    ],
    // the second history run is the agent's current run, which the agent list already draws
    [
      {
        ...history[0],
        runs: [
          pastRun("a", 220, 180),
          { ...pastRun("a", 100, 0, "waiting"), runId: "run_a", endedAt: null },
        ],
      } as LaneEnv,
    ],
  );
  const segs = o.blocked[0]?.segments ?? [];
  expect(segs.map((s) => s.mark)).toEqual(["past", "running", "waiting"]);
  expect(segs[1]).toMatchObject({ from: NOW - 100 * MIN, to: NOW - 42 * MIN });
  expect(segs[2]).toMatchObject({ from: NOW - 42 * MIN, to: NOW });
});

test("a failed run is drawn with a failure's end, and a past failed run too", () => {
  const o = look(
    [env("a")],
    [
      agent("a", {
        state: "failed",
        startedMin: 80,
        endedMin: 27,
        errorCode: "runner_killed",
      }),
    ],
    [{ environmentId: "env_a", runs: [pastRun("a", 200, 150, "failed")] }],
  );
  expect(marks(o.blocked[0])).toEqual(["past", "failed", "running", "failed"]);
});

test("a stall is a line after the last event, and a run is clipped to the four hours", () => {
  const stalled = look(
    [env("a")],
    [agent("a", { startedMin: 60, lastMin: 51 })],
  );
  expect(marks(stalled.blocked[0])).toEqual(["running", "stalled"]);
  const clipped = look(
    [env("b")],
    [agent("b", { startedMin: 500, lastMin: 1 })],
  );
  expect(clipped.running[0]?.segments[0]?.from).toBe(NOW - WINDOW_MS);
  // a past run that ended before the window never shows
  const gone = look(
    [env("c")],
    [agent("c", { startedMin: 10, lastMin: 1 })],
    [{ environmentId: "env_c", runs: [pastRun("c", 400, 300)] }],
  );
  expect(marks(gone.running[0])).toEqual(["running"]);
});

test("provisioning draws as its own mark, and without history the lane draws the latest run alone", () => {
  const prov = look(
    [env("p", { status: "provisioning", statusChangedAt: ago(38) })],
    [],
  );
  expect(marks(prov.blocked[0])).toEqual(["provisioning"]);
  const alone = look(
    [env("a")],
    [agent("a", { startedMin: 33, lastMin: 2 })],
    [],
  );
  expect(marks(alone.running[0])).toEqual(["running"]);
});
