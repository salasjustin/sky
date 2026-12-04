import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import {
  BUDGET_RULE_FILE,
  enterMemoryCap,
  killsSince,
  type Privileged,
  RUNNER_OOM_SCORE_ADJ,
  readOomKills,
  removeMemoryBudget,
  watchCap,
  watchJoined,
  writeMemoryBudget,
} from "./memory-cap.js";

/** A fresh copy of the module, so whether the runner's score was lowered starts unset. */
const freshCap = async () => {
  vi.resetModules();
  return import("./memory-cap.js");
};

/** This process's own oom_score_adj; undefined off Linux. */
const ownAdj = () => {
  try {
    return readFileSync("/proc/self/oom_score_adj", "utf8").trim();
  } catch {
    return undefined;
  }
};

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "memory-cap-"));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

test("the runner joins the cap's cgroup and lowers its own oom_score_adj, each through sudo", async () => {
  const ran: string[][] = [];
  const run: Privileged = async (argv) => void ran.push(argv);
  expect(await enterMemoryCap(4242, run, "/sys/fs/cgroup/sky")).toEqual([]);
  expect(ran).toEqual([
    [
      "sh",
      "-c",
      'echo "$1" > "$2"',
      "sh",
      "4242",
      "/sys/fs/cgroup/sky/cgroup.procs",
    ],
    [
      "sh",
      "-c",
      'echo "$1" > "$2"',
      "sh",
      String(RUNNER_OOM_SCORE_ADJ),
      "/proc/4242/oom_score_adj",
    ],
  ]);
  expect(RUNNER_OOM_SCORE_ADJ).toBeLessThan(0);
});

test("a step that fails is reported by name and the other still runs", async () => {
  const run: Privileged = async (argv) => {
    if (argv.includes("/proc/7/oom_score_adj"))
      throw new Error("sudo: a password is required");
  };
  expect(await enterMemoryCap(7, run)).toEqual([
    "lower the runner's oom_score_adj: sudo: a password is required",
  ]);
  const joinFails: Privileged = async (argv) => {
    if (argv.some((a) => a.endsWith("cgroup.procs")))
      throw new Error("write error: No such file or directory");
  };
  expect(await enterMemoryCap(7, joinFails)).toEqual([
    "join the memory cap's cgroup: write error: No such file or directory",
  ]);
});

test("oom_kill is read from the cgroup's memory.events, and is undefined where the file is not there", () => {
  writeFileSync(
    join(dir, "memory.events"),
    "low 0\nhigh 9\nmax 2\noom 1\noom_kill 2\n",
  );
  expect(readOomKills(dir)).toBe(2);
  expect(readOomKills(join(dir, "missing"))).toBeUndefined();
});

test("kills are counted from the run's start, not the cgroup's", () => {
  let now: number | undefined = 5;
  const watch = watchCap(7424, () => now);
  expect(watch).toMatchObject({ capMb: 7424, killsAtStart: 5 });
  if (!watch) throw new Error("no watch");
  expect(killsSince(watch)).toBe(0);
  now = 7;
  expect(killsSince(watch)).toBe(2);
  now = undefined;
  expect(killsSince(watch)).toBe(0);
});

test("a runner that did not join the cgroup is not watched, whatever its kill count says", () => {
  const read = () => 4;
  expect(
    watchJoined(
      7424,
      ["join the memory cap's cgroup: write error: No such file"],
      read,
    ),
  ).toBeUndefined();
  // a failure of another step leaves the runner in the cgroup, so it is still watched
  expect(
    watchJoined(
      7424,
      ["lower the runner's oom_score_adj: sudo: a password is required"],
      read,
    ),
  ).toMatchObject({ capMb: 7424, killsAtStart: 4 });
  expect(watchJoined(7424, [], read)).toMatchObject({ killsAtStart: 4 });
});

test("a cgroup whose kills can't be read at the start gives no watch, so no kill is claimed", () => {
  expect(watchCap(7424, () => undefined)).toBeUndefined();
});

test("once the runner's oom_score_adj is lowered, each child it starts execs through a reset to 0 first", async () => {
  const cap = await freshCap();
  expect(cap.childArgv("git", ["status"])).toEqual(["git", ["status"]]);
  expect(cap.execScript()).toBe('exec "$0" "$@"');
  await cap.enterMemoryCap(4242, async () => {});
  expect(cap.childArgv("git", ["status"])).toEqual([
    "sh",
    ["-c", cap.RESET_OOM_SCORE, "git", "status"],
  ]);
  expect(cap.execScript()).toBe(cap.RESET_OOM_SCORE);
});

test("a runner whose oom_score_adj could not be lowered starts its children unchanged", async () => {
  const cap = await freshCap();
  await cap.enterMemoryCap(7, async (argv) => {
    if (argv.includes("/proc/7/oom_score_adj"))
      throw new Error("sudo: a password is required");
  });
  expect(cap.childArgv("git", ["status"])).toEqual(["git", ["status"]]);
  expect(cap.execScript()).toBe('exec "$0" "$@"');
});

// the runner's -500 can't be taken without privilege, so a raised score stands in for it: the reset
// goes back to 0 from either side, and that holds only from a process that started at 0
test.skipIf(ownAdj() !== "0")(
  "a child started through the reset, and what that child starts, run at oom_score_adj 0",
  async () => {
    const cap = await freshCap();
    await cap.enterMemoryCap(4242, async () => {});
    const [file, args] = cap.childArgv("sh", [
      "-c",
      "sh -c 'cat /proc/self/oom_score_adj'; true",
    ]);
    const raised = 'echo 300 > /proc/self/oom_score_adj && exec "$0" "$@"';
    const read = execFileSync("sh", ["-c", raised, file, ...args], {
      encoding: "utf8",
    });
    expect(read.trim()).toBe("0");
  },
);

test("the budget rule is removed where it was written, and a directory with none is left as it is", () => {
  writeMemoryBudget(dir, 7424);
  writeFileSync(join(dir, "rules", "mine.md"), "x");
  removeMemoryBudget(dir);
  expect(existsSync(join(dir, BUDGET_RULE_FILE))).toBe(false);
  expect(readFileSync(join(dir, "rules", "mine.md"), "utf8")).toBe("x");
  expect(() => removeMemoryBudget(dir)).not.toThrow();
  expect(() => removeMemoryBudget(join(dir, "missing"))).not.toThrow();
  expect(existsSync(join(dir, "missing"))).toBe(false);
});
