/**
 * How Sky holds an agy run's tool calls.
 *
 * agy runs its own shell commands and file writes. Over ACP, as of agy 1.5.28, it never sends
 * `session/request_permission` for them, whatever its settings say (`toolPermission`, `ask` and `deny`
 * rules are all inert there), so the approval policy `fx.ts` answers permission requests with is never
 * asked. The one thing agy does honour is a `PreToolUse` hook: a command agy runs, with the call on stdin,
 * before it runs the tool, and waits for. `{"decision":"deny","reason":…}` stops the call; agy can't be
 * made to ask on its own (`force_ask` is ignored).
 *
 * So the runner installs a hook for the run, and the hook asks the runner:
 *
 *   agy → ~/.gemini/config/hooks.json → the hook script → `runner.mjs agy-hook` (`agy-hook.ts`)
 *       → this run's gate socket → `judge` in `fx.ts` (the environment's approval policy, the person)
 *
 * The hook matches every tool. A `read_file` inside the worktree is allowed at the socket. Any other call
 * is judged by the policy: a gated tool or a `read_file` as the Claude Code `Bash`, `Write`, `Edit` or
 * `Read` it amounts to, any other under its own name, so what agy adds later is held when the policy
 * names it. What agy runs unasked is the call the policy `run`s or auto-approves, as on a Claude Code
 * run; every other call waits for a person in the inbox. A denial stops the call with the reason given
 * to `sky deny`, or with Sky's own when Sky stopped it.
 *
 * Trust: the hook, the agent's shell and the runner all run as the sprite's user, so this guards against
 * a mistaken agent, not a hostile one. The same holds of the Claude Code path.
 */
import {
  closeSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import net from "node:net";
import { basename, dirname, isAbsolute, join, sep } from "node:path";
import { isRecord, textOf } from "./acp.js";
import type { FxToolCall } from "./fx.js";

/** agy's tools that run a command or change a file, judged as a shell command, input to a running one (always held), or a change to their path. */
export const AGY_GATED_TOOLS = [
  "run_command",
  "send_command_input",
  "write_to_file",
  "write_file",
  "create_file",
  "edit_file",
  "replace_file_content",
  "multi_replace_file_content",
  "apply_patch",
  "delete_file",
] as const;
/**
 * The one tool measured on agy 1.5.28 over ACP that reads and nothing else. It reads any absolute `Path`,
 * so the runner answers it `allow` at the socket, without asking the policy or anyone, only when that
 * path is inside the run's worktree (`readsInsideWorktree`): a read-heavy run makes one of these calls
 * after another, and none may wait behind an approval. A read of anything else goes to the policy as a
 * `Read` of that path, and is held for a person, as on a Claude Code run.
 */
export const AGY_READ_TOOL = "read_file";

/**
 * The other tools measured on agy 1.5.28 over ACP: `manage_task` (background tasks) and `search_web`
 * (which reaches the network). Sky has a reading of them, but no fast path: they go to the policy under
 * their own name. A tool in none of these lists is new to Sky, and is warned of once.
 */
const AGY_JUDGED_TOOLS = ["manage_task", "search_web"];

/** Whether `toolName` is one Sky has a reading of: a gated tool, the read tool, or a judged one. Any other is new to it. */
export const isKnownAgyTool = (toolName: string) =>
  toolName === AGY_READ_TOOL ||
  AGY_JUDGED_TOOLS.includes(toolName) ||
  (AGY_GATED_TOOLS as readonly string[]).includes(toolName);

/** The matcher the hook is installed with: every tool, so one agy adds, renames or reaches through MCP is held too. */
export const AGY_HOOK_MATCHER = ".*";

const COMMAND_KEYS = ["CommandLine", "command", "command_line", "cmd"];
// agy 1.5.28's own keys are PascalCase (`Path` on `read_file` and `write_file`); the rest are other spellings it may use
const PATH_KEYS = [
  "Path",
  "TargetFile",
  "AbsolutePath",
  "path",
  "file_path",
  "filePath",
  "file",
];

const firstString = (raw: Record<string, unknown>, keys: string[]) => {
  for (const key of keys) {
    const value = textOf(raw[key]);
    if (value?.trim()) return value;
  }
  return undefined;
};

/** The gated tools that change a file, `apply_patch` included; each must name its path. */
const FILE_TOOLS: readonly string[] = AGY_GATED_TOOLS.filter(
  (tool) => tool !== "run_command" && tool !== "send_command_input",
);

const inputKeysOf = (toolInput: unknown) => {
  if (!isRecord(toolInput)) return "its input is not an object";
  const keys = Object.keys(toolInput);
  return keys.length > 0
    ? `its input has ${keys.map((key) => JSON.stringify(key)).join(", ")}`
    : "its input has no keys";
};

/**
 * Why a gated call can't be judged: a `run_command` with no command Sky can read, a file tool with
 * no path, or a `read_file` with no `Path`. Judged as it reads, it would reach the policy as the shell
 * command `run_command`, an edit of the worktree root or a `Read` of nothing, any of which the policy
 * could let run; the gate denies it instead.
 */
export function unreadableAgyCall(
  toolName: string,
  toolInput: unknown,
): string | undefined {
  const raw = isRecord(toolInput) ? toolInput : {};
  if (toolName === "run_command")
    return firstString(raw, COMMAND_KEYS) === undefined
      ? `Sky couldn't read the command in agy's run_command call (${inputKeysOf(toolInput)}), so it was not run`
      : undefined;
  if (toolName === AGY_READ_TOOL)
    return textOf(raw.Path)?.trim()
      ? undefined
      : `Sky couldn't read a path from agy's read_file call (${inputKeysOf(toolInput)}), so it was not run`;
  if (
    FILE_TOOLS.includes(toolName) &&
    firstString(raw, PATH_KEYS) === undefined
  )
    return `Sky couldn't read which file agy's ${toolName} call changes (${inputKeysOf(toolInput)}), so it was not run`;
  return undefined;
}

/**
 * agy's tool call in the shape `fxToolCallOf` reads, so the policy sees what it sees of an fx call:
 * `run_command` is a shell call with its command, `send_command_input` a call on a running session
 * (always held), the file tools edits of their path, and any other tool keeps its name. A gated call
 * with no command or path readable is denied by `unreadableAgyCall` before it gets here.
 */
export function agyCallOf(toolName: string, toolInput: unknown): FxToolCall {
  const raw = isRecord(toolInput) ? toolInput : {};
  if (toolName === "run_command")
    return {
      name: "shell",
      title: toolName,
      kind: "execute",
      rawInput: { command: firstString(raw, COMMAND_KEYS) ?? "" },
    };
  if (toolName === "send_command_input")
    return {
      name: "shell",
      title: toolName,
      kind: "execute",
      rawInput: { ...raw },
    };
  const path = firstString(raw, PATH_KEYS);
  if (
    toolName === "write_to_file" ||
    toolName === "write_file" ||
    toolName === "create_file"
  )
    return {
      name: "write_file",
      kind: "edit",
      rawInput: { ...(path && { path }) },
    };
  // a read the gate didn't allow at the socket: a `Read` of its path, which the loop holds
  if (toolName === AGY_READ_TOOL)
    return {
      name: "Read",
      rawInput: { ...(path && { file_path: path }) },
    };
  if ((AGY_GATED_TOOLS as readonly string[]).includes(toolName))
    return {
      name: toolName,
      kind: toolName === "delete_file" ? "delete" : "edit",
      rawInput: { ...(path && { path }) },
    };
  return { name: toolName, rawInput: raw };
}

/**
 * `path` with every link resolved by the kernel's own walk, so a `..` after a link climbs out of the
 * link's target (`path.resolve` and JS `realpathSync` collapse it as text first). A file not made yet is
 * its resolved parent's; any other failure is undefined.
 */
const realPathOf = (path: string): string | undefined => {
  try {
    return realpathSync.native(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") return undefined;
  }
  try {
    return join(realpathSync.native(dirname(path)), basename(path));
  } catch {
    return undefined;
  }
};

/**
 * Where a `read_file` reads, links resolved, when its `Path` is as agy 1.5.28 was measured sending it:
 * a string, absolute, with no `..` segment, no surrounding whitespace and no NUL. Any other shape, or
 * any other key, is undefined, so the call is judged rather than allowed.
 */
const fastReadPathOf = (toolInput: unknown): string | undefined => {
  const path = isRecord(toolInput) ? textOf(toolInput.Path) : undefined;
  if (
    path === undefined ||
    !isAbsolute(path) ||
    path !== path.trim() ||
    path.includes("\0") ||
    path.split(sep).includes("..")
  )
    return undefined;
  return realPathOf(path);
};

const inside = (root: string, path: string) =>
  path === root || path.startsWith(root.endsWith(sep) ? root : root + sep);

/** Whether `toolName` is `read_file` reading a path inside `cwd`, links resolved: the one call allowed without asking. */
export function readsInsideWorktree(
  toolName: string,
  toolInput: unknown,
  cwd: string,
): boolean {
  if (toolName !== AGY_READ_TOOL) return false;
  const path = fastReadPathOf(toolInput);
  if (path === undefined) return false;
  let root: string;
  try {
    root = realpathSync.native(cwd);
  } catch {
    return false;
  }
  return inside(root, path);
}

/** What the runner decides for one call the hook asks about. */
export type GateAnswer = { allow: true } | { allow: false; reason: string };
/** Decides one call; `signal` aborts when the hook stopped waiting, so what was asked of the person is withdrawn. */
export type GateJudge = (
  call: { toolName: string; toolInput: unknown },
  signal: AbortSignal,
) => Promise<GateAnswer>;
export type AgyGate = { close: () => Promise<void> };

const SOCKET_NAME = "agy-gate.sock";
/** Where the run's gate listens: a socket in the run's scratch directory. */
export const agyGateSocketIn = (dir: string) => join(dir, SOCKET_NAME);

// a request is a tool name and what the agent gave the tool; a file write's content can be large
const REQUEST_MAX = 8 * 1024 * 1024;

/** The run's gate socket: one JSON line in (`GateRequest`), one out (`GateReply`), per hook call. */
export async function startAgyGate(options: {
  socketPath: string;
  /** The run's worktree, which a `read_file` must stay inside to be allowed at the socket. */
  cwd: string;
  judge: GateJudge;
}): Promise<AgyGate> {
  rmSync(options.socketPath, { force: true });
  const sockets = new Set<net.Socket>();
  const server = net.createServer((socket) => {
    sockets.add(socket);
    const gone = new AbortController();
    socket.setEncoding("utf8");
    socket.on("close", () => {
      sockets.delete(socket);
      gone.abort();
    });
    socket.on("error", () => {});
    let received = "";
    let taken = false;
    const reply = (answer: GateAnswer) => {
      if (socket.destroyed) return;
      socket.end(
        `${JSON.stringify(answer.allow ? { decision: "allow" } : { decision: "deny", reason: answer.reason })}\n`,
      );
    };
    socket.on("data", (chunk: string) => {
      if (taken) return;
      received += chunk;
      if (received.length > REQUEST_MAX) {
        socket.destroy();
        return;
      }
      const end = received.indexOf("\n");
      if (end < 0) return;
      taken = true;
      let request: unknown;
      try {
        request = JSON.parse(received.slice(0, end));
      } catch {
        request = undefined;
      }
      if (!isRecord(request) || typeof request.toolName !== "string") {
        reply({
          allow: false,
          reason:
            "Sky's runner couldn't read the hook's request, so the call was not run",
        });
        return;
      }
      // the cheap path: a read inside the worktree is answered here, before the judge, the policy or any queue
      if (
        readsInsideWorktree(request.toolName, request.toolInput, options.cwd)
      ) {
        reply({ allow: true });
        return;
      }
      options
        .judge(
          { toolName: request.toolName, toolInput: request.toolInput },
          gone.signal,
        )
        .then(reply, (error: unknown) =>
          reply({
            allow: false,
            reason: `Sky's runner couldn't decide this call (${error instanceof Error ? error.message : String(error)}), so it was not run`,
          }),
        );
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(options.socketPath, resolve);
  });
  return {
    close: async () => {
      for (const socket of sockets) socket.destroy();
      await new Promise<void>((done) => server.close(() => done()));
      rmSync(options.socketPath, { force: true });
    },
  };
}

/** agy's config directory: `$HOME/.gemini/config`, where it reads `hooks.json`. */
export const agyConfigDirOf = (home: string) => join(home, ".gemini", "config");

const SCRIPT_NAME = "sky-agy-gate.sh";
const RUNS_DIR = "sky-agy-gate.runs";

/** The decision a hook that can't run at all prints: agy reads a failing hook as no hook. */
const FALLBACK = JSON.stringify({
  decision: "deny",
  reason: "Sky's hook could not run, so the call was not run",
});

const shellQuote = (s: string) => `'${s.replaceAll("'", `'\\''`)}'`;

/**
 * The hook's script: the runner's own `agy-hook` on the runner's node, and a denial of its own when that
 * prints nothing, so a runner that is gone or a node that won't start is never an exit status agy could
 * read as a failed (and so skipped) hook. The same bytes for every run, so concurrent runs share it:
 * what differs between runs (the socket, the deadline) is in the env each run starts agy with.
 */
export const hookScriptOf = (runner: { execPath: string; script: string }) =>
  `#!/bin/sh
# written by Sky's runner for the length of an agy run; see packages/runner/src/agy-gate.ts
out=$(${shellQuote(runner.execPath)} ${shellQuote(runner.script)} agy-hook 2>/dev/null)
case "$out" in
  *'"decision"'*) printf '%s\\n' "$out" ;;
  *) printf '%s\\n' ${shellQuote(FALLBACK)} ;;
esac
exit 0
`;

/** What went wrong installing the hook; the caller words it as an `agy_unavailable:` error. */
export class HookInstallError extends Error {}

/** `hooks.json` as an object, `{}` when there is none; throws when it holds anything else, which is the user's to fix. */
const readHooksFile = (path: string): Record<string, unknown> => {
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return {};
    throw error;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    parsed = undefined;
  }
  if (!isRecord(parsed))
    throw new Error(
      "agy's hooks.json isn't a JSON object, and Sky won't write over it",
    );
  return parsed;
};

const writeAtomic = (path: string, content: string, mode: number) => {
  const pending = `${path}.${process.pid}.tmp`;
  try {
    writeFileSync(pending, content, { mode, flag: "w" });
    renameSync(pending, path);
  } catch (error) {
    rmSync(pending, { force: true });
    throw error;
  }
};

const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
};

/** Whether `group` is the PreToolUse group this module installs. */
const isOurs = (group: unknown, script: string) =>
  isRecord(group) &&
  Array.isArray(group.hooks) &&
  group.hooks.some((h) => isRecord(h) && h.command === script);

/** The longest timeout on this module's hook in `groups`, 0 when there is none: a live run may need it. */
const ourTimeoutIn = (groups: unknown[], script: string) => {
  let longest = 0;
  for (const group of groups) {
    if (!isRecord(group) || !Array.isArray(group.hooks)) continue;
    for (const hook of group.hooks)
      if (
        isRecord(hook) &&
        hook.command === script &&
        typeof hook.timeout === "number" &&
        Number.isFinite(hook.timeout)
      )
        longest = Math.max(longest, hook.timeout);
  }
  return longest;
};

const LOCK_NAME = "sky-agy-gate.lock";
/** How long an install or uninstall waits for another run's hold on the hook's files. */
const LOCK_WAIT_MS = 5_000;
const LOCK_POLL_MS = 25;

const pause = (ms: number) =>
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

/** Whether the lock's holder is gone: its pid is dead, or it never wrote one in longer than any wait. */
const abandoned = (lockFile: string) => {
  try {
    const pid = Number(readFileSync(lockFile, "utf8"));
    if (Number.isInteger(pid) && pid > 0) return !alive(pid);
    return Date.now() - statSync(lockFile).mtimeMs > LOCK_WAIT_MS;
  } catch {
    // released meanwhile: the next try takes it
    return false;
  }
};

/**
 * Takes the lock on the hook's shared files, so one run's install and another's uninstall can't
 * interleave across runner processes: `lockFile`, created exclusively, holding this process's pid.
 * Waits for it synchronously, up to `LOCK_WAIT_MS`, and breaks it when its holder is dead. Returns what
 * releases it, or `undefined` when another run still holds it; throws when it can't be made at all.
 */
function lockHookFiles(lockFile: string): (() => void) | undefined {
  const until = Date.now() + LOCK_WAIT_MS;
  for (;;) {
    let fd: number;
    try {
      fd = openSync(lockFile, "wx", 0o600);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      if (abandoned(lockFile)) rmSync(lockFile, { force: true });
      else if (Date.now() >= until) return undefined;
      else pause(LOCK_POLL_MS);
      continue;
    }
    try {
      writeSync(fd, String(process.pid));
    } catch (error) {
      rmSync(lockFile, { force: true });
      throw error;
    } finally {
      closeSync(fd);
    }
    return () => rmSync(lockFile, { force: true });
  }
}

/**
 * Installs the hook for one run: the script, `~/.gemini/config/hooks.json` with a `PreToolUse` group on
 * `AGY_HOOK_MATCHER` (the file's other keys and groups are kept), and a marker saying this run needs
 * them. `timeoutSeconds` is agy's limit on the hook, written as the longest of it and the limit already
 * on Sky's group, since another live run may need that one; each run's hook answers by the deadline in
 * the env that run starts agy with, sooner than its limit, because a hook past its limit is skipped and
 * the call runs. Install and uninstall hold `sky-agy-gate.lock` beside `hooks.json`, so concurrent runs
 * of this user can't interleave them. Returns what undoes it, which removes the files only when no other
 * live run still needs them. Throws `HookInstallError` when any of it can't be written, when the lock
 * stays held, or when `hooks.json` isn't a JSON object (which is left as it is); the caller doesn't
 * start agy then.
 */
export function installAgyHook(options: {
  home: string;
  runId: string;
  runner: { execPath: string; script: string | undefined };
  timeoutSeconds: number;
}): () => void {
  const { home, runId, runner } = options;
  const dir = agyConfigDirOf(home);
  const script = join(dir, SCRIPT_NAME);
  const runs = join(dir, RUNS_DIR);
  const hooksFile = join(dir, "hooks.json");
  const lockFile = join(dir, LOCK_NAME);
  let unlock: (() => void) | undefined;
  try {
    if (!isAbsolute(home))
      throw new Error(`HOME ${JSON.stringify(home)} is not an absolute path`);
    if (!runner.script || !isAbsolute(runner.script))
      throw new Error("the runner's own script path is not known");
    mkdirSync(runs, { recursive: true, mode: 0o700 });
    unlock = lockHookFiles(lockFile);
    if (!unlock)
      throw new Error(
        `another run has held ${lockFile} for over ${LOCK_WAIT_MS / 1000} s`,
      );
    const file = readHooksFile(hooksFile);
    const hooks = isRecord(file.hooks) ? file.hooks : {};
    const groups = Array.isArray(hooks.PreToolUse) ? hooks.PreToolUse : [];
    writeFileSync(join(runs, runId), String(process.pid));
    writeAtomic(
      script,
      hookScriptOf({ execPath: runner.execPath, script: runner.script }),
      0o700,
    );
    writeAtomic(
      hooksFile,
      `${JSON.stringify(
        {
          ...file,
          hooks: {
            ...hooks,
            PreToolUse: [
              ...groups.filter((g) => !isOurs(g, script)),
              {
                matcher: AGY_HOOK_MATCHER,
                hooks: [
                  {
                    type: "command",
                    command: script,
                    timeout: Math.max(
                      options.timeoutSeconds,
                      ourTimeoutIn(groups, script),
                    ),
                  },
                ],
              },
            ],
          },
        },
        null,
        2,
      )}\n`,
      0o600,
    );
  } catch (error) {
    if (unlock) undo();
    throw new HookInstallError(
      `${error instanceof Error ? error.message : String(error)} (${hooksFile})`,
    );
  } finally {
    unlock?.();
  }
  return uninstall;

  function uninstall() {
    let release: (() => void) | undefined;
    try {
      release = lockHookFiles(lockFile);
    } catch {
      // no lock to be had: as when another run holds it
    }
    if (!release) {
      // the files stay; once no run is listening, the hook they name denies every call
      rmSync(join(runs, runId), { force: true });
      return;
    }
    try {
      undo();
    } finally {
      release();
    }
  }

  /** Takes this run's marker out and, when no other live run has one, the hook; run under the lock. */
  function undo() {
    rmSync(join(runs, runId), { force: true });
    let others = false;
    try {
      for (const name of readdirSync(runs)) {
        const pid = Number(readFileSync(join(runs, name), "utf8"));
        if (Number.isInteger(pid) && alive(pid)) others = true;
        else rmSync(join(runs, name), { force: true });
      }
    } catch {
      // no runs directory: nothing else holds the hook
    }
    if (others) return;
    rmSync(script, { force: true });
    rmSync(runs, { recursive: true, force: true });
    try {
      const file = readHooksFile(hooksFile);
      const hooks = isRecord(file.hooks) ? file.hooks : {};
      const groups = Array.isArray(hooks.PreToolUse) ? hooks.PreToolUse : [];
      const kept = groups.filter((g) => !isOurs(g, script));
      if (kept.length === groups.length) return;
      const { PreToolUse: _, ...otherEvents } = hooks;
      const { hooks: __, ...otherKeys } = file;
      const next = {
        ...otherKeys,
        ...(kept.length > 0 || Object.keys(otherEvents).length > 0
          ? {
              hooks: {
                ...otherEvents,
                ...(kept.length > 0 && { PreToolUse: kept }),
              },
            }
          : {}),
      };
      if (Object.keys(next).length === 0) rmSync(hooksFile, { force: true });
      else writeAtomic(hooksFile, `${JSON.stringify(next, null, 2)}\n`, 0o600);
    } catch {
      // the file is left as it is; the script it names is gone, so its hook can't run
    }
  }
}
