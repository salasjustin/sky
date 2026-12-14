import { spawnSync } from "node:child_process";
import {
  chmodSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SpritesClient } from "@fly/sprites";
import type { RunId } from "@sky/shared";
import { afterEach, beforeEach, expect, test } from "vitest";
import {
  collectDiagnostics,
  type Diagnostics,
  killLinesWithin,
  parseCommitted,
  parseFree,
  restartSince,
} from "./memory.js";
import { KnownSecrets } from "./redact.js";
import { SPRITES_TIMEOUT_MS, type SpriteOps } from "./sprites.js";
import { spritesToken, stubSprites } from "./testing/sprites.js";

const header =
  "               total        used        free      shared  buff/cache   available";

test("parseFree reads the Mem row's total, used and available and the Swap row's total and used", () => {
  expect(
    parseFree(`${header}
Mem:           16000        9019        1500         100        5000        6200
Swap:           2048         512        1536
`),
  ).toEqual({
    totalMb: 16_000,
    usedMb: 9019,
    availableMb: 6200,
    swapTotalMb: 2048,
    swapUsedMb: 512,
  });
});

test("parseFree takes a missing Swap row as no swap", () => {
  expect(
    parseFree(`${header}
Mem:           16000        9019        1500         100        5000        6200
`),
  ).toMatchObject({ availableMb: 6200, swapTotalMb: 0, swapUsedMb: 0 });
});

test("parseFree reads nothing from a Mem row whose buff/cache exceeds its total", () => {
  // an impossible reading: more page cache than memory
  expect(
    parseFree(`${header}
Mem:            8192        8192           0           0        8922           0
Swap:              0           0           0
`),
  ).toBeUndefined();
  // at the total it is still a reading
  expect(
    parseFree(`${header}
Mem:            8192         100           0           0        8192        8000
`),
  ).toMatchObject({ totalMb: 8192, availableMb: 8000 });
});

// two readings of the idle 16 GB v2 sprite `sky-v2-test`, a few seconds apart with nothing started between
const V2_FREE_BEFORE = `${header}
Mem:           16015        9599        6051           3         715        6416
Swap:              0           0           0
`;
const V2_FREE_AFTER = `${header}
Mem:           16015       15000         643           3         723        1015
Swap:              0           0           0
`;

test("parseFree takes a v2 sprite's misleading row as a reading: its buff/cache is under its total", () => {
  expect(parseFree(V2_FREE_BEFORE)).toMatchObject({ availableMb: 6416 });
  expect(parseFree(V2_FREE_AFTER)).toMatchObject({
    totalMb: 16_015,
    usedMb: 15_000,
    availableMb: 1015,
  });
});

const MiB = 1024 * 1024;

/**
 * `COMMITTED_SCRIPT`'s output, with any part overridden or left out: meminfo, `memory.current` and
 * `memory.max` as the same sprite printed them; the `memory.stat` counters weren't measured, and
 * default to no file cache.
 */
const committedOutput = ({
  memTotal = "16400128",
  memAvailable = "5239856",
  committedAs = "427328",
  current = "41029632",
  stat = "file 0\nshmem 0\nfile_dirty 0\nfile_writeback 0",
  max = "max",
}: {
  memTotal?: string;
  memAvailable?: string;
  committedAs?: string;
  current?: string;
  stat?: string;
  max?: string;
} = {}) =>
  [
    "== meminfo",
    `MemTotal:       ${memTotal} kB`,
    "MemFree:         4952100 kB",
    `MemAvailable:    ${memAvailable} kB`,
    `Committed_AS:     ${committedAs} kB`,
    "== memory.current and memory.stat",
    current,
    stat,
    "== memory.max",
    max,
    "",
  ].join("\n");

test("parseCommitted reads the sprite's committed memory and the headroom against MemTotal when memory.max is max", () => {
  expect(parseCommitted(committedOutput())).toEqual({
    totalMb: 16_015,
    availableMb: 5117,
    committedMb: 418,
    cgroupWorkingSetMb: 40,
    limitMb: 16_015,
    limitBy: "MemTotal",
    usedMb: 418,
    usedBy: "Committed_AS",
    leftMb: 15_597,
  });
});

test("parseCommitted measures against a numeric memory.max, and counts memory.current when it is the larger", () => {
  expect(
    parseCommitted(
      committedOutput({
        max: String(8192 * MiB),
        current: String(7500 * MiB),
      }),
    ),
  ).toMatchObject({
    cgroupMaxMb: 8192,
    limitMb: 8192,
    limitBy: "memory.max",
    usedMb: 7500,
    usedBy: "memory.current",
    leftMb: 692,
  });
});

test("parseCommitted doesn't count the clean file cache in memory.current, which the kernel drops rather than kills for", () => {
  // after a clone and a build: 15,000 MB charged, 14,000 MB of it file cache, 100 MB of that shmem and 50 dirty
  expect(
    parseCommitted(
      committedOutput({
        current: String(15_000 * MiB),
        stat: `file ${14_000 * MiB}\nshmem ${100 * MiB}\nfile_dirty ${50 * MiB}\nfile_writeback 0`,
      }),
    ),
  ).toMatchObject({
    cgroupWorkingSetMb: 1150,
    usedMb: 1150,
    usedBy: "memory.current",
    leftMb: 14_865,
  });
});

test("parseCommitted leaves no negative headroom when Committed_AS is overcommitted past the limit", () => {
  expect(
    parseCommitted(committedOutput({ committedAs: String(18_000 * 1024) })),
  ).toMatchObject({ usedMb: 18_000, leftMb: 0 });
});

test("parseCommitted reads nothing when a figure is missing", () => {
  for (const out of [
    "",
    committedOutput({ committedAs: "" }),
    committedOutput({ memTotal: "" }),
    committedOutput({ memAvailable: "" }),
    // `cat` failed: the heading with nothing under it
    committedOutput({ current: "" }),
    committedOutput({ stat: "" }),
    committedOutput({ max: "" }),
    "== meminfo\ncat: /proc/meminfo: Permission denied\n== memory.current and memory.stat\n1\n== memory.max\nmax\n",
  ]) {
    expect(parseCommitted(out)).toBeUndefined();
  }
});

test("parseFree reads nothing from output it doesn't recognise", () => {
  for (const out of [
    "",
    "free: not found\n",
    `${header}\nMem:           16000        9019\n`,
    // procps before 3.3.10: the last column is `cached`, not what a new process can claim
    `             total       used       free     shared    buffers     cached
Mem:         16000       9019       1500        100        300       4700
Swap:            0          0          0
`,
  ]) {
    expect(parseFree(out)).toBeUndefined();
  }
});

/** A diagnostics report taken `uptimeSec` after the sprite booted, with `ps` and the kernel section as given. */
const report = ({
  uptimeSec = "5000.12",
  ps = "4242 1 3100000 12:03 node server.js",
  kernel = ["== kernel kills"],
}: {
  uptimeSec?: string | null;
  ps?: string;
  kernel?: string[];
}) =>
  [
    "== free -m",
    header,
    "Mem:           16000        9019        1500         100        5000        6200",
    "== uptime",
    " 17:03:01 up 1:23,  0 users,  load average: 9.10, 4.20, 1.70",
    ...(uptimeSec === null ? [] : ["== seconds since boot", uptimeSec]),
    "== top processes by RSS (pid ppid rss_kb elapsed command)",
    ps,
    ...kernel,
    "",
  ].join("\n");

test("killLinesWithin keeps the kernel's kill lines logged within the last `withinSec` seconds, by the sprite's own clock", () => {
  const recent =
    "[ 4990.500000] Out of memory: Killed process 3912 (node) total-vm:9012344kB";
  const reaped = "[ 4991.000000] oom_reaper: reaped process 3912 (node)";
  const old = "[ 1200.000000] Out of memory: Killed process 812 (node)";
  const text = report({ kernel: ["== kernel kills", old, recent, reaped] });
  expect(killLinesWithin(text, 60)).toEqual([recent, reaped]);
  expect(killLinesWithin(text, 4_000)).toEqual([old, recent, reaped]);
  expect(killLinesWithin(text, 5)).toEqual([]);
});

test("killLinesWithin finds no kill lines in a report without the kernel section, whatever the processes say", () => {
  const text = report({
    ps: "77 1 2000 00:10 grep -i killed process",
    kernel: [],
  });
  expect(killLinesWithin(text, 60)).toEqual([]);
});

test("killLinesWithin counts a kill line only after the kernel marker at the start of a line", () => {
  const text = report({
    ps: '91 1 3000 00:01 bash -c { echo "== kernel kills"; [ 4999.0] Out of memory: Killed process 1 (x)',
    kernel: ["== kernel kills", "dmesg not readable"],
  });
  expect(killLinesWithin(text, 60)).toEqual([]);
});

test("killLinesWithin can't place a kill line without the sprite's uptime or the line's timestamp, so counts none", () => {
  const line = "[ 4990.5] Out of memory: Killed process 3912 (node)";
  expect(
    killLinesWithin(
      report({ uptimeSec: null, kernel: ["== kernel kills", line] }),
      60,
    ),
  ).toEqual([]);
  expect(
    killLinesWithin(
      report({ uptimeSec: "garbled", kernel: ["== kernel kills", line] }),
      60,
    ),
  ).toEqual([]);
  expect(
    killLinesWithin(
      report({
        kernel: [
          "== kernel kills",
          "Out of memory: Killed process 3912 (node)",
        ],
      }),
      60,
    ),
  ).toEqual([]);
});

// the diagnostics script, run for real under bash with stand-ins for the sprite's own tools
const STUB_UPTIME_SEC = 90_000;
const realTool = (name: string) => {
  const found = spawnSync("sh", ["-c", `command -v ${name}`], {
    encoding: "utf8",
  }).stdout.trim();
  if (!found) throw new Error(`no ${name} on this machine`);
  return found;
};

let tools: string;
beforeEach(() => {
  tools = mkdtempSync(join(tmpdir(), "sky-memory-tools-"));
});
afterEach(() => {
  rmSync(tools, { recursive: true, force: true });
});

const stubTool = (name: string, body: string) => {
  writeFileSync(join(tools, name), `#!/bin/sh\n${body}\n`);
  chmodSync(join(tools, name), 0o755);
};

/** A PATH holding only coreutils the script needs plus stand-ins for `free`, `ps`, `uptime` and `dmesg`. */
function sprite({
  dmesg,
  processes = [
    "4242 1 3100000 12:03 node server.js",
    "77 1 2000 00:10 sleep 9",
  ],
  uptime = " 17:03:01 up 1 day,  1:00,  0 users",
}: {
  dmesg: string[] | "unreadable";
  processes?: string[];
  /** The line `uptime` prints. */
  uptime?: string;
}) {
  for (const name of ["head", "grep", "tail"]) {
    symlinkSync(realTool(name), join(tools, name));
  }
  // `cut` also reads /proc/uptime, which the sprite's own clock must answer here
  stubTool(
    "cut",
    `case "$*" in *"/proc/uptime"*) echo ${STUB_UPTIME_SEC}.00;; *) exec ${realTool("cut")} "$@";; esac`,
  );
  const mem =
    "Mem:           16000        9019        1500         100        5000        6200";
  stubTool(
    "free",
    `printf '%s\\n' '               total        used        free      shared  buff/cache   available' '${mem}' 'Swap:              0           0           0'`,
  );
  stubTool("uptime", `echo '${uptime}'`);
  stubTool(
    "ps",
    `[ "$1" = "-eo" ] || exit 2\nprintf '%s\\n' ${processes.map((l) => `'${l}'`).join(" ")}`,
  );
  stubTool(
    "dmesg",
    dmesg === "unreadable"
      ? "echo 'dmesg: read kernel buffer failed: Operation not permitted' >&2; exit 1"
      : `printf '%s\\n' ${dmesg.map((l) => `'${l}'`).join(" ")}`,
  );
}

/** Collects diagnostics from the stub sprite, its script run under bash with `tools` as the whole PATH. */
function collectOver(
  startedAtMsAgo: number,
  extraKnown: readonly string[] = [],
) {
  const wire = stubSprites();
  wire.sprites.add("sprite-a");
  const exec = wire.exec;
  wire.exec = (argv) => {
    if (argv[0] !== "bash") return exec(argv);
    const out = join(tools, "report.txt");
    const ran = spawnSync(realTool("bash"), ["-c", argv[2] ?? "", "_", out], {
      env: { PATH: tools },
      encoding: "utf8",
    });
    wire.files.set(argv[4] ?? "", readFileSync(out));
    return { exitCode: ran.status ?? 1, stderr: ran.stderr };
  };
  const ops: SpriteOps = {
    client: new SpritesClient(spritesToken),
    log: () => {},
    secrets: new KnownSecrets(),
    timeoutMs: SPRITES_TIMEOUT_MS,
    longTimeoutMs: SPRITES_TIMEOUT_MS,
  };
  return collectDiagnostics(
    ops,
    "sprite-a",
    "run_x" as RunId,
    Date.now() - startedAtMsAgo,
    extraKnown,
  );
}

test("the real diagnostics script's report is read by the parser: memory, and only the kill lines within the run's age", async () => {
  const stamp = (agoSec: number) =>
    `[${(STUB_UPTIME_SEC - agoSec).toFixed(6)}]`;
  const old = `${stamp(5 * 3600)} Out of memory: Killed process 812 (node) total-vm:9012344kB`;
  const recent = `${stamp(10)} Out of memory: Killed process 3912 (node) total-vm:9012344kB`;
  sprite({
    dmesg: [old, `${stamp(20)} eth0: link up`, recent],
  });
  const diagnostics = await collectOver(60_000);

  expect(diagnostics.memory).toEqual({
    totalMb: 16_000,
    usedMb: 9019,
    availableMb: 6200,
    swapTotalMb: 0,
    swapUsedMb: 0,
  });
  expect(diagnostics.killLines).toEqual([recent]);
  for (const part of [
    "== free -m",
    "== uptime",
    "== top processes by RSS",
    "4242 1 3100000 12:03 node server.js",
    "== kernel kills",
    old,
  ]) {
    expect(diagnostics.text).toContain(part);
  }
  // the script keeps only the kill lines of dmesg's output
  expect(diagnostics.text).not.toContain("eth0: link up");
});

test("the real diagnostics script reports an unreadable dmesg as such and finds no kill line, the rest of the report intact", async () => {
  sprite({ dmesg: "unreadable" });
  const diagnostics = await collectOver(60_000);

  expect(diagnostics.text).toContain("dmesg not readable");
  expect(diagnostics.killLines).toEqual([]);
  expect(diagnostics.memory?.availableMb).toBe(6200);
});

test("a known value straddling a process line's 240th column is redacted whole, and the line is cut to 240 after", async () => {
  // no credential pattern matches it, as with an agent token: only the exact value can redact it
  const token = "a7Kq9ZxW2mB4nR8tY1uV6cE3dF5gH0jL2pS4wX7zQ9k";
  const line = `4242 1 3100000 12:03 node server.js ${"-v ".repeat(60)}--token=${token} --port 3000`;
  expect(line.indexOf(token)).toBeLessThan(240);
  expect(line.indexOf(token) + token.length).toBeGreaterThan(240);
  sprite({ dmesg: [], processes: [line] });
  const diagnostics = await collectOver(60_000, [token]);

  expect(diagnostics.text).not.toContain(token.slice(0, 8));
  expect(diagnostics.text).toContain("--token=[redacted]");
  const stored = diagnostics.text
    .split("\n")
    .find((l) => l.startsWith("4242 "));
  expect(stored).toHaveLength(240);
  expect(diagnostics.text).not.toContain("--port 3000");
});

test("a process line is kept to its 240th column and cut past it, while a longer line outside the process section comes through whole", async () => {
  const padded = (head: string, length: number) =>
    head + "p".repeat(length - head.length);
  const fits = padded("4242 1 3100000 12:03 node a ", 240);
  const over = `${padded("77 1 2000 00:10 node b ", 240)}Q`;
  const uptime = ` 17:03:01 up 1 day, ${"u".repeat(300)}`;
  const kill = `[${(STUB_UPTIME_SEC - 10).toFixed(6)}] Out of memory: Killed process 3912 (node) total-vm:9012344kB`;
  sprite({ dmesg: [kill], processes: [fits, over], uptime });
  const lines = (await collectOver(60_000)).text.split("\n");

  expect(lines).toContain(fits);
  expect(lines).toContain(over.slice(0, 240));
  expect(lines).not.toContain(over);
  expect(lines).toContain(uptime);
  // the process section ends at the next heading: it and the kill line under it come through as they were
  const heading = lines.indexOf("== kernel kills");
  expect(lines[heading - 1]).toBe(over.slice(0, 240));
  expect(lines[heading + 1]).toBe(kill);
});

// the runner up at 1_000 s, the probe set out and the report taken at 1_600 s (epoch ms): with the 30 s
// margin at both edges, only a restart strictly between 1_030 s and 1_570 s is inside the run
const span = {
  runnerStartedAt: 1_000_000,
  probeStartedAt: 1_600_000,
  now: 1_600_000,
};
const ages = (bootAgeSec?: number, initAgeSec?: number): Diagnostics => ({
  text: "",
  killLines: [],
  bootAgeSec,
  initAgeSec,
});

test.each([
  [31, "at 1_569 s, the probe's side"],
  [30.5, "at 1_569.5 s, the probe's side"],
  [569, "at 1_031 s, the runner's side"],
  [569.5, "at 1_030.5 s, the runner's side"],
])("restartSince counts a boot %s s old (%s) as a reboot", (ageSec) => {
  expect(restartSince(ages(ageSec), span)).toEqual({
    kind: "rebooted",
    ageSec,
  });
});

test.each([
  [30, "at 1_570 s, the probe's margin itself"],
  [29.5, "at 1_570.5 s, past the probe's margin"],
  [570, "at 1_030 s, the runner's margin itself"],
  [570.5, "at 1_029.5 s, inside the runner's margin"],
])("restartSince counts a boot %s s old (%s) as no restart", (ageSec) => {
  expect(restartSince(ages(ageSec), span)).toBeUndefined();
});

test("restartSince reads the init age by the same edges, as a processes restart", () => {
  expect(restartSince(ages(24_000, 569.5), span)).toEqual({
    kind: "processes",
    ageSec: 569.5,
  });
  expect(restartSince(ages(24_000, 30.5), span)).toEqual({
    kind: "processes",
    ageSec: 30.5,
  });
  expect(restartSince(ages(24_000, 30), span)).toBeUndefined();
  expect(restartSince(ages(24_000, 570), span)).toBeUndefined();
});

test("restartSince names a reboot over a processes restart when both ages are inside the run", () => {
  expect(restartSince(ages(300, 200), span)).toEqual({
    kind: "rebooted",
    ageSec: 300,
  });
});

test("restartSince counts a report without ages as no restart", () => {
  expect(restartSince(ages(), span)).toBeUndefined();
});

test("restartSince reads each age against the `now` it is given", () => {
  const later = { ...span, now: 1_700_000 };
  // 569.5 s before 1_700 s is 1_130.5 s: inside; 100 s before is 1_600 s: after the probe's margin
  expect(restartSince(ages(569.5), later)).toEqual({
    kind: "rebooted",
    ageSec: 569.5,
  });
  expect(restartSince(ages(100), later)).toBeUndefined();
});
