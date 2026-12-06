import { expect, test } from "vitest";
import {
  type AgentRow,
  ago,
  applyEvent,
  badgeOf,
  countByBadge,
  type Filters,
  matches,
  mergeList,
  newestFirst,
  type StreamEvent,
  span,
} from "./model.js";

const T0 = "2026-12-06T10:00:00.000Z";
const row = (
  id: string,
  run: Partial<NonNullable<AgentRow["run"]>> | null,
  extra: Partial<AgentRow> = {},
): AgentRow => ({
  id,
  envId: "env_1",
  envName: "web",
  branch: `claude/${id}`,
  remoteBranch: null,
  createdAt: T0,
  archivedAt: null,
  run: run && {
    id: `run_${id}`,
    status: "running",
    state: "running",
    createdAt: T0,
    lastEventAt: T0,
    endedAt: null,
    openRequests: 0,
    ...run,
  },
  ...extra,
});
const event = (
  agentId: string,
  type: string,
  payload: Record<string, unknown> = {},
  ts = "2026-12-06T10:05:00.000Z",
  runId = `run_${agentId}`,
): StreamEvent => ({
  id: "evt_1",
  agentId,
  environmentId: "env_1",
  runId,
  ts,
  type,
  payload,
});

test("an approval request turns a running row to waiting on approval and keeps the request", () => {
  const request = {
    kind: "approval",
    requestId: "req_1",
    toolName: "Bash",
    toolSummary: "rm -rf x",
  };
  const { rows, refetch } = applyEvent(
    [row("agt_a", {})],
    event("agt_a", "run.waiting", { request }),
  );
  expect(refetch).toBe(false);
  expect(badgeOf(rows[0] as AgentRow)).toBe("waiting_approval");
  expect(rows[0]?.run).toMatchObject({
    openRequests: 1,
    pending: request,
    waitingSince: "2026-12-06T10:05:00.000Z",
  });
});

test("a question request is waiting on an answer; deciding it returns the row to running and drops the request", () => {
  const request = { kind: "question", requestId: "req_2", prompt: "which?" };
  const waiting = applyEvent(
    [row("agt_a", {})],
    event("agt_a", "run.waiting", { request }),
  ).rows;
  expect(badgeOf(waiting[0] as AgentRow)).toBe("waiting_answer");
  const resumed = applyEvent(
    waiting,
    event("agt_a", "run.resumed", { requestId: "req_2", decision: "answered" }),
  ).rows[0];
  expect(badgeOf(resumed as AgentRow)).toBe("running");
  expect(resumed?.run?.pending).toBeUndefined();
  expect(resumed?.run?.openRequests).toBe(0);
});

test.each([
  ["run.finished", "finished"],
  ["run.failed", "failed"],
  ["run.stopped", "stopped"],
] as const)("%s ends the run with the event's time", (type, badge) => {
  const rows = applyEvent([row("agt_a", {})], event("agt_a", type)).rows;
  expect(badgeOf(rows[0] as AgentRow)).toBe(badge);
  expect(rows[0]?.run?.endedAt).toBe("2026-12-06T10:05:00.000Z");
});

test("any other event only moves the row's last activity, and leaves the input rows alone", () => {
  const before = [row("agt_a", {}), row("agt_b", {})];
  const { rows } = applyEvent(
    before,
    event("agt_a", "claude.Message", { text: "hi" }),
  );
  expect(rows[0]?.run?.lastEventAt).toBe("2026-12-06T10:05:00.000Z");
  expect(rows[1]).toBe(before[1]);
  expect(before[0]?.run?.lastEventAt).toBe(T0);
});

test("an agent the list doesn't hold asks for a refetch; a newer run replaces the row's run and does too", () => {
  expect(applyEvent([], event("agt_new", "run.started")).refetch).toBe(true);
  const next = applyEvent(
    [row("agt_a", { state: "finished", status: "finished", endedAt: T0 })],
    event("agt_a", "run.started", {}, "2026-12-06T11:00:00.000Z", "run_2"),
  );
  expect(next.refetch).toBe(true);
  expect(next.rows[0]?.run).toMatchObject({
    id: "run_2",
    state: "running",
    endedAt: null,
  });
});

test("an event of an older run than the listed one is ignored", () => {
  const before = [row("agt_a", { createdAt: "2026-12-06T10:00:00.000Z" })];
  const { rows, refetch } = applyEvent(
    before,
    event("agt_a", "run.failed", {}, "2026-12-06T09:00:00.000Z", "run_old"),
  );
  expect(rows).toBe(before);
  expect(refetch).toBe(false);
});

test("a list read keeps the open request the page already knows for a run still waiting on it", () => {
  const request = {
    kind: "approval" as const,
    requestId: "req_1",
    toolName: "Bash",
    toolSummary: "ls",
  };
  const known = row("agt_a", {
    state: "waiting_approval",
    status: "waiting",
    pending: request,
    waitingSince: T0,
  });
  const fresh = row("agt_a", {
    state: "waiting_approval",
    status: "waiting",
    openRequests: 1,
  });
  expect(mergeList([known], [fresh])[0]?.run).toMatchObject({
    pending: request,
    waitingSince: T0,
  });
  const moved = row("agt_a", { state: "running" });
  expect(mergeList([known], [moved])[0]?.run?.pending).toBeUndefined();
});

const NOW = Date.parse("2026-12-06T12:00:00.000Z");
const base: Filters = { env: "", state: "recent", text: "" };

test("the default filter hides what finished over 24 h ago and nothing else", () => {
  const old = row("agt_old", {
    state: "finished",
    status: "finished",
    endedAt: "2026-12-05T11:00:00.000Z",
  });
  const fresh = row("agt_fresh", {
    state: "finished",
    status: "finished",
    endedAt: "2026-12-06T11:00:00.000Z",
  });
  const failedOld = row("agt_failed", {
    state: "failed",
    status: "failed",
    endedAt: "2026-12-01T11:00:00.000Z",
  });
  const idle = row("agt_idle", null);
  expect(
    [old, fresh, failedOld, idle]
      .filter((r) => matches(r, base, NOW))
      .map((r) => r.id),
  ).toEqual(["agt_fresh", "agt_failed", "agt_idle"]);
  expect(matches(old, { ...base, state: "all" }, NOW)).toBe(true);
});

test("state, environment and text filters narrow the rows; text matches environment, id and branch", () => {
  const a = row(
    "agt_aaa",
    {},
    { envId: "env_1", envName: "Web", remoteBranch: "feature/login" },
  );
  const b = row(
    "agt_bbb",
    { state: "waiting_answer", status: "waiting" },
    { envId: "env_2", envName: "api" },
  );
  expect(matches(b, { ...base, state: "waiting" }, NOW)).toBe(true);
  expect(matches(a, { ...base, state: "waiting" }, NOW)).toBe(false);
  expect(matches(a, { ...base, env: "env_2" }, NOW)).toBe(false);
  expect(matches(a, { ...base, text: "LOGIN" }, NOW)).toBe(true);
  expect(matches(a, { ...base, text: "web" }, NOW)).toBe(true);
  expect(matches(a, { ...base, text: "agt_aa" }, NOW)).toBe(true);
  expect(matches(a, { ...base, text: "nope" }, NOW)).toBe(false);
});

test("agents sort newest run first and are counted by badge", () => {
  const rows = [
    row("agt_1", { createdAt: "2026-12-06T08:00:00.000Z" }),
    row("agt_2", {
      createdAt: "2026-12-06T09:00:00.000Z",
      state: "failed",
      status: "failed",
    }),
    row("agt_3", null, { createdAt: "2026-12-01T00:00:00.000Z" }),
  ];
  expect(newestFirst(rows).map((r) => r.id)).toEqual([
    "agt_2",
    "agt_1",
    "agt_3",
  ]);
  expect(countByBadge(rows)).toEqual({ running: 1, failed: 1, idle: 1 });
});

test("ages and spans read in plain words", () => {
  expect(ago("2026-12-06T11:48:00.000Z", NOW)).toBe("12 min ago");
  expect(ago("2026-12-06T11:59:50.000Z", NOW)).toBe("just now");
  expect(ago("2026-12-06T07:00:00.000Z", NOW)).toBe("5 h ago");
  expect(ago("2026-12-01T12:00:00.000Z", NOW)).toBe("5 d ago");
  expect(span(65 * 60_000)).toBe("1 h 5 min");
  expect(span(20_000)).toBe("20 s");
});
