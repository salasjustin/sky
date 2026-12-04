import { execFile } from "node:child_process";
import {
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { memoryBudget, parseOomKills, SKY_CGROUP } from "@sky/shared";

/** Runs `argv` with the sprite user's passwordless `sudo`; rejects with the command's own error. */
export type Privileged = (argv: string[]) => Promise<void>;

const SUDO_TIMEOUT_MS = 10_000;

export const sudo: Privileged = (argv) =>
  new Promise((resolve, reject) => {
    execFile(
      "sudo",
      ["-n", ...argv],
      { timeout: SUDO_TIMEOUT_MS },
      (error, _stdout, stderr) =>
        error
          ? reject(new Error(stderr.trim().split("\n")[0] || error.message))
          : resolve(),
    );
  });

// The runner takes this oom_score_adj so the kernel, choosing within the cap, picks the process that
// grew over the runner. Lowering it needs privilege, which is why it goes through `sudo`. A child
// inherits it on fork, so each child the runner starts puts itself back at 0 (see `childArgv`): a
// run's build that kept -500 would be shielded like the runner, and the kernel would kill elsewhere.
export const RUNNER_OOM_SCORE_ADJ = -500;

/**
 * The script a child execs through to put itself back at oom_score_adj 0 before it starts anything;
 * raising one's own score needs no privilege. Written from inside the child because a write from the
 * runner after `spawn` returns lands after a shell child has already forked its first command.
 */
export const RESET_OOM_SCORE =
  '{ echo 0 >/proc/self/oom_score_adj; } 2>/dev/null; exec "$0" "$@"';

const EXEC = 'exec "$0" "$@"';

let runnerLowered = false;

/** The `sh -c` script that execs a child: through the reset once the runner's score is lowered. */
export function execScript(): string {
  return runnerLowered ? RESET_OOM_SCORE : EXEC;
}

/** `file` and `args` as the runner starts them: through the reset once its score is lowered, as given otherwise. */
export function childArgv(
  file: string,
  args: readonly string[],
): [string, string[]] {
  return runnerLowered
    ? ["sh", ["-c", RESET_OOM_SCORE, file, ...args]]
    : [file, [...args]];
}

const WRITE = 'echo "$1" > "$2"';

/** The name of the step that puts the runner in the cgroup, which starts that step's failure message. */
export const JOIN_STEP = "join the memory cap's cgroup";

/**
 * The steps of putting the runner under the cap that failed, one message each, naming the step.
 * Once its score is lowered, `childArgv` and `execScript` start its children through the reset.
 */
export async function enterMemoryCap(
  pid: number,
  run: Privileged = sudo,
  cgroup: string = SKY_CGROUP,
): Promise<string[]> {
  const failures: string[] = [];
  const steps: [string, string[], (() => void)?][] = [
    [
      JOIN_STEP,
      ["sh", "-c", WRITE, "sh", String(pid), join(cgroup, "cgroup.procs")],
    ],
    [
      "lower the runner's oom_score_adj",
      [
        "sh",
        "-c",
        WRITE,
        "sh",
        String(RUNNER_OOM_SCORE_ADJ),
        `/proc/${pid}/oom_score_adj`,
      ],
      () => {
        runnerLowered = true;
      },
    ],
  ];
  for (const [name, argv, done] of steps) {
    try {
      await run(argv);
      done?.();
    } catch (error) {
      failures.push(
        `${name}: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }
  return failures;
}

/** The cgroup's `oom_kill` count; undefined when its `memory.events` can't be read. */
export function readOomKills(cgroup: string = SKY_CGROUP): number | undefined {
  try {
    return parseOomKills(readFileSync(join(cgroup, "memory.events"), "utf8"));
  } catch {
    return undefined;
  }
}

/** The cap a run is under and what its cgroup's kill count was when the run began. */
export type CapWatch = {
  capMb: number;
  killsAtStart: number;
  read: () => number | undefined;
};

/** A watch on the run's cgroup; undefined when its kill count can't be read, so no kill can be told. */
export function watchCap(
  capMb: number,
  read: () => number | undefined = readOomKills,
): CapWatch | undefined {
  const killsAtStart = read();
  return killsAtStart === undefined ? undefined : { capMb, killsAtStart, read };
}

/**
 * `watchCap` for a runner whose `enterMemoryCap` returned `failures`: no watch when it did not join
 * the cgroup, since its commands aren't in it and the cgroup's kill count says nothing of the run.
 */
export function watchJoined(
  capMb: number,
  failures: readonly string[],
  read?: () => number | undefined,
): CapWatch | undefined {
  return failures.some((failure) => failure.startsWith(JOIN_STEP))
    ? undefined
    : watchCap(capMb, read);
}

/** How many processes the cgroup has killed for memory since `after` (the run's start by default). */
export function killsSince(
  watch: CapWatch,
  after = watch.killsAtStart,
): number {
  const now = watch.read();
  return now === undefined ? 0 : Math.max(0, now - after);
}

/** The user-level rule file that tells every Claude session, nested ones included, its memory budget. */
export const BUDGET_RULE_FILE = "rules/sky-memory-budget.md";

/**
 * Writes the budget into Claude's user-level rules, which every session on the sprite reads as
 * always-loaded instructions: a nested `claude -p` inherits the session's home, so it finds the same
 * file. Left alone when it already holds the text, as concurrent runs write the same one. Throws when
 * the directory can't be written.
 */
export function writeMemoryBudget(configDir: string, capMb: number): void {
  const file = join(configDir, BUDGET_RULE_FILE);
  const text = `${memoryBudget(capMb)}\n`;
  try {
    if (readFileSync(file, "utf8") === text) return;
  } catch {}
  mkdirSync(dirname(file), { recursive: true });
  const staged = `${file}.${process.pid}.tmp`;
  writeFileSync(staged, text);
  renameSync(staged, file);
}

/** Removes the budget rule, for a run with no cap; a file that isn't there is fine. Throws when it can't be removed. */
export function removeMemoryBudget(configDir: string): void {
  rmSync(join(configDir, BUDGET_RULE_FILE), { force: true });
}
