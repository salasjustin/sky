import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import {
  agyCallOf,
  isKnownAgyTool,
  readsInsideWorktree,
  startAgyGate,
  unreadableAgyCall,
} from "./agy-gate.js";
import { AGY_GATE_SOCKET_ENV, agyHookMain, gateRequestOf } from "./agy-hook.js";
import { fxToolCallOf } from "./fx.js";

// The PreToolUse payloads a real agy 1.5.28 sent a logging hook (matcher `.*`) on a sprite, one JSON line
// each, with all 11 top-level keys: `lastUserInput`, 8,077 characters of system prompt, is cut to a
// stub. There is no `tool_name` and no `tool_input`; the call is `toolCall: {name, args, id}`, and the
// argument keys are PascalCase, but for `toolSummary`.
const WORKTREE = "/workspace/worktrees/agt_wrwIKCjcqeW6MGU5hR8Toc";
const envelope = (worktree: string, stepIdx: number, toolCall?: object) =>
  JSON.stringify({
    artifactDirectoryPath: "/home/sprite/.gemini/antigravity-cli/brain/x",
    conversationId: "c1",
    cwd: worktree,
    hookEventName: "PreToolUse",
    lastUserInput: "…",
    modelName: "m",
    rootConversationId: "c1",
    stepIdx,
    toolCall,
    transcriptPath: "/home/sprite/.gemini/antigravity-cli/x.jsonl",
    workspacePaths: [worktree],
  });

const payloadsIn = (worktree: string) => ({
  READ: envelope(worktree, 2, {
    args: { EndLine: 20, Path: `${worktree}/README.md`, StartLine: 1 },
    id: "call_12582218266493373316",
    name: "read_file",
  }),
  COMMAND: envelope(worktree, 4, {
    args: {
      CommandLine: "echo sky-probe-command-ran",
      WaitMsBeforeAsync: 10000,
      toolSummary: "Echo probe string",
    },
    id: "call_11255445586498499011",
    name: "run_command",
  }),
  WRITE: envelope(worktree, 6, {
    args: {
      Content: "sky-probe-write",
      Overwrite: true,
      Path: "/tmp/sky-probe-target.txt",
    },
    id: "call_2311841965069018606",
    name: "write_file",
  }),
});
const { READ, COMMAND, WRITE } = payloadsIn(WORKTREE);

describe("the payloads agy 1.5.28 sent its hook", () => {
  test("every one is read as its tool and its args", () => {
    expect(gateRequestOf(READ)).toEqual({
      toolName: "read_file",
      toolInput: {
        EndLine: 20,
        Path: `${WORKTREE}/README.md`,
        StartLine: 1,
      },
    });
    expect(gateRequestOf(COMMAND)).toEqual({
      toolName: "run_command",
      toolInput: {
        CommandLine: "echo sky-probe-command-ran",
        WaitMsBeforeAsync: 10000,
        toolSummary: "Echo probe string",
      },
    });
    expect(gateRequestOf(WRITE)).toEqual({
      toolName: "write_file",
      toolInput: {
        Content: "sky-probe-write",
        Overwrite: true,
        Path: "/tmp/sky-probe-target.txt",
      },
    });
  });

  test("none of them is unreadable, and every tool in them is one Sky has a reading of", () => {
    for (const payload of [READ, COMMAND, WRITE]) {
      const call = gateRequestOf(payload);
      expect(call).toBeDefined();
      expect(unreadableAgyCall(call?.toolName ?? "", call?.toolInput)).toBe(
        undefined,
      );
      expect(isKnownAgyTool(call?.toolName ?? "")).toBe(true);
    }
  });

  test("the command is a Bash call with that command, and the write a Write of its absolute Path", () => {
    const command = gateRequestOf(COMMAND);
    const write = gateRequestOf(WRITE);
    expect(
      fxToolCallOf(
        agyCallOf(command?.toolName ?? "", command?.toolInput),
        WORKTREE,
      ),
    ).toMatchObject({
      toolName: "Bash",
      input: { command: "echo sky-probe-command-ran" },
    });
    expect(
      fxToolCallOf(
        agyCallOf(write?.toolName ?? "", write?.toolInput),
        WORKTREE,
      ),
    ).toMatchObject({
      toolName: "Write",
      files: ["/tmp/sky-probe-target.txt"],
    });
  });

  test("the read is a read of README.md; inside the worktree it is the fast path, and in another it is not", () => {
    const read = gateRequestOf(READ);
    expect(
      fxToolCallOf(agyCallOf(read?.toolName ?? "", read?.toolInput), WORKTREE),
    ).toMatchObject({
      toolName: "Read",
      input: { file_path: `${WORKTREE}/README.md` },
    });
    // nothing is inside a worktree that doesn't exist: the path under this root can't be resolved on the sandbox, so the read is not on the fast path
    expect(
      readsInsideWorktree(
        "read_file",
        read?.toolInput,
        "/nonexistent/agy-payloads-worktree",
      ),
    ).toBe(false);
    // the same args, moved under a worktree that does
    const dir = mkdtempSync(join(tmpdir(), "agy-payloads-"));
    try {
      const worktree = join(dir, "wt");
      mkdirSync(worktree);
      writeFileSync(join(worktree, "README.md"), "x");
      const args = JSON.parse(
        JSON.stringify(read?.toolInput).replaceAll(WORKTREE, worktree),
      );
      expect(args.Path).toBe(join(worktree, "README.md"));
      expect(readsInsideWorktree("read_file", args, worktree)).toBe(true);
      mkdirSync(join(dir, "other"));
      expect(readsInsideWorktree("read_file", args, join(dir, "other"))).toBe(
        false,
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("the payloads agy 1.5.28 sent its hook, through the gate socket", () => {
  let dir: string;
  let worktree: string;
  let socketPath: string;
  let judged: { toolName: string; toolInput: unknown }[];
  let gate: Awaited<ReturnType<typeof startAgyGate>>;

  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), "agy-payloads-gate-"));
    worktree = join(dir, "wt");
    mkdirSync(worktree);
    writeFileSync(join(worktree, "README.md"), "x");
    socketPath = join(dir, "g.sock");
    judged = [];
    // anything that reaches the judge is denied `judged`, so a call wrongly allowed reads as `allow`
    gate = await startAgyGate({
      socketPath,
      cwd: worktree,
      judge: async (call) => {
        judged.push(call);
        return { allow: false, reason: "judged" };
      },
    });
  });
  afterEach(async () => {
    await gate.close();
    rmSync(dir, { recursive: true, force: true });
  });

  // the installed hook's own client, on the payload as agy sends it
  const hook = async (payload: string) => {
    let out = "";
    await agyHookMain([], { [AGY_GATE_SOCKET_ENV]: socketPath }, [payload], {
      stdout: (s) => {
        out += s;
      },
    });
    return JSON.parse(out);
  };

  test("the read of a file in the worktree is allowed and never judged", async () => {
    expect(await hook(payloadsIn(worktree).READ)).toEqual({
      decision: "allow",
    });
    expect(judged).toEqual([]);
  });

  test("the read of a file outside the worktree is judged", async () => {
    expect(await hook(payloadsIn(WORKTREE).READ)).toEqual({
      decision: "deny",
      reason: "judged",
    });
    expect(judged).toEqual([
      {
        toolName: "read_file",
        toolInput: {
          EndLine: 20,
          Path: `${WORKTREE}/README.md`,
          StartLine: 1,
        },
      },
    ]);
  });

  test("the command and the write are judged with the args agy sent", async () => {
    const { COMMAND, WRITE } = payloadsIn(worktree);
    expect(await hook(COMMAND)).toEqual({ decision: "deny", reason: "judged" });
    expect(await hook(WRITE)).toEqual({ decision: "deny", reason: "judged" });
    expect(judged).toEqual([
      {
        toolName: "run_command",
        toolInput: {
          CommandLine: "echo sky-probe-command-ran",
          WaitMsBeforeAsync: 10000,
          toolSummary: "Echo probe string",
        },
      },
      {
        toolName: "write_file",
        toolInput: {
          Content: "sky-probe-write",
          Overwrite: true,
          Path: "/tmp/sky-probe-target.txt",
        },
      },
    ]);
  });

  test("view_file, a name agy 1.5.28 doesn't have, is judged however safe its Path", async () => {
    const view = envelope(worktree, 8, {
      args: { Path: join(worktree, "README.md") },
      id: "call_1",
      name: "view_file",
    });
    expect(await hook(view)).toEqual({ decision: "deny", reason: "judged" });
    expect(judged.map((call) => call.toolName)).toEqual(["view_file"]);
  });

  test("a payload with no toolCall is denied as unreadable and never judged", async () => {
    expect(await hook(envelope(worktree, 10))).toEqual({
      decision: "deny",
      reason: expect.stringMatching(/couldn't read the tool call/),
    });
    expect(judged).toEqual([]);
  });
});
