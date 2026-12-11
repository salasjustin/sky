import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import {
  AGY_GATED_TOOLS,
  agyCallOf,
  hookScriptOf,
  installAgyHook,
  startAgyGate,
} from "./agy-gate.js";
import { fxToolCallOf } from "./fx.js";

describe("agyCallOf", () => {
  const as = (name: string, input: unknown) =>
    fxToolCallOf(agyCallOf(name, input), "/wt");

  test("run_command is a Bash call with its command", () => {
    expect(
      as("run_command", { CommandLine: "git status", Cwd: "/wt" }),
    ).toEqual({
      toolName: "Bash",
      input: { command: "git status" },
      files: [],
    });
    expect(as("run_command", { command: "ls" }).input).toEqual({
      command: "ls",
    });
  });

  test("a run_command with no readable command is a Bash call under its title, which the loop holds", () => {
    expect(as("run_command", {})).toMatchObject({
      toolName: "Bash",
      input: { command: "run_command" },
    });
    expect(as("run_command", "text").toolName).toBe("Bash");
  });

  test("input to a running command is a shell session call, never Bash", () => {
    expect(
      as("send_command_input", { CommandId: "c1", Input: "y" }),
    ).toMatchObject({ toolName: "ShellSession" });
  });

  test("file tools are Write or Edit calls on the absolute path", () => {
    expect(as("write_to_file", { TargetFile: "a/b.txt" })).toMatchObject({
      toolName: "Write",
      files: ["/wt/a/b.txt"],
    });
    expect(as("create_file", { path: "/x/y" })).toMatchObject({
      toolName: "Write",
      files: ["/x/y"],
    });
    for (const tool of ["edit_file", "replace_file_content", "delete_file"])
      expect(as(tool, { AbsolutePath: "/wt/z" })).toMatchObject({
        toolName: "Edit",
        files: ["/wt/z"],
      });
    // no path agy gave: the worktree itself stands in, so the policy holds it
    expect(as("apply_patch", {}).files).toEqual(["/wt"]);
  });

  test("every gated tool maps to something the policy can see", () => {
    for (const tool of AGY_GATED_TOOLS)
      expect(["Bash", "ShellSession", "Write", "Edit"]).toContain(
        as(tool, {}).toolName,
      );
  });
});

describe("startAgyGate", () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "agy-gate-"));
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  const ask = (socketPath: string, line: string) =>
    new Promise<string>((resolve) => {
      const socket = net.createConnection(socketPath);
      let got = "";
      socket.on("connect", () => socket.write(`${line}\n`));
      socket.on("data", (d) => {
        got += d;
      });
      socket.on("close", () => resolve(got.trim()));
    });

  test("answers each request from the judge, a throw and unreadable input as denials", async () => {
    const socketPath = join(dir, "g.sock");
    const gate = await startAgyGate({
      socketPath,
      judge: async ({ toolName }) => {
        if (toolName === "boom") throw new Error("broke");
        return toolName === "ok"
          ? { allow: true }
          : { allow: false, reason: "no" };
      },
    });
    try {
      const call = (toolName: string) =>
        ask(socketPath, JSON.stringify({ toolName, toolInput: {} }));
      expect(JSON.parse(await call("ok"))).toEqual({ decision: "allow" });
      expect(JSON.parse(await call("x"))).toEqual({
        decision: "deny",
        reason: "no",
      });
      expect(JSON.parse(await call("boom")).reason).toMatch(/broke/);
      expect(JSON.parse(await ask(socketPath, "{nope")).decision).toBe("deny");
    } finally {
      await gate.close();
    }
    expect(existsSync(socketPath)).toBe(false);
  });

  test("tells the judge when the hook stopped waiting", async () => {
    const socketPath = join(dir, "g.sock");
    let aborted: Promise<void> | undefined;
    const gate = await startAgyGate({
      socketPath,
      judge: (_call, signal) => {
        aborted = new Promise<void>((resolve) =>
          signal.addEventListener("abort", () => resolve()),
        );
        return new Promise(() => {});
      },
    });
    try {
      const socket = net.createConnection(socketPath);
      await new Promise((r) => socket.on("connect", r));
      socket.write(`${JSON.stringify({ toolName: "x", toolInput: {} })}\n`);
      await new Promise((r) => setTimeout(r, 50));
      socket.destroy();
      await aborted;
    } finally {
      await gate.close();
    }
  });
});

describe("hookScriptOf", () => {
  test("prints the runner's decision, and a denial of its own when the runner prints none", () => {
    const dir = mkdtempSync(join(tmpdir(), "agy-script-"));
    try {
      const run = (runnerScript: string) => {
        const script = join(dir, "hook.sh");
        writeFileSync(
          script,
          hookScriptOf({ execPath: process.execPath, script: runnerScript }, 5),
          { mode: 0o700 },
        );
        return execFileSync(script, { encoding: "utf8", input: "{}" });
      };
      const fine = join(dir, "fine.mjs");
      writeFileSync(fine, 'process.stdout.write(\'{"decision":"allow"}\\n\')');
      expect(JSON.parse(run(fine))).toEqual({ decision: "allow" });
      // a runner that is missing, or crashes, or prints something else: still a denial, still exit 0
      expect(JSON.parse(run(join(dir, "missing.mjs"))).decision).toBe("deny");
      const crash = join(dir, "crash.mjs");
      writeFileSync(crash, "process.exit(3)");
      expect(JSON.parse(run(crash)).decision).toBe("deny");
      const noise = join(dir, "noise.mjs");
      writeFileSync(noise, 'console.log("hello")');
      expect(JSON.parse(run(noise)).decision).toBe("deny");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("installAgyHook", () => {
  let home: string;
  const config = () => join(home, ".gemini", "config");
  const install = (runId: string, extra: { script?: string } = {}) =>
    installAgyHook({
      home,
      runId,
      runner: {
        execPath: process.execPath,
        script: extra.script ?? "/opt/sky/runner.mjs",
      },
      timeoutSeconds: 100,
      deadlineMs: 50_000,
    });
  const hooks = () =>
    JSON.parse(readFileSync(join(config(), "hooks.json"), "utf8"));

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), "agy-install-"));
  });
  afterEach(() => rmSync(home, { recursive: true, force: true }));

  test("the script is the runner's agy-hook with the deadline baked in, and hooks.json names it", () => {
    const undo = install("run_a");
    const text = readFileSync(join(config(), "sky-agy-gate.sh"), "utf8");
    expect(text).toContain("/opt/sky/runner.mjs' agy-hook --deadline-ms 50000");
    expect(hooks().hooks.PreToolUse).toEqual([
      expect.objectContaining({
        hooks: [
          {
            type: "command",
            command: join(config(), "sky-agy-gate.sh"),
            timeout: 100,
          },
        ],
      }),
    ]);
    undo();
    expect(readdirSync(config())).toEqual([]);
  });

  test("installing twice leaves one group", () => {
    install("run_a");
    install("run_a");
    expect(hooks().hooks.PreToolUse).toHaveLength(1);
  });

  test("while another live run needs the hook, ending one run leaves it in place", () => {
    const first = install("run_a");
    const second = install("run_b");
    first();
    expect(existsSync(join(config(), "sky-agy-gate.sh"))).toBe(true);
    expect(hooks().hooks.PreToolUse).toHaveLength(1);
    second();
    expect(readdirSync(config())).toEqual([]);
  });

  test("a marker left by a run that was killed doesn't keep the hook in place", () => {
    const stale = join(config(), "sky-agy-gate.runs");
    const undo = install("run_a");
    writeFileSync(join(stale, "run_dead"), "2147483646");
    undo();
    expect(readdirSync(config())).toEqual([]);
  });

  test("a hooks.json it can't write, or a runner script it doesn't know, throws and leaves nothing of the run", () => {
    mkdirSync(join(config(), "hooks.json"), { recursive: true });
    expect(() => install("run_a")).toThrow(/hooks\.json/);
    expect(readdirSync(config())).toEqual(["hooks.json"]);
    rmSync(join(config(), "hooks.json"), { recursive: true });
    expect(() => install("run_a", { script: "relative.mjs" })).toThrow(
      /runner's own script path/,
    );
    expect(() =>
      installAgyHook({
        home: "relative/home",
        runId: "r",
        runner: { execPath: process.execPath, script: "/opt/sky/runner.mjs" },
        timeoutSeconds: 1,
        deadlineMs: 1,
      }),
    ).toThrow(/absolute/);
  });
});
