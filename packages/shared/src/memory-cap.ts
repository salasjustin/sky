/** The cgroup v2 mount on a sprite. */
export const CGROUP_ROOT = "/sys/fs/cgroup";
/**
 * The cgroup that holds the sprite's processes (its `base` child for those that were in the root at
 * setup, and `sky`), so the kernel reclaims file cache before the machine passes its host's limit.
 */
export const CAPPED_CGROUP = `${CGROUP_ROOT}/capped`;
/** The cgroup Sky's work on a sprite runs in, with the memory cap on it. */
export const SKY_CGROUP = `${CAPPED_CGROUP}/sky`;

// the least a cap may come to, so a limit set below the reserve still leaves the work room to start
const MIN_CAP_MB = 256;
// what the parent cgroup leaves free of the effective limit, for the kernel's own memory
const PARENT_HEADROOM_MB = 256;

export type MemoryCap = {
  /** `memory.max` of the `sky` cgroup. */
  maxMb: number;
  /** `memory.max` of the `capped` cgroup that holds it and the processes that were in the root. */
  parentMb: number;
};

/**
 * The memory caps of a sprite's cgroups. The effective limit is the smaller of what the guest reports
 * (`memTotalMb`) and the configured `limitMb`; `sky` gets it less `reserveMb`, and the parent holding
 * both gets it less 256 MB for the kernel, so the sprite's own processes have at least the
 * difference. `sky` never exceeds the parent, and neither goes below 256 MB. Undefined when `limitMb`
 * is 0 or less, which turns the cap off.
 */
export function memoryCap(options: {
  memTotalMb: number;
  limitMb: number;
  reserveMb: number;
}): MemoryCap | undefined {
  const { memTotalMb, limitMb, reserveMb } = options;
  if (limitMb <= 0) return undefined;
  const effective = Math.min(memTotalMb, limitMb);
  const parentMb = Math.max(effective - PARENT_HEADROOM_MB, MIN_CAP_MB);
  const maxMb = Math.min(Math.max(effective - reserveMb, MIN_CAP_MB), parentMb);
  return { maxMb, parentMb };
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
  `Memory budget: Sky's work on this sandbox, yours included, runs under a ${capMb} MB memory cap. Past the cap the kernel kills the process that grew; past its host's limit the whole sandbox is killed, with every run on it and their uncommitted work. That budget is shared with the parent session if you are a nested one, every other run on this environment and any preview. So dispatch at most 2 subagents at a time, and never run two builds, type checks or test suites at once.`;
