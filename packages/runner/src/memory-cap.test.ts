import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, test } from "vitest";
import {
  enterMemoryCap,
  killsSince,
  type Privileged,
  RUNNER_OOM_SCORE_ADJ,
  readOomKills,
  watchCap,
} from "./memory-cap.js";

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

test("a cgroup whose kills can't be read at the start gives no watch, so no kill is claimed", () => {
  expect(watchCap(7424, () => undefined)).toBeUndefined();
});
