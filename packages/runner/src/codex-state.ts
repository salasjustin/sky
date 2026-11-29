import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";

// Codex 0.172.0 fills its state database (`state_<n>.sqlite` in the Codex home) from the saved
// sessions once, marking `backfill_state` `running` while it does and `complete` after. A server
// killed in between (a run's seal ends Codex with SIGKILL, and the first server on a home with
// thousands of sessions runs the backfill for over a minute) leaves `running` behind, and Codex has
// no lease on it: every later app server logs "state db backfill is running ... waiting up to 30s",
// fails with "timed out waiting for state db backfill ... (status: running)" and never answers
// `initialize` (`e2e/codex-contention.mjs` with `SKY_CODEX_KILL_BACKFILL=1`). Resetting the status to
// `pending` makes the next server redo the backfill from the rollout files, which are the sessions'
// record.

/** How long a state or logs database may make a launch wait for a lock before Sky leaves it to Codex; the I/O of a checkpoint once it holds the lock is not bounded by it. */
const BUSY_TIMEOUT_MS = 3_000;

/**
 * How many processes in `procRoot` are a Codex app server: an argv whose program is `codex` (the
 * seal's copy of the binary is named so) and which has `app-server`.
 */
export function liveAppServers(procRoot = "/proc"): number {
  let live = 0;
  for (const entry of readdirSync(procRoot)) {
    if (!/^\d+$/.test(entry)) continue;
    let argv: string[];
    try {
      argv = readFileSync(join(procRoot, entry, "cmdline"), "utf8").split("\0");
    } catch {
      continue;
    }
    const program = (argv[0] ?? "").split("/").pop();
    if (program === "codex" && argv.includes("app-server")) live++;
  }
  return live;
}

/**
 * Sets a `running` backfill back to `pending` when no Codex app server is alive to be running it.
 * Returns the state databases it reset; none when the backfill is fine, a server is live, or the
 * databases can't be read (a missing `node:sqlite` or a locked file leaves Codex to its own wait).
 */
export async function resetStaleBackfill(
  codexHome: string,
  live: () => number = liveAppServers,
): Promise<string[]> {
  let files: string[];
  try {
    files = readdirSync(codexHome).filter((f) => /^state_\d+\.sqlite$/.test(f));
  } catch {
    return [];
  }
  if (files.length === 0) return [];
  let sqlite: typeof import("node:sqlite");
  try {
    sqlite = await import("node:sqlite");
  } catch {
    return [];
  }
  const reset: string[] = [];
  for (const file of files) {
    const path = join(codexHome, file);
    // read-only first: the database is opened to write only when a backfill is marked running
    let running = false;
    let reader: InstanceType<typeof sqlite.DatabaseSync> | undefined;
    try {
      reader = new sqlite.DatabaseSync(path, {
        readOnly: true,
        timeout: BUSY_TIMEOUT_MS,
      });
      const row = reader
        .prepare("SELECT status FROM backfill_state WHERE id = 1")
        .get() as { status?: string } | undefined;
      running = row?.status === "running";
    } catch {
      // no backfill_state table, or the file is busy: Codex's own handling stands
    } finally {
      reader?.close();
    }
    // checked last: a live server may be about to finish it
    if (!running || live() > 0) continue;
    let db: InstanceType<typeof sqlite.DatabaseSync> | undefined;
    try {
      db = new sqlite.DatabaseSync(path, { timeout: BUSY_TIMEOUT_MS });
      // a row a server finished since the SELECT is left as it is, and not reported
      const { changes } = db
        .prepare(
          "UPDATE backfill_state SET status = 'pending' WHERE id = 1 AND status = 'running'",
        )
        .run();
      if (Number(changes) > 0) reset.push(file);
    } catch {
      // the file is busy: Codex's own handling stands
    } finally {
      db?.close();
    }
  }
  return reset;
}

/** A write-ahead log smaller than this is left alone: truncating it saves nothing worth a launch's wait. */
export const LOGS_WAL_TRUNCATE_BYTES = 64 * 1024 * 1024;

// Codex 0.172.0 writes every log line of every run into `logs_<n>.sqlite` in its home, next to the state
// database, and sets no `journal_size_limit` (`DEFAULT_JOURNAL_SIZE_LIMIT=-1`), so while any Codex holds
// the database open its WAL only grows: one reached 767 MiB on a sandbox whose disk was already
// saturated. No config key turns the logs database off, sets its level or caps its size (`sqlite_home`
// moves it together with the state database, whose threads a resume needs), so Sky truncates the WAL at
// launch, when no app server holds the database; while one does, the WAL is left to grow.

/**
 * Truncates each Codex logs database's write-ahead log of at least `minBytes` back to nothing, when no
 * Codex app server is alive. Returns what it truncated: none when a server is live, and not a database
 * that is busy or unreadable, which is left to Codex's own handling.
 */
export async function truncateLogsWal(
  codexHome: string,
  live: () => number = liveAppServers,
  minBytes = LOGS_WAL_TRUNCATE_BYTES,
): Promise<{ file: string; bytes: number }[]> {
  let files: string[];
  try {
    files = readdirSync(codexHome).filter((f) => /^logs_\d+\.sqlite$/.test(f));
  } catch {
    return [];
  }
  const big: { file: string; bytes: number }[] = [];
  for (const file of files)
    try {
      const bytes = statSync(join(codexHome, `${file}-wal`)).size;
      if (bytes >= minBytes) big.push({ file, bytes });
    } catch {}
  // checked after the sizes, which is the cheap test: a scan of /proc is not
  if (big.length === 0 || live() > 0) return [];
  let sqlite: typeof import("node:sqlite");
  try {
    sqlite = await import("node:sqlite");
  } catch {
    return [];
  }
  const truncated: { file: string; bytes: number }[] = [];
  for (const entry of big) {
    let db: InstanceType<typeof sqlite.DatabaseSync> | undefined;
    try {
      db = new sqlite.DatabaseSync(join(codexHome, entry.file), {
        timeout: BUSY_TIMEOUT_MS,
      });
      // `busy` is 1 when a lock held the checkpoint back; the WAL is then not reset, though part of it may be written back
      const row = db.prepare("PRAGMA wal_checkpoint(TRUNCATE)").get() as
        | { busy?: number }
        | undefined;
      if (row?.busy === 0) truncated.push(entry);
    } catch {
    } finally {
      db?.close();
    }
  }
  return truncated;
}
