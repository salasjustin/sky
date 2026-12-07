import { existsSync, type FSWatcher, rmSync, watch } from "node:fs";
import { basename, dirname } from "node:path";
import { Decision } from "@sky/shared";
import { z } from "zod";
import type { LiveWork } from "./heartbeat.js";
import { isTransient, RetryError, type RetryTiming, retry } from "./retry.js";

export type DecisionOutcome =
  | { kind: "decided"; decision: Decision }
  /** The API stopped or failed the run, and has already recorded how it ended. */
  | { kind: "run_ended" }
  /** The API holds no such request: the waiting event never landed. */
  | { kind: "lost" }
  /** The deadline passed with the API answering, and nobody deciding. */
  | { kind: "expired" };

/**
 * Waits until `deadline` (epoch ms) for the person's decision on `requestId`; rejects with
 * `signal.reason` once it aborts, with an "API unreachable" error when the deadline passes with
 * the API failing, and with a "decision poll failed" error on a status retrying won't change.
 */
export type AwaitDecision = (
  requestId: string,
  signal: AbortSignal,
  deadline: number,
  /** What else the session has running while it waits; read by a sleeping wait, which keeps the hold while it is busy. */
  work?: LiveWork,
) => Promise<DecisionOutcome>;

const Reply = z.discriminatedUnion("status", [
  z.object({ status: z.literal("pending") }),
  z.object({ status: z.literal("decided"), decision: Decision }),
]);

const ErrorBody = z.object({ error: z.object({ code: z.string() }) });

/** How often a sleeping wait looks for its decision on its own, while the sprite happens to be awake. */
export const RECHECK_MS = 120_000;

/**
 * What lets the sprite sleep through a wait: no connection stays open (whether an open outbound one
 * counts as activity is not documented), and the hold is let go for it while the session has nothing
 * else running. `wakeFile` is touched by the
 * API's exec when it stores the decision. A stop, an archive or a timeout is a signal to the runner,
 * whose exec wakes the sprite.
 */
export type SleepingWait = {
  hold: { pause: () => Promise<void>; resume: () => Promise<void> };
  wakeFile: string;
  recheckMs?: number;
};

type Poll = DecisionOutcome | { kind: "pending" };

/**
 * Resolves once `file` exists, `ms` pass, or `signal` aborts (rejecting with its reason). The file is
 * watched through its directory, and looked for after the watch starts, so a touch that landed first
 * is not missed. The timer is the safety net where a watch event is lost.
 */
function fileOrTimer(
  file: string,
  ms: number,
  signal: AbortSignal,
): Promise<void> {
  return new Promise((resolve, reject) => {
    let watcher: FSWatcher | undefined;
    let timer: NodeJS.Timeout | undefined;
    const done = (error?: unknown) => {
      clearTimeout(timer);
      watcher?.close();
      signal.removeEventListener("abort", onAbort);
      if (error === undefined) resolve();
      else reject(error);
    };
    const onAbort = () => done(signal.reason ?? new Error("aborted"));
    if (signal.aborted) return onAbort();
    signal.addEventListener("abort", onAbort, { once: true });
    timer = setTimeout(() => done(), Math.max(0, ms));
    try {
      watcher = watch(dirname(file), (_event, name) => {
        if (name === basename(file)) done();
      });
      watcher.on("error", () => {});
    } catch {
      // no watch (a missing directory): the timer alone looks again
    }
    if (existsSync(file)) done();
  });
}

/**
 * Asks the API for a decision. With no `sleeping`, it long-polls: `pending` is asked again at once
 * (the API holds each poll open); a dropped connection, a transient status, or a poll still
 * unanswered at `pollTimeoutMs` is asked again after a backoff. The timeout sits past the API's
 * hold: a sprite pause can leave a poll's connection dead with nothing on this side to say so.
 *
 * With `sleeping`, the first look answers at once and nothing is held open after it. A request still
 * open then lets the sprite sleep, by pausing the hold, only if the wait's `work` is idle: a sleeping
 * sprite freezes every process and drops its connections, so another tool call or a live background
 * task keeps the hold. Work starting mid-wait takes it again, and it stays held until the wait ends
 * even if that work ends first, so the wake and the recheck never pause it a second time. The runner
 * looks again, in one short request, when the API touches `wakeFile` and every `recheckMs` its timer
 * gets to run, until the decision is read once; a paused hold is taken again however the wait ends.
 * A wait given no `work` is taken to have nothing else running. Waits that overlap pause the hold once
 * and take it again when the last ends; the sessions queue their waits, so only another caller
 * overlaps them.
 */
export function createDecisionWaiter(
  options: RetryTiming & {
    apiBaseUrl: string;
    agentToken: string;
    runId: string;
    pollTimeoutMs?: number;
    sleeping?: SleepingWait;
  },
): AwaitDecision {
  const pollTimeoutMs = options.pollTimeoutMs ?? 60_000;
  const now = options.now ?? Date.now;
  const poll = async (
    requestId: string,
    signal: AbortSignal,
    deadline: number,
    held: boolean,
  ): Promise<Poll> => {
    const url = new URL(
      `/internal/runs/${options.runId}/requests/${requestId}`,
      options.apiBaseUrl,
    );
    if (!held) url.searchParams.set("wait", "0");
    try {
      return await retry<Poll>(
        async (_attempt, cut) => {
          const res = await fetch(url, {
            headers: { authorization: `Bearer ${options.agentToken}` },
            signal: cut,
          });
          const body = parseJson(await res.text());
          if (res.status === 200) {
            const reply = Reply.safeParse(body);
            if (!reply.success) return { retry: "unreadable reply" };
            if (reply.data.status === "decided")
              return {
                done: { kind: "decided", decision: reply.data.decision },
              };
            return held ? { again: true } : { done: { kind: "pending" } };
          }
          if (res.status === 404) return { done: { kind: "lost" } };
          if (
            res.status === 401 &&
            ErrorBody.safeParse(body).data?.error.code === "run_ended"
          )
            return { done: { kind: "run_ended" } };
          const failure = `HTTP ${res.status}`;
          return isTransient(res.status)
            ? { retry: failure }
            : { fail: `decision poll failed: ${failure}` };
        },
        {
          sleep: options.sleep,
          random: options.random,
          now: options.now,
          deadline,
          attemptTimeoutMs: pollTimeoutMs,
          signal,
        },
      );
    } catch (error) {
      if (!(error instanceof RetryError)) throw error;
      if (error.why === "final") throw new Error(error.lastFailure);
      if (error.lastFailure === undefined) return { kind: "expired" };
      throw new Error(
        `API unreachable while waiting for request ${requestId}: ${error.lastFailure}`,
      );
    }
  };

  const { sleeping } = options;
  let waiting = 0;
  let paused = false;
  // work was live during an open wait: no wait pauses the hold again until they have all ended
  let keepHeld = false;
  // pause and resume run one at a time, in call order: a resume asked for while the pause is still
  // deleting the task lands after it, not before
  let order: Promise<void> = Promise.resolve();
  const inOrder = (step: () => Promise<void>) => {
    const done = order.then(step);
    order = done.catch(() => {});
    return done;
  };
  const resume = () => {
    paused = false;
    return inOrder(() => (sleeping as SleepingWait).hold.resume());
  };
  return async (requestId, signal, deadline, work) => {
    if (!sleeping)
      return (await poll(requestId, signal, deadline, true)) as DecisionOutcome;
    // before the look, so a touch after it starts the next one
    const forget = () => rmSync(sleeping.wakeFile, { force: true });
    forget();
    const first = await poll(requestId, signal, deadline, false);
    if (first.kind !== "pending") return first;
    waiting++;
    const workStarted = () => {
      if (!work?.busy()) return;
      keepHeld = true;
      if (paused) void resume().catch(() => {});
    };
    const unsubscribe = work?.onChange(workStarted);
    try {
      if (work?.busy()) keepHeld = true;
      if (!paused && !keepHeld && !signal.aborted) {
        paused = true;
        await inOrder(() => sleeping.hold.pause());
      }
      for (;;) {
        const left = deadline - now();
        if (left <= 0) return { kind: "expired" };
        await fileOrTimer(
          sleeping.wakeFile,
          Math.min(sleeping.recheckMs ?? RECHECK_MS, left),
          signal,
        );
        forget();
        const next = await poll(requestId, signal, deadline, false);
        if (next.kind !== "pending") return next;
      }
    } finally {
      unsubscribe?.();
      waiting--;
      if (waiting === 0) {
        keepHeld = false;
        if (paused) await resume();
      }
    }
  };
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}
