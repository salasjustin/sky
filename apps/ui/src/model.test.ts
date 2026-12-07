import { expect, test } from "vitest";
import {
  type AgentRow,
  applyEvent,
  errorCodeOf,
  failureReason,
  mergeList,
  type StreamEvent,
} from "./model.js";

const NOW = new Date(2026, 11, 6, 10, 44, 12).getTime();
const MIN = 60_000;
const ago = (ms: number) => new Date(NOW - ms).toISOString();

type RunOver = {
  state?: NonNullable<AgentRow["run"]>["state"];
  startedMin: number;
  lastMin?: number;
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
      endedAt: null,
      ...(o.waitingMin === undefined
        ? {}
        : { waitingSince: ago(o.waitingMin * MIN) }),
    },
  };
};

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

test("a run's error text reads as its code", () => {
  expect(errorCodeOf("runner_lost: its runner is gone from sprite x")).toBe(
    "runner_lost",
  );
  expect(errorCodeOf("launch_timeout")).toBe("launch_timeout");
  expect(errorCodeOf("HTTP 500 at https://example.com")).toBeNull();
  expect(errorCodeOf(undefined)).toBeNull();
});

test("a failed event carries the code onto the run", () => {
  const rows = [agent("a", { startedMin: 60, lastMin: 30 })];
  const failed = applyEvent(
    rows,
    event("run.failed", {
      payload: { error: "runner_killed: the sprite killed it" },
    }),
  );
  expect(failed.rows[0]?.run?.errorCode).toBe("runner_killed");
});

test("a code the page doesn't know has no reason, and inherited keys are not codes", () => {
  expect(failureReason("brand_new_failure")).toBeUndefined();
  expect(failureReason("constructor")).toBeUndefined();
  expect(failureReason(null)).toBeUndefined();
  expect(failureReason("runner_killed")?.detail).toBe("Ran out of memory");
});
