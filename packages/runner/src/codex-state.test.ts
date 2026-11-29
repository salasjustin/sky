import {
  mkdirSync,
  mkdtempSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import {
  liveAppServers,
  resetStaleBackfill,
  truncateLogsWal,
} from "./codex-state.js";

describe("resetStaleBackfill", () => {
  let home: string;
  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), "codex-state-"));
  });
  afterEach(() => rmSync(home, { recursive: true, force: true }));

  const seed = (status: string, file = "state_5.sqlite") => {
    const db = new DatabaseSync(join(home, file));
    db.exec(
      "CREATE TABLE backfill_state (id INTEGER PRIMARY KEY, status TEXT NOT NULL, updated_at INTEGER NOT NULL)",
    );
    db.prepare("INSERT INTO backfill_state VALUES (1, ?, 1)").run(status);
    db.close();
  };
  const statusOf = (file = "state_5.sqlite") => {
    const db = new DatabaseSync(join(home, file));
    const row = db.prepare("SELECT status FROM backfill_state").get() as {
      status: string;
    };
    db.close();
    return row.status;
  };

  test("a running backfill with no live app server goes back to pending", async () => {
    seed("running");
    expect(await resetStaleBackfill(home, () => 0)).toEqual(["state_5.sqlite"]);
    expect(statusOf()).toBe("pending");
  });

  test("a running backfill is left to a live app server", async () => {
    seed("running");
    expect(await resetStaleBackfill(home, () => 1)).toEqual([]);
    expect(statusOf()).toBe("running");
  });

  test("a backfill a server finishes between the read and the reset is left complete, and not reported", async () => {
    seed("running");
    const finish = () => {
      const db = new DatabaseSync(join(home, "state_5.sqlite"));
      db.exec("UPDATE backfill_state SET status = 'complete'");
      db.close();
      return 0;
    };
    expect(await resetStaleBackfill(home, finish)).toEqual([]);
    expect(statusOf()).toBe("complete");
  });

  test("a complete backfill is left alone", async () => {
    seed("complete");
    expect(await resetStaleBackfill(home, () => 0)).toEqual([]);
    expect(statusOf()).toBe("complete");
  });

  test("no state database, or one without the table, resets nothing", async () => {
    expect(await resetStaleBackfill(home, () => 0)).toEqual([]);
    new DatabaseSync(join(home, "state_5.sqlite")).close();
    expect(await resetStaleBackfill(home, () => 0)).toEqual([]);
    expect(await resetStaleBackfill(join(home, "missing"), () => 0)).toEqual(
      [],
    );
  });
});

describe("truncateLogsWal", () => {
  let home: string;
  let open: DatabaseSync | undefined;
  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), "codex-logs-"));
  });
  afterEach(() => {
    open?.close();
    open = undefined;
    rmSync(home, { recursive: true, force: true });
  });

  // a logs database whose WAL has grown, as one a Codex held open does: autocheckpoint off
  const seed = (file = "logs_2.sqlite") => {
    open = new DatabaseSync(join(home, file));
    open.exec("PRAGMA journal_mode = WAL; PRAGMA wal_autocheckpoint = 0");
    open.exec("CREATE TABLE logs (body TEXT)");
    const insert = open.prepare("INSERT INTO logs VALUES (?)");
    for (let i = 0; i < 50; i++) insert.run("x".repeat(4096));
    return join(home, `${file}-wal`);
  };

  test("a large WAL with no live app server is truncated, and reported", async () => {
    const wal = seed();
    expect(statSync(wal).size).toBeGreaterThan(1024);
    const done = await truncateLogsWal(home, () => 0, 1024);
    expect(done).toEqual([
      { file: "logs_2.sqlite", bytes: expect.any(Number) },
    ]);
    expect(statSync(wal).size).toBe(0);
  });

  test("a WAL is left to a live app server", async () => {
    const wal = seed();
    const before = statSync(wal).size;
    expect(await truncateLogsWal(home, () => 1, 1024)).toEqual([]);
    expect(statSync(wal).size).toBe(before);
  });

  test("a WAL under the threshold is left alone without looking for live servers", async () => {
    seed();
    const live = () => {
      throw new Error("scanned /proc for nothing");
    };
    expect(await truncateLogsWal(home, live)).toEqual([]);
  });

  test("no logs database, or no Codex home, truncates nothing", async () => {
    expect(await truncateLogsWal(home, () => 0, 1)).toEqual([]);
    expect(await truncateLogsWal(join(home, "missing"), () => 0, 1)).toEqual(
      [],
    );
  });
});

describe("liveAppServers", () => {
  let proc: string;
  beforeEach(() => {
    proc = mkdtempSync(join(tmpdir(), "fake-proc-"));
  });
  afterEach(() => rmSync(proc, { recursive: true, force: true }));

  const addProc = (pid: string, ...argv: string[]) => {
    mkdirSync(join(proc, pid));
    writeFileSync(join(proc, pid, "cmdline"), `${argv.join("\0")}\0`);
  };

  test("counts the codex processes running app-server", () => {
    addProc("11", "/opt/sky/vendor/bin/codex", "-c", "x=1", "app-server");
    addProc("12", "/opt/sky/vendor/bin/codex", "exec", "hi");
    addProc("13", "/usr/bin/vim", "app-server");
    addProc("14", "codex", "app-server");
    // a non-numeric entry that would match if the pid filter let it through
    addProc("self", "codex", "app-server");
    // a process that exited between the listing and the read
    mkdirSync(join(proc, "15"));
    expect(liveAppServers(proc)).toBe(2);
  });

  test("a sealed Codex, started from a copy named codex in the seal's directory, counts; a claude-named copy does not", () => {
    const sealed =
      "/home/sprite/.sky/creds/sky-claude-6f1c2d3e-0000-4000-8000-000000000001";
    addProc("21", `${sealed}/codex`, "-c", "x=1", "app-server");
    addProc("22", `${sealed}/claude`, "-c", "x=1", "app-server");
    expect(liveAppServers(proc)).toBe(1);
  });
});
