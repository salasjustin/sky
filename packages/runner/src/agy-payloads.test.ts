import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, test } from "vitest";
import {
  agyCallOf,
  isKnownAgyTool,
  readsInsideWorktree,
  unreadableAgyCall,
} from "./agy-gate.js";
import { gateRequestOf } from "./agy-hook.js";
import { fxToolCallOf } from "./fx.js";

// The PreToolUse payloads a real agy 1.5.28 sent a logging hook (matcher `.*`) on a sprite, one JSON line
// each, with all 11 top-level keys: `lastUserInput`, 8,077 characters of system prompt, is cut to a
// stub. There is no `tool_name` and no `tool_input`; the call is `toolCall: {name, args, id}`, and the
// argument keys are PascalCase, but for `toolSummary`.
const WORKTREE = "/workspace/worktrees/agt_wrwIKCjcqeW6MGU5hR8Toc";
const envelope = (stepIdx: number, toolCall: object) =>
  JSON.stringify({
    artifactDirectoryPath: "/home/sprite/.gemini/antigravity-cli/brain/x",
    conversationId: "c1",
    cwd: WORKTREE,
    hookEventName: "PreToolUse",
    lastUserInput: "…",
    modelName: "m",
    rootConversationId: "c1",
    stepIdx,
    toolCall,
    transcriptPath: "/home/sprite/.gemini/antigravity-cli/x.jsonl",
    workspacePaths: [WORKTREE],
  });

const READ = envelope(2, {
  args: { EndLine: 20, Path: `${WORKTREE}/README.md`, StartLine: 1 },
  id: "call_12582218266493373316",
  name: "read_file",
});
const COMMAND = envelope(4, {
  args: {
    CommandLine: "echo sky-probe-command-ran",
    WaitMsBeforeAsync: 10000,
    toolSummary: "Echo probe string",
  },
  id: "call_11255445586498499011",
  name: "run_command",
});
const WRITE = envelope(6, {
  args: {
    Content: "sky-probe-write",
    Overwrite: true,
    Path: "/tmp/sky-probe-target.txt",
  },
  id: "call_2311841965069018606",
  name: "write_file",
});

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
    expect(gateRequestOf(COMMAND)).toMatchObject({
      toolName: "run_command",
      toolInput: { CommandLine: "echo sky-probe-command-ran" },
    });
    expect(gateRequestOf(WRITE)).toMatchObject({
      toolName: "write_file",
      toolInput: { Path: "/tmp/sky-probe-target.txt" },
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
    // the measurement's worktree doesn't exist here, and one that can't be resolved has nothing inside it
    expect(readsInsideWorktree("read_file", read?.toolInput, WORKTREE)).toBe(
      false,
    );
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
