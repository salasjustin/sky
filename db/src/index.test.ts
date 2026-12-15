import {
  cpSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  type AgentId,
  AgentStatus,
  type EnvironmentId,
  EnvironmentStatus,
  type RequestId,
  type RunId,
  type RunRollup,
  RunStatus,
  type WebhookId,
} from "@sky/shared";
import { migrate as drizzleMigrate } from "drizzle-orm/better-sqlite3/migrator";
import { getTableConfig } from "drizzle-orm/sqlite-core";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import {
  agents,
  claudePool,
  claudeWeights,
  type Db,
  deliveryStatuses,
  events,
  JOURNAL_SIZE_LIMIT,
  MIGRATION_MARGIN_BYTES,
  migrate,
  openDb,
  requestKinds,
  runEnvVars,
  runRequests,
  runs,
  secretKinds,
  webhookDeliveries,
  webhooks,
} from "./index.js";

// the default free-space reader calls statfsSync on the test machine's temp dir; stub it so no test
// depends on how much disk the runner has
const { statfsSync } = vi.hoisted(() => ({ statfsSync: vi.fn() }));
vi.mock(import("node:fs"), async (importOriginal) => ({
  ...(await importOriginal()),
  statfsSync,
}));

const AMPLE_BLOCKS = 2 ** 30;
const BLOCK_SIZE = 4096;

let dir: string;
let path: string;
let db: Db;
beforeEach(() => {
  statfsSync
    .mockReset()
    .mockReturnValue({ bavail: AMPLE_BLOCKS, bsize: BLOCK_SIZE });
  dir = mkdtempSync(join(tmpdir(), "sky-db-"));
  path = join(dir, "sky.db");
  db = openDb(path);
});
afterEach(() => {
  db.$client.close();
  rmSync(dir, { recursive: true, force: true });
});

const run = (stmt: string, ...params: unknown[]) =>
  db.$client.prepare(stmt).run(...params);

const seedRun = () => {
  run(
    "insert into environments (id, name, repo, setup, status, sprite_name) values ('env_1', 'e', 'o/r', '', 'ready', 's')",
  );
  run(
    "insert into agents (id, env_id, branch, status) values ('agt_1', 'env_1', 'claude/agt_1', 'idle')",
  );
  run(
    "insert into runs (id, agent_id, status) values ('run_1', 'agt_1', 'running')",
  );
};

const insertEvent = (type = "run.started") =>
  Number(
    run(
      "insert into events (run_id, ts, type, payload) values ('run_1', '2026-10-29T12:00:00.000Z', ?, '{}')",
      type,
    ).lastInsertRowid,
  );

test("openDb sets WAL, foreign keys and a busy timeout on the connection", () => {
  const pragma = (name: string) => db.$client.pragma(name, { simple: true });
  expect(pragma("journal_mode")).toBe("wal");
  expect(pragma("foreign_keys")).toBe(1);
  expect(pragma("busy_timeout")).toBe(5000);
});

test("openDb caps the WAL file a checkpoint leaves behind at 64 MB", () => {
  expect(JOURNAL_SIZE_LIMIT).toBe(64 * 1024 * 1024);
  expect(db.$client.pragma("journal_size_limit", { simple: true })).toBe(
    JOURNAL_SIZE_LIMIT,
  );
});

const TABLES = [
  "agents",
  "api_keys",
  "claude_account_emails",
  "claude_limits",
  "claude_pool",
  "claude_usage",
  "claude_weights",
  "codex_accounts",
  "credential_renewals",
  "environments",
  "events",
  "previews",
  "run_env_vars",
  "run_requests",
  "runs",
  "secrets",
  "webhook_deliveries",
  "webhooks",
];

const userTables = () =>
  db.$client
    .prepare(
      "select name, strict from pragma_table_list where schema = 'main' and type = 'table' and name not like 'sqlite_%' and name not like '__drizzle_%' order by name",
    )
    .all() as { name: string; strict: number }[];

test("migrate creates every table on a fresh file, and a second migrate is a no-op", () => {
  migrate(db);
  expect(userTables().map((t) => t.name)).toEqual(TABLES);

  const changesBefore = db.$client.prepare("select total_changes() n").get();
  migrate(db);
  expect(db.$client.prepare("select total_changes() n").get()).toEqual(
    changesBefore,
  );
});

test("every table is STRICT, so a wrong-typed value is rejected", () => {
  migrate(db);
  expect(userTables().filter((t) => t.strict !== 1)).toEqual([]);

  seedRun();
  expect(() =>
    run("update environments set concurrency = 'three' where id = 'env_1'"),
  ).toThrow(/cannot store TEXT value in INTEGER column/);
});

test("event ids are monotonic and never reused after a delete", () => {
  migrate(db);
  seedRun();
  const first = insertEvent();
  const second = insertEvent();
  run("delete from events where id = ?", second);
  expect(insertEvent()).toBeGreaterThan(second);
  expect(second).toBeGreaterThan(first);
});

test("status and type columns accept exactly the shared enums", () => {
  migrate(db);
  seedRun();
  const accepts = (stmt: string, values: readonly string[]) => {
    for (const v of values) expect(() => run(stmt, v)).not.toThrow();
    expect(() => run(stmt, "bogus")).toThrow(/CHECK constraint failed/);
  };
  accepts("update environments set status = ?", EnvironmentStatus.options);
  accepts("update agents set status = ?", AgentStatus.options);
  accepts("update runs set status = ?", RunStatus.options);
});

// the API validates an event's type against the shared EventType before inserting, so the table
// holds no list of its own: a new event type must never need a migration (a rebuild copies every row)
test("an event of a type no schema has listed inserts with no migration", () => {
  migrate(db);
  seedRun();
  const id = insertEvent("claude.SomeFutureHook");
  expect(id).toBeGreaterThan(0);
  expect(insertEvent("run.progress")).toBeGreaterThan(id);
});

test("no schema puts a type list back on events", () => {
  migrate(db);
  const sql = db.$client
    .prepare("select sql from sqlite_schema where name = 'events'")
    .pluck()
    .get() as string;
  expect(sql).not.toMatch(/events_type/);
  expect(sql).not.toMatch(/"type"\s+in\s*\(/i);
  expect(getTableConfig(events).checks.map((c) => c.name)).toEqual([
    "events_ts",
    "events_payload",
  ]);
});

test("foreign keys are enforced after migrate", () => {
  migrate(db);
  expect(() =>
    run(
      "insert into agents (id, env_id, branch, status) values ('agt_2', 'env_missing', 'claude/agt_2', 'idle')",
    ),
  ).toThrow(/FOREIGN KEY constraint failed/);
});

test("secrets hold a kind, a connector or ciphertext, nonce and key version, with no plaintext column", () => {
  migrate(db);
  const columns = db.$client
    .prepare("select name from pragma_table_info('secrets') order by cid")
    .all()
    .map((c) => (c as { name: string }).name);
  expect(columns).toEqual([
    "env_id",
    "name",
    "kind",
    "connector",
    "ciphertext",
    "nonce",
    "key_version",
  ]);
});

test("migrate refuses a file migrated by newer code", () => {
  migrate(db);
  run(
    "insert into __drizzle_migrations (hash, created_at) values ('from-a-newer-build', ?)",
    Date.now() + 86_400_000,
  );
  expect(() => migrate(db)).toThrow(/newer/);
});

// a copy of the migrations folder whose journal stops after `tag`, to build a file as an older release left it
const migrateThrough = (tag: string) => {
  const folder = join(dir, "drizzle");
  cpSync(new URL("../drizzle", import.meta.url), folder, { recursive: true });
  const journalPath = join(folder, "meta", "_journal.json");
  const journal = JSON.parse(readFileSync(journalPath, "utf8"));
  const end = journal.entries.findIndex((e: { tag: string }) => e.tag === tag);
  journal.entries = journal.entries.slice(0, end + 1);
  writeFileSync(journalPath, JSON.stringify(journal));
  drizzleMigrate(db, { migrationsFolder: folder });
};

const count = (table: string) =>
  (db.$client.prepare(`select count(*) n from ${table}`).get() as { n: number })
    .n;

test("migrating a populated 0000 file keeps every row, cascade children included", () => {
  migrateThrough("0000_init");
  seedRun();
  insertEvent();
  run(
    "insert into secrets (env_id, name, ciphertext, nonce, key_version) values ('env_1', 'K', x'00', x'00', 1)",
  );
  run(
    "insert into webhooks (id, url, event_types) values ('wh_1', 'https://x', '[\"run.started\"]')",
  );

  migrate(db);

  const atInit = TABLES.filter(
    (t) =>
      t !== "webhook_deliveries" &&
      t !== "run_requests" &&
      t !== "run_env_vars" &&
      t !== "api_keys" &&
      t !== "claude_account_emails" &&
      t !== "claude_limits" &&
      t !== "claude_pool" &&
      t !== "claude_usage" &&
      t !== "claude_weights" &&
      t !== "codex_accounts" &&
      t !== "credential_renewals" &&
      t !== "previews",
  );
  for (const table of atInit) expect([table, count(table)]).toEqual([table, 1]);
  // the columns added since hold what an existing row should: the key as the fallback, nothing assigned
  expect(
    db.$client
      .prepare(
        "select claude_credential, claude_pool, claude_fallback from environments",
      )
      .get(),
  ).toEqual({
    claude_credential: null,
    claude_pool: null,
    claude_fallback: "api-key",
  });
  expect(
    db.$client.prepare("select claude_credential, retry_of from runs").get(),
  ).toEqual({ claude_credential: null, retry_of: null });
  const createdAt = db.$client
    .prepare("select created_at from environments")
    .pluck()
    .get();
  expect(createdAt).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
});

test("migrating existing deliveries backfills each one's last attempt and flags a webhook failing since its first give-up after its newest delivery", () => {
  migrateThrough("0022_aberrant_wolverine");
  seedRun();
  const events = [insertEvent(), insertEvent(), insertEvent()];
  for (const id of ["a", "b", "c", "d", "e"]) {
    run(
      `insert into webhooks (id, url, event_types) values ('wh_${id}', 'https://x', '["run.started"]')`,
    );
  }
  const deliver = (
    hook: string,
    event: number,
    status: string,
    attempts: number,
    next: string,
  ) =>
    run(
      "insert into webhook_deliveries (webhook_id, event_id, status, attempts, next_attempt_at) values (?, ?, ?, ?, ?)",
      hook,
      event,
      status,
      attempts,
      next,
    );
  const t1 = "2026-11-01T00:00:00.000Z";
  const t2 = "2026-11-02T00:00:00.000Z";
  const t3 = "2026-11-03T00:00:00.000Z";
  // a: delivered, then a give-up: failing. b: a give-up, then delivered: fine. c: still retrying
  deliver("wh_a", events[0] as number, "delivered", 1, t1);
  deliver("wh_a", events[1] as number, "failed", 30, t2);
  deliver("wh_b", events[0] as number, "failed", 30, t1);
  deliver("wh_b", events[1] as number, "delivered", 2, t2);
  deliver(
    "wh_c",
    events[0] as number,
    "pending",
    3,
    "2026-12-01T00:00:00.000Z",
  );
  // d: delivered, then two give-ups: failing since the first. e: a give-up, delivered, a give-up: since the second
  deliver("wh_d", events[0] as number, "delivered", 1, t1);
  deliver("wh_d", events[1] as number, "failed", 30, t2);
  deliver("wh_d", events[2] as number, "failed", 30, t3);
  deliver("wh_e", events[0] as number, "failed", 30, t1);
  deliver("wh_e", events[1] as number, "delivered", 2, t2);
  deliver("wh_e", events[2] as number, "failed", 30, t3);

  migrate(db);

  expect(
    db.$client
      .prepare("select id, failing_since from webhooks order by id")
      .all(),
  ).toEqual([
    { id: "wh_a", failing_since: t2 },
    { id: "wh_b", failing_since: null },
    { id: "wh_c", failing_since: null },
    { id: "wh_d", failing_since: t2 },
    { id: "wh_e", failing_since: t3 },
  ]);
  expect(
    db.$client
      .prepare(
        "select webhook_id, status, last_attempt_at from webhook_deliveries order by id",
      )
      .all(),
  ).toEqual([
    { webhook_id: "wh_a", status: "delivered", last_attempt_at: t1 },
    { webhook_id: "wh_a", status: "failed", last_attempt_at: t2 },
    { webhook_id: "wh_b", status: "failed", last_attempt_at: t1 },
    { webhook_id: "wh_b", status: "delivered", last_attempt_at: t2 },
    { webhook_id: "wh_c", status: "pending", last_attempt_at: null },
    { webhook_id: "wh_d", status: "delivered", last_attempt_at: t1 },
    { webhook_id: "wh_d", status: "failed", last_attempt_at: t2 },
    { webhook_id: "wh_d", status: "failed", last_attempt_at: t3 },
    { webhook_id: "wh_e", status: "failed", last_attempt_at: t1 },
    { webhook_id: "wh_e", status: "delivered", last_attempt_at: t2 },
    { webhook_id: "wh_e", status: "failed", last_attempt_at: t3 },
  ]);
});

test("the claude_limits, claude_usage and claude_account_emails timestamps reject any form but UTC ISO-8601", () => {
  migrate(db);
  const iso = "2026-11-12T10:20:00.000Z";
  expect(() =>
    run(
      "insert into claude_limits (credential, limited_until) values ('personal', ?)",
      iso,
    ),
  ).not.toThrow();
  expect(() =>
    run(
      "insert into claude_usage (credential, probed_at) values ('personal', ?)",
      iso,
    ),
  ).not.toThrow();
  expect(() =>
    run(
      "insert into claude_account_emails (credential, email, checked_at) values ('personal', null, ?)",
      iso,
    ),
  ).not.toThrow();
  for (const bad of ["2026-11-12 10:20:00", "tomorrow"]) {
    expect(() =>
      run("update claude_limits set limited_until = ?", bad),
    ).toThrow(/CHECK constraint failed/);
    expect(() => run("update claude_limits set created_at = ?", bad)).toThrow(
      /CHECK constraint failed/,
    );
    expect(() => run("update claude_usage set probed_at = ?", bad)).toThrow(
      /CHECK constraint failed/,
    );
    expect(() =>
      run("update claude_account_emails set checked_at = ?", bad),
    ).toThrow(/CHECK constraint failed/);
  }
});

test("claude_weights accepts whole weights 1 to 100 and rejects 0, 101 and a fraction", () => {
  migrate(db);
  const insert = (weight: number) =>
    run(
      "insert or replace into claude_weights (credential, weight) values ('work', ?)",
      weight,
    );
  for (const weight of [1, 100]) expect(() => insert(weight)).not.toThrow();
  for (const weight of [0, 101, 1.5])
    expect(() => insert(weight)).toThrow(
      /CHECK constraint failed|cannot store REAL value in INTEGER column/,
    );
  expect(db.$client.prepare("select weight from claude_weights").all()).toEqual(
    [{ weight: 100 }],
  );
});

test("credential_renewals accepts a day of the month 1 to 31 and rejects 0, 32 and a fraction", () => {
  migrate(db);
  const insert = (day: number) =>
    run(
      "insert or replace into credential_renewals (credential, day) values ('work', ?)",
      day,
    );
  for (const day of [1, 31]) expect(() => insert(day)).not.toThrow();
  for (const day of [0, 32, 1.5])
    expect(() => insert(day)).toThrow(
      /CHECK constraint failed|cannot store REAL value in INTEGER column/,
    );
  expect(
    db.$client.prepare("select day from credential_renewals").all(),
  ).toEqual([{ day: 31 }]);
});

test("environment failure columns accept the provisioning steps and stderr up to 4000 chars", () => {
  migrate(db);
  seedRun();
  const fail = (step: string, stderr: string) =>
    run(
      "update environments set failure_step = ?, failure_stderr = ?",
      step,
      stderr,
    );
  for (const step of ["create", "clone", "setup", "checkpoint"])
    expect(() => fail(step, "x".repeat(4000))).not.toThrow();
  expect(() => fail("deploy", "")).toThrow(/CHECK constraint failed/);
  expect(() => fail("setup", "x".repeat(4001))).toThrow(
    /CHECK constraint failed/,
  );
});

test("environment names are unique", () => {
  migrate(db);
  seedRun();
  expect(() =>
    run(
      "insert into environments (id, name, repo, setup, status, sprite_name) values ('env_2', 'e', 'o/r', '', 'ready', 's')",
    ),
  ).toThrow(/UNIQUE constraint failed: environments.name/);
});

test("created_at is stamped as UTC ISO-8601 and rejects any other form", () => {
  migrate(db);
  seedRun();
  for (const table of ["environments", "agents", "runs"]) {
    const at = db.$client
      .prepare(`select created_at from ${table}`)
      .pluck()
      .get();
    expect(new Date(at as string).toISOString()).toBe(at);
    expect(() =>
      run(`update ${table} set created_at = '2026-10-29 12:00:00'`),
    ).toThrow(/CHECK constraint failed/);
  }
  expect(() =>
    run(
      "insert into webhooks (id, url, event_types, created_at) values ('wh_1', 'https://x', '[\"run.started\"]', 'yesterday')",
    ),
  ).toThrow(/CHECK constraint failed/);
});

test("drizzle inserts stamp created_at without the caller passing it", () => {
  migrate(db);
  db.insert(webhooks)
    .values({
      id: "wh_1" as WebhookId,
      url: "https://x",
      eventTypes: ["run.started"],
    })
    .run();
  const [row] = db.select().from(webhooks).all();
  expect(row?.createdAt).toMatch(/Z$/);
});

const seedDelivery = () => {
  seedRun();
  insertEvent();
  run(
    "insert into webhooks (id, url, event_types) values ('wh_1', 'https://x', '[\"run.started\"]')",
  );
};

const insertDelivery = (...extra: [column: string, value: unknown][]) =>
  run(
    `insert into webhook_deliveries (webhook_id, event_id, status, next_attempt_at${extra.map(([c]) => `, ${c}`).join("")}) values ('wh_1', 1, 'pending', '2026-10-29T12:00:00.000Z'${extra.map(() => ", ?").join("")})`,
    ...extra.map(([, v]) => v),
  );

test("an event is delivered at most once per webhook", () => {
  migrate(db);
  seedDelivery();
  insertDelivery();
  expect(() => insertDelivery()).toThrow(
    /UNIQUE constraint failed: webhook_deliveries.webhook_id, webhook_deliveries.event_id/,
  );
});

test("deleting a webhook drops its deliveries; an event with deliveries can't be deleted", () => {
  migrate(db);
  seedDelivery();
  insertDelivery();
  expect(() => run("delete from events")).toThrow(
    /FOREIGN KEY constraint failed/,
  );
  run("delete from webhooks");
  expect(count("webhook_deliveries")).toBe(0);
});

test("delivery columns reject values outside their contract", () => {
  migrate(db);
  seedDelivery();
  insertDelivery();
  const set = (assignment: string, value: unknown) =>
    run(`update webhook_deliveries set ${assignment} = ?`, value);
  for (const status of deliveryStatuses)
    expect(() => set("status", status)).not.toThrow();
  expect(() => set("status", "retrying")).toThrow(/CHECK constraint failed/);
  expect(() => set("attempts", -1)).toThrow(/CHECK constraint failed/);
  expect(() => set("next_attempt_at", "2026-10-29 12:00:00")).toThrow(
    /CHECK constraint failed/,
  );
  expect(() => set("last_status", 503)).not.toThrow();
  expect(() => set("last_status", 0)).toThrow(/CHECK constraint failed/);
  expect(() => set("last_error", "x".repeat(1000))).not.toThrow();
  expect(() => set("last_error", "x".repeat(1001))).toThrow(
    /CHECK constraint failed/,
  );
});

test("a drizzle insert starts a delivery at zero attempts with a stamped created_at", () => {
  migrate(db);
  seedDelivery();
  db.insert(webhookDeliveries)
    .values({
      webhookId: "wh_1" as WebhookId,
      eventId: 1,
      status: "pending",
      nextAttemptAt: "2026-10-29T12:00:00.000Z",
    })
    .run();
  const [row] = db.select().from(webhookDeliveries).all();
  expect(row).toMatchObject({ attempts: 0, lastStatus: null, lastError: null });
  expect(row?.createdAt).toMatch(/Z$/);
});

test("the due-pending scan is served by the status, next_attempt_at index", () => {
  migrate(db);
  const plan = db.$client
    .prepare(
      "explain query plan select id from webhook_deliveries where status = 'pending' and next_attempt_at <= ? order by next_attempt_at",
    )
    .all("2026-10-29T12:00:00.000Z") as { detail: string }[];
  expect(plan.map((p) => p.detail).join("\n")).toMatch(
    /USING (COVERING )?INDEX webhook_deliveries_status_next_attempt_at \(status=\? AND next_attempt_at<\?\)/,
  );
});

test("migrating a populated 0002 file adds an empty deliveries table and keeps every row", () => {
  migrateThrough("0002_remarkable_bishop");
  seedDelivery();

  migrate(db);

  for (const table of ["events", "webhooks"]) expect(count(table)).toBe(1);
  expect(count("webhook_deliveries")).toBe(0);
});

const question = (id: string) =>
  JSON.stringify({ kind: "question", requestId: id, prompt: "which branch?" });

const insertRequest = (id: string, request = question(id), kind = "question") =>
  run(
    "insert into run_requests (id, run_id, kind, request) values (?, 'run_1', ?, ?)",
    id,
    kind,
    request,
  );

const decide = (id: string, decision: unknown, decidedAt: unknown) =>
  run(
    "update run_requests set decision = ?, decided_at = ? where id = ?",
    decision,
    decidedAt,
    id,
  );

const answer = (id: string) =>
  JSON.stringify({ requestId: id, decision: "answer", answer: "main" });

test("a run has at most one undecided request; deciding it frees the slot", () => {
  migrate(db);
  seedRun();
  insertRequest("req_1");
  expect(() => insertRequest("req_2")).toThrow(
    /UNIQUE constraint failed: run_requests.run_id/,
  );
  decide("req_1", answer("req_1"), "2026-10-29T12:00:00.000Z");
  expect(() => insertRequest("req_2")).not.toThrow();
});

test("decision and decided_at are set together, and the decision names its request", () => {
  migrate(db);
  seedRun();
  insertRequest("req_1");
  expect(() => decide("req_1", answer("req_1"), null)).toThrow(
    /CHECK constraint failed: run_requests_decided/,
  );
  expect(() => decide("req_1", null, "2026-10-29T12:00:00.000Z")).toThrow(
    /CHECK constraint failed: run_requests_decided/,
  );
  expect(() =>
    decide("req_1", answer("req_other"), "2026-10-29T12:00:00.000Z"),
  ).toThrow(/CHECK constraint failed: run_requests_decision/);
  expect(() => decide("req_1", "not json", "2026-10-29T12:00:00.000Z")).toThrow(
    /CHECK constraint failed: run_requests_decision/,
  );
  expect(() => decide("req_1", answer("req_1"), "2026-10-29 12:00")).toThrow(
    /CHECK constraint failed: run_requests_decided_at/,
  );
});

test("a request's kind and id match its stored PendingRequest", () => {
  migrate(db);
  seedRun();
  const approval = JSON.stringify({
    kind: "approval",
    requestId: "req_1",
    toolName: "Bash",
    toolSummary: "rm -rf build",
  });
  const valid = { question: question("req_1"), approval };
  for (const kind of requestKinds) {
    expect(() => insertRequest("req_1", valid[kind], kind)).not.toThrow();
    run("delete from run_requests");
  }
  expect(() => insertRequest("req_1", approval, "question")).toThrow(
    /CHECK constraint failed: run_requests_request/,
  );
  expect(() => insertRequest("req_1", question("req_2"))).toThrow(
    /CHECK constraint failed: run_requests_request/,
  );
  expect(() => insertRequest("req_1", "[]")).toThrow(
    /CHECK constraint failed: run_requests_request/,
  );
  expect(() => insertRequest("req_1", question("req_1"), "bogus")).toThrow(
    /CHECK constraint failed/,
  );
});

test("a request needs an existing run, and pins the run against deletion", () => {
  migrate(db);
  seedRun();
  expect(() =>
    run(
      "insert into run_requests (id, run_id, kind, request) values ('req_1', 'run_missing', 'question', ?)",
      question("req_1"),
    ),
  ).toThrow(/FOREIGN KEY constraint failed/);
  insertRequest("req_1");
  expect(() => run("delete from runs")).toThrow(
    /FOREIGN KEY constraint failed/,
  );
});

test("drizzle round-trips the request and decision as parsed objects", () => {
  migrate(db);
  seedRun();
  const requestId = "req_1" as RequestId;
  db.insert(runRequests)
    .values({
      id: requestId,
      runId: "run_1" as RunId,
      kind: "approval",
      request: {
        kind: "approval",
        requestId,
        toolName: "Bash",
        toolSummary: "ls",
      },
    })
    .run();
  const [open] = db.select().from(runRequests).all();
  expect(open).toMatchObject({ decision: null, decidedAt: null });
  expect(open?.request).toEqual({
    kind: "approval",
    requestId,
    toolName: "Bash",
    toolSummary: "ls",
  });
  expect(open?.createdAt).toMatch(/Z$/);

  db.update(runRequests)
    .set({
      decision: { requestId, decision: "deny", reason: "no" },
      decidedAt: "2026-10-29T12:00:00.000Z",
    })
    .run();
  const [decided] = db.select().from(runRequests).all();
  expect(decided?.decision).toEqual({
    requestId,
    decision: "deny",
    reason: "no",
  });
});

test("the run's open request is found through the partial unique index", () => {
  migrate(db);
  const plan = db.$client
    .prepare(
      "explain query plan select * from run_requests where run_id = ? and decided_at is null",
    )
    .all("run_1") as { detail: string }[];
  expect(plan.map((p) => p.detail).join("\n")).toMatch(
    /USING INDEX run_requests_run_id_(open|decided_at) \(run_id=\?/,
  );
});

test("migrating a populated 0003 file adds an empty run_requests table and keeps every row", () => {
  migrateThrough("0003_nosy_miek");
  seedRun();
  insertEvent();

  migrate(db);

  for (const table of ["runs", "events"]) expect(count(table)).toBe(1);
  expect(count("run_requests")).toBe(0);
});

test("drizzle round-trips a run's rollup as a parsed object, null until set", () => {
  migrate(db);
  seedRun();
  const [before] = db.select().from(runs).all();
  expect(before?.rollup).toBeNull();

  const sha = "a".repeat(40);
  const rollup: RunRollup = {
    base: sha,
    run: {
      commits: [{ sha, subject: "fix" }],
      files: 2,
      added: 10,
      removed: 3,
    },
    cumulative: { commits: [], files: 0, added: 0, removed: 0 },
  };
  db.update(runs).set({ rollup }).run();
  const [after] = db.select().from(runs).all();
  expect(after?.rollup).toEqual(rollup);
});

test("migrating a populated 0004 file adds a null rollup to every run and keeps every row", () => {
  migrateThrough("0004_perpetual_hellion");
  seedRun();
  insertEvent();

  migrate(db);

  for (const table of ["runs", "events"]) expect(count(table)).toBe(1);
  expect(db.$client.prepare("select rollup from runs").get()).toEqual({
    rollup: null,
  });
});

const insertSecret = (
  name: string,
  kind: string,
  connector: string | null,
  sealed: boolean,
) =>
  run(
    "insert into secrets (env_id, name, kind, connector, ciphertext, nonce, key_version) values ('env_1', ?, ?, ?, ?, ?, ?)",
    name,
    kind,
    connector,
    sealed ? Buffer.from([1]) : null,
    sealed ? Buffer.from([2]) : null,
    sealed ? 1 : null,
  );

test("a value secret carries ciphertext, nonce and key version; a connector secret carries only its connector", () => {
  migrate(db);
  seedRun();
  expect(secretKinds).toEqual(["value", "plain", "connector"]);
  expect(() => insertSecret("A", "value", null, true)).not.toThrow();
  expect(() => insertSecret("P", "plain", null, true)).not.toThrow();
  expect(() => insertSecret("B", "connector", "github", false)).not.toThrow();

  for (const [kind, connector, sealed] of [
    ["value", null, false],
    ["value", "github", true],
    ["plain", null, false],
    ["plain", "github", true],
    ["connector", null, false],
    ["connector", "", false],
    ["connector", "github", true],
    ["bogus", null, true],
  ] as const) {
    expect(() => insertSecret("C", kind, connector, sealed)).toThrow(
      /CHECK constraint failed/,
    );
  }
  expect(() =>
    run(
      "insert into secrets (env_id, name, kind, connector, ciphertext, nonce, key_version) values ('env_1', 'D', 'value', null, x'01', null, 1)",
    ),
  ).toThrow(/CHECK constraint failed/);
});

test("secret names follow the env-var rule", () => {
  migrate(db);
  seedRun();
  for (const name of ["A", "_x", "API_KEY_2", "a1"])
    expect(() => insertSecret(name, "value", null, true)).not.toThrow();
  for (const name of ["", "1A", "A-B", "A B", "A.B", "\u00e9"])
    expect(() => insertSecret(name, "value", null, true)).toThrow(
      /CHECK constraint failed/,
    );
});

test("migrating a populated 0005 file keeps every secret as a value secret", () => {
  migrateThrough("0005_silky_changeling");
  seedRun();
  insertEvent();
  run(
    "insert into secrets (env_id, name, ciphertext, nonce, key_version) values ('env_1', 'K', x'0a', x'0b', 2)",
  );

  migrate(db);

  for (const table of ["environments", "runs", "events"])
    expect(count(table)).toBe(1);
  expect(db.$client.prepare("select * from secrets").all()).toEqual([
    {
      env_id: "env_1",
      name: "K",
      kind: "value",
      connector: null,
      ciphertext: Buffer.from([0x0a]),
      nonce: Buffer.from([0x0b]),
      key_version: 2,
    },
  ]);
});

const insertEnvVar = (
  name: string,
  expiresAt = "2026-10-30T12:00:00.000Z",
  keyVersion = 1,
) =>
  run(
    "insert into run_env_vars (run_id, name, ciphertext, nonce, key_version, expires_at) values ('run_1', ?, x'01', x'02', ?, ?)",
    name,
    keyVersion,
    expiresAt,
  );

test("a run's envVars are unique by name, follow the env-var rule, and need a positive key version and UTC expiry", () => {
  migrate(db);
  seedRun();
  expect(() => insertEnvVar("TOKEN")).not.toThrow();
  expect(() => insertEnvVar("TOKEN")).toThrow(/UNIQUE constraint failed/);
  for (const name of ["", "1A", "A-B"])
    expect(() => insertEnvVar(name)).toThrow(/CHECK constraint failed/);
  expect(() => insertEnvVar("K0", undefined, 0)).toThrow(
    /CHECK constraint failed/,
  );
  expect(() => insertEnvVar("K1", "2026-10-30 12:00:00")).toThrow(
    /CHECK constraint failed/,
  );
  expect(() =>
    run(
      "insert into run_env_vars (run_id, name, ciphertext, nonce, key_version, expires_at) values ('run_missing', 'X', x'01', x'02', 1, '2026-10-30T12:00:00Z')",
    ),
  ).toThrow(/FOREIGN KEY constraint failed/);
});

test("drizzle round-trips an envVar with a stamped created_at", () => {
  migrate(db);
  seedRun();
  db.insert(runEnvVars)
    .values({
      runId: "run_1" as RunId,
      name: "TOKEN",
      ciphertext: Buffer.from([1]),
      nonce: Buffer.from([2]),
      keyVersion: 1,
      expiresAt: "2026-10-30T12:00:00.000Z",
    })
    .run();
  const [row] = db.select().from(runEnvVars).all();
  expect(row).toMatchObject({
    runId: "run_1",
    name: "TOKEN",
    ciphertext: Buffer.from([1]),
    keyVersion: 1,
  });
  expect(row?.createdAt).toMatch(/Z$/);
});

test("deleting a run drops its envVars", () => {
  migrate(db);
  seedRun();
  insertEnvVar("TOKEN");
  run("delete from runs where id = 'run_1'");
  expect(count("run_env_vars")).toBe(0);
});

test("the expiry purge scan is served by the expires_at index", () => {
  migrate(db);
  const plan = db.$client
    .prepare(
      "explain query plan delete from run_env_vars where expires_at <= ?",
    )
    .all("2026-10-30T12:00:00.000Z")
    .map((r) => (r as { detail: string }).detail)
    .join("\n");
  expect(plan).toMatch(/USING (COVERING )?INDEX run_env_vars_expires_at/);
});

test("a run's secret_names audit round-trips through drizzle and is null on migrated runs", () => {
  migrateThrough("0005_silky_changeling");
  seedRun();
  migrate(db);
  const [before] = db.select().from(runs).all();
  expect(before?.secretNames).toBeNull();

  db.update(runs)
    .set({ secretNames: ["GITHUB_TOKEN", "API_KEY"] })
    .run();
  const [after] = db.select().from(runs).all();
  expect(after?.secretNames).toEqual(["GITHUB_TOKEN", "API_KEY"]);
});

const planOf = (stmt: string, ...params: unknown[]) =>
  (
    db.$client.prepare(`explain query plan ${stmt}`).all(...params) as {
      detail: string;
    }[]
  )
    .map((p) => p.detail)
    .join("\n");

const PRUNE_CUTOFF = "2026-10-23T12:00:00.000Z";

test("the claude.* prune finds old rows through the partial ts index", () => {
  migrate(db);
  expect(
    planOf(
      "select id from events where type glob 'claude.*' and ts < ?",
      PRUNE_CUTOFF,
    ),
  ).toMatch(/USING (COVERING )?INDEX events_claude_ts \(ts<\?\)/);
});

test("the heartbeat prune finds old rows through the partial ts index", () => {
  migrate(db);
  expect(
    planOf(
      "select id from events where type = 'runner.heartbeat' and ts < ?",
      PRUNE_CUTOFF,
    ),
  ).toMatch(/USING (COVERING )?INDEX events_heartbeat_ts \(ts<\?\)/);
});

test("deleting deliveries by event finds them through the event_id index", () => {
  migrate(db);
  expect(
    planOf(
      "delete from webhook_deliveries where event_id in (select id from events where type glob 'claude.*' and ts < ?)",
      PRUNE_CUTOFF,
    ),
  ).toMatch(
    /USING (COVERING )?INDEX webhook_deliveries_event_id \(event_id=\?\)/,
  );
});

test("migrating a populated 0006 file keeps every event and delivery, and never reuses a deleted event id", () => {
  migrateThrough("0006_sweet_madame_hydra");
  seedDelivery();
  insertDelivery();
  const tail = insertEvent();
  run("delete from events where id = ?", tail);

  migrate(db);

  expect(count("events")).toBe(1);
  expect(count("webhook_deliveries")).toBe(1);
  expect(insertEvent()).toBeGreaterThan(tail);
});

test("migrating a 0006 file drops run.progress events and their deliveries, keeps the rest, and never reuses the dropped id", () => {
  migrateThrough("0006_sweet_madame_hydra");
  seedDelivery();
  insertDelivery();
  const progress = insertEvent("run.progress");
  run(
    "insert into webhook_deliveries (webhook_id, event_id, status, next_attempt_at) values ('wh_1', ?, 'pending', '2026-10-29T12:00:00.000Z')",
    progress,
  );

  migrate(db);

  expect(db.$client.prepare("select id, type from events").all()).toEqual([
    { id: 1, type: "run.started" },
  ]);
  expect(
    db.$client.prepare("select event_id from webhook_deliveries").all(),
  ).toEqual([{ event_id: 1 }]);
  expect(insertEvent()).toBeGreaterThan(progress);
});

test("migrating a populated 0010 file keeps every event id, payload and delivery, and never reuses a deleted tail id", () => {
  migrateThrough("0010_fixed_gladiator");
  seedDelivery();
  insertDelivery();
  run(
    "insert into events (run_id, ts, type, payload) values ('run_1', '2026-10-29T12:00:01.000Z', 'claude.Message', ?)",
    JSON.stringify({ text: "hi", n: 2 }),
  );
  run(
    "insert into webhook_deliveries (webhook_id, event_id, status, next_attempt_at, attempts, last_status) values ('wh_1', 2, 'delivered', '2026-10-29T12:00:00.000Z', 1, 200)",
  );
  const tail = insertEvent();
  run("delete from events where id = ?", tail);
  const eventsBefore = db.$client
    .prepare("select * from events order by id")
    .all();
  const deliveriesBefore = db.$client
    .prepare("select * from webhook_deliveries order by id")
    .all();

  migrate(db);

  expect(db.$client.prepare("select * from events order by id").all()).toEqual(
    eventsBefore,
  );
  expect(
    // every column but last_attempt_at, which 0023 added
    db.$client
      .prepare(
        "select id, webhook_id, event_id, status, attempts, next_attempt_at, last_status, last_error, created_at from webhook_deliveries order by id",
      )
      .all(),
  ).toEqual(deliveriesBefore);
  expect(insertEvent("run.probed")).toBe(tail + 1);
  expect(
    db.$client
      .prepare(
        "select name from sqlite_schema where type = 'index' and tbl_name in ('events', 'webhook_deliveries') and sql is not null order by name",
      )
      .pluck()
      .all(),
  ).toEqual([
    "events_claude_ts",
    "events_heartbeat_ts",
    "events_run_id_id",
    "events_run_id_type_id",
    "webhook_deliveries_event_id",
    "webhook_deliveries_status_next_attempt_at",
    "webhook_deliveries_webhook_id_event_id",
    "webhook_deliveries_webhook_id_last_attempt_at",
    "webhook_deliveries_webhook_id_status_last_attempt_at",
  ]);
  // 0040's index, in the column order its seek on (webhook_id, status, last_attempt_at) needs
  expect(
    db.$client
      .prepare(
        "select name from pragma_index_info('webhook_deliveries_webhook_id_status_last_attempt_at') order by seqno",
      )
      .pluck()
      .all(),
  ).toEqual(["webhook_id", "status", "last_attempt_at"]);
});

test("an agent round-trips with and without a remoteBranch", () => {
  migrate(db);
  seedRun();
  db.insert(agents)
    .values({
      id: "agt_2" as AgentId,
      envId: "env_1" as EnvironmentId,
      branch: "claude/agt_2",
      status: "idle",
      remoteBranch: "feature/login",
    })
    .run();

  const remoteBranches = db
    .select({ id: agents.id, remoteBranch: agents.remoteBranch })
    .from(agents)
    .orderBy(agents.id)
    .all();
  expect(remoteBranches).toEqual([
    { id: "agt_1", remoteBranch: null },
    { id: "agt_2", remoteBranch: "feature/login" },
  ]);
});

test("migrating a populated 0008 file adds remote_branch as NULL and keeps every agent and run", () => {
  migrateThrough("0008_fearless_stardust");
  seedRun();

  migrate(db);

  expect(
    db.$client.prepare("select id, remote_branch from agents").all(),
  ).toEqual([{ id: "agt_1", remote_branch: null }]);
  expect(count("runs")).toBe(1);
});

test("migrating a populated 0036 file adds the pull request columns as NULL and keeps every agent and run", () => {
  migrateThrough("0036_friendly_scalphunter");
  seedRun();

  migrate(db);

  expect(
    db.$client
      .prepare(
        "select id, pr_number, pr_url, pr_title, pr_state, pr_closed_at, pr_looked_up_at from agents",
      )
      .all(),
  ).toEqual([
    {
      id: "agt_1",
      pr_number: null,
      pr_url: null,
      pr_title: null,
      pr_state: null,
      pr_closed_at: null,
      pr_looked_up_at: null,
    },
  ]);
  expect(count("runs")).toBe(1);
});

test("an agent's pull request and its last-known state round-trip", () => {
  migrate(db);
  seedRun();
  db.update(agents)
    .set({
      prNumber: 42,
      prUrl: "https://github.com/o/r/pull/42",
      prTitle: "Add login",
      prState: "merged",
      prClosedAt: "2026-12-12T10:00:00.000Z",
      prLookedUpAt: "2026-12-12T11:00:00.000Z",
    })
    .run();

  expect(
    db
      .select({
        prNumber: agents.prNumber,
        prUrl: agents.prUrl,
        prTitle: agents.prTitle,
        prState: agents.prState,
        prClosedAt: agents.prClosedAt,
        prLookedUpAt: agents.prLookedUpAt,
      })
      .from(agents)
      .all(),
  ).toEqual([
    {
      prNumber: 42,
      prUrl: "https://github.com/o/r/pull/42",
      prTitle: "Add login",
      prState: "merged",
      prClosedAt: "2026-12-12T10:00:00.000Z",
      prLookedUpAt: "2026-12-12T11:00:00.000Z",
    },
  ]);
});

const seedKey = (id = "key_1", hash = "a".repeat(64)) =>
  run(
    "insert into api_keys (id, name, key_hash, role, environment_ids) values (?, 'ci', ?, 'runs', '[\"env_1\"]')",
    id,
    hash,
  );

test("api keys hold a unique hash, a known role, an environment id array and UTC revoked/last-used stamps", () => {
  migrate(db);
  seedKey();
  expect(() => seedKey("key_2")).toThrow(/UNIQUE constraint failed/);
  run(
    "insert into api_keys (id, name, key_hash, role, environment_ids) values ('key_3', 'root', 'b', 'admin', '[]')",
  );
  const rejects = (stmt: string, error: RegExp) =>
    expect(() => run(stmt)).toThrow(error);
  rejects("update api_keys set role = 'owner'", /CHECK constraint failed/);
  rejects(
    "update api_keys set environment_ids = '{}'",
    /CHECK constraint failed/,
  );
  rejects("update api_keys set environment_ids = null", /NOT NULL/);
  rejects("update api_keys set name = null", /NOT NULL/);
  rejects(
    "update api_keys set revoked_at = '2026-11-12 10:00:00'",
    /CHECK constraint failed/,
  );
  rejects(
    "update api_keys set last_used_at = 'yesterday'",
    /CHECK constraint failed/,
  );
  expect(() =>
    run(
      "update api_keys set revoked_at = '2026-11-12T10:00:00.000Z', last_used_at = '2026-11-12T09:00:00.000Z' where id = 'key_1'",
    ),
  ).not.toThrow();
});

test("an agent or webhook's owner key must exist, and null means an admin created it", () => {
  migrate(db);
  seedRun();
  seedKey();
  run("update agents set owner_key_id = 'key_1'");
  expect(() => run("update agents set owner_key_id = 'key_nope'")).toThrow(
    /FOREIGN KEY constraint failed/,
  );
  run(
    "insert into webhooks (id, url, event_types, owner_key_id) values ('whk_1', 'https://x.test', '[\"run.started\"]', 'key_1')",
  );
  expect(() =>
    run(
      "insert into webhooks (id, url, event_types, owner_key_id) values ('whk_2', 'https://x.test', '[\"run.started\"]', 'key_nope')",
    ),
  ).toThrow(/FOREIGN KEY constraint failed/);
  run(
    "insert into webhooks (id, url, event_types) values ('whk_3', 'https://x.test', '[\"run.started\"]')",
  );
  expect(
    db
      .select({ id: webhooks.id, ownerKeyId: webhooks.ownerKeyId })
      .from(webhooks)
      .orderBy(webhooks.id)
      .all(),
  ).toEqual([
    { id: "whk_1", ownerKeyId: "key_1" },
    { id: "whk_3", ownerKeyId: null },
  ]);
});

test("a key's agents are found through the owner_key_id index", () => {
  migrate(db);
  const plan = db.$client
    .prepare(
      "explain query plan select id from agents where owner_key_id = 'key_1'",
    )
    .all() as { detail: string }[];
  expect(plan.map((p) => p.detail).join("\n")).toMatch(
    /USING (COVERING )?INDEX agents_owner_key_id/,
  );
});

test("migrating a populated 0012 file adds owner_key_id as NULL and keeps every agent, run, webhook and delivery", () => {
  migrateThrough("0012_funny_lady_mastermind");
  seedRun();
  const eventId = insertEvent();
  run(
    "insert into webhooks (id, url, event_types) values ('whk_1', 'https://x.test', '[\"run.started\"]')",
  );
  run(
    "insert into webhook_deliveries (webhook_id, event_id, status, next_attempt_at) values ('whk_1', ?, 'pending', '2026-11-12T00:00:00Z')",
    eventId,
  );

  migrate(db);

  expect(
    db.$client.prepare("select id, owner_key_id from agents").all(),
  ).toEqual([{ id: "agt_1", owner_key_id: null }]);
  expect(
    db.$client.prepare("select id, owner_key_id from webhooks").all(),
  ).toEqual([{ id: "whk_1", owner_key_id: null }]);
  expect(count("runs")).toBe(1);
  expect(count("webhook_deliveries")).toBe(1);
  expect(count("api_keys")).toBe(0);
});

const sealedRow = () => [
  "whk_std",
  "https://b.test",
  '["run.started"]',
  "standard",
  Buffer.from([0x00, 0x01, 0x02, 0xff, 0x00, 0x80]),
  Buffer.from([9, 0, 9, 0, 0, 0, 0, 0, 0, 0, 0, 0]),
  3,
  '["env_1"]',
  "2026-02-01T00:00:00.000Z",
  "key_1",
];

const insertWebhook = (values: unknown[]) =>
  run(
    "insert into webhooks (id, url, event_types, format, secret_ciphertext, secret_nonce, secret_key_version, environment_ids, created_at, owner_key_id) values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
    ...values,
  );

const webhookColumns = () =>
  db.$client
    .prepare(
      "select id, url, event_types, format, hex(secret_ciphertext) as ciphertext, typeof(secret_ciphertext) as ciphertext_type, hex(secret_nonce) as nonce, secret_key_version, typeof(secret_key_version) as key_version_type, environment_ids, created_at, owner_key_id from webhooks order by id",
    )
    .all();

test("migrating a populated 0015 file keeps a sealed webhook's columns byte for byte and its delivery, then takes openbot and still cascades", () => {
  migrateThrough("0015_absent_the_hood");
  seedRun();
  seedKey();
  const eventId = insertEvent();
  insertWebhook(sealedRow());
  insertWebhook([
    "whk_sky",
    "https://a.test",
    '["run.started"]',
    "sky",
    null,
    null,
    null,
    null,
    "2026-01-01T00:00:00.123Z",
    null,
  ]);
  for (const id of ["whk_std", "whk_sky"]) {
    run(
      "insert into webhook_deliveries (webhook_id, event_id, status, next_attempt_at, attempts, last_status) values (?, ?, 'pending', '2026-11-12T00:00:00.000Z', 2, 500)",
      id,
      eventId,
    );
  }
  const webhooksBefore = webhookColumns();
  const deliveriesBefore = db.$client
    .prepare("select * from webhook_deliveries order by id")
    .all();

  migrate(db);

  expect(webhookColumns()).toEqual(webhooksBefore);
  expect(webhookColumns()[1]).toEqual({
    id: "whk_std",
    url: "https://b.test",
    event_types: '["run.started"]',
    format: "standard",
    ciphertext: "000102FF0080",
    ciphertext_type: "blob",
    nonce: "090009000000000000000000",
    secret_key_version: 3,
    key_version_type: "integer",
    environment_ids: '["env_1"]',
    created_at: "2026-02-01T00:00:00.000Z",
    owner_key_id: "key_1",
  });
  expect(
    // every column but last_attempt_at, which 0023 added
    db.$client
      .prepare(
        "select id, webhook_id, event_id, status, attempts, next_attempt_at, last_status, last_error, created_at from webhook_deliveries order by id",
      )
      .all(),
  ).toEqual(deliveriesBefore);
  expect(deliveriesBefore).toHaveLength(2);

  insertWebhook(
    sealedRow().map((v, i) => (i === 0 ? "whk_ob" : i === 3 ? "openbot" : v)),
  );
  expect(() =>
    insertWebhook(
      sealedRow().map((v, i) => (i === 0 ? "whk_bad" : i === 3 ? "bogus" : v)),
    ),
  ).toThrow(/CHECK constraint failed/);

  run("delete from webhooks where id = 'whk_std'");
  expect(
    db.$client.prepare("select webhook_id from webhook_deliveries").all(),
  ).toEqual([{ webhook_id: "whk_sky" }]);
});

test("migrating a populated 0017 file keeps every event, id, index and remaining CHECK, drops the type list, and never reuses a deleted tail id", () => {
  migrateThrough("0017_plain_ultimatum");
  seedDelivery();
  insertDelivery();
  run(
    "insert into events (run_id, ts, type, payload) values ('run_1', '2026-10-29T12:00:01.000Z', 'claude.Message', ?)",
    JSON.stringify({ text: "hi", n: 2 }),
  );
  const tail = insertEvent("runner.heartbeat");
  run("delete from events where id = ?", tail);
  expect(() => insertEvent("run.brand_new")).toThrow(
    /CHECK constraint failed: events_type/,
  );
  const eventsBefore = db.$client
    .prepare("select * from events order by id")
    .all();
  const deliveriesBefore = db.$client
    .prepare("select * from webhook_deliveries order by id")
    .all();
  const seq = () =>
    db.$client
      .prepare("select seq from sqlite_sequence where name = 'events'")
      .pluck()
      .get();
  const seqBefore = seq();
  expect(seqBefore).toBe(tail);

  migrate(db);

  expect(eventsBefore).toHaveLength(2);
  expect(db.$client.prepare("select * from events order by id").all()).toEqual(
    eventsBefore,
  );
  expect(
    // every column but last_attempt_at, which 0023 added
    db.$client
      .prepare(
        "select id, webhook_id, event_id, status, attempts, next_attempt_at, last_status, last_error, created_at from webhook_deliveries order by id",
      )
      .all(),
  ).toEqual(deliveriesBefore);
  expect(seq()).toBe(seqBefore);
  expect(
    db.$client
      .prepare(
        "select name from sqlite_schema where type = 'index' and tbl_name = 'events' and sql is not null order by name",
      )
      .pluck()
      .all(),
  ).toEqual([
    "events_claude_ts",
    "events_heartbeat_ts",
    "events_run_id_id",
    "events_run_id_type_id",
  ]);
  expect(
    planOf(
      "select id from events where type glob 'claude.*' and ts < ?",
      PRUNE_CUTOFF,
    ),
  ).toMatch(/INDEX events_claude_ts/);
  expect(
    planOf(
      "select id from events where type = 'runner.heartbeat' and ts < ?",
      PRUNE_CUTOFF,
    ),
  ).toMatch(/INDEX events_heartbeat_ts/);
  expect(() =>
    run("update events set ts = '2026-10-29 12:00:00' where id = 1"),
  ).toThrow(/CHECK constraint failed: events_ts/);
  expect(() => run("update events set payload = '[]' where id = 1")).toThrow(
    /CHECK constraint failed: events_payload/,
  );
  expect(() =>
    run(
      "insert into events (run_id, ts, type, payload) values ('run_missing', '2026-10-29T12:00:00.000Z', 'run.started', '{}')",
    ),
  ).toThrow(/FOREIGN KEY constraint failed/);
  expect(insertEvent("run.brand_new")).toBe(tail + 1);
});

test("migrating a populated 0029 file adds a null owner to every environment, and owner takes text", () => {
  migrateThrough("0029_lean_nomad");
  seedRun();

  migrate(db);

  expect(
    db.$client.prepare("select owner from environments").pluck().get(),
  ).toBeNull();
  run("update environments set owner = 'Ada Lovelace' where id = 'env_1'");
  expect(
    db.$client.prepare("select owner from environments").pluck().get(),
  ).toBe("Ada Lovelace");
});

test("migrating a populated 0030 file stamps each environment's status_changed_at and each weight's updated_at with its created_at, and keeps every column and child row through the rebuilds", () => {
  migrateThrough("0030_real_sir_ram");
  seedRun();
  run(
    "insert into webhooks (id, url, event_types) values ('wh_1', 'https://x', '[\"run.started\"]')",
  );
  run(
    `update environments set base = 'b', checkpoint_id = 'cp', claude_credential = 'pool', claude_pool = '["a"]',
      runtime = 'codex', owner = 'Ada', health = 'unreachable', health_error = 'e', health_at = '2026-10-29T11:30:00.000Z',
      webhook_id = 'wh_1', failure_step = 'setup', failure_stderr = 'x', created_at = '2026-10-29T11:00:00.000Z'`,
  );
  run(
    "insert into secrets (env_id, name, kind, connector) values ('env_1', 'GH', 'connector', 'github')",
  );
  run(
    "insert into claude_weights (credential, weight, created_at) values ('work', 5, '2026-10-30T09:00:00.000Z')",
  );
  const envBefore = db.$client.prepare("select * from environments").all();
  // every column is set, so the comparison below can't pass on a column the rebuild dropped
  expect(Object.values(envBefore[0] as object)).not.toContain(null);

  migrate(db);

  expect(db.$client.prepare("select * from environments").all()).toEqual(
    envBefore.map((row) => ({
      ...(row as object),
      status_changed_at: "2026-10-29T11:00:00.000Z",
      memory_mb: null,
      sprites: "v1",
      memory_gb: null,
      cpus: null,
      isolation: "shared",
      codex_account: null,
    })),
  );
  expect(db.$client.prepare("select * from claude_weights").all()).toEqual([
    {
      credential: "work",
      weight: 5,
      created_at: "2026-10-30T09:00:00.000Z",
      updated_at: "2026-10-30T09:00:00.000Z",
    },
  ]);
  expect([count("agents"), count("runs"), count("secrets")]).toEqual([1, 1, 1]);
  expect(db.$client.pragma("foreign_key_check")).toEqual([]);
  expect(
    db.$client
      .prepare(
        "select name from sqlite_schema where type = 'index' and tbl_name = 'environments' and sql is not null",
      )
      .pluck()
      .all(),
  ).toEqual(["environments_name"]);
});

test("status_changed_at and updated_at are stamped as UTC ISO-8601 on insert, take a new time, and reject any other form", () => {
  migrate(db);
  seedRun();
  run("insert into claude_weights (credential, weight) values ('work', 5)");
  db.insert(claudeWeights).values({ credential: "home", weight: 2 }).run();
  const stamps = [
    ...db.$client
      .prepare("select status_changed_at from environments")
      .pluck()
      .all(),
    ...db.$client
      .prepare("select updated_at from claude_weights")
      .pluck()
      .all(),
  ];
  expect(stamps).toHaveLength(3);
  for (const at of stamps)
    expect(new Date(at as string).toISOString()).toBe(at);

  for (const [table, column] of [
    ["environments", "status_changed_at"],
    ["claude_weights", "updated_at"],
  ]) {
    run(`update ${table} set ${column} = '2026-12-07T10:00:00.000Z'`);
    expect(() =>
      run(`update ${table} set ${column} = '2026-12-07 10:00:00'`),
    ).toThrow(/CHECK constraint failed/);
    expect(() => run(`update ${table} set ${column} = null`)).toThrow(
      /NOT NULL constraint failed/,
    );
  }
});

test("migrating a populated 0031 file adds an empty claude_pool table and keeps every row", () => {
  migrateThrough("0031_luxuriant_gamora");
  seedRun();
  run("insert into claude_weights (credential, weight) values ('work', 5)");
  const before = ["environments", "agents", "runs", "claude_weights"].map(
    (table) => db.$client.prepare(`select * from ${table}`).all(),
  );

  migrate(db);

  expect(count("claude_pool")).toBe(0);
  expect(count("codex_accounts")).toBe(0);
  // the columns later migrations add, at their defaults: no memory limit of its own and no pull request, as before
  const [envs, agentRows, ...rest] = [
    "environments",
    "agents",
    "runs",
    "claude_weights",
  ].map((table) => db.$client.prepare(`select * from ${table}`).all());
  expect([envs, agentRows, ...rest]).toEqual([
    (before[0] as object[]).map((row) => ({
      ...row,
      memory_mb: null,
      sprites: "v1",
      memory_gb: null,
      cpus: null,
      isolation: "shared",
      codex_account: null,
    })),
    (before[1] as object[]).map((row) => ({
      ...row,
      pr_number: null,
      pr_url: null,
      pr_title: null,
      pr_state: null,
      pr_closed_at: null,
      pr_looked_up_at: null,
      session_codex_auth: null,
    })),
    (before[2] as object[]).map((row) => ({ ...row, codex_auth: null })),
    ...before.slice(3),
  ]);
});

test("claude_pool holds one row at most, and its id is 1", () => {
  migrate(db);
  db.insert(claudePool).values({ id: 1, exhaustFirst: true }).run();

  expect(() => run("insert into claude_pool (id) values (1)")).toThrow(
    /UNIQUE constraint failed/,
  );
  expect(() => run("insert into claude_pool (id) values (2)")).toThrow(
    /CHECK constraint failed/,
  );
  expect(() =>
    db.insert(claudePool).values({ id: 2, exhaustFirst: true }).run(),
  ).toThrow(/CHECK constraint failed/);
  expect(count("claude_pool")).toBe(1);
});

test("exhaustFirst round-trips through drizzle as a boolean, defaults off, and the column takes only 0 or 1", () => {
  migrate(db);
  db.insert(claudePool).values({ id: 1 }).run();
  expect(db.select().from(claudePool).get()?.exhaustFirst).toBe(false);

  db.update(claudePool).set({ exhaustFirst: true }).run();
  expect(db.select().from(claudePool).get()?.exhaustFirst).toBe(true);
  expect(
    db.$client.prepare("select exhaust_first from claude_pool").pluck().get(),
  ).toBe(1);

  for (const bad of [2, -1])
    expect(() => run("update claude_pool set exhaust_first = ?", bad)).toThrow(
      /CHECK constraint failed/,
    );
  expect(() => run("update claude_pool set exhaust_first = null")).toThrow(
    /NOT NULL constraint failed/,
  );
});

test("claude_pool's updated_at is stamped as UTC ISO-8601 on insert, takes a new time, and rejects any other form", () => {
  migrate(db);
  db.insert(claudePool).values({ id: 1 }).run();
  const at = db.select().from(claudePool).get()?.updatedAt;
  expect(new Date(at as string).toISOString()).toBe(at);

  db.update(claudePool).set({ updatedAt: "2026-12-07T10:00:00.000Z" }).run();
  expect(db.select().from(claudePool).get()?.updatedAt).toBe(
    "2026-12-07T10:00:00.000Z",
  );
  expect(() =>
    run("update claude_pool set updated_at = '2026-12-07 10:00:00'"),
  ).toThrow(/CHECK constraint failed/);
});

test("migrating a populated 0023 file keeps every run column and every child row through the runs rebuild, keeps the agent index, and takes queued", () => {
  migrateThrough("0023_tiny_madame_hydra");
  seedRun();
  run(
    `update runs set summary = 's', input_tokens = 100, output_tokens = 50, cost_usd = 0.25, turns = 3, duration_ms = 4200,
      rollup = '{"a":1}', secret_names = '["K"]', claude_credential = 'sub-a', retry_of = 'run_0',
      launch_ciphertext = ?, launch_nonce = ?, launch_key_version = 3, created_at = '2026-10-29T11:00:00.000Z'
      where id = 'run_1'`,
    Buffer.from([1, 2, 3]),
    Buffer.from([4, 5]),
  );
  for (const name of ["A", "B"]) {
    run(
      "insert into run_env_vars (run_id, name, ciphertext, nonce, key_version, expires_at, created_at) values ('run_1', ?, x'0a', x'0b', 1, '2026-10-29T13:00:00.000Z', '2026-10-29T11:00:00.000Z')",
      name,
    );
  }
  run(
    "insert into run_requests (id, run_id, kind, request) values ('req_1', 'run_1', 'question', '{\"kind\":\"question\",\"requestId\":\"req_1\"}')",
  );
  insertEvent();
  insertEvent("run.failed");
  const insertQueued = () =>
    run(
      "insert into runs (id, agent_id, status) values ('run_2', 'agt_1', 'queued')",
    );
  expect(insertQueued).toThrow(/CHECK constraint failed: runs_status/);
  const runBefore = db.$client.prepare("select * from runs").all();
  const envVarsBefore = db.$client
    .prepare("select * from run_env_vars order by name")
    .all();
  // every column is set, so the comparison below can't pass on a column the rebuild dropped
  expect(Object.values(runBefore[0] as object)).not.toContain(null);

  migrate(db);

  // Runs launched before 0025 and 0041 have no runtime or Codex account binding.
  expect(db.$client.prepare("select * from runs").all()).toEqual(
    runBefore.map((row) => ({
      ...(row as object),
      runtime: null,
      codex_auth: null,
    })),
  );
  expect(
    db.$client.prepare("select * from run_env_vars order by name").all(),
  ).toEqual(envVarsBefore);
  const children = [
    count("run_env_vars"),
    count("run_requests"),
    count("events"),
  ];
  expect(children).toEqual([2, 1, 2]);
  expect(db.$client.pragma("foreign_key_check")).toEqual([]);
  expect(
    db.$client
      .prepare(
        "select name from sqlite_schema where type = 'index' and tbl_name = 'runs' and sql is not null",
      )
      .pluck()
      .all(),
  ).toEqual(["runs_agent_id_created_at"]);

  // the rebuilt table takes queued, and the envVars' cascade still follows its runs
  insertQueued();
  run(
    "insert into run_env_vars (run_id, name, ciphertext, nonce, key_version, expires_at) values ('run_2', 'C', x'0a', x'0b', 1, '2026-10-29T13:00:00.000Z')",
  );
  run("delete from runs where id = 'run_2'");
  expect(count("run_env_vars")).toBe(2);
});

// a populated file as the previous release left it, ready to migrate
const staleFile = () => {
  migrateThrough("0017_plain_ultimatum");
  seedRun();
  for (let i = 0; i < 50; i++) insertEvent();
};

const tables = () =>
  db.$client.prepare("select name, sql from sqlite_schema order by name").all();

// bytes on disk of a table and its indexes, as a rebuild copies them
const bytesOf = (table: string) =>
  db.$client
    .prepare(
      "select coalesce(sum(pgsize), 0) from dbstat where name in (select name from sqlite_schema where tbl_name = ?)",
    )
    .pluck()
    .get(table) as number;

// 0031 rebuilds the first two and 0038 the secrets, so migrating any file older than them is charged for them
const environmentsAndWeights = () =>
  bytesOf("environments") + bytesOf("claude_weights") + bytesOf("secrets");

const freePageBytes = () =>
  (db.$client.pragma("freelist_count", { simple: true }) as number) *
  (db.$client.pragma("page_size", { simple: true }) as number);

// rebuilds of `copied` bytes in one transaction: all of it in the WAL, plus what the free pages can't absorb
const neededFor = (copied: number) =>
  copied + Math.max(0, copied - freePageBytes()) + MIGRATION_MARGIN_BYTES;

const insertEvents = (n: number) =>
  run(
    "insert into events (run_id, ts, type, payload) select 'run_1', '2026-10-29T12:00:00.000Z', 'run.started', json_object('t', hex(randomblob(1500))) from (with recursive n(i) as (select 1 union all select i + 1 from n where i < ?) select i from n)",
    n,
  );

const filler = (rows: number) => {
  run("create table filler (x text)");
  run(
    "insert into filler select hex(randomblob(2000)) from (with recursive n(i) as (select 1 union all select i + 1 from n where i < ?) select i from n)",
    rows,
  );
};

const mb = (bytes: number) => `${(bytes / 1024 / 1024).toFixed(1)} MB`;

const journalTags = () =>
  (
    JSON.parse(
      readFileSync(
        new URL("../drizzle/meta/_journal.json", import.meta.url),
        "utf8",
      ),
    ) as { entries: { tag: string }[] }
  ).entries.map((e) => e.tag);

test("migrate refuses when the volume can't hold the rebuild, and leaves the file untouched", () => {
  staleFile();
  const before = tables();
  // 0018 rebuilds events, 0024 runs, 0031 environments and claude_weights
  const needed = neededFor(
    bytesOf("events") + bytesOf("runs") + environmentsAndWeights(),
  );

  expect(() => migrate(db, { freeBytes: () => needed - 1 })).toThrow(
    /not enough free disk space/,
  );
  expect(tables()).toEqual(before);
  expect(count("events")).toBe(50);
});

test("the refusal names the pending migrations, the sizes in MB and the fix, on one line", () => {
  migrateThrough("0016_silly_jetstream");
  seedRun();
  insertEvents(200);
  const events = bytesOf("events");
  // events is rebuilt by 0017 and 0018, runs by 0024, environments and claude_weights by 0031
  const copied = 2 * events + bytesOf("runs") + environmentsAndWeights();
  const growth = Math.max(0, copied - freePageBytes());
  const needed = neededFor(copied);
  const free = needed - 1;

  let message = "";
  try {
    migrate(db, { freeBytes: () => free });
  } catch (err) {
    message = err instanceof Error ? err.message : String(err);
  }
  expect(message).toBe(
    `not enough free disk space to migrate ${path}: applying 0017_plain_ultimatum, 0018_mute_triathlon, 0019_absurd_eternals, 0020_windy_newton_destine, 0021_magical_klaw, 0022_aberrant_wolverine, 0023_tiny_madame_hydra, 0024_condemned_wild_pack, 0025_empty_bloodscream, 0026_empty_frog_thor, 0027_sleepy_ozymandias, 0028_chemical_lockheed, 0029_lean_nomad, 0030_real_sir_ram, 0031_luxuriant_gamora, 0032_amusing_lady_vermin, 0033_blushing_lady_mastermind, 0034_faithful_adam_destine, 0035_narrow_tigra, 0036_friendly_scalphunter, 0037_salty_monster_badoon, 0038_lethal_tiger_shark, 0039_brave_master_mold, 0040_curious_slyde, 0041_quiet_silver_sable needs ${mb(needed)} (${mb(copied)} of rebuilt tables in the WAL, ${mb(growth)} of file growth, ${mb(MIGRATION_MARGIN_BYTES)} margin) but ${mb(free)} is free; free space on the volume or extend it with fly volumes extend`,
  );
});

test("two pending rebuilds of one table are charged twice, since drizzle runs them in one transaction", () => {
  migrateThrough("0016_silly_jetstream");
  seedRun();
  insertEvents(200);
  const needed = neededFor(
    2 * bytesOf("events") + bytesOf("runs") + environmentsAndWeights(),
  );

  expect(() => migrate(db, { freeBytes: () => needed - 1 })).toThrow(
    /not enough free disk space/,
  );
  expect(() => migrate(db, { freeBytes: () => needed })).not.toThrow();
  expect(count("events")).toBe(200);
});

test("migrate counts free pages as room already in the file, so they shrink what it needs", () => {
  staleFile();
  insertEvents(400);
  filler(150);
  run("drop table filler");
  const events = bytesOf("events");
  // part of the copy, not all of it, fits in the free pages
  expect(freePageBytes()).toBeGreaterThan(0);
  expect(freePageBytes()).toBeLessThan(events);
  const copied = events + bytesOf("runs") + environmentsAndWeights();
  const needed = neededFor(copied);
  expect(needed).toBeLessThan(2 * copied + MIGRATION_MARGIN_BYTES);

  expect(() => migrate(db, { freeBytes: () => needed - 1 })).toThrow(
    /not enough free disk space/,
  );
  expect(() => migrate(db, { freeBytes: () => needed })).not.toThrow();
});

test("live data in tables no pending migration rebuilds isn't charged", () => {
  staleFile();
  filler(2000);
  const events = bytesOf("events");
  expect(bytesOf("filler")).toBeGreaterThan(10 * events);
  const needed = neededFor(events + bytesOf("runs") + environmentsAndWeights());

  expect(() => migrate(db, { freeBytes: () => needed })).not.toThrow();
  expect(count("filler")).toBe(2000);
});

test("migrate checkpoints a leftover WAL before reading free space, so its bytes count as free", () => {
  staleFile();
  const walSize = () => statSync(`${path}-wal`).size;
  expect(walSize()).toBeGreaterThan(0);
  let walWhenAsked = -1;

  migrate(db, {
    freeBytes: () => {
      walWhenAsked = walSize();
      return Number.MAX_SAFE_INTEGER;
    },
  });
  expect(walWhenAsked).toBe(0);
});

test("migrate returns the tags it applied, in order, and nothing on a second call", () => {
  const noRoom = { freeBytes: () => 0 };
  expect(migrate(db, noRoom)).toEqual(journalTags());
  expect(migrate(db, noRoom)).toEqual([]);
});

test("migrate on an older file returns only the migrations that were pending", () => {
  migrateThrough("0016_silly_jetstream");
  const tags = journalTags();
  expect(migrate(db, { freeBytes: () => Number.MAX_SAFE_INTEGER })).toEqual(
    tags.slice(tags.indexOf("0016_silly_jetstream") + 1),
  );
});

test("migrate passes when the volume has the room, and asks about the volume holding the file", () => {
  staleFile();
  const asked: string[] = [];
  migrate(db, {
    freeBytes: (p) => {
      asked.push(p);
      return Number.MAX_SAFE_INTEGER;
    },
  });
  expect(asked).toEqual([path]);
  expect(count("events")).toBe(50);
  expect(insertEvent("run.brand_new")).toBeGreaterThan(50);
});

test("migrate doesn't look at free space when nothing is pending, or on a new file", () => {
  const noRoom = { freeBytes: () => 0 };
  expect(() => migrate(db, noRoom)).not.toThrow();
  expect(() => migrate(db, noRoom)).not.toThrow();
});

test("migrate by default reads the free space of the directory holding the file, as available blocks times block size", () => {
  staleFile();
  const bavail = 1500;
  const bsize = 4096;
  statfsSync.mockReturnValue({ bavail, bsize });

  let message = "";
  try {
    migrate(db);
  } catch (err) {
    message = err instanceof Error ? err.message : String(err);
  }

  expect(message).toContain(`but ${mb(bavail * bsize)} is free`);
  expect(statfsSync).toHaveBeenCalledWith(dirname(path));
});

test("migrate by default has room on a volume with ample space", () => {
  staleFile();
  expect(() => migrate(db)).not.toThrow();
  expect(statfsSync).toHaveBeenCalledWith(dirname(path));
});

test("a tracked file with no recorded migrations counts every migration as pending", () => {
  migrate(db);
  run("delete from __drizzle_migrations");

  expect(() => migrate(db, { freeBytes: () => 0 })).toThrow(
    /not enough free disk space/,
  );
});
