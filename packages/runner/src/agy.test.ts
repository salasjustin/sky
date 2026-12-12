import { execFileSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import {
  type Decision,
  PendingRequest,
  type RequestId,
  type RunnerEventPost,
} from "@sky/shared";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import {
  agyDirOf,
  agyRefusal,
  agyTokenFileOf,
  runAgySession,
  withdrawAgyCredentials,
} from "./agy.js";
import { AGY_HOOK_MATCHER } from "./agy-gate.js";
import type { BrokerDeps } from "./broker.js";
import { type Config, loadConfig } from "./config.js";
import { CONNECTOR_ENV } from "./connector.js";
import type { PostEvent } from "./events.js";
import type { AwaitDecision } from "./requests.js";

const base = {
  AGENT_ID: "agt_1",
  RUN_ID: "run_1",
  PROMPT: "do it",
  API_BASE_URL: "http://api.test",
  AGENT_TOKEN: "tok",
};

describe("SKY_RUNTIME=agy", () => {
  test("needs AGY_OAUTH_TOKEN or GEMINI_API_KEY and no Claude credential", () => {
    expect(() => loadConfig({ ...base, SKY_RUNTIME: "agy" })).toThrow(
      /AGY_OAUTH_TOKEN/,
    );
    for (const name of ["AGY_OAUTH_TOKEN", "GEMINI_API_KEY"])
      expect(
        loadConfig({ ...base, SKY_RUNTIME: "agy", [name]: "v" }).runtime,
      ).toBe("agy");
    // an AI Gateway key is no credential for agy
    expect(() =>
      loadConfig({ ...base, SKY_RUNTIME: "agy", AI_GATEWAY_API_KEY: "k" }),
    ).toThrow(/AGY_OAUTH_TOKEN/);
  });

  test("SKY_AGY_MODEL and SKY_AGY_EFFORT are read for an agy run only", () => {
    const agy = { ...base, SKY_RUNTIME: "agy", AGY_OAUTH_TOKEN: "t" };
    expect(loadConfig(agy)).not.toHaveProperty("agyModel");
    expect(
      loadConfig({ ...agy, SKY_AGY_MODEL: "m", SKY_AGY_EFFORT: "high" }),
    ).toMatchObject({ agyModel: "m", agyEffort: "high" });
    expect(loadConfig({ ...agy, SKY_AGY_MODEL: "" }).agyModel).toBeUndefined();
    expect(
      loadConfig({
        ...base,
        CLAUDE_CODE_OAUTH_TOKEN: "t",
        SKY_AGY_MODEL: "m",
      }).agyModel,
    ).toBeUndefined();
  });
});

describe("withdrawAgyCredentials", () => {
  test("takes both credentials out of the env and hands them back", () => {
    const env: NodeJS.ProcessEnv = {
      AGY_OAUTH_TOKEN: "t",
      GEMINI_API_KEY: "k",
      AI_GATEWAY_API_KEY: "g",
      PATH: "/bin",
    };
    expect(withdrawAgyCredentials(env)).toEqual({
      AGY_OAUTH_TOKEN: "t",
      GEMINI_API_KEY: "k",
    });
    expect(env).toEqual({ AI_GATEWAY_API_KEY: "g", PATH: "/bin" });
  });
});

describe("agyRefusal", () => {
  test("reads authentication required, quota and rate limits", () => {
    expect(agyRefusal("Authentication required")).toBe("key");
    // out of credit wins over a rate limit in the same words
    expect(agyRefusal("429 quota exceeded")).toBe("credit");
    // the code alone, and the agent's own words about another login, are not agy's sign-in failing
    expect(agyRefusal("error -32000")).toBeUndefined();
    expect(agyRefusal("gh is not logged in")).toBeUndefined();
    expect(agyRefusal("RESOURCE_EXHAUSTED: quota exceeded")).toBe("credit");
    expect(agyRefusal("429 Too Many Requests")).toBe("rate");
    expect(agyRefusal("the build failed")).toBeUndefined();
  });
});

// an `agy acp` that speaks ACP over stdio: the frames are the ones `fx acp` sends, and FAKE_AGY_SCENARIO
// picks what the turn does. It logs what it was given: argv, env, the token file and settings.json
const FAKE_AGY = `#!/usr/bin/env node
const { createInterface } = require("node:readline");
const fs = require("node:fs");
const net = require("node:net");
const log = (v) => fs.appendFileSync(process.env.FAKE_AGY_LOG, JSON.stringify(v) + "\\n");
const dir = process.env.HOME + "/.gemini/antigravity-cli";
const file = (name) => fs.existsSync(dir + "/" + name)
  ? { content: fs.readFileSync(dir + "/" + name, "utf8"), mode: fs.statSync(dir + "/" + name).mode & 0o777 }
  : null;
const argv = process.argv.slice(2);
log({ argv, cwd: process.cwd(), env: {
  oauth: process.env.AGY_OAUTH_TOKEN ?? null,
  gemini: process.env.GEMINI_API_KEY ?? null,
  gateway: process.env.AI_GATEWAY_API_KEY ?? null,
  token: process.env.AGENT_TOKEN ?? null,
  connector: process.env.GITHUB_CONNECTOR ?? null,
  brokerSocket: process.env.SKY_BROKER_SOCKET ?? null,
  tokenFile: process.env.SKY_BROKER_TOKEN_FILE ?? null,
  deadline: process.env.SKY_AGY_GATE_DEADLINE_MS ?? null,
}, tokenFile: file("antigravity-oauth-token"), settings: file("settings.json"),
  hooks: (() => { try { return { content: JSON.parse(fs.readFileSync(process.env.HOME + "/.gemini/config/hooks.json", "utf8")), script: fs.statSync(process.env.HOME + "/.gemini/config/sky-agy-gate.sh").mode & 0o777 }; } catch { return null; } })(),
  dirMode: fs.existsSync(dir) ? fs.statSync(dir).mode & 0o777 : null });
// a request the fake sends (a method and an id) is logged, so a test can see what agy asked the runner
const send = (m) => {
  if (m.method !== undefined && m.id !== undefined) log({ sent: m });
  process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...m }) + "\\n");
};
const SID = "agy_sess_1";
const note = (update) => send({ method: "session/update", params: { sessionId: SID, update } });
const chunk = (kind, messageId, text) => note({ sessionUpdate: kind, messageId, content: { type: "text", text } });
let nextId = 100;
const waiting = new Map();
const ask = (method, params) => new Promise((res) => { const id = nextId++; waiting.set(id, res); send({ id, method, params }); });
const OPTIONS = [
  { optionId: "allow_once", name: "Allow once", kind: "allow_once" },
  { optionId: "allow_always", name: "Allow always", kind: "allow_always" },
  { optionId: "reject_once", name: "Reject", kind: "reject_once" },
];
const call = (toolCallId, name, kind, rawInput) =>
  note({ sessionUpdate: "tool_call", toolCallId, name, title: "Running", kind, status: "pending", rawInput });
// agy 1.5.28 over ACP sends no session/request_permission for its own tools, and runs them itself, so
// this stand-in does the same. The one thing it honours is a PreToolUse hook from hooks.json: it runs
// the hook for a tool the matcher names, with the call on stdin and its own env, and stops the call on
// {"decision":"deny"}. With no hook installed the tool runs, and the log says so
const HOOKS_FILE = process.env.HOME + "/.gemini/config/hooks.json";
const hooksFile = () => { try { return JSON.parse(fs.readFileSync(HOOKS_FILE, "utf8")); } catch { return null; } };
const { spawnSync } = require("node:child_process");
const gate = async (toolCallId, tool, input) => {
  const groups = (hooksFile()?.hooks?.PreToolUse ?? []).filter((g) => new RegExp(g.matcher).test(tool));
  if (groups.length === 0) { log({ ranUnasked: toolCallId }); return true; }
  for (const group of groups) for (const handler of group.hooks) {
    const out = spawnSync(handler.command, { input: JSON.stringify({ hook_event_name: "PreToolUse", session_id: SID, cwd: process.cwd(), toolCall: { name: tool, args: input } }), encoding: "utf8", env: process.env, timeout: handler.timeout * 1000 });
    const decision = out.stdout ? JSON.parse(out.stdout) : { decision: "failed", status: out.status, signal: out.signal };
    log({ hook: { toolCallId, tool, input, decision } });
    if (decision.decision === "deny") { lastDenial = decision.reason; return false; }
  }
  return true;
};
let lastDenial;
const permission = (toolCallId, name, kind, rawInput) =>
  name === "shell"
    ? gate(toolCallId, "run_command", { CommandLine: rawInput.command, Cwd: process.cwd() })
    : gate(toolCallId, "write_to_file", { TargetFile: rawInput.path });
const completed = (toolCallId, text) =>
  note({ sessionUpdate: "tool_call_update", toolCallId, status: "completed", content: [{ type: "content", content: { type: "text", text } }], command_result: { kind: "command", exit_code: 0 } });
const failed = (toolCallId, text = "") =>
  note({ sessionUpdate: "tool_call_update", toolCallId, status: "failed", content: [{ type: "content", content: { type: "text", text } }] });
let promptId;
const finish = (stopReason) => send({ id: promptId, result: { stopReason, usage: { inputTokens: 10, outputTokens: 3 } } });
// a broker call as the agent's shell command makes it: the token comes from the file the runner wrote
const brokered = async (request) => {
  const token = fs.readFileSync(process.env.SKY_BROKER_TOKEN_FILE, "utf8").trim();
  return new Promise((resolve) => {
    const socket = net.createConnection(process.env.SKY_BROKER_SOCKET);
    let buf = "";
    socket.on("connect", () => socket.write(JSON.stringify({ ...request, token }) + "\\n"));
    socket.on("data", (d) => { buf += d; });
    socket.on("close", () => resolve(buf.trim().split("\\n").map((l) => JSON.parse(l))));
  });
};
const scenarios = {
  async shell() {
    chunk("agent_message_chunk", "m1", "making a file");
    const command = process.env.FAKE_AGY_COMMAND ?? "touch made.txt";
    call("call_1", "shell", "execute", { command });
    if (await permission("call_1", "shell", "execute", { command })) {
      fs.writeFileSync("made.txt", "");
      completed("call_1", "ok");
    } else failed("call_1", "tool call denied by pre-tool hook: " + lastDenial);
    chunk("agent_message_chunk", "m2", "made it");
    finish("end_turn");
  },
  async write() {
    const rawInput = { path: process.env.FAKE_AGY_PATH ?? "y.txt", content: "alpha" };
    call("call_1", "write_file", "edit", rawInput);
    if (await permission("call_1", "write_file", "edit", rawInput)) completed("call_1", "wrote");
    else failed("call_1", "tool call denied by pre-tool hook: " + lastDenial);
    finish("end_turn");
  },
  async publish() {
    const command = process.env.FAKE_AGY_COMMAND;
    call("call_1", "shell", "execute", { command });
    const allowed = await permission("call_1", "shell", "execute", { command });
    log({ tokenFileAtRun: fs.existsSync(process.env.SKY_BROKER_TOKEN_FILE) });
    if (allowed) {
      const lines = await brokered({ op: process.env.FAKE_AGY_OP, title: "T", branch: "b" });
      log({ brokerReply: lines });
      completed("call_1", "done");
    } else failed("call_1", "tool call denied by pre-tool hook: " + lastDenial);
    await new Promise((r) => setTimeout(r, 100));
    log({ tokenFileAfter: fs.existsSync(process.env.SKY_BROKER_TOKEN_FILE) });
    finish("end_turn");
  },
  // the command is recognised as a broker call and its token written, but never sent
  async held() {
    const command = process.env.FAKE_AGY_COMMAND;
    call("call_1", "shell", "execute", { command });
    await permission("call_1", "shell", "execute", { command });
    log({ tokenFileAtRun: fs.existsSync(process.env.SKY_BROKER_TOKEN_FILE) });
    completed("call_1", "ok");
    finish("end_turn");
  },
  // the hook is asked before any tool step has been announced; the step arrives, and ends, afterwards
  async unannounced() {
    const command = process.env.FAKE_AGY_COMMAND;
    await permission("call_1", "shell", "execute", { command });
    log({ tokenFileAtRun: fs.existsSync(process.env.SKY_BROKER_TOKEN_FILE) });
    call("call_1", "shell", "execute", { command });
    completed("call_1", "ok");
    await new Promise((r) => setTimeout(r, 100));
    log({ tokenFileAfter: fs.existsSync(process.env.SKY_BROKER_TOKEN_FILE) });
    finish("end_turn");
  },
  // a tool call as agy sends it to its hook, whatever its name and input: FAKE_AGY_TOOL, and
  // FAKE_AGY_TOOL_INPUT as JSON. The command runs (made.txt) when the hook doesn't deny it
  async rawcall() {
    const tool = process.env.FAKE_AGY_TOOL;
    const input = JSON.parse(process.env.FAKE_AGY_TOOL_INPUT);
    if (await gate("call_1", tool, input)) fs.writeFileSync("made.txt", "");
    finish("end_turn");
  },
  // several calls in a row, as agy sends them to its hook: FAKE_AGY_TOOLS, a JSON list of [name, input]
  async rawcalls() {
    const calls = JSON.parse(process.env.FAKE_AGY_TOOLS);
    for (const [i, [tool, input]] of calls.entries()) await gate("call_" + (i + 1), tool, input);
    finish("end_turn");
  },
  // an "asks" for any call, FAKE_AGY_ASK_CALL as JSON {name, kind, rawInput}
  async asksCall() {
    const spec = JSON.parse(process.env.FAKE_AGY_ASK_CALL);
    call("call_1", spec.name, spec.kind, spec.rawInput);
    const reply = await ask("session/request_permission", { sessionId: SID, toolCall: { toolCallId: "call_1", name: spec.name, title: spec.name, kind: spec.kind, status: "pending", rawInput: spec.rawInput }, options: OPTIONS });
    log({ permissionReply: reply });
    finish("end_turn");
  },
  // a future agy that does ask for permission over ACP, before it runs the tool
  async asks() {
    const command = process.env.FAKE_AGY_COMMAND;
    call("call_1", "shell", "execute", { command });
    const reply = await ask("session/request_permission", { sessionId: SID, toolCall: { toolCallId: "call_1", name: "shell", title: "shell", kind: "execute", status: "pending", rawInput: { command } }, options: OPTIONS });
    log({ permissionReply: reply });
    finish("end_turn");
  },
  async error() {
    send({ id: promptId, error: { code: Number(process.env.FAKE_AGY_CODE ?? -32603), message: process.env.FAKE_AGY_ERROR } });
  },
};
createInterface({ input: process.stdin }).on("line", (line) => {
  const m = JSON.parse(line);
  log(m);
  if (m.method === undefined) { const resolve = waiting.get(m.id); waiting.delete(m.id); resolve?.(m.result ?? m.error); return; }
  switch (m.method) {
    case "initialize":
      // the hook asked before agy has answered the handshake, so before the runner has a session to judge for; the reply waits for the hook
      if (process.env.FAKE_AGY_EARLY_HOOK) {
        return gate("early", "run_command", { CommandLine: "touch early.txt" }).then(() => send({ id: m.id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true }, authMethods: [] } }));
      }
      if (process.env.FAKE_AGY_FAIL === "initialize")
        return send({ id: m.id, error: { code: -32000, message: "Authentication required" } });
      return send({ id: m.id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true }, authMethods: [] } });
    case "session/new": return send({ id: m.id, result: { sessionId: SID } });
    case "session/resume":
      if (m.params.sessionId !== SID) return send({ id: m.id, error: { code: -32602, message: "no such session" } });
      return send({ id: m.id, result: {} });
    case "session/prompt": promptId = m.id; setTimeout(() => scenarios[process.env.FAKE_AGY_SCENARIO](), 10); return;
  }
});
`;

// what the hook hands agy when Sky itself stops a call: a denial that came with no reason, and a wait
// that ended with no one having answered
const DENIED_NO_REASON =
  "Sky's approval request was denied with no reason given, so the call was not run";
const NOBODY_ANSWERED =
  "no one answered Sky's approval request in time, so the run is ending and the call was not run";

const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", args, { cwd, encoding: "utf8" }).trim();

describe("runAgySession", () => {
  let root: string;
  let home: string;
  let config: Config;
  let bin: string;
  let logFile: string;
  let events: RunnerEventPost[];
  let warnings: string[];
  let decide: (request: {
    toolName?: string;
  }) => "approve" | "deny" | "nobody" | "ended";
  let hookRunner: string;
  let denyReason: string | undefined;

  beforeEach(() => {
    vi.stubEnv("GITHUB_CONNECTOR", undefined);
    // a runner started from a sandbox that holds one would pass it on
    vi.stubEnv("AI_GATEWAY_API_KEY", undefined);
    vi.stubEnv("SKY_BROKER_SOCKET", undefined);
    vi.stubEnv("SKY_BROKER_TOKEN", undefined);
    vi.stubEnv("SKY_BROKER_TOKEN_FILE", undefined);
    root = mkdtempSync(join(tmpdir(), "runner-agy-"));
    mkdirSync(join(root, "os-tmp"));
    vi.stubEnv("TMPDIR", join(root, "os-tmp"));
    home = join(root, "home");
    mkdirSync(home);
    vi.stubEnv("HOME", home);
    const origin = join(root, "origin");
    execFileSync("git", ["init", "-q", "-b", "main", origin]);
    writeFileSync(join(origin, "README"), "hi\n");
    git(origin, "add", ".");
    git(
      origin,
      "-c",
      "user.name=t",
      "-c",
      "user.email=t@t",
      "commit",
      "-qm",
      "init",
    );
    execFileSync("git", ["clone", "-q", origin, join(root, "repo")]);
    // what the installed hook runs as `runner.mjs agy-hook`: the real client, on this node
    hookRunner = join(root, "hook-runner.mjs");
    writeFileSync(
      hookRunner,
      `import { agyHookMain } from ${JSON.stringify(pathToFileURL(join(import.meta.dirname, "agy-hook.ts")).href)};
process.exitCode = await agyHookMain(process.argv.slice(3), process.env, process.stdin, { stdout: (s) => process.stdout.write(s) });
`,
    );
    denyReason = undefined;
    bin = join(root, "fake-agy");
    writeFileSync(bin, FAKE_AGY);
    chmodSync(bin, 0o755);
    logFile = join(root, "agy.log");
    events = [];
    warnings = [];
    decide = () => "approve";
    config = {
      runtime: "agy",
      agentId: "agt_1",
      runId: "run_1",
      prompt: "make a file",
      sessionId: undefined,
      apiBaseUrl: "https://api.test",
      agentToken: "agent-secret",
      claudeAuth: "oauth",
      repoDir: join(root, "repo"),
      worktreesDir: join(root, "worktrees"),
      approvalPolicy: ["Bash", "Edit", "Write"],
      autoApprove: { defaults: true, commands: [] },
      sessionEnv: {
        FAKE_AGY_LOG: logFile,
        FAKE_AGY_SCENARIO: "shell",
        GIT_AUTHOR_NAME: "t",
        GIT_AUTHOR_EMAIL: "t@t",
        GIT_COMMITTER_NAME: "t",
        GIT_COMMITTER_EMAIL: "t@t",
      },
      checks: [],
      mcpServers: {},
      approvalWaitMs: 60_000,
      publishWaitMs: 60_000,
      launchDeadlineMs: 15 * 60_000,
      storeHome: undefined,
      startBranch: undefined,
    };
  });
  afterEach(() => {
    try {
      // a tool call the fake ran with no hook installed means the runner didn't install the gate before
      // agy started; a test whose run fails before agy starts leaves no log
      const unasked = existsSync(logFile)
        ? sent().filter((m) => m.ranUnasked)
        : [];
      expect(unasked).toEqual([]);
    } finally {
      vi.unstubAllEnvs();
      rmSync(root, { recursive: true, force: true });
    }
  });

  const post: PostEvent = async (event) => {
    if (event.type === "run.waiting")
      PendingRequest.parse(event.payload.request);
    events.push(event);
  };
  const awaitDecision: AwaitDecision = async (id) => {
    const requestId = id as RequestId;
    const waiting = events.find(
      (e) =>
        e.type === "run.waiting" && e.payload.request.requestId === requestId,
    );
    const request =
      waiting?.type === "run.waiting" ? waiting.payload.request : undefined;
    const verdict = decide(request && "toolName" in request ? request : {});
    if (verdict === "nobody") return { kind: "expired" };
    // the API ending the run while the person was being asked
    if (verdict === "ended") return { kind: "run_ended" };
    const decision: Decision =
      verdict === "deny"
        ? {
            requestId,
            decision: "deny",
            ...(denyReason && { reason: denyReason }),
          }
        : { requestId, decision: "approve" };
    return { kind: "decided", decision };
  };
  const run = (
    scenario?: string,
    options: {
      held?: NodeJS.ProcessEnv;
      connector?: NodeJS.ProcessEnv;
      brokerRuns?: Pick<BrokerDeps, "publishRun" | "syncRun">;
      /** The runner script the hook runs, when a test wants one that isn't there. */
      hookScript?: string;
    } = {},
  ) => {
    if (scenario) config.sessionEnv.FAKE_AGY_SCENARIO = scenario;
    return runAgySession(config, {
      post,
      awaitDecision,
      signal: new AbortController().signal,
      warn: (line) => warnings.push(line),
      gatewayEnv: options.held ?? { AGY_OAUTH_TOKEN: "oauth-secret" },
      bin,
      hookRunner: {
        execPath: process.execPath,
        script: options.hookScript ?? hookRunner,
      },
      stopGraceMs: 2_000,
      ...(options.connector && { connector: options.connector }),
      ...(options.brokerRuns && { brokerRuns: options.brokerRuns }),
    });
  };
  const sent = () =>
    readFileSync(logFile, "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
  const ofType = <T extends RunnerEventPost["type"]>(type: T) =>
    events.filter(
      (e): e is Extract<RunnerEventPost, { type: T }> => e.type === type,
    );
  // what the installed hook answered agy, one per gated tool call
  const hookDecisions = () =>
    sent()
      .filter((m) => m.hook)
      .map((m) => m.hook.decision);
  // whether agy sent the runner a permission request, as `asks` does and the hook-gated tools do not
  const requestedPermission = () =>
    sent().some((m) => m.sent?.method === "session/request_permission");
  const tokenFile = () => agyTokenFileOf({ HOME: home });

  describe("AGY_OAUTH_TOKEN", () => {
    test("is written 0600 to the token file for the run, never in agy's env, and removed when the run ends", async () => {
      vi.stubEnv("AGENT_TOKEN", "agent-secret");
      expect(await run()).toBe(0);
      const first = sent()[0];
      expect(first.argv).toEqual(["acp", "--disable-telemetry"]);
      expect(first.argv.join(" ")).not.toContain("skip-permissions");
      expect(first.cwd).toMatch(/worktrees\/agt_1$/);
      expect(first.env).toEqual({
        oauth: null,
        gemini: null,
        gateway: null,
        token: null,
        connector: null,
        brokerSocket: null,
        tokenFile: null,
        // the approval wait (60 s) and the 60 s the hook's own answer may take past it
        deadline: "120000",
      });
      expect(first.tokenFile).toEqual({ content: "oauth-secret", mode: 0o600 });
      expect(first.dirMode).toBe(0o700);
      // the OAuth path picks no model provider, and Sky writes nothing else to agy's settings
      expect(first.settings).toBeNull();
      expect(existsSync(tokenFile())).toBe(false);
      expect(JSON.stringify(events)).not.toContain("oauth-secret");
    });

    test("replaces a token file a killed run left, whatever its mode, by a rename", async () => {
      mkdirSync(agyDirOf({ HOME: home }), { recursive: true });
      writeFileSync(tokenFile(), "stale", { mode: 0o644 });
      chmodSync(tokenFile(), 0o644);
      expect(await run()).toBe(0);
      expect(sent()[0].tokenFile).toEqual({
        content: "oauth-secret",
        mode: 0o600,
      });
      expect(existsSync(tokenFile())).toBe(false);
    });

    test("is removed when the run fails", async () => {
      config.sessionEnv.FAKE_AGY_ERROR = "boom";
      expect(await run("error")).toBe(1);
      expect(existsSync(tokenFile())).toBe(false);
      expect(readdirSync(agyDirOf({ HOME: home }))).toEqual([]);
    });

    test("wins over a Gemini key, which agy then isn't given", async () => {
      expect(
        await run(undefined, {
          held: { AGY_OAUTH_TOKEN: "oauth-secret", GEMINI_API_KEY: "gem" },
        }),
      ).toBe(0);
      expect(sent()[0].env.gemini).toBeNull();
      expect(sent()[0].settings).toBeNull();
    });
  });

  describe("GEMINI_API_KEY", () => {
    const held = { GEMINI_API_KEY: "gem-key" };

    test("selects the gemini model provider in settings.json and goes to agy's env", async () => {
      expect(await run(undefined, { held })).toBe(0);
      const first = sent()[0];
      expect(first.env.gemini).toBe("gem-key");
      expect(first.tokenFile).toBeNull();
      expect(JSON.parse(first.settings.content)).toMatchObject({
        modelProvider: "gemini",
      });
      expect(first.settings.mode).toBe(0o600);
    });

    test("removes a token file a killed run left, so agy signs in with the key", async () => {
      mkdirSync(agyDirOf({ HOME: home }), { recursive: true });
      writeFileSync(tokenFile(), "stale");
      expect(await run(undefined, { held })).toBe(0);
      expect(sent()[0].tokenFile).toBeNull();
    });

    test("keeps the other keys settings.json already has", async () => {
      mkdirSync(agyDirOf({ HOME: home }), { recursive: true });
      writeFileSync(
        join(agyDirOf({ HOME: home }), "settings.json"),
        JSON.stringify({ theme: "dark", modelProvider: "other" }),
      );
      expect(await run(undefined, { held })).toBe(0);
      expect(JSON.parse(sent()[0].settings.content)).toMatchObject({
        theme: "dark",
        modelProvider: "gemini",
      });
    });
  });

  describe("the command gate", () => {
    const configDir = () => join(home, ".gemini", "config");
    const hooksFile = () => join(configDir(), "hooks.json");
    const script = () => join(configDir(), "sky-agy-gate.sh");
    const made = () => existsSync(join(root, "worktrees", "agt_1", "made.txt"));

    test("the hook is installed before agy starts, with a limit past the approval wait, and removed when the run ends", async () => {
      expect(await run()).toBe(0);
      const first = sent()[0];
      expect(first.hooks.script).toBe(0o700);
      expect(first.hooks.content).toEqual({
        hooks: {
          PreToolUse: [
            {
              matcher: ".*",
              // 60 s approval wait + 60 s the hook's own answer is allowed past it + 60 s before agy gives up
              hooks: [{ type: "command", command: script(), timeout: 180 }],
            },
          ],
        },
      });
      expect(first.argv.join(" ")).not.toMatch(/skip-permissions/);
      expect(readdirSync(configDir())).toEqual([]);
    });

    test("a command the policy auto-approves is allowed with no approval request, and noted", async () => {
      config.sessionEnv.FAKE_AGY_COMMAND = "git status";
      expect(await run()).toBe(0);
      expect(hookDecisions()).toEqual([{ decision: "allow" }]);
      expect(ofType("run.waiting")).toHaveLength(0);
      expect(ofType("claude.PreToolUse")[0]?.payload).toMatchObject({
        toolName: "Bash",
        autoApproved: { verdict: "approved" },
      });
      expect(requestedPermission()).toBe(false);
    });

    test("a command the policy holds raises the approval a Bash call raises, and runs on approval", async () => {
      config.sessionEnv.FAKE_AGY_COMMAND = "curl https://example.com";
      expect(await run()).toBe(0);
      expect(ofType("run.waiting").map((e) => e.payload.request)).toEqual([
        expect.objectContaining({
          toolName: "Bash",
          toolSummary: "curl https://example.com",
        }),
      ]);
      expect(hookDecisions()).toEqual([{ decision: "allow" }]);
      expect(made()).toBe(true);
      expect(requestedPermission()).toBe(false);
    });

    test("a denial stops the command and hands agy the person's reason", async () => {
      config.sessionEnv.FAKE_AGY_COMMAND = "curl https://example.com";
      decide = () => "deny";
      denyReason = "not against that host";
      expect(await run()).toBe(0);
      expect(hookDecisions()).toEqual([
        { decision: "deny", reason: "not against that host" },
      ]);
      expect(made()).toBe(false);
      expect(ofType("claude.PostToolUseFailure")[0]?.payload.error).toContain(
        "tool call denied by pre-tool hook: not against that host",
      );
    });

    test("a denial with no reason says Sky's approval request was denied and the call was not run", async () => {
      decide = () => "deny";
      expect(await run()).toBe(0);
      expect(hookDecisions()).toEqual([
        { decision: "deny", reason: DENIED_NO_REASON },
      ]);
      expect(made()).toBe(false);
    });

    test("no one answering in time denies the command and fails the run", async () => {
      decide = () => "nobody";
      expect(await run()).toBe(1);
      expect(hookDecisions()).toEqual([
        { decision: "deny", reason: NOBODY_ANSWERED },
      ]);
      expect(made()).toBe(false);
      expect(ofType("run.failed")[0]?.payload.error).toBe("waiting_timeout");
      expect(readdirSync(configDir())).toEqual([]);
    });

    test("the run ending while the person is asked denies the command with the run-is-ending reason", async () => {
      decide = () => "ended";
      await run();
      expect(hookDecisions()).toEqual([
        {
          decision: "deny",
          reason: "the run is ending, so the call was not run",
        },
      ]);
      expect(made()).toBe(false);
    });

    test("a hook asked before the session has started denies that call and judges the next one", async () => {
      config.sessionEnv.FAKE_AGY_EARLY_HOOK = "1";
      expect(await run()).toBe(0);
      expect(hookDecisions()).toEqual([
        {
          decision: "deny",
          reason:
            "the run's agy session hasn't started yet, so the call was not run",
        },
        { decision: "allow" },
      ]);
      expect(made()).toBe(true);
    });

    test("a failed run takes the hook and its files out of agy's config", async () => {
      config.sessionEnv.FAKE_AGY_ERROR = "boom";
      expect(await run("error")).toBe(1);
      expect(readdirSync(configDir())).toEqual([]);
    });

    test("agy asking for permission over ACP is seen by the read the hook-gated tests rely on", async () => {
      config.sessionEnv.FAKE_AGY_COMMAND = "git status";
      await run("asks");
      expect(requestedPermission()).toBe(true);
    });

    test("a command no policy pattern names runs without asking", async () => {
      config.approvalPolicy = [];
      expect(await run()).toBe(0);
      expect(ofType("run.waiting")).toHaveLength(0);
      expect(hookDecisions()).toEqual([{ decision: "allow" }]);
    });

    test("a write outside the worktree is held even when the policy would run it", async () => {
      config.approvalPolicy = [];
      config.sessionEnv.FAKE_AGY_PATH = "../outside.txt";
      decide = () => "deny";
      expect(await run("write")).toBe(0);
      expect(ofType("run.waiting").map((e) => e.payload.request)).toMatchObject(
        [
          {
            toolName: "Write",
            toolSummary: join(root, "worktrees", "outside.txt"),
          },
        ],
      );
      expect(hookDecisions()).toEqual([
        { decision: "deny", reason: DENIED_NO_REASON },
      ]);
    });

    test("a hook that can't reach its runner denies, not fails open", async () => {
      expect(await run(undefined, { hookScript: "/nowhere/runner.mjs" })).toBe(
        0,
      );
      expect(hookDecisions()).toEqual([
        {
          decision: "deny",
          reason: "Sky's hook could not run, so the call was not run",
        },
      ]);
      expect(made()).toBe(false);
      expect(ofType("run.waiting")).toHaveLength(0);
    });

    test("keeps the other keys and hooks hooks.json holds, and puts the file back as it was", async () => {
      const other = { matcher: "^nothing$", hooks: [{ command: "/bin/true" }] };
      const before = {
        theme: "dark",
        hooks: { PostToolUse: [other], PreToolUse: [other] },
      };
      mkdirSync(configDir(), { recursive: true });
      writeFileSync(hooksFile(), JSON.stringify(before));
      expect(await run()).toBe(0);
      const during = sent()[0].hooks.content;
      expect(during.theme).toBe("dark");
      expect(during.hooks.PostToolUse).toEqual([other]);
      expect(during.hooks.PreToolUse).toEqual([
        other,
        expect.objectContaining({ matcher: AGY_HOOK_MATCHER }),
      ]);
      expect(JSON.parse(readFileSync(hooksFile(), "utf8"))).toEqual(before);
      expect(existsSync(script())).toBe(false);
    });

    test("a hook that can't be installed refuses the run before agy starts", async () => {
      mkdirSync(hooksFile(), { recursive: true });
      expect(await run()).toBe(1);
      expect(ofType("run.failed")[0]?.payload.error).toMatch(
        /^agy_unavailable: Sky couldn't install the hook that holds agy's tool calls for approval/,
      );
      expect(existsSync(logFile)).toBe(false);
      // nothing of the run is left: no script, no marker, no temp file, and the token file is gone
      expect(readdirSync(configDir())).toEqual(["hooks.json"]);
      expect(existsSync(tokenFile())).toBe(false);
    });

    describe("every tool agy has is gated, not a list of names", () => {
      const tool = (name: string, policy: string[], input: unknown = {}) => {
        config.approvalPolicy = policy;
        config.sessionEnv.FAKE_AGY_TOOL = name;
        config.sessionEnv.FAKE_AGY_TOOL_INPUT = JSON.stringify(input);
        return run("rawcall");
      };
      const unknownWarnings = () =>
        ofType("runner.warning")
          .map((e) => e.payload.message)
          .filter((m) => m.includes("a tool Sky doesn't know"));

      const inWorktree = (name: string) =>
        join(root, "worktrees", "agt_1", name);

      test("read_file of a path inside the worktree is allowed with no one asked and no warning, even under a policy that names Read", async () => {
        expect(
          await tool("read_file", ["Read"], {
            Path: inWorktree("README"),
            StartLine: 1,
            EndLine: 20,
          }),
        ).toBe(0);
        // the file read is there, so the allow is of a real read and not of a path that happens to be inside
        expect(readFileSync(inWorktree("README"), "utf8")).toBe("hi\n");
        expect(hookDecisions()).toEqual([{ decision: "allow" }]);
        expect(ofType("run.waiting")).toHaveLength(0);
        expect(unknownWarnings()).toEqual([]);
      });

      // the hold is the gate's, not the policy's: a policy with no rule for Read and one with a Read rule hold it alike
      test.each([[[]], [["Read"]]])(
        "read_file of the OAuth token file is held as a Read of that path under policy %j, and a denial stops it",
        async (policy) => {
          decide = () => "deny";
          const path = agyTokenFileOf({ HOME: home });
          expect(await tool("read_file", policy, { Path: path })).toBe(0);
          expect(ofType("run.waiting").map((e) => e.payload.request)).toEqual([
            expect.objectContaining({ toolName: "Read", toolSummary: path }),
          ]);
          expect(hookDecisions()).toEqual([
            { decision: "deny", reason: DENIED_NO_REASON },
          ]);
          expect(unknownWarnings()).toEqual([]);
        },
      );

      test("read_file through a link in the worktree that points out is held, and a denial stops it", async () => {
        // committed, so the worktree the run makes from origin/HEAD has it
        const secret = join(root, "secret.txt");
        writeFileSync(secret, "s");
        const origin = join(root, "origin");
        symlinkSync(secret, join(origin, "leak"));
        git(origin, "add", ".");
        git(
          origin,
          "-c",
          "user.name=t",
          "-c",
          "user.email=t@t",
          "commit",
          "-qm",
          "leak",
        );
        git(join(root, "repo"), "fetch", "-q", "origin");
        decide = () => "deny";
        const path = inWorktree("leak");
        expect(await tool("read_file", [], { Path: path })).toBe(0);
        expect(existsSync(path)).toBe(true);
        expect(ofType("run.waiting").map((e) => e.payload.request)).toEqual([
          expect.objectContaining({ toolName: "Read", toolSummary: path }),
        ]);
        expect(hookDecisions()).toEqual([
          { decision: "deny", reason: DENIED_NO_REASON },
        ]);
      });

      // a Read that reaches the policy over ACP's request_permission, as fx's does, was never held for
      // being outside the worktree: only the policy decides it, and that is unchanged
      test.each([
        { policy: [] as string[], waits: false, optionId: "allow_once" },
        { policy: ["read_file"], waits: true, optionId: "reject_once" },
      ])(
        "a read_file asked over ACP for a path outside the worktree is the policy's alone (policy $policy)",
        async ({ policy, waits, optionId }) => {
          config.approvalPolicy = policy;
          decide = () => "deny";
          config.sessionEnv.FAKE_AGY_ASK_CALL = JSON.stringify({
            name: "read_file",
            kind: "read",
            rawInput: { path: join(root, "origin", "README") },
          });
          expect(await run("asksCall")).toBe(0);
          expect(ofType("run.waiting")).toHaveLength(waits ? 1 : 0);
          expect(
            sent().find((m) => m.permissionReply)?.permissionReply,
          ).toEqual({ outcome: { outcome: "selected", optionId } });
        },
      );

      test("read_file of a path outside the worktree runs when the person approves it", async () => {
        expect(
          await tool("read_file", [], { Path: join(root, "origin", "README") }),
        ).toBe(0);
        expect(ofType("run.waiting")).toHaveLength(1);
        expect(hookDecisions()).toEqual([{ decision: "allow" }]);
      });

      test("search_web is judged under its own name, not allowed on a fast path, and isn't warned of", async () => {
        decide = () => "deny";
        expect(
          await tool("search_web", ["search_web"], { query: "agy hooks" }),
        ).toBe(0);
        expect(ofType("run.waiting").map((e) => e.payload.request)).toEqual([
          expect.objectContaining({ toolName: "search_web" }),
        ]);
        expect(hookDecisions()).toEqual([
          { decision: "deny", reason: DENIED_NO_REASON },
        ]);
        expect(unknownWarnings()).toEqual([]);
      });

      test("a write_file with agy's real keys (Path, Content, Overwrite) is a Write of that path, held and approved", async () => {
        const path = inWorktree("made.txt");
        expect(
          await tool("write_file", ["Write"], {
            Path: path,
            Content: "sky-probe-write",
            Overwrite: true,
          }),
        ).toBe(0);
        expect(ofType("run.waiting").map((e) => e.payload.request)).toEqual([
          expect.objectContaining({ toolName: "Write", toolSummary: path }),
        ]);
        expect(hookDecisions()).toEqual([{ decision: "allow" }]);
      });

      test("a tool Sky doesn't know is judged under its own name: held when the policy names it, with its name in the request", async () => {
        decide = () => "deny";
        expect(
          await tool("call_mcp_tool", ["call_mcp_tool"], { server: "s" }),
        ).toBe(0);
        expect(ofType("run.waiting").map((e) => e.payload.request)).toEqual([
          expect.objectContaining({ toolName: "call_mcp_tool" }),
        ]);
        expect(hookDecisions()).toEqual([
          { decision: "deny", reason: DENIED_NO_REASON },
        ]);
        expect(made()).toBe(false);
      });

      test("a tool Sky doesn't know runs when the policy doesn't name it, and its name is said once", async () => {
        expect(await tool("invoke_subagent", ["Bash"])).toBe(0);
        expect(hookDecisions()).toEqual([{ decision: "allow" }]);
        expect(ofType("run.waiting")).toHaveLength(0);
        expect(unknownWarnings()).toEqual([
          expect.stringContaining('"invoke_subagent"'),
        ]);
      });

      test("each unknown name is said once however often it is called, and a gated or read-only name never is", async () => {
        config.approvalPolicy = [];
        config.sessionEnv.FAKE_AGY_TOOLS = JSON.stringify([
          ["invoke_subagent", {}],
          ["invoke_subagent", {}],
          ["schedule", {}],
          ["run_command", { CommandLine: "touch made.txt" }],
          ["read_file", { Path: join(root, "worktrees", "agt_1", "README") }],
        ]);
        expect(await run("rawcalls")).toBe(0);
        // every call reached the hook and ran, so the warnings below are of five calls, not of one
        expect(hookDecisions()).toEqual(Array(5).fill({ decision: "allow" }));
        expect(unknownWarnings()).toEqual([
          expect.stringContaining('"invoke_subagent"'),
          expect.stringContaining('"schedule"'),
        ]);
      });

      test("an unknown tool the policy names runs when the person approves it", async () => {
        expect(
          await tool("call_mcp_tool", ["call_mcp_tool"], { server: "s" }),
        ).toBe(0);
        expect(ofType("run.waiting").map((e) => e.payload.request)).toEqual([
          expect.objectContaining({ toolName: "call_mcp_tool" }),
        ]);
        expect(hookDecisions()).toEqual([{ decision: "allow" }]);
        expect(made()).toBe(true);
      });

      test("an unknown tool the policy names is denied, and the run fails, when no one answers in time", async () => {
        decide = () => "nobody";
        expect(
          await tool("call_mcp_tool", ["call_mcp_tool"], { server: "s" }),
        ).toBe(1);
        expect(hookDecisions()).toEqual([
          { decision: "deny", reason: NOBODY_ANSWERED },
        ]);
        expect(made()).toBe(false);
        expect(ofType("run.failed")[0]?.payload.error).toBe("waiting_timeout");
      });
    });

    describe("a call agy sends whose command or path Sky can't read", () => {
      const rawcall = (tool: string, input: unknown) => {
        config.approvalPolicy = [];
        config.sessionEnv.FAKE_AGY_TOOL = tool;
        config.sessionEnv.FAKE_AGY_TOOL_INPUT = JSON.stringify(input);
        return run("rawcall");
      };

      test("a run_command whose input has only an unknown key is denied under a policy that runs anything, and warned of", async () => {
        const reason = `Sky couldn't read the command in agy's run_command call (its input has "cmd_line"), so it was not run`;
        expect(
          await rawcall("run_command", { cmd_line: "touch made.txt" }),
        ).toBe(0);
        expect(hookDecisions()).toEqual([{ decision: "deny", reason }]);
        expect(made()).toBe(false);
        expect(ofType("run.waiting")).toHaveLength(0);
        expect(warnings).toContain(`runner: ${reason}`);
        expect(
          ofType("runner.warning").map((e) => e.payload.message),
        ).toContain(reason);
      });

      test("the same call with a command it can read runs under that policy", async () => {
        expect(
          await rawcall("run_command", { CommandLine: "touch made.txt" }),
        ).toBe(0);
        expect(hookDecisions()).toEqual([{ decision: "allow" }]);
        expect(made()).toBe(true);
        expect(
          warnings.filter((line) => line.includes("couldn't read")),
        ).toEqual([]);
      });

      test.each([
        { input: {}, keys: "its input has no keys", policy: [] },
        { input: {}, keys: "its input has no keys", policy: ["Read"] },
        { input: { Path: 7 }, keys: 'its input has "Path"', policy: [] },
        { input: { Path: 7 }, keys: 'its input has "Path"', policy: ["Read"] },
      ])(
        "a read_file of $input is denied, not judged as a Read of nothing (policy $policy)",
        async ({ input, keys, policy }) => {
          config.approvalPolicy = policy;
          config.sessionEnv.FAKE_AGY_TOOL = "read_file";
          config.sessionEnv.FAKE_AGY_TOOL_INPUT = JSON.stringify(input);
          expect(await run("rawcall")).toBe(0);
          expect(hookDecisions()).toEqual([
            {
              decision: "deny",
              reason: `Sky couldn't read a path from agy's read_file call (${keys}), so it was not run`,
            },
          ]);
          expect(made()).toBe(false);
          expect(ofType("run.waiting")).toHaveLength(0);
        },
      );

      // each names the worktree's own README, so only its shape keeps it off the fast path
      test.each([
        { shape: "relative", pathIn: (_wt: string) => "README" },
        {
          shape: "with a `..`",
          pathIn: (wt: string) => `${wt}/../agt_1/README`,
        },
        {
          shape: "padded with a space",
          pathIn: (wt: string) => ` ${wt}/README`,
        },
      ])(
        "a read_file whose Path is $shape waits for a person under a policy that runs anything",
        async ({ pathIn }) => {
          decide = () => "deny";
          const path = pathIn(join(root, "worktrees", "agt_1"));
          expect(await rawcall("read_file", { Path: path })).toBe(0);
          expect(ofType("run.waiting").map((e) => e.payload.request)).toEqual([
            expect.objectContaining({ toolName: "Read" }),
          ]);
          expect(hookDecisions()).toEqual([
            { decision: "deny", reason: DENIED_NO_REASON },
          ]);
          expect(made()).toBe(false);
        },
      );

      test("an apply_patch with no path is denied, not judged as an edit of the worktree", async () => {
        expect(await rawcall("apply_patch", { patch: "x" })).toBe(0);
        expect(hookDecisions()).toEqual([
          {
            decision: "deny",
            reason: `Sky couldn't read which file agy's apply_patch call changes (its input has "patch"), so it was not run`,
          },
        ]);
        expect(made()).toBe(false);
      });

      test("an input that isn't an object is denied", async () => {
        expect(await rawcall("run_command", "touch made.txt")).toBe(0);
        expect(hookDecisions()).toEqual([
          {
            decision: "deny",
            reason:
              "Sky couldn't read the command in agy's run_command call (its input is not an object), so it was not run",
          },
        ]);
        expect(made()).toBe(false);
      });
    });

    test.each([
      ["unparseable", "{not json"],
      ["an array", "[]"],
      ["a string", '"x"'],
      ["null", "null"],
      ["empty", ""],
    ])(
      "a hooks.json that is %s refuses the run and is left byte for byte",
      async (_name, text) => {
        mkdirSync(configDir(), { recursive: true });
        writeFileSync(hooksFile(), text);
        expect(await run()).toBe(1);
        expect(ofType("run.failed")[0]?.payload.error).toMatch(
          /^agy_unavailable: Sky couldn't install the hook that holds agy's tool calls for approval \(agy's hooks\.json isn't a JSON object/,
        );
        expect(existsSync(logFile)).toBe(false);
        expect(readFileSync(hooksFile(), "utf8")).toBe(text);
        expect(readdirSync(configDir())).toEqual(["hooks.json"]);
      },
    );

    test.each([
      [500, 500],
      [50, 180],
    ])(
      "a hook timeout of %i s already on Sky's group is written as %i s: the longer of it and this run's",
      async (existing, written) => {
        mkdirSync(configDir(), { recursive: true });
        writeFileSync(
          hooksFile(),
          JSON.stringify({
            hooks: {
              PreToolUse: [
                {
                  matcher: "^old$",
                  hooks: [
                    { type: "command", command: script(), timeout: existing },
                  ],
                },
              ],
            },
          }),
        );
        expect(await run()).toBe(0);
        expect(sent()[0].hooks.content.hooks.PreToolUse).toEqual([
          {
            matcher: AGY_HOOK_MATCHER,
            hooks: [{ type: "command", command: script(), timeout: written }],
          },
        ]);
        expect(readdirSync(configDir())).toEqual([]);
      },
    );

    test("a lock a dead process held doesn't stop the run", async () => {
      mkdirSync(configDir(), { recursive: true });
      writeFileSync(join(configDir(), "sky-agy-gate.lock"), "2147483646");
      expect(await run()).toBe(0);
      expect(hookDecisions()).toEqual([{ decision: "allow" }]);
      expect(readdirSync(configDir())).toEqual([]);
    });

    test("a settings file that can't be written fails a Gemini key run before agy starts", async () => {
      mkdirSync(join(agyDirOf({ HOME: home }), "settings.json"), {
        recursive: true,
      });
      expect(await run(undefined, { held: { GEMINI_API_KEY: "k" } })).toBe(1);
      expect(ofType("run.failed")[0]?.payload.error).toMatch(
        /^agy_unavailable: agy can't be pointed at the Gemini key/,
      );
      expect(existsSync(logFile)).toBe(false);
    });

    test("a brokered publish whose tool step arrives after the hook still releases its token", async () => {
      config.sessionEnv.FAKE_AGY_COMMAND = `${process.execPath} ${process.argv[1]} sync`;
      expect(
        await run("unannounced", {
          connector: { [CONNECTOR_ENV]: "conn_1" },
          brokerRuns: {} as never,
        }),
      ).toBe(0);
      const log = sent();
      expect(hookDecisions()).toEqual([{ decision: "allow" }]);
      expect(ofType("run.waiting")).toHaveLength(0);
      expect(
        log.find((m) => m.tokenFileAtRun !== undefined).tokenFileAtRun,
      ).toBe(true);
      expect(
        log.find((m) => m.tokenFileAfter !== undefined).tokenFileAfter,
      ).toBe(false);
    });
  });

  test("SKY_AGY_MODEL and SKY_AGY_EFFORT are agy's --model and --effort", async () => {
    config.agyModel = "gemini-x";
    config.agyEffort = "high";
    expect(await run()).toBe(0);
    expect(sent()[0].argv).toEqual([
      "acp",
      "--disable-telemetry",
      "--model",
      "gemini-x",
      "--effort",
      "high",
    ]);
  });

  test("speaks the ACP handshake with session/new in the worktree and records the turn", async () => {
    expect(await run()).toBe(0);
    const log = sent();
    expect(log.find((m) => m.method === "initialize")).toMatchObject({
      jsonrpc: "2.0",
      params: { protocolVersion: 1 },
    });
    expect(log.find((m) => m.method === "session/new").params).toEqual({
      cwd: expect.stringMatching(/worktrees\/agt_1$/),
      mcpServers: [],
    });
    expect(
      log.find((m) => m.method === "session/prompt").params.prompt[0].text,
    ).toMatch(/make a file$/);
    expect(ofType("run.started")[0]?.payload).toEqual({
      sessionId: "agy_sess_1",
    });
    expect(ofType("run.finished")[0]?.payload.summary).toBe("made it");
    expect(
      git(join(root, "worktrees", "agt_1"), "show", "--name-only", "--format="),
    ).toBe("made.txt");
  });

  test("a follow-up resumes its session in the worktree", async () => {
    config.sessionId = "agy_sess_1";
    config.approvalPolicy = [];
    expect(await run()).toBe(0);
    const log = sent();
    expect(log.some((m) => m.method === "session/new")).toBe(false);
    expect(log.find((m) => m.method === "session/resume").params).toEqual({
      sessionId: "agy_sess_1",
      cwd: expect.stringMatching(/worktrees\/agt_1$/),
      mcpServers: [],
    });
  });

  test("a session agy doesn't have fails the run saying so", async () => {
    config.sessionId = "gone";
    expect(await run()).toBe(1);
    expect(ofType("run.failed")[0]?.payload.error).toContain(
      "agy has no session gone to resume: no such session",
    );
  });

  describe("brokered publish, sync and fetch", () => {
    const plan = {
      localBranch: "claude/agt_1",
      branch: "claude/agt_1",
      base: "main",
      head: "a".repeat(40),
      mergeBase: "b".repeat(40),
      commits: [{ sha: "a".repeat(40), subject: "Add a" }],
      files: [{ path: "a.txt", added: 1, removed: 0 }],
    };
    const publishRun = vi.fn<NonNullable<BrokerDeps["publishRun"]>>();
    const fetchRun = vi.fn<NonNullable<BrokerDeps["fetchRun"]>>();
    const syncRun = vi.fn<NonNullable<BrokerDeps["syncRun"]>>();
    const command = (op: string) =>
      `${process.execPath} ${process.argv[1]} ${op}`;
    const brokering = (scenario: string) =>
      run(scenario, {
        connector: { [CONNECTOR_ENV]: "conn_1" },
        brokerRuns: { publishRun, syncRun, fetchRun } as never,
      });
    const approvals = () =>
      ofType("run.waiting").map((e) =>
        "toolName" in e.payload.request ? e.payload.request.toolName : "",
      );

    beforeEach(() => {
      publishRun.mockReset().mockImplementation(async (_v, _e, io, hooks) => {
        await hooks?.review?.(plan as never);
        io.stdout("https://github.com/o/r/pull/9\n");
        return 0;
      });
      fetchRun.mockReset().mockImplementation(async (_a, _e, io) => {
        io.stdout("fetched\n");
        return 0;
      });
      syncRun.mockReset();
    });

    test("publish asks nothing as a Bash call, gets its token through a 0600 file, and opens the broker's one approval", async () => {
      config.sessionEnv.FAKE_AGY_OP = "publish";
      config.sessionEnv.FAKE_AGY_COMMAND = `${command("publish")} --title T`;
      expect(await brokering("publish")).toBe(0);
      const log = sent();
      expect(log[0].env.brokerSocket).toMatch(/broker\.sock$/);
      expect(log[0].env.tokenFile).toMatch(/broker-token$/);
      expect(log[0].env.connector).toBeNull();
      expect(
        log.find((m) => m.tokenFileAtRun !== undefined).tokenFileAtRun,
      ).toBe(true);
      expect(approvals()).toEqual(["Publish"]);
      // the hook let the call through, and only the broker's approval was asked
      expect(hookDecisions()).toEqual([{ decision: "allow" }]);
      expect(publishRun).toHaveBeenCalledOnce();
      expect(
        log
          .find((m) => m.brokerReply)
          .brokerReply.some((l: { s?: string }) => l.s?.includes("pull/9")),
      ).toBe(true);
      expect(
        log.find((m) => m.tokenFileAfter !== undefined).tokenFileAfter,
      ).toBe(false);
      expect(
        log.find((m) => m.method === "session/prompt").params.prompt[0].text,
      ).toContain("publish");
    });

    test("a denied publish is refused by the broker's own approval", async () => {
      decide = () => "deny";
      config.sessionEnv.FAKE_AGY_OP = "publish";
      config.sessionEnv.FAKE_AGY_COMMAND = `${command("publish")} --title T`;
      expect(await brokering("publish")).toBe(0);
      expect(approvals()).toEqual(["Publish"]);
      expect(
        sent()
          .find((m) => m.brokerReply)
          .brokerReply.at(-1).code,
      ).not.toBe(0);
    });

    test("a second publish, sync or fetch while one is in progress is denied with the reason, and the first still runs", async () => {
      const call = { CommandLine: command("sync") };
      config.sessionEnv.FAKE_AGY_TOOLS = JSON.stringify([
        ["run_command", call],
        ["run_command", call],
      ]);
      expect(await brokering("rawcalls")).toBe(0);
      expect(hookDecisions()).toEqual([
        { decision: "allow" },
        {
          decision: "deny",
          reason:
            "another publish, sync or fetch from this run is still in progress, so this one was not run",
        },
      ]);
      expect(approvals()).toEqual([]);
    });

    test("fetch runs through the broker with no approval at all", async () => {
      config.sessionEnv.FAKE_AGY_OP = "fetch";
      config.sessionEnv.FAKE_AGY_COMMAND = command("fetch main");
      expect(await brokering("publish")).toBe(0);
      expect(approvals()).toEqual([]);
      expect(fetchRun).toHaveBeenCalledOnce();
      expect(fetchRun.mock.calls[0]?.[0]).toEqual(["b"]);
    });

    test("a sync command is the broker's: no Bash approval, and its token is written", async () => {
      config.sessionEnv.FAKE_AGY_COMMAND = command("sync");
      expect(await brokering("held")).toBe(0);
      expect(approvals()).toEqual([]);
      expect(
        sent().find((m) => m.tokenFileAtRun !== undefined).tokenFileAtRun,
      ).toBe(true);
    });

    test("without a connector the run says publish and sync are unavailable", async () => {
      expect(await run()).toBe(0);
      expect(warnings.join("\n")).toContain("publish and sync are unavailable");
      expect(
        sent().find((m) => m.method === "session/prompt").params.prompt[0].text,
      ).not.toContain("publish");
    });

    test("the same words in another form of command are an ordinary Bash call", async () => {
      config.sessionEnv.FAKE_AGY_COMMAND = `${command("publish")} && echo hi`;
      expect(await brokering("shell")).toBe(0);
      expect(approvals()).toEqual(["Bash"]);
      expect(publishRun).not.toHaveBeenCalled();
    });
  });

  describe("refusals", () => {
    test("Authentication required on initialize (-32000) fails the run as agy_unavailable", async () => {
      config.sessionEnv.FAKE_AGY_FAIL = "initialize";
      expect(await run()).toBe(1);
      expect(ofType("run.failed")[0]?.payload.error).toMatch(
        /^agy_unavailable: agy needs a sign-in and refused this environment's AGY_OAUTH_TOKEN or GEMINI_API_KEY \(agy said: Authentication required/,
      );
      expect(existsSync(tokenFile())).toBe(false);
    });

    test("Authentication required during the prompt turn (-32000) fails the run the same way", async () => {
      config.sessionEnv.FAKE_AGY_ERROR = "Authentication required";
      config.sessionEnv.FAKE_AGY_CODE = "-32000";
      expect(await run("error")).toBe(1);
      expect(ofType("run.failed")[0]?.payload.error).toMatch(
        /^agy_unavailable: agy needs a sign-in/,
      );
      expect(existsSync(tokenFile())).toBe(false);
    });

    test.each([
      [
        "RESOURCE_EXHAUSTED: quota exceeded",
        /^agy_unavailable: Google is out of quota/,
      ],
      [
        "429 Too Many Requests",
        /^agy_unavailable: Google rate-limited this run/,
      ],
    ])(
      "a turn failing with %s is agy_unavailable",
      async (message, expected) => {
        config.sessionEnv.FAKE_AGY_ERROR = message;
        expect(await run("error")).toBe(1);
        expect(ofType("run.failed")[0]?.payload.error).toMatch(expected);
      },
    );

    test("any other failure keeps its own words", async () => {
      config.sessionEnv.FAKE_AGY_ERROR = "the model fell over";
      expect(await run("error")).toBe(1);
      expect(ofType("run.failed")[0]?.payload.error).toBe(
        "the model fell over",
      );
    });

    test("a run holding neither credential fails before agy starts", async () => {
      expect(await run(undefined, { held: {} })).toBe(1);
      expect(ofType("run.failed")[0]?.payload.error).toMatch(
        /^agy_unavailable: this environment has neither AGY_OAUTH_TOKEN nor GEMINI_API_KEY/,
      );
      expect(existsSync(logFile)).toBe(false);
    });
  });
});
