import {
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type * as Worktree from "../worktree.js";

// one empty `/proc` per test process, removed when it exits
const root = mkdtempSync(join(tmpdir(), "runner-fake-proc-"));
process.once("exit", () => rmSync(root, { recursive: true, force: true }));
const empty = join(root, "empty");
mkdirSync(empty);

/** A `/proc` with pid 4242 alone, its `stat` and `cmdline` written, a `status` as Sky's own user. */
function oneGit(args: string[]): { procRoot: string; dir: string } {
  const procRoot = mkdtempSync(join(root, "proc-"));
  const dir = join(procRoot, "4242");
  mkdirSync(dir);
  writeFileSync(join(dir, "stat"), "4242 (git) S 1 4242 4242 0 -1\n");
  writeFileSync(join(dir, "cmdline"), `${args.join("\0")}\0`);
  writeFileSync(join(dir, "status"), `Uid:\t${process.getuid?.()}\t0\t0\t0\n`);
  return { procRoot, dir };
}

/**
 * The `/proc` a run's git-lock checks read in a test that mocks `./worktree.js` with `withFakeProc`:
 * empty, so no process on the machine running the suite holds a test's lock, until a test fills it
 * with one git, pid 4242, holding a lock one of three ways. `reset` empties it again; call it
 * between tests.
 */
export const fakeProc = {
  root: empty,
  /** A git running `args` that has `lock` open. */
  holdOpen(lock: string, args: string[]): void {
    const { procRoot, dir } = oneGit(args);
    mkdirSync(join(dir, "fd"));
    symlinkSync("/usr/bin/git", join(dir, "exe"));
    symlinkSync(lock, join(dir, "fd", "3"));
    symlinkSync("/", join(dir, "cwd"));
    this.root = procRoot;
  },
  /** A git running `args` with its working directory `cwd`, and no lock open. */
  workIn(cwd: string, args: string[]): void {
    const { procRoot, dir } = oneGit(args);
    mkdirSync(join(dir, "fd"));
    symlinkSync("/usr/bin/git", join(dir, "exe"));
    symlinkSync(cwd, join(dir, "cwd"));
    this.root = procRoot;
  },
  /** A git running `args` whose `exe`, `fd` and `cwd` can't be read, and whose start can't either. */
  hidden(args: string[]): void {
    this.root = oneGit(args).procRoot;
  },
  reset(): void {
    this.root = empty;
  },
};

/**
 * `./worktree.js` with `ensureWorktree` and `commitAll` reading `fakeProc.root` for `/proc`, and the
 * commit retrying with no waits. For `vi.mock("./worktree.js", (original) => …)`.
 */
export async function withFakeProc(
  original: () => Promise<typeof Worktree>,
): Promise<typeof Worktree> {
  const actual = await original();
  return {
    ...actual,
    ensureWorktree: (options) =>
      actual.ensureWorktree({ procRoot: fakeProc.root, ...options }),
    commitAll: (options) =>
      actual.commitAll({
        procRoot: fakeProc.root,
        lockRetryDelaysMs: [0, 0, 0, 0],
        ...options,
      }),
  };
}
