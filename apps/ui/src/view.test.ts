// @vitest-environment happy-dom
import { expect, test } from "vitest";
import type { Credential } from "./api.js";
import {
  type AgentRow,
  BADGE_LABEL,
  type Badge,
  type StreamEvent,
} from "./model.js";
import {
  attentionStrip,
  badge,
  limitedOutput,
  OUTPUT_MAX,
  overview,
  RunFeed,
  runHeader,
  subscriptionsPanel,
} from "./view.js";

const NOW = Date.parse("2026-12-06T12:00:00.000Z");

const agent = (
  id: string,
  run: Partial<NonNullable<AgentRow["run"]>> | null,
): AgentRow => ({
  id,
  envId: "env_1",
  envName: "web",
  branch: `claude/${id}`,
  remoteBranch: null,
  createdAt: "2026-12-06T08:00:00.000Z",
  archivedAt: null,
  run: run && {
    id: `run_${id}`,
    status: "running",
    state: "running",
    createdAt: "2026-12-06T11:48:00.000Z",
    lastEventAt: "2026-12-06T11:50:00.000Z",
    endedAt: null,
    openRequests: 0,
    ...run,
  },
});

test.each(Object.keys(BADGE_LABEL) as Badge[])(
  "the %s badge says its state and carries its colour class",
  (b) => {
    const el = badge(b);
    expect(el.textContent).toBe(BADGE_LABEL[b]);
    expect(el.className).toBe(`badge badge-${b}`);
  },
);

test.each([
  ["running", { state: "running" }, "running"],
  ["queued reads as running", { state: "queued", status: "queued" }, "running"],
  [
    "waiting on approval",
    { state: "waiting_approval", status: "waiting" },
    "waiting on approval",
  ],
  [
    "waiting on answer",
    { state: "waiting_answer", status: "waiting" },
    "waiting on answer",
  ],
  [
    "finished",
    {
      state: "finished",
      status: "finished",
      endedAt: "2026-12-06T11:55:00.000Z",
    },
    "finished",
  ],
  [
    "failed",
    { state: "failed", status: "failed", endedAt: "2026-12-06T11:55:00.000Z" },
    "failed",
  ],
  ["no run is idle", null, "idle"],
] as const)(
  "an agent row shows %s with its branch, start time and age",
  (_name, run, label) => {
    const html = overview({
      envs: [
        {
          id: "env_1",
          name: "web",
          repo: "o/r",
          status: "ready",
          runtime: null,
          claudeCredential: "work",
          health: null,
        },
      ],
      rows: [agent("agt_x", run as never)],
      visible: [agent("agt_x", run as never)],
      now: NOW,
      changes: new Map([["run_agt_x", "https://github.com/o/r/compare/a...b"]]),
    });
    const line = html.querySelector(".agent");
    expect(line?.querySelector(".badge")?.textContent).toBe(label);
    expect(line?.textContent).toContain("claude/agt_x");
    if (run) {
      expect(line?.textContent).toContain("12 min ago");
      expect(
        line
          ?.querySelector("a[href^='https://github.com']")
          ?.getAttribute("rel"),
      ).toContain("noopener");
    } else {
      expect(line?.textContent).toContain("no runs yet");
    }
    // the environment row: name, repo, status, runtime, credential, and the count by state
    expect(html.textContent).toContain("o/r");
    expect(html.textContent).toContain("ready");
    expect(html.textContent).toContain("work");
    expect(html.querySelector(".count")?.textContent).toBe(`1 ${label}`);
  },
);

test("a waiting approval shows environment, agent, tool, summary, how long, and the command to copy, with no buttons", () => {
  const long = `${"x".repeat(300)}TAIL-OF-THE-SUMMARY`;
  const strip = attentionStrip(
    [
      agent("agt_w", {
        state: "waiting_approval",
        status: "waiting",
        waitingSince: "2026-12-06T11:30:00.000Z",
        pending: {
          kind: "approval",
          requestId: "req_9",
          toolName: "Bash",
          toolSummary: long,
        },
      }),
      agent("agt_r", {}),
    ],
    NOW,
  );
  expect(strip.querySelectorAll(".attention-item")).toHaveLength(1);
  const text = strip.textContent ?? "";
  expect(text).toContain("web");
  expect(text).toContain("agt_w");
  expect(text).toContain("Bash");
  expect(text).toContain("waiting 30 min");
  expect(strip.querySelector(".command code")?.textContent).toBe(
    "sky approve agt_w req_9",
  );
  // the first 300 characters show; the rest is behind a disclosure
  const more = strip.querySelector("details.more");
  expect(more?.querySelector("summary")?.textContent).toBe(
    `${"x".repeat(300)}…`,
  );
  expect(more?.textContent).toContain("TAIL-OF-THE-SUMMARY");
  expect(strip.querySelectorAll("button")).toHaveLength(0);
});

test("a waiting question shows its prompt and the answer command", () => {
  const strip = attentionStrip(
    [
      agent("agt_q", {
        state: "waiting_answer",
        status: "waiting",
        pending: { kind: "question", requestId: "req_2", prompt: "Which db?" },
      }),
    ],
    NOW,
  );
  expect(strip.textContent).toContain("Which db?");
  expect(strip.querySelector(".command code")?.textContent).toBe(
    'sky answer agt_q req_2 -- "<your answer>"',
  );
});

test("nothing waiting says so", () => {
  expect(attentionStrip([agent("agt_r", {})], NOW).textContent).toContain(
    "Nothing is waiting",
  );
});

const ev = (
  id: number,
  type: string,
  payload: Record<string, unknown>,
): StreamEvent => ({
  id: `evt_${id}`,
  agentId: "agt_a",
  environmentId: "env_1",
  runId: "run_1",
  ts: "2026-12-06T11:00:00.000Z",
  type,
  payload,
});

test("the feed renders messages as text, a tool call as one collapsed line with its output on expand, truncated at 4,000 characters", () => {
  const feed = new RunFeed();
  feed.add(
    ev(1, "claude.Message", { text: "<img src=x onerror=alert(1)> hello" }),
  );
  feed.add(
    ev(2, "claude.PreToolUse", {
      toolName: "Bash",
      toolUseId: "t1",
      input: JSON.stringify({ command: "ls -la" }),
    }),
  );
  feed.add(
    ev(3, "claude.PostToolUse", {
      toolName: "Bash",
      toolUseId: "t1",
      input: "{}",
      output: "o".repeat(OUTPUT_MAX + 50),
    }),
  );
  expect(feed.el.querySelector("img")).toBeNull();
  expect(feed.el.querySelector(".msg")?.textContent).toBe(
    "<img src=x onerror=alert(1)> hello",
  );
  const tools = feed.el.querySelectorAll("details.tool");
  expect(tools).toHaveLength(1);
  expect((tools[0] as HTMLDetailsElement).open).toBe(false);
  expect(tools[0]?.querySelector("summary")?.textContent).toBe("Bash ls -la");
  const out = tools[0]?.querySelector("pre")?.textContent ?? "";
  expect(out.startsWith("o".repeat(OUTPUT_MAX))).toBe(true);
  expect(out).toContain("50 more characters not shown");
  expect(limitedOutput("short")).toBe("short");
});

test("approvals, answers, warnings and failures are highlighted, and the summary shows when the run ends", () => {
  const feed = new RunFeed();
  feed.add(
    ev(1, "run.waiting", {
      request: {
        kind: "approval",
        requestId: "r1",
        toolName: "Bash",
        toolSummary: "rm x",
      },
    }),
  );
  feed.add(ev(2, "run.resumed", { requestId: "r1", decision: "approved" }));
  feed.add(ev(3, "runner.warning", { message: "sprite hold failed" }));
  feed.add(
    ev(4, "claude.PostToolUseFailure", {
      toolName: "Edit",
      toolUseId: "t9",
      input: "{}",
      error: "no such file",
    }),
  );
  expect(feed.ended).toBe(false);
  feed.add(ev(5, "run.finished", { summary: "All done", usage: {} }));
  expect(feed.el.querySelector(".note-wait")?.textContent).toContain(
    "Waiting for approval: Bash rm x",
  );
  expect(feed.el.querySelector(".note-ok")?.textContent).toContain("approved");
  expect(feed.el.querySelector(".note-warn")?.textContent).toContain(
    "sprite hold failed",
  );
  expect(feed.el.querySelector(".tool.failed")?.textContent).toContain(
    "no such file",
  );
  expect(feed.el.querySelector(".summary")?.textContent).toContain("All done");
  expect(feed.ended).toBe(true);
});

test("a repeated event is shown once, and a pull request link in a tool's output is picked up", () => {
  const feed = new RunFeed();
  const msg = ev(1, "claude.Message", { text: "once" });
  feed.add(msg);
  feed.add(msg);
  expect(feed.el.querySelectorAll(".msg")).toHaveLength(1);
  feed.add(
    ev(2, "claude.PostToolUse", {
      toolName: "Bash",
      toolUseId: "t",
      input: "{}",
      output: "https://github.com/o/r/pull/12\n",
    }),
  );
  expect(feed.prUrl).toBe("https://github.com/o/r/pull/12");
});

test("subscriptions show 5-hour and 7-day bars, weight, limit and runs; API keys show out-of-credit", () => {
  const creds: Credential[] = [
    {
      name: "work",
      kind: "subscription",
      limitedUntil: "2026-12-06T15:00:00.000Z",
      outOfCredit: false,
      runsToday: 4,
      weight: 3,
      usage: {
        fiveHour: { utilization: 0.42, resetsAt: null },
        sevenDay: { utilization: 0.95, resetsAt: "2026-12-08T00:00:00.000Z" },
      },
    },
    {
      name: "api-key",
      kind: "api-key",
      limitedUntil: null,
      outOfCredit: true,
      runsToday: 1,
      weight: null,
      usage: null,
    },
  ];
  const panel = subscriptionsPanel(creds);
  const sub = panel.querySelector("[data-credential='work']");
  const fills = sub?.querySelectorAll<HTMLElement>(".fill");
  expect(fills?.[0]?.style.width).toBe("42%");
  expect(fills?.[1]?.style.width).toBe("95%");
  expect(fills?.[1]?.classList.contains("hot")).toBe(true);
  expect(sub?.textContent).toContain("weight 3");
  expect(sub?.textContent).toContain("4 runs today");
  expect(sub?.textContent).toContain("limited until");
  expect(
    panel.querySelector("[data-credential='api-key']")?.textContent,
  ).toContain("out of credit");
});

test("a run with no usage yet reads n/a for cost and turns, and with usage shows both", () => {
  const run = {
    id: "run_1",
    status: "running",
    summary: null,
    usage: null,
    error: null,
    claudeCredential: null,
    createdAt: "2026-12-06T11:00:00.000Z",
    compareUrl: null,
    rollup: null,
    pendingRequest: null,
  };
  const empty = runHeader(run, null).textContent ?? "";
  expect(empty).toContain("costn/a");
  expect(empty).toContain("turnsn/a");
  const full = runHeader(
    {
      ...run,
      usage: {
        costUsd: 0.5,
        turns: 4,
        durationMs: 60_000,
        inputTokens: 1,
        outputTokens: 1,
      },
    },
    null,
  ).textContent;
  expect(full).toContain("cost$0.50");
  expect(full).toContain("turns4");
});

test("an attention link encodes the agent and run ids into the hash once", () => {
  const strip = attentionStrip(
    [
      agent("agt/a b", {
        id: "run/1",
        state: "waiting_approval",
        status: "waiting",
        waitingSince: "2026-12-06T11:30:00.000Z",
        pending: {
          kind: "approval",
          requestId: "req_9",
          toolName: "Bash",
          toolSummary: "ls",
        },
      }),
    ],
    NOW,
  );
  expect(strip.querySelector("a")?.getAttribute("href")).toBe(
    "#/agent/agt%2Fa%20b/run%2F1",
  );
});
