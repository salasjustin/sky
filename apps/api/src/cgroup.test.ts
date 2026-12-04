import { spawnSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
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
afterEach(() => rmSync(root, { recursive: true, force: true }));

/** A cgroup mount as the sprite has it before Sky: the controller listed, none enabled, pids in the root. */
function sprite(controllers = "cpuset cpu io memory pids") {
  writeFileSync(join(root, "cgroup.controllers"), `${controllers}\n`);
  writeFileSync(join(root, "cgroup.subtree_control"), "");
  writeFileSync(join(root, "cgroup.procs"), "1\n2\n");
}

const run = (max = 7783743488, high = 7394556928) =>
  spawnSync(
    "bash",
    ["-c", CGROUP_SETUP, "_", String(max), String(high), root],
    {
      encoding: "utf8",
      // bash's error text is localized; the tests match its English
      env: { ...process.env, LC_ALL: "C" },
    },
  );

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

test("the setup moves the root's processes into an unlimited child, enables the memory controller and caps the sky cgroup", () => {
  sprite();
  const out = run();
  expect(out.status).toBe(0);
  expect(out.stdout).toBe("");
  expect(readFileSync(join(root, "cgroup.subtree_control"), "utf8")).toContain(
    "+memory",
  );
  // the last pid moved lands in base; the real cgroup file appends, this stand-in overwrites
  expect(readFileSync(join(root, "base/cgroup.procs"), "utf8").trim()).toBe(
    "2",
  );
  expect(readFileSync(join(root, "sky/memory.max"), "utf8").trim()).toBe(
    "7783743488",
  );
  expect(readFileSync(join(root, "sky/memory.high"), "utf8").trim()).toBe(
    "7394556928",
  );
});

test("a second run changes nothing: no file is rewritten", async () => {
  sprite();
  expect(run().status).toBe(0);
  const first = snapshot();
  await new Promise((r) => setTimeout(r, 25));
  const second = run();
  expect(second.status).toBe(0);
  expect(second.stdout).toBe("");
  expect(snapshot()).toEqual(first);
});

test("a changed cap is written on the next run, and only the changed values", async () => {
  sprite();
  expect(run().status).toBe(0);
  const first = snapshot();
  await new Promise((r) => setTimeout(r, 25));
  expect(run(3000000000, 2850000000).status).toBe(0);
  const second = snapshot();
  expect(readFileSync(join(root, "sky/memory.max"), "utf8").trim()).toBe(
    "3000000000",
  );
  expect(second[join(root, "base/cgroup.procs")]).toBe(
    first[join(root, "base/cgroup.procs")],
  );
  expect(second[join(root, "cgroup.subtree_control")]).toBe(
    first[join(root, "cgroup.subtree_control")],
  );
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

const reset = () =>
  spawnSync("bash", ["-c", CGROUP_RESET, "_", root], { encoding: "utf8" });

test("with the cap off, the reset lifts both limits off a sky cgroup an earlier setup capped", () => {
  sprite();
  expect(run().status).toBe(0);
  const out = reset();
  expect(out.status).toBe(0);
  expect(out.stdout).toBe("");
  expect(readFileSync(join(root, "sky/memory.max"), "utf8").trim()).toBe(
    "max",
  );
  expect(readFileSync(join(root, "sky/memory.high"), "utf8").trim()).toBe(
    "max",
  );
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

test("the cap's usage is memory.current less the inactive file cache", () => {
  expect(
    parseCapUsage(`${1000 * 1048576}\ninactive_file ${400 * 1048576}\n`),
  ).toBe(600);
  expect(parseCapUsage("123\n")).toBeUndefined();
});

test("the join snippet writes the shell's own pid to the sky cgroup only when it exists, and never fails", () => {
  expect(JOIN_SKY_CGROUP).toContain("[ ! -d /sys/fs/cgroup/sky ]");
  expect(JOIN_SKY_CGROUP).toContain(
    "echo $$ | sudo -n tee /sys/fs/cgroup/sky/cgroup.procs",
  );
  // `|| true` ends the group, so a sprite with no cgroup or no sudo goes on uncapped
  expect(JOIN_SKY_CGROUP).toMatch(/\|\| true; \}$/);
  // a shell that parses it runs it as one command inside an `&&` chain
  expect(
    spawnSync("bash", ["-n", "-c", `${JOIN_SKY_CGROUP} && echo joined`]).status,
  ).toBe(0);
});
