import { execFile } from "node:child_process";
import { existsSync, readdirSync, readFileSync, readlinkSync } from "node:fs";
import { lstat, readdir, realpath, rm } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, sep } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { promisify } from "node:util";
import {
  type AgentId,
  agentBranch,
  REPO_LOCK_FILE,
  type Rollup,
  type RunRollup,
} from "@sky/shared";
import { REMOTE_BRANCH_KEY } from "./publish.js";
import { readPublished, STARTS } from "./published.js";
import { type Proc, processes, SAFE_NAME } from "./reap.js";

const run = promisify(execFile);

async function git(cwd: string, ...args: string[]): Promise<string> {
  const { stdout } = await run("git", args, {
    cwd,
    maxBuffer: 16 * 1024 * 1024,
  });
  return stdout.trim();
}

// git's refusals when another process holds a lock it needs, which pass once that process is done
const LOCK_ERROR =
  /could not lock config file|unable to write upstream branch configuration|Unable to create '[^']*\.lock'|index\.lock/i;
// the lock file git names when it can't create it: `fatal: Unable to create '<path>.lock': File exists.`
const LOCK_PATH = /Unable to create '([^']+\.lock)'/;
// waits between tries: 5 tries, 3.75 s of waiting in all
const LOCK_RETRY_DELAYS_MS: readonly number[] = [250, 500, 1000, 2000];
/**
 * How old a git lock file in the agent's own worktree gitdir must be for Sky to take it for one
 * whose git died (a run cut by `runner_timeout`, a killed sprite) and delete it. A live git holds
 * `index.lock` for as long as it runs, a `git add` hashing a large tree included: seconds on a
 * sprite, though a checkout or add that runs an LFS smudge or another content filter holds it for
 * as long as the filter takes, which can be minutes. 30 s is well past the usual case, and still
 * short beside the locks this is for, left by a run that ended tens of minutes before.
 *
 * Age alone can't tell a dead git from a slow one:
 * - a lock's mtime is its last write, and a `git commit` under a long hook holds it for minutes;
 * - the previous run's runner may still be running at the next start: on `runner_timeout` the API
 *   frees the agent without waiting for it to exit, and a runner killed outright never ends its
 *   processes;
 * - the agent's background processes are still alive while the runner commits.
 *
 * So a lock this old is removed, at a run's start and once more before the commit's last try, only
 * when no live process holds it (`liveHolders`), or once it is `LOCK_HELD_MAX_MS` old and the only
 * holder is a git Sky read and saw working in the worktree without it open.
 */
export const STALE_LOCK_MS = 30_000;
/**
 * How long a git found working in the worktree keeps a stale lock: past this age Sky removes the
 * lock though that git is still running, having read its descriptors and found none on it. A stuck
 * git (a `git commit` whose hook never returns, one left by a runner killed outright, which the next run's
 * cleanup never ends) would otherwise fail every follow-up at its commit. 10 minutes is far past any
 * hook that is still making progress. A process with the lock open is never subject to it, and nor
 * is a git Sky can't inspect (a `sudo git add`), which may have it open: deleting a lock a git holds
 * open makes that git's rename of the lock fail, or, once another git has made a new lock, has it
 * rename that one over the index, leaving the index corrupt for every later run. So an
 * uninspectable git that never exits keeps its lock, and fails every follow-up's commit, until a
 * person ends it; the warning names its pid.
 */
export const LOCK_HELD_MAX_MS = 600_000;

/** Git refused for a lock through every try; the message names the lock, its age and why Sky left it, as far as git's refusal names a lock. */
export class GitLockError extends Error {}

const errorText = (error: unknown) =>
  error instanceof Error ? error.message : String(error);

const seconds = (ms: number) => `${Math.round(ms / 1000)}s`;

/** How long ago `path` was last written, when it is a plain file; undefined when it is gone or isn't one. */
async function lockAge(path: string): Promise<number | undefined> {
  const stats = await lstat(path).catch(() => undefined);
  return stats?.isFile() ? Math.max(0, Date.now() - stats.mtimeMs) : undefined;
}

/**
 * The gitdir of the agent's linked worktree at `cwd`, `<clone>/.git/worktrees/<agentId>`, the only
 * place Sky deletes a git lock; undefined when the worktree's gitdir isn't exactly that, so a lock
 * in the shared clone (its `config.lock`, `sky-repo.lock`, a ref) or in another agent's gitdir is
 * never taken for this agent's.
 */
export async function agentGitDir(
  cwd: string,
  agentId: string,
): Promise<string | undefined> {
  const [gitDir, commonDir] = await Promise.all([
    git(cwd, "rev-parse", "--absolute-git-dir"),
    git(cwd, "rev-parse", "--path-format=absolute", "--git-common-dir"),
  ]).catch(() => []);
  if (!gitDir || !commonDir) return undefined;
  const dir = await realpath(gitDir).catch(() => undefined);
  const common = await realpath(commonDir).catch(() => undefined);
  if (!dir || !common) return undefined;
  return dir === join(common, "worktrees", agentId) ? dir : undefined;
}

/** Whether `lock` is an absolute `*.lock` path other than `sky-repo.lock` whose directory, links resolved, is `gitDir` or under it. */
export async function lockInside(
  gitDir: string,
  lock: string,
): Promise<boolean> {
  // a relative path is relative to a cwd this can't see, so it never counts as inside
  if (
    !isAbsolute(lock) ||
    !lock.endsWith(".lock") ||
    basename(lock) === REPO_LOCK_FILE
  ) {
    return false;
  }
  // the directory resolved, so a `..` or a link on the way can't lead out of the gitdir
  const parent = await realpath(dirname(lock)).catch(() => undefined);
  if (!parent) return false;
  return within(gitDir, parent);
}

/** Whether `path` is `dir` or under it; `..foo` is a directory inside, only `..` itself or `../…` leads out. */
function within(dir: string, path: string): boolean {
  const rel = relative(dir, path);
  return rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

/**
 * The git subcommands that only read: none writes a `*.lock` under the gitdir, so a git running one
 * in the worktree holds nothing. Each was judged from git's documentation and, where that was
 * unclear, by running it against a stale index on git 2.53.0 and watching whether the index was
 * rewritten (`describe --dirty` was, so `describe` is not here; nor are `status` and `diff`, which
 * refresh the index).
 */
const READ_ONLY_COMMANDS = new Set([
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
]);
/**
 * The git subcommands that may write a lock under the gitdir while they run, a hook of theirs
 * included: the rest of git 2.53.0's builtins (`git --list-cmds=builtins`), and `mergetool`. One
 * whose writes Sky couldn't rule out is here: counting it costs a run that a follow-up recovers,
 * missing it can corrupt an index.
 */
const LOCKING_COMMANDS = new Set([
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
]);
/**
 * The git subcommands Sky recognizes, and so names in a message. One outside this set, an alias say
 * or a real git command missing here, is never put in a message, and a git running it counts as
 * taking a lock.
 */
const GIT_COMMANDS = new Set([...READ_ONLY_COMMANDS, ...LOCKING_COMMANDS]);
// git's own options that take their value as the next argument, before the subcommand
const GIT_OPTIONS_WITH_VALUE = new Set([
  "-C",
  "-c",
  "--git-dir",
  "--work-tree",
  "--namespace",
  "--super-prefix",
  "--config-env",
  "--attr-source",
  "--shallow-file",
]);

type Holder = {
  pid: number;
  /**
   * What follows `process <pid>` in a message, safe to post: ` (<name>)` when its executable's name
   * is a plain word (` (node)`), for a git ` (git <subcommand>)` with the subcommand as
   * `shownCommand` shows it (` (git commit)`), else nothing. Never its arguments, which can carry a credential (a
   * `-c http.extraHeader=…`, a URL with a password), a private path or a commit message, and which
   * `/proc` shows for every user's processes.
   */
  label: string;
  /** How it holds: the lock open, a locking git working in the agent's dirs, or a git Sky can't inspect. */
  how: "open" | "cwd" | "hidden";
  /** Whether it runs as Sky's own user, so a plain `kill` can end it; false when that can't be read. */
  ours: boolean;
};
type Holders = {
  /** What each process has open, by the file's path. */
  open: Map<string, Holder>;
  /** The working directory of each live git running a command that takes a lock, or one Sky doesn't know. */
  gitCwds: { cwd: string; holder: Holder }[];
  /**
   * Each live git on the sprite whose `/proc` links can't be read, in `readdirSync`'s string order of
   * their pids, with when it started (epoch ms; undefined when that can't be read): it may hold any
   * lock last written after it started.
   */
  hidden: { startedAt: number | undefined; holder: Holder }[];
};

// `/proc` counts a process's start in clock ticks since boot, at USER_HZ, 100 on x86 and arm
const TICKS_PER_SECOND = 100;
// A start read from `/proc` is `btime` plus ticks since boot, both truncated, so it is early, never
// late: the slack only has to cover the lock mtime's coarse clock. `/proc/stat` recomputes `btime`
// as the wall clock less time since boot, so a forward step of the clock (an NTP correction, or the
// catch-up after a resume that doesn't count the suspended time as time since boot) moves every
// start later. A step after the lock was last written that exceeds the git's lead (how long before
// the write it started) plus this slack makes it read as started after that write, so its lock is
// removed. Whether a sprite's resume steps the clock this way is not settled: see SKY-332.
const START_SLACK_MS = 1000;

/** When the sprite booted, in epoch ms, from `/proc/stat`'s `btime`; undefined when that can't be read. */
function bootedAt(procRoot: string): number | undefined {
  try {
    const btime = /^btime (\d+)$/m.exec(
      readFileSync(`${procRoot}/stat`, "utf8"),
    )?.[1];
    return btime === undefined ? undefined : Number(btime) * 1000;
  } catch {
    return undefined;
  }
}

/** When `pid` started, in epoch ms, from its `stat`'s 22nd field; undefined when that can't be read. */
function startedAt(
  procRoot: string,
  pid: number,
  booted: number | undefined,
): number | undefined {
  if (booted === undefined) return undefined;
  try {
    const stat = readFileSync(`${procRoot}/${pid}/stat`, "utf8").trimEnd();
    // the comm may hold spaces and `)`, so fields from the 3rd on are counted from the last `)`
    const ticks = stat.slice(stat.lastIndexOf(")") + 2).split(" ")[19];
    if (ticks === undefined || !/^\d+$/.test(ticks)) return undefined;
    return booted + (Number(ticks) * 1000) / TICKS_PER_SECOND;
  } catch {
    return undefined;
  }
}

/** Whether `pid`'s real uid, from its `status`, is Sky's own; false when either can't be read. */
function ownedByUs(procRoot: string, pid: number): boolean {
  const uid = process.getuid?.();
  if (uid === undefined) return false;
  try {
    const real = /^Uid:\s+(\d+)/m.exec(
      readFileSync(`${procRoot}/${pid}/status`, "utf8"),
    )?.[1];
    return real !== undefined && Number(real) === uid;
  } catch {
    return false;
  }
}

/** The file a `/proc` link points to; undefined for another user's process or one gone mid-scan. */
const link = (path: string) => {
  try {
    return readlinkSync(path);
  } catch {
    return undefined;
  }
};

/** A process's arguments; undefined when they can't be read. */
function argsOf(procRoot: string, pid: number): string[] | undefined {
  try {
    const raw = readFileSync(`${procRoot}/${pid}/cmdline`, "utf8");
    return raw.split("\0").filter((arg, i, all) => arg || i < all.length - 1);
  } catch {
    return undefined;
  }
}

/** The subcommand of git's arguments (`commit` of `git -C dir commit -m x`); undefined when none. */
function gitSubcommand(args: string[]): string | undefined {
  for (let i = 1; i < args.length; i++) {
    const arg = args[i] as string;
    if (GIT_OPTIONS_WITH_VALUE.has(arg)) {
      i++;
      continue;
    }
    if (!arg.startsWith("-")) return arg;
  }
  return undefined;
}

/** A git's subcommand as a message may show it: one in `GIT_COMMANDS`, else a mark that Sky doesn't know it. */
const shownCommand = (sub: string | undefined) =>
  sub === undefined
    ? ""
    : GIT_COMMANDS.has(sub)
      ? ` ${sub}`
      : " <a command Sky doesn't know, perhaps an alias>";

/**
 * What the live processes in `procRoot` hold: the files each has open; the working directory of
 * each git running a command that takes a lock (`LOCKING_COMMANDS`) or one Sky doesn't recognize
 * (outside `GIT_COMMANDS`, as an alias for `commit` is), since a git running a hook holds its lock
 * with no file open while it waits in its worktree; and any git whose links can't be read
 * at all (another user's, a `sudo git`), which may hold any lock last written after it started.
 * A process is git when its `exe` is (a binary replaced mid-run reads `git (deleted)`), else when
 * its `comm` is, for one whose `exe` can't be read. The runner and its ancestors are left out, and
 * so are zombies. Undefined when `procRoot` can't be read (no `/proc`, as on macOS). A process that
 * exits mid-scan holds nothing.
 */
function liveHolders(procRoot: string): Holders | undefined {
  let all: Map<number, Proc>;
  try {
    all = processes(procRoot);
  } catch {
    return undefined;
  }
  const spared = new Set<number>([process.pid]);
  for (
    let up = all.get(process.pid)?.ppid;
    up !== undefined && up > 0 && !spared.has(up);
    up = all.get(up)?.ppid
  ) {
    spared.add(up);
  }
  const holders: Holders = { open: new Map(), gitCwds: [], hidden: [] };
  const booted = bootedAt(procRoot);
  for (const [pid, proc] of all) {
    if (proc.zombie || spared.has(pid)) continue;
    const exe = link(`${procRoot}/${pid}/exe`);
    const name =
      exe === undefined
        ? proc.comm
        : basename(exe).replace(/ \(deleted\)$/, "");
    // a git started by its git-core name (`git-commit`) runs that subcommand; a third-party
    // `git-lfs` then reads as one Sky doesn't know, which counts as holding
    const coreName = /^git-([\w-]+)$/.exec(name)?.[1];
    const isGit = name === "git" || coreName !== undefined;
    // the arguments are read for git's subcommand alone, and never leave this function
    const args = name === "git" ? argsOf(procRoot, pid) : undefined;
    const sub = coreName ?? (args && gitSubcommand(args));
    const label = isGit
      ? ` (git${shownCommand(sub)})`
      : SAFE_NAME.test(name)
        ? ` (${name})`
        : "";
    const ours = ownedByUs(procRoot, pid);
    let fds: string[] | undefined;
    try {
      fds = readdirSync(`${procRoot}/${pid}/fd`);
    } catch {}
    for (const fd of fds ?? []) {
      const file = link(`${procRoot}/${pid}/fd/${fd}`);
      if (file) holders.open.set(file, { pid, label, how: "open", ours });
    }
    if (!isGit) continue;
    const cwd = link(`${procRoot}/${pid}/cwd`);
    if (exe === undefined && fds === undefined && cwd === undefined) {
      // a git that exited mid-scan reads the same as one Sky may not read: only one still there
      // counts. Every one is kept: the first may have started after a given lock while a later one
      // started before it, and keeping only the first would remove that lock under a git that may
      // have it open. The first that may hold the lock is the one named
      if (existsSync(`${procRoot}/${pid}/stat`)) {
        holders.hidden.push({
          startedAt: startedAt(procRoot, pid, booted),
          holder: { pid, label, how: "hidden", ours },
        });
      }
      continue;
    }
    if (cwd && sub && (LOCKING_COMMANDS.has(sub) || !GIT_COMMANDS.has(sub))) {
      holders.gitCwds.push({ cwd, holder: { pid, label, how: "cwd", ours } });
    }
  }
  return holders;
}

/**
 * The live process holding `lock`, which was last written at `madeAt` (epoch ms), the first of:
 * - one with it open;
 * - a git Sky can't inspect that started no later than `START_SLACK_MS` after the lock was last
 *   written, or whose start can't be read;
 * - a locking git working in one of `dirs`.
 *
 * The start-time bound rests on git opening its locks close-on-exec: a git exec'd after the lock
 * was last written can't have inherited one. (A child that git forks without exec, as `git
 * maintenance run --detach` does, keeps the descriptor, but that lock is the shared
 * `objects/maintenance.lock`, which no sweep touches.)
 *
 * A git Sky can't inspect outranks one it read: the ceiling removes a lock the second holds, and
 * the first may have it open.
 */
function holderOf(
  holders: Holders,
  lock: string,
  dirs: string[],
  madeAt: number,
): Holder | undefined {
  return (
    holders.open.get(lock) ??
    holders.hidden.find(
      ({ startedAt }) =>
        startedAt === undefined || startedAt <= madeAt + START_SLACK_MS,
    )?.holder ??
    holders.gitCwds.find(({ cwd }) => dirs.some((dir) => within(dir, cwd)))
      ?.holder
  );
}

/** How the person ends a holder: a plain `kill` reaches only Sky's own user's processes. */
const killCommand = (holder: Holder) =>
  `${holder.ours ? "" : "sudo "}kill ${holder.pid}`;

/** Who holds a lock and how, for a warning or a failure. */
function holding(holder: Holder): string {
  const who = `process ${holder.pid}${holder.label}`;
  return holder.how === "open"
    ? `${who} has it open`
    : holder.how === "cwd"
      ? `${who} is a git working in this agent's worktree`
      : `${who} is a git Sky can't inspect, which may have it open`;
}

/**
 * Deletes the git lock files under the agent's worktree gitdir older than `STALE_LOCK_MS`, left by a
 * git that died holding them, at a run's start and before the commit's last try. A younger one may
 * be a live git's and stays, and so does an older one a live process holds (`liveHolders`), named
 * in a warning with its pid and what to do. One a process has open, or a git Sky can't inspect may
 * have open, stays however old; one a git working in the worktree holds without it open stays until
 * it is `LOCK_HELD_MAX_MS` old, and past that is removed anyway, saying so.
 * A `procRoot` that can't be read leaves age to decide, with one warning saying so. Each removal is
 * told to `warn`, and so is one that failed, which leaves the lock for the
 * commit's error to name. A directory that isn't a linked worktree's gitdir (`…/worktrees/<name>`
 * with its `commondir` file), the shared clone's `.git` above all, is left untouched. Never throws,
 * and never signals a process. Returns what it removed.
 */
export async function clearStaleLocks(
  gitDir: string,
  options: {
    warn?: (line: string) => void;
    /** The agent's worktree: a locking git whose working directory is in it holds the gitdir's locks. */
    worktree?: string;
    /** `/proc` unless a test points elsewhere. */
    procRoot?: string;
    /** Told of each stale lock left to a live holder. */
    onKept?: (lock: string) => void;
  } = {},
): Promise<{ path: string; ageMs: number }[]> {
  const { warn = () => {}, procRoot = "/proc", onKept = () => {} } = options;
  if (
    basename(dirname(gitDir)) !== "worktrees" ||
    !existsSync(join(gitDir, "commondir"))
  ) {
    return [];
  }
  const entries = await readdir(gitDir, {
    recursive: true,
    withFileTypes: true,
  }).catch(() => []);
  const dirs = await agentDirs(gitDir, options.worktree);
  // read once, at the first stale lock: most starts find none
  let holders: Holders | undefined | null = null;
  const removed: { path: string; ageMs: number }[] = [];
  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.endsWith(".lock")) continue;
    const path = join(entry.parentPath, entry.name);
    const ageMs = await lockAge(path);
    if (ageMs === undefined || ageMs < STALE_LOCK_MS) continue;
    if (!(await lockInside(gitDir, path))) continue;
    if (holders === null) {
      holders = liveHolders(procRoot);
      if (!holders) {
        warn(
          `runner: couldn't read ${procRoot} to check whether a live process holds a git lock, so stale locks are judged by age alone`,
        );
      }
    }
    const holder = holders && holderOf(holders, path, dirs, Date.now() - ageMs);
    if (holder?.how === "open" || holder?.how === "hidden") {
      // removing a lock its git has open breaks that git's rename of it, and can leave a corrupt
      // index; a git Sky can't inspect (a `sudo git add`) may have it open with no way to tell
      warn(
        `runner: left the git lock ${path} (${seconds(ageMs)} old): ${holding(holder)}. Sky never removes a lock a process ${holder.how === "open" ? "has" : "may have"} open, however old: end it (${killCommand(holder)}) and launch a follow-up`,
      );
      onKept(path);
      continue;
    }
    if (holder && ageMs < LOCK_HELD_MAX_MS) {
      warn(
        `runner: left the git lock ${path} (${seconds(ageMs)} old): ${holding(holder)}. End it (${killCommand(holder)}) and launch a follow-up, or Sky removes the lock anyway once it is ${seconds(LOCK_HELD_MAX_MS)} old`,
      );
      onKept(path);
      continue;
    }
    try {
      await rm(path);
    } catch (error) {
      warn(
        `runner: couldn't remove the stale git lock ${path} (${seconds(ageMs)} old): ${errorText(error)}`,
      );
      continue;
    }
    warn(
      holder
        ? `runner: removed the git lock ${path} (${seconds(ageMs)} old) anyway, though ${holding(holder)}: a hold past ${seconds(LOCK_HELD_MAX_MS)} is taken for a stuck git`
        : `runner: removed the stale git lock ${path} (${seconds(ageMs)} old), left by a git that died`,
    );
    removed.push({ path, ageMs });
  }
  return removed;
}

/** The directories a locking git holds the gitdir's locks from when it works in one: the worktree, links resolved, and the gitdir. */
async function agentDirs(
  gitDir: string,
  worktree: string | undefined,
): Promise<string[]> {
  const real = worktree && (await realpath(worktree).catch(() => undefined));
  return real ? [real, gitDir] : [gitDir];
}

/**
 * Runs `step`, again after each of `delaysMs` while git refuses it for a lock another process
 * holds: 5 tries by default. The last refusal is thrown as git's own error, or, with `atCommit`, as
 * a `GitLockError` naming the lock, its age, who holds it and what to do; `gitDir`, the agent's
 * worktree gitdir, tells it whether the lock is the agent's own. At the commit, the start's checked
 * sweep (`clearStaleLocks`) runs once more before the last try: a lock the start left to a live
 * holder whose git has died since, as one an ending run's cleanup killed, is removed then.
 */
export async function retryOnLock<T>(
  step: () => Promise<T>,
  options: {
    gitDir?: string;
    delaysMs?: readonly number[];
    /** The step is the run's commit, whose failure explains the lock. */
    atCommit?: boolean;
    /** The agent's worktree, for the holder check. */
    worktree?: string;
    /** `/proc` unless a test points elsewhere. */
    procRoot?: string;
    /** Told of what the sweep before the commit's last try removes or leaves. */
    warn?: (line: string) => void;
  } = {},
): Promise<T> {
  const delays = options.delaysMs ?? LOCK_RETRY_DELAYS_MS;
  const procRoot = options.procRoot ?? "/proc";
  for (let attempt = 0; ; attempt++) {
    try {
      return await step();
    } catch (error) {
      const said = errorText(error);
      if (!LOCK_ERROR.test(said)) throw error;
      const delay = delays[attempt];
      if (delay === undefined) {
        if (!options.atCommit) throw error;
        throw new GitLockError(
          await lockFailure(said, attempt + 1, delays, {
            gitDir: options.gitDir,
            worktree: options.worktree,
            procRoot,
          }),
          { cause: error },
        );
      }
      await sleep(delay);
      if (options.atCommit && options.gitDir && attempt === delays.length - 1) {
        await clearStaleLocks(options.gitDir, {
          procRoot,
          ...(options.worktree && { worktree: options.worktree }),
          ...(options.warn && { warn: options.warn }),
        });
      }
    }
  }
}

async function lockFailure(
  said: string,
  tries: number,
  delays: readonly number[],
  at: { gitDir?: string; worktree?: string; procRoot: string },
): Promise<string> {
  const refused = `git refused ${tries} times over ${seconds(delays.reduce((a, b) => a + b, 0))}`;
  const named = LOCK_PATH.exec(said)?.[1];
  const end = `. git said: ${said}`;
  if (named === undefined) {
    return `${refused} for a lock it didn't name; Sky removes no lock it can't name${end}`;
  }
  if (!isAbsolute(named)) {
    return `${refused} for ${named}, a relative path Sky can't place; Sky left it${end}`;
  }
  const ageMs = await lockAge(named);
  if (ageMs === undefined) {
    return `${refused} for ${named}, which was gone by the last try; Sky removed nothing${end}`;
  }
  const which = `${refused} for ${named}, ${seconds(ageMs)} old`;
  if (at.gitDir === undefined) {
    return `${which}; Sky could not identify this agent's worktree gitdir, so it can't say whose lock this is, and left it${end}`;
  }
  if (!(await lockInside(at.gitDir, named))) {
    return `${which}; it is outside this agent's own worktree gitdir and may be another run's, so Sky left it${end}`;
  }
  const holders = liveHolders(at.procRoot);
  const holder =
    holders &&
    holderOf(
      holders,
      named,
      await agentDirs(at.gitDir, at.worktree),
      Date.now() - ageMs,
    );
  const next = holder
    ? `${holding(holder)}${holder.how === "open" ? ", and Sky never removes a lock a process has open, however old" : holder.how === "hidden" ? ", so Sky never removes it, however old" : ""}: end it (${killCommand(holder)}), then launch a follow-up, whose start removes the lock`
    : ageMs >= STALE_LOCK_MS
      ? "no live process was found holding it; a follow-up's start removes it"
      : `a follow-up's start removes it once it is ${seconds(STALE_LOCK_MS)} old, if no live process holds it then`;
  return `${which}, in this agent's worktree gitdir; ${next}${end}`;
}

/** The agent's worktree on `claude/<agentId>`, created from `from` (the clone's `origin/HEAD` by default) on first use; an existing one has its stale git locks cleared and is otherwise returned as it stands, `adoptAgentBranch` dealing with one on another branch. */
export async function ensureWorktree(options: {
  repoDir: string;
  worktreesDir: string;
  agentId: AgentId;
  from?: string;
  /** Told of each stale lock the start removes, leaves to a live holder, or failed to remove, and of a gitdir it can't identify or a `/proc` it can't read. */
  warn?: (line: string) => void;
  /** `/proc` unless a test points elsewhere. */
  procRoot?: string;
  /** Told of each stale lock the start leaves to a live holder. */
  onLockKept?: (lock: string) => void;
}): Promise<string> {
  const branch = agentBranch(options.agentId);
  const path = join(options.worktreesDir, options.agentId);
  if (existsSync(path)) {
    // a run cut mid-git (a `runner_timeout`) leaves its lock behind: clear it before the agent works, not only at the commit
    const gitDir = await agentGitDir(path, options.agentId);
    if (gitDir) {
      await clearStaleLocks(gitDir, {
        worktree: path,
        ...(options.warn && { warn: options.warn }),
        ...(options.procRoot && { procRoot: options.procRoot }),
        ...(options.onLockKept && { onKept: options.onLockKept }),
      });
    } else {
      options.warn?.(
        `runner: couldn't identify the worktree gitdir of ${path} as this agent's, so no stale git lock was cleared`,
      );
    }
    return path;
  }
  await retryOnLock(async () => {
    // a failed first try may have left the branch or half a directory; the directory did not exist before
    await rm(path, { recursive: true, force: true });
    // forget a worktree whose directory was deleted, so its branch can be checked out again
    await git(options.repoDir, "worktree", "prune");
    const branchExists = await git(options.repoDir, "branch", "--list", branch);
    if (branchExists) {
      await git(options.repoDir, "worktree", "add", path, branch);
    } else {
      // --no-track: nothing reads the branch's upstream, and writing it takes the repo's config lock
      await git(
        options.repoDir,
        "worktree",
        "add",
        "--no-track",
        "-b",
        branch,
        path,
        options.from ?? "origin/HEAD",
      );
    }
  });
  return path;
}

export type BranchAdoption = {
  /** Whether the worktree is on the agent's branch afterwards. */
  onBranch: boolean;
  /** The branch the worktree was on, when the agent's branch was moved to it. */
  from?: string;
  /** For the agent's prompt; absent when the worktree was already on its branch. */
  note?: string;
};

/**
 * The agent may have switched its worktree to another local branch. When `branch` is an ancestor
 * of that branch's commit and the tree is clean, `branch` is moved forward to that commit and
 * checked out, so nothing is lost; otherwise the worktree is left as it is and the note says why.
 * Nothing is reset, forced or discarded.
 */
export async function adoptAgentBranch(
  cwd: string,
  branch: string,
): Promise<BranchAdoption> {
  const current = await git(cwd, "rev-parse", "--abbrev-ref", "HEAD");
  if (current === branch) return { onBranch: true };
  const where = current === "HEAD" ? "a detached HEAD" : `\`${current}\``;
  const stays = (reason: string): BranchAdoption => ({
    onBranch: false,
    note: `This worktree is on ${where}, not \`${branch}\`, and the runner left it there: ${reason}. Nothing was changed.`,
  });
  const tip = await git(cwd, "rev-parse", "--verify", "--quiet", branch).catch(
    () => "",
  );
  if (!tip) return stays(`\`${branch}\` doesn't exist`);
  for (const marker of [
    "rebase-merge",
    "rebase-apply",
    "MERGE_HEAD",
    "CHERRY_PICK_HEAD",
    "REVERT_HEAD",
  ]) {
    // a linked worktree keeps these outside its own directory
    const file = await git(
      cwd,
      "rev-parse",
      "--path-format=absolute",
      "--git-path",
      marker,
    );
    if (existsSync(file)) {
      return stays("a rebase, merge, cherry-pick or revert is in progress");
    }
  }
  const head = await git(cwd, "rev-parse", "HEAD");
  const isAncestor = (a: string, b: string) =>
    git(cwd, "merge-base", "--is-ancestor", a, b).then(
      () => true,
      () => false,
    );
  const forward = await isAncestor(tip, head);
  // HEAD at or behind the agent's branch (a commit checked out to look at): switching loses nothing
  const behind = !forward && (await isAncestor(head, tip));
  if (!forward && !behind) {
    return stays(
      `\`${branch}\` is not an ancestor of it (the two have diverged), so moving \`${branch}\` there would lose commits`,
    );
  }
  if (await git(cwd, "status", "--porcelain")) {
    return stays("it has uncommitted changes");
  }
  const elsewhere = (await git(cwd, "worktree", "list", "--porcelain"))
    .split("\n")
    .includes(`branch refs/heads/${branch}`);
  if (elsewhere)
    return stays(`\`${branch}\` is checked out in another worktree`);
  // compare-and-swap on the old tip: a fast-forward, never a reset
  if (forward) await git(cwd, "update-ref", `refs/heads/${branch}`, head, tip);
  try {
    await git(cwd, "switch", "--quiet", branch);
  } catch (error) {
    // put the branch back where it was
    if (forward)
      await git(cwd, "update-ref", `refs/heads/${branch}`, tip, head);
    return stays(
      `git would not switch (${error instanceof Error ? error.message : String(error)})`,
    );
  }
  if (behind) {
    return {
      onBranch: true,
      note: `The runner found this worktree on ${where}, behind \`${branch}\`, and checked \`${branch}\` out; nothing was lost. Stay on \`${branch}\` from here.`,
    };
  }
  return {
    onBranch: true,
    ...(current !== "HEAD" && { from: current }),
    note: `The runner found this worktree on ${where} instead of \`${branch}\`, moved \`${branch}\` forward to its commit ${head.slice(0, 7)} and checked it out; nothing was lost. Stay on \`${branch}\` from here.`,
  };
}

/** Commits everything in the worktree; false when there was nothing to commit. Never pushes. */
export async function commitAll(options: {
  cwd: string;
  agentId: string;
  runId: string;
  /** The waits between tries when git refuses for a lock; set only by tests, to shorten the default. */
  lockRetryDelaysMs?: readonly number[];
  /** Told of what the sweep before the last try removes or leaves. */
  warn?: (line: string) => void;
  /** `/proc` unless a test points elsewhere. */
  procRoot?: string;
}): Promise<boolean> {
  const gitDir = await agentGitDir(options.cwd, options.agentId);
  // `add`, `status` and `commit` each take `index.lock`, and `commit` `HEAD.lock` too
  return retryOnLock(
    async () => {
      await git(options.cwd, "add", "--all");
      if (!(await git(options.cwd, "status", "--porcelain"))) return false;
      await git(
        options.cwd,
        "-c",
        "user.name=sky-agent",
        "-c",
        "user.email=agent@sky.local",
        "-c",
        "commit.gpgsign=false",
        "commit",
        "--quiet",
        "--no-verify",
        "-m",
        `agent ${options.agentId} run ${options.runId}`,
      );
      return true;
    },
    {
      atCommit: true,
      worktree: options.cwd,
      ...(gitDir && { gitDir }),
      ...(options.warn && { warn: options.warn }),
      ...(options.procRoot && { procRoot: options.procRoot }),
      ...(options.lockRetryDelaysMs && { delaysMs: options.lockRetryDelaysMs }),
    },
  );
}

export async function headSha(cwd: string): Promise<string> {
  return git(cwd, "rev-parse", "HEAD");
}

const MAX_COMMITS = 50;
const MAX_SUBJECT_CHARS = 200;

/** The branch's commits and diffstat at HEAD: since `since` for the run, and since the merge-base with `origin/HEAD` for the whole branch. */
export async function diffRollup(options: {
  cwd: string;
  since: string;
}): Promise<RunRollup> {
  const { cwd } = options;
  const base = await git(cwd, "merge-base", "origin/HEAD", "HEAD");
  const [run, cumulative] = await Promise.all([
    rollupSince(cwd, options.since),
    rollupSince(cwd, base),
  ]);
  const published = await publishedOf(cwd);
  return { base, run, cumulative, ...(published && { published }) };
}

/**
 * What of the worktree's branch is on GitHub, as the sprite knows it: the last `publish`'s head,
 * branch and pull request, else the tip of the branch the agent was started on, which GitHub has by definition.
 */
async function publishedOf(
  cwd: string,
): Promise<RunRollup["published"] | undefined> {
  const local = await git(
    cwd,
    "symbolic-ref",
    "--quiet",
    "--short",
    "HEAD",
  ).catch(() => "");
  if (!local) return undefined;
  const recorded = await readPublished(cwd, local);
  if (recorded) return recorded;
  // a worktree made from an existing branch records the tip it started at
  const agentId = local.startsWith("claude/") ? local.slice(7) : undefined;
  if (!agentId) return undefined;
  const start = await git(
    cwd,
    "rev-parse",
    "--verify",
    "--quiet",
    `${STARTS}${agentId}`,
  ).catch(() => "");
  const branch = await git(
    cwd,
    "config",
    "--get",
    `branch.${local}.${REMOTE_BRANCH_KEY}`,
  ).catch(() => "");
  return start && branch ? { head: start, branch } : undefined;
}

async function rollupSince(cwd: string, from: string): Promise<Rollup> {
  const [log, numstat] = await Promise.all([
    git(
      cwd,
      "log",
      `--max-count=${MAX_COMMITS}`,
      "--format=%H%x00%s",
      `${from}..HEAD`,
    ),
    git(cwd, "diff", "--numstat", from, "HEAD"),
  ]);
  const commits = lines(log).map((line) => {
    const [sha = "", subject = ""] = line.split("\0");
    return {
      sha,
      subject:
        subject.length > MAX_SUBJECT_CHARS
          ? `${subject.slice(0, MAX_SUBJECT_CHARS - 1)}…`
          : subject,
    };
  });
  let added = 0;
  let removed = 0;
  const files = lines(numstat);
  for (const line of files) {
    // a binary file reads `-\t-\t<path>`: Number("-") is NaN, counted as 0
    const [a, r] = line.split("\t");
    added += Number(a) || 0;
    removed += Number(r) || 0;
  }
  return { commits, files: files.length, added, removed };
}

const lines = (output: string) => (output ? output.split("\n") : []);
