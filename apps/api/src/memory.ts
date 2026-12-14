import type { RunId } from "@sky/shared";
import { workingSetMb } from "./cgroup.js";
import { redact } from "./redact.js";
import {
  execInSprite,
  readSpriteText,
  type SpriteOps,
  spriteCall,
} from "./sprites.js";

/** What `free -m` reports of a sprite, in MB. `availableMb` is what a new process can claim without swapping. */
export type Memory = {
  totalMb: number;
  usedMb: number;
  availableMb: number;
  swapTotalMb: number;
  swapUsedMb: number;
};

/**
 * The Mem row's total, used and available columns and the Swap row's total and used; undefined when
 * `free` printed no Mem row, or a header not ending in `available` (procps before 3.3.10 ends in `cached`).
 * Also undefined when buff/cache exceeds total, which no real page cache can do: a sprite's
 * platform-managed memory can report it, so the row says nothing of what a new process can claim.
 * A v2 sprite's row can mislead without tripping that guard: an idle 16,015 MB one read used 9,599
 * then 15,000 MB, available 6,416 then 1,015 MB, seconds apart, with buff/cache 723 MB, while it had
 * committed 427 MB (see `readCommitted`).
 */
export function parseFree(stdout: string): Memory | undefined {
  if (!/^\s+total\s.*\savailable$/m.test(stdout)) return undefined;
  const mem = /^Mem:\s+(\d+)\s+(\d+)\s+\d+\s+\d+\s+(\d+)\s+(\d+)/m.exec(stdout);
  if (!mem) return undefined;
  if (Number(mem[3]) > Number(mem[1])) return undefined;
  const swap = /^Swap:\s+(\d+)\s+(\d+)/m.exec(stdout);
  return {
    totalMb: Number(mem[1]),
    usedMb: Number(mem[2]),
    availableMb: Number(mem[4]),
    swapTotalMb: Number(swap?.[1] ?? 0),
    swapUsedMb: Number(swap?.[2] ?? 0),
  };
}

/**
 * The sprite's memory by `free -m`; undefined when `free` fails or prints something unreadable, which
 * says nothing of the memory. Throws when the sprite can't answer. The exec wakes a sleeping sprite.
 */
export async function readMemory(
  ops: SpriteOps,
  spriteName: string,
): Promise<Memory | undefined> {
  const out = await execInSprite(ops, spriteName, ["free", "-m"], {
    op: "free",
  });
  return out.exitCode === 0 ? parseFree(out.stdout) : undefined;
}

/**
 * What a sprite's processes hold, in MB, from `/proc/meminfo` and its root cgroup: on a v2 sprite the
 * platform manages the memory, and `free -m`'s used and available columns can say it is nearly full
 * while its processes have committed a few hundred MB. `limitMb` is the cgroup's `memory.max`, or
 * `MemTotal` when that is `max` (no limit), as `limitBy` says; `usedMb` is the larger of `Committed_AS`
 * and the cgroup's working set (`memory.current` less the clean file cache the kernel drops rather
 * than kills for), as `usedBy` says; `leftMb` is the one less the other, never below 0.
 */
export type Committed = {
  totalMb: number;
  availableMb: number;
  committedMb: number;
  cgroupWorkingSetMb: number;
  /** Undefined when `memory.max` is `max`. */
  cgroupMaxMb?: number;
  limitMb: number;
  limitBy: "MemTotal" | "memory.max";
  usedMb: number;
  usedBy: "Committed_AS" | "memory.current";
  leftMb: number;
};

const KB_PER_MB = 1024;
const BYTES_PER_MB = 1024 * 1024;
const MEMINFO_MARK = "== meminfo";
const CGROUP_MARK = "== memory.current and memory.stat";
const CGROUP_MAX_MARK = "== memory.max";
// each file under its own heading, so one that can't be read leaves its section empty rather than
// shifting the rest; from memory.stat, the counters `workingSetMb` works the reclaimable file cache out from
const COMMITTED_SCRIPT = `echo "${MEMINFO_MARK}"; cat /proc/meminfo
echo "${CGROUP_MARK}"; cat /sys/fs/cgroup/memory.current; grep -E '^(file|shmem|file_dirty|file_writeback) ' /sys/fs/cgroup/memory.stat
echo "${CGROUP_MAX_MARK}"; cat /sys/fs/cgroup/memory.max
exit 0`;

/**
 * `COMMITTED_SCRIPT`'s output as a `Committed`; undefined when any of `MemTotal`, `MemAvailable`,
 * `Committed_AS`, `memory.current`, the `memory.stat` counters or `memory.max` is missing, which
 * says nothing of the memory.
 */
export function parseCommitted(stdout: string): Committed | undefined {
  const section = (mark: string) => {
    const start = stdout.indexOf(`${mark}\n`);
    if (start < 0) return "";
    const body = stdout.slice(start + mark.length + 1);
    const end = body.search(/^== /m);
    return end < 0 ? body : body.slice(0, end);
  };
  const meminfo = section(MEMINFO_MARK);
  const kb = (key: string) => {
    const line = new RegExp(`^${key}:\\s+(\\d+) kB$`, "m").exec(meminfo);
    return line ? Number(line[1]) : undefined;
  };
  const total = kb("MemTotal");
  const available = kb("MemAvailable");
  const committed = kb("Committed_AS");
  const workingSet = workingSetMb(section(CGROUP_MARK));
  const max = /^(\d+|max)$/m.exec(section(CGROUP_MAX_MARK));
  if (
    total === undefined ||
    available === undefined ||
    committed === undefined ||
    workingSet === undefined ||
    !max
  ) {
    return undefined;
  }
  const totalMb = Math.floor(total / KB_PER_MB);
  const committedMb = Math.ceil(committed / KB_PER_MB);
  const cgroupWorkingSetMb = Math.ceil(workingSet);
  const cgroupMaxMb =
    max[1] === "max" ? undefined : Math.floor(Number(max[1]) / BYTES_PER_MB);
  const limitMb = cgroupMaxMb ?? totalMb;
  const usedMb = Math.max(committedMb, cgroupWorkingSetMb);
  return {
    totalMb,
    availableMb: Math.floor(available / KB_PER_MB),
    committedMb,
    cgroupWorkingSetMb,
    ...(cgroupMaxMb === undefined ? {} : { cgroupMaxMb }),
    limitMb,
    limitBy: cgroupMaxMb === undefined ? "MemTotal" : "memory.max",
    usedMb,
    usedBy:
      committedMb >= cgroupWorkingSetMb ? "Committed_AS" : "memory.current",
    // overcommit can put Committed_AS past the limit; the headroom then is none, not a negative
    leftMb: Math.max(0, limitMb - usedMb),
  };
}

// how much of an unusable reading a log line quotes
const UNUSABLE_MAX = 300;

/**
 * The sprite's committed memory (see `Committed`), or, when the exec exits nonzero or prints
 * something `parseCommitted` can't read, `unusable` saying what came back, cut to `UNUSABLE_MAX`.
 * Throws when the sprite can't answer.
 */
export async function readCommitted(
  ops: SpriteOps,
  spriteName: string,
): Promise<{ committed: Committed } | { unusable: string }> {
  const out = await execInSprite(
    ops,
    spriteName,
    ["bash", "-c", COMMITTED_SCRIPT],
    { op: "committed-memory" },
  );
  // redacted before it is cut, so a cut can't split a secret
  const quote = (text: string) =>
    JSON.stringify(
      redact(text.trim(), [...ops.secrets.values()]).slice(0, UNUSABLE_MAX),
    );
  if (out.exitCode !== 0) {
    return { unusable: `exit ${out.exitCode}: ${quote(out.stderr)}` };
  }
  const committed = parseCommitted(out.stdout);
  return committed
    ? { committed }
    : { unusable: `unrecognised output: ${quote(out.stdout)}` };
}

// the lines the kernel logs when it kills a process for memory
const KERNEL_KILL = "out of memory|oom-kill|oom_reaper|killed process";
const KERNEL_KILL_LINE = new RegExp(KERNEL_KILL, "i");
const KERNEL_MARK = "== kernel kills";
const UPTIME_MARK = "== seconds since boot";
const INIT_MARK = "== seconds since pid 1 started";
const PROCESSES_MARK =
  "== top processes by RSS (pid ppid rss_kb elapsed command)";
// how much of a process line the report keeps, cut only after redaction so a cut can't split a secret
const PROCESS_LINE_MAX = 240;

// into a file rather than back over the exec: its frames carry no length, and a few KB re-chunked by an
// intermediary is misread (see `execLogged`); each command's failure is part of the report, never the script's.
// `LC_ALL=C`: a locale with a comma decimal prints the load as `0,52, 0,58`, which `parseLoad5` misreads.
// Command lines are capped far past `PROCESS_LINE_MAX` only to bound the file: argv can run to megabytes
const DIAGNOSTICS_SCRIPT = `{
echo "== free -m"; free -m
echo "== uptime"; LC_ALL=C uptime
echo "${UPTIME_MARK}"; cut -d' ' -f1 /proc/uptime
echo "${INIT_MARK}"; LC_ALL=C ps -o etimes= -p 1
echo "${PROCESSES_MARK}"; LC_ALL=C ps -eo pid=,ppid=,rss=,etime=,args= --sort=-rss | head -n 12 | cut -c1-8192
echo "${KERNEL_MARK}"; if k=$(dmesg 2>&1); then printf '%s\\n' "$k" | grep -iE '${KERNEL_KILL}' | tail -n 8 | cut -c1-240; else echo "dmesg not readable"; fi
} >"$1" 2>&1; exit 0`;

/**
 * The kernel's kill lines in a diagnostics report logged within the last `withinSec` seconds: `dmesg`
 * stamps each line in seconds since boot, which the report's own uptime turns into an age, so no clock
 * is compared across machines. A line without a stamp, or a report without the uptime or the kernel
 * section, can't be placed in the window and counts as no kill.
 */
export function killLinesWithin(report: string, withinSec: number): string[] {
  const kernel = report.search(new RegExp(`^${KERNEL_MARK}$`, "m"));
  const uptime = new RegExp(`^${UPTIME_MARK}\n(\\d+(?:\\.\\d+)?)$`, "m").exec(
    report,
  );
  if (kernel < 0 || !uptime) return [];
  const uptimeSec = Number(uptime[1]);
  return report
    .slice(kernel)
    .split("\n")
    .slice(1)
    .filter((line) => {
      const stamp = /^\[\s*(\d+(?:\.\d+)?)\]/.exec(line);
      return (
        stamp !== null &&
        uptimeSec - Number(stamp[1]) <= withinSec &&
        KERNEL_KILL_LINE.test(line)
      );
    });
}

const secondsAfter = (report: string, mark: string): number | undefined => {
  const found = new RegExp(`^${mark}\n\\s*(\\d+(?:\\.\\d+)?)$`, "m").exec(
    report,
  );
  return found ? Number(found[1]) : undefined;
};

/** The 5-minute load average on the report's `uptime` line; undefined when it isn't there. */
function parseLoad5(report: string): number | undefined {
  const found = /load averages?:\s*[\d.]+[,\s]+([\d.]+)/.exec(report);
  return found ? Number(found[1]) : undefined;
}

/** The most of a sprite's diagnostics written to a log line. */
export const DIAGNOSTICS_MAX = 3_400;

export type Diagnostics = {
  /** The report, redacted and bounded; says why when it couldn't be collected. */
  text: string;
  memory?: Memory;
  /** The kernel's kill lines since the run began: it killed a process for memory meanwhile. */
  killLines: string[];
  /** Seconds since the machine booted, and since its pid 1 started; undefined where the report lacks them. */
  bootAgeSec?: number;
  initAgeSec?: number;
  /** The 5-minute load average. */
  load5?: number;
};

/** How the sprite restarted, and how many seconds before the diagnostics were taken. */
export type Restart = { kind: "rebooted" | "processes"; ageSec: number };

// how far inside the runner's run a restart must fall; it also absorbs the latency between the report's
// ages being taken and the `now` they're read against
const RESTART_MARGIN_SEC = 30;

/**
 * Whether a sprite restarted under a running runner: the machine booted (`rebooted`), or booted
 * earlier but its pid 1 started (`processes`), at `now - ageSec`, more than `RESTART_MARGIN_SEC` after
 * `runnerStartedAt` (the run's `run.started`) and more than that before `probeStartedAt` (when the
 * probe's first exec on the sprite set out), all epoch ms. Not a restart: a boot before the runner was
 * up, such as the launch's wake of a cold sprite, or after the probe set out, which is the probe's own
 * wake of a sprite that slept under the run. A report without the ages counts as no restart.
 */
export function restartSince(
  { bootAgeSec, initAgeSec }: Diagnostics,
  span: { runnerStartedAt: number; probeStartedAt: number; now: number },
): Restart | undefined {
  const after = span.runnerStartedAt + RESTART_MARGIN_SEC * 1000;
  const before = span.probeStartedAt - RESTART_MARGIN_SEC * 1000;
  const within = (ageSec: number) => {
    const at = span.now - ageSec * 1000;
    return at > after && at < before;
  };
  if (bootAgeSec !== undefined && within(bootAgeSec)) {
    return { kind: "rebooted", ageSec: bootAgeSec };
  }
  if (initAgeSec !== undefined && within(initAgeSec)) {
    return { kind: "processes", ageSec: initAgeSec };
  }
  return undefined;
}

/** `text` cut to `DIAGNOSTICS_MAX` for a log line, noting how much it dropped. */
export const bounded = (text: string) =>
  text.length <= DIAGNOSTICS_MAX
    ? text
    : `${text.slice(0, DIAGNOSTICS_MAX)}\n… (${text.length - DIAGNOSTICS_MAX} characters omitted)`;

/** The report with each line of its process section, up to the next `== ` heading, cut to `PROCESS_LINE_MAX`. */
function cutProcessLines(report: string): string {
  const lines = report.split("\n");
  const start = lines.indexOf(PROCESSES_MARK);
  if (start < 0) return report;
  const end = lines.findIndex((line, i) => i > start && line.startsWith("== "));
  return lines
    .map((line, i) =>
      i > start && (end < 0 || i < end)
        ? line.slice(0, PROCESS_LINE_MAX)
        : line,
    )
    .join("\n");
}

/**
 * What a sprite looked like when a run's runner was found gone: memory and swap, the biggest processes
 * by RSS with their command lines, uptime, and the kernel's kill lines where `dmesg` is readable. Only
 * kill lines logged since `startedAt` (epoch ms, the run's creation) are `killLines`: the kernel's
 * buffer outlives runs, and a kill from before this one says nothing of its runner.
 * `text` is redacted, and only its process lines are cut: the event that stores it cuts it whole, after
 * redacting it again with the live tokens, and a log line uses `bounded`.
 * Never throws: a sprite that can't answer is reported in `text`, and the caller fails the run anyway.
 */
export async function collectDiagnostics(
  ops: SpriteOps,
  spriteName: string,
  runId: RunId,
  startedAt: number,
  /** Values besides the registered secrets to scrub from `text`, such as the live agent tokens. */
  extraKnown: readonly string[] = [],
): Promise<Diagnostics> {
  const known = [...ops.secrets.values(), ...extraKnown];
  const path = `/tmp/sky-diagnostics-${runId}.txt`;
  try {
    const out = await execInSprite(
      ops,
      spriteName,
      ["bash", "-c", DIAGNOSTICS_SCRIPT, "_", path],
      { op: "diagnostics" },
    );
    if (out.exitCode !== 0) {
      return {
        text: redact(
          `diagnostics unavailable: exit ${out.exitCode}: ${out.stderr.trim()}`,
          known,
        ),
        killLines: [],
      };
    }
    // the report is taken by now, so this window reaches back at least to `startedAt`
    const withinSec = (Date.now() - startedAt) / 1000;
    let raw: string;
    try {
      raw = await spriteCall(ops, spriteName, { op: "read-diagnostics" }, () =>
        readSpriteText(ops, spriteName, path),
      );
    } finally {
      // best effort: a file left in /tmp holds nothing the sprite's own `ps` doesn't
      void execInSprite(ops, spriteName, ["rm", "-f", path], {
        op: "rm-diagnostics",
      }).catch(() => {});
    }
    // command lines can carry a secret
    const text = cutProcessLines(redact(raw, known));
    return {
      text: text.trim(),
      memory: parseFree(text),
      killLines: killLinesWithin(text, withinSec),
      bootAgeSec: secondsAfter(text, UPTIME_MARK),
      initAgeSec: secondsAfter(text, INIT_MARK),
      load5: parseLoad5(text),
    };
  } catch (err) {
    return {
      text: redact(
        `diagnostics unavailable: ${err instanceof Error ? err.message : String(err)}`,
        known,
      ),
      killLines: [],
    };
  }
}
