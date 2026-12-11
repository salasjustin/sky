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
    for (const text of ["", "not json", "[1]", "{}", '{"tool_name":""}'])
      expect(gateRequestOf(text)).toBeUndefined();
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
    new Promise<void>((resolve) => {
      server = net.createServer((socket) => {
        let buf = "";
        socket.on("data", (d) => {
          buf += d;
          if (buf.includes("\n")) onRequest(buf.trim(), socket);
        });
        socket.on("error", () => {});
      });
      server.listen(socketPath, resolve);
    });
  const hook = async (
    stdin: string,
    env: NodeJS.ProcessEnv = { [AGY_GATE_SOCKET_ENV]: socketPath },
  ) => {
    let out = "";
    const code = await agyHookMain([], env, [stdin], {
      stdout: (s) => {
        out += s;
      },
    });
    return { code, out: JSON.parse(out) };
  };

  test("prints allow when the runner allows, and sends it the tool and input", async () => {
    let seen = "";
    await listen((line, socket) => {
      seen = line;
      socket.end(`${JSON.stringify({ decision: "allow" })}\n`);
    });
    expect(await hook(payload())).toEqual({
      code: 0,
      out: { decision: "allow" },
    });
    expect(JSON.parse(seen)).toEqual({
      toolName: "run_command",
      toolInput: { CommandLine: "ls" },
    });
  });

  test("prints the runner's denial with its reason", async () => {
    await listen((_line, socket) =>
      socket.end(`${JSON.stringify({ decision: "deny", reason: "no" })}\n`),
    );
    expect(await hook(payload())).toEqual({
      code: 0,
      out: { decision: "deny", reason: "no" },
    });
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
    server?.close();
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
