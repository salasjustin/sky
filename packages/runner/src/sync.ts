import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import { type AgentId, agentBranch } from "@sky/shared";
import { warnAndReport } from "./events.js";
import { anonGitEnabled, fetchOverGit, whyFailed } from "./gitfetch.js";
import {
  BRANCH_ENV,
  CONNECTOR_ENV,
  DEFAULT_GATEWAY_URL,
  FETCHED_BASES,
  GATEWAY_URL_ENV,
  GatewayError,
  gateway,
  movingCommitsConfig,
  parseOrigin,
  REMOTE_BRANCH_KEY,
  rebaseInProgress,
} from "./publish.js";
import { STARTS } from "./published.js";
import { editShallow, fetchCommit, shallowCommits } from "./repo.js";
import { RepoLockBusyError, withRepoLock } from "./repo-lock.js";
import { git, messageOf, STORED_OBJECTS_ENV } from "./store.js";
import { adoptAgentBranch, ensureWorktree } from "./worktree.js";

type Call = ReturnType<typeof gateway>;
type Git = ReturnType<typeof git>;

/** GitHub has no branch of that name. */
export class BranchNotFoundError extends Error {
  constructor(
    readonly branch: string,
    message: string,
  ) {
    super(message);
  }
}

/** A `fetch` argument that can't name a GitHub branch: a usage error, not a refusal. */
export class BranchNameError extends Error {}

/**
 * The branch is more commits ahead of anything here than a fetch takes. A walk run with `measure`
 * says how many commits it counted: `exact` when it reached the end, else the count where it stopped.
 */
export class TooFarError extends Error {
  constructor(
    message: string,
    readonly needed?: { count: number; exact: boolean },
  ) {
    super(message);
  }
}

/**
 * How many times `maxCommits` a `measure`d walk counts before it gives up and says "more than":
 * each commit counted is a connector call made only for the number.
 */
const MEASURE_FACTOR = 3;

/**
 * Commits a start branch's fetch took alone, their history left out, other than the merge base it
 * records under `FETCHED_BASES`: join points for a later fetch's walk. Kept out of publish's bases,
 * where two of them unconnected here would give the branch two merge bases.
 */
const FETCHED_JOINS = "refs/sky/joins/";

export const DEFAULT_MAX_COMMITS = 100;
/** Pages of the default branch's listing `fetchOverDefault` reads before calling a branch too far. */
const MAX_LISTING_PAGES = 10;

const segments = (branch: string) =>
  branch.split("/").map(encodeURIComponent).join("/");

const isNotFound = (error: unknown) =>
  error instanceof GatewayError && error.status === 404;

/**
 * GitHub's tip of `branch`; a branch GitHub doesn't have throws `BranchNotFoundError`. GitHub
 * answers 404 for a repo the connector can't see too, so a 404 counts as a missing branch only once
 * the repo itself answers.
 */
export async function remoteTip(call: Call, branch: string): Promise<string> {
  const ref = await call<{ object: { sha: string } }>(
    "GET",
    `/git/ref/heads/${segments(branch)}`,
  ).catch(async (error: unknown) => {
    if (!isNotFound(error)) throw error;
    await call("GET", "").catch((probe: unknown) => {
      if (!isNotFound(probe)) throw probe;
      throw new Error(
        `the connector in ${CONNECTOR_ENV} can't see the repo; check its connection id and the repos it grants (${messageOf(probe)})`,
      );
    });
    throw new BranchNotFoundError(
      branch,
      `${branch} doesn't exist on GitHub (${messageOf(error)})`,
    );
  });
  return ref.object.sha;
}

const present = (g: Git, sha: string) =>
  g(["cat-file", "-e", `${sha}^{commit}`]).then(
    () => true,
    () => false,
  );

const isAncestorIn = (g: Git, sha: string, of: string) =>
  g(["merge-base", "--is-ancestor", sha, of]).then(
    () => true,
    () => false,
  );

const resolved = (g: Git, ref: string) =>
  g(["rev-parse", "--verify", "--quiet", `${ref}^{commit}`]).catch(() => "");

/** Commits are immutable, so one lookup serves the walk and `fetchCommit` after it. */
export function cachingCommits(call: Call): Call {
  const commits = new Map<string, Promise<unknown>>();
  const cached = <T>(
    method: string,
    path: string,
    body?: unknown,
  ): Promise<T> => {
    if (method !== "GET" || !path.startsWith("/git/commits/"))
      return call<T>(method, path, body);
    let held = commits.get(path);
    if (!held) {
      held = call<T>(method, path);
      // a failed lookup is asked again, not remembered
      held.catch(() => commits.delete(path));
      commits.set(path, held);
    }
    return held as Promise<T>;
  };
  // keeps the gateway's methods (`stream`, `where`, ...), so a caller that streams or names a path still can
  return Object.assign(cached, call);
}

/** `call`, rejecting each read with `signal`'s reason, unsent, once `signal` is aborted. */
function stoppingOn(call: Call, signal: AbortSignal): Call {
  const checked = async <T>(
    method: string,
    path: string,
    body?: unknown,
  ): Promise<T> => {
    signal.throwIfAborted();
    return call<T>(method, path, body);
  };
  return Object.assign(checked, call, {
    bytes: async (path: string) => {
      signal.throwIfAborted();
      return call.bytes(path);
    },
    stream: async (path: string) => {
      signal.throwIfAborted();
      return call.stream(path);
    },
  });
}

/**
 * Brings GitHub's `branch` into `repoDir` through the gateway and points
 * `refs/remotes/origin/<branch>` at it. Walks from the tip over every parent until it reaches
 * commits already here, and fetches what it walked oldest-first, so each commit's parents exist
 * when it is written and the history stays connected rather than shallow. A commit `shallow` lists
 * (a base a publish fetched alone, say) counts as here only where it is an ancestor of a sha in
 * `connected`, the history the caller needs to stay joined to; elsewhere it is walked through, and
 * leaves `shallow` once its parents are written. With `joinTo` the same goes for a present commit
 * whose own history ends at such a commit. A sha in `stopAt` is fetched but its parents are
 * not walked, and one the walk ends at is returned in `anchors`; `tipOnly` fetches the tip alone,
 * shallow. More than `maxCommits` to walk throws `TooFarError` before anything is written. Every
 * write converges, so another agent's run fetching the same branch at once does no harm.
 */
export async function fetchBranch(options: {
  repoDir: string;
  call: Call;
  branch: string;
  /** GitHub's tip, when the caller has already looked it up. */
  tip?: string;
  stopAt?: string[];
  connected?: string[];
  maxCommits?: number;
  tipOnly?: boolean;
  /**
   * The default branch's tips, for a run's own branch: the fetch then leaves the tip's history
   * joined to one of them or to a commit a fetch recorded (`FETCHED_BASES`, `FETCHED_JOINS`), or
   * ended at a commit of `stopAt`, or throws. A present commit whose history ends at a `shallow`
   * commit that none of those reach is walked through, as a missing one is, and `connected` is
   * ignored: a worktree's own head can hold the cut-off history that is being mended.
   */
  joinTo?: string[];
  /**
   * Walks through every `shallow` commit under a present one that no present commit of `stopAt`
   * covers, as a missing one is, so the history reaches `stopAt` however it was cut. Ignored with
   * `joinTo`.
   */
  walkCuts?: boolean;
  /** Leaves `origin/<branch>` where it is: for a `tip` that is the worktree's own, not GitHub's. */
  keepRef?: boolean;
  /** Walks and returns what it would fetch, writing nothing. */
  dryRun?: boolean;
  /** Past `maxCommits`, keeps counting (to a ceiling) so the `TooFarError` says how many it takes. */
  measure?: boolean;
}): Promise<{
  branch: string;
  sha: string;
  previous: string | null;
  /** Each commit the walk met that wasn't here, with its parents; none for one in `stopAt`. */
  walked: Map<string, string[]>;
  /** Each commit of `stopAt` the walk or a cut-off root ended at, its history left out. */
  anchors: string[];
}> {
  const { repoDir, branch } = options;
  const g = git(repoDir);
  const call = cachingCommits(options.call);
  const sha = options.tip ?? (await remoteTip(call, branch));
  const maxCommits = options.maxCommits ?? DEFAULT_MAX_COMMITS;
  const stopAt = new Set(options.stopAt ?? []);
  const shallow = await shallowCommits(g);
  const joinPoints = options.joinTo
    ? [...options.joinTo, ...(await recordedBases(g))]
    : undefined;
  const connected = joinPoints ?? options.connected ?? [];
  const here = async (commit: string) => {
    if (!(await present(g, commit))) return false;
    if (!shallow.has(commit)) return true;
    for (const joined of connected) {
      if (await isAncestorIn(g, commit, joined)) return true;
    }
    return false;
  };
  // where a walk or a cut-off root ends at a commit of `stopAt`, which a caller fetched alone on purpose
  const anchors = new Set<string>();
  /**
   * The `shallow` commits under `commit` that no join point (with `walkCuts`, no stop commit)
   * reaches: where its history is cut off.
   */
  const cutOffUnder = async (commit: string) => {
    let listed: string;
    if (joinPoints) {
      listed = await g([
        "rev-list",
        commit,
        ...(joinPoints.length > 0 ? ["--not", ...joinPoints] : []),
      ]);
    } else if (options.walkCuts) {
      listed = await g(["rev-list", commit]);
      // `--not` takes only commits that exist, so the stop commits here come from the listing itself
      const covering = listed.split("\n").filter((c) => stopAt.has(c));
      if (covering.length > 0) {
        listed = await g(["rev-list", commit, "--not", ...covering]);
      }
    } else {
      return [];
    }
    const roots: string[] = [];
    for (const root of listed.split("\n")) {
      if (!shallow.has(root)) continue;
      if (stopAt.has(root)) anchors.add(root);
      else roots.push(root);
    }
    return roots;
  };

  const parentsOf = new Map<string, string[]>();
  const looked = new Set<string>();
  // set once the walk goes under a cut-off root, so the cap counts the mending too
  let belowCut = false;
  let bodies = 0;
  const ceiling = options.measure ? maxCommits * MEASURE_FACTOR : maxCommits;
  const tooFar = (needed?: { count: number; exact: boolean }) =>
    new TooFarError(
      belowCut
        ? `${branch}'s history here is cut off, and joining it to the default branch or a commit this clone recorded takes more than ${maxCommits} commits`
        : `${branch} on GitHub is more than ${maxCommits} commits past anything this clone has`,
      needed,
    );
  const queue = [sha];
  while (queue.length > 0) {
    const next = queue.shift() as string;
    if (parentsOf.has(next)) continue;
    if (await here(next)) {
      // its own history may be cut off further down, where only a commit's parents are missing
      if (!looked.has(next)) {
        looked.add(next);
        const roots = await cutOffUnder(next);
        if (roots.length > 0) belowCut = true;
        queue.push(...roots);
      }
      continue;
    }
    if (options.tipOnly || stopAt.has(next)) {
      parentsOf.set(next, []);
      if (stopAt.has(next)) anchors.add(next);
      continue;
    }
    if (bodies >= ceiling) {
      throw tooFar(
        options.measure ? { count: bodies, exact: false } : undefined,
      );
    }
    bodies++;
    const { parents } = await call<{ parents: { sha: string }[] }>(
      "GET",
      `/git/commits/${next}`,
    );
    parentsOf.set(
      next,
      parents.map((p) => p.sha),
    );
    queue.push(...parents.map((p) => p.sha));
  }
  // only a `measure`d walk gets past the cap
  if (bodies > maxCommits) throw tooFar({ count: bodies, exact: true });
  if (options.dryRun) {
    const previous =
      (await resolved(g, `refs/remotes/origin/${branch}`)) || null;
    return { branch, sha, previous, walked: parentsOf, anchors: [...anchors] };
  }
  for (const commit of oldestFirst([...parentsOf.keys()], parentsOf)) {
    // a shallow commit walked through is already written; only its parents were missing
    if (!(await present(g, commit))) await fetchCommit(g, call, commit);
  }
  const joined = [...parentsOf]
    .filter(([commit, parents]) => parents.length > 0 && shallow.has(commit))
    .map(([commit]) => commit);
  if (joined.length > 0) {
    await editShallow(g, (held) => {
      for (const commit of joined) held.delete(commit);
      return held;
    });
  }

  if (joinPoints && joinPoints.length > 0 && anchors.size === 0) {
    if (!(await mergeBaseOf(g, [sha, ...joinPoints]))) {
      throw new Error(
        `${branch} (${short(sha)}) shares no commit with the default branch or any base this clone has fetched, even with its history fetched down to its first commit, so there is no base to publish it onto`,
      );
    }
  }

  const ref = `refs/remotes/origin/${branch}`;
  const previous = (await resolved(g, ref)) || null;
  if (!options.keepRef) await moveRef(g, ref, sha, previous);
  return { branch, sha, previous, walked: parentsOf, anchors: [...anchors] };
}

/** Every commit a fetch or publish recorded under `FETCHED_BASES` or `FETCHED_JOINS`. */
async function recordedBases(g: Git): Promise<string[]> {
  const listed = await g([
    "for-each-ref",
    "--format=%(objectname)",
    FETCHED_BASES,
    FETCHED_JOINS,
  ]);
  return listed.split("\n").filter(Boolean);
}

/**
 * A commit the history of `commits[0]` shares with that of any other of `commits`, or "" when it
 * shares none. Only git's "no common ancestor" answer (exit status 1) is "", so a broken ref or a
 * missing object throws git's own message rather than reading as no base.
 */
async function mergeBaseOf(g: Git, commits: string[]): Promise<string> {
  try {
    return await g(["merge-base", ...commits]);
  } catch (error) {
    if ((error as { code?: number }).code === 1) return "";
    throw error;
  }
}

/** The walked commits, each after every walked parent of it. */
function oldestFirst(
  starts: string[],
  parentsOf: Map<string, string[]>,
): string[] {
  const order: string[] = [];
  const done = new Set<string>();
  // iterative post-order: a long history would overflow a recursive one
  const stack: [string, boolean][] = starts.map((sha) => [sha, false]);
  while (stack.length > 0) {
    const [sha, expanded] = stack.pop() as [string, boolean];
    if (!parentsOf.has(sha) || done.has(sha)) continue;
    if (expanded) {
      done.add(sha);
      order.push(sha);
      continue;
    }
    stack.push([sha, true]);
    for (const parent of parentsOf.get(sha) ?? []) stack.push([parent, false]);
  }
  return order;
}

/**
 * Points `ref` at `sha` unless another run moved it past `sha` meanwhile: the update names the
 * value it replaces, so two runs racing leave the newer tip, not whichever wrote last.
 */
async function moveRef(
  g: Git,
  ref: string,
  sha: string,
  expected: string | null,
): Promise<void> {
  let old = expected;
  for (let attempt = 0; attempt < 3; attempt++) {
    if (old === sha) return;
    const moved = await g(["update-ref", ref, sha, old ?? ""]).then(
      () => true,
      () => false,
    );
    if (moved) return;
    old = (await resolved(g, ref)) || null;
    if (
      old &&
      (await g(["merge-base", "--is-ancestor", sha, old]).then(
        () => true,
        () => false,
      ))
    )
      return;
  }
  await g(["update-ref", ref, sha]);
}

export type DefaultSync = {
  default: string;
  previous: string | null;
  sha: string;
  moved: boolean;
  tooFar: boolean;
};

/**
 * Nothing is to be brought in, but the worktree's own history may have been cut off by an earlier
 * fetch: walks from `head` through any such cut, leaving the clone's refs alone. Returns a note
 * saying why when that fails, rather than throwing: a sync with nothing to bring in still succeeds.
 */
async function mendHistory(options: {
  repoDir: string;
  call: Call;
  branch: string;
  head: string;
  joinTo: string[];
}): Promise<string | undefined> {
  try {
    await fetchBranch({
      repoDir: options.repoDir,
      call: options.call,
      branch: options.branch,
      tip: options.head,
      joinTo: options.joinTo,
      keepRef: true,
    });
    return undefined;
  } catch (error) {
    return `The history under your worktree's head (${short(options.head)}) couldn't be joined to the default branch here: ${messageOf(error)}. Your worktree was not touched.`;
  }
}

/** The clone's tip of the default branch `name`, as the list `fetchBranch`'s `joinTo` takes. */
async function defaultTips(g: Git, name: string): Promise<string[]> {
  const tip = await resolved(g, `refs/remotes/origin/${name}`);
  return tip ? [tip] : [];
}

/** The clone's default branch: where `origin/HEAD` points. */
async function defaultBranchOf(g: Git): Promise<string> {
  return (await g(["symbolic-ref", "refs/remotes/origin/HEAD"])).replace(
    /^refs\/remotes\/origin\//,
    "",
  );
}

/**
 * Moves `origin/<default>` to GitHub's tip, connected to where it was: every worktree's
 * `merge-base origin/HEAD HEAD`, and publish's merge base, need the new tip to reach what the
 * worktrees branched from. A tip too far ahead to connect leaves it where it was.
 */
export async function syncDefaultBranch(options: {
  repoDir: string;
  call: Call;
}): Promise<DefaultSync> {
  const g = git(options.repoDir);
  const name = await defaultBranchOf(g);
  const previous = (await resolved(g, `refs/remotes/origin/${name}`)) || null;
  const sha = await remoteTip(options.call, name);
  const result = { default: name, previous, sha, moved: false, tooFar: false };
  if (sha === previous) return result;
  try {
    await fetchBranch({
      ...options,
      branch: name,
      tip: sha,
      connected: previous ? [previous] : [],
    });
  } catch (error) {
    if (error instanceof TooFarError) return { ...result, tooFar: true };
    throw error;
  }
  await g(["update-ref", `${FETCHED_BASES}${sha}`, sha]);
  return { ...result, moved: true };
}

/**
 * `syncDefaultBranch` over git without a credential: no REST calls, and `origin/<default>`
 * moves to GitHub's tip with the history between.
 */
export async function syncDefaultOverGit(options: {
  repoDir: string;
}): Promise<DefaultSync> {
  const g = git(options.repoDir);
  const name = await defaultBranchOf(g);
  const previous = (await resolved(g, `refs/remotes/origin/${name}`)) || null;
  const sha = await fetchOverGit({ repoDir: options.repoDir, branch: name });
  const result = { default: name, previous, sha, moved: false, tooFar: false };
  if (sha === previous) return result;
  await g(["update-ref", `${FETCHED_BASES}${sha}`, sha]);
  return { ...result, moved: true };
}

/** GitHub's answer to a fetch of a branch it doesn't have. */
const NO_REMOTE_REF = /couldn't find remote ref/;

/**
 * `fetchStartBranch` over git without a credential: fetches the branch with its history and
 * records its merge base with the default branch under `FETCHED_BASES`. Returns the branch's tip.
 */
async function fetchStartBranchOverGit(options: {
  repoDir: string;
  startBranch: string;
  defaultBranch: string;
}): Promise<string> {
  const { startBranch, defaultBranch } = options;
  const g = git(options.repoDir);
  const tip = await fetchOverGit({
    repoDir: options.repoDir,
    branch: startBranch,
  }).catch((error: unknown) => {
    if (NO_REMOTE_REF.test(messageOf(error))) {
      throw new BranchNotFoundError(
        startBranch,
        `the start branch ${startBranch} doesn't exist on GitHub (${messageOf(error)})`,
      );
    }
    throw error;
  });
  const onDefault = await resolved(g, `refs/remotes/origin/${defaultBranch}`);
  const mergeBase = onDefault ? await mergeBaseOf(g, [onDefault, tip]) : "";
  if (onDefault && !mergeBase) {
    // a fetch into a shallow clone stops where the clone does; the connector's walk goes on
    throw new Error(
      `${startBranch} came over git with no commit shared with ${defaultBranch} here`,
    );
  }
  if (mergeBase) {
    await g(["update-ref", `${FETCHED_BASES}${mergeBase}`, mergeBase]);
  }
  return tip;
}

const run = promisify(execFile);

/**
 * git in a worktree, as the repo is configured: `store.ts`'s helper pins the sky-agent identity,
 * which would take the place of the user's own on a rebase.
 */
async function inTree(cwd: string, ...args: string[]): Promise<string> {
  const { stdout } = await run("git", args, {
    cwd,
    env: { ...process.env, ...STORED_OBJECTS_ENV },
    maxBuffer: 64 * 1024 * 1024,
  });
  return stdout.trim();
}

/**
 * Text from the repository or git for a note: whoever can push to the branch writes it, and notes
 * reach the system prompt, so it goes in as one quoted, capped line, which the notes' heading marks
 * as data.
 */
const quoted = (text: string, max = 120) => {
  const line = text.replace(/\s+/g, " ").trim();
  return JSON.stringify(
    line.length > max ? `${line.slice(0, max - 1)}…` : line,
  );
};

/** A failed git command's own words, not execFile's "Command failed: …" wrapper, quoted. */
const gitSaid = (error: unknown) =>
  quoted(
    (error as { stderr?: string }).stderr?.trim() || messageOf(error),
    300,
  );

const short = (sha: string | null) => (sha ?? "").slice(0, 7);
const commits = (n: number) => `${n} commit${n === 1 ? "" : "s"}`;

/** Paths a stopped rebase or cherry-pick left unmerged. */
async function unmerged(cwd: string): Promise<string[]> {
  // one entry per stage of each unmerged path: "<mode> <sha> <stage>\t<path>", NUL-ended, so a
  // path comes as it is rather than in git's C quoting
  const out = await inTree(cwd, "ls-files", "-z", "--unmerged").catch(() => "");
  return [
    ...new Set(
      out
        .split("\0")
        .filter(Boolean)
        .map((entry) => entry.slice(entry.indexOf("\t") + 1)),
    ),
  ];
}

/** Paths from the repository for a note: each `quoted`, and at most `max` of them named. */
const pathList = (paths: string[], max = 10) => {
  const named = paths.slice(0, max).map((path) => quoted(path));
  const more = paths.length - named.length;
  return `${named.join(", ")}${more > 0 ? ` and ${more} more` : ""}`;
};

/**
 * An operation git stopped mid-way in `cwd`, as what to tell the agent to do about it; undefined
 * when there is none. Each detaches HEAD or holds state a sync would land in the middle of.
 */
async function inProgress(cwd: string): Promise<string | undefined> {
  const rebasing = await rebaseInProgress(cwd);
  if (rebasing !== undefined) {
    return `a rebase${rebasing ? ` of ${rebasing}` : ""} is in progress in this worktree; run \`git rebase --abort\` (or finish it)`;
  }
  const stops: [string, string, string][] = [
    ["rebase-apply/applying", "`git am`", "git am --abort"],
    ["MERGE_HEAD", "a merge", "git merge --abort"],
    ["CHERRY_PICK_HEAD", "a cherry-pick", "git cherry-pick --abort"],
    ["REVERT_HEAD", "a revert", "git revert --abort"],
    // a cherry-pick or revert series between commits: neither *_HEAD is left
    [
      "sequencer",
      "a cherry-pick or revert",
      "git cherry-pick --abort` or `git revert --abort",
    ],
    ["BISECT_LOG", "a bisect", "git bisect reset"],
  ];
  for (const [file, what, undo] of stops) {
    const path = await inTree(
      cwd,
      "rev-parse",
      "--path-format=absolute",
      "--git-path",
      file,
    );
    if (existsSync(path)) {
      return `${what} is in progress in this worktree; run \`${undo}\` (or finish it)`;
    }
  }
  return undefined;
}

/** Whether a stopped `op` is in progress in `cwd`, so there is something to abort. */
async function stopped(cwd: string, op: "rebase" | "cherry-pick") {
  if (op === "rebase") return (await rebaseInProgress(cwd)) !== undefined;
  // CHERRY_PICK_HEAD marks the commit it stopped on; `sequencer` the rest of a series
  const sequencer = await inTree(
    cwd,
    "rev-parse",
    "--path-format=absolute",
    "--git-path",
    "sequencer",
  );
  return (
    existsSync(sequencer) ||
    (await inTree(
      cwd,
      "rev-parse",
      "--verify",
      "--quiet",
      "CHERRY_PICK_HEAD",
    ).then(
      () => true,
      () => false,
    ))
  );
}

/**
 * Aborts the rebase or cherry-pick a failed command left stopped in `cwd`. "" when nothing was
 * left or the abort worked, else the end of a note saying the worktree is left mid-way.
 */
async function abortStopped(
  cwd: string,
  op: "rebase" | "cherry-pick",
): Promise<string> {
  if (!(await stopped(cwd, op))) return "";
  const state =
    op === "rebase"
      ? "mid-rebase with HEAD detached, and commits made now land on no branch"
      : "mid-cherry-pick, with some of them applied";
  return inTree(cwd, op, "--abort").then(
    () => "",
    (abort: unknown) =>
      `, and \`git ${op} --abort\` failed too (${gitSaid(abort)}), so the worktree is left ${state}; run \`git ${op} --abort\` before anything else.`,
  );
}

/** Whether the worktree has changes to tracked files; untracked files block nothing by themselves. */
const isDirty = async (cwd: string) =>
  (await inTree(cwd, "status", "--porcelain", "--untracked-files=no")) !== "";

/**
 * Rebases an existing worktree's branch onto `origin/<name>` when it is behind, unless the branch
 * is published (rewriting it would break the pull request built from it), may be (`published`
 * undefined: GitHub couldn't be asked), or has uncommitted changes; a rebase that fails is aborted
 * and the worktree left as it was, or, when the abort fails too, left mid-rebase. Says what it did.
 */
async function rebaseOntoDefault(
  cwd: string,
  name: string,
  published: boolean | undefined,
): Promise<string[]> {
  const target = `refs/remotes/origin/${name}`;
  const behind = Number(
    await inTree(cwd, "rev-list", "--count", `HEAD..${target}`),
  );
  if (behind === 0) return [];
  const behindBy = `Your worktree is ${commits(behind)} behind \`origin/${name}\``;
  if (published !== false) {
    const why = published
      ? "its branch is already published to GitHub"
      : "the runner couldn't tell whether its branch is published to GitHub";
    return [
      `${behindBy}; it wasn't rebased because ${why}, and rewriting published commits would rewrite its pull request.`,
    ];
  }
  if (await isDirty(cwd)) {
    return [
      `${behindBy}; uncommitted changes blocked rebasing it onto that, so it was left as it was.`,
    ];
  }
  try {
    await inTree(
      cwd,
      ...(await movingCommitsConfig(cwd)),
      "rebase",
      "--quiet",
      target,
    );
  } catch (error) {
    const conflicted = await unmerged(cwd);
    const stuck = await abortStopped(cwd, "rebase");
    return [
      conflicted.length > 0
        ? `${behindBy}; rebasing onto it conflicted (in ${pathList(conflicted)})${stuck || ", so the rebase was aborted and the worktree left as it was."}`
        : `${behindBy}; rebasing onto it failed (${gitSaid(error)})${stuck || ", so the worktree was left as it was."}`,
    ];
  }
  const tip = await inTree(cwd, "rev-parse", target);
  return [
    `Your worktree was rebased onto \`origin/${name}\`, which GitHub had moved ${commits(behind)} ahead to ${short(tip)}; your commits now have new shas.`,
  ];
}

type ApiCommit = {
  tree: { sha: string };
  parents: { sha: string }[];
  message: string;
};

const isAncestor = (cwd: string, sha: string, of: string) =>
  inTree(cwd, "merge-base", "--is-ancestor", sha, of).then(
    () => true,
    () => false,
  );

/**
 * The subject git's `%s` gives a commit `message`: its first paragraph past any blank lines, each
 * line's trailing spaces and tabs dropped, the lines joined by single spaces.
 */
function gitSubject(message: string): string {
  const paragraph: string[] = [];
  for (const raw of message.split("\n")) {
    const line = raw.replace(/[\t\r ]+$/, "");
    if (line) paragraph.push(line);
    else if (paragraph.length > 0) break;
  }
  return paragraph.join(" ");
}

/**
 * Where GitHub's `tip` of the agent's branch sits against the worktree's HEAD: walks the tip's first
 * parents to the first commit that matches the worktree, by sha (HEAD, or an ancestor of it) or by
 * tree and subject together (HEAD's, or a commit's on its first-parent line since the default
 * branch), since `publish` recreates commits on GitHub under new shas with their trees and
 * messages. By tree alone, a revert pushed there would be taken for the commit before the one it
 * reverts, and the copy of a commit for an empty commit made on it here. `outside` is what the walk
 * passed, newest first, with its commit bodies; `match` is GitHub's commit they sit on and `local`
 * the commit it matches here, absent when the walk found none.
 */
async function locateOnGitHub(options: {
  cwd: string;
  call: Call;
  tip: string;
  defaultBranch: string;
}): Promise<{
  head: string;
  outside: { sha: string; commit: ApiCommit }[];
  match: { sha: string; local: string } | undefined;
}> {
  const { cwd, call, tip } = options;
  const head = await inTree(cwd, "rev-parse", "HEAD");
  if (tip === head)
    return { head, outside: [], match: { sha: tip, local: tip } };

  const base = await inTree(
    cwd,
    "merge-base",
    `refs/remotes/origin/${options.defaultBranch}`,
    "HEAD",
  ).catch(() => "");
  const format = "--format=%H %T %s";
  const line = await inTree(
    cwd,
    "log",
    "--first-parent",
    format,
    "HEAD",
    ...(base ? [`^${base}`] : []),
  );
  // HEAD's own, which the line above lacks when HEAD is the base
  const own = await inTree(cwd, "log", "-1", format, "HEAD");
  // newest first, so each tree and subject keeps its newest commit
  const byTreeAndSubject = new Map<string, string>();
  for (const entry of [...line.split("\n"), own].filter(Boolean)) {
    const [sha = "", tree = "", ...subject] = entry.split(" ");
    const key = `${tree} ${subject.join(" ")}`;
    if (!byTreeAndSubject.has(key)) byTreeAndSubject.set(key, sha);
  }

  const outside: { sha: string; commit: ApiCommit }[] = [];
  let match: { sha: string; local: string } | undefined;
  let at: string | undefined = tip;
  while (at && outside.length <= DEFAULT_MAX_COMMITS) {
    if (at === head || (await isAncestor(cwd, at, "HEAD"))) {
      match = { sha: at, local: at };
      break;
    }
    const commit: ApiCommit = await call<ApiCommit>(
      "GET",
      `/git/commits/${at}`,
    );
    const local = byTreeAndSubject.get(
      `${commit.tree.sha} ${gitSubject(commit.message)}`,
    );
    if (local) {
      match = { sha: at, local };
      break;
    }
    outside.push({ sha: at, commit });
    at = commit.parents[0]?.sha;
  }
  return { head, outside, match };
}

/**
 * Brings commits pushed to the agent's GitHub `branch` from outside the sandbox into its existing
 * worktree, when that can't lose anything: the worktree is clean, everything in it is published,
 * and the outside commits sit on top, merges among them only where they fast-forward. GitHub's
 * history is classified by `locateOnGitHub` before any body is fetched. Anything else is left as
 * it is, with a note. `published` is whether GitHub has the branch at all.
 */
export async function syncAgentBranch(options: {
  repoDir: string;
  cwd: string;
  call: Call;
  branch: string;
  defaultBranch: string;
}): Promise<{ published: boolean; notes: string[] }> {
  const { cwd, call, branch } = options;
  const tip = await remoteTip(call, branch).catch((error: unknown) => {
    if (error instanceof BranchNotFoundError) return null;
    throw error;
  });
  if (tip === null) return { published: false, notes: [] };
  const { head, outside, match } = await locateOnGitHub({ ...options, tip });
  const joinTo = await defaultTips(git(options.repoDir), options.defaultBranch);
  if (match && outside.length === 0) {
    const unmended = await mendHistory({
      repoDir: options.repoDir,
      call,
      branch,
      head,
      joinTo,
    });
    return { published: true, notes: unmended ? [unmended] : [] };
  }

  const pushed = `${commits(outside.length)} pushed from outside this sandbox`;
  const untouched = (detail: string) => ({
    published: true,
    notes: [
      `\`${branch}\` on GitHub is at ${short(tip)}, ${detail}; your worktree (at ${short(head)}) was not touched. \`publish\` will refuse to overwrite commits the branch never had.`,
    ],
  });
  if (!match) {
    return untouched(
      `and none of the ${commits(outside.length)} seen walking back from it matches this worktree`,
    );
  }
  if (match.local !== head) {
    return untouched(
      `with ${pushed}, and your branch has commits that aren't on GitHub, so the histories diverged`,
    );
  }
  if (await isDirty(cwd)) {
    return untouched(
      `with ${pushed}, but your worktree has uncommitted changes`,
    );
  }
  // on HEAD's own sha they fast-forward, merges and all
  if (
    match.sha !== head &&
    outside.some(({ commit }) => commit.parents.length > 1)
  ) {
    return untouched(
      `with ${pushed}, including a merge: GitHub's copies of your commits have other shas than yours, so they can only be brought in by cherry-pick, which can't replay a merge`,
    );
  }

  await fetchBranch({
    repoDir: options.repoDir,
    call,
    branch,
    tip,
    // no stop at the match: when it is GitHub's copy of a local commit, its own parents come too, or
    // it would be a shallow root that no history here joins
    joinTo,
  });
  const oldest = outside.map(({ sha }) => sha).reverse();
  try {
    if (match.sha === head) {
      await inTree(
        cwd,
        ...(await movingCommitsConfig(cwd)),
        "merge",
        "--ff-only",
        "--quiet",
        tip,
      );
    } else {
      // HEAD's tree is the one they were made on, so they apply as they are; each keeps its author
      await inTree(
        cwd,
        ...(await movingCommitsConfig(cwd)),
        "cherry-pick",
        "--allow-empty",
        ...oldest,
      );
    }
  } catch (error) {
    const failed = `with ${pushed}, but bringing them in failed (${gitSaid(error)})`;
    const stuck =
      match.sha === head ? "" : await abortStopped(cwd, "cherry-pick");
    if (stuck) {
      return {
        published: true,
        notes: [
          `\`${branch}\` on GitHub is at ${short(tip)}, ${failed}${stuck}`,
        ],
      };
    }
    return untouched(failed);
  }
  const list = outside
    .map(
      ({ sha, commit }) =>
        `${short(sha)} ${quoted(commit.message.split("\n")[0] ?? "")}`,
    )
    .reverse()
    .join("; ");
  return {
    published: true,
    notes: [
      `${pushed.replace(" pushed", ` pushed to \`${branch}\``)} ${outside.length === 1 ? "was" : "were"} brought into your worktree: ${list}.`,
    ],
  };
}

/**
 * `runner.mjs sync`'s half for the agent's own GitHub `branch`: brings the worktree, on
 * `localBranch`, onto GitHub's head of it, with GitHub's shas, when that can't lose anything.
 * Commits pushed from outside are fast-forwarded in when the worktree has no unpublished commits,
 * and the unpublished ones are rebased onto them when it has some. When there are commits from
 * outside and `localBranch` continues no GitHub branch yet, it is recorded as continuing `branch`,
 * so `publish` only fast-forwards it from then on. It is refused, with the worktree, the local
 * branch, that record and git's ORIG_HEAD left as they were, for a GitHub history that matches
 * nothing here, a worktree with uncommitted changes, unpublished commits that include a merge, a
 * branch too far ahead to fetch, a fast-forward or reset git refuses, or a rebase that conflicts
 * or fails; a rebase whose abort fails too is left mid-way, as the note says, record kept. Unlike
 * `syncAgentBranch`, which leaves the worktree's own shas and cherry-picks, the published commits
 * here are replaced by GitHub's, so `git log` and GitHub agree. `lines` is what to tell the agent;
 * `ok` is false when the worktree was left as it was for a reason it should act on, and `moved`
 * true when the worktree was moved. A branch GitHub doesn't have is left alone.
 */
export async function syncOwnBranch(options: {
  repoDir: string;
  cwd: string;
  call: Call;
  branch: string;
  localBranch: string;
  defaultBranch: string;
}): Promise<{ ok: boolean; lines: string[]; moved?: boolean }> {
  const { cwd, branch } = options;
  const call = cachingCommits(options.call);
  const tip = await remoteTip(call, branch).catch((error: unknown) => {
    if (error instanceof BranchNotFoundError) return null;
    throw error;
  });
  if (tip === null) {
    return {
      ok: true,
      lines: [
        `${branch} isn't on GitHub yet, so there is nothing to bring in; your worktree was not touched.`,
      ],
    };
  }
  const { head, outside, match } = await locateOnGitHub({
    cwd,
    call,
    tip,
    defaultBranch: options.defaultBranch,
  });
  const at = `${branch} on GitHub is at ${short(tip)}`;
  const refuse = (why: string) => ({
    ok: false,
    lines: [
      `${at}; ${why}. Your worktree (at ${short(head)}) was not changed.`,
    ],
  });
  if (!match) {
    return refuse(
      `none of the ${commits(outside.length)} seen walking back from it matches this worktree, so sync can't tell what is new`,
    );
  }
  const joinTo = await defaultTips(git(options.repoDir), options.defaultBranch);
  // GitHub's head is HEAD or under it, and nothing is on top of it from outside
  if (outside.length === 0 && match.sha === match.local) {
    const unmended = await mendHistory({
      repoDir: options.repoDir,
      call,
      branch,
      head,
      joinTo,
    });
    const ahead = Number(
      await inTree(cwd, "rev-list", "--count", `${tip}..HEAD`),
    );
    return {
      ok: true,
      lines: [
        `${at}, and your worktree already has it${ahead > 0 ? ` with ${commits(ahead)} on top not yet published` : ""}; nothing to bring in.`,
        ...(unmended ? [unmended] : []),
      ],
    };
  }
  if (await isDirty(cwd)) {
    return refuse(
      "your worktree has uncommitted changes, so nothing was brought in; commit or stash them and sync again",
    );
  }
  const subjectOf = (sha: string) =>
    inTree(cwd, "log", "-1", "--format=%s", sha);
  // a rebase drops a merge and replays what it merged one by one, as the branch's own commits. Any
  // merge among the unpublished commits has one on their first-parent line that brought it in
  const merges =
    match.local === head
      ? ""
      : await inTree(
          cwd,
          "rev-list",
          "--first-parent",
          "--merges",
          "--reverse",
          `${match.local}..HEAD`,
        );
  const [merge] = merges.split("\n").filter(Boolean);
  if (merge) {
    const after = Number(
      await inTree(cwd, "rev-list", "--count", `${merge}..HEAD`),
    );
    const redo =
      after > 0
        ? `, which drops the ${commits(after)} after it too; sync, merge again, and put ${after === 1 ? "it" : "them"} back with \`git cherry-pick ${short(merge)}..${short(head)}\``
        : "; sync, then merge again";
    return refuse(
      `your unpublished commits include a merge, ${short(merge)} ${quoted(await subjectOf(merge))}, and rebasing them onto GitHub's commits would flatten it into the commits it merged, so nothing was brought in. Undo the merge with \`git reset --keep ${short(merge)}^\`${redo}`,
    );
  }
  try {
    await fetchBranch({
      repoDir: options.repoDir,
      call,
      branch,
      tip,
      joinTo,
    });
  } catch (error) {
    if (error instanceof TooFarError) return refuse(messageOf(error));
    throw error;
  }
  const key = `branch.${options.localBranch}.${REMOTE_BRANCH_KEY}`;
  let marked = false;
  if (outside.length > 0) {
    // the branch now holds commits someone else pushed: like a branch the agent continues, `publish`
    // only fast-forwards it, so it never rebases them onto the base and force-updates them away. Set
    // before the worktree moves, so a failure here leaves the worktree as it was
    if (!(await inTree(cwd, "config", "--get", key).catch(() => ""))) {
      await inTree(cwd, "config", key, branch);
      marked = true;
    }
  }
  // a refusal below unsets what this sync set, and puts back the ORIG_HEAD that a failed
  // `merge --ff-only` or an aborted rebase leaves at HEAD
  const unmark = async () => {
    if (marked) await inTree(cwd, "config", "--unset", key).catch(() => {});
  };
  const origHead = await inTree(
    cwd,
    "rev-parse",
    "--verify",
    "--quiet",
    "ORIG_HEAD",
  ).catch(() => "");
  const restoreOrigHead = () =>
    inTree(
      cwd,
      // update-ref runs the repo's reference-transaction hook
      "-c",
      "core.hooksPath=/dev/null",
      "update-ref",
      ...(origHead ? ["ORIG_HEAD", origHead] : ["-d", "ORIG_HEAD"]),
    ).catch(() => "");

  // the commits here after the one that matches GitHub's: never published
  const unpublished =
    match.local === head
      ? []
      : (await inTree(cwd, "rev-list", "--reverse", `${match.local}..HEAD`))
          .split("\n")
          .filter(Boolean);
  if (unpublished.length === 0) {
    try {
      const hooksOff = await movingCommitsConfig(cwd);
      if (await isAncestor(cwd, head, tip)) {
        await inTree(cwd, ...hooksOff, "merge", "--ff-only", "--quiet", tip);
      } else {
        // HEAD has the tree of the GitHub commit it matches, so this keeps its work and adds only
        // what was pushed on top
        await inTree(cwd, ...hooksOff, "reset", "--keep", "--quiet", tip);
      }
    } catch (error) {
      await unmark();
      await restoreOrigHead();
      return refuse(`bringing it in failed (${gitSaid(error)})`);
    }
  } else {
    try {
      await inTree(
        cwd,
        ...(await movingCommitsConfig(cwd)),
        "rebase",
        "--quiet",
        "--onto",
        tip,
        match.local,
      );
    } catch (error) {
      const conflicted = await unmerged(cwd);
      const stuck = await abortStopped(cwd, "rebase");
      // left mid-rebase onto the pushed commits, the branch may yet take them, so it keeps the record;
      // and ORIG_HEAD is the rebase's own: the commit it started from, the way back
      if (!stuck) {
        await unmark();
        await restoreOrigHead();
      }
      const why =
        conflicted.length > 0
          ? `rebasing your ${commits(unpublished.length)} onto it conflicted (in ${pathList(conflicted)})`
          : `rebasing your ${commits(unpublished.length)} onto it failed (${gitSaid(error)})`;
      return {
        ok: false,
        lines: [
          `${at}; ${why}${stuck || `, so the rebase was aborted and your worktree (at ${short(head)}) was left as it was.`}`,
        ],
      };
    }
  }

  const lines = [`${at}.`];
  if (outside.length > 0) {
    const list = outside
      .map(
        ({ sha, commit }) =>
          `${short(sha)} ${quoted(commit.message.split("\n")[0] ?? "")}`,
      )
      .reverse()
      .join("; ");
    lines.push(`Brought in ${commits(outside.length)}: ${list}.`);
  }
  if (match.sha !== match.local) {
    lines.push(
      "Your published commits now carry GitHub's shas, so `git log` and GitHub agree.",
    );
  }
  if (unpublished.length > 0) {
    const moved = (await inTree(cwd, "rev-list", "--reverse", `${tip}..HEAD`))
      .split("\n")
      .filter(Boolean);
    // git drops a commit whose change GitHub already has, so the two lists may differ in length
    const list = await Promise.all(
      moved.map(async (sha, i) => {
        const from = moved.length === unpublished.length ? unpublished[i] : "";
        return `${from ? `${short(from)} → ` : ""}${short(sha)} ${quoted(await subjectOf(sha))}`;
      }),
    );
    const dropped = unpublished.length - moved.length;
    lines.push(
      `Rebased ${commits(unpublished.length)} onto it${list.length > 0 ? `: ${list.join("; ")}` : ""}${dropped > 0 ? `; ${commits(dropped)} dropped because GitHub already has the change` : ""}.`,
    );
  }
  lines.push(
    `Your worktree is now at ${short(await inTree(cwd, "rev-parse", "HEAD"))}.`,
  );
  return { ok: true, lines, moved: true };
}

/**
 * Fetches GitHub's `startBranch`: the commits it has that the default branch doesn't, each parent
 * on the default branch fetched alone, so a branch that merged the default branch in never walks
 * down the default branch's history. Which commits are the default branch's comes from its commit
 * listing, a page at a time, not from a compare: the gateway refuses `..` in a path. Records the
 * newest of them the branch was cut from or merged, its merge base, under `FETCHED_BASES` so
 * publish finds the base it was cut from, and every other one fetched alone under `FETCHED_JOINS`,
 * so a later fetch's walk stops there rather than walking down the default branch's history.
 * Returns the branch's tip.
 */
async function fetchStartBranch(options: {
  repoDir: string;
  call: Call;
  startBranch: string;
  defaultBranch: string;
}): Promise<string> {
  const { call, startBranch, defaultBranch } = options;
  const g = git(options.repoDir);
  const tip = await remoteTip(call, startBranch).catch((error: unknown) => {
    if (error instanceof BranchNotFoundError) {
      throw new BranchNotFoundError(
        startBranch,
        `the start branch ${error.message}`,
      );
    }
    throw error;
  });
  const { fetched, mergeBase } = await fetchOverDefault({
    repoDir: options.repoDir,
    call,
    branch: startBranch,
    tip,
    defaultBranch,
  }).catch((error: unknown) => {
    if (error instanceof TooFarError) {
      throw new TooFarError(
        `the start branch ${startBranch} has more than ${DEFAULT_MAX_COMMITS} commits that ${defaultBranch} doesn't; a run fetches at most ${DEFAULT_MAX_COMMITS}`,
      );
    }
    throw error;
  });
  await recordJoins(g, mergeBase, fetched.anchors);
  return tip;
}

/** Records a fetch's merge base under `FETCHED_BASES` and the other commits it fetched alone under `FETCHED_JOINS`. */
async function recordJoins(g: Git, mergeBase: string, anchors: string[]) {
  if (mergeBase) {
    await g(["update-ref", `${FETCHED_BASES}${mergeBase}`, mergeBase]);
  }
  for (const anchor of anchors) {
    if (anchor !== mergeBase) {
      await g(["update-ref", `${FETCHED_JOINS}${anchor}`, anchor]);
    }
  }
}

/**
 * Fetches `branch` (GitHub's `tip`) as far as the default branch's own commits, which are fetched
 * alone, and names the newest of them the branch touches: its merge base with the default branch,
 * "" when none. The default branch's commit listing is read a page at a time: a branch cut further
 * back than the pages read so far walks the default branch's history as its own until it hits the
 * cap, and the listing is then read a page deeper and the walk redone. A `listing` already read
 * skips that. Past the last page a `TooFarError` reaches the caller; with `measure` it says how many.
 */
async function fetchOverDefault(options: {
  repoDir: string;
  call: Call;
  branch: string;
  tip: string;
  defaultBranch: string;
  maxCommits?: number;
  dryRun?: boolean;
  measure?: boolean;
  keepRef?: boolean;
  listing?: string[];
}) {
  const { call, branch, tip, defaultBranch } = options;
  const g = git(options.repoDir);
  const onDefault = await resolved(g, `refs/remotes/origin/${defaultBranch}`);
  const cached = cachingCommits(call);
  // newest first
  const onDefaultBranch: string[] = [...(options.listing ?? [])];
  const walk = (measure: boolean) =>
    fetchBranch({
      repoDir: options.repoDir,
      call: cached,
      branch,
      tip,
      stopAt: onDefaultBranch,
      joinTo: onDefault ? [onDefault] : [],
      ...(options.maxCommits !== undefined && {
        maxCommits: options.maxCommits,
      }),
      ...(options.dryRun && { dryRun: true }),
      ...(options.keepRef && { keepRef: true }),
      ...(measure && { measure: true }),
    });
  let fetched: Awaited<ReturnType<typeof fetchBranch>>;
  if (options.listing) {
    fetched = await walk(options.measure === true);
  } else {
    for (let page = 1; ; page++) {
      const listed = await call<{ sha: string }[]>(
        "GET",
        `/commits?sha=${encodeURIComponent(defaultBranch)}&per_page=${DEFAULT_MAX_COMMITS}${page > 1 ? `&page=${page}` : ""}`,
      );
      onDefaultBranch.push(...listed.map(({ sha }) => sha));
      const last =
        listed.length < DEFAULT_MAX_COMMITS || page >= MAX_LISTING_PAGES;
      try {
        fetched = await walk(last && options.measure === true);
        break;
      } catch (error) {
        if (!(error instanceof TooFarError) || last) throw error;
      }
    }
  }
  const touching = new Set(
    [tip, ...[...fetched.walked.values()].flat()].filter((sha) =>
      onDefaultBranch.includes(sha),
    ),
  );
  const mergeBase =
    onDefaultBranch.find((sha) => touching.has(sha)) ??
    (onDefault ? await mergeBaseHere(g, onDefault, tip, fetched.walked) : "");
  return { fetched, mergeBase, onDefaultBranch };
}

/**
 * The merge base of `onDefault` with a walk that ended at commits already here (an earlier fetch of
 * the same branch, a branch it is stacked on) rather than at the listing: taken over the tip and the
 * present commits the walk stopped at, since a dry run's tip isn't written yet. "" when none.
 */
async function mergeBaseHere(
  g: Git,
  onDefault: string,
  tip: string,
  walked: Map<string, string[]>,
): Promise<string> {
  const ends = new Set([
    tip,
    ...[...walked.values()].flat().filter((sha) => !walked.has(sha)),
  ]);
  const here: string[] = [];
  for (const sha of ends) if (await present(g, sha)) here.push(sha);
  return here.length > 0 ? await mergeBaseOf(g, [onDefault, ...here]) : "";
}

/** What `fetch` did, for the lines `fetchMain` prints. */
export type FetchedBranch = {
  branch: string;
  sha: string;
  defaultBranch: string;
  mergeBase: string;
  /** Commits written for each side, the merge base itself not counted. */
  branchWalked: number;
  defaultWalked: number;
};

/** A `TooFarError` as the refusal the agent reads, with how many commits a fetch would need. */
function tooFarRefusal(
  side: string,
  base: string,
  max: number,
): (error: unknown) => never {
  return (error) => {
    if (!(error instanceof TooFarError)) throw error;
    const needed = error.needed
      ? error.needed.exact
        ? `${commits(error.needed.count)}`
        : `more than ${commits(error.needed.count)}`
      : `more than ${commits(max)}`;
    throw new Error(
      `${side} is too far from its merge base with ${base} to fetch: it takes ${needed}, and a fetch takes at most ${max}. Nothing was fetched`,
    );
  };
}

/**
 * Brings GitHub's `branch` into the clone with enough history on both sides to reach its merge
 * base with the default branch: `branch` down to the merge base, and the clone's `origin/<default>`
 * down to the same commit, so the two join there and `git merge origin/<branch>` has a base to
 * work from. The merge base is the newest commit of GitHub's default-branch listing the branch's
 * history touches; the compare endpoint would say it directly, but the gateway refuses `..` in a
 * path. Both walks are planned before anything is written, so one past `maxCommits`, a merge base
 * `origin/<default>` hasn't reached (the default branch moved on: `sync` first) or none at all
 * refuses with the clone as it was. Points `origin/<branch>` at the tip and records the merge base
 * the way a start branch's fetch does. It reads GitHub and writes objects and refs here, nothing else.
 */
export async function fetchOtherBranch(options: {
  repoDir: string;
  call: Call;
  branch: string;
  maxCommits?: number;
}): Promise<FetchedBranch> {
  const { repoDir, call, branch } = options;
  const g = git(repoDir);
  const max = options.maxCommits ?? DEFAULT_MAX_COMMITS;
  const defaultBranch = await defaultBranchOf(g);
  const valid =
    !branch.startsWith("-") &&
    branch !== "HEAD" &&
    !/^(refs|origin)\//.test(branch) &&
    (await g(["check-ref-format", `refs/heads/${branch}`]).then(
      () => true,
      () => false,
    ));
  if (!valid) {
    const bare = branch.replace(
      /^(refs\/(remotes\/origin|heads)|origin)\//,
      "",
    );
    throw new BranchNameError(
      bare !== branch && bare !== ""
        ? `${branch} is not a branch name; name the branch as GitHub does, without its prefix: fetch ${bare}`
        : branch === "HEAD"
          ? "HEAD is not a branch on GitHub; name the branch to bring in: fetch <branch>"
          : branch.startsWith("refs/")
            ? `${branch} is a ref, not a branch name; fetch takes only a branch name as GitHub shows it: fetch <branch>`
            : branch.startsWith("-")
              ? `${branch} is not a branch name (it starts with a dash); pass the branch's own name: fetch <branch>`
              : `${branch} is not a valid branch name; pass the name GitHub shows for the branch (see \`git check-ref-format\` for what a name may hold)`,
    );
  }
  if (branch === defaultBranch) {
    throw new Error(
      `${branch} is the default branch; \`sync\` brings it up to date. Nothing was fetched`,
    );
  }
  const tip = await remoteTip(call, branch);
  const defaultTip = await resolved(g, `refs/remotes/origin/${defaultBranch}`);
  if (!defaultTip) {
    throw new Error(
      `this clone has no origin/${defaultBranch} to join ${branch} to. Nothing was fetched`,
    );
  }
  const cached = cachingCommits(call);
  const over = { repoDir, call: cached, branch, tip, defaultBranch };
  const planned = await fetchOverDefault({
    ...over,
    maxCommits: max,
    dryRun: true,
    measure: true,
  }).catch(tooFarRefusal(branch, defaultBranch, max));
  const { mergeBase, onDefaultBranch } = planned;
  if (!mergeBase) {
    throw new Error(
      `GitHub shows no merge base between ${defaultBranch} and ${branch}, so there is nothing to join them at. Nothing was fetched`,
    );
  }
  const newer = new Error(
    `the merge base of ${defaultBranch} and ${branch} (${short(mergeBase)}) is newer than this clone's origin/${defaultBranch} (${short(defaultTip)}); run \`sync\` first to bring ${defaultBranch} up to date. Nothing was fetched`,
  );
  // the listing is newest first and read without gaps: a lower index is a newer commit, and a
  // clone tip past the pages read is older than any of them
  const tipAt = onDefaultBranch.indexOf(defaultTip);
  const baseAt = onDefaultBranch.indexOf(mergeBase);
  if (baseAt !== -1 && (tipAt === -1 || baseAt < tipAt)) throw newer;
  // every listed commit from the merge base down: a branch merged into the default branch after the
  // merge base but cut before it would otherwise lead the walk down its own history to the root
  const stopAt = baseAt === -1 ? [mergeBase] : onDefaultBranch.slice(baseAt);
  const defaultSide = {
    repoDir,
    call: cached,
    branch: defaultBranch,
    tip: defaultTip,
    stopAt,
    maxCommits: max,
    walkCuts: true,
    keepRef: true,
  };
  const defaultPlan = await fetchBranch({
    ...defaultSide,
    dryRun: true,
    measure: true,
  }).catch(tooFarRefusal(defaultBranch, branch, max));
  const reached =
    defaultPlan.anchors.includes(mergeBase) ||
    defaultPlan.walked.has(mergeBase) ||
    [...defaultPlan.walked.values()].some((parents) =>
      parents.includes(mergeBase),
    ) ||
    ((await present(g, mergeBase)) &&
      (await isAncestorIn(g, mergeBase, defaultTip)));
  if (!reached) throw newer;

  // origin/<branch> moves last, so a fetch that stops part-way leaves every ref as it was
  const { fetched } = await fetchOverDefault({
    ...over,
    maxCommits: max,
    listing: onDefaultBranch,
    keepRef: true,
  });
  const defaultFetched = await fetchBranch(defaultSide);
  for (const side of [defaultTip, tip]) {
    if (!(await isAncestorIn(g, mergeBase, side))) {
      throw new Error(
        `${short(mergeBase)} is not in the history of ${short(side)} after the fetch, so ${branch} and ${defaultBranch} are not joined there; origin/${branch} was left where it was`,
      );
    }
  }
  await recordJoins(g, mergeBase, [
    ...fetched.anchors,
    ...defaultFetched.anchors,
  ]);
  await moveRef(g, `refs/remotes/origin/${branch}`, tip, fetched.previous);
  const listed = new Set(onDefaultBranch);
  const stops = new Set(stopAt);
  return {
    branch,
    sha: tip,
    defaultBranch,
    mergeBase,
    branchWalked: [...fetched.walked.keys()].filter((c) => !listed.has(c))
      .length,
    defaultWalked: [...defaultFetched.walked.keys()].filter(
      (c) => !stops.has(c),
    ).length,
  };
}

export { STARTS };

export const BRANCH_CHECK_USAGE = "branch-check <branch>";

/**
 * `runner.mjs branch-check <branch>`: the API's, before it starts an agent on an existing GitHub
 * branch. Looks the branch up through the gateway and fetches nothing. Prints its tip on stdout and
 * returns the exit status the API maps: 0 found, 3 no such branch, 4 the default branch, 2 a usage
 * or config error, 1 anything else.
 */
export async function branchCheckMain(
  argv: string[],
  env: NodeJS.ProcessEnv,
  io: { stdout: (s: string) => void; stderr: (s: string) => void },
): Promise<number> {
  const [branch, ...rest] = argv;
  if (!branch || rest.length > 0) {
    io.stderr(`usage: ${BRANCH_CHECK_USAGE}\n`);
    return 2;
  }
  const connectorId = env[CONNECTOR_ENV];
  if (!connectorId) {
    io.stderr(`branch-check: ${CONNECTOR_ENV} is not set\n`);
    return 2;
  }
  try {
    const g = git(env.REPO_DIR || "/workspace/repo");
    const { owner, repo } = parseOrigin(
      await g(["remote", "get-url", "origin"]),
    );
    if (branch === (await defaultBranchOf(g))) {
      io.stderr(
        `branch-check: ${branch} is the default branch of ${owner}/${repo}; an agent can't continue it\n`,
      );
      return 4;
    }
    const call = gateway({
      gatewayUrl: env[GATEWAY_URL_ENV] || DEFAULT_GATEWAY_URL,
      connectorId,
      owner,
      repo,
      progress: (line) => io.stderr(`${line}\n`),
    });
    const tip = await remoteTip(call, branch).catch((error: unknown) => {
      if (error instanceof BranchNotFoundError) return null;
      throw error;
    });
    if (tip === null) {
      io.stderr(`branch-check: ${branch} doesn't exist on ${owner}/${repo}\n`);
      return 3;
    }
    io.stdout(`${tip}\n`);
    return 0;
  } catch (error) {
    io.stderr(`branch-check: ${messageOf(error)}\n`);
    return 1;
  }
}

export const SYNC_USAGE = "sync [--branch <name>]";

/** What `sync --help` prints under the usage line. */
export const SYNC_HELP = [
  "Brings GitHub's default branch, and the GitHub branch `publish` sends to, into this worktree.",
  "The run's runner does it, with credentials this command never holds: it opens one approval",
  "for the person watching the run, naming the branch and showing the commits and files in the",
  "worktree it would rebase. Nothing is fetched or moved until that is approved, and a branch head",
  "that moved after the approval is refused. Environment settings can't skip the approval.",
].join("\n");

/** Seconds `sync` waits for the repo lock: short, so the agent hears "busy" before its shell times out. */
export const SYNC_LOCK_WAIT_S = 30;

/**
 * The default branch half of `sync`: what `origin/<default>` did, as the line the agent reads.
 * `worktreeMoved` is whether the branch half moved the worktree, which this half never does.
 */
async function describeDefault(
  g: Git,
  synced: DefaultSync,
  worktreeMoved: boolean,
): Promise<string> {
  const name = synced.default;
  if (!synced.moved) {
    return `origin/${name} is already at GitHub's tip ${short(synced.sha)}; nothing moved.`;
  }
  const unchanged = worktreeMoved
    ? `Local ${name} was not changed.`
    : `Your worktree and local ${name} were not changed.`;
  const tip = `GitHub's tip ${short(synced.sha)}`;
  if (!synced.previous) return `origin/${name} moved to ${tip}. ${unchanged}`;
  const from = short(synced.previous);
  // left: only in the old tip (dropped by GitHub); right: only in the new one
  const [dropped = 0, added = 0] = (
    await g([
      "rev-list",
      "--left-right",
      "--count",
      `${synced.previous}...${synced.sha}`,
    ])
  )
    .split(/\s+/)
    .map(Number);
  if (dropped === 0) {
    return `origin/${name} moved from ${from} to ${tip}, ${commits(added)} ahead. ${unchanged}`;
  }
  if (added === 0) {
    return `origin/${name} moved back from ${from} to ${tip}: GitHub's ${name} dropped ${commits(dropped)}. ${unchanged}`;
  }
  return `origin/${name} moved from ${from} to ${tip}: GitHub's ${name} was rewritten, with ${commits(added)} added and ${commits(dropped)} dropped. ${unchanged}`;
}

/** The GitHub branch flag of `sync`, `--branch <name>` or `--branch=<name>`; undefined for a bad argv. */
export function syncArgs(argv: string[]): { branch?: string } | undefined {
  if (argv.length === 0) return {};
  const [first = "", second, ...rest] = argv;
  if (first.startsWith("--branch=") && second === undefined) {
    const branch = first.slice("--branch=".length);
    return branch ? { branch } : undefined;
  }
  if (first === "--branch" && second && rest.length === 0) {
    return { branch: second };
  }
  return undefined;
}

/**
 * `runner.mjs sync`, run by the agent from its worktree. Brings `origin/<default>` to GitHub's tip
 * again, for a default branch that moved while the run worked, and then the worktree onto GitHub's
 * head of the branch `publish` targets (`--branch`, the branch the agent continues,
 * `SKY_PUBLISH_BRANCH`, or the worktree's own), for commits pushed to it mid-run (`syncOwnBranch`).
 * The default branch's refresh moves no local branch and touches no worktree. Prints what it did on
 * stdout and returns the exit status: 0 for `--help` or everything refreshed or already current,
 * 2 for a usage or config error, 1 for a refresh that couldn't be done or a worktree left as it was
 * for a reason the agent should act on, with the reason on stderr.
 */
export async function syncMain(
  argv: string[],
  env: NodeJS.ProcessEnv,
  io: { cwd: string; stdout: (s: string) => void; stderr: (s: string) => void },
  deps: {
    lockWaitS?: number;
    /** Posts a `runner.warning`; told when a refused read succeeded on retry. */
    warn?: (message: string) => void;
  } = {},
): Promise<number> {
  if (argv.length === 1 && (argv[0] === "--help" || argv[0] === "-h")) {
    io.stdout(`usage: ${SYNC_USAGE}\n`);
    return 0;
  }
  const args = syncArgs(argv);
  if (!args) {
    io.stderr(
      `sky sync: takes no arguments other than --branch <name>\nusage: ${SYNC_USAGE}\n`,
    );
    return 2;
  }
  const connectorId = env[CONNECTOR_ENV];
  if (!connectorId) {
    io.stderr(
      `sky sync: ${CONNECTOR_ENV} is not set; set a connector secret: sky secret set <env> ${CONNECTOR_ENV} --connector=<connection id>\n`,
    );
    return 2;
  }
  try {
    // a worktree's common dir is the shared clone's `.git`, so the clone is its parent
    const common = await inTree(
      io.cwd,
      "rev-parse",
      "--path-format=absolute",
      "--git-common-dir",
    );
    const repoDir = dirname(common);
    const g = git(repoDir);
    const { owner, repo } = parseOrigin(
      await g(["remote", "get-url", "origin"]),
    );
    const call = gateway({
      gatewayUrl: env[GATEWAY_URL_ENV] || DEFAULT_GATEWAY_URL,
      connectorId,
      owner,
      repo,
      progress: (line) => io.stderr(`${line}\n`),
      ...(deps.warn && { warn: deps.warn }),
    });
    // both halves write the shared repo, so they hold the lock together
    const { synced, own } = await withRepoLock(
      repoDir,
      async () => {
        const synced = await syncDefaultBranch({ repoDir, call });
        const own = await syncWorktreeBranch({
          repoDir,
          cwd: io.cwd,
          call,
          env,
          defaultBranch: synced.default,
          branch: args.branch,
        });
        return { synced, own };
      },
      deps.lockWaitS ?? SYNC_LOCK_WAIT_S,
    );
    let code = 0;
    if (synced.tooFar) {
      io.stderr(`sky sync: ${tooFarNote(synced)}\n`);
      code = 1;
    } else {
      io.stdout(`${await describeDefault(g, synced, own.moved === true)}\n`);
    }
    for (const line of own.lines) {
      (own.ok ? io.stdout : io.stderr)(
        own.ok ? `${line}\n` : `sky sync: ${line}\n`,
      );
    }
    return own.ok ? code : 1;
  } catch (error) {
    io.stderr(
      error instanceof RepoLockBusyError
        ? "sky sync: the repo is busy: another run is writing the shared repo; try again in a minute\n"
        : `sky sync: ${messageOf(error)}\n`,
    );
    return 1;
  }
}

export const FETCH_USAGE = "fetch <branch>";

/** What `fetch --help` prints under the usage line. */
export const FETCH_HELP = [
  "Brings another GitHub branch into this sandbox, with its history and the default branch's down",
  "to their merge base, so `git merge origin/<branch>` or `git diff origin/<branch>` works.",
  "`git fetch` always fails here for a private repo: the run's runner does this one, through the",
  "connector this command never holds. It only reads GitHub and writes git objects and refs here,",
  "so it asks no approval. It refuses, leaving the clone as it was, for a branch GitHub doesn't have,",
  "the default branch itself, a branch with no merge base with the default branch, a merge base newer",
  `than origin/<default> (run \`sync\` first), or a side more than ${DEFAULT_MAX_COMMITS} commits from the merge base.`,
  "Name the branch as GitHub does, without `origin/`.",
].join("\n");

/**
 * `runner.mjs fetch <branch>`, run by the agent through the runner: `fetchOtherBranch` under the
 * repo lock. Prints the branch, its tip, the merge base and the commits walked on each side, and
 * returns 0; 2 for a usage or config error, 1 for a refusal, with the reason on stderr.
 */
export async function fetchMain(
  argv: string[],
  env: NodeJS.ProcessEnv,
  io: { cwd: string; stdout: (s: string) => void; stderr: (s: string) => void },
  deps: {
    lockWaitS?: number;
    warn?: (message: string) => void;
    /** Lowers the most commits a side may walk, for a test. */
    maxCommits?: number;
    /**
     * Aborted when the caller has gone: stops the fetch while it waits for the repo lock or at its
     * next GitHub read, so the lock is let go. Refs move last, so they stay where they were.
     */
    signal?: AbortSignal;
  } = {},
): Promise<number> {
  if (argv.length === 1 && (argv[0] === "--help" || argv[0] === "-h")) {
    io.stdout(`usage: ${FETCH_USAGE}\n${FETCH_HELP}\n`);
    return 0;
  }
  const [branch, ...rest] = argv;
  if (!branch || rest.length > 0) {
    io.stderr(`sky fetch: takes one branch name\nusage: ${FETCH_USAGE}\n`);
    return 2;
  }
  const connectorId = env[CONNECTOR_ENV];
  if (!connectorId) {
    io.stderr(
      `sky fetch: ${CONNECTOR_ENV} is not set; set a connector secret: sky secret set <env> ${CONNECTOR_ENV} --connector=<connection id>\n`,
    );
    return 2;
  }
  try {
    const common = await inTree(
      io.cwd,
      "rev-parse",
      "--path-format=absolute",
      "--git-common-dir",
    );
    const repoDir = dirname(common);
    const { owner, repo } = parseOrigin(
      await git(repoDir)(["remote", "get-url", "origin"]),
    );
    const reach = gateway({
      gatewayUrl: env[GATEWAY_URL_ENV] || DEFAULT_GATEWAY_URL,
      connectorId,
      owner,
      repo,
      progress: (line) => io.stderr(`${line}\n`),
      ...(deps.warn && { warn: deps.warn }),
    });
    const call = deps.signal ? stoppingOn(reach, deps.signal) : reach;
    const done = await withRepoLock(
      repoDir,
      () =>
        fetchOtherBranch({
          repoDir,
          call,
          branch,
          ...(deps.maxCommits !== undefined && {
            maxCommits: deps.maxCommits,
          }),
        }),
      deps.lockWaitS ?? SYNC_LOCK_WAIT_S,
      deps.signal,
    );
    io.stdout(
      [
        `branch: ${done.branch}`,
        `tip: ${done.sha}`,
        `merge base with ${done.defaultBranch}: ${done.mergeBase}`,
        `walked: ${commits(done.branchWalked)} of ${done.branch}, ${commits(done.defaultWalked)} of ${done.defaultBranch}`,
        `origin/${done.branch} points at the tip, joined to origin/${done.defaultBranch} at the merge base; \`git merge origin/${done.branch}\` has its base.`,
      ]
        .map((line) => `${line}\n`)
        .join(""),
    );
    return 0;
  } catch (error) {
    if (error instanceof BranchNameError) {
      io.stderr(`sky fetch: ${error.message}\nusage: ${FETCH_USAGE}\n`);
      return 2;
    }
    io.stderr(
      error instanceof RepoLockBusyError
        ? "sky fetch: the repo is busy: another run is writing the shared repo; try again in a minute\n"
        : `sky fetch: ${messageOf(error)}\n`,
    );
    return 1;
  }
}

/**
 * `syncOwnBranch` for the worktree at `cwd`, on the GitHub branch `branch` names or else the one
 * `publish` would send it to. A failure is reported as a refusal, so the default branch's result
 * already gained still reaches the agent.
 */
async function syncWorktreeBranch(options: {
  repoDir: string;
  cwd: string;
  call: Call;
  env: NodeJS.ProcessEnv;
  defaultBranch: string;
  branch: string | undefined;
}): Promise<{ ok: boolean; lines: string[]; moved?: boolean }> {
  const { repoDir, cwd, env } = options;
  try {
    // a rebase or bisect detaches HEAD, so this is checked before the branch is read
    const midway = await inProgress(cwd);
    if (midway) {
      return {
        ok: false,
        lines: [`${midway}, then sync again. Nothing was changed.`],
      };
    }
    const local = await inTree(
      cwd,
      "symbolic-ref",
      "--quiet",
      "--short",
      "HEAD",
    ).catch(() => "");
    if (!local) {
      return {
        ok: false,
        lines: [
          "HEAD is detached in this worktree, so sync can't tell which GitHub branch it publishes to; check out your branch and sync again. Nothing was changed.",
        ],
      };
    }
    const branch =
      options.branch ?? (await publishedBranch(git(repoDir), local, env));
    const valid =
      !branch.startsWith("-") &&
      branch !== "HEAD" &&
      !/^(refs|origin)\//.test(branch) &&
      (await inTree(cwd, "check-ref-format", `refs/heads/${branch}`).then(
        () => true,
        () => false,
      ));
    if (!valid) {
      return {
        ok: false,
        lines: [
          branch.startsWith("refs/")
            ? `${branch} is a ref, not a branch name; \`--branch\` takes only a branch name as GitHub shows it. Nothing was changed.`
            : `${branch} is not a valid branch name; see \`git check-ref-format\`. Nothing was changed.`,
        ],
      };
    }
    if (branch === options.defaultBranch) {
      return {
        ok: false,
        lines: [
          `${branch} is the default branch, which \`publish\` never sends to; name your own branch with \`--branch\`. Nothing was changed.`,
        ],
      };
    }
    return await syncOwnBranch({ ...options, branch, localBranch: local });
  } catch (error) {
    return {
      ok: false,
      lines: [`bringing in the branch's commits failed: ${messageOf(error)}`],
    };
  }
}

/**
 * The GitHub branch `publish` sends `branch` to when no `--branch` is given: the branch a continued
 * agent was started on, then the environment's `SKY_PUBLISH_BRANCH`, then its own name.
 */
const publishedBranch = async (
  g: Git,
  branch: string,
  env: NodeJS.ProcessEnv,
): Promise<string> =>
  (await g(["config", "--get", `branch.${branch}.${REMOTE_BRANCH_KEY}`]).catch(
    () => "",
  )) ||
  env[BRANCH_ENV] ||
  branch;

const tooFarNote = (s: DefaultSync) =>
  `GitHub's ${s.default} is more than ${DEFAULT_MAX_COMMITS} commits ahead of what this sandbox has, too far to fetch, so \`origin/${s.default}\` was left at ${short(s.previous)}; you are working from that commit, not GitHub's ${short(s.sha)}.`;

/**
 * The agent's worktree for this run, brought up to date with GitHub, with notes for the agent on
 * what that did or couldn't do. A public repo's default branch and a start branch come
 * over git, at no REST cost; a private one, or a failed fetch, goes through the connector. Without
 * a connector there is no way to reach GitHub, and the worktree is made or reused as it stands.
 * A `signal` aborted before the repo lock is taken, queued behind another run's setup or earlier,
 * rejects with its reason and leaves the worktree unmade.
 */
export function prepareWorktree(
  config: PrepareConfig,
  deps: {
    env: NodeJS.ProcessEnv;
    warn: (line: string) => void;
    /** Posts a line as the run's `runner.warning`: told, besides `warn`, of each line the start's git-lock sweep writes. */
    report?: (message: string) => void;
    /** Seconds to queue for the repo lock; `REPO_LOCK_WAIT_S` when absent. */
    lockWaitS?: number;
    signal?: AbortSignal;
  },
): Promise<Prepared> {
  // every step writes the repo every sprite run shares: runs starting at once take turns
  return withRepoLock(
    config.repoDir,
    () => prepareLocked(config, deps),
    deps.lockWaitS,
    deps.signal,
  );
}

/**
 * What the agent is told when the start left a git lock to a live process: without it, the agent
 * meets `index.lock exists` and may remove the lock a live git still holds.
 */
export const LOCK_NOTE =
  "A live process holds a git lock file in this worktree's gitdir, so the runner didn't remove it. Don't remove a `.lock` file yourself, even when git says it exists: removing one under a running git can corrupt this worktree's index. Wait for that process to let it go; if it doesn't, say in your summary that the run's commit may fail because of it.";

/** The start-of-run section, under its own heading, for a lock the start left in place; empty when it left none. */
export const lockNoteSection = (lockNote: string | undefined): string[] =>
  lockNote ? [`A git lock the runner left in place:\n- ${lockNote}`] : [];

type PrepareConfig = {
  repoDir: string;
  worktreesDir: string;
  agentId: AgentId;
  startBranch?: string;
};

/** The default branch's tip GitHub reported when the run's refresh succeeded, and when. */
export type Refreshed = { branch: string; sha: string; at: Date };

type Prepared = {
  cwd: string;
  notes: string[];
  refreshed?: Refreshed;
  /** `LOCK_NOTE`, when the start left a git lock to a live process. */
  lockNote?: string;
};

async function prepareLocked(
  config: PrepareConfig,
  deps: {
    env: NodeJS.ProcessEnv;
    warn: (line: string) => void;
    report?: (message: string) => void;
  },
): Promise<Prepared> {
  // the start's lock lines go to the run's log and, as `runner.warning`s, to the API
  const lockWarn = warnAndReport(deps.warn, deps.report);
  const notes: string[] = [];
  // one note however many locks were left
  let lockNote: string | undefined;
  const onLockKept = () => {
    lockNote = LOCK_NOTE;
  };
  let refreshed: Refreshed | undefined;
  const { startBranch } = config;
  const branch = agentBranch(config.agentId);
  const g = git(config.repoDir);
  const isNew = !existsSync(join(config.worktreesDir, config.agentId));
  // false when the agent switched to another branch and the runner left it there
  let onBranch = true;
  /**
   * The agent may have switched its worktree to another local branch (see `adoptAgentBranch`).
   * `publish` names the GitHub branch after the checked-out one, so a branch already sent under
   * the old name keeps its pull request only when the agent's branch is pointed at it. That is
   * decided now or never: the next run is already on the agent's branch.
   */
  const adopt = async (
    cwd: string,
    lookup?: { call: Call; defaultName: string | undefined },
  ) => {
    if (isNew) return;
    const adopted = await adoptAgentBranch(cwd, branch);
    onBranch = adopted.onBranch;
    if (adopted.note) notes.push(adopted.note);
    const old = adopted.from;
    const key = `branch.${branch}.${REMOTE_BRANCH_KEY}`;
    if (
      !old ||
      startBranch ||
      (await g(["config", "--get", key]).catch(() => ""))
    ) {
      return;
    }
    // publishing there would write to the default branch directly
    if (old === lookup?.defaultName) return;
    // undefined when GitHub couldn't say
    let published: boolean | undefined;
    if (lookup) {
      published = await remoteTip(lookup.call, old).then(
        () => true,
        (error: unknown) => {
          if (error instanceof BranchNotFoundError) return false;
          deps.warn(
            `runner: looking for ${old} on GitHub failed: ${messageOf(error)}`,
          );
          return undefined;
        },
      );
    }
    if (published) {
      try {
        await g(["config", key, old]);
        notes.push(
          `\`${old}\` is already on GitHub, so \`publish\` updates it (and its open pull request) rather than opening \`${branch}\`.`,
        );
        return;
      } catch (error) {
        deps.warn(`runner: recording ${old} failed: ${messageOf(error)}`);
        published = undefined;
      }
    }
    if (published === undefined) {
      notes.push(
        `The runner couldn't tell whether \`${old}\` was published to GitHub. If it was, publish with \`--branch ${old}\` to update its pull request rather than open a new one.`,
      );
    }
  };
  const done = (cwd: string): Prepared => ({
    cwd,
    notes,
    ...(refreshed && { refreshed }),
    ...(lockNote && { lockNote }),
  });
  const continueStartBranch = async (cwd: string) => {
    if (!startBranch) return done(cwd);
    // the repo's config, shared by every worktree, and `git config` fails outright while another
    // run holds its lock, so it is written only when it changes; the key is per branch
    const key = `branch.${branch}.${REMOTE_BRANCH_KEY}`;
    const held = await g(["config", "--get", key]).catch(() => "");
    if (held !== startBranch) await g(["config", key, startBranch]);
    // `publish` reads the checked-out branch's key, which is not this one
    if (!onBranch) return done(cwd);
    // a rebuilt agent restarts from its own published branch: nothing to tell apart
    if (startBranch === branch) return done(cwd);
    notes.push(
      `This worktree continues the existing GitHub branch \`${startBranch}\`; \`publish\` updates that branch (and its open pull request), not \`${branch}\`.`,
    );
    return done(cwd);
  };
  const connectorId = deps.env[CONNECTOR_ENV];
  if (!connectorId) {
    if (startBranch && isNew) {
      throw new Error(
        `this agent was started on branch ${startBranch}, but ${CONNECTOR_ENV} is not set, so there is no way to fetch it from GitHub`,
      );
    }
    const cwd = await ensureWorktree({ ...config, warn: lockWarn, onLockKept });
    await adopt(cwd);
    return continueStartBranch(cwd);
  }
  const defaultName = await defaultBranchOf(g).catch(() => undefined);
  if (startBranch && startBranch === defaultName) {
    throw new Error(
      `this agent was started on ${startBranch}, the default branch: publishing would write to it directly; start from a branch of its own`,
    );
  }
  let lastFailure: unknown;
  const syncFailed = (error: unknown) => {
    lastFailure = error;
    deps.warn(`runner: refresh from GitHub failed: ${messageOf(error)}`);
    notes.push(
      `The runner couldn't refresh from GitHub: ${messageOf(error)}; working from the commit the sandbox last had.`,
    );
  };
  let call: Call | undefined;
  // cleared by the first anonymous fetch that fails (a private repo), which is not tried again this run
  let overGit = anonGitEnabled(deps.env);
  const gitFailed = (error: unknown) => {
    overGit = false;
    deps.warn(
      `runner: anonymous git fetch failed (${whyFailed(error)}); falling back to the connector`,
    );
  };
  try {
    if (!defaultName) throw new Error("origin/HEAD names no branch");
    const { owner, repo } = parseOrigin(
      await g(["remote", "get-url", "origin"]),
    );
    call = gateway({
      gatewayUrl: deps.env[GATEWAY_URL_ENV] || DEFAULT_GATEWAY_URL,
      connectorId,
      owner,
      repo,
      progress: (line) => deps.warn(`runner: ${line}`),
    });
    let synced: DefaultSync | undefined;
    if (overGit) {
      synced = await syncDefaultOverGit({ repoDir: config.repoDir }).catch(
        (error: unknown) => {
          gitFailed(error);
          return undefined;
        },
      );
    }
    synced ??= await syncDefaultBranch({ repoDir: config.repoDir, call });
    if (synced.tooFar) notes.push(tooFarNote(synced));
    else
      refreshed = { branch: synced.default, sha: synced.sha, at: new Date() };
  } catch (error) {
    syncFailed(error);
  }
  if (isNew && startBranch) {
    // unlike the refresh, the run can't go on without it: there is nothing else to start from
    if (!call || !defaultName) {
      throw new Error(
        `can't fetch branch ${startBranch} from GitHub: ${messageOf(lastFailure)}`,
      );
    }
    let tip: string | undefined;
    if (overGit) {
      try {
        tip = await fetchStartBranchOverGit({
          repoDir: config.repoDir,
          startBranch,
          defaultBranch: defaultName,
        });
      } catch (error) {
        if (error instanceof BranchNotFoundError) throw error;
        gitFailed(error);
      }
    }
    tip ??= await fetchStartBranch({
      repoDir: config.repoDir,
      call,
      startBranch,
      defaultBranch: defaultName,
    });
    // the API's: what the agent's own work is diffed from, however `origin/<start>` moves after
    const startRef = `${STARTS}${config.agentId}`;
    if (!(await resolved(g, startRef))) {
      await g(["update-ref", startRef, tip, ""]);
    }
  }
  const cwd = await ensureWorktree({
    ...config,
    warn: lockWarn,
    onLockKept,
    ...(isNew && startBranch && { from: `refs/remotes/origin/${startBranch}` }),
  });
  await adopt(cwd, call && { call, defaultName });
  // the sync and rebase below assume the agent's own branch is checked out
  if (!isNew && onBranch && defaultName) {
    // unknown blocks the rebase as published does: a rebase can't be taken back once the branch
    // turns out to be
    let published: boolean | undefined;
    if (call) {
      try {
        const synced = await syncAgentBranch({
          repoDir: config.repoDir,
          cwd,
          call,
          branch: startBranch ?? (await publishedBranch(g, branch, deps.env)),
          defaultBranch: defaultName,
        });
        published = synced.published;
        notes.push(...synced.notes);
      } catch (error) {
        syncFailed(error);
      }
    }
    // a start branch behind the default branch is someone's branch as they left it, not news
    if (!startBranch) {
      notes.push(...(await rebaseOntoDefault(cwd, defaultName, published)));
    }
  }
  return continueStartBranch(cwd);
}
