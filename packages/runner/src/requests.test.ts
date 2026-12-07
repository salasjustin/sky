import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { HttpResponse, http } from "msw";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { server } from "../../../test/msw.js";
import { createHeartbeat } from "./heartbeat.js";
import { createDecisionWaiter } from "./requests.js";

const url = "https://api.test/internal/runs/run_1/requests/req_1";
const options = {
  apiBaseUrl: "https://api.test",
  agentToken: "agent-secret",
  runId: "run_1",
  sleep: async () => {},
};
const waitFor = createDecisionWaiter(options);
const inAMinute = () => Date.now() + 60_000;

/** A sleep that only advances a virtual clock, so a long wait runs at once. */
function virtualClock() {
  const clock = {
    time: 0,
    slept: [] as number[],
    now: () => clock.time,
    sleep: async (ms: number) => {
      clock.slept.push(ms);
      clock.time += ms;
    },
  };
  return clock;
}

const approved = () =>
  HttpResponse.json({
    status: "decided",
    decision: { requestId: "req_1", decision: "approve" },
  });

test("rides out a dropped connection and a 5xx, then returns the decision", async () => {
  let calls = 0;
  server.use(
    http.get(url, () => {
      calls++;
      if (calls === 1) return HttpResponse.error();
      if (calls === 2) return new HttpResponse(null, { status: 502 });
      return approved();
    }),
  );
  expect(
    await waitFor("req_1", new AbortController().signal, inAMinute()),
  ).toEqual({
    kind: "decided",
    decision: { requestId: "req_1", decision: "approve" },
  });
  expect(calls).toBe(3);
});

test("a request the API never stored is lost", async () => {
  server.use(
    http.get(url, () =>
      HttpResponse.json(
        { error: { code: "not_found", message: "no such request" } },
        { status: 404 },
      ),
    ),
  );
  expect(
    await waitFor("req_1", new AbortController().signal, inAMinute()),
  ).toEqual({ kind: "lost" });
});

test("rejects with the signal's reason once it aborts", async () => {
  server.use(http.get(url, () => HttpResponse.json({ status: "pending" })));
  const controller = new AbortController();
  const waiting = waitFor("req_1", controller.signal, inAMinute());
  controller.abort(new Error("deadline"));
  await expect(waiting).rejects.toThrow("deadline");
});

test("gives up on a poll the API never answers and asks again", async () => {
  // a sprite pause can leave the poll's connection open on this side and gone on the API's
  let calls = 0;
  server.use(
    http.get(url, async () => {
      calls++;
      if (calls === 1) await new Promise(() => {});
      return approved();
    }),
  );
  const waitBounded = createDecisionWaiter({ ...options, pollTimeoutMs: 50 });
  expect(
    await waitBounded("req_1", new AbortController().signal, inAMinute()),
  ).toEqual({
    kind: "decided",
    decision: { requestId: "req_1", decision: "approve" },
  });
  expect(calls).toBe(2);
});

test("a stop during a poll the API never answers rejects with its reason at once", async () => {
  server.use(http.get(url, () => new Promise<never>(() => {})));
  const controller = new AbortController();
  const waiting = waitFor("req_1", controller.signal, inAMinute());
  setTimeout(() => controller.abort(new Error("deadline")), 10);
  await expect(waiting).rejects.toThrow("deadline");
});

test("a stop during a backoff pause rejects with its reason at once", async () => {
  server.use(http.get(url, () => new HttpResponse(null, { status: 503 })));
  const controller = new AbortController();
  const waitStoppable = createDecisionWaiter({
    ...options,
    // a pause that only a stop ends
    sleep: (_ms: number, signal?: AbortSignal) =>
      new Promise<void>((_, reject) => {
        signal?.addEventListener("abort", () => reject(signal.reason));
        controller.abort(new Error("stopped"));
      }),
  });
  await expect(
    waitStoppable("req_1", controller.signal, inAMinute()),
  ).rejects.toThrow("stopped");
});

test("failed polls back off with jitter, and a good reply resets the backoff", async () => {
  const clock = virtualClock();
  const replies = [503, 503, 503, "pending", 429, "decided"] as const;
  let calls = 0;
  server.use(
    http.get(url, () => {
      const reply = replies[calls++];
      if (reply === "pending") return HttpResponse.json({ status: "pending" });
      if (reply === "decided") return approved();
      return new HttpResponse(null, { status: reply });
    }),
  );
  const wait = createDecisionWaiter({
    ...options,
    sleep: clock.sleep,
    now: clock.now,
    random: () => 0.5,
  });
  expect(
    await wait("req_1", new AbortController().signal, 600_000),
  ).toMatchObject({ kind: "decided" });
  // half of 500 · 2^n; pending is asked again at once, and the 429 after it starts over
  expect(clock.slept).toEqual([250, 500, 1000, 250]);
});

test("an API unreachable until the deadline rejects naming the last failure", async () => {
  const clock = virtualClock();
  server.use(http.get(url, () => new HttpResponse(null, { status: 503 })));
  const wait = createDecisionWaiter({
    ...options,
    sleep: clock.sleep,
    now: clock.now,
    random: () => 0.5,
  });
  await expect(
    wait("req_1", new AbortController().signal, 300_000),
  ).rejects.toThrow(
    "API unreachable while waiting for request req_1: HTTP 503",
  );
  expect(clock.time).toBe(300_000);
});

test("a deadline reached while the API keeps answering pending expires the wait", async () => {
  const clock = virtualClock();
  let calls = 0;
  server.use(
    http.get(url, () => {
      // a regression in the deadline check ends in this failure, not in a loop
      if (++calls > 20) return new HttpResponse(null, { status: 403 });
      // the API holds each poll; here the hold is virtual
      clock.time += 25_000;
      return HttpResponse.json({ status: "pending" });
    }),
  );
  const wait = createDecisionWaiter({
    ...options,
    sleep: clock.sleep,
    now: clock.now,
  });
  expect(await wait("req_1", new AbortController().signal, 100_000)).toEqual({
    kind: "expired",
  });
  expect(calls).toBe(4);
});

test("a deadline reached with failures and pending replies alternating expires the wait rather than reporting the API unreachable", async () => {
  // a good reply clears the last failure, so only a run of failures up to the deadline reads as unreachable
  const clock = virtualClock();
  let calls = 0;
  server.use(
    http.get(url, () => {
      if (++calls > 20) return new HttpResponse(null, { status: 403 });
      if (calls % 2) return new HttpResponse(null, { status: 503 });
      clock.time += 25_000;
      return HttpResponse.json({ status: "pending" });
    }),
  );
  const wait = createDecisionWaiter({
    ...options,
    sleep: clock.sleep,
    now: clock.now,
    random: () => 0.5,
  });
  expect(await wait("req_1", new AbortController().signal, 100_000)).toEqual({
    kind: "expired",
  });
  expect(calls).toBe(8);
  expect(clock.slept).toEqual([250, 250, 250, 250]);
});

test("a status the API won't change its mind on fails the wait at once", async () => {
  let calls = 0;
  server.use(
    http.get(url, () => {
      calls++;
      return new HttpResponse(null, { status: 403 });
    }),
  );
  await expect(
    waitFor("req_1", new AbortController().signal, inAMinute()),
  ).rejects.toThrow("decision poll failed: HTTP 403");
  expect(calls).toBe(1);
});

describe("a wait that lets the sprite sleep", () => {
  let dir: string;
  let wakeFile: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "runner-wake-"));
    wakeFile = join(dir, "run_1.wake");
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  /** A hold that logs when the sprite may sleep and when it is held again, in step with the polls. */
  const steps: string[] = [];
  const hold = {
    pause: async () => void steps.push("pause"),
    resume: async () => void steps.push("resume"),
  };
  beforeEach(() => {
    steps.length = 0;
  });
  const sleepingWaiter = (recheckMs = 60_000) =>
    createDecisionWaiter({
      ...options,
      sleeping: { hold, wakeFile, recheckMs },
    });
  /** Answers pending until `decideAt` polls have come, logging each poll with whether it asked to be held. */
  const answering = (decideAt: number) => {
    let polls = 0;
    server.use(
      http.get(url, ({ request }) => {
        polls++;
        steps.push(
          new URL(request.url).searchParams.get("wait") === "0"
            ? "poll"
            : "long-poll",
        );
        return polls >= decideAt
          ? approved()
          : HttpResponse.json({ status: "pending" });
      }),
    );
    return () => polls;
  };
  const decision = {
    kind: "decided",
    decision: { requestId: "req_1", decision: "approve" },
  };

  test("holds no connection open while the hold is paused, and reads the decision once when the API touches the wake file", async () => {
    const polls = answering(2);
    const waiting = sleepingWaiter()(
      "req_1",
      new AbortController().signal,
      inAMinute(),
    );
    await vi.waitFor(() => expect(steps).toEqual(["poll", "pause"]));
    // nothing is polled while the sprite may sleep, however long it does
    await new Promise((r) => setTimeout(r, 100));
    expect(polls()).toBe(1);
    writeFileSync(wakeFile, "");
    expect(await waiting).toEqual(decision);
    expect(polls()).toBe(2);
    expect(steps).toEqual(["poll", "pause", "poll", "resume"]);
  });

  test("a touch that landed before the runner began to watch is not missed", async () => {
    answering(2);
    // the file is removed when the wait begins, so touch it in the pause, which is after the first look
    const touchingHold = {
      pause: async () => {
        steps.push("pause");
        writeFileSync(wakeFile, "");
      },
      resume: hold.resume,
    };
    const waiter = createDecisionWaiter({
      ...options,
      sleeping: { hold: touchingHold, wakeFile, recheckMs: 60_000 },
    });
    expect(
      await waiter("req_1", new AbortController().signal, inAMinute()),
    ).toEqual(decision);
  });

  test("looks again by itself every recheck, a short request each time and never a held one", async () => {
    const polls = answering(4);
    expect(
      await sleepingWaiter(20)(
        "req_1",
        new AbortController().signal,
        inAMinute(),
      ),
    ).toEqual(decision);
    expect(polls()).toBe(4);
    expect(steps.filter((s) => s === "long-poll")).toEqual([]);
    expect(steps.filter((s) => s === "pause")).toHaveLength(1);
    expect(steps.at(-1)).toBe("resume");
  });

  test("a decision already stored never lets the sprite sleep", async () => {
    answering(1);
    expect(
      await sleepingWaiter()(
        "req_1",
        new AbortController().signal,
        inAMinute(),
      ),
    ).toEqual(decision);
    expect(steps).toEqual(["poll"]);
  });

  test("a request cut after the wake is asked again, and the decision still comes once", async () => {
    let polls = 0;
    server.use(
      http.get(url, () => {
        polls++;
        if (polls === 1) return HttpResponse.json({ status: "pending" });
        if (polls === 2) return HttpResponse.error();
        return approved();
      }),
    );
    const waiting = sleepingWaiter()(
      "req_1",
      new AbortController().signal,
      inAMinute(),
    );
    await vi.waitFor(() => expect(steps).toEqual(["pause"]));
    writeFileSync(wakeFile, "");
    expect(await waiting).toEqual(decision);
    expect(polls).toBe(3);
    expect(steps).toEqual(["pause", "resume"]);
  });

  test.each([
    ["a stop", "stop"],
    ["the deadline", "deadline"],
  ] as const)("%s ends the wait and takes the hold again", async (_, how) => {
    answering(Number.POSITIVE_INFINITY);
    const controller = new AbortController();
    const waiting = sleepingWaiter()(
      "req_1",
      controller.signal,
      how === "deadline" ? Date.now() + 50 : inAMinute(),
    );
    await vi.waitFor(() => expect(steps).toContain("pause"));
    if (how === "stop") {
      controller.abort(new Error("stopped"));
      await expect(waiting).rejects.toThrow("stopped");
    } else {
      expect(await waiting).toEqual({ kind: "expired" });
    }
    expect(steps.at(-1)).toBe("resume");
  });
});

describe("a sleeping wait with other work on the session", () => {
  let dir: string;
  let wakeFile: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "runner-wake-"));
    wakeFile = join(dir, "run_1.wake");
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  /** A hold that logs each pause and resume; its pause lasts until `pauseLands` while `slowPause` is set. */
  const recordingHold = () => {
    const steps: string[] = [];
    let land = () => {};
    const hold = {
      steps,
      slowPause: false,
      pauseLands: () => land(),
      pause: async () => {
        steps.push("pause");
        if (hold.slowPause)
          await new Promise<void>((resolve) => {
            land = () => resolve();
          });
        steps.push("paused");
      },
      resume: async () => {
        steps.push("resume");
      },
    };
    return hold;
  };
  const quietHeartbeat = () => createHeartbeat({ beat: () => {} });
  /** Pending until the `decideAt`th look; each look is a short request. */
  const pendingUntil = (decideAt: number) => {
    let polls = 0;
    server.use(
      http.get(url, () => {
        polls++;
        return polls >= decideAt
          ? approved()
          : HttpResponse.json({ status: "pending" });
      }),
    );
    return () => polls;
  };
  const waiterOf = (
    hold: ReturnType<typeof recordingHold>,
    recheckMs = 60_000,
  ) =>
    createDecisionWaiter({
      ...options,
      sleeping: { hold, wakeFile, recheckMs },
    });
  const touch = () => writeFileSync(wakeFile, "");
  const signal = () => new AbortController().signal;

  test.each([
    [
      "a call in flight",
      (h: ReturnType<typeof quietHeartbeat>) => h.started("t1", "Bash"),
    ],
    [
      "a background task",
      (h: ReturnType<typeof quietHeartbeat>) =>
        h.setBackground([{ taskId: "b1", taskType: "local_bash" }]),
    ],
  ])("a wait while %s runs never lets the sprite sleep", async (_, busy) => {
    const heartbeat = quietHeartbeat();
    busy(heartbeat);
    pendingUntil(2);
    const hold = recordingHold();
    const waiting = waiterOf(hold)(
      "req_1",
      signal(),
      inAMinute(),
      heartbeat.liveWork(),
    );
    // the hold stays; the wake file still ends the wait
    await new Promise((r) => setTimeout(r, 50));
    touch();
    expect((await waiting).kind).toBe("decided");
    expect(hold.steps).toEqual([]);
    heartbeat.stop();
  });

  test("a wait with nothing else running lets the sprite sleep, and takes the hold back when it ends", async () => {
    const heartbeat = quietHeartbeat();
    pendingUntil(2);
    const hold = recordingHold();
    const waiting = waiterOf(hold)(
      "req_1",
      signal(),
      inAMinute(),
      heartbeat.liveWork(),
    );
    await vi.waitFor(() => expect(hold.steps).toEqual(["pause", "paused"]));
    touch();
    expect((await waiting).kind).toBe("decided");
    expect(hold.steps).toEqual(["pause", "paused", "resume"]);
    heartbeat.stop();
  });

  test("the call a wait is for is not other work: its wait still lets the sprite sleep", async () => {
    const heartbeat = quietHeartbeat();
    // the agent's own publish call, running while the person is asked
    heartbeat.started("publish", "Bash");
    pendingUntil(2);
    const hold = recordingHold();
    const waiting = waiterOf(hold)(
      "req_1",
      signal(),
      inAMinute(),
      heartbeat.liveWork("publish"),
    );
    await vi.waitFor(() => expect(hold.steps).toEqual(["pause", "paused"]));
    touch();
    await waiting;
    heartbeat.stop();
  });

  test("work starting mid-wait takes the hold back, and neither the wake nor the recheck pauses it again once that work ends", async () => {
    const heartbeat = quietHeartbeat();
    const polls = pendingUntil(6);
    const hold = recordingHold();
    // rechecks every 20 ms, so several land after the work has ended
    const waiting = waiterOf(hold, 20)(
      "req_1",
      signal(),
      inAMinute(),
      heartbeat.liveWork(),
    );
    await vi.waitFor(() => expect(hold.steps).toEqual(["pause", "paused"]));
    heartbeat.setBackground([{ taskId: "b1", taskType: "local_agent" }]);
    await vi.waitFor(() =>
      expect(hold.steps).toEqual(["pause", "paused", "resume"]),
    );
    heartbeat.setBackground([]);
    touch();
    expect((await waiting).kind).toBe("decided");
    expect(polls()).toBe(6);
    expect(hold.steps).toEqual(["pause", "paused", "resume"]);
    heartbeat.stop();
  });

  test("work starting while the pause is still deleting the task takes the hold back after the pause lands", async () => {
    const heartbeat = quietHeartbeat();
    pendingUntil(2);
    const hold = recordingHold();
    hold.slowPause = true;
    const waiting = waiterOf(hold)(
      "req_1",
      signal(),
      inAMinute(),
      heartbeat.liveWork(),
    );
    await vi.waitFor(() => expect(hold.steps).toEqual(["pause"]));
    heartbeat.started("t1", "Bash");
    await new Promise((r) => setTimeout(r, 10));
    expect(hold.steps).toEqual(["pause"]);
    hold.pauseLands();
    await vi.waitFor(() =>
      expect(hold.steps).toEqual(["pause", "paused", "resume"]),
    );
    touch();
    await waiting;
    expect(hold.steps).toEqual(["pause", "paused", "resume"]);
    heartbeat.stop();
  });

  test("work changing after the wait ended touches the hold no more", async () => {
    const heartbeat = quietHeartbeat();
    pendingUntil(2);
    const hold = recordingHold();
    const waiting = waiterOf(hold)(
      "req_1",
      signal(),
      inAMinute(),
      heartbeat.liveWork(),
    );
    await vi.waitFor(() => expect(hold.steps).toEqual(["pause", "paused"]));
    touch();
    await waiting;
    heartbeat.started("t1", "Bash");
    await new Promise((r) => setTimeout(r, 10));
    expect(hold.steps).toEqual(["pause", "paused", "resume"]);
    heartbeat.stop();
  });

  test("overlapping waits pause once and resume when the last ends, whichever order they settle in", async () => {
    server.use(
      http.get("https://api.test/internal/runs/run_1/requests/:id", () =>
        HttpResponse.json({ status: "pending" }),
      ),
    );
    const hold = recordingHold();
    const waiter = waiterOf(hold);
    const first = waiter("req_1", signal(), Date.now() + 300);
    const second = waiter("req_2", signal(), Date.now() + 600);
    await vi.waitFor(() => expect(hold.steps).toEqual(["pause", "paused"]));
    expect((await first).kind).toBe("expired");
    // the second is still waiting, so the hold stays let go
    expect(hold.steps).toEqual(["pause", "paused"]);
    expect((await second).kind).toBe("expired");
    expect(hold.steps).toEqual(["pause", "paused", "resume"]);
  });
});
