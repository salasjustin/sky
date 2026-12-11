import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import {
  AGY_GATED_TOOLS,
  AGY_HOOK_MATCHER,
  AGY_READ_ONLY_TOOLS,
  agyCallOf,
  HookInstallError,
  hookScriptOf,
  installAgyHook,
  isKnownAgyTool,
  startAgyGate,
  unreadableAgyCall,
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

describe("AGY_HOOK_MATCHER", () => {
  const matches = (tool: string) => new RegExp(AGY_HOOK_MATCHER).test(tool);

  test("catches every tool: gated, read-only, new, renamed or reached through MCP", () => {
    for (const tool of [
      ...AGY_GATED_TOOLS,
      ...AGY_READ_ONLY_TOOLS,
      "call_mcp_tool",
      "invoke_subagent",
      "define_subagent",
      "schedule",
      "manage_task",
      "run_command2",
      "Run_Command",
      "mcp__server__tool",
      "something_agy_adds_later",
    ])
      expect(matches(tool)).toBe(true);
  });
});

describe("the read-only tools", () => {
  // the set is answered `allow` with nobody asked, so a name added to it is a name the policy can't hold
  test("are these eight, named as agy names them", () => {
    expect([...AGY_READ_ONLY_TOOLS].sort()).toEqual([
      "code_search",
      "command_status",
      "find_by_name",
      "grep_search",
      "list_dir",
      "view_code_item",
      "view_file",
      "view_file_outline",
    ]);
  });

  test("are none of the tools that run a command or change a file", () => {
    for (const tool of AGY_READ_ONLY_TOOLS)
      expect(AGY_GATED_TOOLS as readonly string[]).not.toContain(tool);
  });

  test("a tool is known when gated or read-only, and a new one is not", () => {
    expect(isKnownAgyTool("run_command")).toBe(true);
    expect(isKnownAgyTool("view_file")).toBe(true);
    for (const tool of ["call_mcp_tool", "invoke_subagent", "schedule", ""])
      expect(isKnownAgyTool(tool)).toBe(false);
  });

  test("the gate allows one at the socket without asking the judge, even while the judge is stuck on another call", async () => {
    const dir = mkdtempSync(join(tmpdir(), "agy-gate-ro-"));
    const socketPath = join(dir, "g.sock");
    const judged: string[] = [];
    // a read that reaches the judge is answered `judged`, so a regression reads as a wrong answer, not a timeout
    const gate = await startAgyGate({
      socketPath,
      judge: ({ toolName }) => {
        judged.push(toolName);
        if (toolName === "run_command") return new Promise(() => {});
        return Promise.resolve({ allow: false as const, reason: "judged" });
      },
    });
    // a held call waits on the judge, and never answers
    const held = net.createConnection(socketPath);
    const ask = (toolName: string) =>
      new Promise<string>((resolve) => {
        const socket = net.createConnection(socketPath);
        let got = "";
        socket.on("connect", () =>
          socket.write(`${JSON.stringify({ toolName, toolInput: {} })}\n`),
        );
        socket.on("data", (d) => {
          got += d;
        });
        socket.on("close", () => resolve(got.trim()));
      });
    try {
      await new Promise((r) => held.on("connect", r));
      held.write(
        `${JSON.stringify({ toolName: "run_command", toolInput: {} })}\n`,
      );
      for (const tool of AGY_READ_ONLY_TOOLS)
        expect(JSON.parse(await ask(tool))).toEqual({ decision: "allow" });
      expect(judged).toEqual(["run_command"]);
    } finally {
      held.destroy();
      await gate.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("unreadableAgyCall", () => {
  test("a run_command with no command names the keys it did have", () => {
    expect(unreadableAgyCall("run_command", {})).toBe(
      "Sky couldn't read the command in agy's run_command call (its input has no keys), so it was not run",
    );
    expect(
      unreadableAgyCall("run_command", { cmd_line: "ls", Cwd: "/wt" }),
    ).toBe(
      `Sky couldn't read the command in agy's run_command call (its input has "cmd_line", "Cwd"), so it was not run`,
    );
    expect(unreadableAgyCall("run_command", { CommandLine: "  " })).toBe(
      `Sky couldn't read the command in agy's run_command call (its input has "CommandLine"), so it was not run`,
    );
  });

  test("a run_command with a command under any name agy uses is readable", () => {
    for (const key of ["CommandLine", "command", "command_line", "cmd"])
      expect(unreadableAgyCall("run_command", { [key]: "ls" })).toBeUndefined();
  });

  test("a file tool with no path names the tool and the keys it did have", () => {
    for (const tool of [
      "write_to_file",
      "write_file",
      "create_file",
      "edit_file",
      "replace_file_content",
      "multi_replace_file_content",
      "apply_patch",
      "delete_file",
    ])
      expect(unreadableAgyCall(tool, { content: "x" })).toBe(
        `Sky couldn't read which file agy's ${tool} call changes (its input has "content"), so it was not run`,
      );
  });

  test("a file tool with a path under any name agy uses is readable", () => {
    for (const key of [
      "TargetFile",
      "AbsolutePath",
      "path",
      "file_path",
      "filePath",
      "file",
    ])
      expect(
        unreadableAgyCall("apply_patch", { [key]: "/wt/a" }),
      ).toBeUndefined();
  });

  test("an input that isn't an object is unreadable, and says so", () => {
    for (const input of ["ls", null, ["ls"], undefined, 7])
      expect(unreadableAgyCall("run_command", input)).toBe(
        "Sky couldn't read the command in agy's run_command call (its input is not an object), so it was not run",
      );
    expect(unreadableAgyCall("write_to_file", "a.txt")).toBe(
      "Sky couldn't read which file agy's write_to_file call changes (its input is not an object), so it was not run",
    );
  });

  test("send_command_input and a tool the gate doesn't hold have nothing to read", () => {
    expect(unreadableAgyCall("send_command_input", {})).toBeUndefined();
    expect(unreadableAgyCall("view_file", {})).toBeUndefined();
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

  test("tells the judge when the hook stopped waiting, and not before", async () => {
    const socketPath = join(dir, "g.sock");
    let signal: AbortSignal | undefined;
    let judging!: () => void;
    let abortedNow!: () => void;
    const judged = new Promise<void>((resolve) => {
      judging = resolve;
    });
    const aborted = new Promise<void>((resolve) => {
      abortedNow = resolve;
    });
    const gate = await startAgyGate({
      socketPath,
      judge: (_call, given) => {
        signal = given;
        given.addEventListener("abort", () => abortedNow());
        judging();
        return new Promise(() => {});
      },
    });
    try {
      const socket = net.createConnection(socketPath);
      await new Promise((r) => socket.on("connect", r));
      socket.write(`${JSON.stringify({ toolName: "x", toolInput: {} })}\n`);
      await judged;
      expect(signal?.aborted).toBe(false);
      socket.destroy();
      await aborted;
      expect(signal?.aborted).toBe(true);
    } finally {
      await gate.close();
    }
  });

  // answers `judged` to whatever reaches it, so a name wrongly fast-allowed reads `allow` here instead
  const judgedGate = async (judged: string[]) =>
    startAgyGate({
      socketPath: join(dir, "g.sock"),
      judge: async ({ toolName }) => {
        judged.push(toolName);
        return { allow: false, reason: "judged" };
      },
    });

  test("a name that only resembles a read-only tool reaches the judge, and is not allowed", async () => {
    const judged: string[] = [];
    const gate = await judgedGate(judged);
    const socketPath = join(dir, "g.sock");
    const nearMisses = [
      "View_File",
      " view_file",
      "view_file ",
      "view_file\n",
      "view_file2",
      "xview_file",
      "mcp__s__view_file",
      "__proto__",
      "constructor",
    ];
    try {
      // the read is live: the exact name is allowed here, and never reaches the judge
      expect(
        JSON.parse(
          await ask(
            socketPath,
            JSON.stringify({ toolName: "view_file", toolInput: {} }),
          ),
        ),
      ).toEqual({ decision: "allow" });
      expect(judged).toEqual([]);
      for (const toolName of nearMisses)
        expect(
          JSON.parse(
            await ask(socketPath, JSON.stringify({ toolName, toolInput: {} })),
          ),
        ).toEqual({ decision: "deny", reason: "judged" });
      expect(judged).toEqual(nearMisses);
    } finally {
      await gate.close();
    }
  });

  test.each([
    ["no toolName", {}],
    ["a numeric toolName", { toolName: 7 }],
    ["a null toolName", { toolName: null }],
  ])(
    "a request with %s is denied as unreadable and never judged",
    async (_name, request) => {
      const judged: string[] = [];
      const gate = await judgedGate(judged);
      try {
        expect(
          JSON.parse(await ask(join(dir, "g.sock"), JSON.stringify(request))),
        ).toEqual({
          decision: "deny",
          reason: "Sky's runner couldn't read the request",
        });
        expect(judged).toEqual([]);
      } finally {
        await gate.close();
      }
    },
  );

  // a read-only tool is allowed on its name alone: nothing is read of its input
  test.each([
    ["a string", { toolName: "view_file", toolInput: "a.txt" }],
    ["a number", { toolName: "view_file", toolInput: 7 }],
    ["null", { toolName: "view_file", toolInput: null }],
    ["missing", { toolName: "view_file" }],
  ])(
    "a read-only tool whose input is %s is allowed without the judge",
    async (_name, request) => {
      const judged: string[] = [];
      const gate = await judgedGate(judged);
      try {
        expect(
          JSON.parse(await ask(join(dir, "g.sock"), JSON.stringify(request))),
        ).toEqual({ decision: "allow" });
        expect(judged).toEqual([]);
      } finally {
        await gate.close();
      }
    },
  );

  test("a request past the size cap is dropped with no answer and never judged", async () => {
    const judged: string[] = [];
    const gate = await judgedGate(judged);
    const socketPath = join(dir, "g.sock");
    try {
      // 8 MiB is the cap; this line is past it and ends in a newline, so with no cap it would be parsed and denied
      const line = `${"x".repeat(8 * 1024 * 1024 + 1)}\n`;
      const got = await new Promise<string>((resolve) => {
        const socket = net.createConnection(socketPath);
        let received = "";
        socket.on("connect", () => socket.write(line));
        socket.on("data", (d) => {
          received += d;
        });
        // the gate drops the socket mid-write, which the client sees as an error before the close
        socket.on("error", () => {});
        socket.on("close", () => resolve(received));
      });
      expect(got).toBe("");
      expect(judged).toEqual([]);
    } finally {
      await gate.close();
    }
  });

  test("after close, a connect fails and nothing is allowed", async () => {
    const socketPath = join(dir, "g.sock");
    const gate = await startAgyGate({
      socketPath,
      judge: async () => ({ allow: true }),
    });
    await gate.close();
    const outcome = await new Promise<{ code?: string; got: string }>(
      (resolve) => {
        const socket = net.createConnection(socketPath);
        let got = "";
        socket.on("connect", () =>
          socket.write(
            `${JSON.stringify({ toolName: "view_file", toolInput: {} })}\n`,
          ),
        );
        socket.on("data", (d) => {
          got += d;
        });
        socket.on("error", (error: NodeJS.ErrnoException) =>
          resolve({ code: error.code, got }),
        );
        socket.on("close", () => resolve({ got }));
      },
    );
    expect(outcome).toEqual({
      code: expect.stringMatching(/^(ENOENT|ECONNREFUSED)$/),
      got: "",
    });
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
          hookScriptOf({ execPath: process.execPath, script: runnerScript }),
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
    });
  const hooks = () =>
    JSON.parse(readFileSync(join(config(), "hooks.json"), "utf8"));

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), "agy-install-"));
  });
  afterEach(() => rmSync(home, { recursive: true, force: true }));

  test("the script is the runner's agy-hook with nothing per-run baked in, and hooks.json names it", () => {
    const undo = install("run_a");
    const text = readFileSync(join(config(), "sky-agy-gate.sh"), "utf8");
    expect(text).toContain("/opt/sky/runner.mjs' agy-hook 2>/dev/null");
    expect(text).not.toContain("deadline");
    expect(hooks().hooks.PreToolUse).toEqual([
      expect.objectContaining({
        // literal: the matcher is what holds every tool, so a narrower one fails here, not at agy
        matcher: ".*",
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
      }),
    ).toThrow(/absolute/);
  });

  const lockFile = () => join(config(), "sky-agy-gate.lock");

  test("a lock held by a process that is gone is broken, and released when the install is done", () => {
    mkdirSync(config(), { recursive: true });
    writeFileSync(lockFile(), "2147483646");
    const undo = install("run_a");
    expect(existsSync(lockFile())).toBe(false);
    expect(hooks().hooks.PreToolUse).toHaveLength(1);
    undo();
    expect(readdirSync(config())).toEqual([]);
  });

  test("a lock file with no pid in it, older than any wait, is broken", () => {
    mkdirSync(config(), { recursive: true });
    writeFileSync(lockFile(), "");
    const old = new Date(Date.now() - 60_000);
    utimesSync(lockFile(), old, old);
    install("run_a")();
    expect(readdirSync(config())).toEqual([]);
  });

  test("a lock held by a live process makes the install throw, with nothing of the run written", () => {
    mkdirSync(config(), { recursive: true });
    writeFileSync(lockFile(), String(process.pid));
    // each clock read moves time past the wait, so the install gives up at once instead of after 5 s
    let now = Date.now();
    const clock = vi.spyOn(Date, "now").mockImplementation(() => {
      now += 6_000;
      return now;
    });
    let error: unknown;
    try {
      install("run_a");
    } catch (thrown) {
      error = thrown;
    } finally {
      clock.mockRestore();
    }
    expect(error).toBeInstanceOf(HookInstallError);
    expect((error as Error).message).toMatch(
      /^another run has held .*sky-agy-gate\.lock for over 5 s \(.*hooks\.json\)$/,
    );
    expect(readFileSync(lockFile(), "utf8")).toBe(String(process.pid));
    expect(existsSync(join(config(), "hooks.json"))).toBe(false);
    expect(existsSync(join(config(), "sky-agy-gate.sh"))).toBe(false);
    expect(readdirSync(join(config(), "sky-agy-gate.runs"))).toEqual([]);
  });
});
