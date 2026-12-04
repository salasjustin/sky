/** The cgroup v2 mount on a sprite. */
export const CGROUP_ROOT = "/sys/fs/cgroup";
/** The cgroup Sky's work on a sprite runs in, with the memory cap on it. */
export const SKY_CGROUP = `${CGROUP_ROOT}/sky`;

// the least a cap may come to, so a limit set below the reserve still leaves the work room to start
const MIN_CAP_MB = 256;
// `memory.high` as a share of `memory.max`: the kernel reclaims from here, before it kills at the max
const HIGH_SHARE = 0.95;

export type MemoryCap = { maxMb: number; highMb: number };

/**
 * The memory cap of Sky's cgroup: the smaller of what the guest reports (`memTotalMb`) and the
 * configured `limitMb`, less `reserveMb` for the sprite's own processes. `memory.high` sits a little
 * under `memory.max`. Undefined when `limitMb` is 0, which turns the cap off.
 */
export function memoryCap(options: {
  memTotalMb: number;
  limitMb: number;
  reserveMb: number;
}): MemoryCap | undefined {
  const { memTotalMb, limitMb, reserveMb } = options;
  if (limitMb <= 0) return undefined;
  const effective = Math.min(memTotalMb, limitMb);
  const maxMb = Math.max(effective - reserveMb, MIN_CAP_MB);
  return { maxMb, highMb: Math.floor(maxMb * HIGH_SHARE) };
}

/** The `oom_kill` count in a cgroup's `memory.events`; undefined when it holds none. */
export function parseOomKills(events: string): number | undefined {
  const found = /^oom_kill\s+(\d+)$/m.exec(events);
  return found ? Number(found[1]) : undefined;
}

/**
 * What every session on a sprite is told about its memory: the cap, who shares it, and the rule that
 * follows. Read from always-loaded instructions, so a nested `claude -p` sees it as the session does.
 */
export const memoryBudget = (capMb: number) =>
  `Memory budget: all work on this sandbox, yours included, runs under a ${capMb} MB memory cap. The sandbox is killed when its memory passes its host's limit, and every run on it and its uncommitted work with it, and past the cap the kernel kills the process that grew. That budget is shared with the parent session if you are a nested one, every other run on this environment and any preview. So dispatch at most 2 subagents at a time, and never run two builds, type checks or test suites at once.`;
