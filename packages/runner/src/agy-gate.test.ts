import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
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
  AGY_READ_TOOL,
  agyCallOf,
  HookInstallError,
  hookScriptOf,
  installAgyHook,
  isKnownAgyTool,
  readsInsideWorktree,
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

  test("read_file is a Read of its resolved path, and a write_file takes agy's PascalCase Path", () => {
    expect(as("read_file", { Path: "/x/y.md" })).toMatchObject({
      toolName: "Read",
      input: { file_path: "/x/y.md" },
    });
    expect(as("write_file", { Path: "a.txt", Content: "c" })).toMatchObject({
      toolName: "Write",
      files: ["/wt/a.txt"],
    });
  });
});

describe("AGY_HOOK_MATCHER", () => {
  const matches = (tool: string) => new RegExp(AGY_HOOK_MATCHER).test(tool);

  test("catches every tool: gated, measured, new, renamed or reached through MCP", () => {
    for (const tool of [
      ...AGY_GATED_TOOLS,
      AGY_READ_TOOL,
      "search_web",
      "manage_task",
      "call_mcp_tool",
      "invoke_subagent",
      "define_subagent",
      "schedule",
      "run_command2",
      "Run_Command",
      "mcp__server__tool",
      "something_agy_adds_later",
    ])
      expect(matches(tool)).toBe(true);
  });
});

describe("read_file at the socket", () => {
  let dir: string;
  let worktree: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "agy-gate-ro-"));
    worktree = join(dir, "wt");
    mkdirSync(join(worktree, "sub"), { recursive: true });
    writeFileSync(join(worktree, "a.md"), "x");
    writeFileSync(join(dir, "secret"), "s");
    symlinkSync(join(dir, "secret"), join(worktree, "link"));
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  const reads = (input: unknown, cwd = worktree) =>
    readsInsideWorktree("read_file", input, cwd);

  test.each([
    ["a file", () => join(worktree, "a.md")],
    ["a directory", () => join(worktree, "sub")],
    ["a file not made yet", () => join(worktree, "later.md")],
    ["the worktree root", () => worktree],
    ["the worktree root with a trailing slash", () => `${worktree}/`],
  ])("is allowed for %s inside the worktree", (_name, path) => {
    expect(reads({ Path: path() })).toBe(true);
  });

  test.each([
    ["a path beside the worktree", () => join(dir, "secret")],
    ["a `..` out of the worktree", () => join(worktree, "..", "secret")],
    ["a link out of the worktree", () => join(worktree, "link")],
    ["a prefix that merely starts the same", () => `${worktree}-other/x`],
    [
      "the OAuth token file",
      () => "/home/sprite/.gemini/antigravity-cli/antigravity-oauth-token",
    ],
  ])("is not allowed for %s", (_name, path) => {
    expect(reads({ Path: path() })).toBe(false);
  });

  test.each([
    ["an empty object", {}],
    ["null", null],
    ["a bare string", "a.md"],
    ["an empty Path", { Path: "" }],
    ["no Path", { StartLine: 1 }],
  ])("is not allowed for input that is %s", (_name, input) => {
    expect(reads(input)).toBe(false);
  });

  test.each(["view_file", "list_dir", "grep_search", "read_files"])(
    "is not allowed for the tool %s, whatever its Path",
    (tool) => {
      expect(
        readsInsideWorktree(tool, { Path: join(worktree, "a.md") }, worktree),
      ).toBe(false);
    },
  );

  describe("past a link", () => {
    beforeEach(() => {
      mkdirSync(join(dir, "home", "sub", "deep"), { recursive: true });
      writeFileSync(join(dir, "home", "outside"), "s");
      writeFileSync(join(dir, "home", "sub", "x"), "s");
      writeFileSync(join(dir, "home", "sub", "deep", "x"), "s");
      symlinkSync(join(dir, "home", "sub"), join(worktree, "dirlink"));
    });

    test("a `..` after a link climbs out of the link's target, not back up the worktree", () => {
      // as text this is `wt/outside`; the kernel reads `home/outside`
      expect(readFileSync(`${worktree}/dirlink/../outside`, "utf8")).toBe("s");
      expect(reads({ Path: `${worktree}/dirlink/../outside` })).toBe(false);
    });

    test.each([
      ["a file in the linked directory", "dirlink/x"],
      ["a file made later in the linked directory", "dirlink/later.md"],
      ["a file two directories down the link", "dirlink/deep/x"],
      ["a file made later two directories down the link", "dirlink/deep/later"],
      [
        "a file under a directory not made yet in the link's target",
        "dirlink/nope/later",
      ],
      [
        "a file under a directory not made yet in the worktree",
        "nope/later.md",
      ],
    ])("is not allowed for %s", (_name, relative) => {
      expect(reads({ Path: join(worktree, relative) })).toBe(false);
    });

    test("a link to a file inside the worktree is allowed, and the link itself is the file's", () => {
      symlinkSync(join(worktree, "a.md"), join(worktree, "inlink"));
      expect(reads({ Path: join(worktree, "inlink") })).toBe(true);
    });
  });

  describe("a worktree that is itself a link", () => {
    let via: string;
    beforeEach(() => {
      via = join(dir, "via");
      symlinkSync(worktree, via);
    });

    // the run's cwd may be the link while agy names the real path, or the other way round: both resolve
    // to the same directory, so both are inside, and what lies outside it still is not
    test.each([
      [
        "the link's path, the cwd the link",
        (v: string) => join(v, "a.md"),
        true,
      ],
      [
        "the real path, the cwd the link",
        (_v: string) => join(worktree, "a.md"),
        true,
      ],
      [
        "a path beside it, the cwd the link",
        (_v: string) => join(dir, "secret"),
        false,
      ],
      [
        "a link out of it, the cwd the link",
        (v: string) => join(v, "link"),
        false,
      ],
    ])("%s", (_name, path, inside) => {
      expect(reads({ Path: path(via) }, via)).toBe(inside);
    });

    test("the link's path is inside the real worktree", () => {
      expect(reads({ Path: join(via, "a.md") }, worktree)).toBe(true);
    });
  });

  test.each([
    "TargetFile",
    "AbsolutePath",
    "path",
    "file_path",
    "filePath",
    "file",
  ])("a Path outside the worktree is not rescued by an inside %s", (key) => {
    expect(
      reads({ Path: join(dir, "secret"), [key]: join(worktree, "a.md") }),
    ).toBe(false);
  });

  test.each([
    ["relative", "a.md"],
    ["relative with ./", "./a.md"],
    ["with a `..` segment", "SUB/../a.md"],
    ["ending in `..`", "WT/.."],
    ["padded before", " INSIDE"],
    ["padded after", "INSIDE "],
    ["ending in a newline", "INSIDE\n"],
    ["holding a NUL", "INSIDE\0"],
  ])("is not allowed for a Path that is %s", (_name, shape) => {
    const path = shape
      .replace("INSIDE", join(worktree, "a.md"))
      .replace("SUB", `${worktree}/sub`)
      .replace("WT", worktree);
    expect(reads({ Path: path })).toBe(false);
  });

  test.each([
    ["a number", 7],
    ["a boolean", true],
    ["an array", ["INSIDE"]],
    ["an object", { Path: "INSIDE" }],
  ])("is not allowed for a Path that is %s", (_name, value) => {
    const inside = join(worktree, "a.md");
    const Path = JSON.parse(JSON.stringify(value).replace("INSIDE", inside));
    expect(reads({ Path })).toBe(false);
  });

  test.each([
    "TargetFile",
    "AbsolutePath",
    "path",
    "file_path",
    "filePath",
    "file",
  ])("is not allowed for an inside path under the key %s alone", (key) => {
    expect(reads({ [key]: join(worktree, "a.md") })).toBe(false);
  });

  test("a non-string Path is not rescued by an inside TargetFile", () => {
    expect(reads({ Path: 7, TargetFile: join(worktree, "a.md") })).toBe(false);
  });

  test("a worktree that can't be resolved has nothing inside it", () => {
    const gone = join(dir, "gone");
    expect(
      readsInsideWorktree("read_file", { Path: join(gone, "a.md") }, gone),
    ).toBe(false);
  });

  test("a tool is known when gated, measured or the read tool, and a new one is not", () => {
    for (const tool of [
      "run_command",
      "read_file",
      "search_web",
      "manage_task",
    ])
      expect(isKnownAgyTool(tool)).toBe(true);
    for (const tool of ["view_file", "call_mcp_tool", "invoke_subagent", ""])
      expect(isKnownAgyTool(tool)).toBe(false);
  });

  test("the gate allows an inside read without asking the judge, even while the judge is stuck, and sends every other call to it", async () => {
    const socketPath = join(dir, "g.sock");
    const judged: string[] = [];
    // anything that reaches the judge is answered `judged`, so a regression reads as a wrong answer, not a timeout
    const gate = await startAgyGate({
      socketPath,
      cwd: worktree,
      judge: ({ toolName }) => {
        judged.push(toolName);
        if (toolName === "run_command") return new Promise(() => {});
        return Promise.resolve({ allow: false as const, reason: "judged" });
      },
    });
    const held = net.createConnection(socketPath);
    const ask = (toolName: string, toolInput: unknown) =>
      new Promise<string>((resolve) => {
        const socket = net.createConnection(socketPath);
        let got = "";
        socket.on("connect", () =>
          socket.write(`${JSON.stringify({ toolName, toolInput })}\n`),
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
      for (let i = 0; i < 20; i++)
        expect(
          JSON.parse(await ask("read_file", { Path: join(worktree, "a.md") })),
        ).toEqual({ decision: "allow" });
      expect(judged).toEqual(["run_command"]);
      expect(
        JSON.parse(await ask("read_file", { Path: join(dir, "secret") })),
      ).toMatchObject({ decision: "deny", reason: "judged" });
      expect(
        JSON.parse(await ask("view_file", { Path: join(worktree, "a.md") })),
      ).toMatchObject({ decision: "deny", reason: "judged" });
      expect(JSON.parse(await ask("search_web", { query: "x" })).decision).toBe(
        "deny",
      );
      expect(judged).toEqual([
        "run_command",
        "read_file",
        "view_file",
        "search_web",
      ]);
    } finally {
      held.destroy();
      await gate.close();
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

  test("a read_file with no string Path names the keys it did have", () => {
    expect(unreadableAgyCall("read_file", {})).toBe(
      "Sky couldn't read a path from agy's read_file call (its input has no keys), so it was not run",
    );
    for (const Path of [7, "", "  ", null, ["/wt/a"]])
      expect(unreadableAgyCall("read_file", { Path })).toBe(
        `Sky couldn't read a path from agy's read_file call (its input has "Path"), so it was not run`,
      );
    expect(unreadableAgyCall("read_file", { TargetFile: "/wt/a" })).toBe(
      `Sky couldn't read a path from agy's read_file call (its input has "TargetFile"), so it was not run`,
    );
    expect(unreadableAgyCall("read_file", "/wt/a")).toBe(
      "Sky couldn't read a path from agy's read_file call (its input is not an object), so it was not run",
    );
    expect(unreadableAgyCall("read_file", { Path: "a.md" })).toBeUndefined();
  });

  test("send_command_input and a tool the gate doesn't hold have nothing to read", () => {
    expect(unreadableAgyCall("send_command_input", {})).toBeUndefined();
    expect(unreadableAgyCall("view_file", {})).toBeUndefined();
  });
});

describe("startAgyGate", () => {
  let dir: string;
  let worktree: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "agy-gate-"));
    worktree = join(dir, "wt");
    mkdirSync(worktree);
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
      cwd: tmpdir(),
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
      expect(JSON.parse(await call("boom"))).toEqual({
        decision: "deny",
        reason:
          "Sky's runner couldn't decide this call (broke), so it was not run",
      });
      expect(JSON.parse(await ask(socketPath, "{nope"))).toEqual({
        decision: "deny",
        reason:
          "Sky's runner couldn't read the hook's request, so the call was not run",
      });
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
      cwd: tmpdir(),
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
      cwd: worktree,
      judge: async ({ toolName }) => {
        judged.push(toolName);
        return { allow: false, reason: "judged" };
      },
    });

  test("a name that only resembles read_file reaches the judge, and is not allowed, however safe its path", async () => {
    const judged: string[] = [];
    const gate = await judgedGate(judged);
    const socketPath = join(dir, "g.sock");
    const nearMisses = [
      "Read_File",
      " read_file",
      "read_file ",
      "read_file\n",
      "read_file2",
      "xread_file",
      "mcp__s__read_file",
      "__proto__",
      "constructor",
    ];
    try {
      // the read is live: the exact name is allowed here, and never reaches the judge
      expect(
        JSON.parse(
          await ask(
            socketPath,
            JSON.stringify({
              toolName: "read_file",
              toolInput: { Path: join(worktree, "x") },
            }),
          ),
        ),
      ).toEqual({ decision: "allow" });
      expect(judged).toEqual([]);
      for (const toolName of nearMisses)
        expect(
          JSON.parse(
            await ask(
              socketPath,
              JSON.stringify({
                toolName,
                toolInput: { Path: join(worktree, "x") },
              }),
            ),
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
          reason:
            "Sky's runner couldn't read the hook's request, so the call was not run",
        });
        expect(judged).toEqual([]);
      } finally {
        await gate.close();
      }
    },
  );

  // read_file is allowed on its path alone: a call with no readable path is judged, never allowed
  test.each([
    ["a string", { toolName: "read_file", toolInput: "a.txt" }],
    ["a number", { toolName: "read_file", toolInput: 7 }],
    ["null", { toolName: "read_file", toolInput: null }],
    ["missing", { toolName: "read_file" }],
  ])(
    "a read_file whose input is %s goes to the judge, not the fast path",
    async (_name, request) => {
      const judged: string[] = [];
      const gate = await judgedGate(judged);
      try {
        expect(
          JSON.parse(await ask(join(dir, "g.sock"), JSON.stringify(request))),
        ).toEqual({ decision: "deny", reason: "judged" });
        expect(judged).toEqual(["read_file"]);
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
      cwd: tmpdir(),
      judge: async () => ({ allow: true }),
    });
    await gate.close();
    const outcome = await new Promise<{ code?: string; got: string }>(
      (resolve) => {
        const socket = net.createConnection(socketPath);
        let got = "";
        socket.on("connect", () =>
          socket.write(
            `${JSON.stringify({ toolName: "run_command", toolInput: {} })}\n`,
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
