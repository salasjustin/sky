import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { liveAppServers, resetStaleBackfill } from "./codex-state.js";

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

describe("liveAppServers", () => {
  test("counts the codex processes running app-server", () => {
    const proc = mkdtempSync(join(tmpdir(), "fake-proc-"));
    const process = (pid: string, ...argv: string[]) => {
      mkdirSync(join(proc, pid));
      writeFileSync(join(proc, pid, "cmdline"), `${argv.join("\0")}\0`);
    };
    process("11", "/opt/sky/vendor/bin/codex", "-c", "x=1", "app-server");
    process("12", "/opt/sky/vendor/bin/codex", "exec", "hi");
    process("13", "/usr/bin/vim", "app-server");
    process("14", "codex", "app-server");
    mkdirSync(join(proc, "self"));
    expect(liveAppServers(proc)).toBe(2);
    rmSync(proc, { recursive: true, force: true });
  });
});
