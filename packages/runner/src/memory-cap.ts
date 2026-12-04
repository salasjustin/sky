import { execFile } from "node:child_process";
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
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
// grew over the runner. Lowering it needs privilege, which is why it goes through `sudo`; what the
// runner starts afterwards inherits it, so among those the biggest still goes first.
export const RUNNER_OOM_SCORE_ADJ = -500;

const WRITE = 'echo "$1" > "$2"';

/** What the runner could not do to protect itself at the cap, one message per step, naming the step. */
export async function enterMemoryCap(
  pid: number,
  run: Privileged = sudo,
  cgroup: string = SKY_CGROUP,
): Promise<string[]> {
  const failures: string[] = [];
  const steps: [string, string[]][] = [
    [
      "join the memory cap's cgroup",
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
    ],
  ];
  for (const [name, argv] of steps) {
    try {
      await run(argv);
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
