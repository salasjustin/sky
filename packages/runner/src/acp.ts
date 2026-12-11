/**
 * The Agent Client Protocol client the ACP runtimes share (`fx.ts`, `agy.ts`): one agent process
 * and its JSON-RPC 2.0 over stdio, newline-delimited, plus the reply to `session/request_permission`.
 */
import type { ChildProcess } from "node:child_process";
import { createInterface } from "node:readline";

/** The ACP protocol version Sky speaks. */
export const ACP_PROTOCOL_VERSION = 1;

export const messageOf = (error: unknown) =>
  error instanceof Error ? error.message : String(error);
export const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);
export const textOf = (value: unknown): string | undefined =>
  typeof value === "string" ? value : undefined;

/** A JSON-RPC error reply, from the agent to a request of the runner's, or the runner's to one of its. */
export class AcpError extends Error {
  constructor(
    readonly code: number,
    message: string,
  ) {
    super(message);
  }
}

/** The agent didn't answer a request within its time. */
export class AcpTimeoutError extends Error {}

type Pending = {
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
};

/**
 * One ACP agent process (`fx acp`, `agy acp`) and its JSON-RPC: one JSON message per line each way. Requests the agent sends go to
 * `onRequest`, whose result or thrown error is the answer; notifications go to `onNotification`. A line
 * that isn't a JSON-RPC message is warned of and dropped, never fatal.
 */
export class AcpConnection {
  onNotification: (method: string, params: unknown) => void = () => {};
  onRequest: (id: string, method: string, params: unknown) => Promise<unknown> =
    async (_id, method) => {
      throw new AcpError(-32601, `no handler for ${method}`);
    };
  /** Resolves when the process exits, with the tail of what it wrote on stderr. */
  readonly exited: Promise<{ status: "exited"; error: string }>;
  private nextId = 1;
  private readonly pending = new Map<number, Pending>();
  private stderr = "";

  constructor(
    private readonly child: ChildProcess,
    private readonly warn: (message: string) => void,
    /** What the agent is called in a warning or an error. */
    private readonly label = "fx",
  ) {
    this.exited = new Promise((resolveExit) => {
      const done = (detail: string) => {
        const error = `${detail}${this.stderr ? `: ${this.stderr.slice(-500).trim()}` : ""}`;
        for (const call of this.pending.values()) call.reject(new Error(error));
        this.pending.clear();
        resolveExit({ status: "exited", error });
      };
      child.once("exit", (code, signal) =>
        done(`exit ${code ?? signal ?? "unknown"}`),
      );
      child.once("error", (error) => done(error.message));
      // a write after the process died is an EPIPE here, which would otherwise crash the runner
      child.stdin?.on("error", (error) => done(`stdin: ${error.message}`));
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      this.stderr = (this.stderr + chunk.toString()).slice(-4_000);
    });
    // a line can hold a whole command's output: no length cap
    if (child.stdout)
      createInterface({
        input: child.stdout,
        crlfDelay: Number.POSITIVE_INFINITY,
      }).on("line", (line) => this.receive(line));
  }

  request(
    method: string,
    params?: unknown,
    options: { timeoutMs?: number; signal?: AbortSignal } = {},
  ): Promise<unknown> {
    const id = this.nextId++;
    return new Promise((resolveCall, rejectCall) => {
      let timer: NodeJS.Timeout | undefined;
      const onAbort = () =>
        settle(() => rejectCall(new Error(String(options.signal?.reason))));
      const settle = (fn: () => void) => {
        clearTimeout(timer);
        options.signal?.removeEventListener("abort", onAbort);
        this.pending.delete(id);
        fn();
      };
      this.pending.set(id, {
        resolve: (value) => settle(() => resolveCall(value)),
        reject: (error) => settle(() => rejectCall(error)),
      });
      if (options.timeoutMs)
        timer = setTimeout(
          () =>
            settle(() =>
              rejectCall(
                new AcpTimeoutError(
                  `${this.label} didn't answer ${method} within ${options.timeoutMs} ms`,
                ),
              ),
            ),
          options.timeoutMs,
        );
      if (options.signal?.aborted) return onAbort();
      options.signal?.addEventListener("abort", onAbort, { once: true });
      this.send({ id, method, ...(params !== undefined && { params }) });
    });
  }

  notify(method: string, params?: unknown): void {
    this.send({ method, ...(params !== undefined && { params }) });
  }

  /** Ends the process: closes its stdin, then SIGTERM, then SIGKILL 5 s later if it is still running. */
  async close(): Promise<void> {
    const child = this.child;
    if (child.exitCode !== null || child.signalCode !== null) return;
    child.stdin?.end();
    child.kill("SIGTERM");
    const timer = setTimeout(() => child.kill("SIGKILL"), 5_000);
    await this.exited;
    clearTimeout(timer);
  }

  private send(message: object): void {
    if (!this.child.stdin?.writable) return;
    this.child.stdin.write(
      `${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`,
    );
  }

  private receive(line: string): void {
    if (!line.trim()) return;
    let message: unknown;
    try {
      message = JSON.parse(line);
    } catch {
      this.warn(
        `${this.label} wrote a line that isn't JSON: ${line.slice(0, 200)}`,
      );
      return;
    }
    if (!isRecord(message)) {
      this.warn(
        `${this.label} wrote a JSON line that isn't a message: ${line.slice(0, 200)}`,
      );
      return;
    }
    const { id, method, params } = message;
    const validId = typeof id === "number" || typeof id === "string";
    if (method === undefined) {
      const call = typeof id === "number" ? this.pending.get(id) : undefined;
      if (!call) {
        if (!validId)
          this.warn(
            `${this.label} wrote a message with no method and no id: ${line.slice(0, 200)}`,
          );
        return;
      }
      const error = message.error;
      if (isRecord(error))
        call.reject(
          new AcpError(
            typeof error.code === "number" ? error.code : -32603,
            textOf(error.message) ?? `error ${String(error.code ?? "")}`,
          ),
        );
      else call.resolve(message.result);
      return;
    }
    if (typeof method !== "string") {
      this.warn(
        `${this.label} wrote a message whose method isn't a string: ${line.slice(0, 200)}`,
      );
      return;
    }
    if (!validId) {
      this.onNotification(method, params);
      return;
    }
    void this.onRequest(String(id), method, params).then(
      (result) => this.send({ id, result }),
      (error: unknown) =>
        this.send({
          id,
          error: {
            code: error instanceof AcpError ? error.code : -32603,
            message: messageOf(error),
          },
        }),
    );
  }
}

/** One option of a `session/request_permission`: the id to answer with and what it does. */
export type PermissionOption = { optionId: string; kind: string };

/** The reply to `session/request_permission`: the `allow_once` or `reject_once` option, or the call cancelled. Never `allow_always`. */
export function permissionReply(
  options: readonly PermissionOption[],
  verdict: "allow" | "reject" | "cancel",
): {
  outcome: { outcome: "selected"; optionId: string } | { outcome: "cancelled" };
} {
  const kind = verdict === "allow" ? "allow_once" : "reject_once";
  const chosen =
    verdict === "cancel" ? undefined : options.find((o) => o.kind === kind);
  // an allow with no `allow_once` to pick is a refusal, never a stronger grant
  if (!chosen) {
    const refuse =
      verdict === "allow"
        ? options.find((o) => o.kind === "reject_once")
        : undefined;
    return refuse
      ? { outcome: { outcome: "selected", optionId: refuse.optionId } }
      : { outcome: { outcome: "cancelled" } };
  }
  return { outcome: { outcome: "selected", optionId: chosen.optionId } };
}
