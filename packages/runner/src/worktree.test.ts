import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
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
  lockInside,
  retryOnLock,
} from "./worktree.js";

// the real `rm`, which a test makes fail once: a chmod can't, as root
vi.mock("node:fs/promises", async (original) => {
  const actual = await original<typeof import("node:fs/promises")>();
  return { ...actual, rm: vi.fn(actual.rm) };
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
});
afterEach(() => {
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
/** A `/proc` with one live process: its executable, the files it has open and its working directory. */
const fakeProc = (proc: { exe: string; open?: string[]; cwd?: string }) => {
  const procRoot = join(root, "proc");
  const dir = join(procRoot, "4242");
  mkdirSync(join(dir, "fd"), { recursive: true });
  writeFileSync(
    join(dir, "stat"),
    `4242 (${proc.exe.split("/").pop()}) S 1 4242 4242 0 -1\n`,
  );
  symlinkSync(proc.exe, join(dir, "exe"));
  proc.open?.forEach((file, fd) => {
    symlinkSync(file, join(dir, "fd", String(fd + 3)));
  });
  symlinkSync(proc.cwd ?? "/", join(dir, "cwd"));
  return procRoot;
};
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
  writeFileSync(join(path, "work.txt"), "16 minutes of it\n");
  await start(fakeProc({ exe: "/usr/bin/node", cwd: path }));
  expect(existsSync(lock)).toBe(false);
  expect(warned).toEqual([
    expect.stringMatching(
      new RegExp(
        `removed the stale git lock ${literal(lock)} \\(222\\ds old\\)`,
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
  await ensureWorktree({ repoDir, worktreesDir, agentId: "agt_1" });
  expect(existsSync(older)).toBe(false);
  expect(existsSync(younger)).toBe(true);
});

test("a run's start leaves an old lock a live process has open, and names the process", async () => {
  const { lock, warned, start } = await withLock("index.lock", 37 * 60);
  await start(fakeProc({ exe: "/usr/bin/git", open: [lock] }));
  expect(existsSync(lock)).toBe(true);
  expect(warned).toEqual([
    expect.stringMatching(
      new RegExp(
        `left the git lock ${literal(lock)} \\(222\\ds old\\): process 4242 \\(git\\) has it open`,
      ),
    ),
  ]);
});

test("a run's start leaves an old lock while a live git works in the agent's worktree, as under a long hook", async () => {
  const { path, lock, warned, start } = await withLock("index.lock", 37 * 60);
  await start(fakeProc({ exe: "/usr/lib/git-core/git", cwd: path }));
  expect(existsSync(lock)).toBe(true);
  expect(warned).toEqual([
    expect.stringMatching(
      /process 4242 \(git\) is a git working in this agent's worktree/,
    ),
  ]);
});

test("a process other than git working in the worktree, a preview say, doesn't keep a dead run's lock", async () => {
  const { path, lock, start } = await withLock("index.lock", 37 * 60);
  // named for git in its arguments, but not git
  await start(fakeProc({ exe: "/usr/bin/node", cwd: join(path, "web") }));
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

test("a lock the start couldn't remove is logged and the start goes on", async () => {
  const { path, lock, warned, start } = await withLock("index.lock", 37 * 60);
  vi.mocked(rm).mockRejectedValueOnce(
    Object.assign(new Error("EACCES: permission denied"), { code: "EACCES" }),
  );
  await expect(start(join(root, "no-proc"))).resolves.toBe(path);
  expect(existsSync(lock)).toBe(true);
  expect(warned).toContainEqual(
    expect.stringMatching(
      new RegExp(
        `couldn't remove the stale git lock ${literal(lock)} \\(222\\ds old\\): EACCES`,
      ),
    ),
  );
});

test("the commit never removes a lock, however old: it fails naming the lock, its age, and that a follow-up's start removes it", async () => {
  const path = await ensureWorktree({
    repoDir,
    worktreesDir,
    agentId: "agt_1",
  });
  writeFileSync(join(path, "work.txt"), "w\n");
  const lock = plantLock(join(gitDirOf(path), "index.lock"), 37 * 60);
  const failure = commitAll({
    cwd: path,
    agentId: "agt_1",
    runId: "run_2",
    lockRetryDelaysMs: NO_WAIT,
  });
  await expect(failure).rejects.toBeInstanceOf(GitLockError);
  await expect(failure).rejects.toThrow(
    new RegExp(
      `^git refused 5 times over 0s for ${literal(lock)}, 222\\ds old, in this agent's worktree gitdir; Sky removes no lock at the commit, as a process the agent started may still hold it, and a follow-up's start removes it, once this run's processes have been ended\\. git said: .*File exists`,
      "s",
    ),
  );
  expect(existsSync(lock)).toBe(true);
});

test("a fresh lock at the commit stays, and the failure says a follow-up's start removes it once it is 30s old", async () => {
  const path = await ensureWorktree({
    repoDir,
    worktreesDir,
    agentId: "agt_1",
  });
  writeFileSync(join(path, "work.txt"), "w\n");
  const lock = plantLock(join(gitDirOf(path), "index.lock"), 20);
  await expect(
    commitAll({
      cwd: path,
      agentId: "agt_1",
      runId: "run_2",
      lockRetryDelaysMs: NO_WAIT,
    }),
  ).rejects.toThrow(
    new RegExp(
      `for ${literal(lock)}, 2\\ds old, in this agent's worktree gitdir; .* removes it once it is 30s old`,
    ),
  );
  expect(existsSync(lock)).toBe(true);
});

test("an old lock in the shared clone is never removed, config.lock and sky-repo.lock included", async () => {
  const path = await ensureWorktree({
    repoDir,
    worktreesDir,
    agentId: "agt_1",
  });
  writeFileSync(join(path, "work.txt"), "w\n");
  const shared = join(repoDir, ".git");
  const configLock = plantLock(join(shared, "config.lock"), 3600);
  const repoLock = plantLock(join(shared, "sky-repo.lock"), 3600);
  mkdirSync(join(shared, "refs", "heads", "claude"), { recursive: true });
  const branchLock = plantLock(
    join(shared, "refs", "heads", "claude", "agt_1.lock"),
    3600,
  );
  const locks = [configLock, repoLock, branchLock];

  // a run's start sweeps only the agent's own gitdir
  await ensureWorktree({ repoDir, worktreesDir, agentId: "agt_1" });
  for (const lock of locks) expect(existsSync(lock)).toBe(true);
  // the commit takes the branch's ref lock in the shared clone
  await expect(
    commitAll({
      cwd: path,
      agentId: "agt_1",
      runId: "run_2",
      lockRetryDelaysMs: NO_WAIT,
    }),
  ).rejects.toThrow(
    /agt_1\.lock, \d+s old; it is outside this agent's own worktree gitdir and may be another run's, so Sky left it/,
  );
  const atCommit = (said: string) =>
    retryOnLock(
      async () => {
        throw new Error(said);
      },
      { gitDir: gitDirOf(path), delaysMs: NO_WAIT, atCommit: true },
    );
  await expect(
    atCommit(`fatal: Unable to create '${configLock}': File exists.`),
  ).rejects.toThrow(/config\.lock, \d+s old; it is outside/);
  await expect(
    atCommit("error: could not lock config file .git/config: File exists"),
  ).rejects.toThrow(
    /^git refused 5 times over 0s for a lock it didn't name; Sky removes no lock at the commit\. git said: error: could not lock config file/,
  );
  // the sweep handed the clone's own gitdir sweeps nothing
  expect(await clearStaleLocks(shared)).toEqual([]);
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

test("a path that climbs out with `..`, or a relative one, is never the agent's; a directory named `..foo` is", async () => {
  const path = await ensureWorktree({
    repoDir,
    worktreesDir,
    agentId: "agt_1",
  });
  const gitDir = gitDirOf(path);
  expect(
    await lockInside(gitDir, join(gitDir, "..", "..", "config.lock")),
  ).toBe(false);
  expect(await lockInside(gitDir, `${gitDir}/../agt_2/index.lock`)).toBe(false);
  expect(await lockInside(gitDir, "index.lock")).toBe(false);
  await expect(
    retryOnLock(
      async () => {
        throw new Error("fatal: Unable to create 'index.lock': File exists.");
      },
      { gitDir, delaysMs: NO_WAIT, atCommit: true },
    ),
  ).rejects.toThrow(
    /for index\.lock, a relative path Sky can't place; Sky left it/,
  );
  // inside the gitdir, though its name starts with two dots
  mkdirSync(join(gitDir, "..foo"));
  const dotted = plantLock(join(gitDir, "..foo", "x.lock"), 3600);
  expect(await lockInside(gitDir, dotted)).toBe(true);
  await ensureWorktree({ repoDir, worktreesDir, agentId: "agt_1" });
  expect(existsSync(dotted)).toBe(false);
});

test("with no agent worktree gitdir to be found, nothing is swept and the failure says Sky couldn't identify it", async () => {
  const path = await ensureWorktree({
    repoDir,
    worktreesDir,
    agentId: "agt_1",
  });
  expect(await agentGitDir(repoDir, "agt_1")).toBeUndefined();
  expect(await agentGitDir(path, "agt_2")).toBeUndefined();
  expect(await agentGitDir(path, "agt_1")).toBe(gitDirOf(path));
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
      `for ${literal(lock)}, \\d+s old; Sky could not identify this agent's worktree gitdir`,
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
