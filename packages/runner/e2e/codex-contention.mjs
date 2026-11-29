// How long does a second `codex app-server` take to `initialize` and `thread/resume` while another
// one is live in the same Codex home? No model, no network: the threads are opened and saved without
// a turn.
//
//   SKY_CODEX_BIN=/opt/sky/node_modules/.bin/codex node packages/runner/e2e/codex-contention.mjs
//
// Prints one JSON line per measurement and the second server's stderr lines that mention the state
// database. `SKY_CODEX_SESSIONS=n` first fills the home with n saved sessions and drops the state
// database, so the servers start where a backfill is due (8000 measured 85 s on 0.172.0). With it,
// `SKY_CODEX_KILL_BACKFILL=1` first SIGKILLs a server mid-backfill. `SKY_CODEX_SERVERS=n` sets how
// many extra servers run at once (default 1). Exits 0 with "skipped" when SKY_CODEX_BIN names no
// executable.
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";

const bin = process.env.SKY_CODEX_BIN;
if (!bin || !existsSync(bin)) {
  console.log("skipped: SKY_CODEX_BIN names no Codex executable");
  process.exit(0);
}
const extra = Number(process.env.SKY_CODEX_SERVERS ?? 1);
const home = mkdtempSync(join(tmpdir(), "sky-codex-contention-"));
const cwd = join(home, "work");
mkdirSync(cwd);

function server(name, overrides = []) {
  const child = spawn(bin, [...overrides, "app-server"], {
    cwd,
    env: { ...process.env, CODEX_HOME: home },
    stdio: ["pipe", "pipe", "pipe"],
  });
  const stderr = [];
  createInterface({ input: child.stderr }).on("line", (l) => stderr.push(l));
  const pending = new Map();
  let id = 0;
  createInterface({ input: child.stdout }).on("line", (line) => {
    let m;
    try {
      m = JSON.parse(line);
    } catch {
      return;
    }
    if (m.id !== undefined && pending.has(m.id)) {
      const p = pending.get(m.id);
      pending.delete(m.id);
      m.error ? p.reject(new Error(m.error.message)) : p.resolve(m.result);
    }
  });
  const request = (method, params, ms = 180_000) =>
    new Promise((resolve, reject) => {
      const n = ++id;
      const t = setTimeout(
        () => reject(new Error(`${method} timed out after ${ms} ms`)),
        ms,
      );
      pending.set(n, {
        resolve: (v) => (clearTimeout(t), resolve(v)),
        reject: (e) => (clearTimeout(t), reject(e)),
      });
      child.stdin.write(`${JSON.stringify({ id: n, method, params })}\n`);
    });
  const timed = async (method, params) => {
    const at = Date.now();
    let outcome = "ok";
    let result;
    try {
      result = await request(method, params);
    } catch (e) {
      outcome = e.message;
    }
    console.log(
      JSON.stringify({ server: name, method, ms: Date.now() - at, outcome }),
    );
    return result;
  };
  return {
    child,
    stderr,
    timed,
    notify: (method) => child.stdin.write(`${JSON.stringify({ method })}\n`),
  };
}

const init = {
  clientInfo: { name: "sky-contention", title: "contention", version: "0" },
  capabilities: { experimentalApi: true, requestAttestation: false },
};
const threadParams = {
  cwd,
  approvalPolicy: "untrusted",
  sandbox: "danger-full-access",
};

// the saved thread: a first run opens it, then ends, as a run before a follow-up does
const saver = server("saver");
await saver.timed("initialize", init);
saver.notify("initialized");
const opened = await saver.timed("thread/start", threadParams);
const threadId = opened?.thread?.id;
// a thread with no turn has no rollout to resume: a shell command, which needs no model, makes one
await saver.timed("thread/shellCommand", { threadId, command: "true" });
await new Promise((r) => setTimeout(r, 1000));
await new Promise(
  (r) => (saver.child.once("exit", r), saver.child.kill("SIGTERM")),
);

// n more saved sessions, copies of that one, and no state database: what Codex has to backfill
const sessions = Number(process.env.SKY_CODEX_SESSIONS ?? 0);
if (sessions > 0) {
  // Codex files the saver's rollout under the date it ran
  const saved = join(home, "sessions");
  const file = readdirSync(saved, { recursive: true }).find((f) =>
    /(^|\/)rollout-[^/]*\.jsonl$/.test(f),
  );
  if (!file) throw new Error(`no saved rollout under ${saved}`);
  const body = readFileSync(join(saved, file), "utf8");
  for (let i = 0; i < sessions; i++) {
    const id = randomUUID();
    const d = String(1 + (i % 28)).padStart(2, "0");
    const dir = join(home, "sessions", "2026", "10", d);
    mkdirSync(dir, { recursive: true });
    writeFileSync(
      join(dir, `rollout-2026-10-${d}T00-00-00-${id}.jsonl`),
      body.replaceAll(threadId, id),
    );
  }
  for (const f of readdirSync(home))
    if (f.startsWith("state_")) rmSync(join(home, f));
}

// a run that ended mid-backfill, as the seal's SIGKILL ends one: the next ones inherit what it left
if (sessions > 0 && process.env.SKY_CODEX_KILL_BACKFILL) {
  const crashed = server("crashed");
  void crashed.timed("initialize", init);
  await new Promise((r) => setTimeout(r, 1500));
  await new Promise(
    (r) => (crashed.child.once("exit", r), crashed.child.kill("SIGKILL")),
  );
}

// another run, live with a thread of its own, on the same Codex home
const first = server("live");
// with a backfill due the follow-up starts while this one is still initializing, as two launches do
const liveStart = first
  .timed("initialize", init)
  .then(() => first.notify("initialized"))
  .then(() => first.timed("thread/start", threadParams));
if (sessions === 0) await liveStart;

// the follow-up: a new app-server resuming the saved thread beside it
const others = [];
for (let i = 0; i < extra; i++) {
  const s = server(`follow-up-${i + 1}`);
  others.push(s);
  await s.timed("initialize", init);
  s.notify("initialized");
  await s.timed("thread/resume", { threadId, ...threadParams });
}
await liveStart;
for (const s of [first, ...others]) {
  for (const line of s.stderr)
    if (/state|sqlite|backfill|busy|locked|migrat/i.test(line))
      console.log(`stderr: ${line.slice(0, 300)}`);
  s.child.kill("SIGKILL");
}
rmSync(home, { recursive: true, force: true });
