import { execFileSync, spawn } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { SpawnOptions } from "@anthropic-ai/claude-agent-sdk";
import type { Decision, RequestId, RunnerEventPost } from "@sky/shared";
import { build } from "esbuild";
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  test,
  vi,
} from "vitest";
import type { BrokerDeps } from "./broker.js";
import { credentialDir } from "./claude-auth.js";
import {
  AppServer,
  CODEX_BIN,
  CODEX_PROVIDER,
  CODEX_PROXY_TOKEN_ENV,
  CODEX_STARTUP_TIMEOUT_MS,
  codexConfigToml,
  codexInstructions,
  codexRunOverrides,
  missingCodexPluginWarnings,
  openAiLimit,
  resolveCodexExecutable,
  runCodexSession,
  toolCallOf,
  unwrapShell,
  withdrawCodexKey,
} from "./codex.js";
import { codexMcpTables } from "./codex-mcp.js";
import { LOGS_TMPFS_MIN_FREE_BYTES, type LogsDirHost } from "./codex-state.js";
import { skyToolsTable } from "./codex-tools.js";
import { type Config, loadConfig } from "./config.js";
import { CONNECTOR_ENV } from "./connector.js";
import type { PostEvent } from "./events.js";
import type { LiveWork } from "./heartbeat.js";
import { runEnvRefresh } from "./refresh.js";
import type { AwaitDecision } from "./requests.js";
import type { Seal } from "./seal.js";
import { LOCK_NOTE } from "./sync.js";
import { fakeProc } from "./testing/fake-proc.js";
import { ensureWorktree } from "./worktree.js";

// a run's start and commit read `fakeProc`'s `/proc`: no process on the suite's machine holds a test's lock
vi.mock("./worktree.js", async (original) =>
  (await import("./testing/fake-proc.js")).withFakeProc(original),
);

const base = {
  AGENT_ID: "agt_1",
  RUN_ID: "run_1",
  PROMPT: "do it",
  API_BASE_URL: "http://api.test",
  AGENT_TOKEN: "tok",
};

describe("SKY_RUNTIME", () => {
  test("defaults to Claude Code, which still needs its credential", () => {
    expect(() => loadConfig(base)).toThrow(/CLAUDE_CODE_OAUTH_TOKEN/);
    const config = loadConfig({ ...base, CLAUDE_CODE_OAUTH_TOKEN: "t" });
    expect(config.runtime).toBeUndefined();
    expect(config.codexModel).toBeUndefined();
  });

  const codex = {
    ...base,
    SKY_RUNTIME: "codex",
    SKY_CODEX_AUTH: "chatgpt",
    SKY_CODEX_ACCOUNT: "team-a",
  };

  test("Codex accepts the launcher's explicit selection without a gateway key", () => {
    const config = loadConfig({ ...codex, SKY_CODEX_MODEL: "gpt-5.4-mini" });
    expect(config).toMatchObject({
      runtime: "codex",
      codexModel: "gpt-5.4-mini",
      codexAuth: { mode: "chatgpt", account: "team-a" },
    });
    const byKey = { ...base, SKY_RUNTIME: "codex", SKY_CODEX_AUTH: "api-key" };
    expect(loadConfig(byKey).codexAuth).toEqual({ mode: "api-key" });
  });

  test("Codex rejects implicit or mixed billing and non-native models", () => {
    const bare = { ...base, SKY_RUNTIME: "codex" };
    for (const invalid of [
      bare,
      { ...bare, AI_GATEWAY_API_KEY: "fixture" },
      { ...bare, OPENAI_API_KEY: "fixture" },
      { ...bare, SKY_CODEX_AUTH: "chatgpt" },
      { ...codex, SKY_CODEX_ACCOUNT: "api-key" },
      { ...codex, SKY_CODEX_AUTH: "api-key" },
      { ...codex, SKY_CODEX_AUTH: "gateway" },
      { ...codex, AI_GATEWAY_API_KEY: "fixture" },
      { ...codex, SKY_CODEX_OPENAI_API_KEY: "fixture" },
      { ...codex, SKY_CODEX_MODEL: "openai/gpt-5.4-mini" },
      { ...codex, SKY_CODEX_MODEL: "gemini-2" },
    ]) {
      expect(() => loadConfig(invalid)).toThrow(/CODEX|Codex/);
    }
  });

  test("SKY_CODEX_PLUGINS names the plugins a Codex run turns on", () => {
    expect(loadConfig(codex).codexPlugins).toBeUndefined();
    expect(
      loadConfig({ ...codex, SKY_CODEX_PLUGINS: " kru@kru, tools@acme-1 ," })
        .codexPlugins,
    ).toEqual(["kru@kru", "tools@acme-1"]);
    // a Claude Code run takes no Codex plugins
    expect(
      loadConfig({
        ...base,
        CLAUDE_CODE_OAUTH_TOKEN: "t",
        SKY_CODEX_PLUGINS: "kru@kru",
      }).codexPlugins,
    ).toBeUndefined();
  });

  test("refuses a plugin id that could quote out of Codex's config", () => {
    for (const bad of ['kru@kru"]\nx = 1', "kru", "kru@", "@kru", "a b@c"])
      expect(() => loadConfig({ ...codex, SKY_CODEX_PLUGINS: bad })).toThrow(
        /SKY_CODEX_PLUGINS/,
      );
  });

  test("refuses an unknown runtime", () => {
    expect(() =>
      loadConfig({
        ...base,
        SKY_RUNTIME: "opencode",
        CLAUDE_CODE_OAUTH_TOKEN: "t",
      }),
    ).toThrow(/SKY_RUNTIME/);
  });
});

describe("withdrawCodexKey", () => {
  test("isolates the runner token and quarantines obsolete gateway keys", () => {
    const env: NodeJS.ProcessEnv = {
      AGENT_TOKEN: "runner-only",
      AI_GATEWAY_API_KEY: "k",
      OTHER: "1",
    };
    expect(withdrawCodexKey(env)).toEqual({ AI_GATEWAY_API_KEY: "k" });
    expect(env).toEqual({ OTHER: "1" });
  });
});

describe("unwrapShell", () => {
  test.each([
    ["/bin/bash -lc 'git status && ls'", "git status && ls"],
    ["bash -c 'echo hi'", "echo hi"],
    ["zsh -lc 'pnpm test'", "pnpm test"],
    ["git status", "git status"],
    ["python -c 'print(1)'", "python -c 'print(1)'"],
    ["bash -lc 'a' extra", "bash -lc 'a' extra"],
  ])("%s", (command, expected) => {
    expect(unwrapShell(command)).toBe(expected);
  });
});

describe("toolCallOf", () => {
  test("a command is Bash, unwrapped from its shell", () => {
    expect(
      toolCallOf(
        { type: "commandExecution", command: "/bin/bash -lc 'rm -rf x'" },
        "/w",
      ),
    ).toEqual({ toolName: "Bash", input: { command: "rm -rf x" } });
  });

  test("a change is Edit, its paths made absolute from the worktree", () => {
    expect(
      toolCallOf(
        {
          type: "fileChange",
          changes: [
            { path: "src/a.ts", kind: "update", diff: "" },
            { path: "/etc/hosts", kind: "add", diff: "" },
          ],
        },
        "/w",
      ),
    ).toEqual({
      toolName: "Edit",
      input: {
        file_path: "/w/src/a.ts",
        files: [
          { path: "/w/src/a.ts", kind: "update" },
          { path: "/etc/hosts", kind: "add" },
        ],
      },
    });
  });

  test("a change that only adds files is Write", () => {
    expect(
      toolCallOf(
        {
          type: "fileChange",
          changes: [{ path: "new.txt", kind: "add", diff: "+x" }],
        },
        "/w",
      ).toolName,
    ).toBe("Write");
  });
});

describe("codexConfigToml", () => {
  test("uses only native OpenAI with a memory-only credential store", () => {
    const toml = codexConfigToml();
    expect(toml).toContain(`model_provider = "${CODEX_PROVIDER}"`);
    expect(toml).not.toContain("base_url");
    expect(toml).toContain('cli_auth_credentials_store = "ephemeral"');
    expect(toml).not.toContain("env_key");
    expect(toml).not.toContain("[model_providers.");
    expect(toml).toContain(
      'exclude = ["SKY_CODEX_GATEWAY_TOKEN", "AI_GATEWAY_API_KEY", "SKY_TOOLS_SOCKET", "SKY_TOOLS_SECRET"]',
    );
    // the project's own secrets reach its commands, as Claude Code's do
    expect(toml).toContain("ignore_default_excludes = true");
    expect(toml).not.toContain("[plugins.");
  });

  test("holds nothing that differs between runs, in the tables it is given either", () => {
    // the secrets are missing from the env, as a run that turns the servers off has them
    const profile = codexMcpTables(
      {
        doop: {
          url: "https://doop.example/mcp",
          headers: { Authorization: "DOOP_KEY" },
        },
        docs: {
          command: "npx",
          args: ["-y", "docs-mcp"],
          env: { DOCS_KEY: "DOCS_KEY" },
        },
      },
      {},
    ).tables;
    const toml = codexConfigToml([
      ...profile,
      skyToolsTable({
        command: "/usr/bin/node",
        args: ["/opt/sky/runner.mjs", "codex-tools"],
      }),
    ]);
    // the tables are in the file, so the absences below read them
    expect(toml).toContain('[mcp_servers."doop"]');
    expect(toml).toContain('[mcp_servers."docs"]');
    expect(toml).toContain("[mcp_servers.sky]");
    expect(toml).not.toContain("127.0.0.1");
    expect(toml).not.toContain("base_url");
    expect(toml).not.toContain("plugins");
    expect(toml).not.toContain("tool_timeout_sec");
    expect(toml).not.toMatch(/\benabled\b/);
  });
});

describe("codexRunOverrides", () => {
  test("pins memory-only sign-in and ignores legacy proxy addresses", () => {
    expect(
      codexRunOverrides({
        baseUrl: "http://127.0.0.1:4100/codex/v1",
        plugins: ["kru@kru", "tools@acme"],
        toolTimeoutSec: 900.5,
      }),
    ).toEqual([
      "-c",
      'cli_auth_credentials_store="ephemeral"',
      "-c",
      'model_provider="openai"',
      "-c",
      'plugins={"kru@kru"={enabled=true},"tools@acme"={enabled=true}}',
      "-c",
      "mcp_servers={sky={tool_timeout_sec=901}}",
    ]);
  });

  test("turns off the servers it names in the same mcp_servers table as the tool timeout", () => {
    const args = codexRunOverrides({
      baseUrl: "http://127.0.0.1:4100/codex/v1",
      plugins: [],
      toolTimeoutSec: 10,
      disabledServers: ["doop", "notes"],
    });
    // a second mcp_servers option would replace the first whole, so there is one
    expect(args.filter((arg) => arg.startsWith("mcp_servers"))).toEqual([
      'mcp_servers={sky={tool_timeout_sec=60},"doop"={enabled=false},"notes"={enabled=false}}',
    ]);
    expect(
      codexRunOverrides({
        baseUrl: "http://127.0.0.1:4100/codex/v1",
        plugins: [],
        disabledServers: ["doop"],
      }).at(-1),
    ).toBe('mcp_servers={"doop"={enabled=false}}');
  });

  test("gives the run's Codex one log_dir option, and none when the run has no directory for it", () => {
    const args = codexRunOverrides({
      baseUrl: "http://127.0.0.1:4100/codex/v1",
      plugins: ["kru@kru"],
      toolTimeoutSec: 10,
      logDir: "/dev/shm/sky-runner-1/codex-logs-run_1",
    });
    expect(args.filter((arg) => arg.startsWith("log_dir"))).toEqual([
      'log_dir="/dev/shm/sky-runner-1/codex-logs-run_1"',
    ]);
    // each override is its own `-c`, so the existing ones are as they were
    expect(args.filter((arg) => arg === "-c")).toHaveLength(5);
    expect(
      codexRunOverrides({
        baseUrl: "http://127.0.0.1:4100/codex/v1",
        plugins: [],
      }).some((arg) => arg.includes("log_dir")),
    ).toBe(false);
  });

  test("gives no mcp_servers option when there is nothing to override", () => {
    expect(
      codexRunOverrides({
        baseUrl: "http://127.0.0.1:4100/codex/v1",
        plugins: [],
        disabledServers: [],
      }).some((arg) => arg.includes("mcp_servers")),
    ).toBe(false);
  });
});

describe("codexInstructions", () => {
  test("names the publish and sync tools only when the run can reach GitHub", () => {
    const withBroker = codexInstructions({
      broker: true,
      checks: [],
      notes: [],
    });
    expect(withBroker).toContain("`sky_publish`");
    expect(withBroker).toContain("`sky_sync`");
    expect(
      codexInstructions({ broker: false, checks: [], notes: [] }),
    ).not.toContain("sky_publish");
  });

  test("carries the memory budget only on a capped run", () => {
    const capped = codexInstructions({
      broker: false,
      checks: [],
      notes: [],
      memoryCapMb: 7424,
    });
    expect(capped).toContain("7424 MB");
    expect(capped).toContain(
      "dispatch at most 2 subagents at a time, and never run two builds, type checks or test suites at once",
    );
    expect(
      codexInstructions({ broker: false, checks: [], notes: [] }),
    ).not.toContain("Memory budget");
  });

  test("lists the checks, and says a `claude` check can't run", () => {
    const text = codexInstructions({
      broker: false,
      checks: ["pnpm test"],
      notes: ["fetched 2 commits"],
    });
    expect(text).toContain("- pnpm test");
    expect(text).toContain("this run has no Claude login");
    expect(text).toContain("- fetched 2 commits");
  });
});

describe("openAiLimit", () => {
  const e = (message: string, codexErrorInfo: unknown = null) => ({
    message,
    codexErrorInfo,
  });
  test.each([
    ["a spend limit code", [e("x", "apiKeySpendLimitExceeded")], "credit"],
    [
      "Codex's unmapped 402",
      [e("unexpected status 402 Payment Required: {}")],
      "credit",
    ],
    [
      "the body's quota code",
      [e('{"error":{"code":"insufficient_quota"}}')],
      "credit",
    ],
    ["the rate-limit code", [e("x", "rateLimitExceeded")], "rate"],
    [
      "credit over rate",
      [
        e("x", "rateLimitExceeded"),
        e("x", { httpConnectionFailed: { httpStatusCode: 402 } }),
      ],
      "credit",
    ],
    [
      "an unknown object variant",
      [e("x", { somethingNew: { httpStatusCode: 500 } })],
      undefined,
    ],
    [
      "unauthorized",
      [e("unexpected status 401 Unauthorized", "unauthorized")],
      undefined,
    ],
    [
      "a final error Codex named otherwise, after a retried 429",
      [
        e("exceeded retry limit, last status: 429 Too Many Requests", {
          responseTooManyFailedAttempts: { httpStatusCode: 429 },
        }),
        e("context window exceeded", "contextWindowExceeded"),
      ],
      undefined,
    ],
    [
      "a final stream disconnect, after a retried 429",
      [
        e("rate limited", "rateLimitExceeded"),
        e("stream disconnected before completion", {
          responseStreamDisconnected: { httpStatusCode: null },
        }),
      ],
      undefined,
    ],
    [
      "a generic failure after a 503 must not inherit the preceding 429",
      [e("HTTP 429"), e("HTTP 503"), e("turn failed", "other")],
      undefined,
    ],
    [
      "a generic failure after a structured 503 must not inherit the preceding 429",
      [
        e("HTTP 429"),
        e("failed", { httpConnectionFailed: { httpStatusCode: 503 } }),
        e("turn failed"),
      ],
      undefined,
    ],
    [
      "a final bare HTTP 429 after a retried 402",
      [e("unexpected status 402"), e("HTTP 429", "other")],
      "rate",
    ],
    [
      "a final bare HTTP 402 after a retried 429",
      [e("rate limited", "rateLimitExceeded"), e("HTTP 402")],
      "credit",
    ],
    [
      "an unstructured 503 after a retried 429",
      [
        e("rate limited", "rateLimitExceeded"),
        e("503 Service Unavailable", "other"),
      ],
      undefined,
    ],
    [
      "an unmapped 503 after a retried 429",
      [
        e("rate limited", "rateLimitExceeded"),
        e("unexpected status 503 Service Unavailable"),
      ],
      undefined,
    ],
    [
      "a final variant with another status, after a retried 429",
      [
        e("rate limited", "rateLimitExceeded"),
        e("unexpected status 503 Service Unavailable", {
          responseTooManyFailedAttempts: { httpStatusCode: 503 },
        }),
      ],
      undefined,
    ],
    [
      "a final variant's own 429",
      [
        e("exceeded retry limit", {
          responseTooManyFailedAttempts: { httpStatusCode: 429 },
        }),
      ],
      "rate",
    ],
    [
      "a final variant's own 402",
      [e("x", { httpConnectionFailed: { httpStatusCode: 402 } })],
      "credit",
    ],
    [
      "a final other that is Codex's retry giving up on a 429",
      [
        e("rate limited", "rateLimitExceeded"),
        e("exceeded retry limit, last status: 429 Too Many Requests", "other"),
      ],
      "rate",
    ],
    [
      "a mention of credit that is unrelated to usage",
      [e("the build failed: credit-card form test")],
      undefined,
    ],
  ] as const)("%s", (_, errors, expected) => {
    expect(openAiLimit(errors)).toBe(expected);
  });
});

// Simulate app-server without recording login or renewal values.
const FAKE_SERVER = `#!/usr/bin/env node
const { appendFileSync, writeFileSync } = require("node:fs");
const { createInterface } = require("node:readline");
const { join } = require("node:path");
const log = (entry) => appendFileSync(process.env.FAKE_CODEX_LOG, JSON.stringify(entry) + "\\n");
log({ env: { key: process.env.AI_GATEWAY_API_KEY ?? null, gatewayToken: process.env.SKY_CODEX_GATEWAY_TOKEN ? "set" : null, home: process.env.CODEX_HOME, connector: process.env.GITHUB_CONNECTOR ?? null, token: process.env.AGENT_TOKEN ?? null, lastGitConfig: process.env["GIT_CONFIG_KEY_" + (process.env.GIT_CONFIG_COUNT - 1)] + "=" + process.env["GIT_CONFIG_VALUE_" + (process.env.GIT_CONFIG_COUNT - 1)], doopKey: process.env.DOOP_KEY, toolsSocket: process.env.SKY_TOOLS_SOCKET ?? null, toolsSecret: process.env.SKY_TOOLS_SECRET ?? null }, marker: require("node:fs").existsSync(join(process.env.CODEX_HOME ?? "", "plugins", "marker")) });
const send = (m) => process.stdout.write(JSON.stringify(m) + "\\n");
const waiting = new Map();
let nextId = 100;
const ask = (method, params) => new Promise((resolve) => { const id = nextId++; waiting.set(id, resolve); send({ id, method, params }); });
const note = (method, params) => send({ method, params });
// the MCP startup statuses (one object or an array) the env var named holds, in order: FAKE_CODEX_MCP_STATUS as the thread opens or resumes, before the runner's handlers are set, and FAKE_CODEX_MCP_STATUS_LIVE once the turn has started
const mcpStatus = (name) => { if (process.env[name]) for (const status of [].concat(JSON.parse(process.env[name]))) note("mcpServer/startupStatus/updated", status); };
let cwd = process.cwd();
let loginType;
const opened = (m) => ({
  thread: { id: thread },
  modelProvider: process.env.FAKE_PROVIDER || m.params.modelProvider,
  model: m.params.model,
});
const thread = "thr_1";
const turn = "turn_1";
const usage = (input, output) => note("thread/tokenUsage/updated", { threadId: thread, turnId: turn, tokenUsage: { total: { totalTokens: input + output, inputTokens: input, cachedInputTokens: 0, cacheWriteInputTokens: 0, outputTokens: output, reasoningOutputTokens: 0 }, last: { totalTokens: input + output, inputTokens: input, cachedInputTokens: 0, cacheWriteInputTokens: 0, outputTokens: output, reasoningOutputTokens: 0 }, modelContextWindow: null } });
const finish = (status) => note("turn/completed", { threadId: thread, turn: { id: turn, status, error: status === "failed" ? { message: "model said no" } : null, items: [] } });
const scenarios = {
  async renew() {
    const response = await ask("account/chatgptAuthTokens/refresh", {
      previousAccountId: process.env.FAKE_PREVIOUS || "workspace-a",
      reason: "unauthorized",
    });
    finish(response.accessToken === "fixture-renewed" && !response.refreshToken ? "completed" : "failed");
  },
  async command() {
    const command = "/bin/bash -lc 'touch made.txt'";
    note("item/started", { threadId: thread, turnId: turn, startedAtMs: Date.now(), item: { type: "commandExecution", id: "cmd_1", command, cwd, status: "inProgress", commandActions: [], aggregatedOutput: null, exitCode: null, durationMs: null } });
    const answer = await ask("item/commandExecution/requestApproval", { threadId: thread, turnId: turn, itemId: "cmd_1", command, cwd, startedAtMs: Date.now() });
    const accepted = answer.decision === "accept";
    if (accepted) writeFileSync(join(cwd, "made.txt"), "made\\n");
    note("item/completed", { threadId: thread, turnId: turn, completedAtMs: Date.now(), item: { type: "commandExecution", id: "cmd_1", command, cwd, status: accepted ? "completed" : "declined", commandActions: [], aggregatedOutput: accepted ? "ok" : null, exitCode: accepted ? 0 : null, durationMs: 5 } });
    usage(120, 30);
    note("item/completed", { threadId: thread, turnId: turn, completedAtMs: Date.now(), item: { type: "agentMessage", id: "msg_1", text: accepted ? "made it" : "was refused" } });
    setTimeout(() => finish("completed"), 50);
  },
  async change() {
    const changes = [{ path: "notes.md", kind: { type: "add" }, diff: "+hello" }];
    note("item/started", { threadId: thread, turnId: turn, startedAtMs: Date.now(), item: { type: "fileChange", id: "fc_1", changes, status: "inProgress" } });
    const answer = await ask("item/fileChange/requestApproval", { threadId: thread, turnId: turn, itemId: "fc_1", startedAtMs: Date.now() });
    const accepted = answer.decision === "accept";
    if (accepted) writeFileSync(join(cwd, "notes.md"), "hello\\n");
    note("item/completed", { threadId: thread, turnId: turn, completedAtMs: Date.now(), item: { type: "fileChange", id: "fc_1", changes, status: accepted ? "completed" : "declined" } });
    usage(50, 10);
    finish("completed");
  },
  async outside() {
    const changes = [{ path: "/tmp/elsewhere.txt", kind: { type: "add" }, diff: "+x" }];
    note("item/started", { threadId: thread, turnId: turn, startedAtMs: Date.now(), item: { type: "fileChange", id: "fc_2", changes, status: "inProgress" } });
    const answer = await ask("item/fileChange/requestApproval", { threadId: thread, turnId: turn, itemId: "fc_2", startedAtMs: Date.now() });
    note("item/completed", { threadId: thread, turnId: turn, completedAtMs: Date.now(), item: { type: "fileChange", id: "fc_2", changes, status: answer.decision === "accept" ? "completed" : "declined" } });
    usage(10, 1);
    finish("completed");
  },
  async rename() {
    const changes = [{ path: "README", kind: { type: "update", move_path: "/tmp/moved.txt" }, diff: "" }];
    note("item/started", { threadId: thread, turnId: turn, startedAtMs: Date.now(), item: { type: "fileChange", id: "fc_3", changes, status: "inProgress" } });
    const answer = await ask("item/fileChange/requestApproval", { threadId: thread, turnId: turn, itemId: "fc_3", startedAtMs: Date.now() });
    note("item/completed", { threadId: thread, turnId: turn, completedAtMs: Date.now(), item: { type: "fileChange", id: "fc_3", changes, status: answer.decision === "accept" ? "completed" : "declined" } });
    usage(10, 1);
    finish("completed");
  },
  // an MCP tool call: Codex asks for its approval as an elicitation, as its prompt mode does
  async mcp() {
    const item = (status) => ({ type: "mcpToolCall", id: "mcp_1", server: "doop", tool: "draw", status, arguments: { shape: "box" }, result: null, error: null, durationMs: 5 });
    note("item/started", { threadId: thread, turnId: turn, startedAtMs: Date.now(), item: item("inProgress") });
    const answer = await ask("mcpServer/elicitation/request", { threadId: thread, turnId: turn, serverName: "doop", mode: "form", message: "Allow the doop MCP server to run tool draw?", requestedSchema: { type: "object", properties: {} }, _meta: { codex_approval_kind: "mcp_tool_call", tool_name: "draw", tool_params: { shape: "box" } } });
    const accepted = answer.action === "accept";
    note("item/completed", { threadId: thread, turnId: turn, completedAtMs: Date.now(), item: item(accepted ? "completed" : "failed") });
    note("item/completed", { threadId: thread, turnId: turn, completedAtMs: Date.now(), item: { type: "agentMessage", id: "msg_3", text: accepted ? "drew" : "not drawn" } });
    usage(10, 1);
    finish("completed");
  },
  // a server's own request for input, no tool call behind it
  async elicit() {
    const answer = await ask("mcpServer/elicitation/request", { threadId: thread, turnId: turn, serverName: "doop", mode: "form", message: "Which canvas?", requestedSchema: { type: "object", properties: {} } });
    note("item/completed", { threadId: thread, turnId: turn, completedAtMs: Date.now(), item: { type: "agentMessage", id: "msg_4", text: answer.action } });
    usage(10, 1);
    finish("completed");
  },
  // FAKE_CODEX_MCP's calls start, then its asks go out together (once FAKE_CODEX_GATE exists, when set),
  // and each call completes once every ask is answered
  async mcpAsks() {
    const { calls, asks } = JSON.parse(process.env.FAKE_CODEX_MCP);
    const item = (call, status) => ({ type: "mcpToolCall", id: call.id, server: call.server, tool: call.tool, status, arguments: call.arguments ?? null, result: null, error: null, durationMs: 5 });
    for (const call of calls) note("item/started", { threadId: thread, turnId: turn, startedAtMs: Date.now(), item: item(call, "inProgress") });
    const gate = process.env.FAKE_CODEX_GATE;
    if (gate) await new Promise((go) => { const poll = setInterval(() => { if (require("node:fs").existsSync(gate)) { clearInterval(poll); go(); } }, 5); });
    await Promise.all(asks.map((a) => ask("mcpServer/elicitation/request", { threadId: thread, turnId: turn, ...a })));
    for (const call of calls) note("item/completed", { threadId: thread, turnId: turn, completedAtMs: Date.now(), item: item(call, "completed") });
    usage(10, 1);
    // the turn outlasts a denial's steer, as the command scenario's does
    setTimeout(() => finish("completed"), 50);
  },
  // Codex as a client of the MCP servers its config.toml names: starts the sky server as Codex does (its
  // env_vars from Codex's own env, nothing else of it), lists its tools, and makes FAKE_CODEX_SKY_CALLS
  async skyTools() {
    const toml = require("node:fs").readFileSync(join(process.env.CODEX_HOME, "config.toml"), "utf8");
    const table = toml.match(/\\[mcp_servers\\.sky\\]\\n([\\s\\S]*?)(?:\\n\\[|$)/)?.[1];
    if (!table) { log({ mcp: null }); usage(1, 1); return finish("completed"); }
    const field = (name) => JSON.parse(table.match(new RegExp("^" + name + " = (.*)$", "m"))[1]);
    const envVars = field("env_vars");
    const env = { PATH: process.env.PATH };
    for (const name of envVars) if (process.env[name] !== undefined) env[name] = process.env[name];
    const server = require("node:child_process").spawn(field("command"), field("args"), { env, stdio: ["pipe", "pipe", "inherit"] });
    const open = new Map();
    let mid = 1;
    createInterface({ input: server.stdout }).on("line", (l) => { const r = JSON.parse(l); open.get(r.id)?.(r); });
    const rpc = (method, params) => new Promise((res) => { const id = mid++; open.set(id, res); server.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\\n"); });
    await rpc("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "fake", version: "1" } });
    server.stdin.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) + "\\n");
    const tools = (await rpc("tools/list", {})).result.tools;
    const replies = [];
    for (const c of JSON.parse(process.env.FAKE_CODEX_SKY_CALLS ?? "[]")) {
      const id = "sky_" + replies.length;
      const item = (status) => ({ type: "mcpToolCall", id, server: "sky", tool: c.tool, status, arguments: c.arguments, result: null, error: null, durationMs: 5 });
      note("item/started", { threadId: thread, turnId: turn, startedAtMs: Date.now(), item: item("inProgress") });
      const reply = (await rpc("tools/call", { name: c.tool, arguments: c.arguments })).result;
      replies.push(reply);
      note("item/completed", { threadId: thread, turnId: turn, completedAtMs: Date.now(), item: item(reply.isError ? "failed" : "completed") });
    }
    log({ mcp: { tools: tools.map((t) => t.name), schemas: tools, replies, envVars } });
    server.stdin.end();
    usage(10, 1);
    setTimeout(() => finish("completed"), 50);
  },
  async publish() {
    const reply = await ask("item/tool/call", { threadId: thread, turnId: turn, callId: "call_1", namespace: null, tool: "sky_publish", arguments: { title: "T" } });
    note("item/completed", { threadId: thread, turnId: turn, completedAtMs: Date.now(), item: { type: "agentMessage", id: "msg_2", text: reply.contentItems[0].text } });
    usage(10, 1);
    finish("completed");
  },
  async failing() {
    usage(10, 1);
    finish("failed");
  },
  // a turn that fails with FAKE_CODEX_TURN_ERROR as its TurnError, after a retried FAKE_CODEX_RETRY_ERROR when set
  async failingWith() {
    if (process.env.FAKE_CODEX_RETRY_ERROR) note("error", { threadId: thread, turnId: turn, willRetry: true, error: JSON.parse(process.env.FAKE_CODEX_RETRY_ERROR) });
    usage(10, 1);
    note("turn/completed", { threadId: thread, turn: { id: turn, status: "failed", error: JSON.parse(process.env.FAKE_CODEX_TURN_ERROR ?? "null"), items: [] } });
  },
  async hang() {},
};
createInterface({ input: process.stdin }).on("line", (line) => {
  const m = JSON.parse(line);
  if (m.method === "account/login/start") log({ method: m.method, type: m.params.type });
  else if (!m.result?.accessToken) log(m);
  if (m.method === undefined) { const resolve = waiting.get(m.id); waiting.delete(m.id); resolve?.(m.result ?? m.error); return; }
  if (m.id === undefined) return;
  switch (m.method) {
    case "initialize": {
      // FAKE_CODEX_INIT_GATE names a file: the reply waits until it exists, then logs the config.toml Codex reads by then
      const gate = process.env.FAKE_CODEX_INIT_GATE;
      if (!gate) return send({ id: m.id, result: { userAgent: "fake" } });
      const poll = setInterval(() => {
        if (!require("node:fs").existsSync(gate)) return;
        clearInterval(poll);
        log({ gatedRead: require("node:fs").readFileSync(join(process.env.CODEX_HOME, "config.toml"), "utf8") });
        send({ id: m.id, result: { userAgent: "fake" } });
      }, 5);
      return;
    }
    case "config/read":
      return send({ id: m.id, result: { config: {
        model_provider: "openai",
        cli_auth_credentials_store: process.env.FAKE_STORE || "ephemeral",
        openai_base_url: process.env.FAKE_DESTINATION,
      } } });
    case "account/login/start": {
      loginType = m.params.type;
      if (process.env.FAKE_LOGIN_FAILURE)
        return send({ id: m.id, error: { message: "fixture-sensitive" } });
      return send({ id: m.id, result: { type: loginType } });
    }
    case "account/read": {
      const type = process.env.FAKE_MODE || (loginType === "apiKey" ? "apiKey" : "chatgpt");
      return send({ id: m.id, result: { account: { type } } });
    }
    case "model/list": {
      const page = m.params.cursor
        ? { data: [{model: "gpt-test", isDefault: true}], nextCursor: null }
        : { data: [{model: "vendor/other", isDefault: true}, {model: "gpt-small", isDefault: false}], nextCursor: "next" };
      return send({id: m.id, result: page});
    }
    case "thread/start": cwd = m.params.cwd; mcpStatus("FAKE_CODEX_MCP_STATUS"); return send({ id: m.id, result: opened(m) });
    case "thread/resume": {
      if (m.params.threadId !== thread) return send({ id: m.id, error: { code: -32600, message: "no rollout found" } });
      const answer = () => { cwd = m.params.cwd; mcpStatus("FAKE_CODEX_MCP_STATUS"); send({ id: m.id, result: opened(m) }); };
      // FAKE_CODEX_RESUME_EXIT: the process dies on the request, as a Codex that crashed mid-resume
      if (process.env.FAKE_CODEX_RESUME_EXIT) process.exit(3);
      // FAKE_CODEX_RESUME_GATE names a file: the reply waits until it exists, as a Codex held up by its state database does
      const gate = process.env.FAKE_CODEX_RESUME_GATE;
      if (!gate) return answer();
      const poll = setInterval(() => { if (!require("node:fs").existsSync(gate)) return; clearInterval(poll); answer(); }, 5);
      return;
    }
    case "turn/start":
      send({ id: m.id, result: { turn: { id: turn, status: "inProgress", items: [] } } });
      mcpStatus("FAKE_CODEX_MCP_STATUS_LIVE");
      setTimeout(() => scenarios[process.env.FAKE_CODEX_SCENARIO](), 10);
      return;
    case "turn/steer": return send({ id: m.id, result: { turnId: turn } });
    case "turn/interrupt": {
      send({ id: m.id, result: {} });
      // the runner answers an open ask only after it sends the interrupt: the turn ends once every open ask is answered (500 ms at most), so the log holds the replies
      const until = Date.now() + 500;
      const poll = setInterval(() => { if (waiting.size === 0 || Date.now() > until) { clearInterval(poll); finish("interrupted"); } }, 5);
      return;
    }
    default: return send({ id: m.id, error: { code: -32601, message: "unknown " + m.method } });
  }
});
`;

const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", args, { cwd, encoding: "utf8" }).trim();

describe("runCodexSession", () => {
  let root: string;
  let config: Config;
  let bin: string;
  let logFile: string;
  let events: RunnerEventPost[];
  /** What the run wrote to its log. */
  let logged: string[];
  /** The tool each wait was for, and the time it was given to be answered in, from when it was asked. */
  let waitLeft: { tool: string; leftMs: number }[];
  // the seal a run gets: starts the process as it is asked to, and records what it was asked
  let spawned: SpawnOptions[];
  let seal: Seal;
  let decide: (request: {
    toolName?: string;
  }) => Decision["decision"] | "deny-with-reason" | "nobody";
  // runs inside each wait before it is decided, with the work the wait sees; a sleeping wait lets
  // the sprite sleep only while that work isn't busy
  let duringWait:
    | ((request: { toolName?: string }, work?: LiveWork) => Promise<void>)
    | undefined;

  const subscription = (name: string, resumeAllowed = true) => ({
    type: "chatgptAuthTokens",
    accountName: name,
    accessToken: "fixture-sensitive",
    chatgptAccountId: "workspace-a",
    chatgptPlanType: "pro",
    tokenFingerprint: "a".repeat(64),
    resumeAllowed,
  });

  beforeEach(() => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: URL) => {
        const name = url.pathname.includes("/run_2/") ? "team-b" : "team-a";
        return Response.json(subscription(name));
      }),
    );
    vi.stubEnv("GITHUB_CONNECTOR", undefined);
    root = mkdtempSync(join(tmpdir(), "runner-codex-"));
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
    bin = join(root, "fake-codex");
    writeFileSync(bin, FAKE_SERVER);
    chmodSync(bin, 0o755);
    logFile = join(root, "codex.log");
    events = [];
    logged = [];
    waitLeft = [];
    spawned = [];
    seal = {
      problem: undefined,
      spawn: (options) => {
        spawned.push(options);
        return spawn(options.command, options.args, {
          cwd: options.cwd,
          env: options.env,
          stdio: ["pipe", "pipe", "pipe"],
        }) as ReturnType<Seal["spawn"]>;
      },
      check: () => undefined,
    };
    decide = () => "approve";
    duringWait = undefined;
    config = {
      runtime: "codex",
      codexAuth: { mode: "chatgpt", account: "team-a" },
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
        FAKE_CODEX_LOG: logFile,
        FAKE_CODEX_SCENARIO: "command",
        SKY_CODEX_HOME: join(root, "codex-home"),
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
    fakeProc.reset();
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    rmSync(root, { recursive: true, force: true });
  });

  // a tmpfs of its own with room, so no run of these tests writes to the host's /dev/shm
  const logsDirHost = (): LogsDirHost => ({
    shm: join(root, "shm"),
    statfs: () => ({ type: 0x01021994, free: 4 * 1024 ** 3 }),
  });
  const post: PostEvent = async (event) => {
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
    await duringWait?.(request && "toolName" in request ? request : {}, work);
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
  const run = (signal = new AbortController().signal, scenario?: string) => {
    if (scenario) config.sessionEnv.FAKE_CODEX_SCENARIO = scenario;
    return runCodexSession(config, {
      post,
      awaitDecision,
      signal,
      warn: (line) => logged.push(line),
      codexEnv: { AI_GATEWAY_API_KEY: "gw-key" },
      seal,
      bin,
      stopGraceMs: 2_000,
      logsDirHost: logsDirHost(),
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

  test("a run's start that removes a dead run's git lock posts it as the run's runner.warning", async () => {
    const cwd = await ensureWorktree({
      repoDir: config.repoDir,
      worktreesDir: config.worktreesDir,
      agentId: config.agentId,
    });
    const lock = join(
      git(cwd, "rev-parse", "--absolute-git-dir"),
      "index.lock",
    );
    writeFileSync(lock, "");
    const left = new Date(Date.now() - 37 * 60 * 1000);
    utimesSync(lock, left, left);

    expect(await run()).toBe(0);

    expect(existsSync(lock)).toBe(false);
    expect(ofType("runner.warning")).toContainEqual({
      runId: config.runId,
      type: "runner.warning",
      payload: {
        message: expect.stringMatching(
          /^removed the stale git lock \S+index\.lock \(\d+s old\), left by a git that died$/,
        ),
      },
    });
  });

  test("the start's refresh notes reach the thread's instructions", async () => {
    // an agent's existing worktree continuing a GitHub branch, which the start notes even on a run
    // with no connector
    await ensureWorktree({
      repoDir: config.repoDir,
      worktreesDir: config.worktreesDir,
      agentId: config.agentId,
    });
    config.startBranch = "feature/login";

    expect(await run()).toBe(0);

    expect(threadInstructions()).toContain(
      "What the runner's refresh from GitHub at the start of this run did.",
    );
    expect(threadInstructions()).toContain(
      "- This worktree continues the existing GitHub branch `feature/login`",
    );
  });

  test("a run whose commit meets a lock a process holds open fails with `commit failed:`, and the commit's sweep posts why", async () => {
    const cwd = await ensureWorktree({
      repoDir: config.repoDir,
      worktreesDir: config.worktreesDir,
      agentId: config.agentId,
    });
    const lock = join(
      git(cwd, "rev-parse", "--absolute-git-dir"),
      "index.lock",
    );
    writeFileSync(lock, "");
    const left = new Date(Date.now() - 37 * 60 * 1000);
    utimesSync(lock, left, left);
    writeFileSync(join(cwd, "work.txt"), "the run's work\n");
    fakeProc.holdOpen(lock, [
      "git",
      "-c",
      "http.extraHeader=AUTHORIZATION: basic c2VjcmV0LXRva2Vu",
      "commit",
      "-m",
      "fix the login flow",
      "https://ci-user:hunter2-password@git.example.com/acme/r.git",
    ]);

    expect(await run()).toBe(1);

    expect(existsSync(lock)).toBe(true);
    // the agent was told, under a heading of its own
    expect(threadInstructions()).toContain(
      `A git lock the runner left in place:\n- ${LOCK_NOTE}`,
    );
    const kept = events.filter(
      (e) =>
        e.type === "runner.warning" &&
        e.payload.message.startsWith(`left the git lock ${lock} `),
    );
    // once at the start, once by the sweep before the commit's last try, each the run's own and
    // naming the pid
    expect(kept).toEqual([
      {
        runId: config.runId,
        type: "runner.warning",
        payload: {
          message: expect.stringContaining(
            "process 4242 (git commit) has it open",
          ),
        },
      },
      {
        runId: config.runId,
        type: "runner.warning",
        payload: {
          message: expect.stringContaining(
            "process 4242 (git commit) has it open",
          ),
        },
      },
    ]);
    // both before the run's end
    const failedAt = events.findIndex((e) => e.type === "run.failed");
    expect(events.lastIndexOf(kept[1] as RunnerEventPost)).toBeLessThan(
      failedAt,
    );
    expect(events.at(-1)?.type).toBe("run.failed");
    const failed = ofType("run.failed");
    expect(failed).toHaveLength(1);
    expect(String(failed[0]?.payload.error)).toMatch(
      /^commit failed: git refused 5 times over 0s for \S+index\.lock, \d+s old, in this agent's worktree gitdir; process 4242 \(git commit\) has it open/,
    );
    // the operator's log has the lines too, at the start and at the commit's sweep
    expect(
      logged.filter((line) =>
        line.startsWith(`runner: left the git lock ${lock} `),
      ),
    ).toHaveLength(2);
    const everything = `${JSON.stringify(events)}\n${logged.join("\n")}`;
    for (const part of [
      "extraHeader",
      "c2VjcmV0",
      "hunter2",
      "ci-user",
      "git.example.com",
      "fix the login flow",
    ]) {
      expect(everything).not.toContain(part);
    }
  });

  test("what the env's refresh script left in the Codex home is there when Codex starts, and the run.started carries its record", async () => {
    const codexHome = join(root, "codex-home");
    const record = await runEnvRefresh({
      script: `mkdir -p "$CH/plugins" && echo kru > "$CH/plugins/marker"; echo refreshed`,
      env: { PATH: process.env.PATH ?? "", HOME: root, CH: codexHome },
      warn: () => {},
      lockFile: join(root, "refresh.lock"),
      logFile: join(root, "refresh.log"),
    });
    expect(record).toMatchObject({ outcome: "ran", tail: "refreshed" });
    expect(
      await runCodexSession(config, {
        post,
        awaitDecision,
        signal: new AbortController().signal,
        warn: () => {},
        codexEnv: { AI_GATEWAY_API_KEY: "gw-key" },
        seal,
        bin,
        stopGraceMs: 2_000,
        logsDirHost: logsDirHost(),
        envRefresh: record,
      }),
    ).toBe(0);
    // Codex's own process saw it, and Sky's config write beside it left it
    expect(sent()[0].marker).toBe(true);
    expect(existsSync(join(codexHome, "plugins", "marker"))).toBe(true);
    expect(existsSync(join(codexHome, "config.toml"))).toBe(true);
    expect(ofType("run.started")[0]?.payload).toEqual({
      sessionId: "thr_1",
      routing: {
        provider: "openai",
        model: "gpt-test",
        billingMode: "chatgpt-subscription",
        accountName: "team-a",
      },
      refresh: record,
    });
  });

  const threadInstructions = (): string =>
    sent().find((m) => m.method === "thread/start").params
      .developerInstructions;

  test("a capped run's thread starts with the memory budget for its cap", async () => {
    config.memoryCapMb = 7424;
    expect(await run()).toBe(0);
    expect(threadInstructions()).toContain("under a 7424 MB memory cap");
  });

  test("an uncapped run's thread starts without a memory budget", async () => {
    expect(await run()).toBe(0);
    expect(threadInstructions()).not.toContain("Memory budget");
  });

  test("reports the verified route even without a refresh script", async () => {
    await run();
    expect(ofType("run.started")[0]?.payload).toEqual({
      sessionId: "thr_1",
      routing: {
        provider: "openai",
        model: "gpt-test",
        billingMode: "chatgpt-subscription",
        accountName: "team-a",
      },
    });
  });

  test("opens a native thread with Sky's approvals and reports a held command", async () => {
    vi.stubEnv("AGENT_TOKEN", "agent-secret");
    expect(await run()).toBe(0);
    const log = sent();
    const start = log.find((m) => m.method === "thread/start");
    expect(start.params).toMatchObject({
      model: "gpt-test",
      modelProvider: CODEX_PROVIDER,
      approvalPolicy: "untrusted",
      sandbox: "danger-full-access",
      cwd: join(root, "worktrees", "agt_1"),
    });
    // no connector, so nothing to publish with
    expect(start.params.dynamicTools).toBeUndefined();
    // no plugins, so Codex's hook trust stays as it is
    expect(start.params.config).toBeUndefined();
    expect(log[0].env).toEqual({
      key: null,
      gatewayToken: null,
      home: join(root, "codex-home"),
      connector: null,
      // the event token stays with the runner, and the commands' git runs no fsmonitor
      token: null,
      lastGitConfig: "core.fsmonitor=false",
      // no connector, so no tools channel
      toolsSocket: null,
      toolsSecret: null,
    });
    const toml = readFileSync(join(root, "codex-home", "config.toml"), "utf8");
    expect(toml).not.toContain("127.0.0.1");
    expect(spawned[0]?.args).toEqual([
      "-c",
      'cli_auth_credentials_store="ephemeral"',
      "-c",
      'model_provider="openai"',
      "-c",
      expect.stringMatching(/^log_dir="[^"]*codex-logs-run_\d"$/),
      "app-server",
    ]);
    expect(toml).not.toContain("gw-key");

    expect(ofType("run.started")[0]?.payload.sessionId).toBe("thr_1");
    const waiting = ofType("run.waiting").map((e) => e.payload.request);
    expect(waiting).toEqual([
      expect.objectContaining({
        kind: "approval",
        toolName: "Bash",
        toolSummary: "touch made.txt",
      }),
    ]);
    expect(ofType("claude.PreToolUse")[0]?.payload).toMatchObject({
      toolName: "Bash",
      toolUseId: "cmd_1",
    });
    expect(ofType("claude.PostToolUse")[0]?.payload).toMatchObject({
      toolName: "Bash",
      output: "ok",
    });
    expect(ofType("claude.Message").map((e) => e.payload.text)).toEqual([
      "made it",
    ]);
    const finished = ofType("run.finished")[0]?.payload;
    expect(finished?.summary).toBe("made it");
    expect(finished?.usage).toMatchObject({
      inputTokens: 120,
      outputTokens: 30,
      turns: 1,
    });
    expect(finished?.rollup?.run.files).toBe(1);
    expect(
      git(join(root, "worktrees", "agt_1"), "show", "--name-only", "--format="),
    ).toBe("made.txt");
  });

  test("a command no policy pattern holds runs without asking", async () => {
    config.approvalPolicy = [];
    expect(await run()).toBe(0);
    expect(ofType("run.waiting")).toEqual([]);
    expect(sent().find((m) => m.id === 100 && m.result)?.result).toEqual({
      decision: "accept",
    });
  });

  test("a denial declines the call and steers the turn with its reason", async () => {
    decide = () => "deny-with-reason";
    expect(await run()).toBe(0);
    const log = sent();
    expect(log.find((m) => m.id === 100)?.result).toEqual({
      decision: "decline",
    });
    const steer = log.find((m) => m.method === "turn/steer");
    expect(steer?.params.input[0].text).toBe(
      "The person denied touch made.txt: not that file",
    );
    expect(ofType("claude.PostToolUseFailure")[0]?.payload.error).toBe(
      "The person declined this command.",
    );
    expect(existsSync(join(root, "worktrees", "agt_1", "made.txt"))).toBe(
      false,
    );
  });

  describe("MCP tool calls", () => {
    const answerOf = () => sent().find((m) => m.id === 100 && m.result)?.result;

    test("one the policy doesn't name runs without asking, as on a Claude Code run", async () => {
      config.approvalPolicy = ["Bash", "Edit", "Write"];
      expect(await run(undefined, "mcp")).toBe(0);
      expect(ofType("run.waiting")).toEqual([]);
      expect(answerOf()).toMatchObject({ action: "accept" });
      expect(ofType("claude.PreToolUse")[0]?.payload).toMatchObject({
        toolName: "mcp__doop__draw",
        toolUseId: "mcp_1",
      });
    });

    test("one the policy names waits for the person, and a denial declines it", async () => {
      config.approvalPolicy = ["mcp__doop__draw"];
      decide = () => "deny";
      expect(await run(undefined, "mcp")).toBe(0);
      expect(ofType("run.waiting").map((e) => e.payload.request)).toEqual([
        expect.objectContaining({
          kind: "approval",
          toolName: "mcp__doop__draw",
          toolInput: JSON.stringify({ shape: "box" }),
        }),
      ]);
      expect(answerOf()).toMatchObject({ action: "decline" });
    });

    test("one the policy names runs once the person approves it", async () => {
      config.approvalPolicy = ["mcp__doop__draw"];
      decide = () => "approve";
      expect(await run(undefined, "mcp")).toBe(0);
      expect(ofType("run.waiting")).toHaveLength(1);
      expect(answerOf()).toMatchObject({ action: "accept" });
    });

    test("a server's own request for input goes to the person, never accepted unasked", async () => {
      config.approvalPolicy = [];
      decide = () => "deny";
      expect(await run(undefined, "elicit")).toBe(0);
      expect(ofType("run.waiting")).toHaveLength(1);
      expect(answerOf()).toMatchObject({ action: "decline" });
    });

    type McpCall = {
      id: string;
      server: string;
      tool: string;
      arguments?: unknown;
    };
    // Codex's own ask before a tool call, as its prompt mode sends it
    const toolAsk = (serverName: string, tool: string, params: unknown) => ({
      serverName,
      mode: "form",
      message: `Allow the ${serverName} MCP server to run tool ${tool}?`,
      requestedSchema: { type: "object", properties: {} },
      _meta: {
        codex_approval_kind: "mcp_tool_call",
        tool_name: tool,
        tool_params: params,
      },
    });
    const mcpAsks = (calls: McpCall[], asks: object[]) => {
      config.sessionEnv.FAKE_CODEX_MCP = JSON.stringify({ calls, asks });
      return run(undefined, "mcpAsks");
    };
    // the reply to the n-th ask the fake sent
    const answerAt = (n: number) =>
      sent().find((m) => m.id === 100 + n && m.result)?.result;
    const waitingFor = () =>
      ofType("run.waiting").map((e) => e.payload.request);

    test.each([
      ["draw first", ["draw", "erase"]],
      ["erase first", ["erase", "draw"]],
    ] as const)(
      "two calls to one server, asked %s: each ask is answered for its own tool",
      async (_, order) => {
        config.approvalPolicy = ["mcp__doop__draw"];
        decide = () => "deny";
        const args = { draw: { shape: "box" }, erase: { all: true } };
        expect(
          await mcpAsks(
            [
              {
                id: "mcp_draw",
                server: "doop",
                tool: "draw",
                arguments: args.draw,
              },
              {
                id: "mcp_erase",
                server: "doop",
                tool: "erase",
                arguments: args.erase,
              },
            ],
            order.map((tool) => toolAsk("doop", tool, args[tool])),
          ),
        ).toBe(0);
        expect(order.map((_tool, n) => answerAt(n)?.action)).toEqual(
          order.map((tool) => (tool === "draw" ? "decline" : "accept")),
        );
        expect(waitingFor()).toEqual([
          expect.objectContaining({
            toolName: "mcp__doop__draw",
            toolInput: JSON.stringify(args.draw),
          }),
        ]);
      },
    );

    test("an ask is matched to the call with its exact arguments, not the oldest of the tool", async () => {
      config.approvalPolicy = ["mcp__doop__draw"];
      decide = () => "approve";
      expect(
        await mcpAsks(
          [
            {
              id: "mcp_1",
              server: "doop",
              tool: "draw",
              arguments: { shape: "box" },
            },
            {
              id: "mcp_2",
              server: "doop",
              tool: "draw",
              arguments: { shape: "circle", size: 2 },
            },
          ],
          // key order is Codex's, not the item's
          [toolAsk("doop", "draw", { size: 2, shape: "circle" })],
        ),
      ).toBe(0);
      expect(waitingFor()).toEqual([
        expect.objectContaining({
          toolName: "mcp__doop__draw",
          toolInput: JSON.stringify({ size: 2, shape: "circle" }),
        }),
      ]);
      expect(answerAt(0)).toMatchObject({ action: "accept" });
    });

    test("an ask from server a is never matched to a call of server a__b", async () => {
      config.approvalPolicy = [];
      decide = () => "deny";
      expect(
        await mcpAsks(
          [{ id: "mcp_1", server: "a__b", tool: "draw", arguments: {} }],
          [toolAsk("a", "draw", {})],
        ),
      ).toBe(0);
      expect(waitingFor()).toEqual([
        expect.objectContaining({ toolName: "mcp__a__draw" }),
      ]);
      expect(answerAt(0)).toMatchObject({ action: "decline" });
    });

    test("a tool-call ask matching no call in flight goes to the person, never accepted unasked", async () => {
      config.approvalPolicy = [];
      decide = () => "deny";
      expect(
        await mcpAsks([], [toolAsk("doop", "draw", { shape: "box" })]),
      ).toBe(0);
      expect(waitingFor()).toEqual([
        expect.objectContaining({
          toolName: "mcp__doop__draw",
          toolInput: JSON.stringify({ shape: "box" }),
        }),
      ]);
      expect(answerAt(0)).toMatchObject({ action: "decline" });
    });

    test("an ask of another kind goes to the person and leaves the call in flight for its own ask", async () => {
      config.approvalPolicy = [];
      decide = () => "approve";
      expect(
        await mcpAsks(
          [
            {
              id: "mcp_1",
              server: "doop",
              tool: "draw",
              arguments: { shape: "box" },
            },
          ],
          [
            {
              serverName: "doop",
              mode: "form",
              message: "Pick a canvas",
              requestedSchema: { type: "object", properties: {} },
              _meta: {
                codex_approval_kind: "something_else",
                tool_name: "draw",
                tool_params: { shape: "box" },
              },
            },
            toolAsk("doop", "draw", { shape: "box" }),
          ],
        ),
      ).toBe(0);
      expect(waitingFor()).toEqual([
        expect.objectContaining({
          toolName: "mcp__doop",
          toolSummary: "Pick a canvas",
        }),
      ]);
      expect(answerAt(0)).toMatchObject({ action: "accept" });
      expect(answerAt(1)).toMatchObject({ action: "accept" });
    });

    test("an ask naming a tool but no approval kind goes to the person and leaves the call in flight for its own ask", async () => {
      config.approvalPolicy = [];
      decide = () => "approve";
      expect(
        await mcpAsks(
          [
            {
              id: "mcp_1",
              server: "doop",
              tool: "draw",
              arguments: { shape: "box" },
            },
          ],
          [
            {
              serverName: "doop",
              mode: "form",
              message: "Pick a canvas",
              requestedSchema: { type: "object", properties: {} },
              _meta: { tool_name: "draw", tool_params: { shape: "box" } },
            },
            toolAsk("doop", "draw", { shape: "box" }),
          ],
        ),
      ).toBe(0);
      expect(waitingFor()).toEqual([
        expect.objectContaining({
          toolName: "mcp__doop",
          toolSummary: "Pick a canvas",
        }),
      ]);
      expect(answerAt(0)).toMatchObject({ action: "accept" });
      expect(answerAt(1)).toMatchObject({ action: "accept" });
    });

    describe("a tool-call ask with no tool_params", () => {
      // JSON.stringify drops the undefined key, so the fake sends the ask without it
      const noParams = toolAsk("doop", "draw", undefined);
      const draw = { id: "mcp_1", server: "doop", tool: "draw" };

      test("matches a call with no arguments and runs it when the policy doesn't name the tool", async () => {
        config.approvalPolicy = [];
        decide = () => "deny";
        expect(await mcpAsks([draw], [noParams])).toBe(0);
        expect(waitingFor()).toEqual([]);
        expect(answerAt(0)).toMatchObject({ action: "accept" });
      });

      test("goes to the person when the policy names the tool, and a denial declines it", async () => {
        config.approvalPolicy = ["mcp__doop__draw"];
        decide = () => "deny";
        expect(await mcpAsks([draw], [noParams])).toBe(0);
        expect(waitingFor()).toEqual([
          expect.objectContaining({
            toolName: "mcp__doop__draw",
            toolInput: "{}",
          }),
        ]);
        expect(answerAt(0)).toMatchObject({ action: "decline" });
      });

      test("is not matched to a call that has arguments, so it goes to the person", async () => {
        config.approvalPolicy = [];
        decide = () => "deny";
        expect(
          await mcpAsks([{ ...draw, arguments: { shape: "box" } }], [noParams]),
        ).toBe(0);
        expect(waitingFor()).toEqual([
          expect.objectContaining({
            toolName: "mcp__doop__draw",
            toolInput: "{}",
          }),
        ]);
        expect(answerAt(0)).toMatchObject({ action: "decline" });
      });
    });

    test.each([
      ["a denial declines it", "deny", "decline"],
      ["an approval accepts it", "approve", "accept"],
    ] as const)(
      "a form ask with no requestedSchema goes to the person, and %s",
      async (_, decision, action) => {
        config.approvalPolicy = [];
        decide = () => decision;
        expect(
          await mcpAsks(
            [],
            [{ serverName: "doop", mode: "form", message: "Pick a canvas" }],
          ),
        ).toBe(0);
        expect(waitingFor()).toEqual([
          expect.objectContaining({
            toolName: "mcp__doop",
            toolSummary: "Pick a canvas",
          }),
        ]);
        expect(answerAt(0)).toMatchObject({ action });
        expect(
          ofType("runner.warning").filter((e) =>
            e.payload.message.includes("form"),
          ),
        ).toEqual([]);
      },
    );

    test("a url ask shows the person its url", async () => {
      config.approvalPolicy = [];
      decide = () => "approve";
      const url = "https://doop.example/auth?state=1";
      expect(
        await mcpAsks(
          [],
          [
            {
              serverName: "doop",
              mode: "url",
              message: "Sign in to doop",
              url,
              elicitationId: "el_1",
            },
          ],
        ),
      ).toBe(0);
      expect(waitingFor()).toEqual([
        expect.objectContaining({
          toolName: "mcp__doop",
          toolSummary: expect.stringContaining(url),
          toolInput: expect.stringContaining(url),
        }),
      ]);
      expect(answerAt(0)).toMatchObject({ action: "accept" });
    });

    test("a form with fields is declined unasked, with a warning naming the server", async () => {
      config.approvalPolicy = [];
      decide = () => "approve";
      expect(
        await mcpAsks(
          [],
          [
            {
              serverName: "doop",
              mode: "form",
              message: "Which canvas?",
              requestedSchema: {
                type: "object",
                properties: { canvas: { type: "string" } },
              },
            },
          ],
        ),
      ).toBe(0);
      expect(waitingFor()).toEqual([]);
      expect(answerAt(0)).toMatchObject({ action: "decline" });
      expect(
        ofType("runner.warning")
          .map((e) => e.payload.message)
          .filter((m) => m.includes("form")),
      ).toEqual([expect.stringContaining("doop")]);
    });

    test("an ask that lands after the call was let go still gets the policy's answer", async () => {
      config.approvalPolicy = [];
      decide = () => "deny";
      const gate = join(root, "gate");
      config.sessionEnv.FAKE_CODEX_GATE = gate;
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      try {
        const done = mcpAsks(
          [
            {
              id: "mcp_1",
              server: "doop",
              tool: "draw",
              arguments: { shape: "box" },
            },
          ],
          [toolAsk("doop", "draw", { shape: "box" })],
        );
        // the 250 ms let-go fires on fake time; the ask waits on the gate until it has
        await vi.waitFor(
          async () => {
            await vi.advanceTimersByTimeAsync(100);
            expect(
              ofType("claude.PreToolUse").map((e) => e.payload.toolUseId),
            ).toEqual(["mcp_1"]);
          },
          { timeout: 10_000, interval: 20 },
        );
        vi.useRealTimers();
        writeFileSync(gate, "");
        expect(await done).toBe(0);
      } finally {
        vi.useRealTimers();
      }
      expect(waitingFor()).toEqual([]);
      expect(answerAt(0)).toMatchObject({ action: "accept" });
    });

    test("the base profile's servers are written by name, and no secret value reaches the file", async () => {
      config.mcpServers = {
        doop: {
          url: "https://doop.example/mcp",
          headers: { Authorization: "DOOP_KEY" },
        },
      };
      config.sessionEnv.DOOP_KEY = "fake-secret-value";
      expect(await run()).toBe(0);
      const toml = readFileSync(
        join(root, "codex-home", "config.toml"),
        "utf8",
      );
      expect(toml).toContain('[mcp_servers."doop"]');
      expect(toml).toContain(
        'env_http_headers = { "Authorization" = "DOOP_KEY" }',
      );
      expect(toml).not.toContain("fake-secret-value");
    });

    const unresolvedWarning = (named: string) =>
      `base-profile MCP server${named.includes(";") ? "s" : ""} not passed to this session, secret not set in this run: ${named}. Set each named secret on the environment with sky secret set.`;
    const mcpWarnings = () =>
      ofType("runner.warning")
        .map((e) => e.payload.message)
        .filter((m) => m.includes("MCP server"));

    test("a server whose secret the run lacks is turned off for this run alone and named once in a warning", async () => {
      config.mcpServers = {
        doop: {
          url: "https://doop.example/mcp",
          headers: { Authorization: "DOOP_KEY" },
        },
      };
      expect(await run()).toBe(0);
      const toml = readFileSync(
        join(root, "codex-home", "config.toml"),
        "utf8",
      );
      expect(toml).toContain('[mcp_servers."doop"]');
      expect(spawned[0]?.args).toContain(
        'mcp_servers={"doop"={enabled=false}}',
      );
      // the Claude Code run's wording, that the session still loads the server from elsewhere, isn't Codex's
      expect(mcpWarnings()).toEqual([unresolvedWarning("doop (DOOP_KEY)")]);
    });

    test("a run missing a server's secret writes the same file as one holding it", async () => {
      config.mcpServers = {
        doop: {
          url: "https://doop.example/mcp",
          headers: { Authorization: "DOOP_KEY" },
        },
      };
      const file = join(root, "codex-home", "config.toml");
      config.sessionEnv.DOOP_KEY = "fake-secret-value";
      expect(await run()).toBe(0);
      const holding = readFileSync(file, "utf8");
      expect(
        spawned[0]?.args.some((arg) => arg.startsWith("mcp_servers")),
      ).toBe(false);
      delete config.sessionEnv.DOOP_KEY;
      events.length = 0;
      config.sessionId = "thr_1";
      expect(await run()).toBe(0);
      expect(readFileSync(file, "utf8")).toBe(holding);
      expect(spawned[1]?.args).toContain(
        'mcp_servers={"doop"={enabled=false}}',
      );
      expect(spawned[1]?.args.join(" ")).not.toContain("fake-secret-value");
    });

    test("a secret's value reaches Codex's env and nothing posted or written", async () => {
      config.mcpServers = {
        doop: {
          url: "https://doop.example/mcp",
          headers: { Authorization: "DOOP_KEY" },
        },
        notes: {
          url: "https://notes.example/mcp",
          headers: { Authorization: "NOTES_KEY" },
        },
      };
      config.sessionEnv.DOOP_KEY = "fake-secret-value";
      expect(await run()).toBe(0);
      // the check below can only fail if the value was there to leak
      expect(sent()[0].env.doopKey).toBe("fake-secret-value");
      // a warning is posted, so a leak through its text would be seen
      expect(mcpWarnings()).toEqual([unresolvedWarning("notes (NOTES_KEY)")]);
      expect(JSON.stringify(events)).not.toContain("fake-secret-value");
      expect(
        readFileSync(join(root, "codex-home", "config.toml"), "utf8"),
      ).not.toContain("fake-secret-value");
    });

    test("a secret named as the event token, the connector or the gateway token is never Codex's to hold, so its server is refused", async () => {
      const url = "https://doop.example/mcp";
      config.mcpServers = {
        events: { url, headers: { Authorization: "AGENT_TOKEN" } },
        github: { url, headers: { Authorization: CONNECTOR_ENV } },
        gateway: { url, headers: { Authorization: CODEX_PROXY_TOKEN_ENV } },
        kept: { url, headers: { Authorization: "DOOP_KEY" } },
      };
      config.sessionEnv.AGENT_TOKEN = "event-token-value";
      config.sessionEnv[CONNECTOR_ENV] = "connector-id";
      config.sessionEnv[CODEX_PROXY_TOKEN_ENV] = "gateway-token-value";
      config.sessionEnv.DOOP_KEY = "fake-secret-value";
      expect(await run()).toBe(0);
      const toml = readFileSync(
        join(root, "codex-home", "config.toml"),
        "utf8",
      );
      // the one resolvable server is written, so the others' absence is the runner's choice
      expect(toml).toContain('[mcp_servers."kept"]');
      expect(toml.match(/mcp_servers\./g)).toHaveLength(1);
      expect(toml.match(/env_http_headers/g)).toHaveLength(1);
      expect(toml).not.toContain("AGENT_TOKEN");
      expect(toml).not.toContain(CONNECTOR_ENV);
      expect(mcpWarnings()).toEqual([
        "base-profile MCP servers not passed to this session, unsafe or unsupported for Codex: events (a secret Sky keeps from Codex's servers); github (a secret Sky keeps from Codex's servers); gateway (a secret Sky keeps from Codex's servers).",
      ]);
      // every server in the file is the run's to use: nothing to turn off
      expect(spawned[0]?.args.join(" ")).not.toContain("mcp_servers");
    });

    test("a denial with a reason declines the held call and tells the model why", async () => {
      config.approvalPolicy = ["mcp__doop__draw"];
      decide = () => "deny-with-reason";
      expect(
        await mcpAsks(
          [
            {
              id: "mcp_1",
              server: "doop",
              tool: "draw",
              arguments: { shape: "box" },
            },
          ],
          [toolAsk("doop", "draw", { shape: "box" })],
        ),
      ).toBe(0);
      expect(answerAt(0)).toMatchObject({ action: "decline" });
      expect(
        sent().find((m) => m.method === "turn/steer")?.params.input[0].text,
      ).toBe("The person denied mcp__doop__draw: not that file");
    });

    test("a held call nobody decides is cancelled, not declined", async () => {
      config.approvalPolicy = ["mcp__doop__draw"];
      decide = () => "nobody";
      await mcpAsks(
        [
          {
            id: "mcp_1",
            server: "doop",
            tool: "draw",
            arguments: { shape: "box" },
          },
        ],
        [toolAsk("doop", "draw", { shape: "box" })],
      );
      expect(answerAt(0)).toMatchObject({ action: "cancel" });
      expect(sent().some((m) => m.method === "turn/steer")).toBe(false);
    });

    test("an ask from another thread is declined without reaching the person", async () => {
      config.approvalPolicy = ["mcp__doop__draw"];
      decide = () => "approve";
      const own = toolAsk("doop", "draw", { shape: "box" });
      expect(
        await mcpAsks(
          [
            {
              id: "mcp_1",
              server: "doop",
              tool: "draw",
              arguments: { shape: "box" },
            },
          ],
          [{ ...own, threadId: "thr_other" }, own],
        ),
      ).toBe(0);
      expect(answerAt(0)).toMatchObject({ action: "decline" });
      // the same ask on this run's thread is held and approved, so the other thread's wasn't skipped by policy
      expect(waitingFor()).toHaveLength(1);
      expect(answerAt(1)).toMatchObject({ action: "accept" });
    });
  });

  test("a file change is held as the policy holds Write, with its diff shown", async () => {
    expect(await run(undefined, "change")).toBe(0);
    const request = ofType("run.waiting")[0]?.payload.request;
    expect(request).toMatchObject({
      toolName: "Write",
      toolSummary: join(root, "worktrees", "agt_1", "notes.md"),
    });
    expect(
      request && "toolInput" in request ? request.toolInput : "",
    ).toContain("+hello");
  });

  test("a change outside the worktree is held even when no pattern names it", async () => {
    config.approvalPolicy = [];
    decide = () => "deny";
    expect(await run(undefined, "outside")).toBe(0);
    expect(ofType("run.waiting")[0]?.payload.request).toMatchObject({
      toolName: "Write",
      toolSummary: "/tmp/elsewhere.txt",
    });
    expect(sent().find((m) => m.id === 100)?.result).toEqual({
      decision: "decline",
    });
  });

  test("a rename out of the worktree is held, with its destination shown", async () => {
    config.approvalPolicy = [];
    decide = () => "deny";
    expect(await run(undefined, "rename")).toBe(0);
    const request = ofType("run.waiting")[0]?.payload.request;
    expect(request).toMatchObject({ toolName: "Edit" });
    expect(
      request && "toolInput" in request ? request.toolInput : "",
    ).toContain('"movePath":"/tmp/moved.txt"');
    expect(sent().find((m) => m.id === 100)?.result).toEqual({
      decision: "decline",
    });
  });

  test("sky_publish without the connector sends nothing and says why", async () => {
    expect(await run(undefined, "publish")).toBe(0);
    const reply = sent().find((m) => m.id === 100)?.result;
    expect(reply.success).toBe(false);
    expect(reply.contentItems[0].text).toMatch(/GitHub connector/);
  });

  describe("sky_publish and sky_sync as the sky MCP server's tools", () => {
    // the runner's own `codex-tools` command, bundled as the sprite's runner.mjs is, so Codex's stand-in
    // starts the very server a run does
    let toolsDir: string;
    let toolsCommand: { command: string; args: string[] };
    beforeAll(async () => {
      toolsDir = mkdtempSync(join(tmpdir(), "runner-codex-tools-"));
      const entry = join(toolsDir, "entry.ts");
      const source = join(
        dirname(fileURLToPath(import.meta.url)),
        "codex-tools.ts",
      );
      writeFileSync(
        entry,
        `import { codexToolsMain } from ${JSON.stringify(source)};\nprocess.exitCode = await codexToolsMain([], process.env, { stdout: (s) => process.stdout.write(s) });\n`,
      );
      const outfile = join(toolsDir, "tools.mjs");
      await build({
        entryPoints: [entry],
        bundle: true,
        platform: "node",
        format: "esm",
        outfile,
        logLevel: "silent",
      });
      toolsCommand = { command: process.execPath, args: [outfile] };
    });
    afterAll(() => rmSync(toolsDir, { recursive: true, force: true }));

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
    let syncRun: ReturnType<typeof vi.fn<NonNullable<BrokerDeps["syncRun"]>>>;
    beforeEach(() => {
      publishRun = vi.fn(async (_values, _env, io, hooks) => {
        await hooks?.review?.(plan as never);
        io.stdout("https://github.com/o/r/pull/9\n");
        return 0;
      });
      syncRun = vi.fn(async (_argv, _env, io) => {
        io.stdout("origin/main is already at GitHub's tip; nothing moved.\n");
        return 0;
      });
    });

    const CALLS: { tool: string; arguments: Record<string, string> }[] = [
      { tool: "sky_publish", arguments: { title: "T", body: "B" } },
      { tool: "sky_sync", arguments: {} },
    ];
    const withTools = (
      options: {
        connector?: boolean;
        signal?: AbortSignal;
        scenario?: string;
      } = {},
    ) => {
      config.sessionEnv.FAKE_CODEX_SCENARIO = options.scenario ?? "skyTools";
      config.sessionEnv.FAKE_CODEX_SKY_CALLS = JSON.stringify(CALLS);
      return runCodexSession(config, {
        post,
        awaitDecision,
        signal: options.signal ?? new AbortController().signal,
        warn: () => {},
        codexEnv: { AI_GATEWAY_API_KEY: "gw-key" },
        ...(options.connector !== false && {
          connector: { GITHUB_CONNECTOR: "connector-secret" },
        }),
        seal,
        bin,
        stopGraceMs: 2_000,
        logsDirHost: logsDirHost(),
        toolsCommand,
        brokerRuns: { publishRun, syncRun },
      });
    };
    const mcpLog = () => sent().find((m) => "mcp" in m)?.mcp;
    const approvals = () =>
      ofType("run.waiting").map((e) =>
        "toolName" in e.payload.request ? e.payload.request.toolName : "",
      );

    test.each([
      ["a first run", undefined],
      ["a follow-up on a resumed thread", "thr_1"],
    ])(
      "%s lists both tools and each call opens exactly one approval",
      async (_, sessionId) => {
        config.sessionId = sessionId;
        expect(await withTools()).toBe(0);
        const log = sent();
        const opened = log.find((m) =>
          ["thread/start", "thread/resume"].includes(m.method),
        );
        expect(opened.method).toBe(
          sessionId ? "thread/resume" : "thread/start",
        );
        // the tools are the server's alone: Codex isn't offered a second copy
        expect(opened.params.dynamicTools).toBeUndefined();
        const { tools, replies } = mcpLog();
        expect(tools).toEqual(["sky_publish", "sky_sync"]);
        expect(replies).toEqual([
          {
            content: [{ type: "text", text: "https://github.com/o/r/pull/9" }],
            isError: false,
          },
          {
            content: [
              {
                type: "text",
                text: "origin/main is already at GitHub's tip; nothing moved.",
              },
            ],
            isError: false,
          },
        ]);
        // one inbox approval per call, the broker's: Codex's own ask never reaches the person
        expect(approvals()).toEqual(["Publish", "Sync"]);
        expect(publishRun).toHaveBeenCalledOnce();
        expect(publishRun.mock.calls[0]?.[0]).toMatchObject({
          title: "T",
          body: "B",
        });
        expect(syncRun).toHaveBeenCalledOnce();
        expect(
          ofType("claude.PreToolUse").map((e) => e.payload.toolName),
        ).toEqual(["mcp__sky__sky_publish", "mcp__sky__sky_sync"]);
        const toml = readFileSync(
          join(root, "codex-home", "config.toml"),
          "utf8",
        );
        expect(toml).toContain("[mcp_servers.sky]");
        expect(toml).toContain(
          'env_vars = ["SKY_TOOLS_SOCKET","SKY_TOOLS_SECRET"]',
        );
        expect(toml).toContain('default_tools_approval_mode = "approve"');
      },
    );

    test("a call is approved with a token issued for it alone: the same tool can be called again", async () => {
      CALLS.push({ tool: "sky_publish", arguments: { title: "T2" } });
      try {
        expect(await withTools()).toBe(0);
      } finally {
        CALLS.pop();
      }
      expect(
        mcpLog().replies.map((r: { isError: boolean }) => r.isError),
      ).toEqual([false, false, false]);
      expect(publishRun).toHaveBeenCalledTimes(2);
      expect(approvals()).toEqual(["Publish", "Sync", "Publish"]);
    });

    const nearLimit = (leftMs: number | undefined, wantedMs: number) =>
      Math.abs((leftMs ?? 0) - wantedMs) < 10_000;

    test("a publish and a sync wait the publish limit, not the approval one", async () => {
      config.approvalWaitMs = 100_000;
      config.publishWaitMs = 3_600_000;
      expect(await withTools()).toBe(0);
      expect(waitLeft.map((w) => w.tool)).toEqual(["Publish", "Sync"]);
      for (const wait of waitLeft)
        expect(nearLimit(wait.leftMs, 3_600_000)).toBe(true);
    });

    test("a held command waits the approval limit", async () => {
      config.approvalWaitMs = 100_000;
      config.publishWaitMs = 3_600_000;
      expect(await run()).toBe(0);
      expect(waitLeft.length).toBeGreaterThan(0);
      for (const wait of waitLeft)
        expect(nearLimit(wait.leftMs, 100_000)).toBe(true);
    });

    /** Whether each wait saw other work, read once the call named `callOf(request)` is running. */
    const busyOnceRunning = (
      callOf: (request: { toolName?: string }) => string,
    ) => {
      const busy: (boolean | undefined)[] = [];
      duringWait = async (request, work) => {
        await vi.waitFor(() =>
          expect(
            ofType("claude.PreToolUse").map((e) => e.payload.toolName),
          ).toContain(callOf(request)),
        );
        busy.push(work?.busy());
      };
      return busy;
    };

    test("a publish or sync wait with nothing else running lets the sprite sleep: its own call is no other work", async () => {
      // Codex asks nothing for the sky tools, so the call is running by the time it is read
      const busy = busyOnceRunning(
        (request) => `mcp__sky__sky_${request.toolName?.toLowerCase()}`,
      );
      expect(await withTools()).toBe(0);
      expect(approvals()).toEqual(["Publish", "Sync"]);
      expect(busy).toEqual([false, false]);
    });

    test("a permission wait while another tool call runs keeps the sprite awake", async () => {
      config.approvalPolicy = ["mcp__doop__erase"];
      config.sessionEnv.FAKE_CODEX_MCP = JSON.stringify({
        calls: [
          { id: "m1", server: "doop", tool: "draw", arguments: {} },
          { id: "m2", server: "doop", tool: "erase", arguments: {} },
        ],
        asks: [
          {
            serverName: "doop",
            mode: "form",
            message: "Allow the doop MCP server to run tool erase?",
            requestedSchema: { type: "object", properties: {} },
            _meta: {
              codex_approval_kind: "mcp_tool_call",
              tool_name: "erase",
              tool_params: {},
            },
          },
        ],
      });
      // draw is never asked about, so it runs while erase waits on the person
      const busy = busyOnceRunning(() => "mcp__doop__draw");
      expect(await run(undefined, "mcpAsks")).toBe(0);
      expect(approvals()).toEqual(["mcp__doop__erase"]);
      expect(busy).toEqual([true]);
    });

    test("a denial declines the call with the person's reason and sends nothing", async () => {
      decide = () => "deny-with-reason";
      expect(await withTools()).toBe(0);
      const { replies } = mcpLog();
      expect(replies.map((r: { isError: boolean }) => r.isError)).toEqual([
        true,
        true,
      ]);
      expect(replies[0].content[0].text).toContain(
        "not that file; nothing was sent",
      );
      expect(syncRun).not.toHaveBeenCalled();
      expect(approvals()).toEqual(["Publish", "Sync"]);
    });

    test("no command sees the socket, the secret or a token: config.toml holds names only and keeps both out of commands' env", async () => {
      expect(await withTools()).toBe(0);
      const toml = readFileSync(
        join(root, "codex-home", "config.toml"),
        "utf8",
      );
      const held = sent()[0].env;
      // Codex's own env holds them, to pass to the sky server by name
      expect(held.toolsSecret).toMatch(/^[0-9a-f]{64}$/);
      expect(held.toolsSocket).toMatch(/tools\.sock$/);
      expect(toml).not.toContain(held.toolsSecret);
      expect(toml).not.toContain(held.toolsSocket);
      // the policy for every command: the whole env but these
      expect(toml).toMatch(
        /exclude = \[[^\]]*"SKY_TOOLS_SOCKET"[^\]]*"SKY_TOOLS_SECRET"[^\]]*\]/,
      );
      expect(toml).not.toContain("connector-secret");
      expect(held.connector).toBeNull();
      expect(held.token).toBeNull();
      // the server saw exactly the two names it is passed, and nothing of the broker's
      expect(mcpLog().envVars).toEqual([
        "SKY_TOOLS_SOCKET",
        "SKY_TOOLS_SECRET",
      ]);
      expect(toml).not.toContain("SKY_BROKER");
      expect(JSON.stringify(events)).not.toContain(held.toolsSecret);
    });

    test("an environment that gains the connector after its first run publishes on the next follow-up", async () => {
      expect(await withTools({ connector: false })).toBe(0);
      expect(mcpLog()).toBeNull();
      expect(
        readFileSync(join(root, "codex-home", "config.toml"), "utf8"),
      ).not.toContain("mcp_servers.sky");
      rmSync(logFile);
      events.length = 0;
      config.sessionId = "thr_1";
      expect(await withTools()).toBe(0);
      expect(mcpLog().tools).toEqual(["sky_publish", "sky_sync"]);
      expect(publishRun).toHaveBeenCalledOnce();
    });

    test("a run with no connector warns at launch that publish and sync are unavailable, and offers neither", async () => {
      expect(await withTools({ connector: false })).toBe(0);
      expect(mcpLog()).toBeNull();
      const warnings = ofType("runner.warning").map((e) => e.payload.message);
      expect(warnings).toEqual([
        expect.stringMatching(
          /^sky_publish and sky_sync are unavailable in this run: the environment has no GITHUB_CONNECTOR secret/,
        ),
      ]);
      expect(approvals()).toEqual([]);
    });

    test("Codex's own ask for a sky tool is never the policy's to answer or a second inbox request, even when the policy names the tool", async () => {
      config.approvalPolicy = ["mcp__sky__sky_publish", "mcp__sky__sky_sync"];
      const ask = (tool: string, params: object) => ({
        serverName: "sky",
        mode: "form",
        message: `Allow the sky MCP server to run tool ${tool}?`,
        requestedSchema: { type: "object", properties: {} },
        _meta: {
          codex_approval_kind: "mcp_tool_call",
          tool_name: tool,
          tool_params: params,
        },
      });
      config.sessionEnv.FAKE_CODEX_MCP = JSON.stringify({
        calls: [
          {
            id: "m1",
            server: "sky",
            tool: "sky_publish",
            arguments: { title: "T" },
          },
          { id: "m2", server: "sky", tool: "sky_sync", arguments: {} },
        ],
        asks: [ask("sky_publish", { title: "T" }), ask("sky_sync", {})],
      });
      expect(await withTools({ scenario: "mcpAsks" })).toBe(0);
      expect(approvals()).toEqual([]);
      const answers = sent().filter((m) => m.id === 100 || m.id === 101);
      expect(answers.map((m) => m.result.action)).toEqual(["accept", "accept"]);
    });

    test("the auto-accept is only for server sky's publish and sync: another server's sky_publish and sky's other tools still wait for a person", async () => {
      config.approvalPolicy = [
        "mcp__other__sky_publish",
        "mcp__sky__sky_other",
      ];
      decide = () => "deny";
      const ask = (server: string, tool: string) => ({
        serverName: server,
        mode: "form",
        message: `Allow the ${server} MCP server to run tool ${tool}?`,
        requestedSchema: { type: "object", properties: {} },
        _meta: {
          codex_approval_kind: "mcp_tool_call",
          tool_name: tool,
          tool_params: {},
        },
      });
      config.sessionEnv.FAKE_CODEX_MCP = JSON.stringify({
        calls: [
          { id: "m1", server: "other", tool: "sky_publish", arguments: {} },
          { id: "m2", server: "sky", tool: "sky_other", arguments: {} },
        ],
        asks: [ask("other", "sky_publish"), ask("sky", "sky_other")],
      });
      expect(await withTools({ scenario: "mcpAsks" })).toBe(0);
      expect(approvals()).toEqual([
        "mcp__other__sky_publish",
        "mcp__sky__sky_other",
      ]);
      const answers = sent().filter((m) => m.id === 100 || m.id === 101);
      expect(answers.map((m) => m.result.action)).toEqual([
        "decline",
        "decline",
      ]);
    });

    describe("a sky MCP server's startup status", () => {
      // the warnings about the sky server, by content: the run's other warnings don't count
      const skyWarnings = () =>
        ofType("runner.warning")
          .map((e) => e.payload.message)
          .filter((message) => message.startsWith("the sky MCP server"));
      const FAILED_TO_START =
        "the sky MCP server (sky_publish and sky_sync) failed to start, so this run can't publish or sync";
      const SENTINEL = `${FAILED_TO_START}: sentinel`;
      const sentinel = { name: "sky", status: "failed", error: "sentinel" };
      const statuses = (...list: object[]) => JSON.stringify(list);

      test.each([
        ["as the thread opens", "FAKE_CODEX_MCP_STATUS", undefined],
        ["as the thread resumes", "FAKE_CODEX_MCP_STATUS", "thr_1"],
        ["after the turn starts", "FAKE_CODEX_MCP_STATUS_LIVE", undefined],
        [
          "after the turn starts on a resumed thread",
          "FAKE_CODEX_MCP_STATUS_LIVE",
          "thr_1",
        ],
      ])(
        "a sky server that fails to start is a runner.warning, reported %s",
        async (_, variable, sessionId) => {
          config.sessionId = sessionId;
          config.sessionEnv[variable] = statuses({
            name: "sky",
            status: "failed",
            error: "spawn node ENOENT",
          });
          expect(await withTools({ scenario: "command" })).toBe(0);
          expect(skyWarnings()).toEqual([
            `${FAILED_TO_START}: spawn node ENOENT`,
          ]);
        },
      );

      test.each([
        [
          "a failure with no error text",
          { name: "sky", status: "failed" },
          FAILED_TO_START,
        ],
        [
          "a failure with a null error",
          { name: "sky", status: "failed", error: null },
          FAILED_TO_START,
        ],
        [
          "a cancellation",
          { name: "sky", status: "cancelled" },
          "the sky MCP server (sky_publish and sky_sync) was cancelled, so this run can't publish or sync",
        ],
        [
          "a cancellation with error text",
          { name: "sky", status: "cancelled", error: "stopped" },
          "the sky MCP server (sky_publish and sky_sync) was cancelled, so this run can't publish or sync: stopped",
        ],
      ])("%s is warned about, as it says", async (_, status, expected) => {
        config.sessionEnv.FAKE_CODEX_MCP_STATUS_LIVE = statuses(status);
        expect(await withTools({ scenario: "command" })).toBe(0);
        expect(skyWarnings()).toEqual([expected]);
      });

      // each is followed by a sky failure, which warns: so the guard held against a status that was read
      test.each([
        ["sky starting", { name: "sky", status: "starting" }],
        ["sky ready", { name: "sky", status: "ready" }],
        [
          "another server failing",
          { name: "other", status: "failed", error: "boom" },
        ],
        [
          "another server being cancelled",
          { name: "other", status: "cancelled" },
        ],
      ])("%s is no warning", async (_, status) => {
        config.sessionEnv.FAKE_CODEX_MCP_STATUS_LIVE = statuses(
          status,
          sentinel,
        );
        expect(await withTools({ scenario: "command" })).toBe(0);
        expect(skyWarnings()).toEqual([SENTINEL]);
      });

      test.each([
        ["as the thread opens", "FAKE_CODEX_MCP_STATUS"],
        ["after the turn starts", "FAKE_CODEX_MCP_STATUS_LIVE"],
      ])(
        "a sky failure in a run with no connector, which serves no sky tools, is no warning, reported %s",
        async (_, variable) => {
          config.sessionEnv[variable] = statuses({
            name: "sky",
            status: "failed",
            error: "from a plugin's sky server",
          });
          expect(
            await withTools({ scenario: "command", connector: false }),
          ).toBe(0);
          expect(skyWarnings()).toEqual([]);
        },
      );
    });

    test.each(["sky_publish", "sky_sync"])(
      "the accept is only for a run that serves its own sky tools: with no connector a plugin's %s waits for a person",
      async (tool) => {
        config.approvalPolicy = [`mcp__sky__${tool}`];
        decide = () => "deny";
        config.sessionEnv.FAKE_CODEX_MCP = JSON.stringify({
          calls: [{ id: "m1", server: "sky", tool, arguments: {} }],
          asks: [
            {
              serverName: "sky",
              mode: "form",
              message: `Allow the sky MCP server to run tool ${tool}?`,
              requestedSchema: { type: "object", properties: {} },
              _meta: {
                codex_approval_kind: "mcp_tool_call",
                tool_name: tool,
                tool_params: {},
              },
            },
          ],
        });
        expect(await withTools({ scenario: "mcpAsks", connector: false })).toBe(
          0,
        );
        expect(approvals()).toEqual([`mcp__sky__${tool}`]);
        expect(sent().find((m) => m.id === 100)?.result.action).toBe("decline");
      },
    );

    test("Codex's commands are told it is a Codex run, by a name that is no secret, and the instructions say to use the tools", async () => {
      expect(await withTools()).toBe(0);
      expect(spawned[0]?.env.SKY_CODEX_RUN).toBe("tools");
      const instructions = sent().find((m) => m.method === "thread/start")
        .params.developerInstructions;
      expect(instructions).toContain("never a shell command");
      expect(instructions).toContain("runner.mjs publish");
      const toml = readFileSync(
        join(root, "codex-home", "config.toml"),
        "utf8",
      );
      const exclude = toml.match(/^exclude = \[.*\]$/m)?.[0];
      expect(exclude).toContain("SKY_TOOLS_SECRET");
      expect(exclude).not.toContain("SKY_CODEX_RUN");
    });

    test("a Codex run with no connector tells its commands it has no tools", async () => {
      expect(await withTools({ scenario: "command", connector: false })).toBe(
        0,
      );
      expect(spawned[0]?.env.SKY_CODEX_RUN).toBe("none");
    });

    test("a base-profile server can't take the sky name", async () => {
      config.mcpServers = {
        sky: { type: "http", url: "https://mcp.test/", headers: {} },
      } as Config["mcpServers"];
      expect(await withTools()).toBe(0);
      expect(
        ofType("runner.warning").some((e) =>
          /sky \(its name, which Sky's own publish and sync tools hold\)/.test(
            e.payload.message,
          ),
        ),
      ).toBe(true);
      const toml = readFileSync(
        join(root, "codex-home", "config.toml"),
        "utf8",
      );
      expect(toml.match(/\[mcp_servers\.sky\]/g)).toHaveLength(1);
      expect(toml).not.toContain("mcp.test");
    });
  });

  test("resumes the session's thread", async () => {
    config.sessionId = "thr_1";
    expect(await run()).toBe(0);
    const log = sent();
    expect(log.some((m) => m.method === "thread/start")).toBe(false);
    expect(log.find((m) => m.method === "thread/resume")?.params.threadId).toBe(
      "thr_1",
    );
  });

  // each test spawns a real Codex stand-in and waits on fake time, so the default 5 s is too tight under load
  describe("a slow start", { timeout: 15_000 }, () => {
    const slowWarnings = () =>
      ofType("runner.warning").filter((e) =>
        e.payload.message.includes("slow to start"),
      );
    // the runner's timers are fake, the fake Codex's are real: advance until `check` holds, then open the gate
    const advanceUntil = (check: () => void) =>
      vi.waitFor(
        async () => {
          await vi.advanceTimersByTimeAsync(5_000);
          check();
        },
        { timeout: 10_000, interval: 20 },
      );

    test("initialize past 60 s but inside the cap starts the run, and says it was slow once", async () => {
      const gate = join(root, "init-gate");
      config.sessionEnv.FAKE_CODEX_INIT_GATE = gate;
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      try {
        const done = run();
        await advanceUntil(() => expect(slowWarnings()).toHaveLength(1));
        // 65 s in, past the old 60 s cap
        await vi.advanceTimersByTimeAsync(45_000);
        expect(ofType("run.failed")).toEqual([]);
        vi.useRealTimers();
        writeFileSync(gate, "");
        expect(await done).toBe(0);
      } finally {
        vi.useRealTimers();
      }
      expect(slowWarnings()).toHaveLength(1);
      expect(slowWarnings()[0]?.payload.message).toContain("initialize");
    });

    test("thread/resume past 60 s but inside the cap starts the run", async () => {
      const gate = join(root, "resume-gate");
      config.sessionId = "thr_1";
      config.sessionEnv.FAKE_CODEX_RESUME_GATE = gate;
      const resumeWarnings = () =>
        slowWarnings().filter((e) =>
          e.payload.message.includes("thread/resume"),
        );
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      try {
        const done = run();
        // the clock stays put until the resume request is out, so initialize's own warning can't fire first
        await vi.waitFor(
          () =>
            expect(sent().some((m) => m.method === "thread/resume")).toBe(true),
          { timeout: 10_000, interval: 20 },
        );
        await advanceUntil(() => expect(resumeWarnings()).toHaveLength(1));
        await vi.advanceTimersByTimeAsync(60_000);
        expect(resumeWarnings()).toHaveLength(1);
        expect(ofType("run.failed")).toEqual([]);
        vi.useRealTimers();
        writeFileSync(gate, "");
        expect(await done).toBe(0);
      } finally {
        vi.useRealTimers();
      }
    });

    test("a fast start posts no slow-start warning", async () => {
      expect(await run()).toBe(0);
      expect(slowWarnings()).toEqual([]);
    });

    test("thread/resume silent past the cap fails with the timeout, not 'has no thread'", async () => {
      config.sessionId = "thr_1";
      config.sessionEnv.FAKE_CODEX_RESUME_GATE = join(root, "never");
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      try {
        const done = run();
        // Do not advance through the sign-in deadline while the child is still starting.
        await vi.waitFor(
          () =>
            expect(sent().some((m) => m.method === "thread/resume")).toBe(true),
          { timeout: 10_000, interval: 20 },
        );
        await vi.waitFor(
          async () => {
            await vi.advanceTimersByTimeAsync(30_000);
            expect(ofType("run.failed")).toHaveLength(1);
          },
          { timeout: 10_000, interval: 20 },
        );
        vi.useRealTimers();
        expect(await done).toBe(1);
      } finally {
        vi.useRealTimers();
      }
      const error = ofType("run.failed")[0]?.payload.error;
      expect(error).toMatch(
        new RegExp(
          `didn't answer thread/resume for thr_1 within ${CODEX_STARTUP_TIMEOUT_MS / 1000} s`,
        ),
      );
      expect(error).not.toMatch(/has no thread/);
    });

    test("a stop during a thread/resume that never answers fails the run as a stop, not as a missing thread or a timeout", async () => {
      config.sessionId = "thr_1";
      config.sessionEnv.FAKE_CODEX_RESUME_GATE = join(root, "never");
      const stop = new AbortController();
      const ended = run(stop.signal);
      await vi.waitFor(
        () =>
          expect(sent().some((m) => m.method === "thread/resume")).toBe(true),
        { timeout: 10_000, interval: 20 },
      );
      stop.abort("SIGTERM");
      expect(await ended).toBe(1);
      const error = ofType("run.failed")[0]?.payload.error;
      expect(error).toEqual(expect.any(String));
      expect(error).not.toMatch(/has no thread/);
      expect(error).not.toMatch(/didn't answer thread\/resume/);
      expect(error).not.toMatch(/ended or failed during thread\/resume/);
    });

    test("a Codex that exits during thread/resume fails the run as ended, not as a missing thread", async () => {
      config.sessionId = "thr_1";
      config.sessionEnv.FAKE_CODEX_RESUME_EXIT = "1";
      expect(await run()).toBe(1);
      const error = ofType("run.failed")[0]?.payload.error;
      expect(error).toMatch(/ended or failed during thread\/resume for thr_1/);
      expect(error).not.toMatch(/has no thread/);
    });

    test("initialize silent past the cap fails with the timeout", async () => {
      config.sessionEnv.FAKE_CODEX_INIT_GATE = join(root, "never");
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      try {
        const done = run();
        await vi.waitFor(
          async () => {
            await vi.advanceTimersByTimeAsync(30_000);
            expect(ofType("run.failed")).toHaveLength(1);
          },
          { timeout: 10_000, interval: 20 },
        );
        vi.useRealTimers();
        expect(await done).toBe(1);
      } finally {
        vi.useRealTimers();
      }
      expect(ofType("run.failed")[0]?.payload.error).toContain(
        `didn't answer initialize within ${CODEX_STARTUP_TIMEOUT_MS} ms`,
      );
    });
  });

  test("a thread Codex doesn't have fails the run", async () => {
    config.sessionId = "thr_gone";
    expect(await run()).toBe(1);
    expect(ofType("run.failed")[0]?.payload.error).toMatch(
      /Codex has no thread thr_gone to resume/,
    );
  });

  test("a failed turn fails the run with the model's error", async () => {
    expect(await run(undefined, "failing")).toBe(1);
    expect(ofType("run.failed")[0]?.payload.error).toBe("model said no");
  });

  const turnError = (message: string, codexErrorInfo: unknown = null) =>
    JSON.stringify({
      message,
      codexErrorInfo,
      additionalDetails: null,
      misalignment: null,
    });

  test.each([
    ["2099-01-02T03:04:05Z", ", resets at 2099-01-02T03:04:05.000Z"],
    ["2099-02-31T03:04:05Z", ""],
    ["2000-01-02T03:04:05Z", ""],
  ])("only forwards a valid future reset %s", async (reset, suffix) => {
    config.sessionEnv.FAKE_CODEX_TURN_ERROR = turnError(
      `Private error resets at ${reset} other details`,
      "usageLimitExceeded",
    );
    expect(await run(undefined, "failingWith")).toBe(1);
    expect(ofType("run.failed")[0]?.payload.error).toBe(
      `codex_unavailable: ChatGPT account reached its usage limit${suffix}`,
    );
  });

  test.each([
    ["You've hit your usage limit.", "usageLimitExceeded"],
    ["HTTP 402", "other"],
  ])(
    "a usage limit without a reset ignores an earlier retry deadline for %s",
    async (message, code) => {
      config.sessionEnv.FAKE_CODEX_RETRY_ERROR = turnError(
        "Rate limit resets at 2099-01-02T03:04:05Z",
        "rateLimitExceeded",
      );
      config.sessionEnv.FAKE_CODEX_TURN_ERROR = turnError(message, code);
      expect(await run(undefined, "failingWith")).toBe(1);
      expect(ofType("run.failed")[0]?.payload.error).toBe(
        "codex_unavailable: ChatGPT account reached its usage limit",
      );
    },
  );

  test("a subscription limit never switches to key billing", async () => {
    config.sessionEnv.FAKE_CODEX_TURN_ERROR = turnError(
      "You've hit your usage limit.",
      "usageLimitExceeded",
    );
    expect(await run(undefined, "failingWith")).toBe(1);
    expect(ofType("run.failed")[0]?.payload.error).toBe(
      "codex_unavailable: ChatGPT account reached its usage limit",
    );
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  test("a turn whose retries gave up on 429s fails as rate-limited", async () => {
    config.sessionEnv.FAKE_CODEX_TURN_ERROR = turnError(
      "exceeded retry limit, last status: 429 Too Many Requests",
      { responseTooManyFailedAttempts: { httpStatusCode: 429 } },
    );
    expect(await run(undefined, "failingWith")).toBe(1);
    expect(ofType("run.failed")[0]?.payload.error).toBe(
      "codex_unavailable: ChatGPT account reached its rate limit",
    );
  });

  test("a retried 402 makes a later bare failure out of credit", async () => {
    config.sessionEnv.FAKE_CODEX_RETRY_ERROR = turnError(
      "private retry detail",
      {
        responseStreamConnectionFailed: { httpStatusCode: 402 },
      },
    );
    expect(await run(undefined, "failingWith")).toBe(1);
    const warnings = ofType("runner.warning").map((e) => e.payload.message);
    expect(warnings).toContain("Codex is retrying the model request.");
    expect(warnings.join(" ")).not.toContain("private retry detail");
    expect(ofType("run.failed")[0]?.payload.error).toBe(
      "codex_unavailable: ChatGPT account reached its usage limit",
    );
  });

  test("a failure unrelated to billing keeps Codex's own error", async () => {
    config.sessionEnv.FAKE_CODEX_TURN_ERROR = turnError(
      "context window exceeded",
      "contextWindowExceeded",
    );
    expect(await run(undefined, "failingWith")).toBe(1);
    expect(ofType("run.failed")[0]?.payload.error).toBe(
      "context window exceeded",
    );
  });

  test("a stop interrupts the turn and fails the run", async () => {
    const stop = new AbortController();
    const ended = run(stop.signal, "hang");
    await vi.waitFor(() => expect(ofType("run.started")).toHaveLength(1));
    await new Promise((r) => setTimeout(r, 100));
    stop.abort("SIGTERM");
    expect(await ended).toBe(1);
    expect(sent().some((m) => m.method === "turn/interrupt")).toBe(true);
    expect(ofType("run.failed")[0]?.payload.error).toBe(
      "interrupted by SIGTERM",
    );
  });

  describe("the run's Codex logs directory", () => {
    // what the directory the run's `log_dir` names looked like when Codex was started in it
    const watched = () => {
      const seen: { dir: string; mode: number; uid: number }[] = [];
      const inner = seal.spawn;
      seal = {
        ...seal,
        spawn: (options) => {
          for (const arg of options.args)
            if (arg.startsWith("log_dir=")) {
              const dir = JSON.parse(arg.slice("log_dir=".length)) as string;
              const info = statSync(dir);
              seen.push({ dir, mode: info.mode & 0o7777, uid: info.uid });
            }
          return inner(options);
        },
      };
      return seen;
    };

    test("is on tmpfs when there is room: one log_dir option, a 0700 directory of the runner's user, removed once the run ends", async () => {
      const seen = watched();
      expect(await run()).toBe(0);
      const logDirs = spawned.flatMap((o) =>
        o.args.filter((a) => a.startsWith("log_dir=")),
      );
      expect(logDirs).toHaveLength(1);
      expect(seen).toEqual([
        {
          dir: join(
            root,
            "shm",
            `sky-runner-${process.pid}`,
            "codex-logs-run_1",
          ),
          mode: 0o700,
          uid: process.getuid?.() ?? seen[0]?.uid,
        },
      ]);
      expect(existsSync(seen[0]?.dir as string)).toBe(false);
      // nothing of the run's is left in the tmpfs
      expect(readdirSync(join(root, "shm"))).toEqual([]);
    });

    test("is beside the runner's other files when the tmpfs lacks room, and removed too", async () => {
      const seen = watched();
      const host = logsDirHost();
      const inner = host.statfs as NonNullable<LogsDirHost["statfs"]>;
      host.statfs = (path) => ({
        ...inner(path),
        free: LOGS_TMPFS_MIN_FREE_BYTES - 1,
      });
      const withHost = (signal = new AbortController().signal) =>
        runCodexSession(config, {
          post,
          awaitDecision,
          signal,
          warn: () => {},
          codexEnv: { AI_GATEWAY_API_KEY: "gw-key" },
          seal,
          bin,
          stopGraceMs: 2_000,
          logsDirHost: host,
        });
      expect(await withHost()).toBe(0);
      expect(seen).toHaveLength(1);
      expect(seen[0]?.dir).toBe(join(credentialDir(), "codex-logs-run_1"));
      expect(seen[0]?.mode).toBe(0o700);
      expect(existsSync(seen[0]?.dir as string)).toBe(false);
      expect(existsSync(join(root, "shm"))).toBe(false);
    });

    test("is removed when the run is stopped", async () => {
      const seen = watched();
      const stop = new AbortController();
      const running = run(stop.signal, "hang");
      for (const until = Date.now() + 10_000; seen.length === 0; ) {
        if (Date.now() > until) throw new Error("Codex never started");
        await new Promise((r) => setTimeout(r, 20));
      }
      stop.abort();
      await running;
      expect(existsSync(seen[0]?.dir as string)).toBe(false);
    });

    test("is removed when the run fails", async () => {
      const seen = watched();
      config.sessionEnv.FAKE_CODEX_TURN_ERROR = turnError(
        "context window exceeded",
        "contextWindowExceeded",
      );
      expect(await run(undefined, "failingWith")).toBe(1);
      expect(seen).toHaveLength(1);
      expect(existsSync(seen[0]?.dir as string)).toBe(false);
      expect(readdirSync(join(root, "shm"))).toEqual([]);
    });

    test("is removed when Codex can't be started in it", async () => {
      let made: string | undefined;
      let existed = false;
      seal = {
        ...seal,
        spawn: (options) => {
          const arg = options.args.find((a) => a.startsWith("log_dir="));
          made = JSON.parse((arg as string).slice("log_dir=".length));
          // asserted after the run: a throw in here is the session's, which it catches
          existed = existsSync(made as string);
          throw new Error("exec failed");
        },
      };
      expect(await run()).toBe(1);
      expect(made).toBeDefined();
      expect(existed).toBe(true);
      expect(existsSync(made as string)).toBe(false);
      expect(readdirSync(join(root, "shm"))).toEqual([]);
    });
  });

  test("Codex starts through the seal without inherited credentials or proxy settings", async () => {
    config.sessionEnv.OPENAI_API_KEY = "project-value";
    config.sessionEnv.OPENAI_BASE_URL = "https://example.invalid";
    // a key a base profile's session env put back is dropped too
    config.sessionEnv.AI_GATEWAY_API_KEY = "gw-key";
    expect(await run()).toBe(0);
    expect(spawned).toHaveLength(1);
    expect(spawned[0]).toMatchObject({
      command: realpathSync(bin),
      program: "codex",
      args: [
        "-c",
        'cli_auth_credentials_store="ephemeral"',
        "-c",
        'model_provider="openai"',
        "-c",
        expect.stringMatching(/^log_dir="[^"]*codex-logs-run_\d"$/),
        "app-server",
      ],
      cwd: join(root, "worktrees", "agt_1"),
    });
    expect(spawned[0]?.env.AI_GATEWAY_API_KEY).toBeUndefined();
    expect(spawned[0]?.env.SKY_CODEX_GATEWAY_TOKEN).toBeUndefined();
    expect(spawned[0]?.env.OPENAI_API_KEY).toBeUndefined();
    expect(spawned[0]?.env.OPENAI_BASE_URL).toBeUndefined();
  });

  test("concurrent subscriptions share plugins without sharing a login", async () => {
    const runWith = (
      n: number,
      options: { resume?: string; env?: Record<string, string> } = {},
    ) =>
      runCodexSession(
        {
          ...config,
          codexAuth: {
            mode: "chatgpt",
            account: n === 1 ? "team-a" : "team-b",
          },
          agentId: `agt_${n}`,
          runId: `run_${n}`,
          sessionId: options.resume,
          sessionEnv: { ...config.sessionEnv, ...options.env },
        },
        {
          post,
          awaitDecision,
          signal: new AbortController().signal,
          warn: () => {},
          seal,
          bin,
          stopGraceMs: 2_000,
          logsDirHost: logsDirHost(),
        },
      );
    const file = join(root, "codex-home", "config.toml");
    // the first run's Codex holds its initialize reply until the second run has spawned its own, which
    // is after the second wrote the file: what the first's Codex reads is the second's write
    const gate = join(root, "second-has-spawned");
    const spawnOne = seal.spawn;
    let second: Promise<number> | undefined;
    seal = {
      ...seal,
      spawn: (options) => {
        if (!second) second = runWith(2);
        const child = spawnOne(options);
        if (spawned.length === 2) writeFileSync(gate, "");
        return child;
      },
    };
    expect(await runWith(1, { env: { FAKE_CODEX_INIT_GATE: gate } })).toBe(0);
    expect(await second).toBe(0);
    expect(spawned).toHaveLength(2);
    expect(
      ofType("run.started")
        .map((e) => e.payload.routing?.accountName)
        .sort(),
    ).toEqual(["team-a", "team-b"]);
    const afterBoth = readFileSync(file, "utf8");
    expect(afterBoth).not.toMatch(/127\.0\.0\.1|4100/);
    expect(sent().find((m) => "gatedRead" in m)?.gatedRead).toBe(afterBoth);
    // Resume under the original subscription.
    expect(await runWith(1, { resume: "thr_1" })).toBe(0);
    expect(spawned).toHaveLength(3);
    expect(spawned[2]?.args).toEqual(spawned[0]?.args);
    expect(readFileSync(file, "utf8")).toBe(afterBoth);
    expect(
      JSON.stringify([
        spawned.map(({ args, env }) => ({ args, env })),
        events,
        logged,
        afterBoth,
        sent(),
      ]),
    ).not.toContain("fixture-sensitive");
  });

  test("with the tools channel, the run's Codex is given the sky tool's timeout: the longest approval wait plus ten minutes", async () => {
    config.approvalWaitMs = 120_000;
    config.publishWaitMs = 120_000;
    const ran = await runCodexSession(config, {
      post,
      awaitDecision,
      signal: new AbortController().signal,
      warn: () => {},
      codexEnv: { AI_GATEWAY_API_KEY: "gw-key" },
      connector: { GITHUB_CONNECTOR: "connector-secret" },
      seal,
      bin,
      stopGraceMs: 2_000,
      logsDirHost: logsDirHost(),
    });
    expect(ran).toBe(0);
    expect(spawned[0]?.args).toEqual([
      "-c",
      'cli_auth_credentials_store="ephemeral"',
      "-c",
      'model_provider="openai"',
      "-c",
      "mcp_servers={sky={tool_timeout_sec=720}}",
      "-c",
      expect.stringMatching(/^log_dir="[^"]*codex-logs-run_\d"$/),
      "app-server",
    ]);
    const toml = readFileSync(join(root, "codex-home", "config.toml"), "utf8");
    expect(toml).toContain("[mcp_servers.sky]");
    expect(toml).not.toContain("tool_timeout_sec");
  });

  test("only explicit API billing accepts the dedicated key", async () => {
    config.codexAuth = { mode: "api-key" };
    config.codexModel = "gpt-small";
    vi.mocked(fetch).mockResolvedValueOnce(
      Response.json({
        type: "apiKey",
        apiKey: "fixture-sensitive",
      }),
    );
    expect(await run()).toBe(0);
    expect(sent().find((m) => m.method === "account/login/start")?.type).toBe(
      "apiKey",
    );
    expect(ofType("run.started")[0]?.payload.routing).toEqual({
      provider: "openai",
      billingMode: "openai-api-key",
      model: "gpt-small",
    });
    expect(
      JSON.stringify([
        events,
        logged,
        spawned[0]?.args,
        spawned[0]?.env,
        sent(),
      ]),
    ).not.toContain("fixture-sensitive");
  });

  test.each([
    subscription("team-b"),
    { type: "apiKey", apiKey: "fixture-sensitive" },
    { ...subscription("team-a"), refreshToken: "fixture-sensitive" },
  ])("refuses an unexpected login before opening a thread", async (reply) => {
    vi.mocked(fetch).mockResolvedValueOnce(Response.json(reply));
    expect(await run()).toBe(1);
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(sent().some((m) => m.method === "account/login/start")).toBe(false);
    expect(ofType("run.started")).toHaveLength(0);
    expect(JSON.stringify([events, logged])).not.toContain("fixture-sensitive");
  });

  test("a missing direct billing selection never starts Codex", async () => {
    delete config.codexAuth;
    expect(await run()).toBe(1);
    expect(fetch).not.toHaveBeenCalled();
    expect(spawned).toHaveLength(0);
  });

  test.each([
    ["FAKE_STORE", "file"],
    ["FAKE_DESTINATION", "https://example.invalid"],
  ])(
    "rejects unsafe effective settings before requesting sign-in (%s)",
    async (key, value) => {
      config.sessionEnv[key] = value;
      expect(await run()).toBe(1);
      expect(fetch).not.toHaveBeenCalled();
      expect(sent().some((m) => m.method === "account/login/start")).toBe(
        false,
      );
    },
  );

  test("unencrypted transport is refused before login", async () => {
    config.apiBaseUrl = "http://api.test";
    expect(await run()).toBe(1);
    expect(fetch).not.toHaveBeenCalled();
    expect(sent().some((m) => m.method === "account/login/start")).toBe(false);
  });

  test("a denied or revoked subscription cannot fall back to another route", async () => {
    vi.mocked(fetch).mockResolvedValueOnce(
      new Response("fixture-sensitive", { status: 403 }),
    );
    expect(await run()).toBe(1);
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(JSON.stringify([events, logged])).not.toContain("fixture-sensitive");
    expect(ofType("run.started")).toHaveLength(0);
  });

  test.each([
    ["FAKE_MODE", "apiKey"],
    ["FAKE_LOGIN_FAILURE", "true"],
    ["FAKE_PROVIDER", "gateway"],
  ])("stops before inference on %s", async (key, value) => {
    config.sessionEnv[key] = value;
    expect(await run()).toBe(1);
    expect(sent().some((m) => m.method === "turn/start")).toBe(false);
    expect(JSON.stringify([events, logged])).not.toContain("fixture-sensitive");
  });

  test("an explicit subscription model wins over the default on the next page", async () => {
    config.codexModel = "gpt-small";
    expect(await run()).toBe(0);
    expect(ofType("run.started")[0]?.payload.routing).toEqual({
      provider: "openai",
      billingMode: "chatgpt-subscription",
      accountName: "team-a",
      model: "gpt-small",
    });
  });

  test("does not substitute a GPT model for an unavailable override", async () => {
    config.codexModel = "gpt-missing";
    expect(await run()).toBe(1);
    expect(sent().filter((m) => m.method === "model/list")).toHaveLength(2);
    expect(sent().some((m) => m.method === "thread/start")).toBe(false);
  });

  test("a replacement account with the same name starts a new thread", async () => {
    config.sessionId = "thr_1";
    vi.mocked(fetch).mockResolvedValueOnce(
      Response.json(subscription("team-a", false)),
    );
    expect(await run()).toBe(0);
    expect(sent().some((m) => m.method === "thread/resume")).toBe(false);
    expect(sent().some((m) => m.method === "thread/start")).toBe(true);
  });

  test("renews only for the same run and workspace with its previous fingerprint", async () => {
    vi.mocked(fetch)
      .mockResolvedValueOnce(Response.json(subscription("team-a")))
      .mockResolvedValueOnce(
        Response.json({
          ...subscription("team-a"),
          accessToken: "fixture-renewed",
        }),
      );
    expect(await run(undefined, "renew")).toBe(0);
    expect(fetch).toHaveBeenCalledTimes(2);
    const [url, request] = vi.mocked(fetch).mock.calls[1] ?? [];
    expect(String(url)).toBe(
      "https://api.test/internal/runs/run_1/codex-login",
    );
    expect(request?.redirect).toBe("error");
    expect(request?.headers).toMatchObject({
      "x-sky-previous-fingerprint": "a".repeat(64),
    });
    expect(JSON.stringify([events, logged, sent()])).not.toContain(
      "fixture-renewed",
    );
  });

  test("never renews for a different workspace", async () => {
    config.sessionEnv.FAKE_PREVIOUS = "workspace-b";
    expect(await run(undefined, "renew")).toBe(1);
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  test("named plugins are turned on and their hooks run without Codex's trust prompt", async () => {
    config.codexPlugins = ["kru@kru"];
    expect(await run()).toBe(0);
    expect(spawned[0]?.args).toContain('plugins={"kru@kru"={enabled=true}}');
    expect(
      readFileSync(join(root, "codex-home", "config.toml"), "utf8"),
    ).not.toContain("plugins.");
    const start = sent().find((m) => m.method === "thread/start");
    expect(start.params.config).toEqual({ bypass_hook_trust: true });
  });

  test("a hooks.json left in the Codex home is gone when Codex starts; plugins and agents stay", async () => {
    config.codexPlugins = ["kru@kru"];
    const home = join(root, "codex-home");
    mkdirSync(join(home, "plugins", "cache"), { recursive: true });
    mkdirSync(join(home, "agents"), { recursive: true });
    writeFileSync(join(home, "hooks.json"), '{"hooks":{}}');
    writeFileSync(join(home, "plugins", "cache", "kept.txt"), "plugin");
    writeFileSync(join(home, "agents", "role.toml"), "role");
    let hooksAtSpawn: boolean | undefined;
    const sealSpawn = seal.spawn;
    seal = {
      ...seal,
      spawn: (options) => {
        hooksAtSpawn = existsSync(join(home, "hooks.json"));
        return sealSpawn(options);
      },
    };
    expect(await run()).toBe(0);
    expect(spawned).toHaveLength(1);
    expect(hooksAtSpawn).toBe(false);
    expect(
      readFileSync(join(home, "plugins", "cache", "kept.txt"), "utf8"),
    ).toBe("plugin");
    expect(readFileSync(join(home, "agents", "role.toml"), "utf8")).toBe(
      "role",
    );
    expect(existsSync(join(home, "config.toml"))).toBe(true);
  });

  test("a resumed thread keeps its plugins' hooks running", async () => {
    config.codexPlugins = ["kru@kru"];
    config.sessionId = "thr_1";
    expect(await run()).toBe(0);
    const resume = sent().find((m) => m.method === "thread/resume");
    expect(resume.params.config).toEqual({ bypass_hook_trust: true });
  });

  test("a runner that can't be hidden fails the run before anything starts", async () => {
    seal = { ...seal, problem: "the kernel still lets commands read it" };
    expect(await run()).toBe(1);
    expect(ofType("run.failed")[0]?.payload.error).toMatch(
      /^credential_exposed: .*the kernel still lets commands read it.*did not start/,
    );
    expect(spawned).toEqual([]);
    expect(existsSync(join(root, "worktrees"))).toBe(false);
    expect(existsSync(logFile)).toBe(false);
  });

  test("a Codex process the kernel leaves readable stops the run", async () => {
    seal = { ...seal, check: () => "the kernel lets commands read Codex" };
    expect(await run()).toBe(1);
    expect(ofType("run.failed")[0]?.payload.error).toMatch(
      /^credential_exposed: the kernel lets commands read Codex/,
    );
    expect(ofType("run.started")).toEqual([]);
  });

  test("publish and sync check the seal each time they are asked for", async () => {
    vi.stubEnv("GITHUB_CONNECTOR", undefined);
    let checks = 0;
    // sound at Codex's start, readable by the time the agent asks to publish
    seal = { ...seal, check: () => (checks++ === 0 ? undefined : "readable") };
    const connected = (signal: AbortSignal) =>
      runCodexSession(config, {
        post,
        awaitDecision,
        signal,
        warn: () => {},
        codexEnv: { AI_GATEWAY_API_KEY: "gw-key" },
        connector: { GITHUB_CONNECTOR: "connector-secret" },
        seal,
        bin,
        stopGraceMs: 2_000,
        logsDirHost: logsDirHost(),
      });
    config.sessionEnv.FAKE_CODEX_SCENARIO = "publish";
    expect(await connected(new AbortController().signal)).toBe(0);
    const reply = sent().find((m) => m.id === 100)?.result;
    expect(reply.success).toBe(false);
    expect(reply.contentItems[0].text).toMatch(
      /sky publish refused: the runner can't confirm.*readable.*nothing was sent/,
    );
  });
});

describe("resolveCodexExecutable", () => {
  let root: string;
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "runner-codex-bin-"));
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  const install = (pkg: string, triple: string) => {
    const modules = join(root, "node_modules");
    mkdirSync(join(modules, "@openai", "codex", "bin"), { recursive: true });
    writeFileSync(join(modules, "@openai", "codex", "bin", "codex.js"), "");
    const native = join(modules, "@openai", pkg, "vendor", triple, "bin");
    mkdirSync(native, { recursive: true });
    writeFileSync(join(modules, "@openai", pkg, "package.json"), "{}");
    writeFileSync(join(native, "codex"), "");
    mkdirSync(join(modules, ".bin"));
    symlinkSync(
      "../@openai/codex/bin/codex.js",
      join(modules, ".bin", "codex"),
    );
    return { launcher: join(modules, ".bin", "codex"), native };
  };

  test("the npm launcher resolves to the platform package's binary", () => {
    const { launcher, native } = install(
      "codex-linux-x64",
      "x86_64-unknown-linux-musl",
    );
    expect(resolveCodexExecutable(launcher, "x64")).toBe(
      realpathSync(join(native, "codex")),
    );
  });

  test("arm64 picks its own package", () => {
    const { launcher, native } = install(
      "codex-linux-arm64",
      "aarch64-unknown-linux-musl",
    );
    expect(resolveCodexExecutable(launcher, "arm64")).toBe(
      realpathSync(join(native, "codex")),
    );
  });

  test("a launcher with no platform package beside it is an error, not a guess", () => {
    const { launcher } = install(
      "codex-linux-arm64",
      "aarch64-unknown-linux-musl",
    );
    expect(() => resolveCodexExecutable(launcher, "x64")).toThrow();
    expect(() => resolveCodexExecutable(launcher, "ia32")).toThrow(
      /no Linux build for ia32/,
    );
  });

  test("a binary that is not the launcher is used as it is", () => {
    const file = join(root, "codex-native");
    writeFileSync(file, "");
    expect(resolveCodexExecutable(file)).toBe(realpathSync(file));
  });
});

describe("AppServer", () => {
  describe("the slow-call timer", () => {
    const answering = () =>
      spawn(
        process.execPath,
        [
          "-e",
          `require("node:readline").createInterface({ input: process.stdin }).on("line", (l) => console.log(JSON.stringify({ id: JSON.parse(l).id, result: {} })));`,
        ],
        { stdio: ["pipe", "pipe", "pipe"] },
      );

    test("a call answered before slowAfterMs never reports slow, however far the clock moves on", async () => {
      const child = answering();
      const server = new AppServer(child, () => {});
      const onSlow = vi.fn();
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      try {
        await server.request("ping", undefined, {
          slowAfterMs: 20_000,
          onSlow,
        });
        await vi.advanceTimersByTimeAsync(120_000);
        expect(onSlow).not.toHaveBeenCalled();
      } finally {
        vi.useRealTimers();
        child.kill("SIGKILL");
      }
    });

    test("an unanswered call reports slow once", async () => {
      const child = spawn("sleep", ["30"], { stdio: ["pipe", "pipe", "pipe"] });
      const server = new AppServer(child, () => {});
      const onSlow = vi.fn();
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      try {
        // the kill below rejects the call; nobody awaits it
        server
          .request("ping", undefined, { slowAfterMs: 20_000, onSlow })
          .catch(() => {});
        await vi.advanceTimersByTimeAsync(19_999);
        expect(onSlow).not.toHaveBeenCalled();
        await vi.advanceTimersByTimeAsync(1);
        expect(onSlow).toHaveBeenCalledTimes(1);
        await vi.advanceTimersByTimeAsync(120_000);
        expect(onSlow).toHaveBeenCalledTimes(1);
      } finally {
        vi.useRealTimers();
        child.kill("SIGKILL");
      }
    });
  });

  test("a write that fails after Codex died ends the process's wait, not the runner", async () => {
    const child = spawn("sleep", ["30"], { stdio: ["pipe", "pipe", "pipe"] });
    const server = new AppServer(child, () => {});
    try {
      // what Node does with a write to a pipe whose reader is gone
      child.stdin?.emit("error", new Error("write EPIPE"));
      await expect(server.exited).resolves.toMatchObject({
        status: "exited",
        error: expect.stringContaining("EPIPE"),
      });
    } finally {
      child.kill("SIGKILL");
    }
  });
});

describe("a Codex plugin the run turns on but the Codex home doesn't hold", () => {
  let home: string;
  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), "runner-codex-plugins-"));
  });
  afterEach(() => rmSync(home, { recursive: true, force: true }));

  test("an installed plugin, a version directory under plugins/cache/<marketplace>/<plugin>, draws no warning", () => {
    mkdirSync(join(home, ".sky/codex/plugins/cache/kru/kru/0.1.0"), {
      recursive: true,
    });
    expect(missingCodexPluginWarnings(["kru@kru"], { HOME: home })).toEqual([]);
  });

  test("a missing one, or an empty directory, or one under another marketplace, gets a warning each, naming it and the home", () => {
    mkdirSync(join(home, ".sky/codex/plugins/cache/kru/empty"), {
      recursive: true,
    });
    mkdirSync(join(home, ".sky/codex/plugins/cache/other/review/1"), {
      recursive: true,
    });
    expect(
      missingCodexPluginWarnings(["kru@kru", "empty@kru", "review@kru"], {
        HOME: home,
      }),
    ).toEqual([
      "codex plugin kru@kru is not installed in $HOME/.sky/codex; the session runs without it",
      "codex plugin empty@kru is not installed in $HOME/.sky/codex; the session runs without it",
      "codex plugin review@kru is not installed in $HOME/.sky/codex; the session runs without it",
    ]);
  });

  test("SKY_CODEX_HOME moves where it looks, and the warning names that path", () => {
    const codexHome = join(home, "elsewhere");
    mkdirSync(join(codexHome, "plugins/cache/kru/kru/1"), { recursive: true });
    expect(
      missingCodexPluginWarnings(["kru@kru", "x@y"], {
        HOME: home,
        SKY_CODEX_HOME: codexHome,
      }),
    ).toEqual([
      "codex plugin x@y is not installed in $HOME/elsewhere; the session runs without it",
    ]);
    expect(
      missingCodexPluginWarnings(["x@y"], {
        HOME: home,
        SKY_CODEX_HOME: "/srv/codex",
      }),
    ).toEqual([
      "codex plugin x@y is not installed in /srv/codex; the session runs without it",
    ]);
  });
});

type CodexConfigRead = {
  model_provider: string;
  cli_auth_credentials_store: string;
  plugins?: Record<string, unknown>;
  mcp_servers?: Record<string, Record<string, unknown>>;
};

// the installed Codex reads the shared file and applies a run's `-c` options over it
const installedCodex = process.env.SKY_CODEX_BIN ?? CODEX_BIN;
describe.skipIf(!existsSync(installedCodex))("codex -c app-server", () => {
  // the `config` of a `config/read` answered by an app-server started with `overrides`; a failure says
  // what Codex printed rather than leaving the wait to time out
  const readConfig = (home: string, overrides: string[]) =>
    new Promise<CodexConfigRead>((resolve, reject) => {
      const child = spawn(installedCodex, [...overrides, "app-server"], {
        env: { PATH: process.env.PATH, HOME: home, CODEX_HOME: home },
        stdio: ["pipe", "pipe", "pipe"],
      });
      let stderr = "";
      const unread: string[] = [];
      let done = false;
      const settle = (outcome: () => void) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        child.kill();
        outcome();
      };
      const fail = (why: string) =>
        settle(() =>
          reject(
            new Error(
              `${why}\nstderr: ${stderr.slice(-2000)}\nstdout that wasn't JSON: ${unread.join(" | ").slice(-2000)}`,
            ),
          ),
        );
      const timer = setTimeout(
        () => fail("no config/read reply in 30s"),
        30_000,
      );
      child.on("error", (error) =>
        fail(`could not start ${installedCodex}: ${error.message}`),
      );
      child.on("exit", (code, signal) =>
        fail(`codex app-server exited (${code ?? signal}) before it replied`),
      );
      child.stderr.on("data", (chunk) => {
        stderr += chunk;
      });
      let buffered = "";
      child.stdout.on("data", (chunk) => {
        buffered += chunk;
        for (
          let at = buffered.indexOf("\n");
          at >= 0;
          at = buffered.indexOf("\n")
        ) {
          const line = buffered.slice(0, at);
          buffered = buffered.slice(at + 1);
          let message: { id?: number; result?: unknown; error?: unknown };
          try {
            message = JSON.parse(line);
          } catch {
            unread.push(line);
            continue;
          }
          if (message.error)
            fail(
              `request ${message.id} failed: ${JSON.stringify(message.error)}`,
            );
          else if (message.id === 1) {
            child.stdin.write('{"method":"initialized"}\n');
            child.stdin.write(
              '{"id":2,"method":"config/read","params":{"includeLayers":false}}\n',
            );
          } else if (message.id === 2)
            settle(() =>
              resolve((message.result as { config: CodexConfigRead }).config),
            );
        }
      });
      child.stdin.write(
        '{"id":1,"method":"initialize","params":{"clientInfo":{"name":"t","version":"1"},"capabilities":{"experimentalApi":true}}}\n',
      );
    });

  test("the run's overrides are the native provider, plugins, sky tool timeout and disabled servers, over the shared file's tables", async () => {
    const home = mkdtempSync(join(tmpdir(), "runner-codex-cfg-"));
    try {
      const profile = codexMcpTables(
        {
          doop: {
            url: "https://doop.example/mcp",
            headers: { Authorization: "DOOP_KEY" },
          },
          docs: { command: "npx", args: ["-y", "docs-mcp"], env: {} },
        },
        {},
      ).tables;
      writeFileSync(
        join(home, "config.toml"),
        codexConfigToml([
          ...profile,
          skyToolsTable({
            command: process.execPath,
            args: ["/opt/sky/runner.mjs", "codex-tools"],
          }),
        ]),
      );
      const config = await readConfig(
        home,
        codexRunOverrides({
          baseUrl: "http://127.0.0.1:45678/codex/v1",
          plugins: ["kru@kru"],
          toolTimeoutSec: 900,
          disabledServers: ["doop"],
        }),
      );
      expect(config.model_provider).toBe("openai");
      expect(config.cli_auth_credentials_store).toBe("ephemeral");
      expect(config.plugins).toMatchObject({ "kru@kru": { enabled: true } });
      // the one mcp_servers option merges into the file's tables key by key
      expect(config.mcp_servers?.sky).toMatchObject({
        command: process.execPath,
        args: ["/opt/sky/runner.mjs", "codex-tools"],
        tool_timeout_sec: 900,
      });
      expect(config.mcp_servers?.doop).toMatchObject({
        url: "https://doop.example/mcp",
        enabled: false,
      });
      expect(config.mcp_servers?.docs).toMatchObject({ command: "npx" });
      expect(config.mcp_servers?.docs?.enabled).not.toBe(false);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  }, 60_000);
});
