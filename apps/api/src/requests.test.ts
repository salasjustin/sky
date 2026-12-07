import { SpritesClient } from "@fly/sprites";
import {
  agents,
  type Db,
  environments,
  migrate,
  openDb,
  runRequests,
  runs,
} from "@sky/db";
import {
  type AgentId,
  type EnvironmentId,
  type RunId,
  TOOL_INPUT_MAX,
  TOOL_INPUT_POST_MAX,
  truncationMarker,
} from "@sky/shared";
import { HttpResponse, http } from "msw";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { server } from "../../../test/msw.js";
import { mintAgentToken } from "./agent-token.js";
import { createApp } from "./app.js";
import { createDispatcher, type Dispatcher } from "./deliveries.js";
import { mintId } from "./ids.js";
import { runnerPattern, wakeFileOf } from "./launch.js";
import { failAbandonedWaits, failRun, failStaleRuns } from "./runs.js";
import {
  type ExecOutcome,
  type SpritesWire,
  spritesToken,
  stubSprites,
  testConfig,
} from "./testing/sprites.js";

const config = testConfig();
const subscriberUrl = "https://hooks.example.com/sky";
let db: Db;
let app: ReturnType<typeof createApp>;
let dispatcher: Dispatcher;
let wire: SpritesWire;
let logged: string[];

beforeEach(() => {
  logged = [];
  db = openDb(":memory:");
  migrate(db);
  // ahead of the real time ingestion stamps next_attempt_at with, so a fresh delivery is due
  const clock = new Date(Date.now() + 60_000);
  dispatcher = createDispatcher({
    db,
    signingKey: config.webhookSigningKey,
    secretEncryptionKey: config.secretEncryptionKey,
    log: () => {},
    now: () => clock,
  });
  wire = stubSprites();
  app = createApp({
    db,
    config,
    sprites: new SpritesClient(spritesToken),
    log: (line) => logged.push(line),
    nudgeDeliveries: dispatcher.nudge,
    longPollMs: 200,
  });
});
afterEach(async () => {
  vi.useRealTimers();
  await dispatcher.stop();
  if (db.$client.open) db.$client.close();
});

const auth = { Authorization: `Bearer ${config.apiKey}` };
const agentId = "agt_test" as AgentId;
const runId = "run_test" as RunId;
const token = mintAgentToken(config.apiKey, runId);

function runningRun() {
  const envId = "env_test" as EnvironmentId;
  db.insert(environments)
    .values({
      id: envId,
      name: "e",
      repo: "acme/kru",
      setup: "",
      status: "ready",
      spriteName: "sky-env_test",
      checkpointId: "v1",
    })
    .run();
  db.insert(agents)
    .values({
      id: agentId,
      envId,
      branch: `claude/${agentId}`,
      status: "running",
    })
    .run();
  db.insert(runs).values({ id: runId, agentId, status: "running" }).run();
}

const postEvent = (event: unknown) =>
  app.request("/internal/events", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify(event),
  });

const postWaiting = (id: RunId, request: unknown) =>
  app.request("/internal/events", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${mintAgentToken(config.apiKey, id)}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      runId: id,
      type: "run.waiting",
      payload: { request },
    }),
  });

const question = () => ({
  kind: "question" as const,
  requestId: mintId("req"),
  prompt: "which branch?",
});

async function subscribe(eventTypes: string[]) {
  const res = await app.request("/v1/webhooks", {
    method: "POST",
    headers: { ...auth, "Content-Type": "application/json" },
    body: JSON.stringify({ url: subscriberUrl, eventTypes }),
  });
  expect(res.status).toBe(201);
}

function subscriber() {
  const received: unknown[] = [];
  server.use(
    http.post(subscriberUrl, async ({ request }) => {
      received.push(await request.json());
      return new HttpResponse(null, { status: 200 });
    }),
  );
  return received;
}

const statuses = () => ({
  run: db.select({ s: runs.status }).from(runs).get()?.s,
  agent: db.select({ s: agents.status }).from(agents).get()?.s,
});

test("a run.waiting event moves the run and agent to waiting and reaches a subscriber", async () => {
  await subscribe(["run.waiting"]);
  const received = subscriber();
  runningRun();
  const request = question();
  const res = await postEvent({
    runId,
    type: "run.waiting",
    payload: { request },
  });
  expect(res.status).toBe(201);
  expect(statuses()).toEqual({ run: "waiting", agent: "waiting" });
  await expect.poll(() => received.length).toBe(1);
  expect(received[0]).toMatchObject({
    runId,
    type: "run.waiting",
    payload: { request },
  });
});

async function waitingOn<R extends { requestId: string }>(request: R) {
  runningRun();
  const res = await postEvent({
    runId,
    type: "run.waiting",
    payload: { request },
  });
  expect(res.status).toBe(201);
  return request;
}

const decide = (
  verb: "answers" | "approvals",
  body: unknown,
  id: string = agentId,
) =>
  app.request(`/v1/agents/${id}/${verb}`, {
    method: "POST",
    headers: { ...auth, "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });

const resumed = () =>
  (
    db.$client
      .prepare("select payload from events where type = 'run.resumed'")
      .all() as { payload: string }[]
  ).map((r) => JSON.parse(r.payload));

test("an answer moves the run back to running and records run.resumed, which reaches a subscriber", async () => {
  await subscribe(["run.resumed"]);
  const received = subscriber();
  const { requestId } = await waitingOn(question());
  const res = await decide("answers", { requestId, answer: "main" });
  expect(res.status).toBe(200);
  expect(await res.json()).toMatchObject({
    run: { id: runId, status: "running" },
  });
  expect(statuses()).toEqual({ run: "running", agent: "running" });
  expect(resumed()).toEqual([{ requestId, decision: "answered" }]);
  await expect.poll(() => received.length).toBe(1);
  expect(received[0]).toMatchObject({
    runId,
    type: "run.resumed",
    payload: { requestId, decision: "answered" },
  });
});

const approval = () => ({
  kind: "approval" as const,
  requestId: mintId("req"),
  toolName: "Bash",
  toolSummary: "rm -rf build",
});

test.each([
  ["approve", {}, "approved"],
  ["deny", { reason: "too broad" }, "denied"],
] as const)(
  "an approval decision %s resumes the run and records run.resumed without the reason",
  async (decision, extra, verb) => {
    const { requestId } = await waitingOn(approval());
    const res = await decide("approvals", { requestId, decision, ...extra });
    expect(res.status).toBe(200);
    expect(statuses()).toEqual({ run: "running", agent: "running" });
    expect(resumed()).toEqual([{ requestId, decision: verb }]);
  },
);

const lookForRunner = () =>
  `exec sky-env_test - pgrep -f ${runnerPattern(runId)}`;
const holdCalls = () =>
  wire.calls.filter(
    (c) =>
      c.includes(" curl ") && c.includes("-X PUT") && c.includes("/v1/tasks/"),
  );

test.each([
  ["an answer", question, { answer: "main" }, "answers"],
  ["an approval", approval, { decision: "approve" }, "approvals"],
  [
    "a denial",
    approval,
    { decision: "deny", reason: "too broad" },
    "approvals",
  ],
] as const)(
  "%s wakes the run's sprite and takes its keep-awake task again, which the runner released for the wait",
  async (_, request, extra, verb) => {
    const { requestId } = await waitingOn(request());
    wire.sprites.add("sky-env_test");
    const res = await decide(verb, { requestId, ...extra });
    expect(res.status).toBe(200);
    // the look for the runner is the exec that wakes the sprite; the hold follows it
    const at = wire.calls.indexOf(lookForRunner());
    expect(at).toBeGreaterThanOrEqual(0);
    expect(holdCalls()).toHaveLength(1);
    expect(wire.calls.indexOf(holdCalls()[0] ?? "")).toBeGreaterThan(at);
    // then the runner, which watches the file for its decision instead of holding a poll open
    expect(wire.calls).toContain(
      `exec sky-env_test - touch ${wakeFileOf(runId)}`,
    );
    expect(
      wire.calls.indexOf(`exec sky-env_test - touch ${wakeFileOf(runId)}`),
    ).toBeGreaterThan(at);
    expect(statuses().run).toBe("running");
  },
);

test("stopping a waiting run wakes its sprite with the signal to its runner", async () => {
  await waitingOn(question());
  wire.sprites.add("sky-env_test");
  const stop = await app.request(`/v1/agents/${agentId}/stop`, {
    method: "POST",
    headers: auth,
  });
  expect(stop.status).toBe(200);
  expect(wire.calls).toContain(
    `exec sky-env_test - pkill -TERM -f ${runnerPattern(runId)}`,
  );
});

/** Answers each exec `answer` returns an outcome for; the rest fall through to the stub. */
const onExec = (answer: (argv: string[]) => ExecOutcome | undefined) => {
  const exec = wire.exec;
  wire.exec = (argv, sprite) => answer(argv) ?? exec(argv, sprite);
};

/** pgrep exits `exitCode`: 0 found the runner, 1 found none, 2 an error of its own. */
const pgrepExits = (exitCode: number) =>
  onExec((argv) =>
    argv[0] === "pgrep"
      ? { exitCode, stderr: exitCode > 1 ? "pgrep: boom\n" : "" }
      : undefined,
  );

// the stub sprite's uptime when its diagnostics are taken; `dmesg` stamps kill lines in seconds since boot
const UPTIME_SEC = 90_000;

/** The diagnostics script's report for a sprite with `availableMb` free, these kernel kill lines, booted `bootSec` ago. */
const report = (
  availableMb: number,
  {
    kernel = [],
    bootSec = UPTIME_SEC,
  }: { kernel?: string[]; bootSec?: number } = {},
) =>
  `== free -m
               total        used        free      shared  buff/cache   available
Mem:           16000        9019        1500         100        5000        ${availableMb}
Swap:              0           0           0
== uptime
 17:03:01 up 1 day,  1:00,  0 users,  load average: 9.10, 4.20, 1.70
== seconds since boot
${bootSec}.00
== top processes by RSS (pid ppid rss_kb elapsed command)
4242 1 3100000 12:03 node server.js
== kernel kills
${kernel.join("\n")}
`;

/** The sprite writes `text` where the diagnostics script is told to. */
const diagnosed = (text: string) =>
  onExec((argv) => {
    if (argv[0] !== "bash" || !argv[2]?.includes("== free -m")) return;
    wire.files.set(argv[4] ?? "", new TextEncoder().encode(text));
    return { exitCode: 0 };
  });

const warnings = () =>
  (
    db.$client
      .prepare("select payload from events where type = 'runner.warning'")
      .all() as { payload: string }[]
  ).map((r) => (JSON.parse(r.payload) as { message: string }).message);

const storedDecision = () =>
  db.select({ decision: runRequests.decision }).from(runRequests).get()
    ?.decision;

const decidedRun = async (res: Response) =>
  ((await res.json()) as { run: { status: string; error: string | null } }).run;

test("a decision that finds the runner gone with plenty of memory and no kill fails the run as runner_lost, asking for the decision again", async () => {
  await subscribe(["run.failed"]);
  const received = subscriber();
  const { requestId } = await waitingOn(question());
  wire.sprites.add("sky-env_test");
  pgrepExits(1);
  diagnosed(report(5_000));
  const res = await decide("answers", { requestId, answer: "main" });
  expect(res.status).toBe(200);
  const run = await decidedRun(res);
  expect(run.status).toBe("failed");
  expect(run.error).toMatch(
    /^runner_lost: the runner was gone from sprite sky-env_test when the decision came, likely because the sprite slept while the run waited\./,
  );
  expect(run.error).toContain("sky agent follow-up");
  expect(run.error).toContain("give the decision again");
  expect(statuses()).toEqual({ run: "failed", agent: "idle" });
  // saved, though nothing acts on it
  expect(storedDecision()).toEqual({
    requestId,
    decision: "answer",
    answer: "main",
  });
  // the sprite's state is kept for whoever reads why
  expect(warnings()).toEqual([
    expect.stringMatching(
      /^diagnostics of sprite sky-env_test, collected when its runner was found gone:\n== free -m\n[\s\S]*5000\n/,
    ),
  ]);
  expect(logged).toContain(
    "run run_test failed: runner_lost on sprite sky-env_test",
  );
  // no hold, and no word to a runner that isn't there
  expect(holdCalls()).toEqual([]);
  expect(wire.calls).not.toContain(
    `exec sky-env_test - touch ${wakeFileOf(runId)}`,
  );
  await dispatcher.drain();
  expect(received).toEqual([
    expect.objectContaining({ payload: { error: run.error } }),
  ]);
});

test.each([
  [
    "a kernel kill since the run began",
    report(5_000, {
      kernel: [
        // stamped as the report is taken, inside the run's span however young the run is
        `[${UPTIME_SEC.toFixed(6)}] Out of memory: Killed process 3912 (node) total-vm:9012344kB`,
      ],
    }),
    "5000 MB of 16000 MB available",
  ],
  [
    "less memory available than the floor",
    report(config.spriteMinFreeMb - 1),
    `${config.spriteMinFreeMb - 1} MB of 16000 MB available`,
  ],
])(
  "a decision that finds the runner gone after %s fails the run as runner_killed, with the sprite's diagnostics stored",
  async (_, text, memory) => {
    const { requestId } = await waitingOn(question());
    wire.sprites.add("sky-env_test");
    pgrepExits(1);
    diagnosed(text);
    const res = await decide("answers", { requestId, answer: "main" });
    expect(res.status).toBe(200);
    const run = await decidedRun(res);
    expect(run.status).toBe("failed");
    expect(run.error).toBe(
      `runner_killed: the sprite killed the runner, likely out of memory (sprite sky-env_test: ${memory})`,
    );
    expect(warnings()).toEqual([
      expect.stringMatching(
        /^diagnostics of sprite sky-env_test, collected when its runner was found gone:\n== free -m/,
      ),
    ]);
    expect(storedDecision()).toEqual({
      requestId,
      decision: "answer",
      answer: "main",
    });
    expect(eventTypes().slice(-3)).toEqual([
      "run.resumed",
      "runner.warning",
      "run.failed",
    ]);
    expect(logged).toContain(
      "run run_test failed: runner_killed on sprite sky-env_test",
    );
  },
);

const MIN = 60_000;

test.each([
  // a sprite left to sleep cold by the waiting runner boots again on its next wake, which is no restart
  [
    "while it waited",
    10 * MIN,
    /^runner_lost: the runner was gone from sprite sky-env_test when the decision came/,
  ],
  [
    "while its runner worked, before the wait",
    45 * MIN,
    /^sandbox_restarted: the sandbox restarted at /,
  ],
])(
  "a decision that finds the runner gone from a sprite booted %s judges the boot by the wait",
  async (_, bootAgo, error) => {
    const { requestId } = await waitingOn(question());
    const now = Date.now();
    db.$client
      .prepare(
        "insert into events (run_id, ts, type, payload) values (?, ?, 'run.started', '{}')",
      )
      .run(runId, new Date(now - 60 * MIN).toISOString());
    db.$client
      .prepare("update run_requests set created_at = ?")
      .run(new Date(now - 30 * MIN).toISOString());
    wire.sprites.add("sky-env_test");
    pgrepExits(1);
    diagnosed(report(5_000, { bootSec: bootAgo / 1000 }));
    const res = await decide("answers", { requestId, answer: "main" });
    expect(res.status).toBe(200);
    expect((await decidedRun(res)).error).toMatch(error);
  },
);

test("a decision whose look for the runner fails in pgrep itself leaves the run running and takes no hold", async () => {
  const { requestId } = await waitingOn(question());
  wire.sprites.add("sky-env_test");
  pgrepExits(2);
  const res = await decide("answers", { requestId, answer: "main" });
  expect(res.status).toBe(200);
  expect((await decidedRun(res)).status).toBe("running");
  expect(statuses()).toEqual({ run: "running", agent: "running" });
  expect(storedDecision()).toEqual({
    requestId,
    decision: "answer",
    answer: "main",
  });
  expect(holdCalls()).toEqual([]);
  expect(eventTypes()).not.toContain("run.failed");
  expect(logged).toContainEqual(
    expect.stringMatching(
      /^waking sky-env_test for run_test failed: .*pgrep exit 2/,
    ),
  );
});

test("a decision whose runner is alive but whose hold fails leaves the run running, the decision saved, and logs the hold", async () => {
  const { requestId } = await waitingOn(question());
  wire.sprites.add("sky-env_test");
  pgrepExits(0);
  onExec((argv) =>
    argv[0] === "curl" && argv.includes("PUT")
      ? { exitCode: 7, stderr: "curl: (7) Couldn't connect\n" }
      : undefined,
  );
  const res = await decide("answers", { requestId, answer: "main" });
  expect(res.status).toBe(200);
  expect((await decidedRun(res)).status).toBe("running");
  expect(statuses().run).toBe("running");
  expect(storedDecision()).toEqual({
    requestId,
    decision: "answer",
    answer: "main",
  });
  expect(holdCalls()).toHaveLength(1);
  expect(logged).toContain(
    "holding sky-env_test for run_test after its decision failed: Error: curl exit 7: curl: (7) Couldn't connect",
  );
  // the runner is still told its decision is there
  expect(wire.calls).toContain(
    `exec sky-env_test - touch ${wakeFileOf(runId)}`,
  );
});

test("a decision that finds the runner gone after its run already ended answers 200 with the run as it ended, failing it no second time", async () => {
  const { requestId } = await waitingOn(question());
  wire.sprites.add("sky-env_test");
  // the run ends between the decision and the look for its runner, as when the stale sweep fails it
  onExec((argv) => {
    if (argv[0] !== "pgrep") return;
    db.transaction((tx) => failRun(tx, runId, "runner_timeout: silent"));
    return { exitCode: 1 };
  });
  diagnosed(report(5_000));
  const res = await decide("answers", { requestId, answer: "main" });
  expect(res.status).toBe(200);
  expect(await decidedRun(res)).toMatchObject({
    status: "failed",
    error: "runner_timeout: silent",
  });
  expect(statuses().run).toBe("failed");
  expect(eventTypes().filter((t) => t === "run.failed")).toHaveLength(1);
  expect(warnings()).toEqual([]);
});

test("a decision whose sprite can't be woken is still recorded, and the run is left to its runner", async () => {
  const { requestId } = await waitingOn(question());
  // the stub holds no such sprite, so the wake's exec gets a 404
  const res = await decide("answers", { requestId, answer: "main" });
  expect(res.status).toBe(200);
  expect(wire.calls).toContain(lookForRunner());
  expect(statuses().run).toBe("running");
  expect(resumed()).toEqual([{ requestId, decision: "answered" }]);
  expect(logged).toContainEqual(
    expect.stringMatching(/^waking sky-env_test for run_test failed: /),
  );
});

test("a decision whose wake hangs past the wake limit still answers 200 with the run running and the decision stored, and the late wake's failure is logged", async () => {
  const { requestId } = await waitingOn(question());
  wire.sprites.add("sky-env_test");
  wire.hangs = (call) => call.includes(" pgrep ");
  // the hung look answers 503 five seconds after the API stopped waiting on it
  wire.hangMs = 20_000;
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const deciding = decide("answers", { requestId, answer: "main" });
  const isSettled = settled(deciding);
  // the wake is under way once its exec reached the sprite; the limit counts from there
  // not expect.poll: under fake timers each failed check advances them by its interval, eating into the limit
  while (!wire.calls.includes(lookForRunner()))
    await new Promise((resolve) => setImmediate(resolve));
  await vi.advanceTimersByTimeAsync(14_999);
  expect(isSettled()).toBe(false);
  await vi.advanceTimersByTimeAsync(1);
  const res = await deciding;
  expect(res.status).toBe(200);
  expect((await decidedRun(res)).status).toBe("running");
  expect(statuses().run).toBe("running");
  expect(storedDecision()).toEqual({
    requestId,
    decision: "answer",
    answer: "main",
  });
  expect(logged).not.toContainEqual(expect.stringMatching(/^waking /));
  // the abandoned look fails on its own once the sprite's 503 comes
  await vi.advanceTimersByTimeAsync(5_000);
  await expect
    .poll(() => logged)
    .toContainEqual(
      expect.stringMatching(/^waking sky-env_test for run_test failed: /),
    );
  // nothing found the runner gone, so nothing failed the run
  expect(statuses().run).toBe("running");
});

const errorCode = async (res: Response) =>
  ((await res.json()) as { error: { code: string } }).error.code;

test("an approval for a question gets 409 wrong_kind and leaves it open", async () => {
  const { requestId } = await waitingOn(question());
  const res = await decide("approvals", { requestId, decision: "approve" });
  expect([res.status, await errorCode(res)]).toEqual([409, "wrong_kind"]);
  expect(statuses().run).toBe("waiting");
  // still open: the right kind of decision lands
  expect((await decide("answers", { requestId, answer: "x" })).status).toBe(
    200,
  );
});

test("an answer for an approval gets 409 wrong_kind", async () => {
  const { requestId } = await waitingOn(approval());
  const res = await decide("answers", { requestId, answer: "x" });
  expect([res.status, await errorCode(res)]).toEqual([409, "wrong_kind"]);
  expect(wire.calls).not.toContain("exec sky-env_test - true");
});

test.each([
  ["an answer", question, ["answers", { answer: "main" }]],
  ["an approve", approval, ["approvals", { decision: "approve" }]],
  [
    "an approve with a reason",
    approval,
    ["approvals", { decision: "approve", reason: "scoped" }],
  ],
  [
    "a deny",
    approval,
    ["approvals", { decision: "deny", reason: "too broad" }],
  ],
] as const)(
  "%s sent again gets 200 with the run, and resumes and wakes nothing more",
  async (_, request, [verb, decision]) => {
    const { requestId } = await waitingOn(request());
    wire.sprites.add("sky-env_test");
    expect((await decide(verb, { requestId, ...decision })).status).toBe(200);
    const wakes = wire.calls.length;
    const res = await decide(verb, { requestId, ...decision });
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({
      run: { id: runId, status: "running" },
    });
    expect(wire.calls).toHaveLength(wakes);
    expect(resumed()).toHaveLength(1);
  },
);

test("an exact retry after the run moved on still gets 200 with its current state", async () => {
  const { requestId } = await waitingOn(question());
  expect((await decide("answers", { requestId, answer: "main" })).status).toBe(
    200,
  );
  db.update(runs).set({ status: "finished" }).run();
  const res = await decide("answers", { requestId, answer: "main" });
  expect(res.status).toBe(200);
  expect(await res.json()).toMatchObject({
    run: { id: runId, status: "finished" },
  });
  expect(resumed()).toHaveLength(1);
});

test.each([
  [
    "a different answer",
    question,
    ["answers", { answer: "secret a" }],
    ["answers", { answer: "b" }],
    "answered",
  ],
  [
    "an approve with another reason",
    approval,
    ["approvals", { decision: "approve", reason: "secret a" }],
    ["approvals", { decision: "approve", reason: "b" }],
    "approved",
  ],
  [
    "an approve with a reason after one without",
    approval,
    ["approvals", { decision: "approve" }],
    ["approvals", { decision: "approve", reason: "b" }],
    "approved",
  ],
  [
    "a deny after an approve",
    approval,
    ["approvals", { decision: "approve" }],
    ["approvals", { decision: "deny" }],
    "approved",
  ],
  [
    "an approve after a deny",
    approval,
    ["approvals", { decision: "deny", reason: "secret why" }],
    ["approvals", { decision: "approve" }],
    "denied",
  ],
  [
    "a deny with another reason",
    approval,
    ["approvals", { decision: "deny", reason: "secret why" }],
    ["approvals", { decision: "deny", reason: "b" }],
    "denied",
  ],
] as const)(
  "%s gets 409 already_decided naming the recorded decision, and wakes nothing",
  async (_, request, [firstVerb, first], [againVerb, again], recorded) => {
    const { requestId } = await waitingOn(request());
    expect((await decide(firstVerb, { requestId, ...first })).status).toBe(200);
    const wakes = wire.calls.length;
    const res = await decide(againVerb, { requestId, ...again });
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({
      error: {
        code: "already_decided",
        message:
          "an earlier decision on this request stands; this one was not applied",
        decision: recorded,
      },
    });
    expect(wire.calls).toHaveLength(wakes);
    expect(resumed()).toHaveLength(1);
  },
);

test("a request unknown to the agent gets 404", async () => {
  const { requestId } = await waitingOn(question());
  const unknown = await decide("answers", {
    requestId: mintId("req"),
    answer: "a",
  });
  expect(unknown.status).toBe(404);
  const otherAgent = await decide(
    "answers",
    { requestId, answer: "a" },
    "agt_other",
  );
  expect(otherAgent.status).toBe(404);
  expect(statuses().run).toBe("waiting");
});

test("a second run.waiting while a request is open gets 409 request_open", async () => {
  await waitingOn(question());
  const res = await postEvent({
    runId,
    type: "run.waiting",
    payload: { request: question() },
  });
  expect([res.status, await errorCode(res)]).toEqual([409, "request_open"]);
});

test("stopping a waiting run leaves its request undecided, and a late answer gets 409 request_closed", async () => {
  const { requestId } = await waitingOn(question());
  const stop = await app.request(`/v1/agents/${agentId}/stop`, {
    method: "POST",
    headers: auth,
  });
  expect(stop.status).toBe(200);
  expect(statuses()).toEqual({ run: "stopped", agent: "idle" });
  const res = await decide("answers", { requestId, answer: "a" });
  expect([res.status, await errorCode(res)]).toEqual([409, "request_closed"]);
});

test("deciding without a bearer gets 401 and decides nothing", async () => {
  const { requestId } = await waitingOn(question());
  const res = await app.request(`/v1/agents/${agentId}/answers`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ requestId, answer: "a" }),
  });
  expect(res.status).toBe(401);
  expect(statuses().run).toBe("waiting");
});

test("an approve with an empty reason gets 400", async () => {
  const { requestId } = await waitingOn(approval());
  const res = await decide("approvals", {
    requestId,
    decision: "approve",
    reason: "",
  });
  expect(res.status).toBe(400);
  expect(statuses().run).toBe("waiting");
});

const poll = (requestId: string, bearer = token, signal?: AbortSignal) =>
  app.request(`/internal/runs/${runId}/requests/${requestId}`, {
    headers: { Authorization: `Bearer ${bearer}` },
    signal,
  });

// only the poll's own timers are faked, so the wait is exact and a decision's wake-up is the only way out early
const settled = (p: unknown) => {
  let done = false;
  void Promise.resolve(p).then(() => {
    done = true;
  });
  return () => done;
};

test("the long-poll answers pending once its wait runs out, and not before", async () => {
  const { requestId } = await waitingOn(question());
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const pending = poll(requestId);
  const isSettled = settled(pending);
  await vi.advanceTimersByTimeAsync(199);
  expect(isSettled()).toBe(false);
  await vi.advanceTimersByTimeAsync(1);
  const res = await pending;
  expect(res.status).toBe(200);
  expect(await res.json()).toEqual({ status: "pending" });
});

test("a poll with wait=0 answers pending at once, holding no connection open", async () => {
  const { requestId } = await waitingOn(question());
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const res = await app.request(
    `/internal/runs/${runId}/requests/${requestId}?wait=0`,
    { headers: { Authorization: `Bearer ${token}` } },
  );
  // with no timer advanced: nothing waited
  expect(res.status).toBe(200);
  expect(await res.json()).toEqual({ status: "pending" });
});

test("a poll with wait=0 returns a stored decision", async () => {
  const { requestId } = await waitingOn(question());
  await decide("answers", { requestId, answer: "main" });
  const res = await app.request(
    `/internal/runs/${runId}/requests/${requestId}?wait=0`,
    { headers: { Authorization: `Bearer ${token}` } },
  );
  expect(await res.json()).toMatchObject({
    status: "decided",
    decision: { requestId, decision: "answer", answer: "main" },
  });
});

test("the long-poll returns the decision as soon as it lands, without its wait running out", async () => {
  const { requestId } = await waitingOn(question());
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const pending = poll(requestId);
  const isSettled = settled(pending);
  // inside the 200 ms wait: the poll is parked when the answer lands
  await vi.advanceTimersByTimeAsync(20);
  expect(isSettled()).toBe(false);
  expect((await decide("answers", { requestId, answer: "main" })).status).toBe(
    200,
  );
  // the clock never reaches 200 ms, so only the decision can have woken it
  const res = await pending;
  expect(await res.json()).toEqual({
    status: "decided",
    decision: { requestId, decision: "answer", answer: "main" },
  });
});

test("the long-poll on an already decided request returns its decision at once", async () => {
  const { requestId } = await waitingOn(approval());
  await decide("approvals", { requestId, decision: "deny", reason: "no" });
  expect(await (await poll(requestId)).json()).toEqual({
    status: "decided",
    decision: { requestId, decision: "deny", reason: "no" },
  });
});

test("an approve's reason is recorded with the decision the long-poll returns", async () => {
  const { requestId } = await waitingOn(approval());
  const res = await decide("approvals", {
    requestId,
    decision: "approve",
    reason: "scoped to build/",
  });
  expect(res.status).toBe(200);
  expect(await (await poll(requestId)).json()).toEqual({
    status: "decided",
    decision: { requestId, decision: "approve", reason: "scoped to build/" },
  });
});

test("the long-poll takes only the run's own agent token", async () => {
  const { requestId } = await waitingOn(question());
  const missing = await app.request(
    `/internal/runs/${runId}/requests/${requestId}`,
  );
  expect(missing.status).toBe(401);
  const other = await poll(
    requestId,
    mintAgentToken(config.apiKey, "run_other"),
  );
  expect(other.status).toBe(401);
  const apiKey = await poll(requestId, config.apiKey);
  expect(apiKey.status).toBe(401);
});

test("an agent token minted under another API key is refused for the run", async () => {
  const { requestId } = await waitingOn(question());
  const rotated = await poll(
    requestId,
    mintAgentToken("other-key".repeat(5), runId),
  );
  expect(rotated.status).toBe(401);
});

test("the long-poll for a request not on the run gets 404", async () => {
  await waitingOn(question());
  expect((await poll(mintId("req"))).status).toBe(404);
});

test("the inactivity sweep leaves a waiting run alone", async () => {
  await waitingOn(question());
  expect(failStaleRuns(db, 1000, Date.now() + 60_000)).toEqual([]);
  expect(statuses().run).toBe("waiting");
});

const limits = { approvalWaitMs: 10 * 60_000, publishWaitMs: 50 * 60_000 };
const grace = 5 * 60_000;

test("a run waiting past its approval limit plus 5 minutes is failed with waiting_timeout", async () => {
  await subscribe(["run.failed"]);
  const received = subscriber();
  const { requestId } = await waitingOn(approval());
  const wait = limits.approvalWaitMs;
  expect(
    failAbandonedWaits(db, limits, Date.now() + wait + grace - 1000),
  ).toEqual([]);
  expect(
    failAbandonedWaits(db, limits, Date.now() + wait + grace + 1000),
  ).toEqual([runId]);
  expect(statuses()).toEqual({ run: "failed", agent: "idle" });
  await dispatcher.drain();
  expect(received).toEqual([
    expect.objectContaining({ payload: { error: "waiting_timeout" } }),
  ]);
  // the request stays undecided; a late answer finds the run closed
  const res = await decide("approvals", { requestId, decision: "approve" });
  expect(res.status).toBe(409);
});

test("a question follows the approval limit", async () => {
  await waitingOn(question());
  const at = Date.now() + limits.approvalWaitMs + grace + 1000;
  // well short of the publish limit, so only the approval limit can fail it
  expect(at).toBeLessThan(Date.now() + limits.publishWaitMs);
  expect(failAbandonedWaits(db, limits, at)).toEqual([runId]);
});

test.each(["Publish", "Sync"])(
  "a %s waiting as long as an approval is left alone until its own limit plus 5 minutes",
  async (toolName) => {
    await waitingOn({ ...approval(), toolName });
    const pastApproval = Date.now() + limits.approvalWaitMs + grace + 1000;
    expect(failAbandonedWaits(db, limits, pastApproval)).toEqual([]);
    expect(statuses().run).toBe("waiting");
    const wait = limits.publishWaitMs;
    expect(
      failAbandonedWaits(db, limits, Date.now() + wait + grace - 1000),
    ).toEqual([]);
    expect(
      failAbandonedWaits(db, limits, Date.now() + wait + grace + 1000),
    ).toEqual([runId]);
    expect(statuses()).toEqual({ run: "failed", agent: "idle" });
  },
);

test("the sweep fails each waiting run by its own kind's limit", async () => {
  // a second run, waiting on a publish, beside the first, waiting on an approval
  await waitingOn(approval());
  db.insert(agents)
    .values({
      id: "agt_two" as AgentId,
      envId: "env_test" as EnvironmentId,
      branch: "claude/agt_two",
      status: "running",
    })
    .run();
  db.insert(runs)
    .values({ id: "run_two" as RunId, agentId: "agt_two", status: "running" })
    .run();
  const second = await postWaiting("run_two" as RunId, {
    ...approval(),
    toolName: "Publish",
  });
  expect(second.status).toBe(201);
  const at = Date.now() + limits.approvalWaitMs + grace + 1000;
  expect(failAbandonedWaits(db, limits, at)).toEqual([runId]);
  const later = Date.now() + limits.publishWaitMs + grace + 1000;
  expect(failAbandonedWaits(db, limits, later)).toEqual(["run_two"]);
});

const pendingOf = async () => {
  const res = await app.request(`/v1/agents/${agentId}/runs/${runId}`, {
    headers: auth,
  });
  expect(res.status).toBe(200);
  return ((await res.json()) as { pendingRequest: unknown }).pendingRequest;
};

const eventPayloads = () =>
  (
    db.$client
      .prepare("select payload from events where type = 'run.waiting'")
      .all() as { payload: string }[]
  ).map((r) => JSON.parse(r.payload));

test("an approval's full tool input is kept on the request, not on its event or webhook", async () => {
  await subscribe(["run.waiting"]);
  const received = subscriber();
  const toolInput = JSON.stringify({
    command: `echo ${"x".repeat(3_000)}`,
    description: "long",
  });
  const request = { ...approval(), toolSummary: "echo xxx", toolInput };
  await waitingOn(request);
  expect(await pendingOf()).toEqual(request);
  const { toolInput: _kept, ...summary } = request;
  expect(eventPayloads()).toEqual([{ request: summary }]);
  await expect.poll(() => received.length).toBe(1);
  expect(received[0]).toMatchObject({ payload: { request: summary } });
  expect(JSON.stringify(received[0])).not.toContain("xxxxxxxxxx");
});

test("an approval's tool input is redacted, then cut at 64 KiB with the truncation marker", async () => {
  const secret = config.webhookSigningKey;
  // the secret straddles the cut, so cutting before redacting would store its first 20 chars
  const toolInput = `${"y".repeat(TOOL_INPUT_MAX - 20)}${secret}${"y".repeat(4_000)}`;
  expect(toolInput.length).toBeLessThanOrEqual(TOOL_INPUT_POST_MAX);
  await waitingOn({ ...approval(), toolInput });
  const stored = ((await pendingOf()) as { toolInput: string }).toolInput;
  expect(stored).not.toContain(secret.slice(0, 8));
  const droppedAfterRedaction = 4_000 - "[redacted]".length;
  expect(stored.endsWith(truncationMarker(droppedAfterRedaction))).toBe(true);
  expect(stored.length).toBeLessThanOrEqual(TOOL_INPUT_MAX + 64);
});

test("a token on its own line of an approval's tool input is redacted", async () => {
  const secret = `ghp_${"a1B2".repeat(9)}`;
  await waitingOn({
    ...approval(),
    toolInput: JSON.stringify({ command: `x\n${secret}` }),
  });
  const pending = (await pendingOf()) as { toolInput: string };
  expect(pending.toolInput).toBe(JSON.stringify({ command: "x\n[redacted]" }));
});

test("a tool input past the post cap is refused", async () => {
  runningRun();
  const res = await postEvent({
    runId,
    type: "run.waiting",
    payload: {
      request: {
        ...approval(),
        toolInput: "x".repeat(TOOL_INPUT_POST_MAX + 1),
      },
    },
  });
  expect(res.status).toBe(400);
});

test("an approval without a tool input has none on GET run", async () => {
  const request = approval();
  await waitingOn(request);
  expect(await pendingOf()).toEqual(request);
  expect(await pendingOf()).not.toHaveProperty("toolInput");
});

test.each([
  ["a question", question, { answer: "main" }, "answers"],
  ["an approval", approval, { decision: "approve" }, "approvals"],
] as const)(
  "GET run shows %s as pendingRequest only while it is undecided",
  async (_, make, decision, verb) => {
    runningRun();
    expect(await pendingOf()).toBeNull();
    const request = make();
    const res = await postEvent({
      runId,
      type: "run.waiting",
      payload: { request },
    });
    expect(res.status).toBe(201);
    expect(await pendingOf()).toEqual(request);
    const { requestId } = request;
    expect((await decide(verb, { requestId, ...decision })).status).toBe(200);
    expect(await pendingOf()).toBeNull();
  },
);

const withdraw = (requestId: string, reason = "hook_cancelled") =>
  postEvent({ runId, type: "run.withdrawn", payload: { requestId, reason } });

const eventTypes = () =>
  (
    db.$client.prepare("select type from events order by id").all() as {
      type: string;
    }[]
  ).map((r) => r.type);

const requestRow = (requestId: string) =>
  db.$client
    .prepare("select decision, decided_at from run_requests where id = ?")
    .get(requestId) as { decision: string | null; decided_at: string | null };

test("a run.withdrawn closes the open request as withdrawn, returns the run to running and reaches a subscriber", async () => {
  await subscribe(["run.withdrawn"]);
  const received = subscriber();
  const { requestId } = await waitingOn(question());
  const res = await withdraw(requestId);
  expect(res.status).toBe(201);
  expect(statuses()).toEqual({ run: "running", agent: "running" });
  const row = requestRow(requestId);
  expect(JSON.parse(row.decision ?? "null")).toEqual({
    requestId,
    decision: "withdrawn",
    reason: "hook_cancelled",
  });
  expect(row.decided_at).not.toBeNull();
  expect(eventTypes()).toEqual(["run.waiting", "run.withdrawn"]);
  await dispatcher.drain();
  expect(received).toHaveLength(1);
  expect(received[0]).toMatchObject({
    runId,
    type: "run.withdrawn",
    payload: { requestId, reason: "hook_cancelled" },
  });
});

test.each([
  ["an answer", question, { answer: "main" }, "answers"],
  ["an approval", approval, { decision: "approve" }, "approvals"],
] as const)(
  "%s to a withdrawn request gets 409 request_withdrawn and applies nothing",
  async (_, request, extra, verb) => {
    const { requestId } = await waitingOn(request());
    expect((await withdraw(requestId)).status).toBe(201);
    const res = await decide(verb, { requestId, ...extra });
    expect(res.status).toBe(409);
    const { error } = (await res.json()) as {
      error: { code: string; message: string };
    };
    expect(error.code).toBe("request_withdrawn");
    expect(error.message).toMatch(/stopped waiting on this request/);
    expect(statuses()).toEqual({ run: "running", agent: "running" });
    expect(resumed()).toEqual([]);
  },
);

test("a request to a withdrawn question of the other kind still gets request_withdrawn, not wrong_kind", async () => {
  const { requestId } = await waitingOn(question());
  await withdraw(requestId);
  const res = await decide("approvals", { requestId, decision: "approve" });
  expect([res.status, await errorCode(res)]).toEqual([
    409,
    "request_withdrawn",
  ]);
});

test("after a withdrawal the run's next run.waiting opens normally instead of request_open", async () => {
  const first = await waitingOn(question());
  await withdraw(first.requestId);
  const next = question();
  const res = await postEvent({
    runId,
    type: "run.waiting",
    payload: { request: next },
  });
  expect(res.status).toBe(201);
  expect(statuses()).toEqual({ run: "waiting", agent: "waiting" });
  const answered = await decide("answers", {
    requestId: next.requestId,
    answer: "main",
  });
  expect(answered.status).toBe(200);
});

test("a run.withdrawn for a request already decided changes nothing, and the decision stands", async () => {
  const { requestId } = await waitingOn(question());
  await decide("answers", { requestId, answer: "main" });
  const res = await withdraw(requestId);
  expect(res.status).toBe(200);
  expect(eventTypes()).toEqual(["run.waiting", "run.resumed"]);
  expect(JSON.parse(requestRow(requestId).decision ?? "null")).toMatchObject({
    decision: "answer",
  });
  expect(statuses()).toEqual({ run: "running", agent: "running" });
});

test("a run.withdrawn for a request the run never opened changes nothing", async () => {
  await waitingOn(question());
  const res = await withdraw(mintId("req"));
  expect(res.status).toBe(200);
  expect(eventTypes()).toEqual(["run.waiting"]);
  expect(statuses()).toEqual({ run: "waiting", agent: "waiting" });
});

test("a run.withdrawn naming another run's open request changes nothing for either run", async () => {
  const { requestId } = await waitingOn(question());
  const otherRunId = "run_other" as RunId;
  db.insert(agents)
    .values({
      id: "agt_other" as AgentId,
      envId: "env_test" as EnvironmentId,
      branch: "claude/agt_other",
      status: "running",
    })
    .run();
  db.insert(runs)
    .values({
      id: otherRunId,
      agentId: "agt_other" as AgentId,
      status: "running",
    })
    .run();
  const res = await app.request("/internal/events", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${mintAgentToken(config.apiKey, otherRunId)}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      runId: otherRunId,
      type: "run.withdrawn",
      payload: { requestId, reason: "hook_cancelled" },
    }),
  });
  expect(res.status).toBe(200);
  expect(statuses()).toEqual({ run: "waiting", agent: "waiting" });
  expect(requestRow(requestId).decision).toBeNull();
  expect(
    db.$client.prepare("select status from agents where id = ?").get(agentId),
  ).toEqual({ status: "waiting" });
  expect(
    db.$client.prepare("select status from runs where id = ?").get(otherRunId),
  ).toEqual({ status: "running" });
  expect(eventTypes()).toEqual(["run.waiting"]);
  // the request is still the open one: its own run can withdraw it
  expect((await withdraw(requestId)).status).toBe(201);
});

test("the same run.withdrawn posted twice is stored once and answered 200 the second time", async () => {
  const { requestId } = await waitingOn(question());
  const first = await withdraw(requestId);
  expect(first.status).toBe(201);
  const second = await withdraw(requestId);
  expect(second.status).toBe(200);
  expect(eventTypes()).toEqual(["run.waiting", "run.withdrawn"]);
  expect(JSON.parse(requestRow(requestId).decision ?? "null")).toMatchObject({
    decision: "withdrawn",
  });
});

const finishedEvent = {
  type: "run.finished",
  payload: {
    summary: "done",
    usage: {
      inputTokens: 1,
      outputTokens: 1,
      costUsd: 0,
      turns: 1,
      durationMs: 1,
    },
  },
};

test("a run.finished on a waiting run withdraws the open request and finishes in one commit", async () => {
  await subscribe(["run.withdrawn"]);
  const received = subscriber();
  const { requestId } = await waitingOn(question());
  const res = await postEvent({ runId, ...finishedEvent });
  expect(res.status).toBe(201);
  expect(statuses()).toEqual({ run: "finished", agent: "idle" });
  expect(eventTypes()).toEqual([
    "run.waiting",
    "run.withdrawn",
    "run.finished",
  ]);
  expect(JSON.parse(requestRow(requestId).decision ?? "null")).toEqual({
    requestId,
    decision: "withdrawn",
    reason: "run_finished",
  });
  await dispatcher.drain();
  expect(received).toHaveLength(1);
  expect(received[0]).toMatchObject({
    type: "run.withdrawn",
    payload: { requestId, reason: "run_finished" },
  });
  const late = await decide("answers", { requestId, answer: "a" });
  expect([late.status, await errorCode(late)]).toEqual([
    409,
    "request_withdrawn",
  ]);
});

test("a run.failed on a waiting run still fails it, as before", async () => {
  await waitingOn(question());
  const res = await postEvent({
    runId,
    type: "run.failed",
    payload: { error: "boom" },
  });
  expect(res.status).toBe(201);
  expect(statuses()).toEqual({ run: "failed", agent: "idle" });
});

test("the long-poll on a withdrawn request answers pending, never a decision", async () => {
  const { requestId } = await waitingOn(question());
  await withdraw(requestId);
  const res = await app.request(
    `/internal/runs/${runId}/requests/${requestId}`,
    {
      headers: { Authorization: `Bearer ${token}` },
    },
  );
  expect(res.status).toBe(200);
  expect(await res.json()).toEqual({ status: "pending" });
});

test.each([
  "hook_cancelled",
  "session_ending",
  "run_stopping",
  "run_ending",
  "run_finished",
])("a run.withdrawn with reason %s is stored with it", async (reason) => {
  const { requestId } = await waitingOn(question());
  expect((await withdraw(requestId, reason)).status).toBe(201);
  expect(JSON.parse(requestRow(requestId).decision ?? "null")).toEqual({
    requestId,
    decision: "withdrawn",
    reason,
  });
});

test("a run.withdrawn with a reason outside the list gets 400 and changes nothing", async () => {
  const { requestId } = await waitingOn(question());
  const res = await withdraw(requestId, "because");
  expect(res.status).toBe(400);
  expect(statuses()).toEqual({ run: "waiting", agent: "waiting" });
  expect(requestRow(requestId).decision).toBeNull();
  expect(eventTypes()).toEqual(["run.waiting"]);
});
