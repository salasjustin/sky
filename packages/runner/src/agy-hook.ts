import net from "node:net";

/*
 * The command agy's PreToolUse hook runs: `runner.mjs agy-hook`, a thin client of the run's runner, as
 * `publish` and `sync` are. agy runs its own tools and, over ACP, asks nobody (see `agy-gate.ts`), so
 * every tool call it is about to run reaches this command first, with the call on stdin. This command
 * holds the call while the runner decides it by the environment's approval policy and, when the policy
 * holds the call, the person; it answers agy on stdout with `{"decision":"allow"}` or
 * `{"decision":"deny","reason":…}`.
 *
 * Fail closed: agy reads a hook that fails, or runs past its timeout, as no hook at all, so every path
 * here that isn't an `allow` from the runner prints a `deny` and exits 0. This file imports nothing of
 * the runner's own, so the hook starts fast and a test can run it as it is.
 */

/** The env var agy's hook finds the run's gate socket in; the runner puts it in the env it starts agy with. */
export const AGY_GATE_SOCKET_ENV = "SKY_AGY_GATE_SOCKET";
/** The env var the hook reads its deadline from, in milliseconds; the runner sets it beside the socket. */
export const AGY_GATE_DEADLINE_ENV = "SKY_AGY_GATE_DEADLINE_MS";

/** What the hook asks the runner: the tool agy is about to run, and its input as agy gave it. */
export type GateRequest = { toolName: string; toolInput: unknown };

/** The runner's answer. */
export type GateReply =
  | { decision: "allow" }
  | { decision: "deny"; reason: string };

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

/**
 * The tool and input a PreToolUse hook's stdin names: `{toolCall: {name, args}}` as agy's hook docs give
 * it, or the top-level names Claude Code gives them.
 */
export function gateRequestOf(stdin: string): GateRequest | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(stdin);
  } catch {
    return undefined;
  }
  if (!isRecord(parsed)) return undefined;
  const call = isRecord(parsed.toolCall) ? parsed.toolCall : {};
  const name = [call.name, parsed.tool_name, parsed.toolName, parsed.tool].find(
    (v) => typeof v === "string" && v !== "",
  );
  if (typeof name !== "string") return undefined;
  const input = [
    call.args,
    parsed.tool_input,
    parsed.toolInput,
    parsed.input,
    parsed.arguments,
  ].find((v) => v !== undefined);
  // an input that isn't an object goes on as it is: the gate refuses a command or path it can't read
  return { toolName: name, toolInput: input === undefined ? {} : input };
}

type Io = { stdout: (s: string) => void };

/**
 * How long the hook waits when it is given no usable deadline: below the shortest timeout the runner
 * writes to agy's `hooks.json` (`agy.ts`, at least 121 s), so the hook still answers before agy gives up
 * on it.
 */
export const AGY_HOOK_DEFAULT_DEADLINE_MS = 60_000;

const TIMED_OUT: GateReply = {
  decision: "deny",
  reason:
    "Sky didn't get an answer before this hook's time limit, so the call was not run",
};

/** Asks the runner at `socketPath` and resolves to its answer; a closed socket is a denial, and so is `stop`. */
function ask(
  socketPath: string,
  request: GateRequest,
  stop: AbortSignal,
): Promise<GateReply> {
  return new Promise<GateReply>((resolve) => {
    const socket = net.createConnection(socketPath);
    socket.setEncoding("utf8");
    let received = "";
    let settled = false;
    const done = (reply: GateReply) => {
      if (settled) return;
      settled = true;
      stop.removeEventListener("abort", stopped);
      socket.destroy();
      resolve(reply);
    };
    // the runner sees the socket close and withdraws what it asked the person
    const stopped = () => done(TIMED_OUT);
    stop.addEventListener("abort", stopped, { once: true });
    if (stop.aborted) stopped();
    socket.on("connect", () => socket.write(`${JSON.stringify(request)}\n`));
    socket.on("data", (chunk: string) => {
      received += chunk;
      const end = received.indexOf("\n");
      if (end < 0) return;
      try {
        const reply: unknown = JSON.parse(received.slice(0, end));
        if (isRecord(reply) && reply.decision === "allow")
          return done({ decision: "allow" });
        done({
          decision: "deny",
          reason:
            isRecord(reply) &&
            typeof reply.reason === "string" &&
            reply.reason !== ""
              ? reply.reason
              : "Sky's runner sent an answer it couldn't use, so the call was not run",
        });
      } catch {
        done({
          decision: "deny",
          reason:
            "Sky's runner sent an unreadable answer, so the call was not run",
        });
      }
    });
    socket.on("error", (error: NodeJS.ErrnoException) =>
      done({
        decision: "deny",
        reason: `Sky's runner can't be reached (${error.code ?? error.message}), so the call was not run`,
      }),
    );
    socket.on("close", () =>
      done({
        decision: "deny",
        reason:
          "Sky's runner closed the connection without an answer, so the call was not run",
      }),
    );
  });
}

/** A deadline as given, or the default when it is missing, not a number, or not above zero. */
export function hookDeadlineOf(value: string | undefined): number {
  const ms = Number(value);
  // setTimeout fires at once for anything past 2^31-1 ms
  return Number.isFinite(ms) && ms > 0
    ? Math.min(ms, 2 ** 31 - 1)
    : AGY_HOOK_DEFAULT_DEADLINE_MS;
}

type Stdin = AsyncIterable<string | Buffer> | Iterable<string | Buffer>;

/** Reads the call from `stdin` and asks the runner; what it can't read or ask is a denial. */
async function decide(
  env: NodeJS.ProcessEnv,
  stdin: Stdin,
  stop: AbortSignal,
): Promise<GateReply> {
  let text = "";
  try {
    for await (const chunk of stdin) text += chunk.toString();
  } catch {
    // a payload that can't be read is one that can't be judged
  }
  if (stop.aborted) return TIMED_OUT;
  const request = gateRequestOf(text);
  if (!request)
    return {
      decision: "deny",
      reason:
        "Sky couldn't read the tool call agy sent its hook, so the call was not run",
    };
  const socketPath = env[AGY_GATE_SOCKET_ENV];
  if (!socketPath)
    return {
      decision: "deny",
      reason: `${AGY_GATE_SOCKET_ENV} is not in the hook's environment, so there is no runner to ask and the call was not run`,
    };
  return ask(socketPath, request, stop);
}

/** Lets go of a stdin agy still holds open, which would keep this process, and so agy, waiting. */
function release(stdin: Stdin) {
  if ("destroy" in stdin && typeof stdin.destroy === "function")
    stdin.destroy();
}

/**
 * `runner.mjs agy-hook`: reads the PreToolUse payload from `stdin`, asks the run's runner and prints
 * the decision. Always exits 0 with one decision on stdout: an exit status agy reads as a failed hook
 * would let the call through. One deadline, `AGY_GATE_DEADLINE_ENV` from the env agy runs it with,
 * covers the whole hook, the stdin read included, because agy reads a hook past its own timeout as no
 * hook and runs the call.
 */
export async function agyHookMain(
  _argv: string[],
  env: NodeJS.ProcessEnv,
  stdin: Stdin,
  io: Io,
): Promise<number> {
  const deadlineMs = hookDeadlineOf(env[AGY_GATE_DEADLINE_ENV]);
  const stop = new AbortController();
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<GateReply>((resolve) => {
    timer = setTimeout(() => resolve(TIMED_OUT), deadlineMs);
  });
  const reply = await Promise.race([decide(env, stdin, stop.signal), late]);
  clearTimeout(timer);
  stop.abort();
  io.stdout(`${JSON.stringify(reply)}\n`);
  release(stdin);
  return 0;
}
