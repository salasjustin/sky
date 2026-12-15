import { execFileSync } from "node:child_process";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { RunRollup } from "@sky/shared";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { recordPublished } from "./published.js";
import {
  agentGitDir,
  clearStaleLocks,
  commitAll,
  diffRollup,
  ensureWorktree,
  GitLockError,
  headSha,
  LOCK_HELD_MAX_MS,
  lockInside,
  retryOnLock,
  STALE_LOCK_MS,
} from "./worktree.js";

// the real `rm`, which a test makes fail once: a chmod can't, as root
vi.mock("node:fs/promises", async (original) => {
  const actual = await original<typeof import("node:fs/promises")>();
  return { ...actual, rm: vi.fn(actual.rm) };
});
// the real `setTimeout` the commit's retry sleeps with, which a test reads the waits from
vi.mock("node:timers/promises", async (original) => {
  const actual = await original<typeof import("node:timers/promises")>();
  return { ...actual, setTimeout: vi.fn(actual.setTimeout) };
});
// the real `existsSync`, which a test makes report a process gone between two reads of `/proc`
vi.mock("node:fs", async (original) => {
  const actual = await original<typeof import("node:fs")>();
  return { ...actual, existsSync: vi.fn(actual.existsSync) };
});

const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", args, { cwd, encoding: "utf8" }).trim();

let root: string;
let origin: string;
let repoDir: string;
let worktreesDir: string;

beforeEach(() => {
  // a host that exports git identity (a sandbox, a CI bot) would beat the `-c user.name` the commit sets
  for (const name of [
    "GIT_AUTHOR_NAME",
    "GIT_AUTHOR_EMAIL",
    "GIT_COMMITTER_NAME",
    "GIT_COMMITTER_EMAIL",
  ])
    vi.stubEnv(name, undefined);
  root = mkdtempSync(join(tmpdir(), "runner-wt-"));
  origin = join(root, "origin");
  repoDir = join(root, "repo");
  worktreesDir = join(root, "worktrees");
  execFileSync("git", ["init", "-q", "-b", "trunk", origin]);
  writeFileSync(join(origin, "README"), "hi\n");
  git(origin, "add", ".");
  git(
    origin,
    "-c",
    "user.name=t",
    "-c",
    "user.email=t@t",
    "commit",
    "-qm",
    "init",
  );
  execFileSync("git", ["clone", "-q", origin, repoDir]);
  // a lock's age is read against this clock alone, so no age depends on how long the suite took
  vi.useFakeTimers({ toFake: ["Date"], now: new Date("2026-12-14T12:00:00Z") });
});
afterEach(() => {
  // back to the real `rm`, `existsSync` and `setTimeout`, so a failure or a skipped wait one test
  // queued never reaches the next
  vi.mocked(rm).mockReset();
  vi.mocked(existsSync).mockReset();
  vi.mocked(sleep).mockReset();
  vi.useRealTimers();
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true });
});

test("first run branches claude/<agentId> from the clone's default branch", async () => {
  const path = await ensureWorktree({
    repoDir,
    worktreesDir,
    agentId: "agt_1",
  });
  expect(path).toBe(join(worktreesDir, "agt_1"));
  expect(git(path, "rev-parse", "--abbrev-ref", "HEAD")).toBe("claude/agt_1");
  expect(git(path, "rev-parse", "HEAD")).toBe(
    git(origin, "rev-parse", "trunk"),
  );
});

test("a later run reuses the worktree and what's in it", async () => {
  const path = await ensureWorktree({
    repoDir,
    worktreesDir,
    agentId: "agt_1",
  });
  writeFileSync(join(path, "wip.txt"), "draft\n");
  expect(
    await ensureWorktree({ repoDir, worktreesDir, agentId: "agt_1" }),
  ).toBe(path);
  expect(existsSync(join(path, "wip.txt"))).toBe(true);
});

test("two agents on one clone get separate worktrees and branches, and a write in one is absent from the other", async () => {
  const a = await ensureWorktree({ repoDir, worktreesDir, agentId: "agt_1" });
  const b = await ensureWorktree({ repoDir, worktreesDir, agentId: "agt_2" });
  expect(a).not.toBe(b);
  expect(git(a, "rev-parse", "--abbrev-ref", "HEAD")).toBe("claude/agt_1");
  expect(git(b, "rev-parse", "--abbrev-ref", "HEAD")).toBe("claude/agt_2");

  writeFileSync(join(a, "only-a.txt"), "a\n");
  await commitAll({ cwd: a, agentId: "agt_1", runId: "run_1" });

  expect(existsSync(join(b, "only-a.txt"))).toBe(false);
  expect(git(b, "rev-parse", "HEAD")).toBe(git(origin, "rev-parse", "trunk"));
  expect(git(repoDir, "branch", "--list", "claude/agt_2")).toContain(
    "claude/agt_2",
  );
});

test("a branch whose worktree directory is gone is checked out again, keeping its commits", async () => {
  const path = await ensureWorktree({
    repoDir,
    worktreesDir,
    agentId: "agt_1",
  });
  writeFileSync(join(path, "a.txt"), "a\n");
  await commitAll({ cwd: path, agentId: "agt_1", runId: "run_1" });
  const head = git(path, "rev-parse", "HEAD");
  rmSync(path, { recursive: true, force: true });
  await ensureWorktree({ repoDir, worktreesDir, agentId: "agt_1" });
  expect(git(path, "rev-parse", "HEAD")).toBe(head);
});

test("commits every change on the agent branch as sky-agent, and never pushes", async () => {
  const path = await ensureWorktree({
    repoDir,
    worktreesDir,
    agentId: "agt_1",
  });
  writeFileSync(join(path, "new.txt"), "n\n");
  writeFileSync(join(path, "README"), "changed\n");
  expect(await commitAll({ cwd: path, agentId: "agt_1", runId: "run_7" })).toBe(
    true,
  );
  expect(git(path, "status", "--porcelain")).toBe("");
  expect(git(path, "log", "-1", "--format=%an <%ae>|%s")).toBe(
    "sky-agent <agent@sky.local>|agent agt_1 run run_7",
  );
  expect(git(origin, "branch", "--list", "claude/*")).toBe("");
});

test("a clean worktree makes no commit", async () => {
  const path = await ensureWorktree({
    repoDir,
    worktreesDir,
    agentId: "agt_1",
  });
  const head = git(path, "rev-parse", "HEAD");
  expect(await commitAll({ cwd: path, agentId: "agt_1", runId: "run_1" })).toBe(
    false,
  );
  expect(git(path, "rev-parse", "HEAD")).toBe(head);
});

/** A lock file as a git that died `ageS` seconds ago would leave it. */
const plantLock = (path: string, ageS: number) => {
  writeFileSync(path, "");
  const at = new Date(Date.now() - ageS * 1000);
  utimesSync(path, at, at);
  return path;
};
const gitDirOf = (cwd: string) => git(cwd, "rev-parse", "--absolute-git-dir");
// the commit's waits between tries, cut to nothing
const NO_WAIT = [0, 0, 0, 0];
const literal = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
type FakeProc = {
  pid?: number;
  ppid?: number;
  /** `S` unless given; `Z` is a zombie. */
  state?: string;
  /** Its `comm`; the `exe`'s name, else `git`, when absent. */
  comm?: string;
  /** Where its `exe` link points; none, as for a process Sky may not read, when absent. */
  exe?: string;
  /** Its command line. */
  args?: string[];
  /** The files it has open; no `fd` directory at all when absent. */
  open?: string[];
  /** Its working directory; no `cwd` link when absent. */
  cwd?: string;
  /** Its real uid; Sky's own when absent, no `status` to read when null. */
  uid?: number | null;
  /** When it started, epoch ms; a `stat` too short to carry it when absent. */
  startedAt?: number;
};
// when the fake sprite booted, a day before the frozen clock
const BOOTED_AT = new Date("2026-12-13T12:00:00Z").getTime();
// a uid that is never the suite's own, root included
const OTHER_UID = (process.getuid?.() ?? 0) + 1;
/** A `/proc` holding just `procs`, 4242 first, booted at `BOOTED_AT`. */
const fakeProcs = (...procs: FakeProc[]) => {
  const procRoot = join(root, "proc");
  mkdirSync(procRoot, { recursive: true });
  writeFileSync(
    join(procRoot, "stat"),
    `cpu 1 2 3\nbtime ${BOOTED_AT / 1000}\n`,
  );
  procs.forEach((proc, i) => {
    const pid = proc.pid ?? 4242 + i;
    const dir = join(procRoot, String(pid));
    mkdirSync(dir);
    const comm = proc.comm ?? proc.exe?.split("/").pop() ?? "git";
    // fields 3 to 22 of a real `stat`: state, ppid, 17 others, then the start in ticks since boot
    const rest =
      proc.startedAt === undefined
        ? [pid, pid, 0, -1]
        : [
            pid,
            pid,
            0,
            -1,
            ...Array(13).fill(0),
            ((proc.startedAt - BOOTED_AT) * 100) / 1000,
          ];
    writeFileSync(
      join(dir, "stat"),
      `${pid} (${comm}) ${proc.state ?? "S"} ${proc.ppid ?? 1} ${rest.join(" ")}\n`,
    );
    if (proc.uid !== null)
      writeFileSync(
        join(dir, "status"),
        `Name:\t${comm}\nUid:\t${proc.uid ?? process.getuid?.()}\t0\t0\t0\n`,
      );
    if (proc.exe) symlinkSync(proc.exe, join(dir, "exe"));
    if (proc.args)
      writeFileSync(join(dir, "cmdline"), `${proc.args.join("\0")}\0`);
    if (proc.open) {
      mkdirSync(join(dir, "fd"));
      proc.open.forEach((file, fd) => {
        symlinkSync(file, join(dir, "fd", String(fd + 3)));
      });
    }
    if (proc.cwd) symlinkSync(proc.cwd, join(dir, "cwd"));
  });
  return procRoot;
};
/** A readable git running `args` in `cwd`. */
const gitIn = (cwd: string, ...args: string[]): FakeProc => ({
  exe: "/usr/bin/git",
  args: ["git", ...args],
  open: [],
  cwd,
});
/** The agent's worktree with a lock `ageS` seconds old in its gitdir, and a collector for the start's warnings. */
const withLock = async (name: string, ageS: number) => {
  const path = await ensureWorktree({
    repoDir,
    worktreesDir,
    agentId: "agt_1",
  });
  const lock = plantLock(join(gitDirOf(path), name), ageS);
  const warned: string[] = [];
  const start = (procRoot: string) =>
    ensureWorktree({
      repoDir,
      worktreesDir,
      agentId: "agt_1",
      procRoot,
      warn: (line) => warned.push(line),
    });
  return { path, lock, warned, start };
};

test("a run's start removes an index.lock a dead run left minutes ago and logs it, and the commit then goes through", async () => {
  const { path, lock, warned, start } = await withLock("index.lock", 37 * 60);
  expect(lock).toBe(join(repoDir, ".git", "worktrees", "agt_1", "index.lock"));
  writeFileSync(join(path, "work.txt"), "a finished run's work\n");
  await start(fakeProcs({ exe: "/usr/bin/node", open: [], cwd: path }));
  expect(existsSync(lock)).toBe(false);
  expect(warned).toEqual([
    expect.stringMatching(
      new RegExp(
        `removed the stale git lock ${literal(lock)} \\(2220s old\\), left by a git that died`,
      ),
    ),
  ]);
  expect(await commitAll({ cwd: path, agentId: "agt_1", runId: "run_2" })).toBe(
    true,
  );
  expect(git(path, "status", "--porcelain")).toBe("");
});

test("a run's start removes a lock 40 seconds old and leaves one 20 seconds old", async () => {
  const path = await ensureWorktree({
    repoDir,
    worktreesDir,
    agentId: "agt_1",
  });
  const older = plantLock(join(gitDirOf(path), "index.lock"), 40);
  const younger = plantLock(join(gitDirOf(path), "HEAD.lock"), 20);
  await ensureWorktree({
    repoDir,
    worktreesDir,
    agentId: "agt_1",
    procRoot: fakeProcs(),
  });
  expect(existsSync(older)).toBe(false);
  expect(existsSync(younger)).toBe(true);
});

test("a lock is stale from exactly 30 seconds: kept 1 ms before, removed at 30 s", async () => {
  const { lock, start } = await withLock("index.lock", 0);
  const made = lstatSync(lock).mtimeMs;
  const procRoot = fakeProcs();
  vi.setSystemTime(made + STALE_LOCK_MS - 1);
  await start(procRoot);
  expect(existsSync(lock)).toBe(true);
  vi.setSystemTime(made + STALE_LOCK_MS);
  await start(procRoot);
  expect(existsSync(lock)).toBe(false);
});

test("a git reading with `cat-file --batch` in the worktree doesn't keep a stale lock", async () => {
  const { path, lock, start } = await withLock("index.lock", 40);
  await start(fakeProcs(gitIn(path, "cat-file", "--batch")));
  expect(existsSync(lock)).toBe(false);
});

test("a `git commit` working in the worktree keeps a stale lock, and the warning names its pid, its subcommand and what to do", async () => {
  const { path, lock, warned, start } = await withLock("index.lock", 40);
  await start(fakeProcs(gitIn(path, "-C", path, "commit", "-m", "x")));
  expect(existsSync(lock)).toBe(true);
  expect(warned).toEqual([
    `runner: left the git lock ${lock} (40s old): process 4242 (git commit) is a git working in this agent's worktree. End it (kill 4242) and launch a follow-up, or Sky removes the lock anyway once it is 600s old`,
  ]);
});

// what a git command line can carry, none of which may reach a message that leaves the runner
const SECRET_HEADER = "http.extraHeader=AUTHORIZATION: basic c2VjcmV0LXRva2Vu";
const SECRET_URL =
  "https://ci-user:hunter2-password@git.example.com/acme/r.git";
const SECRET_MESSAGE = `fix the login flow ${"and say so at length ".repeat(10)}`;
const leaky = (...sub: string[]) => [
  "git",
  "-c",
  SECRET_HEADER,
  "--attr-source",
  "HEAD",
  ...sub,
  "-m",
  SECRET_MESSAGE,
  SECRET_URL,
];
const expectNoArgv = (text: string) => {
  for (const part of [
    "extraHeader",
    "c2VjcmV0",
    "hunter2",
    "ci-user",
    "git.example.com",
    "fix the login flow",
    "say so at length",
    "--attr-source",
  ]) {
    expect(text).not.toContain(part);
  }
};

test("the warning names a holder by pid, executable and git subcommand, and carries none of its arguments", async () => {
  const { path, lock, warned, start } = await withLock("index.lock", 40);
  await start(
    fakeProcs({
      exe: "/usr/bin/git",
      args: leaky("commit"),
      open: [],
      cwd: path,
    }),
  );
  expect(existsSync(lock)).toBe(true);
  expect(warned).toHaveLength(1);
  expect(warned[0]).toContain("process 4242 (git commit) is a git working");
  expectNoArgv(warned[0] as string);
});

test("another user's git, seen only by its world-readable command line, is named without it", async () => {
  const { lock, warned, start } = await withLock("index.lock", 40);
  // no exe, fd or cwd to read: a git of another uid, pushing with a password in its URL
  await start(fakeProcs({ comm: "git", args: leaky("push") }));
  expect(existsSync(lock)).toBe(true);
  expect(warned).toHaveLength(1);
  expect(warned[0]).toContain(
    "process 4242 (git push) is a git Sky can't inspect",
  );
  expectNoArgv(warned[0] as string);
});

test("the commit's failure names a holder without its arguments", async () => {
  const { path, lock } = await withLock("index.lock", 40);
  writeFileSync(join(path, "work.txt"), "w\n");
  const failure = commitAll({
    cwd: path,
    agentId: "agt_1",
    runId: "run_2",
    lockRetryDelaysMs: NO_WAIT,
    procRoot: fakeProcs({
      exe: "/usr/bin/git",
      args: leaky("commit"),
      open: [lock],
    }),
  });
  const error = await failure.catch((e: unknown) => e);
  expect(error).toBeInstanceOf(GitLockError);
  const message = (error as Error).message;
  expect(message).toContain(
    "process 4242 (git commit) has it open, and Sky never removes a lock a process has open, however old: end it (kill 4242)",
  );
  expectNoArgv(message);
});

test("at the commit, a lock a process has open past LOCK_HELD_MAX_MS stays, and the failure says to end the process", async () => {
  const { path, lock } = await withLock(
    "index.lock",
    LOCK_HELD_MAX_MS / 1000 + 60,
  );
  writeFileSync(join(path, "work.txt"), "w\n");
  const warned: string[] = [];
  const failure = commitAll({
    cwd: path,
    agentId: "agt_1",
    runId: "run_2",
    lockRetryDelaysMs: NO_WAIT,
    procRoot: fakeProcs({ ...gitIn(path, "commit"), open: [lock] }),
    warn: (line) => warned.push(line),
  });
  await expect(failure).rejects.toThrow(
    new RegExp(
      `^git refused 5 times over 0s for ${literal(lock)}, 660s old, in this agent's worktree gitdir; process 4242 \\(git commit\\) has it open, and Sky never removes a lock a process has open, however old: end it \\(kill 4242\\)`,
    ),
  );
  expect(existsSync(lock)).toBe(true);
  // the sweep before the last try kept it too, and said why
  expect(warned).toEqual([
    `runner: left the git lock ${lock} (660s old): process 4242 (git commit) has it open. Sky never removes a lock a process has open, however old: end it (kill 4242) and launch a follow-up`,
  ]);
});

test("a git running a command that isn't one of git's own, an alias say, keeps a stale lock and is named without it", async () => {
  const { path, lock, warned, start } = await withLock("index.lock", 40);
  await start(fakeProcs(gitIn(path, "deploytoken123", "-a")));
  expect(existsSync(lock)).toBe(true);
  expect(warned[0]).toContain(
    "process 4242 (git <a command Sky doesn't know, perhaps an alias>) is a git working",
  );
  expect(warned[0]).not.toContain("deploytoken123");
});

test.each([
  "--attr-source",
  "--shallow-file",
  "--git-dir",
  "--work-tree",
  "--namespace",
  "--super-prefix",
  "--config-env",
  "-C",
  "-c",
])("a git's `%s` value is not taken for its subcommand", async (option) => {
  const { path, lock, warned, start } = await withLock("index.lock", 40);
  // a value that would read as a command which takes no lock, were it taken for the subcommand
  await start(fakeProcs(gitIn(path, option, "log", "commit")));
  expect(existsSync(lock)).toBe(true);
  expect(warned[0]).toContain("process 4242 (git commit)");
});

test("a git's options that take no value, or take it after `=`, are passed over to its subcommand", async () => {
  const { path, warned, start } = await withLock("index.lock", 40);
  await start(
    fakeProcs(gitIn(path, "--no-pager", "-p", "--git-dir=/x", "commit")),
  );
  expect(warned[0]).toContain("process 4242 (git commit)");
});

test("a process with the lock open keeps it, whatever its command, and is named by its executable alone", async () => {
  const { lock, warned, start } = await withLock("index.lock", 5 * 60);
  await start(
    fakeProcs({ exe: "/usr/bin/node", args: ["node", "x.js"], open: [lock] }),
  );
  expect(existsSync(lock)).toBe(true);
  expect(warned).toEqual([
    `runner: left the git lock ${lock} (300s old): process 4242 (node) has it open. Sky never removes a lock a process has open, however old: end it (kill 4242) and launch a follow-up`,
  ]);
});

test("a lock a process has open is kept past LOCK_HELD_MAX_MS too, and the warning says to end the process", async () => {
  const { path, lock, warned, start } = await withLock(
    "index.lock",
    LOCK_HELD_MAX_MS / 1000 + 60,
  );
  await start(fakeProcs({ ...gitIn(path, "commit"), open: [lock] }));
  expect(existsSync(lock)).toBe(true);
  expect(warned).toEqual([
    `runner: left the git lock ${lock} (660s old): process 4242 (git commit) has it open. Sky never removes a lock a process has open, however old: end it (kill 4242) and launch a follow-up`,
  ]);
});

test("a lock past LOCK_HELD_MAX_MS that a git working in the worktree seems to hold is removed anyway, naming the pid and its subcommand", async () => {
  const { path, lock, warned, start } = await withLock(
    "index.lock",
    LOCK_HELD_MAX_MS / 1000 + 60,
  );
  await start(fakeProcs(gitIn(path, "commit", "-a")));
  expect(existsSync(lock)).toBe(false);
  expect(warned).toEqual([
    `runner: removed the git lock ${lock} (660s old) anyway, though process 4242 (git commit) is a git working in this agent's worktree: a hold past 600s is taken for a stuck git`,
  ]);
});

test("a lock a git Sky can't inspect may have open is kept past LOCK_HELD_MAX_MS too, and the warning says to end it", async () => {
  const { lock, warned, start } = await withLock(
    "index.lock",
    LOCK_HELD_MAX_MS / 1000 + 60,
  );
  // a `sudo git add`: no exe, fd or cwd to read, so its descriptor on the lock can't be seen
  await start(
    fakeProcs({ comm: "git", args: ["git", "add", "."], uid: OTHER_UID }),
  );
  expect(existsSync(lock)).toBe(true);
  expect(warned).toEqual([
    `runner: left the git lock ${lock} (660s old): process 4242 (git add) is a git Sky can't inspect, which may have it open. Sky never removes a lock a process may have open, however old: end it (sudo kill 4242) and launch a follow-up`,
  ]);
});

// a `sudo git` Sky can't inspect, and a `git commit` it read working in the worktree
const hiddenGit = (pid: number, extra: Partial<FakeProc> = {}): FakeProc => ({
  pid,
  comm: "git",
  args: ["git", "add", "."],
  uid: OTHER_UID,
  ...extra,
});
const cwdGit = (path: string, pid: number): FakeProc => ({
  ...gitIn(path, "commit"),
  pid,
});

test.each([
  ["listed first", 4242, 4243],
  ["listed second", 4243, 4242],
])(
  "past LOCK_HELD_MAX_MS, a git Sky can't inspect outranks one it read working in the worktree, %s",
  async (_, hiddenPid, cwdPid) => {
    const { path, lock, warned, start } = await withLock(
      "index.lock",
      LOCK_HELD_MAX_MS / 1000 + 60,
    );
    await start(fakeProcs(hiddenGit(hiddenPid), cwdGit(path, cwdPid)));
    expect(existsSync(lock)).toBe(true);
    expect(warned).toEqual([
      `runner: left the git lock ${lock} (660s old): process ${hiddenPid} (git add) is a git Sky can't inspect, which may have it open. Sky never removes a lock a process may have open, however old: end it (sudo kill ${hiddenPid}) and launch a follow-up`,
    ]);
  },
);

test("a git Sky can't inspect that started after the lock was last written can't hold it, so the lock goes", async () => {
  const { lock, warned, start } = await withLock("index.lock", 40);
  // started 10 s ago, 30 s after the lock was last written: git opens its locks close-on-exec, so
  // none was inherited
  await start(fakeProcs(hiddenGit(4242, { startedAt: Date.now() - 10_000 })));
  expect(existsSync(lock)).toBe(false);
  expect(warned).toEqual([
    `runner: removed the stale git lock ${lock} (40s old), left by a git that died`,
  ]);
});

test("a git Sky can't inspect that started before the lock was last written may hold it, so the lock stays", async () => {
  const { lock, start } = await withLock("index.lock", 40);
  await start(fakeProcs(hiddenGit(4242, { startedAt: Date.now() - 100_000 })));
  expect(existsSync(lock)).toBe(true);
});

test("a git Sky can't inspect whose start can't be read may hold any lock, so the lock stays", async () => {
  const { lock, start } = await withLock("index.lock", 40);
  // a `stat` too short to carry a start time
  await start(fakeProcs(hiddenGit(4242)));
  expect(existsSync(lock)).toBe(true);
});

test("with no boot time to read, a git Sky can't inspect may hold any lock, so the lock stays", async () => {
  const { lock, start } = await withLock("index.lock", 40);
  const procRoot = fakeProcs(
    hiddenGit(4242, { startedAt: Date.now() - 10_000 }),
  );
  writeFileSync(join(procRoot, "stat"), "cpu 1 2 3\n");
  await start(procRoot);
  expect(existsSync(lock)).toBe(true);
});

test.each([
  { afterMs: 500, kept: true },
  { afterMs: 990, kept: true },
  { afterMs: 1000, kept: true },
  { afterMs: 1010, kept: false },
])(
  "a git Sky can't inspect that started $afterMs ms after the lock was last written holds it: $kept",
  async ({ afterMs, kept }) => {
    const { lock, start } = await withLock("index.lock", 40);
    await start(
      fakeProcs(hiddenGit(4242, { startedAt: Date.now() - 40_000 + afterMs })),
    );
    expect(existsSync(lock)).toBe(kept);
  },
);

test("a git Sky can't inspect whose start field isn't a number may hold any lock, so the lock stays", async () => {
  const { lock, start } = await withLock("index.lock", 40);
  const procRoot = fakeProcs(hiddenGit(4242));
  // a `stat` long enough to carry field 22, which reads `x`
  writeFileSync(
    join(procRoot, "4242", "stat"),
    `4242 (git) S 1 4242 4242 0 -1 ${Array(13).fill(0).join(" ")} x 0 0\n`,
  );
  await start(procRoot);
  expect(existsSync(lock)).toBe(true);
});

test.each([
  ["listed first", 4242, 4243],
  ["listed second", 4243, 4242],
])(
  "of two gits Sky can't inspect, one that started after the lock was last written doesn't hide one that started before, which is named, when the later one is %s",
  async (_, latePid, earlyPid) => {
    const { lock, warned, start } = await withLock("index.lock", 40);
    await start(
      fakeProcs(
        // started after the lock was last written: it can't hold it
        hiddenGit(latePid, { startedAt: Date.now() - 10_000 }),
        // started before the lock was last written: it may
        hiddenGit(earlyPid, { startedAt: Date.now() - 100_000 }),
      ),
    );
    expect(existsSync(lock)).toBe(true);
    expect(warned).toEqual([
      expect.stringContaining(
        `process ${earlyPid} (git add) is a git Sky can't inspect, which may have it open`,
      ),
    ]);
  },
);

test("a git of another user working in the worktree gets `sudo kill` too", async () => {
  const { path, warned, start } = await withLock("index.lock", 40);
  await start(fakeProcs({ ...gitIn(path, "commit"), uid: OTHER_UID }));
  expect(warned).toEqual([
    expect.stringContaining(
      "process 4242 (git commit) is a git working in this agent's worktree. End it (sudo kill 4242)",
    ),
  ]);
});

test.each([
  ["with `git-` inside it, not at its start", "foo-git-commit"],
  ["with more after its `git-<word>`", "git-hooks.sh"],
])("a name %s is not git", async (_, exe) => {
  const { path, lock, start } = await withLock("index.lock", 40);
  await start(fakeProcs({ exe: `/usr/bin/${exe}`, open: [], cwd: path }));
  expect(existsSync(lock)).toBe(false);
});

test("the remedy is `sudo kill` for a holder of another user, or one whose user can't be read", async () => {
  const { lock, warned, start } = await withLock("index.lock", 40);
  await start(
    fakeProcs({ exe: "/usr/bin/node", open: [lock], uid: OTHER_UID }),
  );
  expect(warned.at(-1)).toContain("end it (sudo kill 4242)");
  rmSync(join(root, "proc"), { recursive: true });
  await start(fakeProcs({ exe: "/usr/bin/node", open: [lock], uid: null }));
  expect(warned.at(-1)).toContain("end it (sudo kill 4242)");
  rmSync(join(root, "proc"), { recursive: true });
  await start(fakeProcs({ exe: "/usr/bin/node", open: [lock] }));
  expect(warned.at(-1)).toContain("end it (kill 4242)");
});

test("the commit's failure gives `sudo kill` for a holder of another user", async () => {
  const { path } = await withLock("index.lock", 40);
  writeFileSync(join(path, "work.txt"), "w\n");
  await expect(
    commitAll({
      cwd: path,
      agentId: "agt_1",
      runId: "run_2",
      lockRetryDelaysMs: NO_WAIT,
      procRoot: fakeProcs(hiddenGit(4242)),
    }),
  ).rejects.toThrow(
    "process 4242 (git add) is a git Sky can't inspect, which may have it open, so Sky never removes it, however old: end it (sudo kill 4242)",
  );
});

test("a lock at LOCK_HELD_MAX_MS exactly is past the ceiling, and 1 ms before is not", async () => {
  const { path, lock, start } = await withLock("index.lock", 0);
  const made = lstatSync(lock).mtimeMs;
  const procRoot = fakeProcs(gitIn(path, "commit"));
  vi.setSystemTime(made + LOCK_HELD_MAX_MS - 1);
  await start(procRoot);
  expect(existsSync(lock)).toBe(true);
  vi.setSystemTime(made + LOCK_HELD_MAX_MS);
  await start(procRoot);
  expect(existsSync(lock)).toBe(false);
});

test("a git whose binary was replaced mid-run still counts as git", async () => {
  const { path, lock, start } = await withLock("index.lock", 40);
  await start(
    fakeProcs({ ...gitIn(path, "commit"), exe: "/usr/bin/git (deleted)" }),
  );
  expect(existsSync(lock)).toBe(true);
});

test("a git Sky can't inspect keeps a stale lock; a process of another kind it can't inspect doesn't", async () => {
  const { lock, warned, start } = await withLock("index.lock", 40);
  // no exe, fd or cwd to read, as for another user's process
  await start(fakeProcs({ comm: "init", args: ["/sbin/init"] }));
  expect(existsSync(lock)).toBe(false);
  plantLock(lock, 40);
  rmSync(join(root, "proc"), { recursive: true });
  await start(fakeProcs({ comm: "git", args: ["git", "status"] }));
  expect(existsSync(lock)).toBe(true);
  expect(warned.at(-1)).toMatch(
    /process 4242 \(git status\) is a git Sky can't inspect, which may have it open\. Sky never removes a lock a process may have open, however old: end it \(kill 4242\)/,
  );
});

test("a git whose exe can't be read is known by its comm, and held by its working directory, not taken for one Sky can't inspect", async () => {
  const { path, lock, warned, start } = await withLock("index.lock", 40);
  await start(
    fakeProcs({ comm: "git", args: ["git", "commit"], open: [], cwd: path }),
  );
  expect(existsSync(lock)).toBe(true);
  expect(warned).toEqual([
    expect.stringContaining(
      "process 4242 (git commit) is a git working in this agent's worktree. End it",
    ),
  ]);
});

test.each([
  ["whose command line can't be read", undefined],
  ["that names no subcommand", ["git"]],
])("a git %s is named plain `git`", async (_, args) => {
  const { lock, warned, start } = await withLock("index.lock", 40);
  await start(fakeProcs({ comm: "git", ...(args && { args }) }));
  expect(existsSync(lock)).toBe(true);
  expect(warned[0]).toContain("process 4242 (git) is a git Sky can't inspect");
});

test("a git with no subcommand working in the worktree holds nothing", async () => {
  const { path, lock, start } = await withLock("index.lock", 40);
  await start(fakeProcs(gitIn(path, "--no-pager")));
  expect(existsSync(lock)).toBe(false);
});

test("a process is named by its executable, not its comm", async () => {
  const { lock, warned, start } = await withLock("index.lock", 40);
  await start(
    fakeProcs({ exe: "/usr/bin/node", comm: "MainThread", open: [lock] }),
  );
  expect(warned[0]).toContain("process 4242 (node) has it open");
});

test.each([
  [
    "a `)` and a newline that would forge a log line",
    "evil) x\nrunner: removed",
  ],
  ["a name longer than 32 characters", "a".repeat(33)],
  ["a space", "my tool"],
  ["a newline, `^` and `$` matching it per line", "node\nrunner: removed x"],
  ["nothing at all", ""],
])(
  "a process whose own name holds %s is named by its pid alone",
  async (_, name) => {
    const { lock, warned, start } = await withLock("index.lock", 40);
    // an empty name can only come from `comm`, an `exe` always has a basename
    await start(
      fakeProcs({
        ...(name && { exe: `/opt/${name}` }),
        comm: name,
        open: [lock],
      }),
    );
    expect(warned).toHaveLength(1);
    expect(warned[0]).toContain(
      `left the git lock ${lock} (40s old): process 4242 has it open.`,
    );
  },
);

test.each([`py.thon-3+${"x".repeat(22)}`, "MyTool_2"])(
  "a process with a plain name up to 32 characters, `%s`, is named by it",
  async (name) => {
    const { lock, warned, start } = await withLock("index.lock", 40);
    await start(fakeProcs({ exe: `/usr/bin/${name}`, open: [lock] }));
    expect(warned[0]).toContain(`process 4242 (${name}) has it open`);
  },
);

test("a `gitk` working in the worktree is not git and holds nothing", async () => {
  const { path, lock, start } = await withLock("index.lock", 40);
  await start(
    fakeProcs({
      exe: "/usr/bin/gitk",
      args: ["gitk", "commit"],
      open: [],
      cwd: path,
    }),
  );
  expect(existsSync(lock)).toBe(false);
});

test.each([
  ["git-commit", "git commit"],
  ["git-lfs", "git <a command Sky doesn't know, perhaps an alias>"],
  ["git-remote-https", "git <a command Sky doesn't know, perhaps an alias>"],
])(
  "a git started by its git-core name `%s` working in the worktree keeps a stale lock",
  async (exe, label) => {
    const { path, lock, warned, start } = await withLock("index.lock", 40);
    await start(
      fakeProcs({ exe: `/usr/lib/git-core/${exe}`, open: [], cwd: path }),
    );
    expect(existsSync(lock)).toBe(true);
    expect(warned[0]).toContain(
      `process 4242 (${label}) is a git working in this agent's worktree`,
    );
  },
);

test.each([
  "commit",
  "merge",
  "rebase",
  "am",
  "cherry-pick",
  "revert",
  "status",
  "diff",
  "describe",
  "gc",
  "repack",
  "stage",
  "notes",
])(
  "a `git %s` working in the worktree may write a lock, so it keeps one, and is named by it",
  async (sub) => {
    const { path, lock, warned, start } = await withLock("index.lock", 40);
    await start(fakeProcs(gitIn(path, sub)));
    expect(existsSync(lock)).toBe(true);
    expect(warned[0]).toContain(
      `process 4242 (git ${sub}) is a git working in this agent's worktree`,
    );
  },
);

test.each([
  "log",
  "show",
  "cat-file",
  "rev-parse",
  "blame",
  "name-rev",
  "format-patch",
  "range-diff",
  "ls-files",
  "for-each-ref",
])(
  "a `git %s` only reads: working in the worktree it holds nothing, and one Sky can't inspect is named by it",
  async (sub) => {
    const { path, lock, warned, start } = await withLock("index.lock", 40);
    await start(fakeProcs(gitIn(path, sub)));
    expect(existsSync(lock)).toBe(false);
    plantLock(lock, 40);
    rmSync(join(root, "proc"), { recursive: true });
    await start(fakeProcs({ comm: "git", args: ["git", sub] }));
    expect(warned.at(-1)).toContain(
      `process 4242 (git ${sub}) is a git Sky can't inspect`,
    );
  },
);

// git 2.53.0's builtins (`git --list-cmds=builtins`), as Sky must class each, spelled out here
// rather than read from the code, so a command moved or dropped there fails here
const READ_ONLY = [
  "annotate",
  "archive",
  "blame",
  "cat-file",
  "check-attr",
  "check-ignore",
  "check-mailmap",
  "check-ref-format",
  "cherry",
  "column",
  "count-objects",
  "diff-pairs",
  "diff-tree",
  "fmt-merge-msg",
  "for-each-ref",
  "format-patch",
  "get-tar-commit-id",
  "grep",
  "help",
  "interpret-trailers",
  "last-modified",
  "log",
  "ls-files",
  "ls-remote",
  "ls-tree",
  "mailinfo",
  "mailsplit",
  "merge-base",
  "name-rev",
  "patch-id",
  "pickaxe",
  "range-diff",
  "rev-list",
  "rev-parse",
  "shortlog",
  "show",
  "show-branch",
  "show-index",
  "show-ref",
  "stripspace",
  "var",
  "verify-commit",
  "verify-pack",
  "verify-tag",
  "version",
  "whatchanged",
];
const LOCKING = [
  "add",
  "am",
  "apply",
  "backfill",
  "bisect",
  "branch",
  "bugreport",
  "bundle",
  "checkout",
  "checkout--worker",
  "checkout-index",
  "cherry-pick",
  "clean",
  "clone",
  "commit",
  "commit-graph",
  "commit-tree",
  "config",
  "credential",
  "credential-cache",
  "credential-cache--daemon",
  "credential-store",
  "describe",
  "diagnose",
  "diff",
  "diff-files",
  "diff-index",
  "difftool",
  "fast-export",
  "fast-import",
  "fetch",
  "fetch-pack",
  "for-each-repo",
  "fsck",
  "fsck-objects",
  "fsmonitor--daemon",
  "gc",
  "hash-object",
  "hook",
  "index-pack",
  "init",
  "init-db",
  "maintenance",
  "merge",
  "merge-file",
  "merge-index",
  "merge-ours",
  "merge-recursive",
  "merge-recursive-ours",
  "merge-recursive-theirs",
  "merge-subtree",
  "merge-tree",
  "mergetool",
  "mktag",
  "mktree",
  "multi-pack-index",
  "mv",
  "notes",
  "pack-objects",
  "pack-redundant",
  "pack-refs",
  "prune",
  "prune-packed",
  "pull",
  "push",
  "read-tree",
  "rebase",
  "receive-pack",
  "reflog",
  "refs",
  "remote",
  "remote-ext",
  "remote-fd",
  "repack",
  "replace",
  "replay",
  "repo",
  "rerere",
  "reset",
  "restore",
  "revert",
  "rm",
  "send-pack",
  "sparse-checkout",
  "stage",
  "stash",
  "status",
  "submodule--helper",
  "switch",
  "symbolic-ref",
  "tag",
  "unpack-file",
  "unpack-objects",
  "update-index",
  "update-ref",
  "update-server-info",
  "upload-archive",
  "upload-archive--writer",
  "upload-pack",
  "worktree",
  "write-tree",
];

test.each([
  ["only reads", READ_ONLY, false],
  ["may write a lock", LOCKING, true],
])(
  "every git builtin that %s is recognized and classed as such",
  async (_, commands, keeps) => {
    const { path, lock, warned, start } = await withLock("index.lock", 40);
    const wrong: string[] = [];
    for (const sub of commands) {
      rmSync(join(root, "proc"), { recursive: true, force: true });
      plantLock(lock, 40);
      warned.length = 0;
      await start(fakeProcs(gitIn(path, sub)));
      const kept = existsSync(lock);
      // a recognized one is named by it; one not kept leaves a removal line instead
      const named = keeps
        ? warned[0]?.includes(`process 4242 (git ${sub}) is a git working`)
        : warned[0]?.startsWith("runner: removed the stale git lock");
      if (kept !== keeps || !named) wrong.push(sub);
    }
    expect(wrong).toEqual([]);
  },
  30_000,
);

test("`submodule` is a shell script, not a git Sky names: a git running it is named as one Sky doesn't know", async () => {
  const { path, warned, start } = await withLock("index.lock", 40);
  await start(fakeProcs(gitIn(path, "submodule", "update")));
  expect(warned[0]).toContain(
    "process 4242 (git <a command Sky doesn't know, perhaps an alias>)",
  );
});

test("a `git commit` working in a directory of the worktree keeps its lock; one working above the worktree doesn't", async () => {
  const { path, lock, start } = await withLock("index.lock", 40);
  mkdirSync(join(path, "web"));
  await start(fakeProcs(gitIn(join(path, "web"), "commit")));
  expect(existsSync(lock)).toBe(true);
  rmSync(join(root, "proc"), { recursive: true });
  await start(fakeProcs(gitIn(worktreesDir, "commit")));
  expect(existsSync(lock)).toBe(false);
});

test("only the lock file itself held open counts, not another file of the same name", async () => {
  const { lock, start } = await withLock("index.lock", 40);
  const elsewhere = join(root, "elsewhere");
  mkdirSync(elsewhere);
  writeFileSync(join(elsewhere, "index.lock"), "");
  await start(
    fakeProcs({
      exe: "/usr/bin/node",
      open: [join(elsewhere, "index.lock"), join(root, "repo", "README")],
    }),
  );
  expect(existsSync(lock)).toBe(false);
});

test("a lock a process has open wins over a git working in the worktree, so the ceiling never removes it", async () => {
  const { path, lock, warned, start } = await withLock(
    "index.lock",
    LOCK_HELD_MAX_MS / 1000 + 60,
  );
  await start(
    fakeProcs({ exe: "/usr/bin/node", open: [lock] }, gitIn(path, "commit")),
  );
  expect(existsSync(lock)).toBe(true);
  expect(warned).toEqual([
    expect.stringContaining("process 4242 (node) has it open"),
  ]);
});

test("a git that is gone by the time Sky looks again holds nothing, though its links couldn't be read", async () => {
  const { lock, start } = await withLock("index.lock", 40);
  const procRoot = fakeProcs({ comm: "git", args: ["git", "add"] });
  const real = vi.mocked(existsSync).getMockImplementation() ?? (() => false);
  vi.mocked(existsSync).mockImplementation((path) =>
    String(path) === join(procRoot, "4242", "stat") ? false : real(path),
  );
  await start(procRoot);
  expect(existsSync(lock)).toBe(false);
});

test("a zombie git holds nothing", async () => {
  const { path, lock, start } = await withLock("index.lock", 40);
  await start(fakeProcs({ ...gitIn(path, "commit"), state: "Z" }));
  expect(existsSync(lock)).toBe(false);
});

test("the runner and its ancestors never hold a lock, wherever they work", async () => {
  const { path, lock, start } = await withLock("index.lock", 40);
  await start(
    fakeProcs(
      { ...gitIn(path, "commit"), pid: process.pid, ppid: 77 },
      { ...gitIn(path, "commit"), pid: 77, ppid: 1 },
    ),
  );
  expect(existsSync(lock)).toBe(false);
});

test("a `git commit` working outside the agent's worktree and gitdir holds nothing of its", async () => {
  const { lock, start } = await withLock("index.lock", 40);
  await start(fakeProcs(gitIn(repoDir, "commit")));
  expect(existsSync(lock)).toBe(false);
});

test("a `git commit` working in the agent's gitdir keeps its lock", async () => {
  const { path, lock, start } = await withLock("index.lock", 40);
  await start(fakeProcs(gitIn(gitDirOf(path), "commit")));
  expect(existsSync(lock)).toBe(true);
});

test("a worktree reached through a link is matched by its real path", async () => {
  const { path, lock } = await withLock("index.lock", 40);
  const linked = join(root, "linked-worktrees");
  symlinkSync(worktreesDir, linked);
  await ensureWorktree({
    repoDir,
    worktreesDir: linked,
    agentId: "agt_1",
    procRoot: fakeProcs(gitIn(realpathSync(path), "commit")),
  });
  expect(existsSync(lock)).toBe(true);
});

test("a process other than git working in the worktree, a preview say, doesn't keep a dead run's lock", async () => {
  const { path, lock, start } = await withLock("index.lock", 37 * 60);
  // named for git in its arguments, but not git
  await start(
    fakeProcs({
      exe: "/usr/bin/node",
      args: ["node", "scripts/git-sync.js", "commit"],
      open: [],
      cwd: join(path, "web"),
    }),
  );
  expect(existsSync(lock)).toBe(false);
});

test("with no /proc to read, a run's start judges by age alone and says so once", async () => {
  const { lock, warned, start } = await withLock("index.lock", 37 * 60);
  plantLock(join(gitDirOf(join(worktreesDir, "agt_1")), "HEAD.lock"), 37 * 60);
  await start(join(root, "no-proc"));
  expect(existsSync(lock)).toBe(false);
  expect(warned.filter((line) => line.includes("couldn't read"))).toEqual([
    `runner: couldn't read ${join(root, "no-proc")} to check whether a live process holds a git lock, so stale locks are judged by age alone`,
  ]);
  expect(warned.filter((line) => line.includes("removed"))).toHaveLength(2);
});

test("a run's start leaves another agent's old lock alone", async () => {
  await ensureWorktree({ repoDir, worktreesDir, agentId: "agt_1" });
  const other = await ensureWorktree({
    repoDir,
    worktreesDir,
    agentId: "agt_2",
  });
  const others = plantLock(join(gitDirOf(other), "index.lock"), 37 * 60);
  await ensureWorktree({ repoDir, worktreesDir, agentId: "agt_1" });
  expect(existsSync(others)).toBe(true);
});

test("a lock the start couldn't remove is logged, not said to be removed, and the start goes on", async () => {
  const { path, lock, warned, start } = await withLock("index.lock", 37 * 60);
  vi.mocked(rm).mockRejectedValueOnce(
    Object.assign(new Error("EACCES: permission denied"), { code: "EACCES" }),
  );
  await expect(start(join(root, "no-proc"))).resolves.toBe(path);
  expect(existsSync(lock)).toBe(true);
  expect(warned).toContainEqual(
    expect.stringMatching(
      new RegExp(
        `couldn't remove the stale git lock ${literal(lock)} \\(2220s old\\): EACCES`,
      ),
    ),
  );
  expect(warned.some((line) => line.includes("removed"))).toBe(false);
});

test("a lock the start left to a live git that has died since is removed before the commit's last try, and the commit goes through", async () => {
  const { path, lock, warned, start } = await withLock("index.lock", 5 * 60);
  writeFileSync(join(path, "work.txt"), "w\n");
  const procRoot = fakeProcs(gitIn(path, "commit"));
  await start(procRoot);
  expect(existsSync(lock)).toBe(true);
  // the old run's cleanup kills it with SIGKILL: its lock stays
  rmSync(join(procRoot, "4242"), { recursive: true });
  const started = performance.now();
  // the real waits between tries, 3.75 s in all
  expect(
    await commitAll({
      cwd: path,
      agentId: "agt_1",
      runId: "run_2",
      procRoot,
      warn: (line) => warned.push(line),
    }),
  ).toBe(true);
  expect(performance.now() - started).toBeGreaterThanOrEqual(3700);
  expect(existsSync(lock)).toBe(false);
  // the clock is fixed: the age is the one planted, however long the waits took
  expect(warned.at(-1)).toBe(
    `runner: removed the stale git lock ${lock} (300s old), left by a git that died`,
  );
  expect(git(path, "status", "--porcelain")).toBe("");
}, 15_000);

test("the commit sweeps again after its last wait, so a holder that dies during that wait no longer keeps the lock", async () => {
  const { path, lock } = await withLock("index.lock", 5 * 60);
  writeFileSync(join(path, "work.txt"), "w\n");
  const procRoot = fakeProcs(gitIn(path, "commit"));
  let waits = 0;
  // no real waits; the holder ends during the 4th, the last before the last try
  vi.mocked(sleep).mockImplementation(async () => {
    waits++;
    if (waits === 4) rmSync(join(procRoot, "4242"), { recursive: true });
    return undefined;
  });
  expect(
    await commitAll({ cwd: path, agentId: "agt_1", runId: "run_2", procRoot }),
  ).toBe(true);
  expect(waits).toBe(4);
  expect(existsSync(lock)).toBe(false);
});

test("a lock a live git holds at the commit stays, and the failure names the pid and what to do", async () => {
  const { path, lock } = await withLock("index.lock", 5 * 60);
  writeFileSync(join(path, "work.txt"), "w\n");
  const failure = commitAll({
    cwd: path,
    agentId: "agt_1",
    runId: "run_2",
    lockRetryDelaysMs: NO_WAIT,
    procRoot: fakeProcs(gitIn(path, "commit", "-a")),
  });
  await expect(failure).rejects.toBeInstanceOf(GitLockError);
  await expect(failure).rejects.toThrow(
    new RegExp(
      `^git refused 5 times over 0s for ${literal(lock)}, 300s old, in this agent's worktree gitdir; process 4242 \\(git commit\\) is a git working in this agent's worktree: end it \\(kill 4242\\), then launch a follow-up, whose start removes the lock\\. git said: .*File exists`,
      "s",
    ),
  );
  expect(existsSync(lock)).toBe(true);
});

test("a fresh lock at the commit stays, and the failure says a follow-up's start removes it once it is 30s old", async () => {
  const { path, lock } = await withLock("index.lock", 20);
  writeFileSync(join(path, "work.txt"), "w\n");
  await expect(
    commitAll({
      cwd: path,
      agentId: "agt_1",
      runId: "run_2",
      lockRetryDelaysMs: NO_WAIT,
      procRoot: fakeProcs(),
    }),
  ).rejects.toThrow(
    new RegExp(
      `for ${literal(lock)}, 20s old, in this agent's worktree gitdir; a follow-up's start removes it once it is 30s old, if no live process holds it then\\.`,
    ),
  );
  expect(existsSync(lock)).toBe(true);
});

test("a lock exactly 30 s old that the commit's sweep couldn't remove is reported as held by no live process", async () => {
  const { path, lock } = await withLock("index.lock", STALE_LOCK_MS / 1000);
  writeFileSync(join(path, "work.txt"), "w\n");
  vi.mocked(rm).mockRejectedValueOnce(
    Object.assign(new Error("EACCES: permission denied"), { code: "EACCES" }),
  );
  await expect(
    commitAll({
      cwd: path,
      agentId: "agt_1",
      runId: "run_2",
      lockRetryDelaysMs: NO_WAIT,
      procRoot: fakeProcs(),
    }),
  ).rejects.toThrow(
    `for ${lock}, 30s old, in this agent's worktree gitdir; no live process was found holding it; a follow-up's start removes it. git said:`,
  );
  expect(existsSync(lock)).toBe(true);
});

test("with no `/proc` to read at the commit, a lock the sweep couldn't remove is reported as held by no live process", async () => {
  const { path, lock } = await withLock("index.lock", 40);
  writeFileSync(join(path, "work.txt"), "w\n");
  vi.mocked(rm).mockRejectedValueOnce(
    Object.assign(new Error("EACCES: permission denied"), { code: "EACCES" }),
  );
  await expect(
    commitAll({
      cwd: path,
      agentId: "agt_1",
      runId: "run_2",
      lockRetryDelaysMs: NO_WAIT,
      procRoot: join(root, "no-proc"),
    }),
  ).rejects.toThrow(
    `for ${lock}, 40s old, in this agent's worktree gitdir; no live process was found holding it`,
  );
});

test("the commit sweeps once, not before every try, and its failure keeps git's own error as the cause", async () => {
  const { path, lock } = await withLock("index.lock", 40);
  writeFileSync(join(path, "work.txt"), "w\n");
  const warned: string[] = [];
  const error = await commitAll({
    cwd: path,
    agentId: "agt_1",
    runId: "run_2",
    lockRetryDelaysMs: NO_WAIT,
    procRoot: fakeProcs({ exe: "/usr/bin/node", open: [lock] }),
    warn: (line) => warned.push(line),
  }).catch((e: unknown) => e);
  expect(error).toBeInstanceOf(GitLockError);
  expect(warned).toHaveLength(1);
  expect((error as Error).cause).toBeInstanceOf(Error);
  expect(((error as Error).cause as Error).message).toContain(
    "index.lock': File exists",
  );
});

test("by default the commit tries 5 times over 3.75 s of waits before it fails", async () => {
  const { path, lock } = await withLock("index.lock", 40);
  writeFileSync(join(path, "work.txt"), "w\n");
  const started = performance.now();
  await expect(
    commitAll({
      cwd: path,
      agentId: "agt_1",
      runId: "run_2",
      procRoot: fakeProcs({ exe: "/usr/bin/node", open: [lock] }),
    }),
  ).rejects.toThrow(`git refused 5 times over 4s for ${lock}`);
  const took = performance.now() - started;
  expect(took).toBeGreaterThanOrEqual(3700);
  expect(took).toBeLessThan(8000);
}, 15_000);

test("the commit's waits between tries are 250, 500, 1000 and 2000 ms, in that order", async () => {
  const { path, lock } = await withLock("index.lock", 40);
  writeFileSync(join(path, "work.txt"), "w\n");
  // read the waits, and skip them
  vi.mocked(sleep).mockResolvedValue(undefined);
  await expect(
    commitAll({
      cwd: path,
      agentId: "agt_1",
      runId: "run_2",
      procRoot: fakeProcs({ exe: "/usr/bin/node", open: [lock] }),
    }),
  ).rejects.toThrow(`git refused 5 times over 4s for ${lock}`);
  expect(vi.mocked(sleep).mock.calls.map(([ms]) => ms)).toEqual([
    250, 500, 1000, 2000,
  ]);
});

test("the sweep returns each lock it removed, with its age", async () => {
  const path = await ensureWorktree({
    repoDir,
    worktreesDir,
    agentId: "agt_1",
  });
  const lock = plantLock(join(gitDirOf(path), "index.lock"), 40);
  expect(
    await clearStaleLocks(gitDirOf(path), { procRoot: fakeProcs() }),
  ).toEqual([{ path: lock, ageMs: 40_000 }]);
});

test("a link or a directory named `*.lock` in the gitdir is never removed", async () => {
  const path = await ensureWorktree({
    repoDir,
    worktreesDir,
    agentId: "agt_1",
  });
  const gitDir = gitDirOf(path);
  const target = plantLock(join(root, "target"), 3600);
  symlinkSync(target, join(gitDir, "linked.lock"));
  mkdirSync(join(gitDir, "dir.lock"));
  const at = new Date(Date.now() - 3600_000);
  utimesSync(join(gitDir, "dir.lock"), at, at);
  const warned: string[] = [];
  expect(
    await clearStaleLocks(gitDir, {
      procRoot: fakeProcs(),
      warn: (line) => warned.push(line),
    }),
  ).toEqual([]);
  expect(existsSync(join(gitDir, "linked.lock"))).toBe(true);
  expect(existsSync(join(gitDir, "dir.lock"))).toBe(true);
  expect(existsSync(target)).toBe(true);
  expect(warned).toEqual([]);
});

test("every ancestor of the runner is spared, not just its parent", async () => {
  const { path, lock, start } = await withLock("index.lock", 40);
  await start(
    fakeProcs(
      { ...gitIn(path, "commit"), pid: process.pid, ppid: 77 },
      { ...gitIn(path, "commit"), pid: 77, ppid: 78 },
      { ...gitIn(path, "commit"), pid: 78, ppid: 1 },
    ),
  );
  expect(existsSync(lock)).toBe(false);
});

test("the sweep leaves a directory that isn't a linked worktree's gitdir, by either guard alone", async () => {
  // a `commondir` but not under `worktrees/`
  const notUnder = join(root, "elsewhere", "agt_1");
  mkdirSync(notUnder, { recursive: true });
  writeFileSync(join(notUnder, "commondir"), "../..\n");
  const a = plantLock(join(notUnder, "index.lock"), 3600);
  // under `worktrees/` but with no `commondir`
  const noCommon = join(root, "worktrees", "agt_1");
  mkdirSync(noCommon, { recursive: true });
  const b = plantLock(join(noCommon, "index.lock"), 3600);
  const procRoot = fakeProcs();
  expect(await clearStaleLocks(notUnder, { procRoot })).toEqual([]);
  expect(await clearStaleLocks(noCommon, { procRoot })).toEqual([]);
  expect(existsSync(a)).toBe(true);
  expect(existsSync(b)).toBe(true);
});

test("a path that would resolve inside the gitdir is still refused when it is relative or not a `.lock`", async () => {
  const path = await ensureWorktree({
    repoDir,
    worktreesDir,
    agentId: "agt_1",
  });
  const gitDir = gitDirOf(path);
  // relative to this process's directory, it leads into the gitdir
  expect(
    await lockInside(
      gitDir,
      relative(process.cwd(), join(gitDir, "index.lock")),
    ),
  ).toBe(false);
  expect(await lockInside(gitDir, join(gitDir, "index"))).toBe(false);
  expect(await lockInside(gitDir, join(gitDir, "index.lock"))).toBe(true);
  // the gitdir's parent, `worktrees/`, which exists: it is `..` of the gitdir, and outside
  expect(await lockInside(gitDir, join(dirname(gitDir), "x.lock"))).toBe(false);
});

/** The agent's worktree, and an hour-old `config.lock`, `sky-repo.lock` and branch lock in the shared clone. */
const withCloneLocks = async () => {
  const path = await ensureWorktree({
    repoDir,
    worktreesDir,
    agentId: "agt_1",
  });
  writeFileSync(join(path, "work.txt"), "w\n");
  const shared = join(repoDir, ".git");
  mkdirSync(join(shared, "refs", "heads", "claude"), { recursive: true });
  const configLock = plantLock(join(shared, "config.lock"), 3600);
  const locks = [
    configLock,
    plantLock(join(shared, "sky-repo.lock"), 3600),
    plantLock(join(shared, "refs", "heads", "claude", "agt_1.lock"), 3600),
  ];
  return { path, shared, configLock, locks };
};
/** A commit step git refused with `said`, every try. */
const refusedAtCommit = (path: string, said: string) =>
  retryOnLock(
    async () => {
      throw new Error(said);
    },
    { gitDir: gitDirOf(path), delaysMs: NO_WAIT, atCommit: true },
  );

test("a run's start sweeps only the agent's own gitdir, never the shared clone's locks", async () => {
  const { locks } = await withCloneLocks();
  await ensureWorktree({
    repoDir,
    worktreesDir,
    agentId: "agt_1",
    procRoot: fakeProcs(),
  });
  for (const lock of locks) expect(existsSync(lock)).toBe(true);
});

test("the commit leaves the branch's ref lock in the shared clone, saying it may be another run's", async () => {
  const { path, locks } = await withCloneLocks();
  await expect(
    commitAll({
      cwd: path,
      agentId: "agt_1",
      runId: "run_2",
      lockRetryDelaysMs: NO_WAIT,
      procRoot: fakeProcs(),
    }),
  ).rejects.toThrow(
    /agt_1\.lock, 3600s old; it is outside this agent's own worktree gitdir and may be another run's, so Sky left it/,
  );
  for (const lock of locks) expect(existsSync(lock)).toBe(true);
});

test("a refusal naming the clone's config.lock is said to be outside the agent's gitdir", async () => {
  const { path, configLock } = await withCloneLocks();
  await expect(
    refusedAtCommit(
      path,
      `fatal: Unable to create '${configLock}': File exists.`,
    ),
  ).rejects.toThrow(/config\.lock, 3600s old; it is outside/);
  expect(existsSync(configLock)).toBe(true);
});

test("a refusal that names no lock says Sky removes none it can't name", async () => {
  const { path } = await withCloneLocks();
  await expect(
    refusedAtCommit(
      path,
      "error: could not lock config file .git/config: File exists",
    ),
  ).rejects.toThrow(
    /^git refused 5 times over 0s for a lock it didn't name; Sky removes no lock it can't name\. git said: error: could not lock config file/,
  );
});

test("the sweep handed the shared clone's own gitdir sweeps nothing", async () => {
  const { shared, locks } = await withCloneLocks();
  expect(await clearStaleLocks(shared, { procRoot: fakeProcs() })).toEqual([]);
  for (const lock of locks) expect(existsSync(lock)).toBe(true);
});

test("a sky-repo.lock in the agent's worktree gitdir is not git's and is never removed", async () => {
  const path = await ensureWorktree({
    repoDir,
    worktreesDir,
    agentId: "agt_1",
  });
  const lock = plantLock(join(gitDirOf(path), "sky-repo.lock"), 3600);
  await ensureWorktree({ repoDir, worktreesDir, agentId: "agt_1" });
  await commitAll({ cwd: path, agentId: "agt_1", runId: "run_2" });
  expect(existsSync(lock)).toBe(true);
});

test("a link in the agent's gitdir to the shared clone leads nowhere the sweep deletes", async () => {
  const path = await ensureWorktree({
    repoDir,
    worktreesDir,
    agentId: "agt_1",
  });
  const gitDir = gitDirOf(path);
  const configLock = plantLock(join(repoDir, ".git", "config.lock"), 3600);
  symlinkSync(join(repoDir, ".git"), join(gitDir, "clone"));
  expect(await lockInside(gitDir, join(gitDir, "clone", "config.lock"))).toBe(
    false,
  );
  expect(await clearStaleLocks(gitDir)).toEqual([]);
  expect(existsSync(configLock)).toBe(true);
});

test("a path that climbs out of the gitdir with `..` is never the agent's, into the clone or into another agent's gitdir", async () => {
  const path = await ensureWorktree({
    repoDir,
    worktreesDir,
    agentId: "agt_1",
  });
  // agt_2's gitdir exists, so the path resolves and it is the escape check that refuses it
  const other = await ensureWorktree({
    repoDir,
    worktreesDir,
    agentId: "agt_2",
  });
  const gitDir = gitDirOf(path);
  expect(realpathSync(join(gitDir, "..", "agt_2"))).toBe(gitDirOf(other));
  expect(await lockInside(gitDir, `${gitDir}/../agt_2/index.lock`)).toBe(false);
  expect(
    await lockInside(gitDir, join(gitDir, "..", "..", "config.lock")),
  ).toBe(false);
});

test("a relative path is never the agent's, and a refusal naming one says Sky can't place it", async () => {
  const path = await ensureWorktree({
    repoDir,
    worktreesDir,
    agentId: "agt_1",
  });
  const gitDir = gitDirOf(path);
  expect(await lockInside(gitDir, "index.lock")).toBe(false);
  await expect(
    refusedAtCommit(path, "fatal: Unable to create 'index.lock': File exists."),
  ).rejects.toThrow(
    /for index\.lock, a relative path Sky can't place; Sky left it/,
  );
});

test("a directory in the gitdir whose name starts with two dots is inside it", async () => {
  const path = await ensureWorktree({
    repoDir,
    worktreesDir,
    agentId: "agt_1",
  });
  const gitDir = gitDirOf(path);
  mkdirSync(join(gitDir, "..foo"));
  const dotted = plantLock(join(gitDir, "..foo", "x.lock"), 3600);
  expect(await lockInside(gitDir, dotted)).toBe(true);
  await ensureWorktree({
    repoDir,
    worktreesDir,
    agentId: "agt_1",
    procRoot: fakeProcs(),
  });
  expect(existsSync(dotted)).toBe(false);
});

test("the agent's gitdir is found only for its own worktree under its own id", async () => {
  const path = await ensureWorktree({
    repoDir,
    worktreesDir,
    agentId: "agt_1",
  });
  expect(await agentGitDir(repoDir, "agt_1")).toBeUndefined();
  expect(await agentGitDir(path, "agt_2")).toBeUndefined();
  expect(await agentGitDir(path, "agt_1")).toBe(gitDirOf(path));
});

test("a run's start on an existing directory that isn't a git worktree clears nothing and goes on, saying so", async () => {
  const path = join(worktreesDir, "agt_9");
  mkdirSync(path, { recursive: true });
  const warned: string[] = [];
  await expect(
    ensureWorktree({
      repoDir,
      worktreesDir,
      agentId: "agt_9",
      procRoot: fakeProcs(),
      warn: (line) => warned.push(line),
    }),
  ).resolves.toBe(path);
  expect(warned).toEqual([
    `runner: couldn't identify the worktree gitdir of ${path} as this agent's, so no stale git lock was cleared`,
  ]);
});

test("with no agent worktree gitdir to be found, the commit removes nothing and its failure says Sky couldn't identify it", async () => {
  const path = await ensureWorktree({
    repoDir,
    worktreesDir,
    agentId: "agt_1",
  });
  writeFileSync(join(path, "work.txt"), "w\n");
  const lock = plantLock(join(gitDirOf(path), "index.lock"), 3600);
  // the agent id doesn't name this worktree's gitdir
  await expect(
    commitAll({
      cwd: path,
      agentId: "agt_2",
      runId: "run_2",
      lockRetryDelaysMs: NO_WAIT,
    }),
  ).rejects.toThrow(
    new RegExp(
      `for ${literal(lock)}, 3600s old; Sky could not identify this agent's worktree gitdir`,
    ),
  );
  expect(existsSync(lock)).toBe(true);
});

test("a run's start whose worktree's gitdir isn't the agent's clears nothing and says so", async () => {
  const path = await ensureWorktree({
    repoDir,
    worktreesDir,
    agentId: "agt_1",
  });
  const lock = plantLock(join(gitDirOf(path), "index.lock"), 3600);
  // the worktree now sits where agt_9's would, its gitdir still named agt_1
  const moved = join(worktreesDir, "agt_9");
  git(repoDir, "worktree", "move", path, moved);
  const warned: string[] = [];
  await ensureWorktree({
    repoDir,
    worktreesDir,
    agentId: "agt_9",
    warn: (line) => warned.push(line),
  });
  expect(existsSync(lock)).toBe(true);
  expect(warned).toEqual([
    `runner: couldn't identify the worktree gitdir of ${moved} as this agent's, so no stale git lock was cleared`,
  ]);
});

test("a lock gone by the last try is said to be gone, and that Sky removed nothing", async () => {
  const gone = join(root, "index.lock");
  await expect(
    retryOnLock(
      async () => {
        throw new Error(`fatal: Unable to create '${gone}': File exists.`);
      },
      { delaysMs: NO_WAIT, atCommit: true },
    ),
  ).rejects.toThrow(/which was gone by the last try; Sky removed nothing/);
});

test("a worktree's creation refused for a lock fails in git's own words, with nothing about a commit", async () => {
  const said = "error: could not lock config file .git/config: File exists";
  await expect(
    retryOnLock(
      async () => {
        throw new Error(said);
      },
      { delaysMs: NO_WAIT },
    ),
  ).rejects.toThrow(new RegExp(`^${literal(said)}$`));
});

const commit = (cwd: string, subject: string) => {
  git(cwd, "add", "--all");
  git(
    cwd,
    "-c",
    "user.name=t",
    "-c",
    "user.email=t@t",
    "commit",
    "-qm",
    subject,
  );
  return git(cwd, "rev-parse", "HEAD");
};

test("a run's rollup lists its commits newest first with their diffstat; cumulative matches on a first run", async () => {
  const path = await ensureWorktree({
    repoDir,
    worktreesDir,
    agentId: "agt_1",
  });
  const since = await headSha(path);
  writeFileSync(join(path, "a.txt"), "1\n2\n3\n");
  const first = commit(path, "add a");
  writeFileSync(join(path, "README"), "bye\n");
  writeFileSync(join(path, "a.txt"), "1\n3\n");
  const second = commit(path, "edit a and README");
  const rollup = await diffRollup({ cwd: path, since });
  const run = {
    commits: [
      { sha: second, subject: "edit a and README" },
      { sha: first, subject: "add a" },
    ],
    files: 2,
    added: 3,
    removed: 1,
  };
  expect(rollup).toEqual({
    base: git(origin, "rev-parse", "trunk"),
    run,
    cumulative: run,
  });
});

test("a follow-up run's rollup covers only its own commits; cumulative covers the branch since base", async () => {
  const path = await ensureWorktree({
    repoDir,
    worktreesDir,
    agentId: "agt_1",
  });
  writeFileSync(join(path, "a.txt"), "a\n");
  const first = commit(path, "add a");
  writeFileSync(join(path, "b.txt"), "b\n");
  const second = commit(path, "add b");
  const since = await headSha(path);
  writeFileSync(join(path, "a.txt"), "a2\n");
  const third = commit(path, "change a");
  const rollup = await diffRollup({ cwd: path, since });
  expect(rollup.run).toEqual({
    commits: [{ sha: third, subject: "change a" }],
    files: 1,
    added: 1,
    removed: 1,
  });
  expect(rollup.cumulative).toEqual({
    commits: [
      { sha: third, subject: "change a" },
      { sha: second, subject: "add b" },
      { sha: first, subject: "add a" },
    ],
    files: 2,
    added: 2,
    removed: 0,
  });
});

test("a run that changed nothing has an empty run rollup", async () => {
  const path = await ensureWorktree({
    repoDir,
    worktreesDir,
    agentId: "agt_1",
  });
  writeFileSync(join(path, "a.txt"), "a\n");
  commit(path, "add a");
  const since = await headSha(path);
  const rollup = await diffRollup({ cwd: path, since });
  expect(rollup.run).toEqual({ commits: [], files: 0, added: 0, removed: 0 });
  expect(rollup.cumulative.commits).toHaveLength(1);
});

test("a binary file counts as a file with no lines, and a subject clips to 200 characters", async () => {
  const path = await ensureWorktree({
    repoDir,
    worktreesDir,
    agentId: "agt_1",
  });
  const since = await headSha(path);
  writeFileSync(join(path, "blob.bin"), Buffer.from([0, 1, 2, 0, 255]));
  commit(path, "x".repeat(300));
  const { run } = await diffRollup({ cwd: path, since });
  expect(run).toMatchObject({ files: 1, added: 0, removed: 0 });
  expect(run.commits[0]?.subject).toBe(`${"x".repeat(199)}…`);
});

test("the commit list keeps the newest 50", async () => {
  const path = await ensureWorktree({
    repoDir,
    worktreesDir,
    agentId: "agt_1",
  });
  const since = await headSha(path);
  for (let i = 1; i <= 51; i++)
    git(
      path,
      "-c",
      "user.name=t",
      "-c",
      "user.email=t@t",
      "commit",
      "-q",
      "--allow-empty",
      "-m",
      `empty ${i}`,
    );
  const { run, cumulative } = await diffRollup({ cwd: path, since });
  expect(run.commits).toHaveLength(50);
  expect(run.commits[0]?.subject).toBe("empty 51");
  expect(run.commits.at(-1)?.subject).toBe("empty 2");
  expect(cumulative.commits).toHaveLength(50);
});

test("a rollup carries what was last published, for a rebuild to compare the branch against", async () => {
  const path = await ensureWorktree({
    repoDir,
    worktreesDir,
    agentId: "agt_1",
  });
  const since = await headSha(path);
  writeFileSync(join(path, "a.txt"), "1\n");
  const first = commit(path, "add a");
  expect((await diffRollup({ cwd: path, since })).published).toBeUndefined();
  await recordPublished(path, "claude/agt_1", {
    head: first,
    branch: "feature/a",
  });
  expect((await diffRollup({ cwd: path, since })).published).toEqual({
    head: first,
    branch: "feature/a",
  });
});

test("a rollup carries the pull request the last publish recorded, in the shape the API accepts", async () => {
  const path = await ensureWorktree({
    repoDir,
    worktreesDir,
    agentId: "agt_1",
  });
  const since = await headSha(path);
  writeFileSync(join(path, "a.txt"), "1\n");
  const first = commit(path, "add a");
  const pullRequest = {
    number: 7,
    url: "https://github.com/acme/app/pull/7",
  };
  await recordPublished(path, "claude/agt_1", {
    head: first,
    branch: "feature/a",
    pullRequest,
  });
  const rollup = await diffRollup({ cwd: path, since });
  expect(RunRollup.parse(rollup).published).toEqual({
    head: first,
    branch: "feature/a",
    pullRequest,
  });
});

test("a worktree started on a GitHub branch counts the branch's tip as published until it publishes", async () => {
  const path = await ensureWorktree({
    repoDir,
    worktreesDir,
    agentId: "agt_1",
  });
  const since = await headSha(path);
  git(repoDir, "update-ref", "refs/sky/starts/agt_1", since);
  // `continueStartBranch` records the branch the runner publishes to
  git(
    repoDir,
    "config",
    "branch.claude/agt_1.sky-remote-branch",
    "feature/theirs",
  );
  writeFileSync(join(path, "a.txt"), "1\n");
  commit(path, "add a");
  expect((await diffRollup({ cwd: path, since })).published).toEqual({
    head: since,
    branch: "feature/theirs",
  });
});
