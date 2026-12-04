import {
  type ChildProcess,
  type SpawnOptions as ChildSpawnOptions,
  spawn as spawnChild,
} from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import {
  chmodSync,
  closeSync,
  constants,
  copyFileSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import type {
  SpawnedProcess,
  SpawnOptions,
} from "@anthropic-ai/claude-agent-sdk";
import { credentialDir, ownDirectory } from "./claude-auth.js";
import { execScript } from "./memory-cap.js";

// Every command the repo starts runs as the user the runner and Claude run as, and `/proc/<pid>/environ`,
// `mem` and `fd` of a process are readable by every other process of its user, unless the kernel marks
// the process non-dumpable (proc(5), prctl(2) PR_SET_DUMPABLE): then they belong to root, and reading
// them takes CAP_SYS_PTRACE, which the sprite's bounding set doesn't hold, for root through `sudo`
// included. A process becomes non-dumpable when its effective user changes, or when it execs a file its
// own capabilities can't read. The runner does the first to itself; Claude gets the second, because the
// copy of its binary it execs is mode 0111. Processes the repo starts are new execs of readable files,
// so they stay ordinary, and the credential is theirs to ask for and the kernel's to refuse.

/** The capabilities that read a file the permission bits close to its owner; the sprite's user holds one. */
const READ_OVERRIDES = "-dac_override,-dac_read_search";

/** The uid the runner steps through; any other than its own will do. */
const OTHER_USER = 65534;

type Probe = {
  /** `/proc`, unless a test points elsewhere. */
  procRoot?: string;
  /** The effective uid the process runs as. */
  uid?: number;
};

/**
 * Whether the kernel keeps this user's other processes out of the process's `/proc` entries: a
 * non-dumpable process's `environ` is owned by root. False when it can't be told, such as a process that
 * is gone.
 */
export function isHidden(pid: number | "self", probe: Probe = {}): boolean {
  const { procRoot = "/proc", uid = process.geteuid?.() } = probe;
  if (uid === undefined) return false;
  try {
    return statSync(`${procRoot}/${pid}/environ`).uid !== uid;
  } catch {
    return false;
  }
}

type RunnerSyscalls = {
  geteuid: () => number;
  seteuid: (uid: number) => void;
  hidden: () => boolean;
};

const processSyscalls = (): RunnerSyscalls | null => {
  const { geteuid, seteuid } = process;
  if (!geteuid || !seteuid) return null;
  return {
    geteuid: () => geteuid.call(process),
    seteuid: (uid) => seteuid.call(process, uid),
    hidden: () => isHidden("self"),
  };
};

/**
 * Makes the runner non-dumpable by stepping its effective user to another and back, which takes
 * CAP_SETUID and no file. Returns why it couldn't, or undefined once the runner's `/proc` entries are
 * out of its commands' reach.
 */
export function hideRunner(
  syscalls: RunnerSyscalls | null = processSyscalls(),
): string | undefined {
  if (!syscalls) return "this platform has no effective user to step";
  const uid = syscalls.geteuid();
  try {
    syscalls.seteuid(uid === OTHER_USER ? OTHER_USER - 1 : OTHER_USER);
  } catch (error) {
    return `the runner can't change its effective user (${errorCode(error)}), which the kernel needs to take its environment out of its commands' reach`;
  } finally {
    // back to its own user whatever the step did; stepping to one's own real user is always allowed
    syscalls.seteuid(uid);
  }
  return syscalls.hidden()
    ? undefined
    : "the kernel still lets the runner's commands read its environment (is fs.suid_dumpable 1?)";
}

const errorCode = (error: unknown) =>
  error instanceof Error && "code" in error ? String(error.code) : "failed";

/** What the seal reads of a path, following links: `statSync` and `realpathSync.native` unless a test stands in. */
export type FileLookup = {
  stat: (path: string) => { uid: number; mode: number };
  realpath: (path: string) => string;
};

const HOST_FILES: FileLookup = {
  stat: (path) => statSync(path),
  realpath: (path) => realpathSync.native(path),
};

// fixed, never PATH: the session's PATH starts with `$HOME/.local/bin`, which the repo's commands can
// write, and whatever answers to `setpriv` there would be handed Claude's env, credential included
const SETPRIV_PATHS = ["/usr/bin/setpriv", "/bin/setpriv"];
const SH_PATHS = ["/bin/sh", "/usr/bin/sh"];

const GROUP_OR_OTHER_WRITE = 0o022;
const onlyRootChanges = (stat: { uid: number; mode: number }) =>
  stat.uid === 0 && (stat.mode & GROUP_OR_OTHER_WRITE) === 0;

const ancestorsOf = (path: string) => {
  const dirs: string[] = [];
  for (let dir = dirname(path); ; dir = dirname(dir)) {
    dirs.push(dir);
    if (dirname(dir) === dir) return dirs;
  }
};

/**
 * The first of `paths` that is a regular file only root can change, through every directory above it
 * and above the file it links to, returned as the path it resolves to; undefined when none is.
 */
function rootOnlyProgram(
  paths: readonly string[],
  files: FileLookup,
): string | undefined {
  for (const path of paths)
    try {
      const real = files.realpath(path);
      const file = files.stat(real);
      if ((file.mode & constants.S_IFMT) !== constants.S_IFREG) continue;
      const chain = new Set([real, ...ancestorsOf(path), ...ancestorsOf(real)]);
      if ([...chain].every((at) => onlyRootChanges(files.stat(at))))
        return real;
    } catch {}
  return undefined;
}

const CACHE_MODE = 0o111;
/** An older entry of the same program is pruned only once it is this old, so a launch still starting from it isn't cut off. */
const PRUNE_AFTER_MS = 60 * 60_000;

/** The sha-256 of a file's content, read in chunks so a 300 MiB binary is never held whole. */
function hashFile(path: string): string {
  const hash = createHash("sha256");
  const chunk = Buffer.allocUnsafe(1 << 20);
  const fd = openSync(path, "r");
  try {
    for (let n = readSync(fd, chunk); n > 0; n = readSync(fd, chunk))
      hash.update(chunk.subarray(0, n));
  } finally {
    closeSync(fd);
  }
  return hash.digest("hex");
}

/** A file's inode, size, times and link count: its change time moves on every write, chmod and link, and user code can't set it back. */
const fingerprint = (path: string) => {
  const info = statSync(path, { bigint: true });
  return [info.ino, info.size, info.mtimeNs, info.ctimeNs, info.nlink]
    .map(String)
    .join(":");
};

type Meta = { sha?: string; fingerprint?: string; sources?: string[] };

/** The source binaries' stamps one entry remembers; the oldest is dropped past this. */
const SOURCES_KEPT = 8;

/**
 * A source binary's (device, inode, size, modification and change time in ns), which says the file is the
 * one a launch already hashed without reading it. A replaced file has a new inode; a write, `chmod` or
 * link moves the change time, which user code can't set back (only the clock can, and it is root's). A
 * same-size write within one tick of the kernel's coarse clock that keeps the mtime would go unseen.
 * Following links: a link pointed elsewhere is another inode.
 */
const sourceStamp = (path: string) => {
  const info = statSync(path, { bigint: true });
  return [info.dev, info.ino, info.size, info.mtimeNs, info.ctimeNs]
    .map(String)
    .join(":");
};

const readMeta = (dir: string): Meta | undefined => {
  try {
    return JSON.parse(readFileSync(join(dir, "meta.json"), "utf8")) as Meta;
  } catch {
    return undefined;
  }
};

/**
 * Whether `dir` still holds the sealed copy made for `sha`: a regular file of this user at mode 0111,
 * whose inode is the one recorded when the copy was made. The copy can't be read back (mode 0111 is
 * the point, and the runner's own capabilities may not read around it), so it is the inode's change
 * time that says no write, `chmod` or extra link has touched it since: user code can't set that back.
 * The content is not hashed again, and the record sits beside the copy, in a directory the repo's
 * commands (this same user) can write: one that replaces the copy and rewrites `meta.json` to match
 * passes. So this catches a copy changed by accident, not one planted on purpose.
 */
function intact(dir: string, program: string, sha: string): boolean {
  try {
    const dirInfo = lstatSync(dir);
    const file = join(dir, program);
    const info = lstatSync(file);
    if (
      !dirInfo.isDirectory() ||
      !info.isFile() ||
      info.uid !== (process.geteuid?.() ?? info.uid) ||
      (info.mode & 0o7777) !== CACHE_MODE ||
      info.nlink !== 1
    )
      return false;
    const meta = readMeta(dir);
    return meta?.sha === sha && meta.fingerprint === fingerprint(file);
  } catch {
    return false;
  }
}

/** The intact entry that was made from a source with this stamp, found without reading the source. */
function entryForSource(
  cache: string,
  program: string,
  stamp: string,
): string | undefined {
  try {
    for (const name of readdirSync(cache)) {
      if (!name.startsWith(`${program}-`)) continue;
      const dir = join(cache, name);
      const meta = readMeta(dir);
      if (
        meta?.sha !== undefined &&
        name === `${program}-${meta.sha}` &&
        meta.sources?.includes(stamp) &&
        intact(dir, program, meta.sha)
      )
        return dir;
    }
  } catch {}
  return undefined;
}

/** Adds `stamp` to the entry's record, written whole so a launch beside this one never reads half of it. */
function rememberSource(dir: string, stamp: string): void {
  try {
    const meta = readMeta(dir);
    if (!meta || meta.sources?.includes(stamp)) return;
    const sources = [...(meta.sources ?? []), stamp].slice(-SOURCES_KEPT);
    const tmp = join(dir, `meta.json.${randomUUID()}`);
    writeFileSync(tmp, JSON.stringify({ ...meta, sources }), { mode: 0o600 });
    renameSync(tmp, join(dir, "meta.json"));
  } catch {}
}

/** `stamp` if the source still has it: a binary that changed while it was hashed and copied is not one to remember. */
const unchanged = (source: string, stamp: string) => {
  try {
    return sourceStamp(source) === stamp ? [stamp] : [];
  } catch {
    return [];
  }
};

/**
 * The path of a sealed copy of `source` in `cache`, made once for each content: named for the sha-256
 * of the binary, so a changed binary is a new copy, and exec'd in place by every launch after, which
 * writes nothing. An entry remembers the stamps of the source files it was made from, so a launch whose
 * source still has one reads none of that 300 MiB: the source is hashed only when its stamp is new. A
 * copy that fails `intact` (its mode, owner or inode changed, or another link was made) is replaced,
 * unless another launch put a whole one there first. Making an entry prunes the same program's other
 * entries, and staging directories a killed launch left, that are an hour old.
 */
function cachedCopy(
  cache: string,
  source: string,
  program: string,
): { path: string; made: boolean } {
  ownDirectory(cache);
  const stamp = sourceStamp(source);
  const known = entryForSource(cache, program, stamp);
  if (known) return { path: join(known, program), made: false };
  const sha = hashFile(source);
  const dir = join(cache, `${program}-${sha}`);
  const path = join(dir, program);
  if (intact(dir, program, sha)) {
    for (const same of unchanged(source, stamp)) rememberSource(dir, same);
    return { path, made: false };
  }
  const staging = join(cache, `.staging-${randomUUID()}`);
  try {
    mkdirSync(staging, { mode: 0o700 });
    const staged = join(staging, program);
    copyFileSync(source, staged, constants.COPYFILE_FICLONE);
    chmodSync(staged, CACHE_MODE);
    writeFileSync(
      join(staging, "meta.json"),
      JSON.stringify({
        sha,
        fingerprint: fingerprint(staged),
        sources: unchanged(source, stamp),
      }),
      { mode: 0o600 },
    );
    try {
      renameSync(staging, dir);
    } catch {
      // an entry is already there: another launch's whole copy stands, since it may be exec'ing it
      if (intact(dir, program, sha)) return { path, made: false };
      rmSync(dir, { recursive: true, force: true });
      renameSync(staging, dir);
    }
  } finally {
    rmSync(staging, { recursive: true, force: true });
  }
  pruneOlder(cache, program, dir);
  return { path, made: true };
}

function pruneOlder(cache: string, program: string, keep: string): void {
  try {
    for (const name of readdirSync(cache)) {
      const old = join(cache, name);
      // a staging dir this old is a killed launch's; a young one may still be filling
      const prunable =
        name.startsWith(`${program}-`) || name.startsWith(".staging-");
      if (old === keep || !prunable) continue;
      if (Date.now() - lstatSync(old).mtimeMs > PRUNE_AFTER_MS)
        rmSync(old, { recursive: true, force: true });
    }
  } catch {}
}

// the directories of the copies of Claude's binary that haven't been deleted yet
const copies = new Set<string>();

/**
 * Deletes every copy of Claude's binary still on disk, synchronously: for a process about to die by a
 * signal, or exiting on an uncaught exception, neither of which reaches the session's own cleanup.
 * Never throws, so the death goes ahead.
 */
export function removeSealedCopiesNow(): void {
  for (const dir of copies)
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {}
  copies.clear();
}

/**
 * What stands between the run's credential and the repo's processes, for the run's session: a runner
 * and a Claude process the kernel won't let the repo's commands read, which is the credential's only
 * place besides the API's request.
 */
export type Seal = {
  /** Why the boundary couldn't be set up, which fails the run before Claude starts; undefined when it is. */
  problem: string | undefined;
  /**
   * The Agent SDK's spawn of the Claude process, or the Codex runtime's of Codex: from a copy of its
   * binary the kernel keeps unreadable.
   */
  spawn: (options: SealSpawnOptions) => SpawnedProcess;
  /** Once Claude is running: why its `/proc` entries are open to the repo's commands, or undefined. */
  check: () => string | undefined;
};

/** The Agent SDK's spawn options, plus what a caller other than the SDK sets. */
export type SealSpawnOptions = SpawnOptions & {
  /** The process's name in the seal's messages; Claude when absent. */
  name?: string;
  /**
   * The file name of the binary's copy, so the process's argv[0]; `claude` when absent. Not the
   * basename of `command`: Claude's native install names its binary by version.
   */
  program?: string;
  /** Pipes the process's stderr for the caller to drain; dropped when absent. */
  stderr?: "pipe";
  /** Told how the binary was made ready: reused from the seal's cache, or copied (to the cache, or for this run alone). */
  note?: (how: "reused" | "cached" | "copied") => void;
};

export type SealOptions = {
  /**
   * Where the copy of Claude's binary lives while it runs; the runner's credential directory when
   * absent.
   */
  dir?: string;
  /**
   * A directory of sealed copies kept between runs, one per binary content: a launch whose binary
   * is already there starts from it, and copies nothing. Each launch copies its own when absent.
   */
  cache?: string;
  /** Steps the runner out of its commands' reach; the real one when absent. */
  hideRunner?: () => string | undefined;
  /** The host's files; the real ones when absent. */
  files?: FileLookup;
  /** Starts `setpriv`; `child_process.spawn` when absent. */
  spawn?: (
    command: string,
    args: readonly string[],
    options: ChildSpawnOptions,
  ) => ChildProcess;
};

type Programs =
  | { problem: string }
  | { problem: undefined; setpriv: string; sh: string };

function sealPrograms(
  platform: NodeJS.Platform,
  options: SealOptions,
): Programs {
  if (platform !== "linux")
    return {
      problem: `only Linux can keep a process's environment from the repo's commands, and this is ${platform}`,
    };
  const hidden = (options.hideRunner ?? hideRunner)();
  if (hidden) return { problem: hidden };
  const files = options.files ?? HOST_FILES;
  const setpriv = rootOnlyProgram(SETPRIV_PATHS, files);
  if (!setpriv)
    return {
      problem: `no setpriv (util-linux) that only root can change, at ${SETPRIV_PATHS.join(" or ")}: it drops the capabilities that read around a file's mode`,
    };
  const sh = rootOnlyProgram(SH_PATHS, files);
  if (!sh)
    return {
      problem: `no sh that only root can change, at ${SH_PATHS.join(" or ")}`,
    };
  return { problem: undefined, setpriv, sh };
}

/**
 * Hides the runner, and returns the seal for the run's Claude process, whose `problem` says why it
 * can't be sealed: off Linux, a runner the kernel won't hide, or no `setpriv` or `sh` only root can
 * change. The runner's own credential stays in its environment, which only it can read now, so call
 * this before the runner starts anything. It writes nothing to disk until the seal's `spawn`, so
 * `sweepCredentialFiles` can run in between without deleting anything the seal needs.
 *
 * The Claude process is exec'd, through `setpriv`, from a mode 0111 copy of its binary by a process
 * without the capabilities that read around that mode, so it is non-dumpable from its first
 * instruction. `setpriv` drops those capabilities and nothing else: what the repo's commands could
 * do with the sprite's other capabilities, they still can.
 */
export function createSeal(
  platform: NodeJS.Platform = process.platform,
  options: SealOptions = {},
): Seal {
  // in the runner's own credential directory by default, so the sweep of a killed runner's directory
  // takes the copy of Claude's binary it left behind too
  const { dir = credentialDir() } = options;
  const spawn: NonNullable<SealOptions["spawn"]> = options.spawn ?? spawnChild;
  const programs = sealPrograms(platform, options);
  let claude: ChildProcess | undefined;
  let name = "Claude";
  return {
    problem: programs.problem,
    spawn: (spawnOptions) => {
      if (programs.problem !== undefined) throw new Error(programs.problem);
      const program = spawnOptions.program ?? "claude";
      if (["", ".", ".."].includes(program) || program.includes("/"))
        throw new Error(`not a file name for the binary's copy: "${program}"`);
      name = spawnOptions.name ?? "Claude";
      let kept: string | undefined;
      if (options.cache)
        try {
          const cached = cachedCopy(
            options.cache,
            spawnOptions.command,
            program,
          );
          kept = cached.path;
          spawnOptions.note?.(cached.made ? "cached" : "reused");
        } catch {
          // a cache that can't be made or read is no reason to fail the run: this launch copies its own
        }
      const copyDir = join(dir, `sky-claude-${randomUUID()}`);
      const perRun = kept === undefined;
      // before the copy: a signal can land while it is in flight
      if (perRun) copies.add(copyDir);
      const remove = () => {
        if (!perRun) return;
        copies.delete(copyDir);
        rmSync(copyDir, { recursive: true, force: true });
      };
      try {
        let binary = kept;
        if (perRun) {
          ownDirectory(dir);
          mkdirSync(copyDir, { mode: 0o700 });
          binary = join(copyDir, program);
          copyFileSync(
            spawnOptions.command,
            binary,
            constants.COPYFILE_FICLONE,
          );
          chmodSync(binary, 0o111);
          spawnOptions.note?.("copied");
        }
        // setpriv's own exec leaves it the sprite's capabilities, which it drops for the next one: the
        // shell, which runs the unreadable binary without them
        claude = spawn(
          programs.setpriv,
          [
            `--inh-caps=${READ_OVERRIDES}`,
            `--ambient-caps=${READ_OVERRIDES}`,
            programs.sh,
            "-c",
            execScript(),
            binary as string,
            ...spawnOptions.args,
          ],
          {
            cwd: spawnOptions.cwd,
            env: spawnOptions.env,
            signal: spawnOptions.signal,
            stdio: ["pipe", "pipe", spawnOptions.stderr ?? "ignore"],
          },
        );
      } catch (error) {
        remove();
        throw error;
      }
      claude.once("exit", remove);
      claude.once("error", remove);
      return claude as SpawnedProcess;
    },
    check: () => {
      if (!claude?.pid) return `${name}'s process was not started`;
      // a process that has ended holds nothing to read
      if (claude.exitCode !== null || claude.signalCode !== null)
        return undefined;
      return isHidden(claude.pid)
        ? undefined
        : `the kernel lets the repo's commands read ${name}'s environment`;
    },
  };
}
