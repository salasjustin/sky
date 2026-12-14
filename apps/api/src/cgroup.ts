import {
  CAPPED_CGROUP,
  CGROUP_ROOT,
  type MemoryCap,
  memoryCap,
  SKY_CGROUP,
} from "@sky/shared";
import type { Config } from "./config.js";
import { execInSprite, type SpriteOps } from "./sprites.js";

const DROP_CACHES = "/proc/sys/vm/drop_caches";

// The setup builds one parent cgroup, `capped`, with two children: `base`, where it moves the processes
// it finds in the root, and `sky` for Sky's runner work (Sky never moves a preview's processes into
// `sky`, as a sprite service moved to another cgroup is reported as exited). The sprite's host kills
// the whole machine at its limit while the guest kernel, told it has more, never feels pressure, so
// `capped` is limited a little under that limit (the kernel then reclaims file cache before the machine
// passes it) and `sky` lower still. `memory.high` is left at `max`: with no swap, a process held between
// it and `memory.max` stalls instead of being killed. A boot resets all of it, so the setup runs before
// every runner starts.
//
// The root's processes move to `base` on every setup, so they and everything they start count against
// `capped` even where the image already enabled the controller (a process that won't move, such as a
// kernel thread, or exits mid-move, is skipped); where the mount is not the kernel's real root, the
// controller also can't be turned on while a process sits there. A sprite set up by an earlier version
// has `base` and `sky` at the root: their processes move to the new ones and the empty groups go.
// The kernel leaves memory charged to the group that first used it, so when this setup moved any
// process, the clean page cache is dropped once afterwards, releasing the cache charged outside `capped`
// before the move (slab, anonymous and mapped memory stay where they were charged); a failure to drop
// it is ignored. The drop runs from an EXIT trap, so a setup that moved processes and then failed a later
// step still releases that cache; the file's path is kept in `drop` at the top, as `fail` exits from inside
// a function, where `$4` is no longer the script's.
// $1 is `sky`'s `memory.max` in bytes, $2 `capped`'s, $3 the cgroup mount, $4 the file that drops the
// page cache. A failure prints `<step>: <error>` and exits 1; a value already in place is not written
// again, so a second run changes nothing.
export const CGROUP_SETUP = `R="\${3:-${CGROUP_ROOT}}"; C="$R/capped"; S="$C/sky"; B="$C/base"; moved=0; drop="\${4:-${DROP_CACHES}}"
trap 'if [ "$moved" = 1 ]; then { sync; echo 1 > "$drop"; } 2>/dev/null || true; fi' EXIT
fail() { printf '%s: %s\\n' "$1" "$2"; exit 1; }
put() { [ "$(cat "$2" 2>/dev/null)" = "$1" ] && return 0; o=$( { echo "$1" > "$2"; } 2>&1 ) || fail "$3" "$o"; }
move() { for _ in 1 2 3; do pids=$(cat "$1/cgroup.procs" 2>/dev/null); [ -n "$pids" ] || return 0; for p in $pids; do { echo "$p" > "$2/cgroup.procs"; } 2>/dev/null && moved=1; done; done; }
grep -qw memory "$R/cgroup.controllers" || fail "memory controller" "not listed in cgroup.controllers"
o=$(mkdir -p "$B" "$S" 2>&1) || fail "create capped cgroups" "$o"
move "$R" "$B"
if ! grep -qw memory "$R/cgroup.subtree_control"; then
  o=$( { echo +memory > "$R/cgroup.subtree_control"; } 2>&1 ) || fail "enable memory controller" "$o"
fi
if ! grep -qw memory "$C/cgroup.subtree_control"; then
  o=$( { echo +memory > "$C/cgroup.subtree_control"; } 2>&1 ) || fail "enable memory controller in capped" "$o"
fi
for g in base sky; do
  [ -d "$R/$g" ] || continue
  move "$R/$g" "$C/$g"
  rmdir "$R/$g" 2>/dev/null
done
put "$2" "$C/memory.max" "set capped memory.max"
put "$1" "$S/memory.max" "set memory.max"
put max "$S/memory.high" "set memory.high"`;

/**
 * Shell that lifts the caps off the cgroups an earlier setup left (`capped`, `sky`, and the root-level
 * `sky` of an older layout), for when the cap is turned off: the groups stay while they hold processes,
 * and only a boot removes them. A sprite with none of them is left as it is. $1 is the cgroup mount; a
 * failure prints `reset <file>: <error>` and exits 1.
 */
export const CGROUP_RESET = `R="\${1:-${CGROUP_ROOT}}"
for d in "$R/capped" "$R/capped/sky" "$R/sky"; do
  [ -d "$d" ] || continue
  for f in memory.max memory.high; do
    [ -e "$d/$f" ] || continue
    [ "$(cat "$d/$f" 2>/dev/null)" = max ] && continue
    o=$( { echo max > "$d/$f"; } 2>&1 ) || { printf 'reset %s: %s\\n' "\${d#$R/}/$f" "$o"; exit 1; }
  done
done`;

const MB = 1024 * 1024;

/** `MemTotal` of `/proc/meminfo`, in MB; undefined when the text holds none. */
export function parseMemTotalMb(meminfo: string): number | undefined {
  const found = /^MemTotal:\s+(\d+)\s+kB$/m.exec(meminfo);
  return found ? Math.floor(Number(found[1]) / 1024) : undefined;
}

export type CapSetup = {
  /** The cap the sprite's cgroup now enforces; absent when it is off or could not be set. */
  cap?: MemoryCap;
  /** Names the step that failed and its error, for a run's `runner.warning` or the log; absent on success or when the cap is off. */
  warning?: string;
};

/** `step: error` from the setup script's stdout, else what the exec itself said. */
function failedStep(out: {
  exitCode: number;
  stdout: string;
  stderr: string;
}): string {
  const line = out.stdout.trim().split("\n")[0];
  if (line) return line;
  const said = out.stderr.trim().split("\n")[0];
  return `run the cgroup setup: exit ${out.exitCode}${said ? `: ${said}` : ""}`;
}

/** What the sprite's exec answers while its container is still starting, as when a sleeping sprite wakes. */
const CONTAINER_STARTING = /container `[^`]*` does not exist/;
/** How many times, and how far apart, the setup's first read is tried while the container starts. */
export const WAKE_ATTEMPTS = 5;
export const WAKE_RETRY_MS = 1000;

/**
 * Reads `/proc/meminfo`, the setup's first exec in the sprite and so the one that meets a container
 * still starting: retried while the exec says so, up to `WAKE_ATTEMPTS` reads in all, since a launch or
 * provisioning on a sprite that has just woken would otherwise go uncapped. Any other failure is
 * returned at once.
 */
async function readMeminfo(sprites: SpriteOps, spriteName: string) {
  for (let attempt = 1; ; attempt++) {
    const out = await execInSprite(
      sprites,
      spriteName,
      ["cat", "/proc/meminfo"],
      { op: "meminfo" },
    );
    if (
      out.exitCode === 0 ||
      attempt >= WAKE_ATTEMPTS ||
      !CONTAINER_STARTING.test(out.stderr)
    )
      return out;
    await new Promise((resolve) => setTimeout(resolve, WAKE_RETRY_MS));
  }
}

/**
 * Makes sure the sprite's Sky cgroup exists with the memory cap the config asks for (see
 * `CGROUP_SETUP`), before a runner starts and when an environment is provisioned. The limit it
 * caps below is the environment's `memoryMb` when it has one, else the server's; a server limit of 0
 * still turns the cap off. Never
 * throws: the cap is a guard, not a gate, so a step that fails is returned as a `warning` and the work
 * goes ahead uncapped. With the cap off it lifts any cap left from before (see `CGROUP_RESET`) and
 * returns nothing; a reset that fails is only logged.
 */
export async function ensureMemoryCap(
  sprites: SpriteOps,
  spriteName: string,
  config: Pick<Config, "spriteMemoryLimitMb" | "spriteMemoryReserveMb">,
  envMemoryMb: number | null = null,
): Promise<CapSetup> {
  if (config.spriteMemoryLimitMb <= 0) {
    await liftMemoryCap(sprites, spriteName);
    return {};
  }
  const uncapped = (step: string) => ({
    warning: `the memory cap was not applied, so the work on this sprite is not capped: ${step}`,
  });
  try {
    const meminfo = await readMeminfo(sprites, spriteName);
    const memTotalMb =
      meminfo.exitCode === 0 ? parseMemTotalMb(meminfo.stdout) : undefined;
    if (memTotalMb === undefined) {
      return uncapped(
        `read MemTotal: ${meminfo.exitCode === 0 ? "no MemTotal line in /proc/meminfo" : `exit ${meminfo.exitCode}: ${meminfo.stderr.trim()}`}`,
      );
    }
    const cap = memoryCap({
      memTotalMb,
      limitMb: envMemoryMb ?? config.spriteMemoryLimitMb,
      reserveMb: config.spriteMemoryReserveMb,
    });
    if (!cap) return {};
    const out = await execInSprite(
      sprites,
      spriteName,
      [
        "sudo",
        "-n",
        "bash",
        "-c",
        CGROUP_SETUP,
        "_",
        String(cap.maxMb * MB),
        String(cap.parentMb * MB),
        CGROUP_ROOT,
      ],
      { op: "cgroup-setup" },
    );
    if (out.exitCode !== 0) return uncapped(failedStep(out));
    return { cap };
  } catch (err) {
    return uncapped(
      `reach the sprite: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
}

async function liftMemoryCap(
  sprites: SpriteOps,
  spriteName: string,
): Promise<void> {
  try {
    const out = await execInSprite(
      sprites,
      spriteName,
      ["sudo", "-n", "bash", "-c", CGROUP_RESET, "_", CGROUP_ROOT],
      { op: "cgroup-reset" },
    );
    if (out.exitCode !== 0) {
      sprites.log(
        `lifting the memory cap on ${spriteName} failed: ${out.stdout.trim() || out.stderr.trim() || `exit ${out.exitCode}`}`,
      );
    }
  } catch (err) {
    sprites.log(
      `lifting the memory cap on ${spriteName} failed: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
}

// each cgroup's memory.current and, from memory.stat, the counters its reclaimable file cache is worked out from
const CAP_USAGE = `set -e; for g in ${CAPPED_CGROUP} ${SKY_CGROUP}; do echo "== $g"; cat "$g/memory.current"; grep -E '^(file|shmem|file_dirty|file_writeback) ' "$g/memory.stat"; done`;

/** What each of the two caps holds, in MB, that the kernel can't simply drop. */
export type CapUsage = { cappedMb: number; skyMb: number };

/**
 * The memory `capped` and `sky` each hold, in MB: `memory.current` less the clean file cache, active
 * or inactive, which the kernel reclaims rather than kills for, so a cgroup that has read a lot of
 * files isn't counted full. tmpfs and shared memory, and dirty or writeback pages, stay counted: with
 * no swap they can't be dropped. Undefined when either can't be read, as when the cgroups don't exist.
 * Throws when the sprite can't answer.
 */
export async function readCapUsage(
  sprites: SpriteOps,
  spriteName: string,
): Promise<CapUsage | undefined> {
  const out = await execInSprite(
    sprites,
    spriteName,
    ["bash", "-c", CAP_USAGE],
    { op: "cgroup-usage" },
  );
  if (out.exitCode !== 0) return undefined;
  return parseCapUsage(out.stdout);
}

/**
 * A cgroup's working set in MB from its `memory.current` (a line of digits alone) and its `memory.stat`
 * `file`, `shmem`, `file_dirty` and `file_writeback` lines: `memory.current` less the clean file cache.
 * Undefined when any of them is missing.
 */
export function workingSetMb(section: string): number | undefined {
  const stat = (key: string) => {
    const line = new RegExp(`^${key}\\s+(\\d+)$`, "m").exec(section);
    return line ? Number(line[1]) : undefined;
  };
  const current = /^(\d+)$/m.exec(section);
  const file = stat("file");
  const shmem = stat("shmem");
  const dirty = stat("file_dirty");
  const writeback = stat("file_writeback");
  if (
    !current ||
    file === undefined ||
    shmem === undefined ||
    dirty === undefined ||
    writeback === undefined
  ) {
    return undefined;
  }
  // type-based counters, not active_file + inactive_file: those are LRU lists, which hold dirty pages and leave shmem on the anon list
  const reclaimable = Math.max(0, file - shmem - dirty - writeback);
  return Math.max(0, Number(current[1]) - reclaimable) / MB;
}

/** Each cgroup's section of `CAP_USAGE`'s output (`== <path>`, `memory.current`, its `memory.stat` lines), as working sets. */
export function parseCapUsage(stdout: string): CapUsage | undefined {
  const workingSet = (path: string) => {
    const section = stdout
      .split(/^== /m)
      .find((part) => part.startsWith(`${path}\n`));
    return section ? workingSetMb(section) : undefined;
  };
  const cappedMb = workingSet(CAPPED_CGROUP);
  const skyMb = workingSet(SKY_CGROUP);
  return cappedMb === undefined || skyMb === undefined
    ? undefined
    : { cappedMb, skyMb };
}
