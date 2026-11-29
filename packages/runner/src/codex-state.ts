import { readdirSync, readFileSync } from "node:fs";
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
    let db: InstanceType<typeof sqlite.DatabaseSync> | undefined;
    try {
      db = new sqlite.DatabaseSync(join(codexHome, file), { timeout: 5_000 });
      const row = db
        .prepare("SELECT status FROM backfill_state WHERE id = 1")
        .get() as { status?: string } | undefined;
      // checked last: a live server may be about to finish it
      if (row?.status !== "running" || live() > 0) continue;
      // a row a server finished since the SELECT is left as it is, and not reported
      const { changes } = db
        .prepare(
          "UPDATE backfill_state SET status = 'pending' WHERE id = 1 AND status = 'running'",
        )
        .run();
      if (Number(changes) > 0) reset.push(file);
    } catch {
      // no backfill_state table, or the file is busy: Codex's own handling stands
    } finally {
      db?.close();
    }
  }
  return reset;
}
