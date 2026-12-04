import {
  CGROUP_ROOT,
  type MemoryCap,
  memoryCap,
  SKY_CGROUP,
} from "@sky/shared";
import type { Config } from "./config.js";
import { execInSprite, type SpriteOps } from "./sprites.js";

// Sky's work on a sprite runs in a child cgroup with a memory cap, because the sprite's host kills the
// whole machine at its limit while the guest kernel, told it has more, never feels pressure. A boot
// resets all of it, so the setup runs before every runner starts.
//
// The memory controller can only be turned on in the root's `subtree_control` once no process sits in
// the root cgroup, so the root's processes move to an unlimited `base` child first. $1 and $2 are
// `memory.max` and `memory.high` in bytes, $3 the cgroup mount. A failure prints `<step>: <error>` and
// exits 1; a value already in place is not written again, so a second run changes nothing.
export const CGROUP_SETUP = `R="\${3:-${CGROUP_ROOT}}"; S="$R/sky"
fail() { printf '%s: %s\\n' "$1" "$2"; exit 1; }
put() { [ "$(cat "$2" 2>/dev/null)" = "$1" ] && return 0; o=$( { echo "$1" > "$2"; } 2>&1 ) || fail "$3" "$o"; }
grep -qw memory "$R/cgroup.controllers" || fail "memory controller" "not listed in cgroup.controllers"
if ! grep -qw memory "$R/cgroup.subtree_control"; then
  o=$(mkdir -p "$R/base" 2>&1) || fail "create base cgroup" "$o"
  for _ in 1 2 3; do
    pids=$(cat "$R/cgroup.procs")
    [ -n "$pids" ] || break
    for p in $pids; do { echo "$p" > "$R/base/cgroup.procs"; } 2>/dev/null; done
  done
  o=$( { echo +memory > "$R/cgroup.subtree_control"; } 2>&1 ) || fail "enable memory controller" "$o"
fi
o=$(mkdir -p "$S" 2>&1) || fail "create sky cgroup" "$o"
put "$1" "$S/memory.max" "set memory.max"
put "$2" "$S/memory.high" "set memory.high"`;

/**
 * Shell that lifts the cap off a `sky` cgroup an earlier setup left, for when the cap is turned off:
 * previews keep joining that cgroup while it exists, and only a boot removes it. A sprite with no `sky`
 * cgroup is left as it is. $1 is the cgroup mount; a failure prints `reset <file>: <error>` and exits 1.
 */
export const CGROUP_RESET = `S="\${1:-${CGROUP_ROOT}}/sky"
[ -d "$S" ] || exit 0
for f in memory.max memory.high; do
  [ "$(cat "$S/$f" 2>/dev/null)" = max ] && continue
  o=$( { echo max > "$S/$f"; } 2>&1 ) || { printf 'reset %s: %s\\n' "$f" "$o"; exit 1; }
done`;

/**
 * Shell that puts the shell running it, and so the program it then `exec`s and everything that starts,
 * into Sky's cgroup; for the jobs Sky starts outside the runner (a preview's build, app and proxy).
 * Always succeeds: a sprite without the cgroup, or without `sudo`, runs the job uncapped.
 */
export const JOIN_SKY_CGROUP = `{ [ ! -d ${SKY_CGROUP} ] || echo $$ | sudo -n tee ${SKY_CGROUP}/cgroup.procs >/dev/null 2>&1 || true; }`;

const MB = 1024 * 1024;

/** `MemTotal` of `/proc/meminfo`, in MB; undefined when the text holds none. */
export function parseMemTotalMb(meminfo: string): number | undefined {
  const found = /^MemTotal:\s+(\d+)\s+kB$/m.exec(meminfo);
  return found ? Math.floor(Number(found[1]) / 1024) : undefined;
}

export type CapSetup = {
  /** The cap the sprite's cgroup now enforces; absent when it is off or could not be set. */
  cap?: MemoryCap;
  /** Names the step that failed and its error, for the run's `runner.warning`; absent on success or when the cap is off. */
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

/**
 * Makes sure the sprite's Sky cgroup exists with the memory cap the config asks for (see
 * `CGROUP_SETUP`), before a runner or a preview starts. Never throws: the cap is a guard, not a gate,
 * so a step that fails is returned as a `warning` and the work goes ahead uncapped. With the cap off
 * it lifts any cap left from before (see `CGROUP_RESET`) and returns nothing; a reset that fails is
 * only logged.
 */
export async function ensureMemoryCap(
  sprites: SpriteOps,
  spriteName: string,
  config: Pick<Config, "spriteMemoryLimitMb" | "spriteMemoryReserveMb">,
): Promise<CapSetup> {
  if (config.spriteMemoryLimitMb <= 0) {
    await liftMemoryCap(sprites, spriteName);
    return {};
  }
  const uncapped = (step: string) => ({
    warning: `the memory cap was not applied, so this run is not capped: ${step}`,
  });
  try {
    const meminfo = await execInSprite(
      sprites,
      spriteName,
      ["cat", "/proc/meminfo"],
      { op: "meminfo" },
    );
    const memTotalMb =
      meminfo.exitCode === 0 ? parseMemTotalMb(meminfo.stdout) : undefined;
    if (memTotalMb === undefined) {
      return uncapped(
        `read MemTotal: ${meminfo.exitCode === 0 ? "no MemTotal line in /proc/meminfo" : `exit ${meminfo.exitCode}: ${meminfo.stderr.trim()}`}`,
      );
    }
    const cap = memoryCap({
      memTotalMb,
      limitMb: config.spriteMemoryLimitMb,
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
        String(cap.highMb * MB),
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

// the cgroup's memory.current and, from memory.stat, the file cache the kernel can drop at once
const CAP_USAGE = `cat ${SKY_CGROUP}/memory.current && grep '^inactive_file ' ${SKY_CGROUP}/memory.stat`;

/**
 * The memory Sky's cgroup holds that the kernel can't simply drop, in MB: `memory.current` less its
 * inactive file cache, which `memory.high` keeps reclaiming rather than killing for, so a cgroup that
 * has read a lot of files isn't counted full. Undefined when it can't be read, as when the cgroup
 * doesn't exist. Throws when the sprite can't answer.
 */
export async function readCapUsage(
  sprites: SpriteOps,
  spriteName: string,
): Promise<number | undefined> {
  const out = await execInSprite(
    sprites,
    spriteName,
    ["bash", "-c", CAP_USAGE],
    { op: "cgroup-usage" },
  );
  if (out.exitCode !== 0) return undefined;
  return parseCapUsage(out.stdout);
}

/** `memory.current` then the `inactive_file` line, as `CAP_USAGE` prints them; the working set in MB. */
export function parseCapUsage(stdout: string): number | undefined {
  const current = /^(\d+)$/m.exec(stdout);
  const cache = /^inactive_file\s+(\d+)$/m.exec(stdout);
  if (!current || !cache) return undefined;
  return Math.max(0, Number(current[1]) - Number(cache[1])) / MB;
}
