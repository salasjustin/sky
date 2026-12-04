import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, test } from "vitest";
import {
  CGROUP_RESET,
  CGROUP_SETUP,
  JOIN_SKY_CGROUP,
  parseCapUsage,
  parseMemTotalMb,
} from "./cgroup.js";

let root: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "sky-cgroup-"));
});
afterEach(() => {
  rmSync(root, { recursive: true, force: true });
  rmSync(`${root}-bin`, { recursive: true, force: true });
  rmSync(dropFile(), { force: true });
});

/** A cgroup mount as the sprite has it before Sky: the controller listed, none enabled, pids in the root. */
function sprite(controllers = "cpuset cpu io memory pids") {
  writeFileSync(join(root, "cgroup.controllers"), `${controllers}\n`);
  writeFileSync(join(root, "cgroup.subtree_control"), "");
  writeFileSync(join(root, "cgroup.procs"), "1\n2\n");
}

/**
 * The two cgroup behaviors the stand-in's plain files lack, for a test that relies on them:
 * - a write of a pid to a `cgroup.procs` appends it there and takes it out of every other group's
 *   (done by an `echo` function that bash loads through BASH_ENV; it finds the file being written
 *   from the shell's stdout);
 * - `rmdir` of a group that still holds a process fails with EBUSY, and removes an empty one.
 */
function kernelStandIn() {
  const bin = binDir();
  const log = join(bin, "moves");
  writeFileSync(log, "");
  writeFileSync(
    join(bin, "rmdir"),
    `#!/bin/sh
for d in "$@"; do
  if [ -s "$d/cgroup.procs" ]; then
    echo "rmdir: $d: Device or resource busy" >&2
    exit 1
  fi
  rm -rf "$d"
done
`,
    { mode: 0o755 },
  );
  writeFileSync(
    join(bin, "env.sh"),
    `echo() {
  builtin echo "$@"
  case "$1" in ''|*[!0-9]*) return 0;; esac
  local dest f
  dest=$(readlink "/proc/$$/fd/1")
  case "$dest" in */cgroup.procs) ;; *) return 0;; esac
  sed -i "/^$1 /d" "${log}"
  printf '%s %s\\n' "$1" "$dest" >> "${log}"
  for f in $(find "${root}" -name cgroup.procs); do
    [ "$f" = "$dest" ] || sed -i "/^$1\\$/d" "$f"
  done
  awk -v d="$dest" '$2 == d { print $1 }' "${log}" > "$dest"
}
`,
  );
  return { PATH: `${bin}:${process.env.PATH}`, BASH_ENV: join(bin, "env.sh") };
}

/**
 * The directory every run puts first on PATH, holding a `sync` that only records its call: the real
 * one would flush the host's disks. A setup that drops the page cache runs `sync` once, just before.
 */
function binDir() {
  const bin = `${root}-bin`;
  mkdirSync(bin, { recursive: true });
  writeFileSync(
    join(bin, "sync"),
    `#!/bin/sh\nprintf x >> "${join(bin, "syncs")}"\n`,
    { mode: 0o755 },
  );
  return bin;
}
const syncCalls = () => {
  const log = join(`${root}-bin`, "syncs");
  return existsSync(log) ? readFileSync(log, "utf8").length : 0;
};

/**
 * Root's pid 1 stands in for a kernel thread: writing it to a cgroup.procs fails, any other pid is
 * written as usual.
 */
function pid1WontMove() {
  const bin = binDir();
  writeFileSync(
    join(bin, "env.sh"),
    `echo() { [ "$1" = 1 ] && case "$(readlink /proc/$$/fd/1)" in */cgroup.procs) return 1;; esac; builtin echo "$@"; }\n`,
  );
  return { BASH_ENV: join(bin, "env.sh") };
}

/** Where the setup is told to write its page cache drop, instead of the real /proc/sys/vm/drop_caches. */
const dropFile = () => `${root}-drop`;
const dropped = () =>
  existsSync(dropFile()) && readFileSync(dropFile(), "utf8").trim();

const run = (
  max = 7783743488,
  parent = 8321499136,
  standIn?: Record<string, string>,
  drop = dropFile(),
) =>
  spawnSync(
    "bash",
    ["-c", CGROUP_SETUP, "_", String(max), String(parent), root, drop],
    {
      encoding: "utf8",
      // bash's error text is localized; the tests match its English
      env: {
        ...process.env,
        LC_ALL: "C",
        PATH: `${binDir()}:${process.env.PATH}`,
        ...standIn,
      },
    },
  );
const read = (path: string) => readFileSync(join(root, path), "utf8").trim();

const PAST = new Date("2000-01-01T00:00:00Z");

/** Sets every file's modification time to PAST, so a rewrite shows as a newer one on any filesystem. */
function backdate(dir = root) {
  for (const name of readdirSync(dir)) {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) backdate(path);
    else utimesSync(path, PAST, PAST);
  }
}

/** Every file under the mount with its content and modification time. */
function snapshot(dir = root): Record<string, string> {
  const out: Record<string, string> = {};
  for (const name of readdirSync(dir)) {
    const path = join(dir, name);
    const stat = statSync(path);
    if (stat.isDirectory()) Object.assign(out, snapshot(path));
    else out[path] = `${readFileSync(path, "utf8")}@${stat.mtimeMs}`;
  }
  return out;
}

test("the setup puts the root's processes in capped/base, turns the memory controller on in the root and in capped, and caps capped and capped/sky", () => {
  sprite();
  const out = run();
  expect(out.status).toBe(0);
  expect(out.stdout).toBe("");
  expect(read("cgroup.subtree_control")).toContain("+memory");
  expect(read("capped/cgroup.subtree_control")).toContain("+memory");
  // the last pid moved lands in base; the real cgroup file appends, this stand-in overwrites
  expect(read("capped/base/cgroup.procs")).toBe("2");
  expect(read("capped/memory.max")).toBe("8321499136");
  expect(read("capped/sky/memory.max")).toBe("7783743488");
  // base holds what was in the root, with no limit of its own below capped's
  expect(existsSync(join(root, "capped/base/memory.max"))).toBe(false);
  // no memory.high: with no swap it would stall processes instead of killing one
  expect(read("capped/sky/memory.high")).toBe("max");
  expect(existsSync(join(root, "capped/memory.high"))).toBe(false);
  // nothing at the root's level but capped
  expect(existsSync(join(root, "sky"))).toBe(false);
  expect(existsSync(join(root, "base"))).toBe(false);
});

/** A sprite an earlier version set up: `base` and `sky` at the root, sky capped with a memory.high. */
function oldLayout() {
  sprite();
  writeFileSync(join(root, "cgroup.subtree_control"), "+memory\n");
  writeFileSync(join(root, "cgroup.procs"), "");
  mkdirSync(join(root, "base"));
  writeFileSync(join(root, "base/cgroup.procs"), "10\n11\n");
  mkdirSync(join(root, "sky"));
  writeFileSync(join(root, "sky/cgroup.procs"), "20\n");
  writeFileSync(join(root, "sky/memory.max"), "7783743488\n");
  writeFileSync(join(root, "sky/memory.high"), "7394556928\n");
}

test("a sprite with the old base and sky at the root has their processes moved under capped, and the empty groups removed", () => {
  oldLayout();
  const standIn = kernelStandIn();
  const out = run(7783743488, 8321499136, standIn);
  expect(out.status).toBe(0);
  expect(out.stdout).toBe("");
  // every pid of each group, and the stand-in's rmdir only removes a group the move emptied
  expect(read("capped/base/cgroup.procs")).toBe("10\n11");
  expect(read("capped/sky/cgroup.procs")).toBe("20");
  expect(existsSync(join(root, "base"))).toBe(false);
  expect(existsSync(join(root, "sky"))).toBe(false);
  // the old memory.high is gone from the group the processes now run in
  expect(read("capped/sky/memory.high")).toBe("max");
  expect(read("capped/sky/memory.max")).toBe("7783743488");
  expect(read("capped/memory.max")).toBe("8321499136");
  expect(read("capped/cgroup.subtree_control")).toContain("+memory");
  // and a run after the migration changes nothing
  backdate();
  const first = snapshot();
  expect(run(7783743488, 8321499136, standIn).status).toBe(0);
  expect(snapshot()).toEqual(first);
});

test("a second run changes nothing: no file is rewritten, and no cache is dropped again", () => {
  sprite();
  const standIn = kernelStandIn();
  expect(run(7783743488, 8321499136, standIn).status).toBe(0);
  expect(dropped()).toBe("1");
  rmSync(dropFile());
  backdate();
  const first = snapshot();
  const second = run(7783743488, 8321499136, standIn);
  expect(second.status).toBe(0);
  expect(second.stdout).toBe("");
  expect(snapshot()).toEqual(first);
  // the root has nothing left to move, so there is no cache charged outside capped to release
  expect(dropped()).toBe(false);
  expect(syncCalls()).toBe(1);
});

test("the first setup drops the page cache once, after the root's processes moved", () => {
  sprite();
  expect(run().status).toBe(0);
  expect(dropped()).toBe("1");
  // the move loop makes three passes over the root; the drop is not repeated per pass
  expect(syncCalls()).toBe(1);
});

test("the setup drops the page cache through /proc/sys/vm/drop_caches unless told otherwise", () => {
  // a literal pin: a wrong path here fails silently (the drop's failure is ignored), so nothing else would notice
  expect(CGROUP_SETUP).toMatch(/drop="\$\{4:-\/proc\/sys\/vm\/drop_caches\}"/);
  expect(CGROUP_SETUP).toContain('echo 1 > "$drop"');
});

test("a page cache drop that can't be written still leaves the setup done, with the caps in place", () => {
  sprite();
  // a real kernel creates a cgroup's `cgroup.subtree_control` with the directory; the stand-in's
  // `mkdir -p` in the script can't, so the file is there before the script reads it
  mkdirSync(join(root, "capped"));
  writeFileSync(join(root, "capped/cgroup.subtree_control"), "");
  const out = run(7783743488, 8321499136, undefined, join(root, "no/such/dir"));
  expect(out.status).toBe(0);
  expect(out.stdout).toBe("");
  expect(out.stderr).toBe("");
  // the drop was tried (sync ran just before it) and is the only thing that failed
  expect(syncCalls()).toBe(1);
  expect(existsSync(join(root, "no"))).toBe(false);
  expect(read("capped/memory.max")).toBe("8321499136");
  expect(read("capped/sky/memory.max")).toBe("7783743488");
});

test("a setup that moved processes and then fails a later step still drops the page cache, and prints only the step line", () => {
  sprite();
  mkdirSync(join(root, "capped/memory.max"), { recursive: true });
  const out = run();
  expect(out.status).toBe(1);
  // the trap's sync and drop add nothing to stdout
  expect(out.stdout).toMatch(
    /^set capped memory\.max: [^\n]*Is a directory\n$/,
  );
  // the root's processes had moved before the step failed
  expect(read("capped/base/cgroup.procs")).toBe("2");
  expect(syncCalls()).toBe(1);
  expect(dropped()).toBe("1");
});

test("a setup that fails before moving any process drops no cache", () => {
  sprite("cpuset cpu io pids");
  expect(run().status).toBe(1);
  expect(dropped()).toBe(false);
  expect(syncCalls()).toBe(0);
});

test("a setup that moved nothing and then fails a later step drops no cache", () => {
  sprite();
  writeFileSync(join(root, "cgroup.procs"), "1\n");
  mkdirSync(join(root, "capped/memory.max"), { recursive: true });
  const out = run(7783743488, 8321499136, pid1WontMove());
  expect(out.status).toBe(1);
  expect(out.stdout).toMatch(
    /^set capped memory\.max: [^\n]*Is a directory\n$/,
  );
  expect(dropped()).toBe(false);
  expect(syncCalls()).toBe(0);
});

test("a migration from the old layout drops the page cache too", () => {
  oldLayout();
  expect(run(7783743488, 8321499136, kernelStandIn()).status).toBe(0);
  expect(dropped()).toBe("1");
});

test("a sprite whose image already enables the controller still has its root processes moved into capped/base", () => {
  sprite();
  writeFileSync(join(root, "cgroup.subtree_control"), "+memory\n");
  const out = run(7783743488, 8321499136, kernelStandIn());
  expect(out.status).toBe(0);
  expect(read("capped/base/cgroup.procs")).toBe("1\n2");
  expect(read("cgroup.procs")).toBe("");
  expect(dropped()).toBe("1");
});

test("a root process that won't move is skipped silently, and a root of only those drops no cache", () => {
  sprite();
  writeFileSync(join(root, "cgroup.procs"), "1\n");
  const out = run(7783743488, 8321499136, pid1WontMove());
  expect(out.status).toBe(0);
  expect(out.stdout).toBe("");
  expect(read("capped/memory.max")).toBe("8321499136");
  expect(dropped()).toBe(false);
  expect(syncCalls()).toBe(0);
});

test("a root holding one process that won't move and one that does moves the one, finishes the setup, and drops the page cache", () => {
  sprite();
  // sprite()'s root holds pids 1 and 2
  const out = run(7783743488, 8321499136, pid1WontMove());
  expect(out.status).toBe(0);
  expect(out.stdout).toBe("");
  expect(read("capped/base/cgroup.procs")).toBe("2");
  expect(read("capped/memory.max")).toBe("8321499136");
  expect(read("capped/sky/memory.max")).toBe("7783743488");
  expect(dropped()).toBe("1");
  expect(syncCalls()).toBe(1);
});

test("a changed cap is written on the next run, and only the changed values", () => {
  sprite();
  const standIn = kernelStandIn();
  expect(run(7783743488, 8321499136, standIn).status).toBe(0);
  backdate();
  const first = snapshot();
  expect(run(3000000000, 3500000000, standIn).status).toBe(0);
  const second = snapshot();
  expect(read("capped/sky/memory.max")).toBe("3000000000");
  expect(read("capped/memory.max")).toBe("3500000000");
  for (const unchanged of [
    "capped/base/cgroup.procs",
    "capped/sky/memory.high",
    "capped/cgroup.subtree_control",
    "cgroup.subtree_control",
  ]) {
    expect(second[join(root, unchanged)]).toBe(first[join(root, unchanged)]);
  }
});

test("a kernel without the memory controller fails naming that step", () => {
  sprite("cpuset cpu io pids");
  const out = run();
  expect(out.status).toBe(1);
  expect(out.stdout.trim()).toBe(
    "memory controller: not listed in cgroup.controllers",
  );
});

test("a controller that can't be enabled fails naming that step and the error", () => {
  sprite();
  rmSync(join(root, "cgroup.subtree_control"));
  mkdirSync(join(root, "cgroup.subtree_control"));
  const out = run();
  expect(out.status).toBe(1);
  expect(out.stdout).toMatch(/^enable memory controller: .*Is a directory/);
});

test("a controller that can't be enabled in capped fails naming that step and the error, and the processes it moved still get the page cache dropped", () => {
  sprite();
  mkdirSync(join(root, "capped"));
  mkdirSync(join(root, "capped/cgroup.subtree_control"));
  const out = run();
  expect(out.status).toBe(1);
  // the whole stdout is the one step line: the EXIT trap's sync and drop print nothing
  expect(out.stdout).toMatch(
    /^enable memory controller in capped: [^\n]*Is a directory\n$/,
  );
  // the root's processes had moved before the step failed
  expect(read("capped/base/cgroup.procs")).toBe("2");
  expect(syncCalls()).toBe(1);
  expect(dropped()).toBe("1");
});

const reset = () =>
  spawnSync("bash", ["-c", CGROUP_RESET, "_", root], {
    encoding: "utf8",
    env: { ...process.env, LC_ALL: "C" },
  });

test("with the cap off, the reset lifts every limit off the cgroups an earlier setup capped", () => {
  sprite();
  expect(run().status).toBe(0);
  const out = reset();
  expect(out.status).toBe(0);
  expect(out.stdout).toBe("");
  expect(read("capped/memory.max")).toBe("max");
  expect(read("capped/sky/memory.max")).toBe("max");
  expect(read("capped/sky/memory.high")).toBe("max");
});

test.each(["capped", "capped/sky"])(
  "with the cap off, the reset lifts a memory.high above max in %s",
  (dir) => {
    sprite();
    expect(run().status).toBe(0);
    // an earlier version's memory.high; capped/memory.high doesn't exist until one is written
    writeFileSync(join(root, dir, "memory.high"), "7394556928\n");
    const out = reset();
    expect(out.status).toBe(0);
    expect(read(`${dir}/memory.high`)).toBe("max");
  },
);

test("with the cap off, the reset also lifts the sky cgroup an older layout left at the root", () => {
  oldLayout();
  const out = reset();
  expect(out.status).toBe(0);
  expect(read("sky/memory.max")).toBe("max");
  expect(read("sky/memory.high")).toBe("max");
});

test("with the cap off, the reset leaves a sprite with no sky cgroup untouched", () => {
  sprite();
  const before = snapshot();
  const out = reset();
  expect(out.status).toBe(0);
  expect(out.stdout).toBe("");
  // no cgroup created, no root process moved, the controller not enabled
  expect(snapshot()).toEqual(before);
});

test("MemTotal is read from /proc/meminfo in MB", () => {
  expect(parseMemTotalMb("MemTotal:       16379764 kB\nMemFree:  1 kB\n")).toBe(
    15995,
  );
  expect(parseMemTotalMb("MemFree: 1 kB\n")).toBeUndefined();
});

// a section as the usage script prints it: memory.current, then the memory.stat lines it greps, in the kernel's order
const section = (
  path: string,
  currentMb: number,
  { fileMb = 0, shmemMb = 0, dirtyMb = 0, writebackMb = 0 } = {},
) =>
  `== ${path}\n${currentMb * 1048576}\nfile ${fileMb * 1048576}\nshmem ${shmemMb * 1048576}\nfile_dirty ${dirtyMb * 1048576}\nfile_writeback ${writebackMb * 1048576}\n`;

test("each cap's usage is its memory.current less its clean file cache, active or inactive", () => {
  expect(
    parseCapUsage(
      section("/sys/fs/cgroup/capped", 5000, { fileMb: 1000 }) +
        section("/sys/fs/cgroup/capped/sky", 1000, { fileMb: 400 }),
    ),
  ).toEqual({ cappedMb: 4000, skyMb: 600 });
});

test("tmpfs and shared memory, dirty and writeback pages are counted as used", () => {
  const capped = section("/sys/fs/cgroup/capped", 5000, {
    fileMb: 3000,
    shmemMb: 1000,
    dirtyMb: 500,
    writebackMb: 250,
  });
  const sky = section("/sys/fs/cgroup/capped/sky", 1000, {
    fileMb: 400,
    shmemMb: 400,
  });
  expect(parseCapUsage(capped + sky)).toEqual({ cappedMb: 3750, skyMb: 1000 });
});

test("usage is undefined when either cgroup's section is missing or incomplete", () => {
  const capped = section("/sys/fs/cgroup/capped", 5000, { fileMb: 1000 });
  expect(parseCapUsage("123\n")).toBeUndefined();
  expect(parseCapUsage(capped)).toBeUndefined();
  expect(
    parseCapUsage(`${capped}== /sys/fs/cgroup/capped/sky\n123\n`),
  ).toBeUndefined();
});

test.each(["file", "shmem", "file_dirty", "file_writeback"])(
  "usage is undefined when a section lacks its %s line",
  (key) => {
    const capped = section("/sys/fs/cgroup/capped", 5000, { fileMb: 1000 });
    const sky = section("/sys/fs/cgroup/capped/sky", 1000, { fileMb: 400 })
      .split("\n")
      .filter((line) => !line.startsWith(`${key} `))
      .join("\n");
    expect(parseCapUsage(capped + sky)).toBeUndefined();
  },
);

test("the join snippet writes the shell's own pid to the sky cgroup only when it exists, and never fails", () => {
  expect(JOIN_SKY_CGROUP).toContain("[ ! -d /sys/fs/cgroup/capped/sky ]");
  expect(JOIN_SKY_CGROUP).toContain(
    "echo $$ | sudo -n tee /sys/fs/cgroup/capped/sky/cgroup.procs",
  );
  // `|| true` ends the group, so a sprite with no cgroup or no sudo goes on uncapped
  expect(JOIN_SKY_CGROUP).toMatch(/\|\| true; \}$/);
  // a shell that parses it runs it as one command inside an `&&` chain
  expect(
    spawnSync("bash", ["-n", "-c", `${JOIN_SKY_CGROUP} && echo joined`]).status,
  ).toBe(0);
});
