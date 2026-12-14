import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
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
 * How old a git lock file in the agent's own worktree gitdir must be for a run's start to take it
 * for one whose git died (a run cut by `runner_timeout`, a killed sprite) and delete it. A live git
 * holds `index.lock` for as long as it runs, a `git add` hashing a large tree included: seconds on a
 * sprite. 30 s is well past that and nothing against the lock this answers, left by a run that ended
 * tens of minutes before. Only the start deletes: by then the previous run's runner is gone and its
 * processes were killed with it, whereas the agent's background processes are still alive while the
 * runner commits, so a lock there may be a live git's however old it is (a hook can run for minutes
 * under a `git commit`, its lock's mtime set when it was made).
 */
export const STALE_LOCK_MS = 30_000;

/** Git refused for a lock through every try; the message says which lock, how old, and why Sky left it. */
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
 * in the shared clone (its `config.lock`, `sky-repo.lock`, a ref) or another agent's is never one.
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

/** Whether `lock` is a git lock file under `gitDir`, never `sky-repo.lock`, whose path leads nowhere else. */
export async function lockInside(
  gitDir: string,
  lock: string,
): Promise<boolean> {
  // a relative path is relative to a cwd this can't see, so it is never taken for one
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
  const rel = relative(gitDir, parent);
  // `..foo` is a directory inside; only `..` itself or `../…` leads out
  return rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

/**
 * At a run's start, deletes the git lock files under the agent's worktree gitdir older than
 * `STALE_LOCK_MS`, left by a git that died holding them; a younger one may be a live git's and
 * stays. Each removal is told to `warn`, and so is one that failed, which leaves the lock for the
 * commit's error to name. A directory that isn't a linked worktree's gitdir (`…/worktrees/<name>`
 * with its `commondir` file), the shared clone's `.git` above all, is left untouched. Never throws.
 * Returns what it removed.
 */
export async function clearStaleLocks(
  gitDir: string,
  warn: (line: string) => void = () => {},
): Promise<{ path: string; ageMs: number }[]> {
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
  const removed: { path: string; ageMs: number }[] = [];
  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.endsWith(".lock")) continue;
    const path = join(entry.parentPath, entry.name);
    const ageMs = await lockAge(path);
    if (ageMs === undefined || ageMs < STALE_LOCK_MS) continue;
    if (!(await lockInside(gitDir, path))) continue;
    try {
      await rm(path);
    } catch (error) {
      warn(
        `runner: couldn't remove the stale git lock ${path} (${seconds(ageMs)} old): ${errorText(error)}`,
      );
      continue;
    }
    warn(
      `runner: removed the stale git lock ${path} (${seconds(ageMs)} old), left by a git that died`,
    );
    removed.push({ path, ageMs });
  }
  return removed;
}

/**
 * Runs `step`, again after each of `delaysMs` while git refuses it for a lock another process
 * holds: 5 tries by default. It never deletes a lock, as one may be a live git's. The last refusal
 * throws a `GitLockError` naming the lock, its age and why it was left; `gitDir`, the agent's
 * worktree gitdir, tells it whether the lock is the agent's own.
 */
export async function retryOnLock<T>(
  step: () => Promise<T>,
  options: { gitDir?: string; delaysMs?: readonly number[] } = {},
): Promise<T> {
  const delays = options.delaysMs ?? LOCK_RETRY_DELAYS_MS;
  for (let attempt = 0; ; attempt++) {
    try {
      return await step();
    } catch (error) {
      const said = errorText(error);
      if (!LOCK_ERROR.test(said)) throw error;
      const delay = delays[attempt];
      if (delay === undefined) {
        throw new GitLockError(
          await lockFailure(said, attempt + 1, delays, options.gitDir),
          { cause: error },
        );
      }
      await sleep(delay);
    }
  }
}

async function lockFailure(
  said: string,
  tries: number,
  delays: readonly number[],
  gitDir: string | undefined,
): Promise<string> {
  const refused = `git refused ${tries} times over ${seconds(delays.reduce((a, b) => a + b, 0))}`;
  const named = LOCK_PATH.exec(said)?.[1];
  const end = `. git said: ${said}`;
  if (named === undefined) {
    return `${refused} for a lock it didn't name; Sky removes no lock at the commit${end}`;
  }
  if (!isAbsolute(named)) {
    return `${refused} for ${named}, a relative path Sky can't place; Sky left it${end}`;
  }
  const ageMs = await lockAge(named);
  if (ageMs === undefined) {
    return `${refused} for ${named}, which was gone by the last try: it disappeared between tries, and Sky removed nothing${end}`;
  }
  const which = `${refused} for ${named}, ${seconds(ageMs)} old`;
  if (gitDir === undefined) {
    return `${which}; Sky could not identify this agent's worktree gitdir, so it can't say whose lock this is, and left it${end}`;
  }
  if (!(await lockInside(gitDir, named))) {
    return `${which}; it is outside this agent's own worktree gitdir and may be another run's, so Sky left it${end}`;
  }
  const next =
    ageMs >= STALE_LOCK_MS
      ? "a follow-up's start removes it, once this run's processes have been ended"
      : `a follow-up's start removes it once it is ${seconds(STALE_LOCK_MS)} old`;
  return `${which}, in this agent's worktree gitdir; Sky removes no lock at the commit, as a process the agent started may still hold it, and ${next}${end}`;
}

/** The agent's worktree on `claude/<agentId>`, created from `from` (the clone's `origin/HEAD` by default) on first use; an existing one is returned as it stands, `adoptAgentBranch` dealing with one on another branch. */
export async function ensureWorktree(options: {
  repoDir: string;
  worktreesDir: string;
  agentId: AgentId;
  from?: string;
  /** Told of each stale lock the start removes, or failed to. */
  warn?: (line: string) => void;
}): Promise<string> {
  const branch = agentBranch(options.agentId);
  const path = join(options.worktreesDir, options.agentId);
  if (existsSync(path)) {
    // a run cut mid-git (a `runner_timeout`) leaves its lock behind: clear it before the run works, not at its commit
    const gitDir = await agentGitDir(path, options.agentId);
    if (gitDir) await clearStaleLocks(gitDir, options.warn);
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
  /** The waits between tries when git refuses for a lock; the default's for tests to shorten. */
  lockRetryDelaysMs?: readonly number[];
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
      ...(gitDir && { gitDir }),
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
