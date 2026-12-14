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

/**
 * The `/proc` a run's git-lock checks read in a test that mocks `./worktree.js` with `withFakeProc`:
 * empty, so no process on the machine running the suite holds a test's lock, until a test fills it
 * with `holdOpen`. `reset` empties it again; call it in `afterEach`.
 */
export const fakeProc = {
  root: empty,
  /** A `/proc` where pid 4242, a git running `args`, has `lock` open. */
  holdOpen(lock: string, args: string[]): void {
    const procRoot = mkdtempSync(join(root, "proc-"));
    const dir = join(procRoot, "4242");
    mkdirSync(join(dir, "fd"), { recursive: true });
    writeFileSync(join(dir, "stat"), "4242 (git) S 1 4242 4242 0 -1\n");
    symlinkSync("/usr/bin/git", join(dir, "exe"));
    writeFileSync(join(dir, "cmdline"), `${args.join("\0")}\0`);
    symlinkSync(lock, join(dir, "fd", "3"));
    symlinkSync("/", join(dir, "cwd"));
    this.root = procRoot;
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
