import { execFileSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { PassThrough } from "node:stream";
import {
  type Decision,
  PendingRequest,
  type RequestId,
  type RunnerEventPost,
} from "@sky/shared";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import type { BrokerDeps } from "./broker.js";
import { type Config, loadConfig } from "./config.js";
import { CONNECTOR_ENV } from "./connector.js";
import type { PostEvent } from "./events.js";
import {
  AcpConnection,
  AcpError,
  DEFAULT_FX_MODEL,
  fxInstructions,
  fxToolCallOf,
  fxUnavailable,
  gatewayUnavailable,
  modelOf,
  type PermissionOption,
  permissionReply,
  runFxSession,
  updateText,
} from "./fx.js";
import { policyOutcome } from "./policy.js";
import type { AwaitDecision } from "./requests.js";

const base = {
  AGENT_ID: "agt_1",
  RUN_ID: "run_1",
  PROMPT: "do it",
  API_BASE_URL: "http://api.test",
  AGENT_TOKEN: "tok",
};

const OPTIONS: PermissionOption[] = [
  { optionId: "allow_once", kind: "allow_once" },
  { optionId: "allow_always", kind: "allow_always" },
  { optionId: "reject_once", kind: "reject_once" },
];

describe("SKY_RUNTIME=fx", () => {
  test("needs the AI Gateway key and no Claude credential", () => {
    expect(() => loadConfig({ ...base, SKY_RUNTIME: "fx" })).toThrow(
      /AI_GATEWAY_API_KEY/,
    );
    const config = loadConfig({
      ...base,
      SKY_RUNTIME: "fx",
      AI_GATEWAY_API_KEY: "k",
    });
    expect(config.runtime).toBe("fx");
    expect(config.fxModel).toBeUndefined();
  });

  test("SKY_FX_MODEL names the model, for an fx run only", () => {
    const fx = { ...base, SKY_RUNTIME: "fx", AI_GATEWAY_API_KEY: "k" };
    expect(loadConfig({ ...fx, SKY_FX_MODEL: "openai/gpt-5.4" }).fxModel).toBe(
      "openai/gpt-5.4",
    );
    expect(loadConfig({ ...fx, SKY_FX_MODEL: "" }).fxModel).toBeUndefined();
    expect(
      loadConfig({
        ...base,
        CLAUDE_CODE_OAUTH_TOKEN: "t",
        SKY_FX_MODEL: "openai/gpt-5.4",
      }).fxModel,
    ).toBeUndefined();
  });
});

describe("permissionReply", () => {
  test("allow picks allow_once, reject picks reject_once, never allow_always", () => {
    expect(permissionReply(OPTIONS, "allow")).toEqual({
      outcome: { outcome: "selected", optionId: "allow_once" },
    });
    expect(permissionReply(OPTIONS, "reject")).toEqual({
      outcome: { outcome: "selected", optionId: "reject_once" },
    });
    expect(permissionReply(OPTIONS, "cancel")).toEqual({
      outcome: { outcome: "cancelled" },
    });
  });

  test("an allow with no allow_once among the options is a refusal, never allow_always", () => {
    expect(
      permissionReply(
        [
          { optionId: "a", kind: "allow_always" },
          { optionId: "r", kind: "reject_once" },
        ],
        "allow",
      ),
    ).toEqual({ outcome: { outcome: "selected", optionId: "r" } });
    expect(
      permissionReply([{ optionId: "a", kind: "allow_always" }], "allow"),
    ).toEqual({ outcome: { outcome: "cancelled" } });
    expect(
      permissionReply([{ optionId: "a", kind: "allow_always" }], "reject"),
    ).toEqual({ outcome: { outcome: "cancelled" } });
  });
});

describe("fxToolCallOf", () => {
  const cwd = "/workspace/worktrees/agt_1";

  test("fx's shell is Bash with the command from rawInput", () => {
    expect(
      fxToolCallOf(
        {
          name: "shell",
          title: "shell.run git push",
          kind: "execute",
          rawInput: { action: "run", command: "git push origin main" },
        },
        cwd,
      ),
    ).toEqual({
      toolName: "Bash",
      input: { command: "git push origin main" },
      files: [],
    });
  });

  test("a shell call with no command is Bash with an empty one, which no pattern names", () => {
    expect(
      fxToolCallOf({ name: "shell", rawInput: { action: "poll" } }, cwd),
    ).toMatchObject({ toolName: "Bash", input: { command: "" } });
  });

  test("a shell call with no readable command is Bash under its title", () => {
    for (const rawInput of [{ action: "poll" }, { command: "  " }, undefined])
      expect(
        fxToolCallOf(
          { name: "shell", title: "git push origin main", rawInput },
          cwd,
        ),
      ).toMatchObject({
        toolName: "Bash",
        input: { command: "git push origin main" },
      });
  });

  test("write_file is Write and any other file change is Edit, each with an absolute file_path", () => {
    expect(
      fxToolCallOf(
        {
          name: "write_file",
          kind: "edit",
          rawInput: { path: "src/a.ts", content: "x" },
        },
        cwd,
      ),
    ).toMatchObject({
      toolName: "Write",
      input: { file_path: `${cwd}/src/a.ts` },
      files: [`${cwd}/src/a.ts`],
    });
    expect(
      fxToolCallOf(
        { name: "edit_file", kind: "edit", rawInput: { path: "/etc/hosts" } },
        cwd,
      ),
    ).toMatchObject({
      toolName: "Edit",
      input: { file_path: "/etc/hosts" },
      files: ["/etc/hosts"],
    });
  });

  test("any other tool keeps fx's name and input", () => {
    expect(
      fxToolCallOf({ name: "web_fetch", rawInput: { url: "u" } }, cwd),
    ).toEqual({ toolName: "web_fetch", input: { url: "u" }, files: [] });
  });

  test("the mapped calls get the decision a Claude Code call does under the same policy", () => {
    const scope = {
      root: cwd,
      cwd,
      realpath: (p: string) => p,
      isSymlink: () => false,
      home: "/home/sprite",
      storeHome: undefined,
      scratch: "/tmp/scratch",
    };
    const auto = { defaults: true, commands: [] };
    const outcome = (
      policy: string[],
      call: Parameters<typeof fxToolCallOf>[0],
    ) => {
      const { toolName, input } = fxToolCallOf(call, cwd);
      return policyOutcome(policy, auto, scope, toolName, input);
    };
    const shell = (command: string) => ({
      name: "shell",
      kind: "execute",
      rawInput: { action: "run", command },
    });
    // a pattern that names the command holds it, as for Claude Code's Bash
    expect(outcome(["Bash(git push:*)"], shell("git push origin x"))).toBe(
      "hold",
    );
    expect(outcome(["Bash(git push:*)"], shell("git status"))).toBe("run");
    // a bare Bash pattern holds all but the default read-only commands
    expect(outcome(["Bash"], shell("touch a"))).toBe("hold");
    expect(outcome(["Bash"], shell("git status"))).toBe("auto-approved");
    expect(outcome([], shell("rm -rf x"))).toBe("run");
    expect(
      outcome(["Write"], {
        name: "write_file",
        kind: "edit",
        rawInput: { path: "a.txt", content: "" },
      }),
    ).toBe("hold");
    expect(
      outcome(["Write(/other:*)"], {
        name: "write_file",
        kind: "edit",
        rawInput: { path: "a.txt", content: "" },
      }),
    ).toBe("run");
  });
});

describe("updateText, modelOf, gatewayUnavailable, fxInstructions", () => {
  test("updateText joins text blocks and names a diff's path", () => {
    expect(
      updateText([
        { type: "content", content: { type: "text", text: "a" } },
        { type: "diff", path: "x.ts" },
        { type: "content", content: { type: "image" } },
        "junk",
      ]),
    ).toBe("a\ndiff x.ts");
    expect(updateText(undefined)).toBe("");
  });

  test("modelOf reads the session's model option", () => {
    expect(
      modelOf({
        configOptions: [
          { id: "provider", currentValue: "gateway" },
          { id: "model", currentValue: "anthropic/claude-sonnet-5.5" },
        ],
      }),
    ).toBe("anthropic/claude-sonnet-5.5");
    expect(modelOf({ sessionId: "s" })).toBeUndefined();
    expect(modelOf(null)).toBeUndefined();
  });

  test.each([
    ["402 Payment Required: insufficient funds", "credit"],
    ["request failed with status 429 Too Many Requests", "rate"],
    ["Invalid API key", "key"],
    ["the context window is full", undefined],
  ])("%s", (said, cause) => {
    expect(gatewayUnavailable(said)).toBe(cause);
  });

  test("an unavailable run's error starts with fx_unavailable:", () => {
    expect(fxUnavailable("credit", " out of credit ")).toBe(
      "fx_unavailable: the AI Gateway is out of credit (fx said: out of credit)",
    );
  });

  test("the instructions carry the publish commands only with a broker", () => {
    const without = fxInstructions({
      broker: false,
      holdMs: 60_000,
      checks: [],
      notes: [],
    });
    expect(without).not.toContain("publish");
    const withBroker = fxInstructions({
      broker: true,
      holdMs: 60_000,
      checks: ["pnpm test"],
      notes: ["rebased"],
    });
    expect(withBroker).toContain("publish");
    expect(withBroker).toContain("- pnpm test");
    expect(withBroker).toContain("- rebased");
  });

  test("the instructions carry the memory budget only on a capped run", () => {
    const capped = fxInstructions({
      broker: false,
      holdMs: 60_000,
      checks: [],
      notes: [],
      memoryCapMb: 7424,
    });
    expect(capped).toContain("7424 MB");
    expect(capped).toContain(
      "dispatch at most 2 subagents at a time, and never run two builds, type checks or test suites at once",
    );
    expect(
      fxInstructions({ broker: false, holdMs: 60_000, checks: [], notes: [] }),
    ).not.toContain("Memory budget");
  });
});

describe("AcpConnection framing", () => {
  const connect = () => {
    const stdin = new PassThrough();
    const stdout = new PassThrough();
    const stderr = new PassThrough();
    const child = Object.assign(new (require("node:events").EventEmitter)(), {
      stdin,
      stdout,
      stderr,
      exitCode: null,
      signalCode: null,
      kill: vi.fn(),
    });
    const written: unknown[] = [];
    stdin.on("data", (chunk: Buffer) => {
      for (const line of chunk.toString().split("\n").filter(Boolean))
        written.push(JSON.parse(line));
    });
    const warnings: string[] = [];
    const acp = new AcpConnection(child as never, (m) => warnings.push(m));
    const serve = (message: unknown) =>
      stdout.write(
        `${typeof message === "string" ? message : JSON.stringify(message)}\n`,
      );
    return { acp, written, warnings, serve, child };
  };
  const tick = () => new Promise((r) => setTimeout(r, 10));

  test("sends JSON-RPC 2.0 requests and notifications, one per line, and matches replies by id", async () => {
    const { acp, written, serve } = connect();
    const reply = acp.request("initialize", {
      protocolVersion: 1,
      clientCapabilities: {},
    });
    acp.notify("session/cancel", { sessionId: "s" });
    await tick();
    expect(written).toEqual([
      {
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: { protocolVersion: 1, clientCapabilities: {} },
      },
      { jsonrpc: "2.0", method: "session/cancel", params: { sessionId: "s" } },
    ]);
    serve({ jsonrpc: "2.0", id: 1, result: { protocolVersion: 1 } });
    await expect(reply).resolves.toEqual({ protocolVersion: 1 });
  });

  test("an error reply rejects with its code and message", async () => {
    const { acp, serve } = connect();
    const reply = acp.request("session/new", {});
    serve({ id: 1, error: { code: -32602, message: "bad cwd" } });
    await expect(reply).rejects.toEqual(new AcpError(-32602, "bad cwd"));
  });

  test("a malformed line is warned of and dropped, and the next frame still lands", async () => {
    const { acp, warnings, serve } = connect();
    const seen: string[] = [];
    acp.onNotification = (method) => seen.push(method);
    const reply = acp.request("ping");
    serve("this is not json");
    serve("[1, 2]");
    serve({ jsonrpc: "2.0" });
    serve({ method: 7 });
    serve({ method: "session/update", params: {} });
    serve({ id: 1, result: "pong" });
    await expect(reply).resolves.toBe("pong");
    expect(seen).toEqual(["session/update"]);
    expect(warnings).toHaveLength(4);
    expect(warnings[0]).toContain("isn't JSON");
  });

  test("a request from fx is answered with the handler's result, or an error when it throws", async () => {
    const { acp, written, serve } = connect();
    acp.onRequest = async (id, method) => {
      if (method === "ok") return { id };
      throw new AcpError(-32601, "nope");
    };
    serve({ jsonrpc: "2.0", id: "a", method: "ok", params: {} });
    serve({ jsonrpc: "2.0", id: 9, method: "bad", params: {} });
    await tick();
    expect(written).toEqual([
      { jsonrpc: "2.0", id: "a", result: { id: "a" } },
      { jsonrpc: "2.0", id: 9, error: { code: -32601, message: "nope" } },
    ]);
  });

  test("an exit rejects a call in flight, with the process's stderr tail", async () => {
    const { acp, child } = connect();
    const reply = acp.request("session/prompt");
    child.stderr.write("fx: panic\n");
    await tick();
    child.emit("exit", 3, null);
    await expect(reply).rejects.toThrow(/exit 3: fx: panic/);
    await expect(acp.exited).resolves.toMatchObject({ status: "exited" });
  });

  test("a timeout rejects the call", async () => {
    const { acp } = connect();
    await expect(acp.request("slow", {}, { timeoutMs: 20 })).rejects.toThrow(
      /didn't answer slow/,
    );
  });
});

// an `fx acp` that speaks ACP over stdio the way the real one was observed to (fx 0.0.18): the frames
// are the ones `fx acp --ask` sent, and FAKE_FX_SCENARIO picks what the turn does
const FAKE_FX = `#!/usr/bin/env node
const { createInterface } = require("node:readline");
const fs = require("node:fs");
const net = require("node:net");
const log = (v) => fs.appendFileSync(process.env.FAKE_FX_LOG, JSON.stringify(v) + "\\n");
const argv = process.argv.slice(2);
log({ argv, cwd: process.cwd(), env: {
  key: process.env.AI_GATEWAY_API_KEY ?? null,
  token: process.env.AGENT_TOKEN ?? null,
  connector: process.env.GITHUB_CONNECTOR ?? null,
  brokerSocket: process.env.SKY_BROKER_SOCKET ?? null,
  tokenFile: process.env.SKY_BROKER_TOKEN_FILE ?? null,
} });
const send = (m) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...m }) + "\\n");
const SID = "fx_sess_1";
const note = (update) => send({ method: "session/update", params: { sessionId: SID, update } });
const chunk = (kind, messageId, text) => note({ sessionUpdate: kind, messageId, content: { type: "text", text } });
let nextId = 100;
const waiting = new Map();
const ask = (method, params) => new Promise((res) => { const id = nextId++; waiting.set(id, res); send({ id, method, params }); });
const OPTIONS = [
  { optionId: "allow_once", name: "Allow once", kind: "allow_once" },
  { optionId: "allow_always", name: "Allow for this session", kind: "allow_always" },
  { optionId: "reject_once", name: "Reject", kind: "reject_once" },
];
const call = (toolCallId, name, kind, rawInput) =>
  note({ sessionUpdate: "tool_call", toolCallId, name, title: "Running", kind, status: "pending", rawInput });
const permission = async (toolCallId, name, kind, rawInput) => {
  const reply = await ask("session/request_permission", { sessionId: SID, toolCall: { toolCallId, name, title: name, kind, status: "pending", rawInput }, options: OPTIONS });
  log({ permission: { toolCallId, reply } });
  return reply.outcome.outcome === "selected" && reply.outcome.optionId === "allow_once";
};
const completed = (toolCallId, text, exit = 0) =>
  note({ sessionUpdate: "tool_call_update", toolCallId, status: "completed", content: [{ type: "content", content: { type: "text", text } }], command_result: { kind: "command", exit_code: exit } });
const failed = (toolCallId, text = "") =>
  note({ sessionUpdate: "tool_call_update", toolCallId, status: "failed", content: [{ type: "content", content: { type: "text", text } }] });
let promptId;
let cancelled = false;
const finish = (stopReason) => send({ id: promptId, result: { stopReason, usage: { inputTokens: 100, outputTokens: 30, cacheReadTokens: 20, cacheWriteTokens: 5, reasoningTokens: 0 } } });
const scenarios = {
  async shell() {
    chunk("agent_thought_chunk", "t1", "thinking about it");
    chunk("agent_message_chunk", "m1", "making ");
    chunk("agent_message_chunk", "m1", "a file");
    const command = process.env.FAKE_FX_COMMAND ?? "touch made.txt";
    call("call_1", "shell", "execute", { action: "run", command });
    if (await permission("call_1", "shell", "execute", { action: "run", command })) {
      fs.writeFileSync("made.txt", "");
      completed("call_1", "ok");
    } else failed("call_1", "rejected");
    chunk("agent_message_chunk", "m2", "made it");
    finish("end_turn");
  },
  async write() {
    const rawInput = { path: process.env.FAKE_FX_PATH ?? "y.txt", content: "alpha" };
    call("call_1", "write_file", "edit", rawInput);
    if (await permission("call_1", "write_file", "edit", rawInput)) {
      if (!rawInput.path.startsWith("/")) fs.writeFileSync(rawInput.path, "alpha");
      completed("call_1", "wrote " + rawInput.path);
    } else failed("call_1", "rejected");
    chunk("agent_message_chunk", "m1", "written");
    finish("end_turn");
  },
  // a shell call fx runs without asking, then a turn that waits to be cancelled
  async unasked() {
    call("call_1", "shell", "execute", { action: "run", command: "sleep 60" });
    note({ sessionUpdate: "tool_call_update", toolCallId: "call_1", status: "in_progress" });
    await new Promise((r) => { const poll = setInterval(() => { if (cancelled) { clearInterval(poll); r(); } }, 5); });
    note({ sessionUpdate: "tool_call_update", toolCallId: "call_1", status: "failed", content: [], command_result: { exit_code: null, signal: 15 } });
    finish("cancelled");
  },
  // a call approved and still running when a second one asks for approval
  async parallel() {
    const one = { action: "run", command: "touch one.txt" };
    call("call_1", "shell", "execute", one);
    await permission("call_1", "shell", "execute", one);
    const two = { action: "run", command: "touch two.txt" };
    call("call_2", "shell", "execute", two);
    await permission("call_2", "shell", "execute", two);
    completed("call_2", "ok");
    completed("call_1", "ok");
    finish("end_turn");
  },
  async nonzero() {
    call("call_1", "shell", "execute", { action: "run", command: "false" });
    await permission("call_1", "shell", "execute", { action: "run", command: "false" });
    completed("call_1", "boom", 2);
    finish("end_turn");
  },
  async malformed() {
    process.stdout.write("not json at all\\n[1]\\n{\\"jsonrpc\\":\\"2.0\\"}\\n");
    chunk("agent_message_chunk", "m1", "still fine");
    finish("end_turn");
  },
  async error() {
    send({ id: promptId, error: { code: -32000, message: process.env.FAKE_FX_ERROR } });
  },
  async refusal() {
    if (process.env.FAKE_FX_MESSAGE) chunk("agent_message_chunk", "m1", process.env.FAKE_FX_MESSAGE);
    finish(process.env.FAKE_FX_STOP ?? "refusal");
  },
  // one tool call shaped by FAKE_FX_CALL (name, kind, title, rawInput), asked about as given and then ended
  async custom() {
    const spec = JSON.parse(process.env.FAKE_FX_CALL);
    const frame = { toolCallId: "call_1", name: spec.name, kind: spec.kind, status: "pending", rawInput: spec.rawInput, ...(spec.title !== undefined && { title: spec.title }) };
    note({ sessionUpdate: "tool_call", ...frame });
    const reply = await ask("session/request_permission", { sessionId: SID, toolCall: frame, options: OPTIONS });
    log({ permission: { toolCallId: "call_1", reply } });
    if (reply.outcome.outcome === "selected" && reply.outcome.optionId === "allow_once") completed("call_1", "ok");
    else failed("call_1", "rejected");
    finish("end_turn");
  },
  async exits() { process.exit(4); },
  // the agent's own publish: the token reaches it through the file the runner wrote, and the broker serves it
  async publish() {
    const command = process.env.FAKE_FX_COMMAND;
    call("call_1", "shell", "execute", { action: "run", command });
    const allowed = await permission("call_1", "shell", "execute", { action: "run", command });
    log({ tokenFileAtRun: fs.existsSync(process.env.SKY_BROKER_TOKEN_FILE) });
    if (allowed) {
      const token = fs.readFileSync(process.env.SKY_BROKER_TOKEN_FILE, "utf8").trim();
      const lines = await new Promise((resolve) => {
        const out = [];
        const socket = net.createConnection(process.env.SKY_BROKER_SOCKET);
        let buf = "";
        socket.on("connect", () => socket.write(JSON.stringify({ op: "publish", title: "T", ...(process.env.FAKE_FX_NO_TOKEN ? {} : { token }) }) + "\\n"));
        socket.on("data", (d) => { buf += d; });
        socket.on("close", () => resolve(buf.trim().split("\\n").map((l) => JSON.parse(l))));
      });
      log({ brokerReply: lines });
      completed("call_1", "published");
    } else failed("call_1", "rejected");
    await new Promise((r) => setTimeout(r, 100));
    log({ tokenFileAfter: fs.existsSync(process.env.SKY_BROKER_TOKEN_FILE) });
    finish("end_turn");
  },
  // the agent's own publish, in flight until the run is stopped
  async publishHeld() {
    const command = process.env.FAKE_FX_COMMAND;
    call("call_1", "shell", "execute", { action: "run", command });
    await permission("call_1", "shell", "execute", { action: "run", command });
    log({ tokenFileAtRun: fs.existsSync(process.env.SKY_BROKER_TOKEN_FILE) });
    await new Promise((r) => { const poll = setInterval(() => { if (cancelled) { clearInterval(poll); r(); } }, 5); });
    failed("call_1", "cancelled");
    await new Promise((r) => setTimeout(r, 100));
    log({ tokenFileAfter: fs.existsSync(process.env.SKY_BROKER_TOKEN_FILE) });
    finish("cancelled");
  },
};
const model = () => argv[argv.indexOf("--model") + 1];
const opened = () => ({ sessionId: SID, configOptions: [{ id: "model", currentValue: process.env.FAKE_FX_MODEL ?? model() }] });
createInterface({ input: process.stdin }).on("line", (line) => {
  const m = JSON.parse(line);
  log(m);
  if (m.method === undefined) { const resolve = waiting.get(m.id); waiting.delete(m.id); resolve?.(m.result ?? m.error); return; }
  switch (m.method) {
    case "initialize": return send({ id: m.id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true, sessionCapabilities: { resume: {} } }, authMethods: [] } });
    case "session/new": return send({ id: m.id, result: opened() });
    case "session/resume":
      if (m.params.sessionId !== SID) return send({ id: m.id, error: { code: -32602, message: "no such session" } });
      return send({ id: m.id, result: opened() });
    case "session/prompt": promptId = m.id; setTimeout(() => scenarios[process.env.FAKE_FX_SCENARIO](), 10); return;
    case "session/cancel": cancelled = true; return;
  }
});
`;

const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", args, { cwd, encoding: "utf8" }).trim();

describe("runFxSession", () => {
  let root: string;
  let config: Config;
  let bin: string;
  let logFile: string;
  let events: RunnerEventPost[];
  /** The tool each wait was for, and the time it was given to be answered in, from when it was asked. */
  let waitLeft: { tool: string; leftMs: number }[];
  /** Whether other work was live as each wait opened, from the `work` the wait is given. */
  let waitBusy: (boolean | undefined)[];
  let warnings: string[];
  let decide: (request: {
    toolName?: string;
  }) => Decision["decision"] | "deny-with-reason" | "nobody";

  beforeEach(() => {
    vi.stubEnv("GITHUB_CONNECTOR", undefined);
    // a runner started from a run's own command holds none of these
    vi.stubEnv("SKY_BROKER_SOCKET", undefined);
    vi.stubEnv("SKY_BROKER_TOKEN", undefined);
    vi.stubEnv("SKY_BROKER_TOKEN_FILE", undefined);
    root = mkdtempSync(join(tmpdir(), "runner-fx-"));
    mkdirSync(join(root, "os-tmp"));
    vi.stubEnv("TMPDIR", join(root, "os-tmp"));
    mkdirSync(join(root, "home"));
    vi.stubEnv("HOME", join(root, "home"));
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
    bin = join(root, "fake-fx");
    writeFileSync(bin, FAKE_FX);
    chmodSync(bin, 0o755);
    logFile = join(root, "fx.log");
    events = [];
    waitLeft = [];
    waitBusy = [];
    warnings = [];
    decide = () => "approve";
    config = {
      runtime: "fx",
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
        FAKE_FX_LOG: logFile,
        FAKE_FX_SCENARIO: "shell",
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
    vi.unstubAllEnvs();
    rmSync(root, { recursive: true, force: true });
  });

  // the API refuses an approval whose request breaks the shared schema, which fails the run; the harness parses it the same way
  const post: PostEvent = async (event) => {
    if (event.type === "run.waiting")
      PendingRequest.parse(event.payload.request);
    events.push(event);
  };
  const awaitDecision: AwaitDecision = async (id, _signal, deadline, work) => {
    const requestId = id as RequestId;
    const waiting = events.find(
      (e) =>
        e.type === "run.waiting" && e.payload.request.requestId === requestId,
    );
    const request =
      waiting?.type === "run.waiting" ? waiting.payload.request : undefined;
    waitLeft.push({
      tool: request && "toolName" in request ? request.toolName : "",
      leftMs: deadline - Date.now(),
    });
    waitBusy.push(work?.busy());
    const verdict = decide(request && "toolName" in request ? request : {});
    if (verdict === "nobody") return { kind: "expired" };
    if (verdict === "deny-with-reason")
      return {
        kind: "decided",
        decision: { requestId, decision: "deny", reason: "not that file" },
      };
    if (verdict === "deny")
      return { kind: "decided", decision: { requestId, decision: "deny" } };
    return { kind: "decided", decision: { requestId, decision: "approve" } };
  };
  const run = (
    scenario?: string,
    options: {
      signal?: AbortSignal;
      connector?: NodeJS.ProcessEnv;
      brokerRuns?: Pick<BrokerDeps, "publishRun" | "syncRun">;
    } = {},
  ) => {
    if (scenario) config.sessionEnv.FAKE_FX_SCENARIO = scenario;
    return runFxSession(config, {
      post,
      awaitDecision,
      signal: options.signal ?? new AbortController().signal,
      warn: (line) => warnings.push(line),
      gatewayEnv: { AI_GATEWAY_API_KEY: "gw-key" },
      bin,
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
  const permissionReplies = () =>
    sent()
      .filter((m) => m.permission)
      .map((m) => m.permission.reply);

  const promptText = (): string =>
    sent().find((m) => m.method === "session/prompt").params.prompt[0].text;

  test("a capped run's prompt carries the memory budget for its cap", async () => {
    config.memoryCapMb = 7424;
    expect(await run()).toBe(0);
    expect(promptText()).toContain("under a 7424 MB memory cap");
  });

  test("an uncapped run's prompt carries no memory budget", async () => {
    expect(await run()).toBe(0);
    expect(promptText()).not.toContain("Memory budget");
  });

  test("starts fx on the pinned model in the worktree, speaks the ACP handshake and records the turn", async () => {
    vi.stubEnv("AGENT_TOKEN", "agent-secret");
    expect(await run()).toBe(0);
    const log = sent();
    expect(log[0].argv).toEqual([
      "acp",
      "--ask",
      "--provider",
      "gateway",
      "--model",
      DEFAULT_FX_MODEL,
    ]);
    expect(log[0].cwd).toMatch(/worktrees\/agt_1$/);
    // the key goes to fx alone; the runner's event token and the connector stay out
    expect(log[0].env).toEqual({
      key: "gw-key",
      token: null,
      connector: null,
      brokerSocket: null,
      tokenFile: null,
    });
    const init = log.find((m) => m.method === "initialize");
    expect(init).toMatchObject({
      jsonrpc: "2.0",
      params: { protocolVersion: 1 },
    });
    const opened = log.find((m) => m.method === "session/new");
    expect(opened.params).toEqual({
      cwd: expect.stringMatching(/worktrees\/agt_1$/),
      mcpServers: [],
    });
    const prompt = log.find((m) => m.method === "session/prompt");
    expect(prompt.params.sessionId).toBe("fx_sess_1");
    expect(prompt.params.prompt[0].text.endsWith("make a file")).toBe(true);
    // no connector: the prompt doesn't promise publish
    expect(prompt.params.prompt[0].text).not.toContain("publish");
    expect(ofType("run.started")[0]?.payload).toEqual({
      sessionId: "fx_sess_1",
    });
    expect(ofType("run.waiting").map((e) => e.payload.request)).toEqual([
      expect.objectContaining({
        kind: "approval",
        toolName: "Bash",
        toolSummary: "touch made.txt",
        toolInput: JSON.stringify({ command: "touch made.txt" }),
      }),
    ]);
    expect(permissionReplies()).toEqual([
      { outcome: { outcome: "selected", optionId: "allow_once" } },
    ]);
    expect(ofType("claude.PreToolUse")[0]?.payload).toMatchObject({
      toolName: "Bash",
      toolUseId: "call_1",
    });
    expect(ofType("claude.PostToolUse")[0]?.payload).toMatchObject({
      toolName: "Bash",
      output: "ok",
    });
    // thought and message chunks are posted whole, as text; the summary is the agent's last message
    expect(ofType("claude.Message").map((e) => e.payload.text)).toEqual([
      "thinking about it",
      "making a file",
      "made it",
    ]);
    const finished = ofType("run.finished")[0]?.payload;
    expect(finished?.summary).toBe("made it");
    expect(finished?.usage).toMatchObject({
      inputTokens: 125,
      outputTokens: 30,
      costUsd: 0,
    });
    expect(finished?.rollup?.run.files).toBe(1);
    expect(
      git(join(root, "worktrees", "agt_1"), "show", "--name-only", "--format="),
    ).toBe("made.txt");
    // the model the session reported is in the runner's log
    expect(warnings.some((w) => w.includes(`model ${DEFAULT_FX_MODEL}`))).toBe(
      true,
    );
  });

  test("SKY_FX_MODEL is the model fx is started with, and a different model it reports is warned of", async () => {
    config.fxModel = "openai/gpt-5.4";
    config.sessionEnv.FAKE_FX_MODEL = "openai/gpt-5.4-mini";
    expect(await run()).toBe(0);
    expect(sent()[0].argv.slice(-2)).toEqual(["--model", "openai/gpt-5.4"]);
    expect(
      ofType("runner.warning").map((e) => e.payload.message),
    ).toContainEqual(
      "fx is using the model openai/gpt-5.4-mini, not the openai/gpt-5.4 this run asked for",
    );
  });

  test("a call no policy pattern holds runs without asking", async () => {
    config.approvalPolicy = [];
    expect(await run()).toBe(0);
    expect(ofType("run.waiting")).toEqual([]);
    expect(permissionReplies()).toEqual([
      { outcome: { outcome: "selected", optionId: "allow_once" } },
    ]);
  });

  test("a default read-only command under a bare Bash pattern runs unasked, noted as auto-approved", async () => {
    config.sessionEnv.FAKE_FX_COMMAND = "git status";
    expect(await run()).toBe(0);
    expect(ofType("run.waiting")).toEqual([]);
    expect(ofType("claude.PreToolUse")[0]?.payload).toMatchObject({
      autoApproved: { verdict: "approved" },
    });
  });

  test("a denial answers reject_once, never allow_always, and the call is recorded as failed", async () => {
    decide = () => "deny-with-reason";
    expect(await run()).toBe(0);
    expect(permissionReplies()).toEqual([
      { outcome: { outcome: "selected", optionId: "reject_once" } },
    ]);
    expect(ofType("claude.PostToolUseFailure")[0]?.payload.error).toBe(
      "rejected",
    );
    expect(existsSync(join(root, "worktrees", "agt_1", "made.txt"))).toBe(
      false,
    );
  });

  test("a held write_file is a Write approval with the file's absolute path", async () => {
    expect(await run("write")).toBe(0);
    const request = ofType("run.waiting")[0]?.payload.request;
    expect(request).toMatchObject({
      kind: "approval",
      toolName: "Write",
      toolSummary: join(root, "worktrees", "agt_1", "y.txt"),
    });
    expect(
      git(join(root, "worktrees", "agt_1"), "show", "--name-only", "--format="),
    ).toBe("y.txt");
  });

  test("a write outside the worktree is held even when the policy would run it", async () => {
    config.approvalPolicy = [];
    config.sessionEnv.FAKE_FX_PATH = join(root, "elsewhere.txt");
    decide = () => "deny";
    expect(await run("write")).toBe(0);
    expect(ofType("run.waiting")).toHaveLength(1);
    expect(permissionReplies()).toEqual([
      { outcome: { outcome: "selected", optionId: "reject_once" } },
    ]);
    expect(existsSync(join(root, "elsewhere.txt"))).toBe(false);
  });

  test("no one answering in time cancels the call and fails the run waiting_timeout", async () => {
    decide = () => "nobody";
    expect(await run()).toBe(1);
    expect(permissionReplies()).toEqual([
      { outcome: { outcome: "cancelled" } },
    ]);
    expect(ofType("run.failed")[0]?.payload.error).toBe("waiting_timeout");
  });

  test("a non-zero exit is the call's output with its exit code", async () => {
    config.approvalPolicy = [];
    expect(await run("nonzero")).toBe(0);
    expect(ofType("claude.PostToolUse")[0]?.payload.output).toBe(
      "boom\n[exit code 2]",
    );
  });

  test("a stop sends session/cancel and fails the run with the stop's reason", async () => {
    config.approvalPolicy = [];
    const stop = new AbortController();
    const running = run("unasked", { signal: stop.signal });
    await vi.waitFor(() => expect(ofType("claude.PreToolUse")).toHaveLength(1));
    stop.abort("SIGTERM");
    expect(await running).toBe(1);
    expect(sent().some((m) => m.method === "session/cancel")).toBe(true);
    expect(ofType("run.failed")[0]?.payload.error).toBe(
      "interrupted by SIGTERM",
    );
    // the call the cancel cut short is recorded
    expect(ofType("claude.PostToolUseFailure")[0]?.payload.error).toBe(
      "the command ended on signal 15",
    );
  });

  test("a stop that landed before fx started cancels the session once there is one", async () => {
    const stop = new AbortController();
    stop.abort("SIGTERM");
    expect(await run("unasked", { signal: stop.signal })).toBe(1);
    expect(ofType("run.failed")[0]?.payload.error).toBe(
      "interrupted by SIGTERM",
    );
  });

  test("a follow-up resumes its session, which replays nothing", async () => {
    config.sessionId = "fx_sess_1";
    config.approvalPolicy = [];
    expect(await run()).toBe(0);
    const log = sent();
    expect(log.some((m) => m.method === "session/new")).toBe(false);
    expect(log.find((m) => m.method === "session/resume").params).toEqual({
      sessionId: "fx_sess_1",
      cwd: expect.stringMatching(/worktrees\/agt_1$/),
      mcpServers: [],
    });
    expect(ofType("run.started")[0]?.payload.sessionId).toBe("fx_sess_1");
  });

  test("a session fx doesn't have fails the run saying so", async () => {
    config.sessionId = "gone";
    expect(await run()).toBe(1);
    expect(ofType("run.failed")[0]?.payload.error).toContain(
      "fx has no session gone to resume: no such session",
    );
  });

  test("malformed frames from fx are warned of and the run goes on", async () => {
    expect(await run("malformed")).toBe(0);
    expect(warnings.filter((w) => w.includes("fx wrote"))).toHaveLength(3);
    expect(ofType("run.finished")[0]?.payload.summary).toBe("still fine");
  });

  test.each([
    [
      "402 Payment Required",
      /^fx_unavailable: the AI Gateway is out of credit \(fx said: 402/,
    ],
    [
      "429 Too Many Requests",
      /^fx_unavailable: the AI Gateway rate-limited this run/,
    ],
    [
      "Invalid API key",
      /^fx_unavailable: the AI Gateway refused this environment's AI_GATEWAY_API_KEY/,
    ],
  ])(
    "a turn the gateway refuses (%s) fails as fx_unavailable",
    async (said, expected) => {
      config.sessionEnv.FAKE_FX_ERROR = said;
      expect(await run("error")).toBe(1);
      expect(ofType("run.failed")[0]?.payload.error).toMatch(expected);
    },
  );

  test("any other failure keeps its own words", async () => {
    config.sessionEnv.FAKE_FX_ERROR = "the model is overloaded";
    expect(await run("error")).toBe(1);
    expect(ofType("run.failed")[0]?.payload.error).toBe(
      "the model is overloaded",
    );
  });

  test("a stop reason other than end_turn fails the run", async () => {
    expect(await run("refusal")).toBe(1);
    expect(ofType("run.failed")[0]?.payload.error).toBe(
      "fx ended the turn: refusal",
    );
  });

  test("a stop reason other than end_turn, with a last message, fails the run naming both", async () => {
    config.sessionEnv.FAKE_FX_STOP = "max_tokens";
    config.sessionEnv.FAKE_FX_MESSAGE = "the context is full";
    expect(await run("refusal")).toBe(1);
    expect(ofType("run.failed")[0]?.payload.error).toBe(
      "fx ended the turn: max_tokens (the context is full)",
    );
  });

  test.each([
    [
      "402 Payment Required: insufficient credits",
      /^fx_unavailable: the AI Gateway is out of credit \(fx said: fx ended the turn: refusal \(402/,
    ],
    [
      "429 Too Many Requests",
      /^fx_unavailable: the AI Gateway rate-limited this run \(fx said: fx ended the turn: refusal \(429/,
    ],
    [
      "Invalid API key",
      /^fx_unavailable: the AI Gateway refused this environment's AI_GATEWAY_API_KEY \(fx said: fx ended the turn: refusal \(Invalid/,
    ],
  ])(
    "a stop reason whose last message is the gateway refusing (%s) fails as fx_unavailable",
    async (message, expected) => {
      config.sessionEnv.FAKE_FX_MESSAGE = message;
      expect(await run("refusal")).toBe(1);
      expect(ofType("run.failed")[0]?.payload.error).toMatch(expected);
    },
  );

  describe("a shell call whose command Sky can't read", () => {
    const shellCall = (title?: string) =>
      JSON.stringify({
        name: "shell",
        kind: "execute",
        rawInput: { action: "poll" },
        ...(title !== undefined && { title }),
      });

    test("is asked about under its title, as Bash, and the run goes on", async () => {
      config.sessionEnv.FAKE_FX_CALL = shellCall("git push origin main");
      const exit = await run("custom");
      expect(ofType("run.failed").map((e) => e.payload.error)).toEqual([]);
      expect(exit).toBe(0);
      expect(ofType("run.waiting").map((e) => e.payload.request)).toEqual([
        expect.objectContaining({
          kind: "approval",
          toolName: "Bash",
          toolSummary: "git push origin main",
          toolInput: JSON.stringify({ command: "git push origin main" }),
        }),
      ]);
      expect(permissionReplies()).toEqual([
        { outcome: { outcome: "selected", optionId: "allow_once" } },
      ]);
      expect(ofType("run.finished")).toHaveLength(1);
    });

    test("with no title either is asked about under the tool's name, and the run goes on", async () => {
      config.sessionEnv.FAKE_FX_CALL = shellCall();
      const exit = await run("custom");
      expect(ofType("run.failed").map((e) => e.payload.error)).toEqual([]);
      expect(exit).toBe(0);
      expect(ofType("run.waiting").map((e) => e.payload.request)).toEqual([
        expect.objectContaining({
          kind: "approval",
          toolName: "Bash",
          toolSummary: "Bash",
          toolInput: JSON.stringify({ command: "" }),
        }),
      ]);
      expect(ofType("run.finished")).toHaveLength(1);
    });
  });

  describe("a write_file with a relative file_path", () => {
    const writeCall = (file_path: string) =>
      JSON.stringify({
        name: "write_file",
        kind: "edit",
        rawInput: { file_path, content: "x" },
      });
    const worktree = () => join(root, "worktrees", "agt_1");

    test("is held under a rule naming the absolute path inside the worktree", async () => {
      config.approvalPolicy = [`Write(${join(worktree(), "sub", "a.txt")})`];
      config.sessionEnv.FAKE_FX_CALL = writeCall("sub/a.txt");
      expect(await run("custom")).toBe(0);
      const request = ofType("run.waiting")[0]?.payload.request;
      expect(request).toMatchObject({
        toolName: "Write",
        toolSummary: join(worktree(), "sub", "a.txt"),
      });
      expect(JSON.parse((request as { toolInput: string }).toolInput)).toEqual({
        file_path: join(worktree(), "sub", "a.txt"),
        content: "x",
      });
    });

    test("that resolves outside the worktree is held with the path it resolves to", async () => {
      config.approvalPolicy = [];
      config.sessionEnv.FAKE_FX_CALL = writeCall("../outside.txt");
      decide = () => "deny";
      expect(await run("custom")).toBe(0);
      expect(ofType("run.waiting").map((e) => e.payload.request)).toMatchObject(
        [
          {
            toolName: "Write",
            toolSummary: join(root, "worktrees", "outside.txt"),
          },
        ],
      );
      expect(permissionReplies()).toEqual([
        { outcome: { outcome: "selected", optionId: "reject_once" } },
      ]);
    });
  });

  test("a shell call whose command Sky can't read is held, even under a read-only title", async () => {
    // a bare `Bash` rule auto-approves `git status`, but here it is only fx's label for a call whose
    // command Sky never saw
    config.approvalPolicy = ["Bash"];
    config.sessionEnv.FAKE_FX_CALL = JSON.stringify({
      name: "shell",
      kind: "execute",
      title: "git status",
      rawInput: { action: "poll" },
    });
    expect(await run("custom")).toBe(0);
    expect(ofType("run.waiting").map((e) => e.payload.request)).toMatchObject([
      { toolName: "Bash", toolSummary: "git status" },
    ]);
    expect(ofType("claude.PreToolUse")[0]?.payload).not.toHaveProperty(
      "autoApproved",
    );
  });

  test("the same title over a readable command is auto-approved", async () => {
    config.approvalPolicy = ["Bash"];
    config.sessionEnv.FAKE_FX_CALL = JSON.stringify({
      name: "shell",
      kind: "execute",
      title: "git status",
      rawInput: { action: "run", command: "git status" },
    });
    expect(await run("custom")).toBe(0);
    expect(ofType("run.waiting")).toEqual([]);
    expect(ofType("claude.PreToolUse")[0]?.payload).toMatchObject({
      autoApproved: { verdict: "approved" },
    });
  });

  // a call that deletes or moves a file is a file change like an edit: an `Edit` rule holds it, and a
  // path outside the worktree is the person's to approve even under no rule
  test.each([
    ["delete_file", "delete", { path: "../a.txt" }, "../a.txt"],
    ["move_file", "move", { from: "a.txt", to: "../b.txt" }, "a.txt"],
  ])(
    "a %s call that reaches outside the worktree is held as an Edit of the absolute paths",
    async (name, kind, rawInput, shown) => {
      config.approvalPolicy = [];
      config.sessionEnv.FAKE_FX_CALL = JSON.stringify({ name, kind, rawInput });
      decide = () => "deny";
      expect(await run("custom")).toBe(0);
      const request = ofType("run.waiting")[0]?.payload.request;
      const summary = join(root, "worktrees", "agt_1", shown);
      expect(request).toMatchObject({ toolName: "Edit", toolSummary: summary });
      expect(
        JSON.parse((request as { toolInput: string }).toolInput),
      ).toMatchObject({ file_path: summary });
      expect(permissionReplies()).toEqual([
        { outcome: { outcome: "selected", optionId: "reject_once" } },
      ]);
    },
  );

  test("a delete_file inside the worktree is held by an Edit rule", async () => {
    config.approvalPolicy = ["Edit"];
    config.sessionEnv.FAKE_FX_CALL = JSON.stringify({
      name: "delete_file",
      kind: "delete",
      rawInput: { path: "a.txt" },
    });
    expect(await run("custom")).toBe(0);
    expect(ofType("run.waiting").map((e) => e.payload.request)).toMatchObject([
      {
        toolName: "Edit",
        toolSummary: join(root, "worktrees", "agt_1", "a.txt"),
      },
    ]);
  });

  test.each([
    ["web_fetch", "fetch", { url: "https://example.com" }],
    ["grep", "search", { pattern: "x" }],
  ])(
    "a %s call no file or shell rule names runs unasked, recorded under its own name and input",
    async (name, kind, rawInput) => {
      // the default policy holds Bash, Edit and Write, and none of those rules names these tools
      config.sessionEnv.FAKE_FX_CALL = JSON.stringify({ name, kind, rawInput });
      expect(await run("custom")).toBe(0);
      expect(ofType("run.waiting")).toEqual([]);
      expect(permissionReplies()).toEqual([
        { outcome: { outcome: "selected", optionId: "allow_once" } },
      ]);
      const recorded = [
        ...ofType("claude.PreToolUse"),
        ...ofType("claude.PostToolUse"),
      ].map((e) => e.payload);
      expect(recorded.length).toBeGreaterThan(0);
      expect(recorded.every((p) => p.toolName === name)).toBe(true);
    },
  );

  test("a rule that names an otherwise unmapped tool holds it under that name with fx's own input", async () => {
    config.approvalPolicy = ["web_fetch"];
    config.sessionEnv.FAKE_FX_CALL = JSON.stringify({
      name: "web_fetch",
      kind: "fetch",
      rawInput: { url: "https://example.com" },
    });
    expect(await run("custom")).toBe(0);
    expect(ofType("run.waiting").map((e) => e.payload.request)).toEqual([
      expect.objectContaining({
        kind: "approval",
        toolName: "web_fetch",
        toolSummary: "web_fetch",
        toolInput: JSON.stringify({ url: "https://example.com" }),
      }),
    ]);
  });

  test("fx exiting mid-turn fails the run with its exit", async () => {
    expect(await run("exits")).toBe(1);
    expect(ofType("run.failed")[0]?.payload.error).toMatch(
      /fx acp exited: exit 4/,
    );
  });

  test("a missing gateway key fails before fx starts", async () => {
    expect(
      await runFxSession(config, {
        post,
        awaitDecision,
        signal: new AbortController().signal,
        warn: () => {},
        gatewayEnv: {},
        bin,
      }),
    ).toBe(1);
    expect(ofType("run.failed")[0]?.payload.error).toContain(
      "AI_GATEWAY_API_KEY is not set",
    );
    expect(existsSync(logFile)).toBe(false);
  });

  test("a permission wait while another call runs reads busy: only a wait's own call is no other work", async () => {
    expect(await run("parallel")).toBe(0);
    // the first call's wait had nothing else running; the second's has the first
    expect(waitBusy).toEqual([false, true]);
  });

  describe("publish through the broker", () => {
    const plan = {
      localBranch: "claude/agt_1",
      branch: "claude/agt_1",
      base: "main",
      head: "a".repeat(40),
      mergeBase: "b".repeat(40),
      commits: [{ sha: "a".repeat(40), subject: "Add a" }],
      files: [{ path: "a.txt", added: 1, removed: 0 }],
    };
    let publishRun: ReturnType<
      typeof vi.fn<NonNullable<BrokerDeps["publishRun"]>>
    >;
    beforeEach(() => {
      publishRun = vi.fn(async (_values, _env, io, hooks) => {
        await hooks?.review?.(plan as never);
        io.stdout("https://github.com/o/r/pull/9\n");
        return 0;
      });
      config.sessionEnv.FAKE_FX_COMMAND = `${process.execPath} ${process.argv[1]} publish --title T`;
    });
    const publishing = (scenario = "publish") =>
      run(scenario, {
        connector: { [CONNECTOR_ENV]: "conn_1" },
        brokerRuns: { publishRun, syncRun: vi.fn() },
      });
    const approvals = () =>
      ofType("run.waiting").map((e) =>
        "toolName" in e.payload.request ? e.payload.request.toolName : "",
      );

    const nearLimit = (leftMs: number | undefined, wantedMs: number) =>
      Math.abs((leftMs ?? 0) - wantedMs) < 10_000;

    test("a publish waits the publish limit, not the approval one", async () => {
      config.approvalWaitMs = 100_000;
      config.publishWaitMs = 3_600_000;
      expect(await publishing()).toBe(0);
      expect(waitLeft.map((w) => w.tool)).toEqual(["Publish"]);
      expect(nearLimit(waitLeft[0]?.leftMs, 3_600_000)).toBe(true);
    });

    test("a publish wait with nothing else running reads idle: its own call is no other work", async () => {
      expect(await publishing()).toBe(0);
      expect(approvals()).toEqual(["Publish"]);
      expect(waitBusy).toEqual([false]);
    });

    test("the runner's own publish command asks nothing as a Bash call, gets its token through a file, and opens the broker's one approval", async () => {
      expect(await publishing()).toBe(0);
      const log = sent();
      expect(log[0].env.brokerSocket).toMatch(/broker\.sock$/);
      expect(log[0].env.tokenFile).toMatch(/broker-token$/);
      expect(log[0].env.connector).toBeNull();
      // the prompt promises the commands, since the run can serve them
      const prompt = log.find((m) => m.method === "session/prompt");
      expect(prompt.params.prompt[0].text).toContain("publish");
      // one inbox approval, the broker's; the call itself asked nothing
      expect(approvals()).toEqual(["Publish"]);
      expect(permissionReplies()).toEqual([
        { outcome: { outcome: "selected", optionId: "allow_once" } },
      ]);
      expect(publishRun).toHaveBeenCalledOnce();
      expect(publishRun.mock.calls[0]?.[0]).toMatchObject({ title: "T" });
      expect(
        log.find((m) => m.tokenFileAtRun !== undefined).tokenFileAtRun,
      ).toBe(true);
      expect(
        log
          .find((m) => m.brokerReply)
          .brokerReply.some((l: { t: string; s?: string }) =>
            l.s?.includes("pull/9"),
          ),
      ).toBe(true);
      // the token is gone once the call ends
      expect(
        log.find((m) => m.tokenFileAfter !== undefined).tokenFileAfter,
      ).toBe(false);
    });

    test("while the call is in flight the token file is the run user's own, mode 0600, in a 0700 directory", async () => {
      const seen: {
        isFile?: boolean;
        uid?: number;
        mode?: number;
        dirMode?: number;
      } = {};
      publishRun.mockImplementation(async (_values, _env, io) => {
        const file = sent()[0].env.tokenFile as string;
        const fileStat = statSync(file);
        seen.isFile = fileStat.isFile();
        seen.uid = Number(fileStat.uid);
        seen.mode = Number(fileStat.mode);
        seen.dirMode = Number(statSync(dirname(file)).mode);
        io.stdout("https://github.com/o/r/pull/9\n");
        return 0;
      });
      expect(await publishing()).toBe(0);
      expect(publishRun).toHaveBeenCalledOnce();
      expect(seen.isFile).toBe(true);
      expect(seen.uid).toBe(process.getuid?.());
      expect((seen.mode ?? 0) & 0o777).toBe(0o600);
      expect((seen.dirMode ?? 0) & 0o777).toBe(0o700);
    });

    test.each([
      ["an approval", "approve"],
      ["a denial", "deny"],
    ] as const)(
      "the token file is gone once the call settles after %s",
      async (_case, verdict) => {
        decide = () => verdict;
        expect(await publishing()).toBe(0);
        const log = sent();
        expect(
          log.find((m) => m.tokenFileAtRun !== undefined).tokenFileAtRun,
        ).toBe(true);
        expect(
          log.find((m) => m.tokenFileAfter !== undefined).tokenFileAfter,
        ).toBe(false);
        // the one approval was the broker's, answered as the person did
        expect(approvals()).toEqual(["Publish"]);
      },
    );

    test("the token file is gone once the call settles after a stop", async () => {
      const stop = new AbortController();
      decide = () => "approve";
      const running = run("publishHeld", {
        signal: stop.signal,
        connector: { [CONNECTOR_ENV]: "conn_1" },
        brokerRuns: { publishRun, syncRun: vi.fn() },
      });
      await vi.waitFor(() =>
        expect(sent().some((m) => m.tokenFileAtRun === true)).toBe(true),
      );
      stop.abort("SIGTERM");
      expect(await running).toBe(1);
      const log = sent();
      expect(log.some((m) => m.method === "session/cancel")).toBe(true);
      expect(
        log.find((m) => m.tokenFileAfter !== undefined).tokenFileAfter,
      ).toBe(false);
      expect(ofType("run.failed")[0]?.payload.error).toBe(
        "interrupted by SIGTERM",
      );
    });

    test("a broker request with no token is refused, and nothing is published", async () => {
      config.sessionEnv.FAKE_FX_NO_TOKEN = "1";
      expect(await publishing()).toBe(0);
      expect(publishRun).not.toHaveBeenCalled();
      const reply = sent().find((m) => m.brokerReply).brokerReply;
      expect(reply.at(-1)).toMatchObject({ t: "exit" });
      expect(reply.at(-1).code).not.toBe(0);
    });

    test("the same words as another form of command are an ordinary Bash call under the policy", async () => {
      config.sessionEnv.FAKE_FX_COMMAND = `${process.execPath} ${process.argv[1]} publish --title T && echo hi`;
      // the shell scenario doesn't fetch a token: an ordinary command has none to hold
      expect(await publishing("shell")).toBe(0);
      expect(approvals()).toEqual(["Bash"]);
      expect(publishRun).not.toHaveBeenCalled();
    });
  });
});
