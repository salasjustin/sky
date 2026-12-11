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

/** What the hook asks the runner: the tool agy is about to run, and its input as agy gave it. */
export type GateRequest = { toolName: string; toolInput: unknown };

/** The runner's answer. */
export type GateReply =
  | { decision: "allow" }
  | { decision: "deny"; reason: string };

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

/** The tool and input a PreToolUse hook's stdin names, in the names agy (as Claude Code does) gives them. */
export function gateRequestOf(stdin: string): GateRequest | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(stdin);
  } catch {
    return undefined;
  }
  if (!isRecord(parsed)) return undefined;
  const name = [parsed.tool_name, parsed.toolName, parsed.tool].find(
    (v) => typeof v === "string" && v !== "",
  );
  if (typeof name !== "string") return undefined;
  const input = [
    parsed.tool_input,
    parsed.toolInput,
    parsed.input,
    parsed.arguments,
  ].find((v) => v !== undefined);
  return { toolName: name, toolInput: input ?? {} };
}

type Io = { stdout: (s: string) => void };

const deny = (io: Io, reason: string) =>
  io.stdout(`${JSON.stringify({ decision: "deny", reason })}\n`);

/** Asks the runner at `socketPath` and resolves to its answer; a closed socket or a late answer is a denial. */
function ask(
  socketPath: string,
  request: GateRequest,
  deadlineMs: number | undefined,
): Promise<GateReply> {
  return new Promise<GateReply>((resolve) => {
    const socket = net.createConnection(socketPath);
    socket.setEncoding("utf8");
    let received = "";
    let settled = false;
    const done = (reply: GateReply) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.destroy();
      resolve(reply);
    };
    // sooner than agy's own timeout for the hook, which would let the call run; the runner sees the
    // socket close and withdraws what it asked the person
    const timer =
      deadlineMs === undefined
        ? undefined
        : setTimeout(
            () =>
              done({
                decision: "deny",
                reason:
                  "Sky didn't get an answer before this hook's time limit, so the command was not run",
              }),
            deadlineMs,
          );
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
              : "The user denied this call.",
        });
      } catch {
        done({
          decision: "deny",
          reason: "Sky's runner sent an unreadable answer",
        });
      }
    });
    socket.on("error", (error: NodeJS.ErrnoException) =>
      done({
        decision: "deny",
        reason: `Sky's runner can't be reached (${error.code ?? error.message}), so the command was not run`,
      }),
    );
    socket.on("close", () =>
      done({
        decision: "deny",
        reason: "Sky's runner closed the connection without an answer",
      }),
    );
  });
}

/**
 * `runner.mjs agy-hook [--deadline-ms N]`: reads the PreToolUse payload from `stdin`, asks the run's
 * runner and prints the decision. Always exits 0 with a decision on stdout: an exit status agy reads as
 * a failed hook would let the call through.
 */
export async function agyHookMain(
  argv: string[],
  env: NodeJS.ProcessEnv,
  stdin: AsyncIterable<string | Buffer> | Iterable<string | Buffer>,
  io: Io,
): Promise<number> {
  const at = argv.indexOf("--deadline-ms");
  const parsed = at >= 0 ? Number(argv[at + 1]) : undefined;
  const deadlineMs =
    parsed !== undefined && Number.isFinite(parsed) && parsed > 0
      ? parsed
      : undefined;
  let text = "";
  try {
    for await (const chunk of stdin) text += chunk.toString();
  } catch {
    // a payload that can't be read is one that can't be judged
  }
  const request = gateRequestOf(text);
  if (!request) {
    deny(
      io,
      "Sky couldn't read the tool call agy sent its hook, so the command was not run",
    );
    return 0;
  }
  const socketPath = env[AGY_GATE_SOCKET_ENV];
  if (!socketPath) {
    deny(
      io,
      `${AGY_GATE_SOCKET_ENV} is not in the hook's environment, so there is no runner to ask and the command was not run`,
    );
    return 0;
  }
  const reply = await ask(socketPath, request, deadlineMs);
  io.stdout(`${JSON.stringify(reply)}\n`);
  return 0;
}
