import { mkdtempSync, rmSync } from "node:fs";
import net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import {
  AGY_GATE_DEADLINE_ENV,
  AGY_GATE_SOCKET_ENV,
  agyHookMain,
  gateRequestOf,
  hookDeadlineOf,
} from "./agy-hook.js";

const payload = (extra: object = {}) =>
  JSON.stringify({
    hook_event_name: "PreToolUse",
    tool_name: "run_command",
    tool_input: { CommandLine: "ls" },
    ...extra,
  });

describe("gateRequestOf", () => {
  test("reads the tool and its input from a PreToolUse payload", () => {
    expect(gateRequestOf(payload())).toEqual({
      toolName: "run_command",
      toolInput: { CommandLine: "ls" },
    });
    expect(
      gateRequestOf(JSON.stringify({ toolName: "x", toolInput: { a: 1 } })),
    ).toEqual({ toolName: "x", toolInput: { a: 1 } });
  });

  test("a payload with no tool, or that isn't JSON, is none", () => {
    for (const text of [
      "",
      "not json",
      "[1]",
      "{}",
      '{"tool_name":""}',
      '{"toolCall":{"name":""}}',
      '{"toolCall":{"args":{"a":1}}}',
    ])
      expect(gateRequestOf(text)).toBeUndefined();
  });

  test("reads agy's documented {toolCall: {name, args}}", () => {
    expect(
      gateRequestOf(
        JSON.stringify({
          toolCall: { name: "run_command", args: { CommandLine: "ls" } },
        }),
      ),
    ).toEqual({ toolName: "run_command", toolInput: { CommandLine: "ls" } });
  });

  test("toolCall wins over the top-level names, and a toolCall with no args falls back to them", () => {
    expect(
      gateRequestOf(
        JSON.stringify({
          toolCall: { name: "a", args: { p: 1 } },
          tool_name: "b",
          tool_input: { q: 2 },
        }),
      ),
    ).toEqual({ toolName: "a", toolInput: { p: 1 } });
    expect(
      gateRequestOf(
        JSON.stringify({ toolCall: { name: "a" }, tool_input: { q: 2 } }),
      ),
    ).toEqual({ toolName: "a", toolInput: { q: 2 } });
    expect(gateRequestOf(JSON.stringify({ toolCall: { name: "a" } }))).toEqual({
      toolName: "a",
      toolInput: {},
    });
  });

  test("the tool, input and arguments names are read too", () => {
    expect(
      gateRequestOf(JSON.stringify({ tool: "t", input: { a: 1 } })),
    ).toEqual({ toolName: "t", toolInput: { a: 1 } });
    expect(
      gateRequestOf(JSON.stringify({ tool: "t", arguments: { b: 2 } })),
    ).toEqual({ toolName: "t", toolInput: { b: 2 } });
  });

  test("an input that isn't an object is passed on as it is, for the gate to refuse", () => {
    expect(
      gateRequestOf(
        JSON.stringify({ tool_name: "run_command", tool_input: "ls" }),
      ),
    ).toEqual({ toolName: "run_command", toolInput: "ls" });
    expect(
      gateRequestOf(
        JSON.stringify({ tool_name: "run_command", tool_input: null }),
      ),
    ).toEqual({ toolName: "run_command", toolInput: null });
  });
});

describe("hookDeadlineOf", () => {
  test("a missing, unreadable, zero or negative deadline is the 60 s default", () => {
    for (const value of [
      undefined,
      "",
      "abc",
      "0",
      "-1",
      "-5",
      "NaN",
      "Infinity",
    ])
      expect(hookDeadlineOf(value)).toBe(60_000);
  });

  test("a positive number is the deadline, capped at what setTimeout can hold", () => {
    expect(hookDeadlineOf("250")).toBe(250);
    expect(hookDeadlineOf("120000")).toBe(120_000);
    expect(hookDeadlineOf("99999999999999")).toBe(2 ** 31 - 1);
  });
});

describe("agyHookMain", () => {
  let dir: string;
  let socketPath: string;
  let server: net.Server | undefined;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "agy-hook-"));
    socketPath = join(dir, "gate.sock");
  });
  afterEach(() => {
    server?.close();
    server = undefined;
    rmSync(dir, { recursive: true, force: true });
  });

  const listen = (onRequest: (line: string, socket: net.Socket) => void) =>
    new Promise<void>((resolve, reject) => {
      server = net.createServer((socket) => {
        let buf = "";
        socket.on("data", (d) => {
          buf += d;
          if (buf.includes("\n")) onRequest(buf.trim(), socket);
        });
        socket.on("error", () => {});
      });
      server.once("error", reject);
      server.listen(socketPath, resolve);
    });
  // closed before the next listen on the same path, which would be EADDRINUSE while it lingers
  const stopListening = () =>
    new Promise<void>((resolve) => {
      const closing = server;
      server = undefined;
      if (closing) closing.close(() => resolve());
      else resolve();
    });
  const hook = async (
    stdin: string | AsyncIterable<string>,
    env: NodeJS.ProcessEnv = { [AGY_GATE_SOCKET_ENV]: socketPath },
  ) => {
    let out = "";
    const code = await agyHookMain(
      [],
      env,
      typeof stdin === "string" ? [stdin] : stdin,
      {
        stdout: (s) => {
          out += s;
        },
      },
    );
    return {
      code,
      out: JSON.parse(out),
      lines: out.split("\n").filter((line) => line !== ""),
    };
  };

  test("prints allow when the runner allows, and sends it the tool and input", async () => {
    let seen = "";
    await listen((line, socket) => {
      seen = line;
      socket.end(`${JSON.stringify({ decision: "allow" })}\n`);
    });
    const { code, out } = await hook(payload());
    expect(code).toBe(0);
    expect(out).toEqual({ decision: "allow" });
    expect(JSON.parse(seen)).toEqual({
      toolName: "run_command",
      toolInput: { CommandLine: "ls" },
    });
  });

  test("prints the runner's denial with its reason", async () => {
    await listen((_line, socket) =>
      socket.end(`${JSON.stringify({ decision: "deny", reason: "no" })}\n`),
    );
    const { code, out } = await hook(payload());
    expect(code).toBe(0);
    expect(out).toEqual({ decision: "deny", reason: "no" });
  });

  test("anything but an allow is a denial: an unknown decision, an unreadable answer, a closed socket", async () => {
    await listen((line, socket) => {
      socket.end(
        line.includes('"ls"')
          ? `${JSON.stringify({ decision: "force_ask" })}\n`
          : "garbage\n",
      );
    });
    expect((await hook(payload())).out.decision).toBe("deny");
    expect(
      (await hook(payload({ tool_input: { CommandLine: "pwd" } }))).out,
    ).toMatchObject({
      decision: "deny",
      reason: expect.stringMatching(/unreadable/),
    });
    await stopListening();
    await listen((_l, socket) => socket.destroy());
    expect((await hook(payload())).out.reason).toMatch(/closed the connection/);
  });

  test("no answer before the deadline is a denial, whatever agy's own limit is", async () => {
    await listen(() => {});
    const started = Date.now();
    const { code, out } = await hook(payload(), {
      [AGY_GATE_SOCKET_ENV]: socketPath,
      [AGY_GATE_DEADLINE_ENV]: "100",
    });
    expect(code).toBe(0);
    expect(out).toMatchObject({
      decision: "deny",
      reason: expect.stringMatching(/time limit/),
    });
    expect(Date.now() - started).toBeLessThan(5_000);
  });

  test("a payload whose stdin never ends is a denial at the deadline, as the only decision printed", async () => {
    const never: AsyncIterable<string> = {
      [Symbol.asyncIterator]: () => ({
        next: () => new Promise<IteratorResult<string>>(() => {}),
      }),
    };
    const started = Date.now();
    const { code, out, lines } = await hook(never, {
      [AGY_GATE_SOCKET_ENV]: socketPath,
      [AGY_GATE_DEADLINE_ENV]: "100",
    });
    expect(code).toBe(0);
    expect(lines).toHaveLength(1);
    expect(out).toMatchObject({
      decision: "deny",
      reason: expect.stringMatching(/time limit/),
    });
    expect(Date.now() - started).toBeLessThan(5_000);
  });

  test("a runner that can't be reached, no socket in the env, or an unreadable payload is a denial with exit 0", async () => {
    expect((await hook(payload())).out.reason).toMatch(/can't be reached/);
    expect((await hook(payload(), {})).out.reason).toMatch(
      /SKY_AGY_GATE_SOCKET is not in the hook's environment/,
    );
    expect((await hook("nope")).out.reason).toMatch(
      /couldn't read the tool call/,
    );
  });
});
