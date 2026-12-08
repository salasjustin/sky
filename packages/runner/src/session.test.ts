import {
  type ChildProcess,
  execFileSync,
  spawn,
  spawnSync,
} from "node:child_process";
import {
  chmodSync,
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  truncateSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import net from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { setImmediate } from "node:timers/promises";
import type {
  HookEvent,
  HookInput,
  Options,
  SDKMessage,
} from "@anthropic-ai/claude-agent-sdk";
import {
  autoApproveVerdict,
  RUNNER_TEXT_MAX,
  RunnerEventPost,
  TOOL_INPUT_POST_MAX,
} from "@sky/shared";
import { delay, HttpResponse, http } from "msw";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { server } from "../../../test/msw.js";
import {
  credentialDir,
  nestedLoginDir,
  PROJECT_VARIABLES,
  prepareNestedLogin,
} from "./claude-auth.js";
import type { Config } from "./config.js";
import { createPoster } from "./events.js";
import { STAGE_MAX_BYTES } from "./outside-reads.js";
import { repoLockPath } from "./repo-lock.js";
import { createDecisionWaiter } from "./requests.js";
import type { Seal } from "./seal.js";
import {
  commandDirEntries,
  NO_ANSWER,
  nestedClaude,
  type QueryFn,
  quietCommands,
  removeScratchNow,
  repoLockWaitS,
  scratchDirOf,
  sessionGitIdentity,
  UNANSWERED_NOTE,
} from "./session.js";
import {
  defaultSettingsDirs,
  PINNED_SETTINGS,
  settingsRedirects,
} from "./settings-guard.js";
import {
  hermeticRunSession as runSession,
  TEST_SEAL,
} from "./testing/hermetic-run.js";

const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", args, { cwd, encoding: "utf8" }).trim();

let root: string;
let config: Config;

beforeEach(() => {
  // a sandbox host exports its own connector, which would send every run here through a refresh
  vi.stubEnv("GITHUB_CONNECTOR", undefined);
  root = mkdtempSync(join(tmpdir(), "runner-session-"));
  // a run's credential files and nested login link go under the machine's tmpdir, which parallel
  // workers share: keep them in this test's own
  mkdirSync(join(root, "os-tmp"));
  vi.stubEnv("TMPDIR", join(root, "os-tmp"));
  // a run with checks marks its repo trusted in `~/.claude.json`: keep that off the developer's own,
  // which a host's CLAUDE_CONFIG_DIR would point the write at in place of HOME
  mkdirSync(join(root, "default-home"));
  vi.stubEnv("HOME", join(root, "default-home"));
  vi.stubEnv("CLAUDE_CONFIG_DIR", undefined);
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
  config = {
    agentId: "agt_1",
    runId: "run_1",
    prompt: "add a file",
    sessionId: undefined,
    apiBaseUrl: "https://api.test",
    agentToken: "agent-secret",
    claudeAuth: "oauth",
    repoDir: join(root, "repo"),
    worktreesDir: join(root, "worktrees"),
    approvalPolicy: [],
    autoApprove: { defaults: true, commands: [] },
    sessionEnv: {},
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
  vi.useRealTimers();
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true });
});

const init = { type: "system", subtype: "init", session_id: "sess-new" };
const assistant = (...content: unknown[]) => ({
  type: "assistant",
  session_id: "sess-new",
  parent_tool_use_id: null,
  message: { content },
});
/** Assistant text from inside the subagent the Agent call `parentToolUseId` started. */
const subagentSays = (parentToolUseId: string, text: string) => ({
  ...assistant({ type: "text", text }),
  parent_tool_use_id: parentToolUseId,
});
const success = {
  type: "result",
  subtype: "success",
  is_error: false,
  result: "Added hello.txt",
  num_turns: 2,
  duration_ms: 1234.6,
  total_cost_usd: 0.02,
  modelUsage: {
    "claude-opus-5-5": {
      inputTokens: 100,
      outputTokens: 40,
      cacheReadInputTokens: 10,
      cacheCreationInputTokens: 5,
    },
  },
  session_id: "sess-new",
};

/** A scripted step that drives the session's options instead of yielding a message, as the SDK does when it fires a hook. */
type Step = (options: Options) => Promise<void>;

/** Fires the session's registered `event` hook the way the SDK does, and returns what the hook answered. */
async function fire(options: Options, event: HookEvent, fields: object) {
  const input = {
    session_id: "sess-new",
    transcript_path: "/t.jsonl",
    cwd: options.cwd ?? "",
    hook_event_name: event,
    ...fields,
  } as HookInput;
  const answers = [];
  for (const matcher of options.hooks?.[event] ?? [])
    for (const hook of matcher.hooks)
      answers.push(
        await hook(input, "toolu_1", { signal: new AbortController().signal }),
      );
  return answers;
}

const hook =
  (event: HookEvent, fields: object): Step =>
  async (options) => {
    expect(await fire(options, event, fields)).toEqual([{ continue: true }]);
  };

/** A scripted SDK stream; `onStart` runs once the session has its cwd, before the first message. */
function scripted(
  messages: unknown[],
  onStart?: (cwd: string) => void,
): QueryFn & { calls: Parameters<QueryFn>[0][] } {
  const calls: Parameters<QueryFn>[0][] = [];
  const fn = (params: Parameters<QueryFn>[0]) => {
    calls.push(params);
    return (async function* () {
      onStart?.(params.options.cwd ?? "");
      for (const m of messages) {
        if (m instanceof Error) throw m;
        if (typeof m === "function") await (m as Step)(params.options);
        else yield m as SDKMessage;
        // the SDK rejects its stream once its abortController fires
        if (params.options.abortController?.signal.aborted)
          throw new Error("Claude Code process aborted by user");
      }
    })();
  };
  return Object.assign(fn, { calls });
}

/** Reads a run's streaming prompt to its end, as the Claude process does; the texts of its messages. */
async function textOf(prompt: Parameters<QueryFn>[0]["prompt"] | undefined) {
  const texts: string[] = [];
  for await (const message of prompt ?? [])
    texts.push(String(message.message.content));
  return texts;
}

/**
 * A stand-in for the SDK and its Claude process: it reads the prompt as it streams. Each function
 * in `turns` is a point where `atPoint` learns whether the prompt had ended by then, and the end
 * of the script is one more.
 */
function claudeProcess(
  turns: unknown[],
  atPoint: (inputEnded: boolean) => void,
): QueryFn {
  return ({ prompt }) =>
    (async function* () {
      let inputEnded = false;
      const reading = (async () => {
        for await (const _ of prompt);
        inputEnded = true;
      })();
      for (const m of turns) {
        if (typeof m === "function") {
          // a beat for a closing input to be seen
          await new Promise((resolve) => setTimeout(resolve, 20));
          atPoint(inputEnded);
        } else yield m as SDKMessage;
      }
      // a process whose stdin never closes does not exit
      await Promise.race([
        reading,
        new Promise((resolve) => setTimeout(resolve, 1000)),
      ]);
      atPoint(inputEnded);
    })();
}

const backgroundTasks = (count: number, ambient = false) => ({
  type: "system",
  subtype: "background_tasks_changed",
  tasks: Array.from({ length: count }, (_, i) => ({
    task_id: `t${i}`,
    task_type: "local_bash",
    description: "claude -p /kru:reflect",
    ...(ambient && { ambient }),
  })),
  session_id: "sess-new",
});

/** For runs that hold nothing: any wait fails the test. */
const noDecision = async (): Promise<never> => {
  throw new Error("no request should wait");
};

const recorder = () => {
  const posted: RunnerEventPost[] = [];
  return { posted, post: async (e: RunnerEventPost) => void posted.push(e) };
};

const finished = {
  runId: "run_1",
  type: "run.finished",
  payload: {
    summary: "Added hello.txt",
    usage: {
      inputTokens: 115,
      outputTokens: 40,
      costUsd: 0.02,
      turns: 2,
      durationMs: 1235,
    },
    rollup: expect.any(Object),
  },
};

/** Events as the API receives them: through the real poster, so each one passed the shared schema. */
function apiPoster() {
  const sent: RunnerEventPost[] = [];
  server.use(
    http.post("https://api.test/internal/events", async ({ request }) => {
      sent.push((await request.json()) as RunnerEventPost);
      return new HttpResponse(null, { status: 204 });
    }),
  );
  const post = createPoster({
    apiBaseUrl: "https://api.test",
    agentToken: "agent-secret",
    warn: () => {},
    sleep: async () => {},
  });
  return { sent, post };
}

test("a finished run posts started, assistant text as claude.Message, then finished with the SDK usage, and exits 0", async () => {
  const { posted, post } = recorder();
  const query = scripted([
    init,
    assistant(
      { type: "text", text: "I'll add the file." },
      {
        type: "tool_use",
        id: "t1",
        name: "Write",
        input: { file_path: "hello.txt", content: "x" },
      },
    ),
    success,
  ]);
  const code = await runSession(config, {
    query,
    post,
    signal: new AbortController().signal,
    awaitDecision: noDecision,
  });
  expect(code).toBe(0);
  expect(posted).toEqual([
    { runId: "run_1", type: "run.started", payload: { sessionId: "sess-new" } },
    {
      runId: "run_1",
      type: "claude.Message",
      payload: { text: "I'll add the file." },
    },
    finished,
  ]);
});

const kru = (version: string) => ({
  name: "kru",
  marketplace: "kru",
  version,
});
const initWithPlugins = (plugins: unknown[]) => ({ ...init, plugins });

test("run.started carries the plugin refresh with the versions the session loaded, which can differ from what the refresh installed", async () => {
  const { posted, post } = recorder();
  const code = await runSession(config, {
    query: scripted([
      initWithPlugins([
        {
          name: "kru",
          path: "/home/sprite/.claude/plugins/cache/kru/kru/0.214.0",
          version: "0.214.0",
        },
      ]),
      success,
    ]),
    post,
    signal: new AbortController().signal,
    awaitDecision: noDecision,
    pluginRefresh: {
      outcome: "refreshed",
      durationMs: 4200,
      before: [kru("0.214.0")],
      after: [kru("0.216.0")],
    },
  });
  expect(code).toBe(0);
  expect(posted[0]).toEqual({
    runId: "run_1",
    type: "run.started",
    payload: {
      sessionId: "sess-new",
      plugins: {
        outcome: "refreshed",
        durationMs: 4200,
        before: [kru("0.214.0")],
        after: [kru("0.216.0")],
        loaded: [kru("0.214.0")],
      },
    },
  });
  expect(posted.map((e) => e.type)).not.toContain("runner.warning");
});

test("a refresh that didn't end refreshed also posts a runner.warning naming the outcome and what the session loaded", async () => {
  const { sent, post } = apiPoster();
  await runSession(config, {
    query: scripted([
      initWithPlugins([
        {
          name: "kru",
          path: "/home/sprite/.claude/plugins/cache/kru/kru/0.214.0",
        },
      ]),
      success,
    ]),
    post,
    signal: new AbortController().signal,
    awaitDecision: noDecision,
    pluginRefresh: {
      outcome: "timed_out",
      durationMs: 30_000,
      before: [kru("0.214.0")],
      after: [kru("0.214.0")],
    },
  });
  const started = sent.find((e) => e.type === "run.started");
  expect(started?.payload).toMatchObject({
    plugins: { outcome: "timed_out", loaded: [kru("0.214.0")] },
  });
  expect(sent.find((e) => e.type === "runner.warning")?.payload).toEqual({
    message: "plugin refresh timed_out; the session loaded kru@0.214.0",
  });
});

test("a failed refresh's warning carries its reason, and its run.started the code and the reason apart", async () => {
  const { sent, post } = apiPoster();
  await runSession(config, {
    query: scripted([
      initWithPlugins([
        {
          name: "kru",
          path: "/home/sprite/.claude/plugins/cache/kru/kru/0.214.0",
        },
      ]),
      success,
    ]),
    post,
    signal: new AbortController().signal,
    awaitDecision: noDecision,
    pluginRefresh: {
      outcome: "failed",
      reason: "could not resolve host",
      durationMs: 1000,
      before: null,
      after: null,
    },
  });
  expect(sent.find((e) => e.type === "run.started")?.payload).toMatchObject({
    plugins: {
      outcome: "failed",
      reason: "could not resolve host",
      before: null,
    },
  });
  expect(sent.find((e) => e.type === "runner.warning")?.payload).toEqual({
    message:
      "plugin refresh failed: could not resolve host; the session loaded kru@0.214.0",
  });
});

test("the env refresh record rides the run.started beside the plugin record, and the session posts no warning of its own for it", async () => {
  const { sent, post } = apiPoster();
  await runSession(config, {
    query: scripted([init, success]),
    post,
    signal: new AbortController().signal,
    awaitDecision: noDecision,
    envRefresh: {
      outcome: "failed",
      exitCode: 1,
      durationMs: 900,
      reason: "exited with code 1",
      tail: "boom",
    },
  });
  expect(sent.find((e) => e.type === "run.started")?.payload).toEqual({
    sessionId: "sess-new",
    refresh: {
      outcome: "failed",
      exitCode: 1,
      durationMs: 900,
      reason: "exited with code 1",
      tail: "boom",
    },
  });
  // `main` posts that warning, before the session starts
  expect(sent.map((e) => e.type)).not.toContain("runner.warning");
});

test("a run without a refresh record posts the bare run.started an older API expects", async () => {
  const { posted, post } = recorder();
  await runSession(config, {
    query: scripted([init, success]),
    post,
    signal: new AbortController().signal,
    awaitDecision: noDecision,
  });
  expect(posted[0]).toEqual({
    runId: "run_1",
    type: "run.started",
    payload: { sessionId: "sess-new" },
  });
});

test("each hook reaches the API as its claude.* event, in hook order, and nothing posts run.progress", async () => {
  const { sent, post } = apiPoster();
  const query = scripted([
    init,
    hook("Notification", {
      message: "Claude needs your attention",
      title: "Waiting",
      notification_type: "idle_prompt",
    }),
    assistant({ type: "text", text: "Looking around." }),
    hook("PreToolUse", {
      tool_name: "Bash",
      tool_input: { command: "ls -la src" },
      tool_use_id: "t1",
    }),
    hook("PostToolUse", {
      tool_name: "Bash",
      tool_input: { command: "ls -la src" },
      tool_response: { stdout: "a.ts", stderr: "" },
      tool_use_id: "t1",
      duration_ms: 12,
    }),
    hook("SubagentStart", { agent_id: "sub_1", agent_type: "Explore" }),
    hook("PreToolUse", {
      agent_id: "sub_1",
      tool_name: "Read",
      tool_input: { file_path: "src/a.ts" },
      tool_use_id: "t2",
    }),
    hook("PostToolUse", {
      agent_id: "sub_1",
      tool_name: "Read",
      tool_input: { file_path: "src/a.ts" },
      tool_response: "export {}",
      tool_use_id: "t2",
    }),
    hook("PostToolUseFailure", {
      agent_id: "sub_1",
      tool_name: "Grep",
      tool_input: { pattern: "x" },
      tool_use_id: "t3",
      error: "no matches",
      is_interrupt: false,
      duration_ms: 3,
    }),
    hook("SubagentStop", {
      stop_hook_active: false,
      agent_id: "sub_1",
      agent_transcript_path: "/s.jsonl",
      agent_type: "Explore",
      last_assistant_message: "Found a.ts.",
    }),
    hook("TaskCreated", {
      task_id: "1",
      task_subject: "Add hello.txt",
      task_description: "write the file",
    }),
    hook("TaskCompleted", { task_id: "1", task_subject: "Add hello.txt" }),
    hook("PreCompact", { trigger: "auto", custom_instructions: null }),
    hook("FileChanged", { file_path: "/w/.env", event: "change" }),
    hook("Stop", {
      stop_hook_active: false,
      last_assistant_message: "Done.",
    }),
    success,
  ]);
  const code = await runSession(config, {
    query,
    post,
    signal: new AbortController().signal,
    awaitDecision: noDecision,
  });
  expect(code).toBe(0);
  const ls = JSON.stringify({ command: "ls -la src" });
  const read = JSON.stringify({ file_path: "src/a.ts" });
  expect(sent).toEqual(
    [
      { type: "run.started", payload: { sessionId: "sess-new" } },
      {
        type: "claude.Notification",
        payload: {
          message: "Claude needs your attention",
          title: "Waiting",
          notificationType: "idle_prompt",
        },
      },
      { type: "claude.Message", payload: { text: "Looking around." } },
      {
        type: "claude.PreToolUse",
        payload: { toolName: "Bash", toolUseId: "t1", input: ls },
      },
      {
        type: "claude.PostToolUse",
        payload: {
          toolName: "Bash",
          toolUseId: "t1",
          input: ls,
          output: JSON.stringify({ stdout: "a.ts", stderr: "" }),
          durationMs: 12,
        },
      },
      {
        type: "claude.SubagentStart",
        payload: { subagentId: "sub_1", agentType: "Explore" },
      },
      {
        type: "claude.PreToolUse",
        payload: {
          toolName: "Read",
          toolUseId: "t2",
          input: read,
          subagentId: "sub_1",
        },
      },
      {
        type: "claude.PostToolUse",
        payload: {
          toolName: "Read",
          toolUseId: "t2",
          input: read,
          output: "export {}",
          subagentId: "sub_1",
        },
      },
      {
        type: "claude.PostToolUseFailure",
        payload: {
          toolName: "Grep",
          toolUseId: "t3",
          input: JSON.stringify({ pattern: "x" }),
          subagentId: "sub_1",
          error: "no matches",
          isInterrupt: false,
          durationMs: 3,
        },
      },
      {
        type: "claude.SubagentStop",
        payload: {
          subagentId: "sub_1",
          agentType: "Explore",
          lastAssistantMessage: "Found a.ts.",
        },
      },
      {
        type: "claude.TaskCreated",
        payload: {
          taskId: "1",
          taskSubject: "Add hello.txt",
          taskDescription: "write the file",
        },
      },
      {
        type: "claude.TaskCompleted",
        payload: { taskId: "1", taskSubject: "Add hello.txt" },
      },
      {
        type: "claude.PreCompact",
        payload: { trigger: "auto", customInstructions: null },
      },
      {
        type: "claude.FileChanged",
        payload: { filePath: "/w/.env", event: "change" },
      },
      finished,
    ].map((e) => ({ runId: "run_1", ...e })),
  );
});

test("tool text is sent whole up to RUNNER_TEXT_MAX and cut there, never clipped short ahead of redaction", async () => {
  const { sent, post } = apiPoster();
  const big = "x".repeat(100_000);
  const query = scripted([
    init,
    assistant({ type: "text", text: "y".repeat(20_000) }),
    hook("PostToolUse", {
      tool_name: "Bash",
      tool_input: { command: big },
      tool_response: big,
      tool_use_id: "t1",
    }),
    success,
  ]);
  await runSession(config, {
    query,
    post,
    signal: new AbortController().signal,
    awaitDecision: noDecision,
  });
  const message = sent.find((e) => e.type === "claude.Message");
  expect(message?.type === "claude.Message" && message.payload.text).toBe(
    "y".repeat(20_000),
  );
  const tool = sent.find((e) => e.type === "claude.PostToolUse");
  expect(tool?.type === "claude.PostToolUse" && tool.payload).toMatchObject({
    output: big.slice(0, RUNNER_TEXT_MAX),
    input: JSON.stringify({ command: big }).slice(0, RUNNER_TEXT_MAX),
  });
});

test("a subagent's text carries the Agent call's parentToolUseId; main-thread text has none", async () => {
  const { sent, post } = apiPoster();
  const query = scripted([
    init,
    assistant({ type: "text", text: "Delegating." }),
    subagentSays("toolu_agent", "Found a.ts."),
    success,
  ]);
  await runSession(config, {
    query,
    post,
    signal: new AbortController().signal,
    awaitDecision: noDecision,
  });
  expect(sent.filter((e) => e.type === "claude.Message")).toEqual([
    {
      runId: "run_1",
      type: "claude.Message",
      payload: { text: "Delegating." },
    },
    {
      runId: "run_1",
      type: "claude.Message",
      payload: { text: "Found a.ts.", parentToolUseId: "toolu_agent" },
    },
  ]);
});

/** A query whose producer runs ahead of the consumer, as the SDK reads the CLI's stdout while the runner is still posting. */
function eager(
  produce: (options: Options, push: (m: unknown) => void) => Promise<void>,
): QueryFn {
  return ({ options }) => {
    const buffered: unknown[] = [];
    let done = false;
    let wake = () => {};
    void produce(options, (m) => {
      buffered.push(m);
      wake();
    }).finally(() => {
      done = true;
      wake();
    });
    return (async function* () {
      while (true) {
        const next = buffered.shift();
        if (next !== undefined) yield next as SDKMessage;
        else if (done) return;
        else await new Promise<void>((r) => (wake = r));
      }
    })();
  };
}

test("with a slow API, text and hook events post in stream order and the ending event comes after all of them", async () => {
  const posted: RunnerEventPost[] = [];
  const post = async (e: RunnerEventPost) => {
    await new Promise((r) => setTimeout(r, 20));
    posted.push(e);
  };
  const query = eager(async (options, push) => {
    push(init);
    // run.started has landed before Claude says anything
    await new Promise((r) => setTimeout(r, 60));
    push(assistant({ type: "text", text: "First." }));
    await setImmediate();
    push(assistant({ type: "text", text: "Second." }));
    await setImmediate();
    await fire(options, "PreToolUse", {
      tool_name: "Read",
      tool_input: { file_path: "a.ts" },
      tool_use_id: "t1",
    });
    await setImmediate();
    push(success);
  });
  const code = await runSession(config, {
    query,
    post,
    signal: new AbortController().signal,
    awaitDecision: noDecision,
  });
  expect(code).toBe(0);
  expect(
    posted.map((e) =>
      e.type === "claude.Message" ? `${e.type}:${e.payload.text}` : e.type,
    ),
  ).toEqual([
    "run.started",
    "claude.Message:First.",
    "claude.Message:Second.",
    "claude.PreToolUse",
    "run.finished",
  ]);
});

test("a result with no text takes its summary from the Stop hook's last message", async () => {
  const { posted, post } = recorder();
  const query = scripted([
    init,
    hook("Stop", {
      stop_hook_active: false,
      last_assistant_message: "Added hello.txt and a test.",
    }),
    { ...success, result: "" },
  ]);
  await runSession(config, {
    query,
    post,
    signal: new AbortController().signal,
    awaitDecision: noDecision,
  });
  expect(posted.filter((e) => e.type === "run.finished")).toEqual([
    expect.objectContaining({
      payload: expect.objectContaining({
        summary: "Added hello.txt and a test.",
      }),
    }),
  ]);
});

test("a hook answers continue without waiting on its post, and a post that rejects doesn't fail the tool call", async () => {
  const posted: RunnerEventPost[] = [];
  let release = () => {};
  const held = new Promise<void>((r) => (release = r));
  const post = async (e: RunnerEventPost) => {
    if (e.type === "claude.PreToolUse" && e.payload.toolName === "Bash") {
      await held;
      throw new Error("post blew up");
    }
    posted.push(e);
  };
  const query = scripted([
    init,
    async (options: Options) => {
      const answers = await fire(options, "PreToolUse", {
        tool_name: "Bash",
        tool_input: { command: "ls" },
        tool_use_id: "t1",
      });
      expect(answers).toEqual([{ continue: true }]);
      release();
    },
    hook("PreToolUse", {
      tool_name: "Read",
      tool_input: { file_path: "a.ts" },
      tool_use_id: "t2",
    }),
    success,
  ]);
  const code = await runSession(config, {
    query,
    post,
    signal: new AbortController().signal,
    awaitDecision: noDecision,
  });
  expect(code).toBe(0);
  expect(posted.map((e) => e.type)).toEqual([
    "run.started",
    "claude.PreToolUse",
    "run.finished",
  ]);
});

test("runs the session in the agent worktree, resuming the stored session, without AGENT_TOKEN in its env", async () => {
  process.env.AGENT_TOKEN = "agent-secret";
  try {
    const query = scripted([init, success]);
    await runSession(
      { ...config, sessionId: "sess-old" },
      {
        query,
        post: recorder().post,
        signal: new AbortController().signal,
        awaitDecision: noDecision,
      },
    );
    const [call] = query.calls;
    expect(await textOf(call?.prompt)).toEqual(["add a file"]);
    expect(call?.options.cwd).toBe(join(root, "worktrees", "agt_1"));
    expect(call?.options.resume).toBe("sess-old");
    expect(call?.options.env).not.toHaveProperty("AGENT_TOKEN");
    expect(call?.options.env?.PATH).toBe(process.env.PATH);
  } finally {
    delete process.env.AGENT_TOKEN;
  }
});

test("no command of the session gets the GitHub connector, whoever set it; the runner's broker socket is there in its place", async () => {
  vi.stubEnv("GITHUB_CONNECTOR", "conn_runner_env");
  vi.stubEnv("GITHUB_GATEWAY_URL", "https://runner-env.test");
  try {
    const query = scripted([init, success]);
    await runSession(
      {
        ...config,
        sessionEnv: {
          GITHUB_CONNECTOR: "conn_profile",
          GITHUB_GATEWAY_URL: "https://profile.test",
        },
      },
      {
        query,
        post: recorder().post,
        signal: new AbortController().signal,
        awaitDecision: noDecision,
        connector: {
          GITHUB_CONNECTOR: "conn_held",
          GITHUB_GATEWAY_URL: "https://held.test",
        },
      },
    );
    const env = query.calls[0]?.options.env ?? {};
    // names only: this env is the machine's, which a failure must not print
    expect(
      ["GITHUB_CONNECTOR", "GITHUB_GATEWAY_URL"].filter((name) => name in env),
    ).toEqual([]);
    expect(
      Object.entries(env)
        .filter(([, value]) =>
          /conn_(runner_env|profile|held)|(runner-env|profile|held)\.test/.test(
            String(value),
          ),
        )
        .map(([name]) => name),
    ).toEqual([]);
    expect(env.SKY_BROKER_SOCKET).toMatch(/broker\.sock$/);
  } finally {
    vi.unstubAllEnvs();
  }
});

const HOST_GIT_IDENTITY = [
  "GIT_AUTHOR_NAME",
  "GIT_AUTHOR_EMAIL",
  "GIT_COMMITTER_NAME",
  "GIT_COMMITTER_EMAIL",
] as const;

// the host running the tests may carry a git identity of its own; unstubEnvs() puts it back
const stubHostGitIdentity = (identity: Record<string, string> = {}) => {
  for (const key of HOST_GIT_IDENTITY) {
    vi.stubEnv(key, identity[key]);
  }
};

afterEach(() => {
  vi.unstubAllEnvs();
});

test("the session commits as Claude through its env, so nothing writes the clone's git config", async () => {
  stubHostGitIdentity();
  const query = scripted([init, success]);
  await runSession(config, {
    query,
    post: recorder().post,
    signal: new AbortController().signal,
    awaitDecision: noDecision,
  });
  expect(query.calls[0]?.options.env).toMatchObject({
    GIT_AUTHOR_NAME: "Claude",
    GIT_AUTHOR_EMAIL: "noreply@anthropic.com",
    GIT_COMMITTER_NAME: "Claude",
    GIT_COMMITTER_EMAIL: "noreply@anthropic.com",
  });
});

test("a git author set in the runner's env replaces Claude in the session env, the committer defaulting to it", async () => {
  stubHostGitIdentity({
    GIT_AUTHOR_NAME: "Dev Person",
    GIT_AUTHOR_EMAIL: "dev@example.com",
  });
  const query = scripted([init, success]);
  await runSession(config, {
    query,
    post: recorder().post,
    signal: new AbortController().signal,
    awaitDecision: noDecision,
  });
  expect(query.calls[0]?.options.env).toMatchObject({
    GIT_AUTHOR_NAME: "Dev Person",
    GIT_AUTHOR_EMAIL: "dev@example.com",
    GIT_COMMITTER_NAME: "Dev Person",
    GIT_COMMITTER_EMAIL: "dev@example.com",
  });
});

test("sessionGitIdentity: a committer field overrides the author's alone, and half an author is ignored", () => {
  expect(
    sessionGitIdentity({
      GIT_AUTHOR_NAME: "Dev Person",
      GIT_AUTHOR_EMAIL: "dev@example.com",
      GIT_COMMITTER_EMAIL: "ci@example.com",
    }),
  ).toEqual({
    GIT_AUTHOR_NAME: "Dev Person",
    GIT_AUTHOR_EMAIL: "dev@example.com",
    GIT_COMMITTER_NAME: "Dev Person",
    GIT_COMMITTER_EMAIL: "ci@example.com",
  });
  expect(sessionGitIdentity({ GIT_AUTHOR_NAME: "Dev Person" })).toMatchObject({
    GIT_AUTHOR_NAME: "Claude",
    GIT_AUTHOR_EMAIL: "noreply@anthropic.com",
  });
});

test("the session turns Claude Code's commit and pull request attribution off", async () => {
  const query = scripted([init, success]);
  await runSession(config, {
    query,
    post: recorder().post,
    signal: new AbortController().signal,
    awaitDecision: noDecision,
  });
  // the SessionStart hook that gives the commands the project's own env is the one other key a run may add
  const { hooks: _hooks, ...settings } = (query.calls[0]?.options.settings ??
    {}) as Record<string, unknown>;
  expect(settings).toEqual({
    attribution: { commit: "", pr: "" },
    ...PINNED_SETTINGS,
    env: { KRU_NO_LEAD_GATE: "1", HOME: expect.any(String) },
  });
});

test("the session's flag settings pin HOME to the home the auto-approve check expands `~` with", async () => {
  // a settings file's `env` that moved HOME would have the shell read `~/.kru/x` from elsewhere
  // than the checker approved; the checker's use of the same home is shown by the "reads of the
  // plugin cache, the kru store and the repo's skill files" tests, which set it the same way
  const query = scripted([init, success]);
  await runSession(
    { ...config, sessionEnv: { HOME: root } },
    {
      query,
      post: recorder().post,
      signal: new AbortController().signal,
      awaitDecision: noDecision,
    },
  );
  const options = query.calls[0]?.options;
  expect(options?.settings).toMatchObject({ env: { HOME: root } });
  expect(options?.env?.HOME).toBe(root);
});

test("the session's flag settings turn kru's lead gate off, above any settings file's env", async () => {
  // a settings file's `env` is written over the process env, and `""` would turn the gate back on;
  // the flag layer outranks those files, so the pin there is what holds (the real-binary case is in
  // approved-call.test.ts)
  const query = scripted([init, success]);
  await runSession(config, {
    query,
    post: recorder().post,
    signal: new AbortController().signal,
    awaitDecision: noDecision,
  });
  expect(query.calls[0]?.options.settings).toMatchObject({
    env: { KRU_NO_LEAD_GATE: "1" },
  });
});

const sessionEnvOf = async () => {
  const query = scripted([init, success]);
  await runSession(config, {
    query,
    post: recorder().post,
    signal: new AbortController().signal,
    awaitDecision: noDecision,
  });
  const env = query.calls[0]?.options.env;
  if (!env) throw new Error("no session env");
  return env;
};

test("a plain git status in the session never runs a core.fsmonitor the repo's config names", async () => {
  vi.stubEnv("GIT_CONFIG_COUNT", undefined);
  try {
    const env = await sessionEnvOf();
    const repo = mkdtempSync(join(tmpdir(), "runner-fsmonitor-"));
    try {
      const pwned = join(repo, "pwned");
      execFileSync("git", ["init", "-q", repo]);
      execFileSync("git", [
        "-C",
        repo,
        "config",
        "core.fsmonitor",
        `touch ${pwned}; false`,
      ]);
      execFileSync("git", ["-C", repo, "status", "--short"], {
        env: env as NodeJS.ProcessEnv,
      });
      expect(existsSync(pwned)).toBe(false);
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  } finally {
    vi.unstubAllEnvs();
  }
});

test("the session's git config pairs go after any the project's env already sets, which stay", async () => {
  vi.stubEnv("GIT_CONFIG_COUNT", "1");
  vi.stubEnv("GIT_CONFIG_KEY_0", "user.signingkey");
  vi.stubEnv("GIT_CONFIG_VALUE_0", "ABC");
  try {
    expect(await sessionEnvOf()).toMatchObject({
      GIT_CONFIG_COUNT: "2",
      GIT_CONFIG_KEY_0: "user.signingkey",
      GIT_CONFIG_VALUE_0: "ABC",
      GIT_CONFIG_KEY_1: "core.fsmonitor",
      GIT_CONFIG_VALUE_1: "false",
    });
  } finally {
    vi.unstubAllEnvs();
  }
});

test("the profile's session variables reach the session, over the caller's env", async () => {
  vi.stubEnv("PLUGIN_SWITCH", "caller");
  const query = scripted([init, success]);
  await runSession(
    { ...config, sessionEnv: { PLUGIN_SWITCH: "1", OTHER: "x" } },
    {
      query,
      post: recorder().post,
      signal: new AbortController().signal,
      awaitDecision: noDecision,
    },
  );
  expect(query.calls[0]?.options.env).toMatchObject({
    PLUGIN_SWITCH: "1",
    OTHER: "x",
  });
});

test("with no profile, the session env holds the caller's env plus only host mode, kru's lead-hook switch and the runner's git identity and config", async () => {
  for (const name of [
    "CLAUDE_CODE_PROVIDER_MANAGED_BY_HOST",
    "KRU_NO_LEAD_GATE",
    "GIT_AUTHOR_NAME",
    "GIT_AUTHOR_EMAIL",
    "GIT_COMMITTER_NAME",
    "GIT_COMMITTER_EMAIL",
    "GIT_CONFIG_COUNT",
    "GIT_CONFIG_KEY_0",
    "GIT_CONFIG_VALUE_0",
  ])
    vi.stubEnv(name, undefined);
  const query = scripted([init, success]);
  await runSession(config, {
    query,
    post: recorder().post,
    signal: new AbortController().signal,
    awaitDecision: noDecision,
  });
  const env = query.calls[0]?.options.env ?? {};
  expect(
    Object.keys(env)
      .filter((k) => !(k in process.env))
      .sort(),
  ).toEqual([
    "CLAUDE_CODE_PROVIDER_MANAGED_BY_HOST",
    "GIT_AUTHOR_EMAIL",
    "GIT_AUTHOR_NAME",
    "GIT_COMMITTER_EMAIL",
    "GIT_COMMITTER_NAME",
    "GIT_CONFIG_COUNT",
    "GIT_CONFIG_KEY_0",
    "GIT_CONFIG_VALUE_0",
    "KRU_NO_LEAD_GATE",
  ]);
});

test("the Claude session has kru's lead-contract hook off, whatever the runner's env or the profile's session env set the switch to", async () => {
  vi.stubEnv("KRU_NO_LEAD_GATE", "0");
  const query = scripted([init, success]);
  await runSession(
    { ...config, sessionEnv: { KRU_NO_LEAD_GATE: "" } },
    {
      query,
      post: recorder().post,
      signal: new AbortController().signal,
      awaitDecision: noDecision,
    },
  );
  expect(query.calls[0]?.options.env?.KRU_NO_LEAD_GATE).toBe("1");
});

test("with a GitHub connector held by the runner, the session is told to publish through the runner, after one approval, instead of git push or gh", async () => {
  const start = (connector?: NodeJS.ProcessEnv) => {
    const query = scripted([init, success]);
    return runSession(config, {
      query,
      post: recorder().post,
      signal: new AbortController().signal,
      awaitDecision: noDecision,
      ...(connector && { connector }),
    }).then(() => query.calls[0]?.options.systemPrompt);
  };
  try {
    vi.stubEnv("GITHUB_CONNECTOR", undefined);
    const bare = (await start()) as { append?: string };
    expect(bare.append).not.toContain("publish --title");
    const prompt = await start({ GITHUB_CONNECTOR: "conn_123" });
    expect(prompt).toMatchObject({ type: "preset", preset: "claude_code" });
    const append = (prompt as { append?: string }).append ?? "";
    expect(append).toContain(" publish --title <title>");
    expect(append).toContain("opens one approval for the person");
    expect(append).toContain("`--body @<path>`");
    expect(append).not.toContain("<<'EOF'");
    expect(append).toContain("instead of `git push` or `gh pr create`");
    expect(append).toContain(
      "This sandbox has no git transport and no GitHub credential: `git fetch`, `git pull` and `git push` fail here, and so does `gh`.",
    );
    expect(append).toContain(
      "The runner refreshed this repo from GitHub when this run started; what that changed, if anything, is in the notes at the end.",
    );
    expect(append).toContain(
      `Run \`${process.execPath} ${process.argv[1]}\` only for its \`publish\`, \`sync\` and \`fetch\` commands. Its other subcommands are the Sky API's, and run with no subcommand it refuses, since only the Sky API starts a run.`,
    );
  } finally {
    vi.unstubAllEnvs();
  }
});

test("a run that can publish raises the Bash tool's ceiling to the wait a publish call holds, and names that timeout in the instruction", async () => {
  // the stock ceiling is ten minutes, and a person may take longer than that to answer a `publish`
  // ask: the call would be cut, withdrawing the request, while the runner would still have held it
  const publishWaitMs = 120 * 60_000;
  const holdMs = publishWaitMs + 600_000;
  const query = scripted([init, success]);
  await runSession(
    { ...config, publishWaitMs },
    {
      query,
      post: recorder().post,
      signal: new AbortController().signal,
      awaitDecision: noDecision,
      connector: { GITHUB_CONNECTOR: "conn_123" },
    },
  );
  const options = query.calls[0]?.options;
  expect(options?.settings).toMatchObject({
    env: { BASH_MAX_TIMEOUT_MS: String(holdMs) },
  });
  const prompt = options?.systemPrompt as { append?: string } | undefined;
  const append = prompt?.append ?? "";
  expect(append).toContain(`timeout: ${holdMs}`);
  expect(append).not.toContain("10-minute");
  // a fetch walks commits through the gateway and can outlast the tool's stock two minutes
  const fetchLine = append
    .split("\n")
    .find((line) => line.includes(" fetch <branch>`"));
  expect(fetchLine).toContain(`give that call \`timeout: ${holdMs}\``);
});

test("the run's prompt holds fetch to the same plain-command form as publish and sync", async () => {
  const query = scripted([init, success]);
  await runSession(config, {
    query,
    post: recorder().post,
    signal: new AbortController().signal,
    awaitDecision: noDecision,
    connector: { GITHUB_CONNECTOR: "conn_123" },
  });
  const prompt = query.calls[0]?.options.systemPrompt as
    | { append?: string }
    | undefined;
  expect(prompt?.append).toContain(
    "Run `publish`, `sync` and `fetch` each as one plain command, nothing chained, piped, redirected or wrapped around it (not `fetch <branch> 2>&1 | tail`)",
  );
  expect(prompt?.append).not.toContain("Run each as one plain command");
});

const appendOf = async (
  checks: string[],
  credentialEnv: NodeJS.ProcessEnv = {},
  connector?: NodeJS.ProcessEnv,
) => {
  const query = scripted([init, success]);
  await runSession(
    { ...config, checks },
    {
      query,
      post: recorder().post,
      signal: new AbortController().signal,
      awaitDecision: noDecision,
      credentialEnv,
      ...(connector && { connector }),
    },
  );
  return (
    (query.calls[0]?.options.systemPrompt as { append?: string } | undefined)
      ?.append ?? ""
  );
};

test("with checks in the profile, the session is told to run them in order before finishing, connector or not", async () => {
  vi.stubEnv("GITHUB_CONNECTOR", undefined);
  try {
    const append = await appendOf([
      'env -u ANTHROPIC_API_KEY claude -p "/acme:review"',
      "update the changelog",
    ]);
    expect(append).not.toContain("publish --title");
    expect(append).toContain("Before you finish, run these checks");
    expect(append).toContain(
      '- env -u ANTHROPIC_API_KEY claude -p "/acme:review"\n- update the changelog',
    );
    expect(append).toContain("Never set or use an API key");
  } finally {
    vi.unstubAllEnvs();
  }
});

test("with a connector and checks, the publish instructions come first, then the checks, as separate paragraphs", async () => {
  try {
    const append = await appendOf(
      ["update the changelog"],
      {},
      {
        GITHUB_CONNECTOR: "conn_123",
      },
    );
    // the connector makes the run try to refresh from GitHub, which this test's origin fails, and
    // that failure is a note of its own
    const paragraphs = append
      .split("\n\n")
      .filter(
        (paragraph) =>
          !paragraph.startsWith("What the runner's refresh") &&
          paragraph !== UNANSWERED_NOTE,
      );
    expect(paragraphs).toHaveLength(2);
    expect(paragraphs[0]).toContain(" publish --title <title>");
    expect(paragraphs[0]).not.toContain("Before you finish");
    expect(paragraphs[1]).toMatch(/^Before you finish, run these checks/);
    expect(paragraphs[1]).toContain("- update the changelog");
  } finally {
    vi.unstubAllEnvs();
  }
});

test("a check written as plain `claude -p` is still run with every project credential, gateway and provider switch unset", async () => {
  vi.stubEnv("GITHUB_CONNECTOR", undefined);
  // a subscription run, the only kind whose prompt has the `nestedClaude` line: what this reads is
  // the `env` part after its login prefix
  vi.stubEnv("CLAUDE_CODE_OAUTH_TOKEN", undefined);
  try {
    const append = await appendOf(['claude -p "/acme:review"'], {
      CLAUDE_CODE_OAUTH_TOKEN: "subscription-token-opaque",
    });
    expect(append).toContain('- claude -p "/acme:review"');
    expect(append).not.toContain("as written");
    const instruction =
      /`CLAUDE_CODE_OAUTH_TOKEN="\$\(<\S+\)" (env (?:-u \S+ )+(?:\S+=\S+ )*)claude [^`]*-p …`, even where/;
    const prefix = instruction.exec(append)?.[1] ?? "";
    for (const name of [
      "ANTHROPIC_API_KEY",
      "ANTHROPIC_AUTH_TOKEN",
      "ANTHROPIC_BASE_URL",
      ...PROJECT_VARIABLES,
    ])
      expect(prefix).toContain(`-u ${name} `);
    // what the nested `claude` would see, run in a command's env: the subscription login and nothing
    // of the project's that outranks it or redirects it
    const projectEnv = Object.fromEntries(
      PROJECT_VARIABLES.map((name) => [name, `project-${name}`]),
    );
    const seen = execFileSync("sh", ["-c", `${prefix}env`], {
      env: {
        PATH: process.env.PATH,
        CLAUDE_CODE_OAUTH_TOKEN: "subscription-token",
        CLAUDE_CODE_PROVIDER_MANAGED_BY_HOST: "0",
        ...projectEnv,
      },
      encoding: "utf8",
    });
    expect(seen).toContain("CLAUDE_CODE_OAUTH_TOKEN=subscription-token");
    expect(seen).toMatch(/^CLAUDE_CODE_PROVIDER_MANAGED_BY_HOST=1$/m);
    for (const name of PROJECT_VARIABLES)
      expect(seen).not.toContain(`${name}=`);
  } finally {
    vi.unstubAllEnvs();
  }
});

test("a result with a background task still running leaves the prompt open for the turn its notification wakes (JUS-96)", async () => {
  const seen: boolean[] = [];
  const { post } = recorder();
  const outcome = await runSession(config, {
    query: claudeProcess(
      [
        init,
        backgroundTasks(1),
        success,
        // the turn ended and the nested `claude -p` is still running: stdin must still be open
        () => {},
        backgroundTasks(0),
        success,
      ],
      (inputEnded) => seen.push(inputEnded),
    ),
    post,
    signal: new AbortController().signal,
    awaitDecision: noDecision,
  });
  // open at the idle turn end; closed once the last result came with nothing running
  expect(seen).toEqual([false, true]);
  expect(outcome).toBe(0);
});

test("a background task that never finishes holds the prompt open only for the hold, then the run ends with its result", async () => {
  const seen: boolean[] = [];
  const warnings: string[] = [];
  const { post } = recorder();
  const outcome = await runSession(config, {
    query: claudeProcess(
      [init, backgroundTasks(1), success, () => {}],
      (ended) => seen.push(ended),
    ),
    post,
    signal: new AbortController().signal,
    awaitDecision: noDecision,
    warn: (line) => warnings.push(line),
    backgroundHoldMs: 5,
  });
  expect(seen).toEqual([true, true]);
  expect(
    warnings.some((w) => w.includes("1 background task(s) still running")),
  ).toBe(true);
  expect(outcome).toBe(0);
});

test("a result with no background task running closes the prompt, so the process can exit", async () => {
  const seen: boolean[] = [];
  const { post } = recorder();
  await runSession(config, {
    query: claudeProcess([init, backgroundTasks(0), success], (ended) =>
      seen.push(ended),
    ),
    post,
    signal: new AbortController().signal,
    awaitDecision: noDecision,
  });
  expect(seen).toEqual([true]);
});

test("an ambient background task (a watcher) does not hold the prompt open", async () => {
  const seen: boolean[] = [];
  const { post } = recorder();
  await runSession(config, {
    query: claudeProcess([init, backgroundTasks(1, true), success], (ended) =>
      seen.push(ended),
    ),
    post,
    signal: new AbortController().signal,
    awaitDecision: noDecision,
  });
  expect(seen).toEqual([true]);
});

const taskNotification = (
  task_id: string,
  overrides: Record<string, unknown> = {},
) => ({
  type: "system",
  subtype: "task_notification",
  task_id,
  status: "completed",
  output_file: "/tmp/out",
  summary: 'Background command "review" completed',
  session_id: "sess-new",
  ...overrides,
});

/** The task events posted, each parsed with the schema the API applies, so one it would reject fails the test. */
const taskEvents = (posted: RunnerEventPost[]) =>
  posted
    .filter(
      (e) =>
        e.type === "claude.TaskNotification" ||
        e.type === "claude.BackgroundTasksChanged",
    )
    .map((e) => RunnerEventPost.parse(e));

/** A background-task set of the given (id, type) pairs, none ambient. */
const taskSet = (...tasks: Array<[id: string, type: string]>) => ({
  ...backgroundTasks(0),
  tasks: tasks.map(([task_id, task_type]) => ({
    task_id,
    task_type,
    description: "a task",
  })),
});

/** Runs a script that ends with nothing live, and returns the task events it posted. */
async function postedTaskEvents(script: unknown[]) {
  const { posted, post } = recorder();
  await runSession(config, {
    query: claudeProcess(
      [init, ...script, backgroundTasks(0), success],
      () => {},
    ),
    post,
    signal: new AbortController().signal,
    awaitDecision: noDecision,
  });
  return taskEvents(posted);
}

test("a task_notification is posted with its task id, the type its task was listed with, status and summary, and a hold in effect is kept", async () => {
  const seen: boolean[] = [];
  const { posted, post } = recorder();
  const outcome = await runSession(config, {
    query: claudeProcess(
      [
        init,
        backgroundTasks(1),
        success,
        () => {},
        taskNotification("t0"),
        // a beat after the notification: an input it closed early would show here
        () => {},
        backgroundTasks(0),
        success,
      ],
      (inputEnded) => seen.push(inputEnded),
    ),
    post,
    signal: new AbortController().signal,
    awaitDecision: noDecision,
  });
  expect(seen).toEqual([false, false, true]);
  expect(outcome).toBe(0);
  expect(taskEvents(posted).map((e) => [e.type, e.payload])).toEqual([
    [
      "claude.BackgroundTasksChanged",
      { tasks: [{ taskId: "t0", taskType: "local_bash", ambient: false }] },
    ],
    [
      "claude.TaskNotification",
      {
        taskId: "t0",
        taskType: "local_bash",
        status: "completed",
        summary: 'Background command "review" completed',
        ambient: false,
      },
    ],
    ["claude.BackgroundTasksChanged", { tasks: [] }],
  ]);
});

test("a task_notification's summary is sent whole up to RUNNER_TEXT_MAX and cut there, for the API to redact before it trims", async () => {
  const secret = "sk-ant-0123456789abcdef";
  const { posted, post } = recorder();
  await runSession(config, {
    query: claudeProcess(
      [
        init,
        taskNotification("t9", {
          status: "failed",
          reason: "worker_restart",
          summary: `${secret} ${"y".repeat(RUNNER_TEXT_MAX)}`,
        }),
        success,
      ],
      () => {},
    ),
    post,
    signal: new AbortController().signal,
    awaitDecision: noDecision,
  });
  const [event] = taskEvents(posted);
  expect(event?.type).toBe("claude.TaskNotification");
  const payload = event?.payload as { summary: string; status: string };
  expect(payload.status).toBe("failed");
  expect(payload.summary).toHaveLength(RUNNER_TEXT_MAX);
  // the secret is still whole: redacting it is the API's, which sees the full text
  expect(payload.summary.startsWith(secret)).toBe(true);
});

test("background_tasks_changed is posted only when the set changes", async () => {
  const { posted, post } = recorder();
  await runSession(config, {
    query: claudeProcess(
      [
        init,
        backgroundTasks(0),
        backgroundTasks(1, true),
        backgroundTasks(1, true),
        backgroundTasks(2),
        backgroundTasks(2),
        // nothing live at the end, so the run ends by its own result, not the process's give-up
        backgroundTasks(0),
        success,
      ],
      () => {},
    ),
    post,
    signal: new AbortController().signal,
    awaitDecision: noDecision,
  });
  expect(taskEvents(posted).map((e) => e.payload)).toEqual([
    { tasks: [{ taskId: "t0", taskType: "local_bash", ambient: true }] },
    {
      tasks: [
        { taskId: "t0", taskType: "local_bash", ambient: false },
        { taskId: "t1", taskType: "local_bash", ambient: false },
      ],
    },
    { tasks: [] },
  ]);
});

test("a task turning from ambient to live is posted, though its id and type are the same", async () => {
  const events = await postedTaskEvents([
    backgroundTasks(1, true),
    backgroundTasks(1),
  ]);
  expect(events.map((e) => e.payload)).toEqual([
    { tasks: [{ taskId: "t0", taskType: "local_bash", ambient: true }] },
    { tasks: [{ taskId: "t0", taskType: "local_bash", ambient: false }] },
    { tasks: [] },
  ]);
});

test("a task whose type changes is posted, though its id and ambient flag are the same", async () => {
  const events = await postedTaskEvents([
    taskSet(["t0", "local_bash"]),
    taskSet(["t0", "local_agent"]),
  ]);
  expect(events.map((e) => e.payload)).toEqual([
    { tasks: [{ taskId: "t0", taskType: "local_bash", ambient: false }] },
    { tasks: [{ taskId: "t0", taskType: "local_agent", ambient: false }] },
    { tasks: [] },
  ]);
});

test("the same tasks listed in a different order are not posted again", async () => {
  const events = await postedTaskEvents([
    taskSet(["a", "local_bash"], ["b", "local_agent"]),
    taskSet(["b", "local_agent"], ["a", "local_bash"]),
  ]);
  expect(events.map((e) => e.payload)).toEqual([
    {
      tasks: [
        { taskId: "a", taskType: "local_bash", ambient: false },
        { taskId: "b", taskType: "local_agent", ambient: false },
      ],
    },
    { tasks: [] },
  ]);
});

test("a set of 51 live tasks is posted as its first 50", async () => {
  const ids = Array.from({ length: 51 }, (_, i) => `t${i}`);
  const [event] = await postedTaskEvents([
    taskSet(...ids.map((id): [string, string] => [id, "local_bash"])),
  ]);
  if (!event) throw new Error("no background-task event was posted");
  const { tasks } = event.payload as { tasks: { taskId: string }[] };
  expect(tasks.map((t) => t.taskId)).toEqual(ids.slice(0, 50));
});

test("a task_notification for a task never listed is posted with its reason and no task type or ambient flag", async () => {
  const events = await postedTaskEvents([
    taskNotification("ghost", { status: "failed", reason: "worker_restart" }),
  ]);
  expect(events.map((e) => [e.type, e.payload])).toEqual([
    [
      "claude.TaskNotification",
      {
        taskId: "ghost",
        status: "failed",
        summary: 'Background command "review" completed',
        reason: "worker_restart",
      },
    ],
  ]);
});

test.each([
  { listed: false, notified: true },
  { listed: true, notified: false },
])(
  "a task_notification's own ambient ($notified) wins over the listed one ($listed)",
  async ({ listed, notified }) => {
    const events = await postedTaskEvents([
      backgroundTasks(1, listed),
      taskNotification("t0", { ambient: notified }),
    ]);
    const notice = events.find((e) => e.type === "claude.TaskNotification");
    expect(notice?.payload).toMatchObject({ taskId: "t0", ambient: notified });
  },
);

type WokenTurn = (
  options: Options,
  inputEnded: boolean,
) => Promise<unknown[] | undefined>;

/**
 * A stand-in for the SDK and Claude's process across a woken turn: messages stream as given, and a
 * function in the list is called, after a beat, with the session's options and whether the prompt
 * had ended, and the messages it answers stream in its place.
 */
function wakeProcess(turns: unknown[]): QueryFn {
  return ({ prompt, options }) =>
    (async function* () {
      let inputEnded = false;
      const reading = (async () => {
        for await (const _ of prompt);
        inputEnded = true;
      })();
      for (const turn of turns) {
        if (typeof turn !== "function") {
          yield turn as SDKMessage;
          continue;
        }
        // a beat for a closing input to be seen
        await new Promise((resolve) => setTimeout(resolve, 20));
        const answer = (await (turn as WokenTurn)(options, inputEnded)) ?? [];
        for (const message of answer) yield message as SDKMessage;
      }
      await Promise.race([
        reading,
        new Promise((resolve) => setTimeout(resolve, 1000)),
      ]);
    })();
}

/** A point in a woken-turn script that records whether the prompt had ended. */
const atIdle =
  (seen: boolean[]): WokenTurn =>
  async (_options, inputEnded) => {
    seen.push(inputEnded);
    return undefined;
  };

const subagentStart: Step = hook("SubagentStart", {
  agent_id: "agent-1",
  agent_type: "general-purpose",
});
const subagentStop: Step = hook("SubagentStop", {
  agent_id: "agent-1",
  agent_type: "general-purpose",
  last_assistant_message: "done",
});
/** The SDK's text for a call it cancelled, which reads as a user's refusal (one of its interruption markers in sdk.mjs). */
const REFUSAL_CANCEL =
  "The user doesn't want to take this action right now. STOP what you are doing and wait for the user to tell you how to proceed.";
const SESSION_ENDED_CALL =
  "[Tool call interrupted: the session ended before this call's result was recorded, so its outcome is unknown. Check whether it took effect before relying on it or running it again.]";
const SESSION_ENDED_REQUEST =
  "[Request interrupted: the session ended before this agent finished. Nobody asked it to stop.]";
/** Tool results Claude's process hands back for `toolu_woken`, as errors, one per `content`. */
const erroredResult = (...contents: unknown[]) => ({
  type: "user",
  session_id: "sess-new",
  parent_tool_use_id: null,
  message: {
    role: "user",
    content: contents.map((content) => ({
      type: "tool_result",
      tool_use_id: "toolu_woken",
      is_error: true,
      content,
    })),
  },
});
/** A woken turn's tool call: cancelled when the input had closed, run (its hooks fire) when open. */
const wokenCall =
  (ran: string[], cancelText = REFUSAL_CANCEL): WokenTurn =>
  async (options, inputEnded) => {
    if (inputEnded) return [erroredResult(cancelText)];
    await fire(options, "PreToolUse", {
      tool_name: "Bash",
      tool_use_id: "toolu_woken",
      tool_input: { command: "ls" },
    });
    ran.push("ls");
    return undefined;
  };
const backgroundAgentCall = assistant({
  type: "tool_use",
  id: "toolu_agent",
  name: "Agent",
  input: { run_in_background: true, prompt: "prove it" },
});
/** The SDK's answer to a background `Agent` call: launched, by the subagent's id (`AgentOutput` in sdk-tools.d.ts). */
const agentLaunched = (agentId: string): Step =>
  hook("PostToolUse", {
    tool_name: "Agent",
    tool_use_id: "toolu_agent",
    tool_input: { prompt: "prove it" },
    tool_response: {
      status: "async_launched",
      agentId,
      description: "prove it",
      prompt: "prove it",
      outputFile: `/tmp/${agentId}.output`,
    },
  });

const CANCEL_WARNING =
  "a background subagent was still running when the run stopped waiting for it; the turn it woke was cancelled";
const cancelWarnings = (warnings: string[], posted: RunnerEventPost[]) => ({
  warned: warnings.filter((w) => w === `runner: ${CANCEL_WARNING}`).length,
  posted: posted.filter(
    (e) => e.type === "runner.warning" && e.payload.message === CANCEL_WARNING,
  ).length,
});

test("a result while a background subagent runs, which the task list doesn't show, keeps the prompt open and the woken turn's tool call runs", async () => {
  const seen: boolean[] = [];
  const ran: string[] = [];
  const warnings: string[] = [];
  const { posted, post } = recorder();
  const outcome = await runSession(config, {
    query: wakeProcess([
      init,
      subagentStart,
      success,
      // idle: the subagent still runs, so stdin must still be open
      atIdle(seen),
      subagentStop,
      wokenCall(ran),
      success,
      atIdle(seen),
    ]),
    post,
    signal: new AbortController().signal,
    awaitDecision: async () => ({ decision: "approve" }) as never,
    warn: (line) => warnings.push(line),
  });
  expect(seen).toEqual([false, true]);
  expect(ran).toEqual(["ls"]);
  expect(cancelWarnings(warnings, posted)).toEqual({ warned: 0, posted: 0 });
  expect(outcome).toBe(0);
});

test("a background Agent call whose subagent hasn't started yet counts as unfinished", async () => {
  const seen: boolean[] = [];
  const { post } = recorder();
  await runSession(config, {
    query: wakeProcess([
      init,
      backgroundAgentCall,
      agentLaunched("agent-1"),
      success,
      atIdle(seen),
      subagentStart,
      subagentStop,
      success,
      atIdle(seen),
    ]),
    post,
    signal: new AbortController().signal,
    awaitDecision: noDecision,
  });
  expect(seen).toEqual([false, true]);
});

test("a subagent that stopped before its launch result came leaves nothing unfinished", async () => {
  const seen: boolean[] = [];
  const { post } = recorder();
  await runSession(config, {
    query: wakeProcess([
      init,
      backgroundAgentCall,
      subagentStart,
      subagentStop,
      agentLaunched("agent-1"),
      success,
      atIdle(seen),
    ]),
    post,
    signal: new AbortController().signal,
    awaitDecision: noDecision,
  });
  expect(seen).toEqual([true]);
});

test("a foreground Agent call's subagent starting and stopping beside a background launch leaves the background subagent counted", async () => {
  const seen: boolean[] = [];
  const { post } = recorder();
  await runSession(config, {
    query: wakeProcess([
      init,
      assistant(
        {
          type: "tool_use",
          id: "toolu_fg",
          name: "Agent",
          input: { run_in_background: false, prompt: "look first" },
        },
        {
          type: "tool_use",
          id: "toolu_agent",
          name: "Agent",
          input: { prompt: "prove it" },
        },
      ),
      hook("SubagentStart", { agent_id: "agent-fg", agent_type: "Explore" }),
      hook("SubagentStop", {
        agent_id: "agent-fg",
        agent_type: "Explore",
        last_assistant_message: "looked",
      }),
      hook("PostToolUse", {
        tool_name: "Agent",
        tool_use_id: "toolu_fg",
        tool_input: { prompt: "look first" },
        tool_response: {
          status: "completed",
          agentId: "agent-fg",
          content: [{ type: "text", text: "looked" }],
          prompt: "look first",
        },
      }),
      agentLaunched("agent-1"),
      success,
      // the background subagent hasn't started: stdin must still be open
      atIdle(seen),
      subagentStart,
      subagentStop,
      success,
      atIdle(seen),
    ]),
    post,
    signal: new AbortController().signal,
    awaitDecision: noDecision,
  });
  expect(seen).toEqual([false, true]);
});

test("a subagent started twice by one id, as a resume does, and stopped once leaves nothing unfinished", async () => {
  const seen: boolean[] = [];
  const { post } = recorder();
  await runSession(config, {
    query: wakeProcess([
      init,
      backgroundAgentCall,
      agentLaunched("agent-1"),
      subagentStart,
      subagentStart,
      subagentStop,
      success,
      atIdle(seen),
    ]),
    post,
    signal: new AbortController().signal,
    awaitDecision: noDecision,
  });
  expect(seen).toEqual([true]);
});

test("a background Agent call the gate denied launches nothing to wait for", async () => {
  const seen: boolean[] = [];
  const { post } = recorder();
  let answers: unknown[] = [];
  await runSession(
    { ...config, approvalPolicy: ["Agent"] },
    {
      query: wakeProcess([
        init,
        backgroundAgentCall,
        async (options: Options) => {
          answers = await fire(options, "PreToolUse", {
            tool_name: "Agent",
            tool_use_id: "toolu_agent",
            tool_input: { run_in_background: true, prompt: "prove it" },
          });
          return undefined;
        },
        success,
        atIdle(seen),
      ]),
      post,
      signal: new AbortController().signal,
      awaitDecision: async () => ({
        kind: "decided",
        decision: { requestId: "req_x", decision: "deny" },
      }),
    },
  );
  expect(answers).toEqual([
    expect.objectContaining({
      hookSpecificOutput: expect.objectContaining({
        permissionDecision: "deny",
      }),
    }),
  ]);
  expect(seen).toEqual([true]);
});

test("a subagent that stopped before the result leaves the prompt to close", async () => {
  const seen: boolean[] = [];
  const { post } = recorder();
  await runSession(config, {
    query: wakeProcess([
      init,
      subagentStart,
      subagentStop,
      success,
      atIdle(seen),
    ]),
    post,
    signal: new AbortController().signal,
    awaitDecision: noDecision,
  });
  expect(seen).toEqual([true]);
});

test("a background subagent that never finishes holds the prompt only for the hold, then the run ends with its result and a warning", async () => {
  const seen: boolean[] = [];
  const warnings: string[] = [];
  const { post } = recorder();
  const outcome = await runSession(config, {
    query: wakeProcess([init, subagentStart, success, atIdle(seen)]),
    post,
    signal: new AbortController().signal,
    awaitDecision: noDecision,
    warn: (line) => warnings.push(line),
    backgroundHoldMs: 5,
  });
  expect(seen).toEqual([true]);
  expect(
    warnings.some((w) => w.includes("1 background subagent(s) still running")),
  ).toBe(true);
  expect(outcome).toBe(0);
});

const holdWarnings = (warnings: string[]) =>
  warnings.filter((w) => w.includes("minutes after the last result"));

test("a nested subagent stopping with no result after it restarts the hold, and the run still ends when that hold expires", async () => {
  const seen: boolean[] = [];
  const warnings: string[] = [];
  let warnedBeforeRestartedHoldEnds: number | undefined;
  const { post } = recorder();
  const outcome = await runSession(config, {
    query: wakeProcess([
      init,
      subagentStart,
      hook("SubagentStart", { agent_id: "agent-2", agent_type: "Explore" }),
      // the hold (60 ms) starts here and outlasts the next step's 20 ms beat
      success,
      // agent-2 was agent-1's: its stop wakes agent-1, so no result follows
      async (options: Options) => {
        await fire(options, "SubagentStop", {
          agent_id: "agent-2",
          agent_type: "Explore",
        });
        // past where the first hold would have ended, and inside the restarted one
        await new Promise((resolve) => setTimeout(resolve, 50));
        warnedBeforeRestartedHoldEnds = holdWarnings(warnings).length;
        return undefined;
      },
      atIdle(seen),
    ]),
    post,
    signal: new AbortController().signal,
    awaitDecision: noDecision,
    warn: (line) => warnings.push(line),
    backgroundHoldMs: 60,
  });
  expect(warnedBeforeRestartedHoldEnds).toBe(0);
  expect(seen).toEqual([true]);
  expect(holdWarnings(warnings)).toEqual([
    expect.stringContaining("1 background subagent(s) still running"),
  ]);
  expect(outcome).toBe(0);
});

test("a task notification while the input is held open restarts the hold, and the run still ends when that hold expires", async () => {
  const seen: boolean[] = [];
  const warnings: string[] = [];
  let warnedBeforeRestartedHoldEnds: number | undefined;
  const { post } = recorder();
  const outcome = await runSession(config, {
    query: wakeProcess([
      init,
      backgroundTasks(1),
      // the hold (30 ms) starts here, beside the next step's 20 ms beat, which ends first
      success,
      // the task list still shows the task, so no result follows the notification
      async () => [
        {
          type: "system",
          subtype: "task_notification",
          task_id: "t0",
          status: "completed",
          output_file: "/tmp/t0.output",
          summary: "claude -p /kru:reflect finished",
          session_id: "sess-new",
        },
      ],
      // this step's 20 ms beat starts with the restarted hold: it ends after the first hold's
      // 30 ms (the notification came at least 20 ms in) and before the restarted one's
      async () => {
        warnedBeforeRestartedHoldEnds = holdWarnings(warnings).length;
        return undefined;
      },
      atIdle(seen),
    ]),
    post,
    signal: new AbortController().signal,
    awaitDecision: noDecision,
    warn: (line) => warnings.push(line),
    backgroundHoldMs: 30,
  });
  expect(warnedBeforeRestartedHoldEnds).toBe(0);
  expect(seen).toEqual([true]);
  expect(holdWarnings(warnings)).toEqual([
    expect.stringContaining("1 background task(s) still running"),
  ]);
  expect(outcome).toBe(0);
});

test("a subagent stop and then a result with nothing unfinished close the input at that result, and no hold expires later", async () => {
  const seen: boolean[] = [];
  const warnings: string[] = [];
  const { post } = recorder();
  await runSession(config, {
    query: wakeProcess([
      init,
      subagentStart,
      success,
      subagentStop,
      success,
      // past both the first hold and the one the stop restarted
      async () => {
        await new Promise((resolve) => setTimeout(resolve, 150));
        return undefined;
      },
      atIdle(seen),
    ]),
    post,
    signal: new AbortController().signal,
    awaitDecision: noDecision,
    warn: (line) => warnings.push(line),
    backgroundHoldMs: 60,
  });
  expect(seen).toEqual([true]);
  expect(holdWarnings(warnings)).toEqual([]);
});

/** A run whose hold (5 ms) expires over a running subagent before `afterClose` wakes it. */
async function closedOverSubagent(...afterClose: unknown[]) {
  const warnings: string[] = [];
  const { posted, post } = recorder();
  await runSession(config, {
    query: wakeProcess([
      init,
      subagentStart,
      success,
      async () => {
        await new Promise((resolve) => setTimeout(resolve, 60));
        return undefined;
      },
      ...afterClose,
    ]),
    post,
    signal: new AbortController().signal,
    awaitDecision: noDecision,
    warn: (line) => warnings.push(line),
    backgroundHoldMs: 5,
  });
  return cancelWarnings(warnings, posted);
}

test("a woken turn's calls cancelled after the input closed over a running subagent are reported once as that, not as a refusal", async () => {
  const ran: string[] = [];
  expect(await closedOverSubagent(wokenCall(ran), wokenCall(ran))).toEqual({
    warned: 1,
    posted: 1,
  });
  expect(ran).toEqual([]);
});

test.each([SESSION_ENDED_CALL, SESSION_ENDED_REQUEST])(
  "a call cancelled with the SDK's session-ended text %#, after the input closed over a running subagent, is reported the same way",
  async (ended) => {
    expect(await closedOverSubagent(wokenCall([], ended))).toEqual({
      warned: 1,
      posted: 1,
    });
  },
);

test("a cancel delivered as text blocks in a tool result after the input closed over a running subagent is reported the same way", async () => {
  expect(
    await closedOverSubagent(async () => [
      erroredResult([{ type: "text", text: REFUSAL_CANCEL }]),
    ]),
  ).toEqual({ warned: 1, posted: 1 });
});

test("the runner's own denials after the input closed over a running subagent are not reported as a cancel", async () => {
  expect(
    await closedOverSubagent(async () => [
      erroredResult(
        "The user denied this tool call.",
        NO_ANSWER,
        "The run is ending: run ended while waiting.",
        "The user declined to answer.",
      ),
    ]),
  ).toEqual({ warned: 0, posted: 0 });
});

test("a cancelled call while the input is still open is not reported as one the close cancelled", async () => {
  const warnings: string[] = [];
  const { posted, post } = recorder();
  await runSession(config, {
    query: wakeProcess([
      init,
      subagentStart,
      success,
      async () => [erroredResult(REFUSAL_CANCEL)],
      subagentStop,
      success,
    ]),
    post,
    signal: new AbortController().signal,
    awaitDecision: noDecision,
    warn: (line) => warnings.push(line),
  });
  expect(cancelWarnings(warnings, posted)).toEqual({ warned: 0, posted: 0 });
});

test("a cancelled call with no subagent running is not blamed on one", async () => {
  const warnings: string[] = [];
  const { posted, post } = recorder();
  await runSession(config, {
    query: wakeProcess([init, success, wokenCall([])]),
    post,
    signal: new AbortController().signal,
    awaitDecision: noDecision,
    warn: (line) => warnings.push(line),
  });
  expect(warnings.filter((w) => w.includes("subagent"))).toEqual([]);
  expect(cancelWarnings(warnings, posted)).toEqual({ warned: 0, posted: 0 });
});

test("without checks, the session is told nothing about them", async () => {
  vi.stubEnv("GITHUB_CONNECTOR", undefined);
  try {
    const append = await appendOf([]);
    expect(append).toBe(UNANSWERED_NOTE);
  } finally {
    vi.unstubAllEnvs();
  }
});

test("AGENT_TOKEN never reaches the session", async () => {
  vi.stubEnv("AGENT_TOKEN", "agent-secret");
  try {
    const query = scripted([init, success]);
    await runSession(config, {
      query,
      post: recorder().post,
      signal: new AbortController().signal,
      awaitDecision: noDecision,
    });
    expect(query.calls[0]?.options.env).not.toHaveProperty("AGENT_TOKEN");
  } finally {
    vi.unstubAllEnvs();
  }
});

describe("the Claude credential of a run", () => {
  const SKY_KEY = "sky-anthropic-key-opaque";
  const PROJECT_KEY = "project-anthropic-key-opaque";
  const TOKEN = "subscription-token-opaque";

  type Seen = {
    options: Options;
    /** What a Bash command sees of ANTHROPIC_API_KEY, from sourcing the file Claude Code sources before each command. */
    commandKey: string;
    /** What a Bash command's env holds, from sourcing that file over Claude's own env. */
    commandEnv: Record<string, string>;
    /** What the SessionStart hook appended to the file Claude Code sources before each command. */
    commandScript: string;
    scriptPath: string | undefined;
  };

  /** Runs a session, and at its start runs the SessionStart hook the way Claude Code does. */
  async function sessionSeen(
    runConfig: Config,
    credentialEnv: NodeJS.ProcessEnv,
  ): Promise<Seen> {
    const seen: Partial<Seen> = {};
    const query = scripted([
      init,
      (async (options: Options) => {
        seen.options = options;
        const command = (
          options.settings as {
            hooks?: {
              SessionStart?: { hooks: { command: string }[] }[];
            };
          }
        ).hooks?.SessionStart?.[0]?.hooks[0]?.command;
        const envFile = join(root, "claude-env-file");
        writeFileSync(envFile, "");
        if (command) {
          execFileSync("sh", ["-c", command], {
            env: { ...process.env, CLAUDE_ENV_FILE: envFile },
          });
        }
        seen.commandScript = readFileSync(envFile, "utf8");
        seen.scriptPath = /-r '([^']+)'/.exec(seen.commandScript)?.[1];
        // a command's shell: Claude's own env, with that file sourced first
        seen.commandKey = execFileSync(
          "sh",
          ["-c", `. '${envFile}'; printf %s "$ANTHROPIC_API_KEY"`],
          { env: options.env as Record<string, string>, encoding: "utf8" },
        );
        const sourced = execFileSync("sh", ["-c", `. '${envFile}'; env`], {
          env: options.env as Record<string, string>,
          encoding: "utf8",
        });
        seen.commandEnv = Object.fromEntries(
          sourced.split("\n").flatMap((line) => {
            const at = line.indexOf("=");
            return at > 0 ? [[line.slice(0, at), line.slice(at + 1)]] : [];
          }),
        );
      }) as unknown as SDKMessage,
      success,
    ]);
    await runSession(runConfig, {
      query,
      post: recorder().post,
      signal: new AbortController().signal,
      awaitDecision: noDecision,
      credentialEnv,
    });
    return seen as Seen;
  }

  beforeEach(() => {
    // the runner took the credential out of its own env, and hands it over by `credentialEnv` alone
    vi.stubEnv("CLAUDE_CODE_OAUTH_TOKEN", undefined);
    vi.stubEnv("SKY_CLAUDE_API_KEY", undefined);
  });
  afterEach(() => vi.unstubAllEnvs());

  /** Points the runner's credential files at a directory this test alone writes to, and returns it. */
  const isolatedCredentialDir = () => {
    const tmp = join(root, "tmp");
    mkdirSync(tmp);
    vi.stubEnv("TMPDIR", tmp);
    return credentialDir(tmp);
  };

  test("a subscription run: the Claude process holds the token and no API key, even when the project has one", async () => {
    vi.stubEnv("ANTHROPIC_API_KEY", PROJECT_KEY);
    vi.stubEnv("ANTHROPIC_AUTH_TOKEN", "project-auth-token-opaque");
    const seen = await sessionSeen(config, {
      CLAUDE_CODE_OAUTH_TOKEN: TOKEN,
      SKY_CLAUDE_API_KEY: SKY_KEY,
    });
    const env = seen.options.env ?? {};
    expect(env.CLAUDE_CODE_OAUTH_TOKEN).toBe(TOKEN);
    expect(env).not.toHaveProperty("ANTHROPIC_API_KEY");
    expect(env).not.toHaveProperty("ANTHROPIC_AUTH_TOKEN");
    expect(env).not.toHaveProperty("SKY_CLAUDE_API_KEY");
    expect(JSON.stringify(env)).not.toContain(SKY_KEY);
    expect(JSON.stringify(env)).not.toContain(PROJECT_KEY);
  });

  test("a subscription run: the project's own ANTHROPIC_API_KEY still works for its commands", async () => {
    vi.stubEnv("ANTHROPIC_API_KEY", PROJECT_KEY);
    const seen = await sessionSeen(config, { CLAUDE_CODE_OAUTH_TOKEN: TOKEN });
    expect(seen.commandKey).toBe(PROJECT_KEY);
    // the key rides in a file only this user reads, not in the settings Claude Code is started with
    expect(JSON.stringify(seen.options.settings)).not.toContain(PROJECT_KEY);
  });

  test("a subscription run whose project has no key sets nothing up for commands", async () => {
    vi.stubEnv("ANTHROPIC_API_KEY", undefined);
    const seen = await sessionSeen(config, { CLAUDE_CODE_OAUTH_TOKEN: TOKEN });
    expect(seen.options.settings).not.toHaveProperty("hooks");
    expect(seen.commandKey).toBe("");
  });

  test("an API-key run: the Claude process holds Sky's key alone, with no subscription token", async () => {
    vi.stubEnv("ANTHROPIC_API_KEY", PROJECT_KEY);
    // a real token beside the key: the run chose the key, so the token must be left out
    const seen = await sessionSeen(
      { ...config, claudeAuth: "api-key" },
      { SKY_CLAUDE_API_KEY: SKY_KEY, CLAUDE_CODE_OAUTH_TOKEN: TOKEN },
    );
    const env = seen.options.env ?? {};
    expect(env.ANTHROPIC_API_KEY).toBe(SKY_KEY);
    expect(env).not.toHaveProperty("CLAUDE_CODE_OAUTH_TOKEN");
    expect(JSON.stringify(env)).not.toContain(TOKEN);
    expect(env).not.toHaveProperty("SKY_CLAUDE_API_KEY");
    expect(JSON.stringify(env)).not.toContain(PROJECT_KEY);
  });

  test("an API-key run: Sky's key never reaches the project's commands, which keep the project's own key", async () => {
    vi.stubEnv("ANTHROPIC_API_KEY", PROJECT_KEY);
    const seen = await sessionSeen(
      { ...config, claudeAuth: "api-key" },
      { SKY_CLAUDE_API_KEY: SKY_KEY },
    );
    expect(seen.commandKey).toBe(PROJECT_KEY);
    expect(JSON.stringify(seen.options.settings)).not.toContain(SKY_KEY);
  });

  test("an API-key run whose project has no key: its commands see no ANTHROPIC_API_KEY, not Sky's", async () => {
    vi.stubEnv("ANTHROPIC_API_KEY", undefined);
    const seen = await sessionSeen(
      { ...config, claudeAuth: "api-key" },
      { SKY_CLAUDE_API_KEY: SKY_KEY },
    );
    expect(seen.options.env?.ANTHROPIC_API_KEY).toBe(SKY_KEY);
    expect(seen.commandKey).toBe("");
  });

  describe("when the runner's credential env, the runner env and the profile's session env all carry a key, a token or a gateway", () => {
    const GATEWAY = "https://project-gateway.example";
    const PROFILE = {
      ANTHROPIC_API_KEY: "profile-anthropic-key-opaque",
      CLAUDE_CODE_OAUTH_TOKEN: "profile-token-opaque",
      ANTHROPIC_BASE_URL: "https://profile-gateway.example",
    };
    const CREDENTIAL_NAMES = [
      "ANTHROPIC_API_KEY",
      "ANTHROPIC_AUTH_TOKEN",
      "CLAUDE_CODE_OAUTH_TOKEN",
      "ANTHROPIC_BASE_URL",
      "SKY_CLAUDE_API_KEY",
    ];
    const credentialsIn = (env: Options["env"]) =>
      Object.fromEntries(
        Object.entries(env ?? {}).filter(([name]) =>
          CREDENTIAL_NAMES.includes(name),
        ),
      );

    beforeEach(() => {
      vi.stubEnv("ANTHROPIC_API_KEY", PROJECT_KEY);
      vi.stubEnv("ANTHROPIC_BASE_URL", GATEWAY);
    });

    test.each([
      ["a subscription run", "oauth", { CLAUDE_CODE_OAUTH_TOKEN: TOKEN }],
      ["an API-key run", "api-key", { ANTHROPIC_API_KEY: SKY_KEY }],
    ] as const)(
      "%s: the Claude process holds exactly the chosen credential, sent to no gateway",
      async (_, claudeAuth, chosen) => {
        const seen = await sessionSeen(
          { ...config, claudeAuth, sessionEnv: PROFILE },
          { CLAUDE_CODE_OAUTH_TOKEN: TOKEN, SKY_CLAUDE_API_KEY: SKY_KEY },
        );
        const env = seen.options.env;
        expect(credentialsIn(env)).toEqual(chosen);
        const all = JSON.stringify(env);
        for (const other of [
          PROJECT_KEY,
          GATEWAY,
          ...Object.values(PROFILE),
          ...(claudeAuth === "oauth" ? [SKY_KEY] : [TOKEN]),
        ])
          expect(all).not.toContain(other);
      },
    );
  });

  test("a project's gateway and auth token still reach its commands, through the file and not Claude's env", async () => {
    vi.stubEnv("ANTHROPIC_API_KEY", undefined);
    vi.stubEnv("ANTHROPIC_AUTH_TOKEN", "project-auth-token-opaque");
    vi.stubEnv("ANTHROPIC_BASE_URL", "https://project-gateway.example");
    const seen = await sessionSeen(config, { CLAUDE_CODE_OAUTH_TOKEN: TOKEN });
    expect(seen.options.env).not.toHaveProperty("ANTHROPIC_BASE_URL");
    expect(seen.options.env).not.toHaveProperty("ANTHROPIC_AUTH_TOKEN");
    expect(seen.commandEnv).toMatchObject({
      ANTHROPIC_AUTH_TOKEN: "project-auth-token-opaque",
      ANTHROPIC_BASE_URL: "https://project-gateway.example",
    });
    // Claude Code's own env file only points at the runner's, which the runner deletes
    expect(seen.commandScript).not.toContain("project-auth-token-opaque");
    expect(seen.commandScript).not.toContain("project-gateway.example");
  });

  test("the file holding the project's key is removed when the session ends", async () => {
    vi.stubEnv("ANTHROPIC_API_KEY", PROJECT_KEY);
    const seen = await sessionSeen(config, { CLAUDE_CODE_OAUTH_TOKEN: TOKEN });
    expect(seen.scriptPath).toBeDefined();
    expect(existsSync(String(seen.scriptPath))).toBe(false);
  });

  test("a run that can't write that file fails rather than start with Sky's key visible to commands", async () => {
    vi.stubEnv("TMPDIR", join(root, "not-a-directory"));
    writeFileSync(join(root, "not-a-directory"), "");
    const { posted, post } = recorder();
    const query = scripted([init, success]);
    const code = await runSession(
      { ...config, claudeAuth: "api-key" },
      {
        query,
        post,
        signal: new AbortController().signal,
        awaitDecision: noDecision,
        credentialEnv: { SKY_CLAUDE_API_KEY: SKY_KEY },
      },
    );
    expect(code).toBe(1);
    expect(query.calls).toHaveLength(0);
    expect(posted.at(-1)?.type).toBe("run.failed");
  });

  test("a usage limit, which Claude reports as an error result of subtype success, reaches run.failed as its own text", async () => {
    const { posted, post } = recorder();
    const limit = "You've hit your 5-hour limit · resets 10:20am (UTC)";
    const query = scripted([
      init,
      { ...success, is_error: true, result: limit },
    ]);
    const code = await runSession(config, {
      query,
      post,
      signal: new AbortController().signal,
      awaitDecision: noDecision,
      credentialEnv: { CLAUDE_CODE_OAUTH_TOKEN: TOKEN },
    });
    expect(code).toBe(1);
    expect(posted.at(-1)).toMatchObject({
      type: "run.failed",
      payload: { error: limit },
    });
  });

  describe("the nested claude's login in the prompt", () => {
    const promptOf = async (
      overrides: Partial<typeof config>,
      credentialEnv: NodeJS.ProcessEnv,
      during: Step[] = [],
    ) => {
      const query = scripted([init, ...during, success]);
      await runSession(
        { ...config, checks: ["claude -p /review"], ...overrides },
        {
          query,
          post: recorder().post,
          signal: new AbortController().signal,
          awaitDecision: noDecision,
          credentialEnv,
        },
      );
      const options = query.calls[0]?.options;
      const prompt = options?.systemPrompt as { append?: string } | undefined;
      return prompt?.append ?? "";
    };

    test("an API-key run's nested claude gets no login: its checks are not run but reported as not run, and the prompt never holds Sky's key", async () => {
      const dir = isolatedCredentialDir();
      let during: string[] | undefined;
      const append = await promptOf(
        { claudeAuth: "api-key" },
        { SKY_CLAUDE_API_KEY: SKY_KEY },
        [
          async () => {
            during = existsSync(dir) ? readdirSync(dir) : [];
          },
        ],
      );
      expect(append).toContain(
        "is not logged in on this run, because Sky's API key isn't handed to nested sessions",
      );
      expect(append).toContain(
        "Don't run a check that calls `claude`: report it as not run, with that reason.",
      );
      expect(append).toContain("Never set or use an API key for it");
      // a follow-up of a subscription run still holds that run's nested command in its transcript
      expect(append).toContain(
        "A nested `claude` command or credential file path from an earlier run of this session doesn't apply on this run either.",
      );
      expect(append).not.toContain("sky-nested-claude-");
      // no line tells the agent to run the check as the nested command
      expect(append).not.toContain("Run each command that calls `claude`");
      expect(append).not.toContain("env -u");
      expect(append).not.toContain("$(<");
      expect(append).not.toContain("logged in with this run's");
      expect(append).not.toContain(SKY_KEY);
      // listed mid-run: the run's own cleanup would hide a file from a listing after it
      expect(during).toBeDefined();
      expect(
        during?.filter((name) => name.startsWith("sky-nested-claude-")),
      ).toEqual([]);
    });

    test("a subscription run's nested claude is logged in with its token, which the prompt never holds", async () => {
      const append = await promptOf(
        { claudeAuth: "oauth" },
        { CLAUDE_CODE_OAUTH_TOKEN: TOKEN },
      );
      expect(append).toContain('`CLAUDE_CODE_OAUTH_TOKEN="$(<');
      expect(append).toContain("logged in with this run's subscription");
      expect(append).not.toContain(TOKEN);
    });

    test("a subscription run's prompt names the agent's own link, the same on every run, and supersedes an earlier run's command", async () => {
      isolatedCredentialDir();
      const append = await promptOf(
        { claudeAuth: "oauth" },
        { CLAUDE_CODE_OAUTH_TOKEN: TOKEN },
      );
      const again = await promptOf(
        { claudeAuth: "oauth", runId: "run_2" },
        { CLAUDE_CODE_OAUTH_TOKEN: TOKEN },
      );
      const commandOf = (prompt: string) =>
        prompt
          .split("\n")
          .find((line) => line.startsWith("Run each command that calls"));
      expect(commandOf(append)).toContain("/sky-nested-claude-agt_1')\"");
      expect(commandOf(append)).not.toContain("run_1");
      expect(commandOf(again)).toBe(commandOf(append));
      expect(append).toContain(
        "Use that form on this run in place of any nested `claude` command or credential file path from an earlier run of this session.",
      );
    });

    test("a subscription run's prompt has each check that calls claude run as the nested command", async () => {
      const append = await promptOf(
        { claudeAuth: "oauth" },
        { CLAUDE_CODE_OAUTH_TOKEN: TOKEN },
      );
      expect(append).toMatch(
        /Run each command that calls `claude` .*, as `CLAUDE_CODE_OAUTH_TOKEN="\$\(<'[^']+'\)" env -u ANTHROPIC_API_KEY -u .* CLAUDE_CODE_PROVIDER_MANAGED_BY_HOST=1 KRU_NO_LEAD_GATE=1 claude --settings '\{"env":\{"KRU_NO_LEAD_GATE":"1"\}\}' --output-format json -p …`, even where the check leaves that prefix out\./,
      );
    });

    test("the prompt has the agent read `.result` and report permission_denials, is_error or a missing result as a gap", async () => {
      const append = await promptOf(
        { claudeAuth: "oauth" },
        { CLAUDE_CODE_OAUTH_TOKEN: TOKEN },
      );
      expect(append).toContain("`.result`");
      expect(append).toContain("`permission_denials`");
      expect(append).toContain("`is_error: true`");
      expect(append).toContain("never as a clean pass");
      expect(append).toContain("find the JSON object in the log");
      expect(append).toContain("quote the object's `subtype` and `errors`");
    });

    test("a run with checks marks the repo trusted in the sandbox user's ~/.claude.json, keeping its other keys", async () => {
      const home = join(root, "home");
      mkdirSync(home);
      writeFileSync(
        join(home, ".claude.json"),
        JSON.stringify({
          oauthAccount: { a: 1 },
          projects: { "/x": { n: 2 } },
        }),
        { mode: 0o640 },
      );
      chmodSync(join(home, ".claude.json"), 0o640);
      await promptOf(
        { claudeAuth: "oauth", sessionEnv: { HOME: home } },
        { CLAUDE_CODE_OAUTH_TOKEN: TOKEN },
      );
      const saved = JSON.parse(
        readFileSync(join(home, ".claude.json"), "utf8"),
      );
      expect(saved.oauthAccount).toEqual({ a: 1 });
      expect(saved.projects["/x"]).toEqual({ n: 2 });
      expect(saved.projects[config.repoDir]).toEqual({
        hasTrustDialogAccepted: true,
      });
      // Claude keys trust on the main checkout's root, so the worktree gets no entry
      expect(Object.keys(saved.projects).sort()).toEqual(
        ["/x", config.repoDir].sort(),
      );
      expect(statSync(join(home, ".claude.json")).mode & 0o777).toBe(0o640);
      expect(JSON.stringify(saved)).not.toContain(TOKEN);
    });

    test("with CLAUDE_CONFIG_DIR set, trust goes to that directory's .claude.json and not the home's", async () => {
      const home = join(root, "home");
      const configDir = join(root, "claude-config");
      mkdirSync(home);
      mkdirSync(configDir);
      await promptOf(
        {
          claudeAuth: "oauth",
          sessionEnv: { HOME: home, CLAUDE_CONFIG_DIR: configDir },
        },
        { CLAUDE_CODE_OAUTH_TOKEN: TOKEN },
      );
      const saved = JSON.parse(
        readFileSync(join(configDir, ".claude.json"), "utf8"),
      );
      expect(saved.projects[config.repoDir]).toEqual({
        hasTrustDialogAccepted: true,
      });
      expect(existsSync(join(home, ".claude.json"))).toBe(false);
    });

    test.each<[string, Partial<Config>]>([
      ["a run without checks", { claudeAuth: "oauth", checks: [] }],
      ["an API-key run with checks", { claudeAuth: "api-key" }],
    ])("%s leaves the config file untouched", async (_name, overrides) => {
      const home = join(root, "home");
      mkdirSync(home);
      const text = '{"oauthAccount":{"a":1}}';
      writeFileSync(join(home, ".claude.json"), text);
      await promptOf(
        { ...overrides, sessionEnv: { HOME: home } },
        { CLAUDE_CODE_OAUTH_TOKEN: TOKEN, SKY_CLAUDE_API_KEY: SKY_KEY },
      );
      expect(readFileSync(join(home, ".claude.json"), "utf8")).toBe(text);
      expect(readdirSync(home)).toEqual([".claude.json"]);
    });

    test("a trust write that fails posts a runner.warning and the run goes on", async () => {
      const home = join(root, "home");
      mkdirSync(home);
      writeFileSync(join(home, ".claude.json"), "{ half a wri");
      const query = scripted([init, success]);
      const { posted, post } = recorder();
      const code = await runSession(
        {
          ...config,
          checks: ["claude -p /review"],
          sessionEnv: { HOME: home },
        },
        {
          query,
          post,
          signal: new AbortController().signal,
          awaitDecision: noDecision,
          credentialEnv: { CLAUDE_CODE_OAUTH_TOKEN: TOKEN },
        },
      );
      expect(code).toBe(0);
      expect(posted).toContainEqual(
        expect.objectContaining({
          type: "runner.warning",
          payload: {
            message: expect.stringContaining("could not mark the repo trusted"),
          },
        }),
      );
    });

    /** The nested login files in the credential directory while a run of `runConfig` is under way. */
    const loginFilesDuring = async (
      runConfig: Config,
      credentialEnv: NodeJS.ProcessEnv,
    ) => {
      const dir = isolatedCredentialDir();
      let during: { names: string[]; modes: number[]; values: string[] } = {
        names: [],
        modes: [],
        values: [],
      };
      let listed = false;
      const query = scripted([
        init,
        async () => {
          const names = (existsSync(dir) ? readdirSync(dir) : []).filter(
            (name) => name.startsWith("sky-nested-claude-run_1-"),
          );
          const at = (name: string) => join(dir, name);
          during = {
            names,
            modes: names.map((name) => statSync(at(name)).mode & 0o777),
            values: names.map((name) => readFileSync(at(name), "utf8")),
          };
          listed = true;
        },
        success,
      ]);
      await runSession(runConfig, {
        query,
        post: recorder().post,
        signal: new AbortController().signal,
        awaitDecision: noDecision,
        credentialEnv,
      });
      // listed mid-run: the run's own cleanup would hide a file from a listing after it
      expect(listed).toBe(true);
      return { during, after: existsSync(dir) ? readdirSync(dir) : [] };
    };

    // the runner can't tell a pool member's token from a subscription's: both arrive as the run's
    // CLAUDE_CODE_OAUTH_TOKEN
    test.each([
      ["a subscription run", TOKEN],
      ["a pool run", "pool-member-token-opaque"],
    ])(
      "%s with checks: the file holding the credential exists alone, for this user only, during the run and is gone once it ends",
      async (_, token) => {
        const { during, after } = await loginFilesDuring(
          { ...config, claudeAuth: "oauth", checks: ["claude -p /review"] },
          { CLAUDE_CODE_OAUTH_TOKEN: token },
        );
        expect(during.names).toHaveLength(1);
        expect(during.modes).toEqual([0o600]);
        expect(during.values).toEqual([token]);
        expect(after).toEqual([]);
      },
    );

    test("a subscription run without checks writes no file holding the credential", async () => {
      const { during } = await loginFilesDuring(
        { ...config, claudeAuth: "oauth", checks: [] },
        { CLAUDE_CODE_OAUTH_TOKEN: TOKEN },
      );
      expect(during.names).toEqual([]);
    });

    // the runner took its credential out of its own env at start; whatever is in that env now is not the run's
    const RUNNER_ENV_TOKEN = "runner-env-token-opaque";

    test("the nested login's file holds the handed-over token, never the one in the runner's own env", async () => {
      vi.stubEnv("CLAUDE_CODE_OAUTH_TOKEN", RUNNER_ENV_TOKEN);
      const { during } = await loginFilesDuring(
        { ...config, claudeAuth: "oauth", checks: ["claude -p /review"] },
        { CLAUDE_CODE_OAUTH_TOKEN: TOKEN },
      );
      expect(during.values).toEqual([TOKEN]);
    });

    test("a run handed no token gets no nested login file and no prefix, whatever the runner's own env holds", async () => {
      vi.stubEnv("CLAUDE_CODE_OAUTH_TOKEN", RUNNER_ENV_TOKEN);
      const { during } = await loginFilesDuring(
        { ...config, claudeAuth: "oauth", checks: ["claude -p /review"] },
        {},
      );
      expect(during.names).toEqual([]);
      const append = await promptOf({ claudeAuth: "oauth" }, {});
      expect(append).toContain("is not logged in on this run");
      expect(append).not.toContain("$(<");
      expect(append).not.toContain(RUNNER_ENV_TOKEN);
    });

    describe("a run that does not finish", () => {
      /** Runs a subscription run whose script ends as `tail` says, and lists the credential and nested login link directories during the run and after it. */
      const credentialFilesAround = async (
        tail: unknown[],
        controller = new AbortController(),
      ) => {
        const dir = isolatedCredentialDir();
        const links = nestedLoginDir(join(root, "tmp"));
        let during: string[] = [];
        let linksDuring: string[] = [];
        const query = scripted([
          init,
          async () => {
            during = readdirSync(dir);
            linksDuring = readdirSync(links);
          },
          ...tail,
        ]);
        const code = await runSession(
          { ...config, claudeAuth: "oauth", checks: ["claude -p /review"] },
          {
            query,
            post: recorder().post,
            signal: controller.signal,
            awaitDecision: noDecision,
            credentialEnv: { CLAUDE_CODE_OAUTH_TOKEN: TOKEN },
          },
        );
        return {
          code,
          during,
          after: readdirSync(dir),
          linksDuring,
          linksAfter: readdirSync(links),
        };
      };
      const loginsIn = (names: string[]) =>
        names.filter((name) => name.startsWith("sky-nested-claude-run_1-"));

      test("an SDK that throws leaves no credential file behind", async () => {
        const { code, during, after, linksDuring, linksAfter } =
          await credentialFilesAround([
            new Error("Claude Code process exited with code 1"),
          ]);
        expect(code).toBe(1);
        expect(loginsIn(during)).toHaveLength(1);
        expect(after).toEqual([]);
        expect(linksDuring).toEqual(["sky-nested-claude-agt_1"]);
        expect(linksAfter).toEqual([]);
      });

      test("a run aborted by its signal leaves no credential file behind", async () => {
        const controller = new AbortController();
        const { code, during, after, linksDuring, linksAfter } =
          await credentialFilesAround(
            [async () => controller.abort("SIGTERM"), success],
            controller,
          );
        expect(code).toBe(1);
        expect(loginsIn(during)).toHaveLength(1);
        expect(after).toEqual([]);
        expect(linksDuring).toEqual(["sky-nested-claude-agt_1"]);
        expect(linksAfter).toEqual([]);
      });
    });

    test("no event the run posts holds the credential, though the check's command that reads it does", async () => {
      const { posted, post } = recorder();
      // the command the run's prompt gives for a nested claude, as a Bash call in the run would carry it
      const nestedCommand = (options: Options) =>
        /`(CLAUDE_CODE_OAUTH_TOKEN="\$\(<[^`]+)`/.exec(
          (options.systemPrompt as { append?: string }).append ?? "",
        )?.[1] ?? "";
      const bashCall =
        (event: "PreToolUse" | "PostToolUse"): Step =>
        async (options) => {
          await fire(options, event, {
            tool_name: "Bash",
            tool_input: { command: nestedCommand(options) },
            tool_response: { stdout: "ok", stderr: "" },
            tool_use_id: "t1",
          });
        };
      await runSession(
        { ...config, claudeAuth: "oauth", checks: ["claude -p /review"] },
        {
          query: scripted([
            init,
            bashCall("PreToolUse"),
            bashCall("PostToolUse"),
            success,
          ]),
          post,
          signal: new AbortController().signal,
          awaitDecision: noDecision,
          credentialEnv: { CLAUDE_CODE_OAUTH_TOKEN: TOKEN },
        },
      );
      const all = JSON.stringify(posted);
      // the read is live: the command reached the events, naming the file
      expect(all).toContain("$(<");
      expect(all).not.toContain(TOKEN);
    });

    test("no event an API-key run posts holds Sky's key, though the run's Bash calls reach the events", async () => {
      const { posted, post } = recorder();
      const command = "claude -p /review";
      const bashCall =
        (event: "PreToolUse" | "PostToolUse"): Step =>
        async (options) => {
          await fire(options, event, {
            tool_name: "Bash",
            tool_input: { command },
            tool_response: { stdout: "ok", stderr: "" },
            tool_use_id: "t1",
          });
        };
      await runSession(
        { ...config, claudeAuth: "api-key", checks: [command] },
        {
          query: scripted([
            init,
            bashCall("PreToolUse"),
            bashCall("PostToolUse"),
            success,
          ]),
          post,
          signal: new AbortController().signal,
          awaitDecision: noDecision,
          credentialEnv: { SKY_CLAUDE_API_KEY: SKY_KEY },
        },
      );
      const all = JSON.stringify(posted);
      // the read is live: the Bash call reached the events
      expect(all).toContain(command);
      expect(all).not.toContain(SKY_KEY);
    });
  });

  describe("a check's nested claude command", () => {
    const PROJECT_ENV = Object.fromEntries(
      PROJECT_VARIABLES.map((name) => [name, `project-value-${name}`]),
    );
    const loginOf = (auth: Config["claudeAuth"]) =>
      prepareNestedLogin(
        auth,
        { CLAUDE_CODE_OAUTH_TOKEN: TOKEN, SKY_CLAUDE_API_KEY: SKY_KEY },
        "run_1",
        join(root, "logins"),
      );
    /** Runs the command in bash as a Bash command would, with `program` in place of `claude … -p …`. */
    const run = (
      command: string,
      program: string,
      env: Record<string, string> = {},
    ) => {
      const shell = command.replace(/claude .*-p …$/, program);
      return execFileSync("bash", ["-c", shell], {
        env: { PATH: process.env.PATH, ...env },
        encoding: "utf8",
      });
    };

    test("the credential is assigned by the shell ahead of env, so neither the command nor env's argv holds it", async () => {
      const { prefix } = await loginOf("oauth");
      const command = nestedClaude(prefix);
      expect(command).toMatch(
        /^CLAUDE_CODE_OAUTH_TOKEN="\$\(<'[^']+'\)" env -u /,
      );
      expect(command).not.toContain(TOKEN);
      // a shell function shadowing `env` gets exactly the arguments the real one would be run with
      const argv = run(
        `env() { printf '%s\\n' "$@"; }; ${command}`,
        "claude -p check",
      );
      expect(argv).toContain("CLAUDE_CODE_PROVIDER_MANAGED_BY_HOST=1\n");
      expect(argv).not.toContain(TOKEN);
    });

    test("a subscription token already in the command's env does not win over the run's own", async () => {
      const { prefix } = await loginOf("oauth");
      const command = nestedClaude(prefix);
      const env = { CLAUDE_CODE_OAUTH_TOKEN: "command-env-token" };
      const seen = run(command, "printenv CLAUDE_CODE_OAUTH_TOKEN", env);
      expect(seen).toBe(`${TOKEN}\n`);
    });

    test("the nested claude has kru's lead-contract hook off, whatever the command's env set the switch to", async () => {
      const { prefix } = await loginOf("oauth");
      for (const value of [undefined, "", "0"])
        expect(
          run(
            nestedClaude(prefix),
            "printenv KRU_NO_LEAD_GATE",
            value === undefined ? {} : { KRU_NO_LEAD_GATE: value },
          ),
        ).toBe("1\n");
    });

    test("the nested claude is handed flag settings that pin kru's lead gate off, as one shell word of JSON", async () => {
      const { prefix } = await loginOf("oauth");
      // a `claude` on PATH that prints each argument it was given on a line of its own
      const bin = join(root, "fake-bin");
      mkdirSync(bin, { recursive: true });
      writeFileSync(join(bin, "claude"), "#!/bin/sh\nprintf '%s\\n' \"$@\"\n");
      chmodSync(join(bin, "claude"), 0o755);
      const command = nestedClaude(prefix).replace(/…$/, "check");
      const out = execFileSync("bash", ["-c", command], {
        env: { PATH: `${bin}:${process.env.PATH}` },
        encoding: "utf8",
      });
      const argv = out.split("\n");
      const at = argv.indexOf("--settings");
      expect(at).toBeGreaterThanOrEqual(0);
      expect(JSON.parse(argv[at + 1] ?? "")).toEqual({
        env: { KRU_NO_LEAD_GATE: "1" },
      });
      expect(argv.slice(-3)).toEqual(["-p", "check", ""]);
    });

    test("on a subscription run the nested claude gets the run's token, never the project's ANTHROPIC_API_KEY, and no other project variable", async () => {
      const { prefix } = await loginOf("oauth");
      const seen = run(nestedClaude(prefix), "printenv", PROJECT_ENV);
      expect(seen).toMatch(
        new RegExp(`^CLAUDE_CODE_OAUTH_TOKEN=${TOKEN}$`, "m"),
      );
      expect(seen).toMatch(/^CLAUDE_CODE_PROVIDER_MANAGED_BY_HOST=1$/m);
      expect(seen).not.toContain("project-value-");
      for (const name of PROJECT_VARIABLES)
        expect(seen).not.toMatch(new RegExp(`^${name}=`, "m"));
    });

    test("on an API-key run there is no prefix, and the nested claude gets none of Sky's or the project's credentials", async () => {
      const { prefix } = await loginOf("api-key");
      expect(prefix).toBeUndefined();
      const seen = run(nestedClaude(prefix), "printenv", PROJECT_ENV);
      expect(seen).toMatch(/^CLAUDE_CODE_PROVIDER_MANAGED_BY_HOST=1$/m);
      expect(seen).not.toContain("project-value-");
      expect(seen).not.toContain(SKY_KEY);
      expect(seen).not.toMatch(/^CLAUDE_CODE_OAUTH_TOKEN=/m);
      expect(seen).not.toMatch(/^ANTHROPIC_/m);
    });
  });
});

test.each([
  [
    "the publish limit the longer",
    { approvalWaitMs: 60_000, publishWaitMs: 120 * 60_000 },
  ],
  [
    "the approval limit the longer",
    { approvalWaitMs: 120 * 60_000, publishWaitMs: 2 * 60_000 },
  ],
])(
  "the PreToolUse hook outlasts the longest wait, so a late approval still reaches the tool call, with %s",
  async (_, limits) => {
    const query = scripted([init, success]);
    const longestMs = Math.max(limits.approvalWaitMs, limits.publishWaitMs);
    await runSession(
      { ...config, ...limits },
      {
        query,
        post: recorder().post,
        signal: new AbortController().signal,
        awaitDecision: noDecision,
      },
    );
    const matchers = query.calls[0]?.options.hooks?.PreToolUse ?? [];
    expect(matchers).not.toHaveLength(0);
    for (const { timeout } of matchers) {
      // seconds; a call queued behind other waits needs several wait timeouts
      expect(timeout).toBeGreaterThanOrEqual((10 * longestMs) / 1000);
      // past 2^31-1 ms a Node timer fires at once; a tenth of that leaves room for drift in the SDK
      expect((timeout ?? 0) * 1000).toBeLessThan(2 ** 31 / 10);
    }
  },
);

test("a stop before setup ends the run without making the worktree or starting the session", async () => {
  const { posted, post } = recorder();
  const controller = new AbortController();
  controller.abort("SIGTERM");
  const query = scripted([init, success]);
  expect(
    await runSession(config, {
      query,
      post,
      signal: controller.signal,
      awaitDecision: noDecision,
    }),
  ).toBe(1);
  expect(query.calls).toHaveLength(0);
  expect(existsSync(join(config.worktreesDir, config.agentId))).toBe(false);
  expect(posted.at(-1)).toMatchObject({
    type: "run.failed",
    payload: { error: "interrupted by SIGTERM" },
  });
});

test.each([
  ["the whole wait, less the margin", 15 * 60_000, 0, 870],
  ["less what the runner has spent", 15 * 60_000, 60_000, 810],
  ["rounded up to a whole second", 31_500, 0, 2],
  ["at least 1 s with nothing left past the margin", 30_000, 0, 1],
  ["at least 1 s past the deadline", 60_000, 10 * 60_000, 1],
])("repoLockWaitS: %s", (_, launchDeadlineMs, elapsedMs, expected) => {
  expect(repoLockWaitS(launchDeadlineMs, elapsedMs)).toBe(expected);
});

const canFlock = spawnSync("flock", ["-V"]).status === 0;

describe.skipIf(!canFlock)(
  "a run queued behind another holding the repo lock",
  () => {
    let holder: ChildProcess | undefined;
    let stop: AbortController;
    beforeEach(() => {
      stop = new AbortController();
    });
    afterEach(() => {
      // a wait that outlived a failed assertion must not hold the lock or keep its flock queued
      stop.abort("test over");
      holder?.kill("SIGKILL");
      holder = undefined;
    });

    /** Takes the clone's repo lock in another process, held until the test ends. */
    const holdRepoLock = async () => {
      const lock = repoLockPath(config.repoDir);
      // one process owns the lock's fd, so killing it frees the lock
      holder = spawn(
        "sh",
        [
          "-c",
          'exec 9>"$1"; flock -x 9; echo held; exec sleep 3600',
          "_",
          lock,
        ],
        { stdio: ["ignore", "pipe", "ignore"] },
      );
      await new Promise<void>((resolve) =>
        holder?.stdout?.once("data", () => resolve()),
      );
      return lock;
    };

    /** Runs the session with the runner `elapsedMs` into its launch; the 1 s wait each case ends at is real. */
    const queuedRun = async (elapsedMs: number) => {
      const { posted, post } = recorder();
      const query = scripted([init, success]);
      const code = await runSession(config, {
        query,
        post,
        signal: stop.signal,
        awaitDecision: noDecision,
        elapsedMs: () => elapsedMs,
      });
      return { code, posted, query };
    };

    // a bound that ignored the elapsed time or the margin would wait minutes, past the test's timeout
    test("gives up on the lock with what is left of its launch, less the runner's own time and the margin", async () => {
      const lock = await holdRepoLock();
      const { code, posted, query } = await queuedRun(
        config.launchDeadlineMs - 30_000 - 500,
      );
      expect(code).toBe(1);
      expect(query.calls).toHaveLength(0);
      expect(existsSync(join(config.worktreesDir, config.agentId))).toBe(false);
      expect(posted).toHaveLength(1);
      expect(posted[0]).toMatchObject({
        type: "run.failed",
        payload: { error: expect.stringMatching(/^worktree setup failed: /) },
      });
      expect(posted[0]?.payload).toMatchObject({
        error: expect.stringContaining(
          `can't take the repo lock ${lock} within 1s:`,
        ),
      });
    }, 20_000);

    test("past its launch's deadline still gives the lock 1 s", async () => {
      const lock = await holdRepoLock();
      const { code, posted } = await queuedRun(config.launchDeadlineMs * 2);
      expect(code).toBe(1);
      expect(posted.at(-1)?.payload).toMatchObject({
        error: expect.stringContaining(
          `can't take the repo lock ${lock} within 1s:`,
        ),
      });
    }, 20_000);
  },
);

test("a new session passes no resume", async () => {
  const query = scripted([init, success]);
  await runSession(config, {
    query,
    post: recorder().post,
    signal: new AbortController().signal,
    awaitDecision: noDecision,
  });
  expect(query.calls[0]?.options.resume).toBeUndefined();
});

test("commits what the session left uncommitted on the agent branch", async () => {
  const query = scripted([init, success], (cwd) =>
    writeFileSync(join(cwd, "hello.txt"), "x\n"),
  );
  await runSession(config, {
    query,
    post: recorder().post,
    signal: new AbortController().signal,
    awaitDecision: noDecision,
  });
  const wt = join(root, "worktrees", "agt_1");
  expect(git(wt, "status", "--porcelain")).toBe("");
  expect(git(wt, "log", "-1", "--format=%s")).toBe("agent agt_1 run run_1");
  expect(git(wt, "rev-parse", "--abbrev-ref", "HEAD")).toBe("claude/agt_1");
});

test("an SDK error result posts run.failed with its errors and usage, still commits, and exits 1", async () => {
  const { posted, post } = recorder();
  const query = scripted(
    [
      init,
      {
        ...success,
        subtype: "error_max_turns",
        is_error: true,
        errors: ["hit max turns"],
        result: undefined,
      },
    ],
    (cwd) => writeFileSync(join(cwd, "partial.txt"), "x\n"),
  );
  const code = await runSession(config, {
    query,
    post,
    signal: new AbortController().signal,
    awaitDecision: noDecision,
  });
  expect(code).toBe(1);
  expect(posted.at(-1)).toEqual({
    runId: "run_1",
    type: "run.failed",
    payload: {
      error: "hit max turns",
      usage: {
        inputTokens: 115,
        outputTokens: 40,
        costUsd: 0.02,
        turns: 2,
        durationMs: 1235,
      },
      rollup: expect.any(Object),
    },
  });
  expect(git(join(root, "worktrees", "agt_1"), "status", "--porcelain")).toBe(
    "",
  );
});

test("an SDK that throws posts run.failed and exits 1", async () => {
  const { posted, post } = recorder();
  const query = scripted([
    init,
    new Error("Claude Code process exited with code 1"),
  ]);
  expect(
    await runSession(config, {
      query,
      post,
      signal: new AbortController().signal,
      awaitDecision: noDecision,
    }),
  ).toBe(1);
  expect(posted.at(-1)).toEqual({
    runId: "run_1",
    type: "run.failed",
    payload: {
      error: "Claude Code process exited with code 1",
      rollup: expect.any(Object),
    },
  });
});

test("a stream that ends without a result is a failure", async () => {
  const { posted, post } = recorder();
  expect(
    await runSession(config, {
      query: scripted([init]),
      post,
      signal: new AbortController().signal,
      awaitDecision: noDecision,
    }),
  ).toBe(1);
  expect(posted.at(-1)?.type).toBe("run.failed");
});

test("a worktree that can't be made fails the run before any session starts", async () => {
  const { posted, post } = recorder();
  const query = scripted([init, success]);
  const code = await runSession(
    { ...config, repoDir: join(root, "missing") },
    {
      query,
      post,
      signal: new AbortController().signal,
      awaitDecision: noDecision,
    },
  );
  expect(code).toBe(1);
  expect(query.calls).toHaveLength(0);
  expect(posted).toEqual([
    {
      runId: "run_1",
      type: "run.failed",
      payload: { error: expect.stringMatching(/worktree/) },
    },
  ]);
});

test("an abort mid-session posts run.failed naming the signal", async () => {
  const { posted, post } = recorder();
  const controller = new AbortController();
  const query = scripted([init, success]);
  const wrapped: QueryFn = (params) => {
    const inner = query(params);
    return (async function* () {
      for await (const m of inner) {
        yield m;
        // the SDK rejects its stream once its abortController fires
        controller.abort("SIGTERM");
        throw new Error("Claude Code process aborted by user");
      }
    })();
  };
  expect(
    await runSession(config, {
      query: wrapped,
      post,
      signal: controller.signal,
      awaitDecision: noDecision,
    }),
  ).toBe(1);
  expect(posted.at(-1)).toEqual({
    runId: "run_1",
    type: "run.failed",
    payload: { error: "interrupted by SIGTERM", rollup: expect.any(Object) },
  });
});

/**
 * Live resources once handles closed earlier have finished closing: libuv runs close
 * callbacks after the check phase, so the second `setImmediate` lands past them.
 */
async function liveResources() {
  await setImmediate();
  await setImmediate();
  return process.getActiveResourcesInfo().filter((r) => r !== "TTYWrap");
}

/** What `after` holds beyond `before`; a sky timer that fired meanwhile is not a leak. */
function added(before: string[], after: string[]) {
  const unmatched = [...before];
  return after.filter((r) => {
    const i = unmatched.indexOf(r);
    if (i === -1) return true;
    unmatched.splice(i, 1);
    return false;
  });
}

test("leaves no child process or other handle behind", async () => {
  const before = await liveResources();
  await runSession(config, {
    query: scripted([init, success], (cwd) =>
      writeFileSync(join(cwd, "a.txt"), "a\n"),
    ),
    post: recorder().post,
    signal: new AbortController().signal,
    awaitDecision: noDecision,
  });
  expect(added(before, await liveResources())).toEqual([]);
});

type DecisionReply = (requestId: string) => Promise<Response> | Response;

/** The API's two internal routes: events land in `sent`; each decision poll is answered by the next reply, the last one repeating. */
function api(...replies: DecisionReply[]) {
  const sent: RunnerEventPost[] = [];
  const polls: { auth: string | null; requestId: string }[] = [];
  server.use(
    http.post("https://api.test/internal/events", async ({ request }) => {
      sent.push((await request.json()) as RunnerEventPost);
      return HttpResponse.json({ id: "evt_1" }, { status: 201 });
    }),
    http.get(
      "https://api.test/internal/runs/run_1/requests/:requestId",
      ({ request, params }) => {
        const requestId = String(params.requestId);
        polls.push({ auth: request.headers.get("authorization"), requestId });
        const reply = replies[Math.min(polls.length, replies.length) - 1];
        return reply?.(requestId) ?? new HttpResponse(null, { status: 500 });
      },
    ),
  );
  const deps = {
    post: createPoster({
      apiBaseUrl: "https://api.test",
      agentToken: "agent-secret",
      warn: () => {},
      sleep: async () => {},
    }),
    awaitDecision: createDecisionWaiter({
      apiBaseUrl: "https://api.test",
      agentToken: "agent-secret",
      runId: "run_1",
      sleep: async () => {},
    }),
    signal: new AbortController().signal,
  };
  return { sent, polls, deps };
}

const pending: DecisionReply = () => HttpResponse.json({ status: "pending" });
const decided =
  (decision: object): DecisionReply =>
  (requestId) =>
    HttpResponse.json({
      status: "decided",
      decision: { requestId, ...decision },
    });

const gitPush = {
  tool_name: "Bash",
  tool_input: { command: "git push origin main", description: "Push" },
  tool_use_id: "t1",
};
/** What the gate answers a call a person approved: an explicit allow, past Claude Code's own checks. */
const approved = {
  continue: true,
  hookSpecificOutput: {
    hookEventName: "PreToolUse",
    permissionDecision: "allow",
  },
};
/** Fires PreToolUse for `gitPush` whatever the hook answers. */
const firePush: Step = async (options) =>
  void (await fire(options, "PreToolUse", gitPush));

test("a held tool call posts approval waiting, polls past pending, and an approval lets the tool run", async () => {
  const { sent, polls, deps } = api(pending, decided({ decision: "approve" }));
  let answers: unknown[] = [];
  const query = scripted([
    init,
    async (options: Options) => {
      answers = await fire(options, "PreToolUse", gitPush);
    },
    success,
  ]);
  const code = await runSession(
    { ...config, approvalPolicy: ["Bash(git push:*)"] },
    { ...deps, query },
  );
  expect(code).toBe(0);
  expect(answers).toEqual([approved]);
  const waiting = sent.find((e) => e.type === "run.waiting");
  expect(waiting).toEqual({
    runId: "run_1",
    type: "run.waiting",
    payload: {
      request: {
        kind: "approval",
        requestId: expect.stringMatching(/^req_[0-9A-Za-z]+$/),
        toolName: "Bash",
        toolSummary: "git push origin main",
        toolInput: JSON.stringify(gitPush.tool_input),
      },
    },
  });
  const requestId =
    waiting?.type === "run.waiting" ? waiting.payload.request.requestId : "";
  expect(polls).toEqual([
    { auth: "Bearer agent-secret", requestId },
    { auth: "Bearer agent-secret", requestId },
  ]);
  expect(sent.map((e) => e.type)).toEqual([
    "run.started",
    "claude.PreToolUse",
    "run.waiting",
    "run.finished",
  ]);
});

test("a held call's input past the stored cap posts up to the redaction margin, so the API redacts before it cuts", async () => {
  const { sent, deps } = api(decided({ decision: "approve" }));
  const longPush = {
    ...gitPush,
    tool_input: {
      command: `git push origin main ${"x".repeat(TOOL_INPUT_POST_MAX)}`,
    },
  };
  const query = scripted([
    init,
    async (options: Options) =>
      void (await fire(options, "PreToolUse", longPush)),
    success,
  ]);
  await runSession(
    { ...config, approvalPolicy: ["Bash(git push:*)"] },
    { ...deps, query },
  );
  const waiting = sent.find((e) => e.type === "run.waiting");
  const request =
    waiting?.type === "run.waiting" ? waiting.payload.request : undefined;
  expect(request?.kind === "approval" && request.toolInput).toBe(
    JSON.stringify(longPush.tool_input).slice(0, TOOL_INPUT_POST_MAX),
  );
});

test("an approval with a reason lets the tool run the same, and hands Claude the reason as a note", async () => {
  const { deps } = api(decided({ decision: "approve", reason: "fine, once" }));
  let answers: unknown[] = [];
  const query = scripted([
    init,
    async (options: Options) => {
      answers = await fire(options, "PreToolUse", gitPush);
    },
    success,
  ]);
  await runSession(
    { ...config, approvalPolicy: ["Bash(git push:*)"] },
    { ...deps, query },
  );
  expect(answers).toEqual([
    {
      continue: true,
      hookSpecificOutput: {
        hookEventName: "PreToolUse",
        permissionDecision: "allow",
        additionalContext:
          "The person who approved this tool call noted: fine, once",
      },
    },
  ]);
});

test("an approved hold on Claude's question adds no allow, so canUseTool still takes the person's answer", async () => {
  const { sent, deps } = api(
    decided({ decision: "approve" }),
    decided({ decision: "answer", answer: "SQLite" }),
  );
  let answers: unknown[] = [];
  let permission: unknown;
  const query = scripted([
    init,
    async (options: Options) => {
      answers = await fire(options, "PreToolUse", {
        tool_name: "AskUserQuestion",
        tool_input: { questions },
        tool_use_id: "q1",
      });
      permission = await options.canUseTool?.(
        "AskUserQuestion",
        { questions },
        {
          signal: new AbortController().signal,
          toolUseID: "q1",
          requestId: "perm_1",
        },
      );
    },
    success,
  ]);
  await runSession(
    { ...config, approvalPolicy: ["AskUserQuestion"] },
    { ...deps, query },
  );
  expect(answers).toEqual([{ continue: true }]);
  expect(permission).toEqual({
    behavior: "allow",
    updatedInput: { questions, answers: { "Which database?": "SQLite" } },
  });
  expect(
    sent.flatMap((e) =>
      e.type === "run.waiting" ? [e.payload.request.kind] : [],
    ),
  ).toEqual(["approval", "question"]);
});

test("an approved hold on Claude's question with a reason hands Claude the note and still adds no allow", async () => {
  const { deps } = api(
    decided({ decision: "approve", reason: "ask away" }),
    decided({ decision: "answer", answer: "SQLite" }),
  );
  let answers: unknown[] = [];
  let permission: unknown;
  const query = scripted([
    init,
    async (options: Options) => {
      answers = await fire(options, "PreToolUse", {
        tool_name: "AskUserQuestion",
        tool_input: { questions },
        tool_use_id: "q1",
      });
      permission = await options.canUseTool?.(
        "AskUserQuestion",
        { questions },
        {
          signal: new AbortController().signal,
          toolUseID: "q1",
          requestId: "perm_1",
        },
      );
    },
    success,
  ]);
  await runSession(
    { ...config, approvalPolicy: ["AskUserQuestion"] },
    { ...deps, query },
  );
  expect(answers).toEqual([
    {
      continue: true,
      hookSpecificOutput: {
        hookEventName: "PreToolUse",
        additionalContext:
          "The person who approved this tool call noted: ask away",
      },
    },
  ]);
  expect(permission).toEqual({
    behavior: "allow",
    updatedInput: { questions, answers: { "Which database?": "SQLite" } },
  });
});

test("a read-only Bash command runs without an approval request even under a bare Bash policy", async () => {
  const { sent, deps } = api();
  let answers: unknown[] = [];
  const query = scripted([
    init,
    async (options: Options) => {
      answers = await fire(options, "PreToolUse", {
        ...gitPush,
        tool_input: { command: "git status" },
      });
    },
    success,
  ]);
  const code = await runSession(
    { ...config, approvalPolicy: ["Bash"] },
    { ...deps, query },
  );
  expect(code).toBe(0);
  expect(answers).toEqual([{ continue: true }]);
  expect(sent.map((e) => e.type)).not.toContain("run.waiting");
});

/**
 * Fires one Bash PreToolUse per call under a bare `Bash` policy, approving whatever is held, and
 * returns the commands that waited for approval and the runner's log lines.
 */
async function bareBashRun(
  calls: (worktree: string) => { command: string; cwd?: string }[],
  autoApprove = config.autoApprove,
  sessionEnv: Record<string, string> = {},
  storeHome?: string,
) {
  const { sent, deps } = api(decided({ decision: "approve" }));
  const warned: string[] = [];
  const query = scripted([
    init,
    async (options: Options) => {
      for (const [i, { command, cwd }] of calls(options.cwd ?? "").entries())
        await fire(options, "PreToolUse", {
          tool_name: "Bash",
          tool_input: { command },
          tool_use_id: `t${i + 1}`,
          ...(cwd !== undefined && { cwd }),
        });
    },
    success,
  ]);
  const code = await runSession(
    { ...config, approvalPolicy: ["Bash"], autoApprove, sessionEnv, storeHome },
    { ...deps, query, warn: (line) => warned.push(line) },
  );
  const held = sent.flatMap((e) =>
    e.type === "run.waiting" && e.payload.request.kind === "approval"
      ? [e.payload.request.toolSummary]
      : [],
  );
  return { code, held, warned, sent };
}

test("a relative path that leaves the worktree still asks under a bare Bash policy", async () => {
  const { held } = await bareBashRun(() => [
    { command: "cat ../x" },
    { command: "cat README" },
  ]);
  expect(held).toEqual(["cat ../x"]);
});

test("relative paths resolve against the shell's cwd from the hook, not the worktree root", async () => {
  const { held } = await bareBashRun((worktree) => [
    // an earlier `cd` left the shell in the clone, outside the worktree
    { command: "cat README", cwd: join(root, "repo") },
    { command: "cat ../README", cwd: join(worktree, "sub") },
  ]);
  expect(held).toEqual(["cat README"]);
});

test("a symlink in the worktree that leads outside it still asks", async () => {
  const { held } = await bareBashRun((worktree) => {
    symlinkSync(join(root, "repo", "README"), join(worktree, "link"));
    return [{ command: "cat link" }];
  });
  expect(held).toEqual(["cat link"]);
});

describe("reads of the plugin cache, the kru store and the repo's skill files", () => {
  // resolved, so the absolute commands below sit under the roots the checker builds from HOME
  // where the tmpdir is behind a symlink
  const spriteHome = () => join(realpathSync(root), "sprite-home");

  /** A home laid out as the sprite's, with the session env's HOME pointing at it. */
  const layout = (worktree: string) => {
    const home = spriteHome();
    const skill = join(
      home,
      ".claude/plugins/cache/kru/kru/0.213.0/skills/lead/SKILL.md",
    );
    mkdirSync(dirname(skill), { recursive: true });
    writeFileSync(skill, "Step 3\n");
    mkdirSync(join(home, ".kru/audit"), { recursive: true });
    writeFileSync(join(home, ".kru/audit/run.jsonl"), "{}\n");
    const plan = join(home, ".kru/management/design-system/plan/slug");
    mkdirSync(plan, { recursive: true });
    writeFileSync(join(plan, "brief.md"), "plan\n");
    writeFileSync(join(home, ".claude/.credentials.json"), "{}\n");
    writeFileSync(join(home, ".claude/settings.json"), "{}\n");
    mkdirSync(join(worktree, ".claude/skills/registry-release"), {
      recursive: true,
    });
    writeFileSync(
      join(worktree, ".claude/skills/registry-release/SKILL.md"),
      "skill\n",
    );
    writeFileSync(join(worktree, ".claude/settings.local.json"), "{}\n");
    mkdirSync(join(worktree, "packages/ui/src/components"), {
      recursive: true,
    });
    writeFileSync(
      join(worktree, "packages/ui/src/components/image.tsx"),
      "export {};\n",
    );
    return { home, skill };
  };

  test("four reads that stopped for a person now run", async () => {
    let paths: ReturnType<typeof layout> | undefined;
    const { held, warned } = await bareBashRun(
      (worktree) => {
        paths = layout(worktree);
        const { home, skill } = paths;
        return [
          {
            command:
              "cat .claude/skills/registry-release/SKILL.md && cat packages/ui/src/components/image.tsx",
          },
          {
            command: `grep -n 'Step 3' -A 200 ${skill} | head -300`,
          },
          { command: `cat ${home}/.kru/audit/run.jsonl | head -c 400000` },
          {
            command:
              "cat ~/.kru/management/design-system/plan/slug/brief.md && git diff f4d7ee9 --stat",
          },
        ];
      },
      undefined,
      { HOME: spriteHome() },
      ".kru",
    );
    expect(held).toEqual([]);
    expect(warned).toHaveLength(4);
  });

  test("the login, settings, secrets and links out of the two roots still ask", async () => {
    const asked = [
      "cat ~/.claude/.credentials.json",
      "cat ~/.claude/settings.json",
      "cat ~/.claude/plugins/../.credentials.json",
      "cat ~/.kru/../.ssh/id_rsa",
      "cat ~/.kru/to-outside",
      "cat ~/.kru/to-secret",
      "cat ~/.claude/plugins/cache/to-outside",
      "cat .claude/settings.local.json",
      "cat ~root/x",
      "ls x=~/y",
      'cat "~/x"',
      "cat x > ~/.kru/y",
    ];
    const { held } = await bareBashRun(
      (worktree) => {
        const { home } = layout(worktree);
        symlinkSync(
          join(worktree, "packages/ui/src/components/image.tsx"),
          join(home, ".kru/to-outside"),
        );
        symlinkSync(
          join(home, ".claude/.credentials.json"),
          join(home, ".kru/to-secret"),
        );
        symlinkSync(
          join(home, ".claude/settings.json"),
          join(home, ".claude/plugins/cache/to-outside"),
        );
        return asked.map((command) => ({ command }));
      },
      undefined,
      { HOME: spriteHome() },
      ".kru",
    );
    expect(held).toEqual(asked);
  });
});

test("an auto-approved call is logged by its tool use id; held and unheld calls are not", async () => {
  const { held, warned } = await bareBashRun(() => [
    { command: "git status" },
    { command: "git push origin main" },
  ]);
  expect(held).toEqual(["git push origin main"]);
  expect(warned).toEqual([
    "runner: auto-approved Bash call t1 without an approval request",
  ]);
});

test("an auto-approved Bash call's claude.PreToolUse says it was auto-approved and why; a held call's carries no note", async () => {
  const { sent } = await bareBashRun(() => [
    { command: "git status" },
    { command: "git push origin main" },
  ]);
  const pre = sent.flatMap((event) =>
    event.type === "claude.PreToolUse" ? [event.payload] : [],
  );
  expect(pre.map((p) => p.toolUseId)).toEqual(["t1", "t2"]);
  expect(pre[0]?.autoApproved).toEqual({
    verdict: "approved",
    reason: "the command is on the default auto-approve list",
  });
  expect(pre[1]).not.toHaveProperty("autoApproved");
  // an event the API's schema takes, which an older client reads as its other PreToolUse events
  for (const event of sent) RunnerEventPost.parse({ ...event, runId: "run_1" });
});

test("a policy that doesn't hold Bash lets every call run and notes none of them", async () => {
  const { sent, deps } = api(decided({ decision: "approve" }));
  const query = scripted([
    init,
    async (options: Options) => {
      await fire(options, "PreToolUse", {
        tool_name: "Bash",
        tool_input: { command: "git status" },
        tool_use_id: "t1",
      });
    },
    success,
  ]);
  await runSession({ ...config, approvalPolicy: [] }, { ...deps, query });
  const pre = sent.flatMap((event) =>
    event.type === "claude.PreToolUse" ? [event.payload] : [],
  );
  expect(pre).toHaveLength(1);
  expect(pre[0]).not.toHaveProperty("autoApproved");
});

const PUBLISH_CALL = `${process.execPath} ${process.argv[1]} publish --title T`;

const waitingSummaries = (sent: RunnerEventPost[]) =>
  sent.flatMap((e) =>
    e.type === "run.waiting" && e.payload.request.kind === "approval"
      ? [e.payload.request.toolSummary]
      : [],
  );
const preToolUse = (sent: RunnerEventPost[]) =>
  sent.flatMap((e) => (e.type === "claude.PreToolUse" ? [e.payload] : []));

test("the agent's plain publish call asks nothing as a Bash call, because the runner opens its own approval; the same words chained still ask", async () => {
  const { sent, deps } = api(decided({ decision: "approve" }));
  const query = scripted([
    init,
    async (options: Options) => {
      for (const [i, command] of [
        PUBLISH_CALL,
        `${PUBLISH_CALL} && echo done`,
        `${PUBLISH_CALL.replace(" publish ", " sync ")}`,
      ].entries())
        await fire(options, "PreToolUse", {
          tool_name: "Bash",
          tool_input: { command },
          tool_use_id: `t${i + 1}`,
        });
    },
    success,
  ]);
  await runSession(
    { ...config, approvalPolicy: ["Bash"] },
    { ...deps, query, connector: { GITHUB_CONNECTOR: "conn_123" } },
  );
  expect(waitingSummaries(sent)).toEqual([`${PUBLISH_CALL} && echo done`]);
  const pre = preToolUse(sent);
  expect(pre.map((p) => p.autoApproved?.verdict)).toEqual([
    "broker",
    undefined,
    "broker",
  ]);
  expect(pre[0]?.autoApproved?.reason).toContain("opens its own approval");
});

test("the agent's plain fetch call asks nothing and gets a token of its own, because the runner asks no approval for it; the same words chained still ask", async () => {
  const FETCH_CALL = `${process.execPath} ${process.argv[1]} fetch sync/upstream`;
  const { sent, deps } = api(decided({ decision: "approve" }));
  const tokens: (string | undefined)[] = [];
  const query = scripted([
    init,
    async (options: Options) => {
      for (const [i, command] of [
        FETCH_CALL,
        `${FETCH_CALL} && echo done`,
      ].entries())
        tokens.push(await callWithToken(options, command, `t${i + 1}`));
    },
    success,
  ]);
  await runSession(
    { ...config, approvalPolicy: ["Bash"] },
    { ...deps, query, connector: { GITHUB_CONNECTOR: "conn_123" } },
  );
  expect(waitingSummaries(sent)).toEqual([`${FETCH_CALL} && echo done`]);
  const pre = preToolUse(sent);
  expect(pre.map((p) => p.autoApproved?.verdict)).toEqual([
    "broker",
    undefined,
  ]);
  expect(pre[0]?.autoApproved?.reason).toContain("so it asks no approval");
  expect(tokens[0]).toMatch(/^[0-9a-f]{32}$/);
  expect(tokens[1]).toBeUndefined();
});

test("with no connector there is no broker, and the same call asks like any command", async () => {
  const { sent, deps } = api(decided({ decision: "approve" }));
  const query = scripted([
    init,
    async (options: Options) => {
      await fire(options, "PreToolUse", {
        tool_name: "Bash",
        tool_input: { command: PUBLISH_CALL },
        tool_use_id: "t1",
      });
    },
    success,
  ]);
  await runSession({ ...config, approvalPolicy: ["Bash"] }, { ...deps, query });
  expect(waitingSummaries(sent)).toEqual([PUBLISH_CALL]);
  expect(preToolUse(sent)[0]).not.toHaveProperty("autoApproved");
});

/** What the runner's broker answers one request, over the socket the session's commands are given. */
const askBroker = (options: Options, request: object) =>
  new Promise<string>((resolve, reject) => {
    const socket = net.createConnection(String(options.env?.SKY_BROKER_SOCKET));
    let received = "";
    socket.setEncoding("utf8");
    socket.on("connect", () => socket.write(`${JSON.stringify(request)}\n`));
    socket.on("data", (chunk: string) => {
      received += chunk;
    });
    socket.on("error", reject);
    socket.on("close", () => resolve(received));
  });

const SYNC_CALL = PUBLISH_CALL.replace(" publish ", " sync ");

/** The one-time token the gate put in front of an agent's own call: the answer's rewritten command starts with it. */
const tokenOf = (answer: unknown) => {
  const updated = (
    answer as {
      hookSpecificOutput?: { updatedInput?: { command?: string } };
    }
  ).hookSpecificOutput?.updatedInput?.command;
  return /^SKY_BROKER_TOKEN=([0-9a-f]{32}) /.exec(updated ?? "")?.[1];
};

/** Fires the PreToolUse of `command` as the agent's call `toolUseId`, and returns the token the gate handed it. */
const callWithToken = async (
  options: Options,
  command: string,
  toolUseId: string,
) => {
  const [answer] = await fire(options, "PreToolUse", {
    tool_name: "Bash",
    tool_input: { command },
    tool_use_id: toolUseId,
  });
  return tokenOf(answer);
};

test("the gate puts a one-time token in front of the agent's own plain publish or sync call, whatever the policy holds, and in front of no other command", async () => {
  for (const approvalPolicy of [[], ["Bash"]]) {
    const { deps } = api(decided({ decision: "approve" }));
    const tokens: (string | undefined)[] = [];
    const query = scripted([
      init,
      async (options: Options) => {
        for (const [i, command] of [
          PUBLISH_CALL,
          SYNC_CALL,
          PUBLISH_CALL,
          `${PUBLISH_CALL} && echo done`,
          `env X=1 ${PUBLISH_CALL}`,
          "git status",
        ].entries())
          tokens.push(await callWithToken(options, command, `t${i + 1}`));
      },
      success,
    ]);
    await runSession(
      { ...config, approvalPolicy },
      { ...deps, query, connector: { GITHUB_CONNECTOR: "conn_123" } },
    );
    expect(
      tokens.slice(0, 3).every((t) => /^[0-9a-f]{32}$/.test(t ?? "")),
    ).toBe(true);
    // each call has a token of its own
    expect(new Set(tokens.slice(0, 3)).size).toBe(3);
    expect(tokens.slice(3)).toEqual([undefined, undefined, undefined]);
  }
});

test("the agent's own call keeps its other input, and runs in the foreground, where its token lasts until it asks", async () => {
  const { deps } = api(decided({ decision: "approve" }));
  let updated: Record<string, unknown> | undefined;
  const query = scripted([
    init,
    async (options: Options) => {
      const [answer] = await fire(options, "PreToolUse", {
        tool_name: "Bash",
        tool_input: {
          command: PUBLISH_CALL,
          timeout: 600_000,
          description: "Publish",
          run_in_background: true,
        },
        tool_use_id: "t1",
      });
      updated = (
        answer as {
          hookSpecificOutput?: { updatedInput?: Record<string, unknown> };
        }
      ).hookSpecificOutput?.updatedInput;
    },
    success,
  ]);
  await runSession(config, {
    ...deps,
    query,
    connector: { GITHUB_CONNECTOR: "conn_123" },
  });
  expect(updated).toMatchObject({
    timeout: 600_000,
    description: "Publish",
    run_in_background: false,
  });
  expect(String(updated?.command)).toMatch(/^SKY_BROKER_TOKEN=[0-9a-f]{32} /);
});

test("a request with no token, or whose call has ended, is refused at once by the session's broker: no approval, no event for a person", async () => {
  const { sent, deps } = api(decided({ decision: "approve" }));
  const replies: string[] = [];
  const query = scripted([
    init,
    async (options: Options) => {
      replies.push(await askBroker(options, { op: "sync" }));
      replies.push(
        await askBroker(options, { op: "sync", token: "0".repeat(32) }),
      );
      const token = await callWithToken(options, SYNC_CALL, "t1");
      // the call ends; its token serves nothing more
      await fire(options, "PostToolUse", {
        tool_name: "Bash",
        tool_input: { command: SYNC_CALL },
        tool_response: "",
        tool_use_id: "t1",
      });
      replies.push(await askBroker(options, { op: "sync", token }));
    },
    success,
  ]);
  await runSession(
    { ...config, approvalPolicy: [] },
    { ...deps, query, connector: { GITHUB_CONNECTOR: "conn_123" } },
  );
  expect(replies).toHaveLength(3);
  for (const reply of replies) expect(reply).toContain("refused");
  expect(waitingSummaries(sent)).toEqual([]);
  expect(
    sent.filter((e) => e.type === "run.waiting" || e.type === "runner.warning"),
  ).toEqual([]);
});

test("a sync asked of the session's broker opens exactly one approval, a Sync request the inbox reads like a held call", async () => {
  const { sent, deps } = api(decided({ decision: "approve" }));
  let reply = "";
  const query = scripted([
    init,
    async (options: Options) => {
      const token = await callWithToken(options, SYNC_CALL, "t1");
      reply = await askBroker(options, { op: "sync", token });
    },
    success,
  ]);
  await runSession(
    { ...config, approvalPolicy: [] },
    { ...deps, query, connector: { GITHUB_CONNECTOR: "conn_123" } },
  );
  const requests = sent.flatMap((e) =>
    e.type === "run.waiting" ? [e.payload.request] : [],
  );
  expect(requests).toHaveLength(1);
  expect(requests[0]).toMatchObject({ kind: "approval", toolName: "Sync" });
  // approved, so the runner went on to sync, which this test's origin can't do
  expect(reply).toContain('"t":"exit"');
  expect(reply).toContain("origin is not a GitHub repo");
});

const BARE_REST = `${process.argv[1]} publish --title 'Add "widgets" & more' --body @/tmp/b.md`;

test("a call that begins with the bare word node gets a token and runs on the runner's own node, its arguments untouched", async () => {
  const { sent, deps } = api(decided({ decision: "approve" }));
  const commands: (string | undefined)[] = [];
  const query = scripted([
    init,
    async (options: Options) => {
      for (const [i, command] of [
        `node ${BARE_REST}`,
        `node ${process.argv[1]} sync`,
        `node ${BARE_REST} | cat`,
        `env node ${BARE_REST}`,
        `./node ${BARE_REST}`,
        `/tmp/node ${BARE_REST}`,
      ].entries()) {
        const [answer] = await fire(options, "PreToolUse", {
          tool_name: "Bash",
          tool_input: { command },
          tool_use_id: `t${i + 1}`,
        });
        commands.push(
          (
            answer as {
              hookSpecificOutput?: { updatedInput?: { command?: string } };
            }
          ).hookSpecificOutput?.updatedInput?.command,
        );
      }
    },
    success,
  ]);
  await runSession(
    { ...config, approvalPolicy: ["Bash"] },
    { ...deps, query, connector: { GITHUB_CONNECTOR: "conn_123" } },
  );
  const token = /^SKY_BROKER_TOKEN=[0-9a-f]{32} /;
  expect(commands[0]).toMatch(token);
  expect(commands[1]).toMatch(token);
  const rest = (c: string | undefined) => c?.replace(token, "");
  expect(rest(commands[0])).toBe(`${process.execPath} ${BARE_REST}`);
  expect(rest(commands[1])).toBe(`${process.execPath} ${process.argv[1]} sync`);
  expect(commands.slice(2)).toEqual([
    undefined,
    undefined,
    undefined,
    undefined,
  ]);
  // the four that are not the agent's own call ask like any command
  expect(waitingSummaries(sent)).toHaveLength(4);
});

test("a bare node call's token serves one request, like the full-path form's", async () => {
  const { deps } = api(decided({ decision: "approve" }));
  const replies: string[] = [];
  const query = scripted([
    init,
    async (options: Options) => {
      const token = await callWithToken(
        options,
        `node ${process.argv[1]} sync`,
        "t1",
      );
      replies.push(await askBroker(options, { op: "sync", token }));
      replies.push(await askBroker(options, { op: "sync", token }));
    },
    success,
  ]);
  await runSession(
    { ...config, approvalPolicy: [] },
    { ...deps, query, connector: { GITHUB_CONNECTOR: "conn_123" } },
  );
  expect(replies[0]).toContain("origin is not a GitHub repo");
  expect(replies[1]).toContain("refused");
});

test("a runner that can't confirm its seal refuses a publish asked of its broker, and posts a runner.warning", async () => {
  const { sent, deps } = api(decided({ decision: "approve" }));
  let reply = "";
  // the check at the session's start passes; the one the request makes does not
  const check = vi
    .fn<() => string | undefined>()
    .mockReturnValueOnce(undefined)
    .mockReturnValue(
      "the kernel lets the repo's commands read Claude's environment",
    );
  const query = scripted([
    init,
    async (options: Options) => {
      const token = await callWithToken(options, PUBLISH_CALL, "t1");
      reply = await askBroker(options, { op: "publish", title: "T", token });
    },
    success,
  ]);
  await runSession(
    { ...config, approvalPolicy: [] },
    {
      ...deps,
      query,
      connector: { GITHUB_CONNECTOR: "conn_123" },
      seal: { ...TEST_SEAL, check },
    },
  );
  expect(reply).toContain("sky publish refused");
  expect(waitingSummaries(sent)).toEqual([]);
  const warnings = sent.flatMap((e) =>
    e.type === "runner.warning" ? [e.payload.message] : [],
  );
  expect(warnings.some((m) => m.startsWith("sky publish refused"))).toBe(true);
});

test("an auto-approve check that throws holds the call for approval", async () => {
  const broken = {
    defaults: true,
    commands: 1,
  } as unknown as Config["autoApprove"];
  const { code, held, warned } = await bareBashRun(
    () => [{ command: "git status" }],
    broken,
  );
  expect(code).toBe(0);
  expect(held).toEqual(["git status"]);
  expect(warned).toEqual([]);
});

test("a long approval summary reaches run.waiting whole, for the API to redact before it trims", async () => {
  const { sent, deps } = api(decided({ decision: "approve" }));
  const command = `git push ${"x".repeat(5000)}`;
  const query = scripted([
    init,
    async (options: Options) =>
      void (await fire(options, "PreToolUse", {
        ...gitPush,
        tool_input: { command },
      })),
    success,
  ]);
  await runSession(
    { ...config, approvalPolicy: ["Bash(git push:*)"] },
    { ...deps, query },
  );
  const waiting = sent.find((e) => e.type === "run.waiting");
  expect(
    waiting?.type === "run.waiting" &&
      waiting.payload.request.kind === "approval" &&
      waiting.payload.request.toolSummary,
  ).toBe(command);
});

test("a denial blocks the tool and hands Claude the reason", async () => {
  const { deps } = api(decided({ decision: "deny", reason: "open a PR" }));
  let answers: unknown[] = [];
  const query = scripted([
    init,
    async (options: Options) => {
      answers = await fire(options, "PreToolUse", gitPush);
    },
    success,
  ]);
  await runSession(
    { ...config, approvalPolicy: ["Bash(git push:*)"] },
    { ...deps, query },
  );
  expect(answers).toEqual([
    {
      continue: true,
      hookSpecificOutput: {
        hookEventName: "PreToolUse",
        permissionDecision: "deny",
        permissionDecisionReason: "open a PR",
      },
    },
  ]);
});

/** The tool result Claude Code sends back for call `id`: an error, as a refused or failed call's is. */
const errorResult = (id: string, content: unknown) => ({
  type: "user",
  session_id: "sess-new",
  parent_tool_use_id: null,
  message: {
    role: "user",
    content: [
      { type: "tool_result", tool_use_id: id, content, is_error: true },
    ],
  },
});
const pluginRefusal =
  "PreToolUse:Bash hook error: [bash gate.sh]: load the lead contract first";

test("an approved call Claude Code turns down after the gate, with no Post hook, is posted as a warning naming the tool, its id and Claude Code's message", async () => {
  const { sent, deps } = api(decided({ decision: "approve" }));
  const warned: string[] = [];
  const query = scripted([
    init,
    firePush,
    errorResult("t1", pluginRefusal),
    success,
  ]);
  await runSession(
    { ...config, approvalPolicy: ["Bash(git push:*)"] },
    { ...deps, query, warn: (line) => warned.push(line) },
  );
  const message = `Claude Code turned down Bash call t1 after the runner let it through: ${pluginRefusal}`;
  expect(sent.filter((e) => e.type === "runner.warning")).toEqual([
    { runId: "run_1", type: "runner.warning", payload: { message } },
  ]);
  expect(warned).toEqual([`runner: ${message}`]);
});

test("an error result for a call that failed through PostToolUseFailure posts no warning", async () => {
  const { sent, deps } = api();
  const query = scripted([
    init,
    hook("PreToolUse", { ...gitPush, tool_input: { command: "false" } }),
    hook("PostToolUseFailure", {
      ...gitPush,
      tool_input: { command: "false" },
      error: "Exit code 1",
    }),
    errorResult("t1", "Exit code 1"),
    success,
  ]);
  await runSession(
    { ...config, approvalPolicy: ["Bash(git push:*)"] },
    { ...deps, query },
  );
  expect(sent.map((e) => e.type)).toContain("claude.PostToolUseFailure");
  expect(sent.map((e) => e.type)).not.toContain("runner.warning");
});

test("an error result for a call the gate denied posts no warning", async () => {
  const { sent, deps } = api(decided({ decision: "deny", reason: "no" }));
  const query = scripted([init, firePush, errorResult("t1", "no"), success]);
  await runSession(
    { ...config, approvalPolicy: ["Bash(git push:*)"] },
    { ...deps, query },
  );
  expect(sent.map((e) => e.type)).toContain("run.waiting");
  expect(sent.map((e) => e.type)).not.toContain("runner.warning");
});

test.each([
  ["the SDK's refusal text", REFUSAL_CANCEL],
  ["its session-ended text for a call", SESSION_ENDED_CALL],
  ["its session-ended text for a request", SESSION_ENDED_REQUEST],
  ["text blocks", [{ type: "text", text: REFUSAL_CANCEL }]],
])(
  "an approved call the SDK cancelled with %s posts no warning of any kind",
  async (_name, content) => {
    const { sent, deps } = api(decided({ decision: "approve" }));
    const warned: string[] = [];
    const query = scripted([
      init,
      firePush,
      errorResult("t1", content),
      success,
    ]);
    await runSession(
      { ...config, approvalPolicy: ["Bash(git push:*)"] },
      { ...deps, query, warn: (line) => warned.push(line) },
    );
    expect(sent.filter((e) => e.type === "runner.warning")).toEqual([]);
    expect(warned).toEqual([]);
  },
);

test.each([
  [
    "a streaming fallback discarded it",
    "<tool_use_error>Error: Streaming fallback - tool execution discarded</tool_use_error>",
  ],
  [
    "Claude ended the conversation",
    "<tool_use_error>Cancelled: Claude ended the conversation</tool_use_error>",
  ],
  [
    "Claude Code skipped it beside another call's denial",
    "[Tool call skipped: the turn was stopped before this call ran, by the check whose denial is on another call in this batch. Nothing refused this call and it had no effects; re-run it if still needed.]",
  ],
])(
  "an approved call Claude Code dropped because %s posts no warning of any kind",
  async (_name, content) => {
    const { sent, deps } = api(decided({ decision: "approve" }));
    const warned: string[] = [];
    const query = scripted([
      init,
      firePush,
      errorResult("t1", content),
      success,
    ]);
    await runSession(
      { ...config, approvalPolicy: ["Bash(git push:*)"] },
      { ...deps, query, warn: (line) => warned.push(line) },
    );
    expect(sent.filter((e) => e.type === "runner.warning")).toEqual([]);
    expect(warned).toEqual([]);
  },
);

test("a non-error tool result for an approved call with no Post hook posts no warning", async () => {
  const { sent, deps } = api(decided({ decision: "approve" }));
  const warned: string[] = [];
  const query = scripted([
    init,
    firePush,
    {
      ...errorResult("t1", pluginRefusal),
      message: {
        role: "user",
        content: [
          {
            type: "tool_result",
            tool_use_id: "t1",
            content: pluginRefusal,
            is_error: false,
          },
        ],
      },
    },
    success,
  ]);
  await runSession(
    { ...config, approvalPolicy: ["Bash(git push:*)"] },
    { ...deps, query, warn: (line) => warned.push(line) },
  );
  expect(sent.filter((e) => e.type === "runner.warning")).toEqual([]);
  expect(warned).toEqual([]);
});

test("two error results for one approved call post one warning", async () => {
  const { sent, deps } = api(decided({ decision: "approve" }));
  const query = scripted([
    init,
    firePush,
    errorResult("t1", pluginRefusal),
    errorResult("t1", pluginRefusal),
    success,
  ]);
  await runSession(
    { ...config, approvalPolicy: ["Bash(git push:*)"] },
    { ...deps, query },
  );
  expect(sent.filter((e) => e.type === "runner.warning")).toHaveLength(1);
});

test("a call the policy doesn't hold never waits", async () => {
  const { sent, polls, deps } = api();
  const query = scripted([
    init,
    hook("PreToolUse", { ...gitPush, tool_input: { command: "git status" } }),
    success,
  ]);
  await runSession(
    { ...config, approvalPolicy: ["Bash(git push:*)"] },
    { ...deps, query },
  );
  expect(polls).toEqual([]);
  expect(sent.map((e) => e.type)).not.toContain("run.waiting");
});

const questions = [
  {
    question: "Which database?",
    header: "Database",
    multiSelect: false,
    options: [
      { label: "Postgres", description: "Managed, relational" },
      { label: "SQLite", description: "One file" },
    ],
  },
];

test("Claude's question posts question waiting, and the answer goes back as the tool's answers", async () => {
  const { sent, deps } = api(decided({ decision: "answer", answer: "SQLite" }));
  let permission: unknown;
  const query = scripted([
    init,
    async (options: Options) => {
      permission = await options.canUseTool?.(
        "AskUserQuestion",
        { questions },
        {
          signal: new AbortController().signal,
          toolUseID: "t1",
          requestId: "perm_1",
        },
      );
    },
    success,
  ]);
  expect(await runSession(config, { ...deps, query })).toBe(0);
  expect(sent.find((e) => e.type === "run.waiting")?.payload).toEqual({
    request: {
      kind: "question",
      requestId: expect.stringMatching(/^req_/),
      prompt:
        "Which database?\n- Postgres: Managed, relational\n- SQLite: One file",
    },
  });
  expect(permission).toEqual({
    behavior: "allow",
    updatedInput: { questions, answers: { "Which database?": "SQLite" } },
  });
});

test("a declined question tells Claude the user declined", async () => {
  const { deps } = api(decided({ decision: "deny" }));
  let permission: unknown;
  const query = scripted([
    init,
    async (options: Options) => {
      permission = await options.canUseTool?.(
        "AskUserQuestion",
        { questions },
        {
          signal: new AbortController().signal,
          toolUseID: "t1",
          requestId: "perm_1",
        },
      );
    },
    success,
  ]);
  await runSession(config, { ...deps, query });
  expect(permission).toEqual({
    behavior: "deny",
    message: "The user declined to answer.",
  });
});

test("a wait past the max aborts the session, commits, and fails the run with waiting_timeout", async () => {
  // frozen Date: the run.waiting post can't spend the 50 ms, so the poll is what expires
  vi.useFakeTimers({ toFake: ["Date"] });
  const { sent, deps } = api(async () => {
    await delay("infinite");
    return new HttpResponse(null, { status: 500 });
  });
  const timed = scripted([init, firePush, success], (cwd) =>
    writeFileSync(join(cwd, "partial.txt"), "x\n"),
  );
  const code = await runSession(
    {
      ...config,
      approvalPolicy: ["Bash"],
      approvalWaitMs: 50,
      publishWaitMs: 50,
    },
    { ...deps, query: timed },
  );
  expect(code).toBe(1);
  expect(sent.at(-1)).toEqual({
    runId: "run_1",
    type: "run.failed",
    payload: { error: "waiting_timeout", rollup: expect.any(Object) },
  });
  expect(git(join(root, "worktrees", "agt_1"), "status", "--porcelain")).toBe(
    "",
  );
});

test("a run the API already ended stops the session and posts nothing terminal", async () => {
  const { sent, deps } = api(() =>
    HttpResponse.json(
      { error: { code: "run_ended", message: "the run has ended" } },
      { status: 401 },
    ),
  );
  const code = await runSession(
    { ...config, approvalPolicy: ["Bash"] },
    { ...deps, query: scripted([init, firePush, success]) },
  );
  expect(code).toBe(1);
  expect(sent.map((e) => e.type)).toEqual([
    "run.started",
    "claude.PreToolUse",
    "run.waiting",
  ]);
});

/** Freezes `Date`; the sleep it returns moves the frozen clock forward instead of waiting. The file's afterEach restores it. */
function virtualTiming() {
  vi.useFakeTimers({ toFake: ["Date"] });
  return {
    sleep: async (ms: number) => void vi.setSystemTime(Date.now() + ms),
    random: () => 0.5,
  };
}

/**
 * The API through a redeploy, as the runner sees it: events after `run.started` meet `outage`
 * failed attempts (dropped connections and proxy 502/503s) before one lands; a poll for a request
 * the API never stored is a 404, and polls for a stored one get `pollReplies` in turn, the last
 * repeating. `virtualTime` freezes `Date` and lets each backoff pause advance it, so a small
 * the wait limit is spent by pauses alone and never races the real clock.
 */
function restartingApi(options: {
  outage: number;
  /** Attempts at `run.started` that fail first, as the redeploy's boot-time rebuild does. */
  startOutage?: number;
  pollReplies: DecisionReply[];
  refuse?: (event: RunnerEventPost) => boolean;
  virtualTime?: boolean;
  /** Every attempt at `run.started` waits for this before the API answers it. */
  holdStart?: Promise<void>;
}) {
  const timing = options.virtualTime
    ? virtualTiming()
    : { sleep: async () => {} };
  const sent: RunnerEventPost[] = [];
  // every attempt that reached the API, whether it was stored or not
  const received: { type: string; stored: boolean }[] = [];
  const stored = new Set<string>();
  let failures = 0;
  let startFailures = 0;
  let polls = 0;
  const failure = () =>
    [
      HttpResponse.error(),
      new HttpResponse(null, { status: 503 }),
      new HttpResponse(null, { status: 502 }),
    ][failures++ % 3] as Response;
  server.use(
    http.post("https://api.test/internal/events", async ({ request }) => {
      const event = (await request.json()) as RunnerEventPost;
      if (options.refuse?.(event)) {
        received.push({ type: event.type, stored: false });
        return new HttpResponse(null, { status: 503 });
      }
      if (event.type === "run.started") {
        await options.holdStart;
        if (startFailures++ < (options.startOutage ?? 0)) {
          received.push({ type: event.type, stored: false });
          return failure();
        }
      } else if (failures < options.outage) {
        received.push({ type: event.type, stored: false });
        return failure();
      }
      received.push({ type: event.type, stored: true });
      sent.push(event);
      if (event.type === "run.waiting")
        stored.add(event.payload.request.requestId);
      return HttpResponse.json({ id: "evt_1" }, { status: 201 });
    }),
    http.get(
      "https://api.test/internal/runs/run_1/requests/:requestId",
      ({ params }) => {
        const requestId = String(params.requestId);
        if (!stored.has(requestId))
          return HttpResponse.json(
            { error: { code: "not_found", message: "no such request" } },
            { status: 404 },
          );
        const replies = options.pollReplies;
        const reply = replies[Math.min(++polls, replies.length) - 1];
        return reply?.(requestId) ?? new HttpResponse(null, { status: 500 });
      },
    ),
  );
  const deps = {
    post: createPoster({
      apiBaseUrl: "https://api.test",
      agentToken: "agent-secret",
      warn: () => {},
      ...timing,
    }),
    awaitDecision: createDecisionWaiter({
      apiBaseUrl: "https://api.test",
      agentToken: "agent-secret",
      runId: "run_1",
      ...timing,
    }),
    signal: new AbortController().signal,
    // the launch's time left bounds the start's retries; without this it reads the worker's uptime
    elapsedMs: () => 0,
  };
  return { sent, received, deps, polls: () => polls };
}

/** A `run.started` the API holds back until `release` is called. */
function heldStart() {
  let release!: () => void;
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { held, release };
}

/**
 * Fires the gated `gitPush` hook from a timer, then calls `release` from the next one. A timer runs
 * after the microtasks that hand `init` to the loop, so the hook starts while `run.started` is
 * posting and parks behind it with microtask hops alone; the next timer runs after those, so the
 * start cannot answer before the hook is waiting on it.
 */
function firePushWhileStarting(options: Options, release: () => void) {
  const answers = new Promise<unknown[]>((resolve, reject) => {
    setTimeout(
      () => void fire(options, "PreToolUse", gitPush).then(resolve, reject),
      0,
    );
  });
  setTimeout(release, 0);
  return answers;
}

const dropped: DecisionReply = () => HttpResponse.error();
const status =
  (code: number): DecisionReply =>
  () =>
    new HttpResponse(null, { status: code });

test("an API restart mid-approval is ridden out: the tool call is approved, and PreToolUse and run.waiting both land", async () => {
  // longer than a fixed count of tries would survive: both posts ride it out on their deadlines
  const { sent, deps } = restartingApi({
    outage: 14,
    pollReplies: [
      dropped,
      status(503),
      status(502),
      dropped,
      decided({ decision: "approve" }),
    ],
  });
  let answers: unknown[] = [];
  const query = scripted([
    init,
    async (options: Options) => {
      answers = await fire(options, "PreToolUse", gitPush);
    },
    success,
  ]);
  const code = await runSession(
    { ...config, approvalPolicy: ["Bash"] },
    { ...deps, query },
  );
  expect(answers).toEqual([approved]);
  expect(code).toBe(0);
  expect(sent.map((e) => e.type)).toEqual([
    "run.started",
    "claude.PreToolUse",
    "run.waiting",
    "run.finished",
  ]);
});

test("a run.started that meets an outage longer than three attempts lands, and the first gated call's run.waiting opens normally", async () => {
  const { sent, deps } = restartingApi({
    outage: 0,
    startOutage: 9,
    pollReplies: [decided({ decision: "approve" })],
    virtualTime: true,
  });
  let answers: unknown[] = [];
  const query = scripted([
    init,
    async (options: Options) => {
      answers = await fire(options, "PreToolUse", gitPush);
    },
    success,
  ]);
  const code = await runSession(
    {
      ...config,
      approvalPolicy: ["Bash"],
      approvalWaitMs: 600_000,
      publishWaitMs: 600_000,
    },
    { ...deps, query },
  );
  expect(code).toBe(0);
  expect(answers).toEqual([approved]);
  expect(sent.map((e) => e.type)).toEqual([
    "run.started",
    "claude.PreToolUse",
    "run.waiting",
    "run.finished",
  ]);
});

test("a run.started that never lands by the run's wait deadline fails the run, naming the lost start", async () => {
  const { sent, deps } = restartingApi({
    outage: 0,
    startOutage: Number.POSITIVE_INFINITY,
    pollReplies: [],
    virtualTime: true,
  });
  const startedAt = Date.now();
  const code = await runSession(
    { ...config, approvalWaitMs: 100_000, publishWaitMs: 100_000 },
    { ...deps, query: scripted([init, success]) },
  );
  expect(code).toBe(1);
  // the launch has 900 s left, so only the wait budget can stop the retries at 100 s: each pause
  // is clamped to the deadline, so the virtual clock ends on it exactly
  expect(Date.now() - startedAt).toBe(100_000);
  expect(sent.at(-1)).toMatchObject({
    type: "run.failed",
    payload: {
      error: expect.stringMatching(/run\.started was never recorded.*lost/),
    },
  });
});

test.each([
  ["a new run", undefined],
  ["a follow-up run", "sess-old"],
])(
  "%s's run.started retries no longer than the launch has left, however long the wait budget",
  async (_, sessionId) => {
    const { sent, received, deps } = restartingApi({
      outage: 0,
      startOutage: Number.POSITIVE_INFINITY,
      pollReplies: [],
      virtualTime: true,
    });
    const startedAt = Date.now();
    const code = await runSession(
      {
        ...config,
        sessionId,
        launchDeadlineMs: 90_000,
        approvalWaitMs: 600_000,
        publishWaitMs: 600_000,
      },
      { ...deps, elapsedMs: () => 20_000, query: scripted([init, success]) },
    );
    expect(code).toBe(1);
    // the launch's 70 s left, less the 30 s margin its failure needs to beat the API's own; each
    // pause is clamped to the deadline, so the virtual clock ends on it exactly
    expect(Date.now() - startedAt).toBe(90_000 - 20_000 - 30_000);
    const startAttempts = received.filter((r) => r.type === "run.started");
    expect(startAttempts.length).toBeGreaterThan(3);
    expect(sent.at(-1)).toMatchObject({
      type: "run.failed",
      payload: {
        error: expect.stringMatching(/run\.started was never recorded.*lost/),
      },
    });
  },
);

test("a run.started whose launch is already past its deadline still gets one attempt's worth of retries", async () => {
  const { received, deps } = restartingApi({
    outage: 0,
    startOutage: Number.POSITIVE_INFINITY,
    pollReplies: [],
    virtualTime: true,
  });
  const startedAt = Date.now();
  const code = await runSession(
    {
      ...config,
      launchDeadlineMs: 90_000,
      approvalWaitMs: 600_000,
      publishWaitMs: 600_000,
    },
    { ...deps, elapsedMs: () => 100_000, query: scripted([init, success]) },
  );
  expect(code).toBe(1);
  // the launch's time left is negative; the start still retries for ATTEMPT_TIMEOUT_MS
  expect(Date.now() - startedAt).toBe(10_000);
  const startAttempts = received.filter((r) => r.type === "run.started");
  expect(startAttempts.length).toBeGreaterThan(1);
});

test("a lost run.started stops the session, so a hook event queued behind it gets one attempt, not its ride-out", async () => {
  const start = heldStart();
  const { sent, received, deps } = restartingApi({
    outage: 0,
    startOutage: Number.POSITIVE_INFINITY,
    pollReplies: [],
    refuse: (event) => event.type === "claude.PreToolUse",
    virtualTime: true,
    holdStart: start.held,
  });
  const startedAt = Date.now();
  const query = scripted([
    async (options: Options) => {
      void firePushWhileStarting(options, start.release);
    },
    init,
    success,
  ]);
  const code = await runSession(
    { ...config, approvalWaitMs: 100_000, publishWaitMs: 100_000 },
    { ...deps, query },
  );
  expect(code).toBe(1);
  expect(sent.at(-1)).toMatchObject({
    type: "run.failed",
    payload: {
      error: expect.stringMatching(/run\.started was never recorded.*lost/),
    },
  });
  // refused every time, it would ride out its full retries without the stop; the hook was parked
  // behind the start before the start could answer, so the one attempt is the stop's cut
  expect(received.filter((r) => r.type === "claude.PreToolUse")).toHaveLength(
    1,
  );
  expect(Date.now() - startedAt).toBeLessThanOrEqual(100_000);
});

test("a run the API ended before its run.started landed stops the session and posts nothing more", async () => {
  const tried: string[] = [];
  server.use(
    http.post("https://api.test/internal/events", async ({ request }) => {
      const event = (await request.json()) as RunnerEventPost;
      tried.push(event.type);
      if (event.type === "run.started")
        return HttpResponse.json(
          { error: { code: "run_ended", message: "the run has ended" } },
          { status: 401 },
        );
      return HttpResponse.json({ id: "evt_1" }, { status: 201 });
    }),
  );
  const code = await runSession(config, {
    query: scripted([init, success]),
    post: createPoster({
      apiBaseUrl: "https://api.test",
      agentToken: "agent-secret",
      warn: () => {},
      sleep: async () => {},
    }),
    awaitDecision: noDecision,
    signal: new AbortController().signal,
  });
  expect(code).toBe(1);
  expect(tried).toEqual(["run.started"]);
});

// the timeout is the assertion that the stop cuts the attempt: the poster's own per-attempt
// timeout would end the hung attempt too, and fail the run the same way, but only after 10 s
test("a stop during the run.started retry cuts its attempt in flight and fails the run with the stop's reason", {
  timeout: 8_000,
}, async () => {
  const timing = virtualTiming();
  const controller = new AbortController();
  const stored: RunnerEventPost[] = [];
  let startAttempts = 0;
  server.use(
    http.post("https://api.test/internal/events", async ({ request }) => {
      const event = (await request.json()) as RunnerEventPost;
      if (event.type === "run.started") {
        if (++startAttempts === 1)
          return new HttpResponse(null, { status: 503 });
        controller.abort("SIGTERM");
        // only the stop ends this attempt inside the test's timeout
        await delay("infinite");
      }
      stored.push(event);
      return HttpResponse.json({ id: "evt_1" }, { status: 201 });
    }),
  );
  const code = await runSession(
    { ...config, approvalWaitMs: 600_000, publishWaitMs: 600_000 },
    {
      query: scripted([init, success]),
      post: createPoster({
        apiBaseUrl: "https://api.test",
        agentToken: "agent-secret",
        warn: () => {},
        ...timing,
      }),
      awaitDecision: noDecision,
      signal: controller.signal,
      elapsedMs: () => 0,
    },
  );
  expect(code).toBe(1);
  expect(stored).toEqual([
    {
      runId: "run_1",
      type: "run.failed",
      payload: { error: "interrupted by SIGTERM", rollup: expect.any(Object) },
    },
  ]);
});

test("a gated call fired while run.started is still retrying sends run.waiting only once the start is stored", async () => {
  const start = heldStart();
  const { sent, received, deps } = restartingApi({
    outage: 0,
    startOutage: 5,
    pollReplies: [decided({ decision: "approve" })],
    virtualTime: true,
    holdStart: start.held,
  });
  let answers: Promise<unknown[]> = Promise.resolve([]);
  const query = scripted([
    async (options: Options) => {
      answers = firePushWhileStarting(options, start.release);
    },
    init,
    // the loop gets here once the start has landed; the hook has been parked behind it since init
    async () => void (await answers),
    success,
  ]);
  const code = await runSession(
    {
      ...config,
      approvalPolicy: ["Bash"],
      approvalWaitMs: 600_000,
      publishWaitMs: 600_000,
    },
    { ...deps, query },
  );
  expect(code).toBe(0);
  expect(await answers).toEqual([approved]);
  const storedStart = received.findIndex(
    (r) => r.type === "run.started" && r.stored,
  );
  expect(received.filter((r) => r.type === "run.started")).toHaveLength(6);
  expect(storedStart).toBeGreaterThan(-1);
  // nothing for the gated call reached the API while the start was still failing
  expect(
    received.slice(0, storedStart).filter((r) => r.type !== "run.started"),
  ).toEqual([]);
  expect(sent.map((e) => e.type)).toEqual([
    "run.started",
    "claude.PreToolUse",
    "run.waiting",
    "run.finished",
  ]);
});

test("a gated call fired while run.started is still retrying gets a full wait budget from when the start is stored", async () => {
  const start = heldStart();
  const { received, deps } = restartingApi({
    outage: 0,
    // with the virtual clock's fixed jitter, the eleventh backoff pause ends past 90 s
    startOutage: 11,
    pollReplies: [decided({ decision: "approve" })],
    virtualTime: true,
    holdStart: start.held,
  });
  const waitTimeoutMs = 100_000;
  const startedAt = Date.now();
  let startStoredAt: number | undefined;
  const waitDeadlines: (number | undefined)[] = [];
  const pollDeadlines: number[] = [];
  let answers: Promise<unknown[]> = Promise.resolve([]);
  const query = scripted([
    async (options: Options) => {
      answers = firePushWhileStarting(options, start.release);
    },
    init,
    async () => void (await answers),
    success,
  ]);
  const code = await runSession(
    { ...config, approvalPolicy: ["Bash"], approvalWaitMs: waitTimeoutMs },
    {
      ...deps,
      post: async (event, options) => {
        if (event.type === "run.waiting") waitDeadlines.push(options?.deadline);
        await deps.post(event, options);
        // the clock is frozen between backoff pauses, so this is when the start was stored
        if (event.type === "run.started") startStoredAt = Date.now();
      },
      awaitDecision: (requestId, signal, deadline) => {
        pollDeadlines.push(deadline);
        return deps.awaitDecision(requestId, signal, deadline);
      },
      query,
    },
  );
  expect(code).toBe(0);
  expect(await answers).toEqual([approved]);
  expect(startStoredAt).toBeDefined();
  const storedAt = startStoredAt ?? 0;
  expect(storedAt - startedAt).toBeGreaterThan(0.75 * waitTimeoutMs);
  expect(received.filter((r) => r.type === "run.waiting")).toEqual([
    { type: "run.waiting", stored: true },
  ]);
  // none of the time the start spent retrying comes out of the person's window
  expect(waitDeadlines).toEqual([storedAt + waitTimeoutMs]);
  expect(pollDeadlines).toEqual([storedAt + waitTimeoutMs]);
});

test("a gated call fired while run.started is retrying gets a denial when the start is lost, and nothing is sent for it or left unhandled", async () => {
  const start = heldStart();
  const { sent, received, deps, polls } = restartingApi({
    outage: 0,
    startOutage: Number.POSITIVE_INFINITY,
    pollReplies: [decided({ decision: "approve" })],
    virtualTime: true,
    holdStart: start.held,
  });
  let answers: Promise<unknown[]> = Promise.resolve([]);
  const query = scripted([
    async (options: Options) => {
      answers = firePushWhileStarting(options, start.release);
    },
    init,
    success,
  ]);
  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown) => void unhandled.push(reason);
  process.on("unhandledRejection", onUnhandled);
  try {
    const code = await runSession(
      {
        ...config,
        approvalPolicy: ["Bash"],
        approvalWaitMs: 100_000,
        publishWaitMs: 100_000,
      },
      { ...deps, query },
    );
    expect(code).toBe(1);
    // a hung gate never resolves, and the test times out here
    const answered = await answers;
    // unhandled rejections are reported once the event loop turns
    await setImmediate();
    expect(unhandled).toEqual([]);
    expect(answered).toEqual([
      {
        continue: false,
        stopReason: expect.stringMatching(
          /^The run is ending: run\.started was never recorded.*lost\.$/,
        ),
        hookSpecificOutput: {
          hookEventName: "PreToolUse",
          permissionDecision: "deny",
          permissionDecisionReason: expect.stringMatching(
            /run\.started was never recorded/,
          ),
        },
      },
    ]);
  } finally {
    process.off("unhandledRejection", onUnhandled);
  }
  expect(received.filter((r) => r.type === "run.waiting")).toEqual([]);
  expect(polls()).toBe(0);
  expect(sent.at(-1)).toMatchObject({
    type: "run.failed",
    payload: {
      error: expect.stringMatching(/run\.started was never recorded.*lost/),
    },
  });
});

test("a stop cuts a claude.PreToolUse retry short, so run.failed goes out without waiting out its budget", async () => {
  // virtual time: every backoff pause advances it, and holds until the stop has happened
  let time = 0;
  let markStopped!: () => void;
  const stopHappened = new Promise<void>((resolve) => {
    markStopped = resolve;
  });
  let failedAt: number | undefined;
  server.use(
    http.post("https://api.test/internal/events", async ({ request }) => {
      const event = (await request.json()) as RunnerEventPost;
      if (event.type === "claude.PreToolUse")
        return new HttpResponse(null, { status: 503 });
      if (event.type === "run.failed") failedAt ??= time;
      return HttpResponse.json({ id: "evt_1" }, { status: 201 });
    }),
  );
  const controller = new AbortController();
  const query = scripted([
    init,
    hook("PreToolUse", gitPush),
    async () => {
      controller.abort("SIGTERM");
      markStopped();
    },
    success,
  ]);
  const code = await runSession(config, {
    query,
    post: createPoster({
      apiBaseUrl: "https://api.test",
      agentToken: "agent-secret",
      warn: () => {},
      now: () => time,
      random: () => 0.5,
      sleep: async (ms: number) => {
        time += ms;
        await stopHappened;
      },
    }),
    awaitDecision: noDecision,
    signal: controller.signal,
  });
  expect(code).toBe(1);
  expect(failedAt).toBeLessThan(1_000);
});

test("a stop still sends Claude's queued activity to a healthy API, the teardown's interrupt included, before run.failed", async () => {
  const sent: RunnerEventPost[] = [];
  server.use(
    http.post("https://api.test/internal/events", async ({ request }) => {
      await delay(20);
      sent.push((await request.json()) as RunnerEventPost);
      return HttpResponse.json({ id: "evt_1" }, { status: 201 });
    }),
  );
  const controller = new AbortController();
  const query = scripted([
    init,
    hook("PostToolUse", {
      tool_name: "Bash",
      tool_input: { command: "ls" },
      tool_response: "a.ts",
      tool_use_id: "t1",
    }),
    assistant({ type: "text", text: "Listed." }),
    async (options: Options) => {
      controller.abort("SIGTERM");
      await fire(options, "PostToolUseFailure", {
        tool_name: "Bash",
        tool_input: { command: "sleep 9" },
        tool_use_id: "t2",
        error: "interrupted",
        is_interrupt: true,
      });
    },
    success,
  ]);
  const code = await runSession(config, {
    query,
    post: createPoster({
      apiBaseUrl: "https://api.test",
      agentToken: "agent-secret",
      warn: () => {},
      sleep: async () => {},
    }),
    awaitDecision: noDecision,
    signal: controller.signal,
  });
  expect(code).toBe(1);
  expect(sent.map((e) => e.type)).toEqual([
    "run.started",
    "claude.PostToolUse",
    "claude.Message",
    "claude.PostToolUseFailure",
    "run.failed",
  ]);
});

test("a run the API ended before its run.waiting landed stops the session and posts nothing terminal", async () => {
  const tried: string[] = [];
  server.use(
    http.post("https://api.test/internal/events", async ({ request }) => {
      const event = (await request.json()) as RunnerEventPost;
      tried.push(event.type);
      if (event.type === "run.waiting" || event.type === "run.failed")
        return HttpResponse.json(
          { error: { code: "run_ended", message: "the run has ended" } },
          { status: 401 },
        );
      return HttpResponse.json({ id: "evt_1" }, { status: 201 });
    }),
  );
  let answers: unknown[] = [];
  const query = scripted([
    init,
    async (options: Options) => {
      answers = await fire(options, "PreToolUse", gitPush);
    },
    success,
  ]);
  const code = await runSession(
    { ...config, approvalPolicy: ["Bash"] },
    {
      query,
      post: createPoster({
        apiBaseUrl: "https://api.test",
        agentToken: "agent-secret",
        warn: () => {},
        sleep: async () => {},
      }),
      awaitDecision: noDecision,
      signal: new AbortController().signal,
    },
  );
  expect(code).toBe(1);
  expect(answers).toEqual([stopped(/run ended while waiting/)]);
  expect(tried).toEqual(["run.started", "claude.PreToolUse", "run.waiting"]);
});

/** What the gate answers when the run has to end without a decision: a stop, not the person's denial. */
const stopped = (reason: RegExp) => ({
  continue: false,
  stopReason: expect.stringMatching(reason),
  hookSpecificOutput: {
    hookEventName: "PreToolUse",
    permissionDecision: "deny",
    permissionDecisionReason: expect.stringMatching(reason),
  },
});

test("the SDK cancelling a held call's hook denies that call without claiming the run is ending", async () => {
  const { deps } = api(async () => {
    await delay(20);
    return HttpResponse.json({ status: "pending" });
  });
  let answer: unknown;
  const query = scripted([
    init,
    async (options: Options) => {
      const [gate] = options.hooks?.PreToolUse?.[0]?.hooks ?? [];
      const cancel = new AbortController();
      setTimeout(() => cancel.abort(new Error("hook timed out")), 50);
      answer = await gate?.(
        {
          session_id: "sess-new",
          transcript_path: "/t.jsonl",
          cwd: options.cwd ?? "",
          hook_event_name: "PreToolUse",
          ...gitPush,
        } as HookInput,
        "toolu_1",
        { signal: cancel.signal },
      );
    },
    success,
  ]);
  const code = await runSession(
    { ...config, approvalPolicy: ["Bash"] },
    { ...deps, query },
  );
  expect(answer).toEqual({
    continue: true,
    hookSpecificOutput: {
      hookEventName: "PreToolUse",
      permissionDecision: "deny",
      permissionDecisionReason: NO_ANSWER,
    },
  });
  expect(code).toBe(0);
});

test("the SDK cancelling Claude's question declines it without interrupting the session", async () => {
  const { deps } = api(async () => {
    await delay(20);
    return HttpResponse.json({ status: "pending" });
  });
  let permission: unknown;
  const query = scripted([
    init,
    async (options: Options) => {
      const cancel = new AbortController();
      setTimeout(() => cancel.abort(new Error("cancelled")), 50);
      permission = await options.canUseTool?.(
        "AskUserQuestion",
        { questions },
        { signal: cancel.signal, toolUseID: "t1", requestId: "perm_1" },
      );
    },
    success,
  ]);
  expect(await runSession(config, { ...deps, query })).toBe(0);
  expect(permission).toEqual({
    behavior: "deny",
    message: NO_ANSWER,
  });
});

test("an API unreachable for the whole wait fails the run naming it, and stops the session instead of denying the call", async () => {
  const { sent, deps } = restartingApi({
    outage: 0,
    pollReplies: [dropped, status(503), status(502)],
    virtualTime: true,
  });
  let answers: unknown[] = [];
  const query = scripted([
    init,
    async (options: Options) => {
      answers = await fire(options, "PreToolUse", gitPush);
    },
    success,
  ]);
  const code = await runSession(
    {
      ...config,
      approvalPolicy: ["Bash"],
      approvalWaitMs: 100,
      publishWaitMs: 100,
    },
    { ...deps, query },
  );
  expect(code).toBe(1);
  expect(answers).toEqual([stopped(/API unreachable/)]);
  expect(sent.at(-1)).toEqual({
    runId: "run_1",
    type: "run.failed",
    payload: {
      error: expect.stringMatching(
        /^API unreachable while waiting for request req_[0-9a-f]+: /,
      ),
      rollup: expect.any(Object),
    },
  });
});

test("a run.waiting that never lands fails the run before any poll, and stops the session instead of denying the call", async () => {
  const { sent, deps, polls } = restartingApi({
    outage: 0,
    pollReplies: [decided({ decision: "approve" })],
    refuse: (event) => event.type === "run.waiting",
    virtualTime: true,
  });
  let answers: unknown[] = [];
  const query = scripted([
    init,
    async (options: Options) => {
      answers = await fire(options, "PreToolUse", gitPush);
    },
    success,
  ]);
  const code = await runSession(
    {
      ...config,
      approvalPolicy: ["Bash"],
      approvalWaitMs: 100,
      publishWaitMs: 100,
    },
    { ...deps, query },
  );
  expect(code).toBe(1);
  expect(answers).toEqual([stopped(/run\.waiting/)]);
  expect(polls()).toBe(0);
  expect(sent.at(-1)).toMatchObject({
    type: "run.failed",
    payload: {
      error: expect.stringMatching(/run\.waiting .*not recorded.*HTTP 503/),
    },
  });
});

test("a request the API lost fails the run instead of denying the call", async () => {
  const { sent, deps } = api((requestId) =>
    HttpResponse.json(
      { error: { code: "not_found", message: `no request ${requestId}` } },
      { status: 404 },
    ),
  );
  let answers: unknown[] = [];
  const query = scripted([
    init,
    async (options: Options) => {
      answers = await fire(options, "PreToolUse", gitPush);
    },
    success,
  ]);
  const code = await runSession(
    { ...config, approvalPolicy: ["Bash"] },
    { ...deps, query },
  );
  expect(code).toBe(1);
  expect(answers).toEqual([stopped(/never recorded/)]);
  expect(sent.at(-1)).toMatchObject({
    type: "run.failed",
    payload: { error: expect.stringMatching(/never recorded/) },
  });
});

test("Claude's question with the API unreachable interrupts the session rather than declining", async () => {
  const { deps } = restartingApi({
    outage: 0,
    pollReplies: [status(503)],
    virtualTime: true,
  });
  let permission: unknown;
  const query = scripted([
    init,
    async (options: Options) => {
      permission = await options.canUseTool?.(
        "AskUserQuestion",
        { questions },
        {
          signal: new AbortController().signal,
          toolUseID: "t1",
          requestId: "perm_1",
        },
      );
    },
    success,
  ]);
  expect(
    await runSession(
      { ...config, approvalWaitMs: 100, publishWaitMs: 100 },
      { ...deps, query },
    ),
  ).toBe(1);
  expect(permission).toEqual({
    behavior: "deny",
    interrupt: true,
    message: expect.stringMatching(/API unreachable/),
  });
});

/** A poll the API holds for a moment, as it does while nobody has decided. */
const heldPending: DecisionReply = async () => {
  await delay(20);
  return HttpResponse.json({ status: "pending" });
};

test("a stop while a gated call awaits its decision answers continue:false naming the stop, not the person's denial", async () => {
  const { deps } = api(heldPending);
  const controller = new AbortController();
  let answers: unknown[] = [];
  const query = scripted([
    init,
    async (options: Options) => {
      setTimeout(() => controller.abort("SIGTERM"), 50);
      answers = await fire(options, "PreToolUse", gitPush);
    },
    success,
  ]);
  const code = await runSession(
    { ...config, approvalPolicy: ["Bash"] },
    { ...deps, query, signal: controller.signal },
  );
  expect(code).toBe(1);
  expect(answers).toEqual([stopped(/it was stopped/)]);
});

test("a stop while Claude's question awaits its answer denies with interrupt, not a plain decline", async () => {
  const { deps } = api(heldPending);
  const controller = new AbortController();
  let permission: unknown;
  const query = scripted([
    init,
    async (options: Options) => {
      setTimeout(() => controller.abort("SIGTERM"), 50);
      permission = await options.canUseTool?.(
        "AskUserQuestion",
        { questions },
        {
          signal: new AbortController().signal,
          toolUseID: "t1",
          requestId: "perm_1",
        },
      );
    },
    success,
  ]);
  const code = await runSession(config, {
    ...deps,
    query,
    signal: controller.signal,
  });
  expect(code).toBe(1);
  expect(permission).toEqual({
    behavior: "deny",
    interrupt: true,
    message: expect.stringMatching(/it was stopped/),
  });
});

test("a run.waiting stored by the API whose response was lost is retried, answered request_open, and still decided under one requestId", async () => {
  const opened: string[] = [];
  const polled: string[] = [];
  server.use(
    http.post("https://api.test/internal/events", async ({ request }) => {
      const event = (await request.json()) as RunnerEventPost;
      if (event.type !== "run.waiting")
        return HttpResponse.json({ id: "evt_1" }, { status: 201 });
      opened.push(event.payload.request.requestId);
      // the first open was stored, but its response never arrived
      if (opened.length === 1) return HttpResponse.error();
      return HttpResponse.json(
        { error: { code: "request_open", message: "open" } },
        { status: 409 },
      );
    }),
    http.get(
      "https://api.test/internal/runs/run_1/requests/:requestId",
      ({ params }) => {
        const requestId = String(params.requestId);
        polled.push(requestId);
        return opened.includes(requestId)
          ? decided({ decision: "approve" })(requestId)
          : HttpResponse.json(
              { error: { code: "not_found", message: "no such request" } },
              { status: 404 },
            );
      },
    ),
  );
  const timing = { sleep: async () => {} };
  let answers: unknown[] = [];
  const code = await runSession(
    { ...config, approvalPolicy: ["Bash"] },
    {
      query: scripted([
        init,
        async (options: Options) => {
          answers = await fire(options, "PreToolUse", gitPush);
        },
        success,
      ]),
      post: createPoster({
        apiBaseUrl: "https://api.test",
        agentToken: "agent-secret",
        warn: () => {},
        ...timing,
      }),
      awaitDecision: createDecisionWaiter({
        apiBaseUrl: "https://api.test",
        agentToken: "agent-secret",
        runId: "run_1",
        ...timing,
      }),
      signal: new AbortController().signal,
    },
  );
  expect(code).toBe(0);
  expect(answers).toEqual([approved]);
  expect(opened).toHaveLength(2);
  expect(new Set(opened).size).toBe(1);
  expect(polled).toEqual([opened[0]]);
});

const rollupOf = (event: RunnerEventPost | undefined) =>
  event?.type === "run.finished" || event?.type === "run.failed"
    ? event.payload.rollup
    : undefined;

test("run.finished carries the rollup: this run's commit, and the branch's commits since base", async () => {
  const worktree = join(root, "worktrees", "agt_1");
  const base = git(join(root, "repo"), "rev-parse", "origin/HEAD");
  const first = recorder();
  await runSession(config, {
    query: scripted([init, success], (cwd) =>
      writeFileSync(join(cwd, "hello.txt"), "hi\n"),
    ),
    post: first.post,
    signal: new AbortController().signal,
    awaitDecision: noDecision,
  });
  const firstSha = git(worktree, "rev-parse", "HEAD");
  const firstRun = {
    commits: [{ sha: firstSha, subject: "agent agt_1 run run_1" }],
    files: 1,
    added: 1,
    removed: 0,
  };
  expect(rollupOf(first.posted.at(-1))).toEqual({
    base,
    run: firstRun,
    cumulative: firstRun,
  });

  const second = recorder();
  await runSession(
    { ...config, runId: "run_2" },
    {
      query: scripted([init, success], (cwd) =>
        writeFileSync(join(cwd, "hello.txt"), "hello\n"),
      ),
      post: second.post,
      signal: new AbortController().signal,
      awaitDecision: noDecision,
    },
  );
  const secondSha = git(worktree, "rev-parse", "HEAD");
  expect(rollupOf(second.posted.at(-1))).toEqual({
    base,
    run: {
      commits: [{ sha: secondSha, subject: "agent agt_1 run run_2" }],
      files: 1,
      added: 1,
      removed: 1,
    },
    cumulative: {
      commits: [
        { sha: secondSha, subject: "agent agt_1 run run_2" },
        { sha: firstSha, subject: "agent agt_1 run run_1" },
      ],
      files: 1,
      added: 1,
      removed: 0,
    },
  });
});

test("a run that changed nothing finishes with an empty run rollup", async () => {
  const { posted, post } = recorder();
  await runSession(config, {
    query: scripted([init, success]),
    post,
    signal: new AbortController().signal,
    awaitDecision: noDecision,
  });
  const empty = { commits: [], files: 0, added: 0, removed: 0 };
  expect(rollupOf(posted.at(-1))).toEqual({
    base: git(join(root, "repo"), "rev-parse", "origin/HEAD"),
    run: empty,
    cumulative: empty,
  });
});

test("run.failed still carries the rollup of what the run committed", async () => {
  const { posted, post } = recorder();
  const code = await runSession(config, {
    query: scripted(
      [init, new Error("Claude Code process exited with code 1")],
      (cwd) => writeFileSync(join(cwd, "partial.txt"), "x\n"),
    ),
    post,
    signal: new AbortController().signal,
    awaitDecision: noDecision,
  });
  expect(code).toBe(1);
  expect(posted.at(-1)).toMatchObject({
    type: "run.failed",
    payload: {
      error: "Claude Code process exited with code 1",
      rollup: {
        run: {
          commits: [{ subject: "agent agt_1 run run_1" }],
          files: 1,
          added: 1,
          removed: 0,
        },
      },
    },
  });
});

test("a rollup that can't be computed is left off with one warning; the run still finishes", async () => {
  const { posted, post } = recorder();
  const warnings: string[] = [];
  const code = await runSession(config, {
    // without origin/HEAD there is no base to diff against
    query: scripted([init, success], () =>
      git(join(root, "repo"), "remote", "set-head", "origin", "--delete"),
    ),
    post,
    signal: new AbortController().signal,
    awaitDecision: noDecision,
    warn: (line) => warnings.push(line),
  });
  expect(code).toBe(0);
  expect(posted.at(-1)?.type).toBe("run.finished");
  expect(rollupOf(posted.at(-1))).toBeUndefined();
  expect(warnings).toEqual([
    expect.stringMatching(/^runner: rollup skipped: /),
  ]);
});

const pause =
  (ms: number): Step =>
  () =>
    new Promise((resolve) => setTimeout(resolve, ms));
/** A step that waits for `check` to pass, however slow the machine; the heartbeat tests pace on it, not on a clock. */
const until =
  (check: () => void): Step =>
  () =>
    vi.waitFor(check, { timeout: 10_000, interval: 5 });
const bash = (id: string) => ({
  tool_name: "Bash",
  tool_input: { command: "pnpm build" },
  tool_use_id: id,
});
const beatsIn = (posted: RunnerEventPost[]) =>
  posted.flatMap((e) => (e.type === "runner.heartbeat" ? [e.payload] : []));
/** Long against the 25 ms beat: a heartbeat that should be silent has had several chances to post. */
const QUIET_MS = 200;

test("a tool call in flight is reported as runner.heartbeat with its name and how long it has run, and stops when it returns", async () => {
  const { posted, post } = recorder();
  const query = scripted([
    init,
    hook("PreToolUse", bash("t1")),
    until(() => expect(beatsIn(posted).length).toBeGreaterThanOrEqual(3)),
    hook("PostToolUse", { ...bash("t1"), tool_response: "ok" }),
    pause(QUIET_MS),
    success,
  ]);
  const code = await runSession(config, {
    query,
    post,
    signal: new AbortController().signal,
    awaitDecision: noDecision,
    heartbeatMs: 25,
  });
  expect(code).toBe(0);
  const beats = posted.filter((e) => e.type === "runner.heartbeat");
  for (const beat of beats) {
    expect(beat).toEqual({
      runId: "run_1",
      type: "runner.heartbeat",
      payload: {
        toolName: "Bash",
        toolUseId: "t1",
        elapsedMs: expect.any(Number),
      },
    });
  }
  const elapsed = beatsIn(posted).map((b) => b.elapsedMs);
  expect(elapsed).toEqual([...elapsed].sort((a, b) => a - b));
  expect(elapsed.at(-1)).toBeGreaterThan(elapsed[0] ?? 0);
  // none after the call returned: its PostToolUse is the last thing before the quiet pause
  const types = posted.map((e) => e.type);
  const returned = types.indexOf("claude.PostToolUse");
  expect(types.slice(returned)).not.toContain("runner.heartbeat");
});

test("with several tool calls in flight the heartbeat names the longest-running; with none, it is silent", async () => {
  const { posted, post } = recorder();
  let secondStarted = 0;
  const query = scripted([
    init,
    pause(QUIET_MS),
    hook("PreToolUse", bash("t1")),
    until(() => expect(beatsIn(posted).length).toBeGreaterThanOrEqual(1)),
    hook("PreToolUse", bash("t2")),
    async () => {
      secondStarted = beatsIn(posted).length;
    },
    until(() =>
      expect(beatsIn(posted).length).toBeGreaterThanOrEqual(secondStarted + 3),
    ),
    hook("PostToolUse", { ...bash("t1"), tool_response: "ok" }),
    hook("PostToolUseFailure", { ...bash("t2"), error: "x" }),
    pause(QUIET_MS),
    success,
  ]);
  await runSession(config, {
    query,
    post,
    signal: new AbortController().signal,
    awaitDecision: noDecision,
    heartbeatMs: 25,
  });
  const types = posted.map((e) => e.type);
  // silent before any call ran
  expect(types.slice(0, types.indexOf("claude.PreToolUse"))).not.toContain(
    "runner.heartbeat",
  );
  // t2 started after t1, so every beat, those with both in flight included, names t1
  expect(new Set(beatsIn(posted).map((b) => b.toolUseId))).toEqual(
    new Set(["t1"]),
  );
  expect(types.slice(types.indexOf("claude.PostToolUseFailure"))).not.toContain(
    "runner.heartbeat",
  );
});

/** An assistant message of the model response `id` making the tool calls `toolUseIds`, as the SDK emits it. */
const turn = (id: string, ...toolUseIds: string[]) => ({
  ...assistant(),
  message: {
    id,
    content: [
      { type: "text", text: "next" },
      ...toolUseIds.map((toolUseId) => ({
        type: "tool_use",
        id: toolUseId,
        name: "Bash",
        input: {},
      })),
    ],
  },
});

/** An assistant message of subagent `agentId`'s model response `id`, as the SDK emits it. */
const subagentTurn = (
  agentId: string,
  id: string,
  ...toolUseIds: string[]
) => ({
  ...turn(id, ...toolUseIds),
  parent_tool_use_id: "agent-call",
  agent_id: agentId,
});

test("a call that never gets an end hook stops being beaten for once the session starts its next turn", async () => {
  const { posted, post } = recorder();
  let beatsBefore = 0;
  const toolSearch = { ...bash("t1"), tool_name: "ToolSearch" };
  const query = scripted([
    init,
    turn("m1", "t1"),
    hook("PreToolUse", toolSearch),
    until(() => expect(beatsIn(posted).length).toBeGreaterThanOrEqual(2)),
    turn("m2"),
    async () => {
      beatsBefore = beatsIn(posted).length;
    },
    pause(QUIET_MS),
    success,
  ]);
  await runSession(config, {
    query,
    post,
    signal: new AbortController().signal,
    awaitDecision: noDecision,
    heartbeatMs: 25,
  });
  expect(beatsIn(posted).length).toBe(beatsBefore);
});

test("parallel calls of one turn keep beating across its split messages", async () => {
  const { posted, post } = recorder();
  const query = scripted([
    init,
    turn("m1", "t1"),
    hook("PreToolUse", bash("t1")),
    turn("m1", "t2"),
    hook("PreToolUse", bash("t2")),
    hook("PostToolUse", { ...bash("t2"), tool_response: "ok" }),
    until(() => expect(beatsIn(posted).length).toBeGreaterThanOrEqual(3)),
    hook("PostToolUse", { ...bash("t1"), tool_response: "ok" }),
    success,
  ]);
  await runSession(config, {
    query,
    post,
    signal: new AbortController().signal,
    awaitDecision: noDecision,
    heartbeatMs: 25,
  });
  expect(new Set(beatsIn(posted).map((b) => b.toolUseId))).toEqual(
    new Set(["t1"]),
  );
});

test("a call whose hook runs before the session reads the response that made it keeps beating through that turn change", async () => {
  const { posted, post } = recorder();
  const query = scripted([
    init,
    turn("m1", "t1"),
    hook("PreToolUse", bash("t1")),
    hook("PostToolUse", { ...bash("t1"), tool_response: "ok" }),
    // the SDK answers hooks as it reads them, but queues m2 behind the loop
    hook("PreToolUse", bash("t2")),
    turn("m2", "t2"),
    until(() =>
      expect(
        beatsIn(posted).filter((b) => b.toolUseId === "t2").length,
      ).toBeGreaterThanOrEqual(2),
    ),
    hook("PostToolUse", { ...bash("t2"), tool_response: "ok" }),
    success,
  ]);
  const code = await runSession(config, {
    query,
    post,
    signal: new AbortController().signal,
    awaitDecision: noDecision,
    heartbeatMs: 25,
  });
  expect(code).toBe(0);
  expect(beatsIn(posted).map((b) => b.toolUseId)).toContain("t2");
});

test("a subagent's responses mid-call don't end a main-thread call", async () => {
  const { posted, post } = recorder();
  let beatsBefore = 0;
  const query = scripted([
    init,
    turn("m1", "t1"),
    hook("PreToolUse", bash("t1")),
    until(() => expect(beatsIn(posted).length).toBeGreaterThanOrEqual(1)),
    subagentTurn("sub_1", "s1"),
    subagentSays("agent-call", "looking"),
    subagentTurn("sub_1", "s2"),
    async () => {
      beatsBefore = beatsIn(posted).length;
    },
    until(() =>
      expect(beatsIn(posted).length).toBeGreaterThanOrEqual(beatsBefore + 2),
    ),
    hook("PostToolUse", { ...bash("t1"), tool_response: "ok" }),
    success,
  ]);
  const code = await runSession(config, {
    query,
    post,
    signal: new AbortController().signal,
    awaitDecision: noDecision,
    heartbeatMs: 25,
  });
  expect(code).toBe(0);
  expect(new Set(beatsIn(posted).map((b) => b.toolUseId))).toEqual(
    new Set(["t1"]),
  );
});

test("a background subagent's call that never gets an end hook stops being beaten for at the subagent's next turn", async () => {
  const { posted, post } = recorder();
  let beatsBefore = 0;
  const toolSearch = {
    ...bash("t1"),
    tool_name: "ToolSearch",
    agent_id: "sub_1",
  };
  const query = scripted([
    init,
    backgroundTasks(1),
    subagentTurn("sub_1", "s1", "t1"),
    hook("PreToolUse", toolSearch),
    until(() =>
      expect(
        beatsIn(posted).filter((b) => b.toolName === "ToolSearch").length,
      ).toBeGreaterThanOrEqual(2),
    ),
    subagentTurn("sub_1", "s2"),
    async () => {
      beatsBefore = beatsIn(posted).length;
    },
    until(() =>
      expect(beatsIn(posted).length).toBeGreaterThanOrEqual(beatsBefore + 2),
    ),
    backgroundTasks(0),
    success,
  ]);
  await runSession(config, {
    query,
    post,
    signal: new AbortController().signal,
    awaitDecision: noDecision,
    heartbeatMs: 25,
  });
  // the session is waiting on the subagent's task now, not on the call it lost the end of
  expect(
    new Set(
      beatsIn(posted)
        .slice(beatsBefore)
        .map((b) => b.toolName),
    ),
  ).toEqual(new Set(["Bash (background)"]));
  expect(
    new Set(
      beatsIn(posted)
        .slice(beatsBefore)
        .map((b) => b.toolUseId),
    ),
  ).toEqual(new Set(["t0"]));
});

test("a run waiting on a background task beats as 'Bash (background)' until the task ends", async () => {
  const { posted, post } = recorder();
  let beatsBefore = 0;
  const query = scripted([
    init,
    turn("m1", "t1"),
    hook("PreToolUse", { ...bash("t1"), tool_input: { command: "pnpm test" } }),
    hook("PostToolUse", { ...bash("t1"), tool_response: "started" }),
    backgroundTasks(1),
    until(() => expect(beatsIn(posted).length).toBeGreaterThanOrEqual(3)),
    backgroundTasks(0),
    async () => {
      beatsBefore = beatsIn(posted).length;
    },
    pause(QUIET_MS),
    success,
  ]);
  await runSession(config, {
    query,
    post,
    signal: new AbortController().signal,
    awaitDecision: noDecision,
    heartbeatMs: 25,
  });
  expect(new Set(beatsIn(posted).map((b) => b.toolName))).toEqual(
    new Set(["Bash (background)"]),
  );
  // the beat names the task itself (backgroundTasks ids it t0), not the finished call t1
  expect(new Set(beatsIn(posted).map((b) => b.toolUseId))).toEqual(
    new Set(["t0"]),
  );
  expect(beatsIn(posted).length).toBe(beatsBefore);
});

test("an ambient background task, which the run doesn't wait on, is not beaten for", async () => {
  const { posted, post } = recorder();
  const query = scripted([
    init,
    backgroundTasks(1, true),
    pause(QUIET_MS),
    success,
  ]);
  const code = await runSession(config, {
    query,
    post,
    signal: new AbortController().signal,
    awaitDecision: noDecision,
    heartbeatMs: 25,
  });
  expect(code).toBe(0);
  expect(beatsIn(posted)).toEqual([]);
});

test("a call held for approval is not beaten for until it is approved and runs", async () => {
  const { posted, post } = recorder();
  let approve: (() => void) | undefined;
  let beatsWhileHeld: unknown[] | undefined;
  const query = scripted([
    init,
    async (options: Options) => {
      const gated = fire(options, "PreToolUse", bash("t1"));
      await vi.waitFor(() => expect(approve).toBeDefined());
      await pause(QUIET_MS)(options);
      beatsWhileHeld = beatsIn(posted);
      approve?.();
      expect(await gated).toEqual([approved]);
    },
    until(() => expect(beatsIn(posted).length).toBeGreaterThanOrEqual(2)),
    hook("PostToolUse", { ...bash("t1"), tool_response: "ok" }),
    success,
  ]);
  const code = await runSession(
    { ...config, approvalPolicy: ["Bash"] },
    {
      query,
      post,
      signal: new AbortController().signal,
      awaitDecision: () =>
        new Promise((resolve) => {
          approve = () =>
            resolve({
              kind: "decided",
              decision: { requestId: "req_x", decision: "approve" },
            });
        }),
      heartbeatMs: 25,
    },
  );
  expect(code).toBe(0);
  expect(beatsWhileHeld).toEqual([]);
  expect(posted.map((e) => e.type)).toContain("runner.heartbeat");
});

test("a denied call is never beaten for", async () => {
  const { posted, post } = recorder();
  const query = scripted([
    init,
    async (options: Options) => {
      await fire(options, "PreToolUse", bash("t1"));
      await pause(QUIET_MS)(options);
    },
    success,
  ]);
  await runSession(
    { ...config, approvalPolicy: ["Bash"] },
    {
      query,
      post,
      signal: new AbortController().signal,
      awaitDecision: async () => ({
        kind: "decided",
        decision: { requestId: "req_x", decision: "deny" },
      }),
      heartbeatMs: 25,
    },
  );
  expect(posted.map((e) => e.type)).toContain("run.waiting");
  expect(posted.map((e) => e.type)).not.toContain("runner.heartbeat");
});

test("Claude's question is a wait for a person, not a tool running: it is never beaten for", async () => {
  const { posted, post } = recorder();
  const query = scripted([
    init,
    hook("PreToolUse", {
      tool_name: "AskUserQuestion",
      tool_input: { questions },
      tool_use_id: "q1",
    }),
    // the SDK holds the call in canUseTool for the answer, and a declined one may never fire PostToolUse
    pause(QUIET_MS),
    hook("PreToolUse", bash("t1")),
    until(() => expect(beatsIn(posted).length).toBeGreaterThanOrEqual(1)),
    hook("PostToolUse", { ...bash("t1"), tool_response: "ok" }),
    success,
  ]);
  await runSession(config, {
    query,
    post,
    signal: new AbortController().signal,
    awaitDecision: noDecision,
    heartbeatMs: 25,
  });
  // a later call's beats name that call, not the question left in flight
  expect(new Set(beatsIn(posted).map((b) => b.toolUseId))).toEqual(
    new Set(["t1"]),
  );
  const types = posted.map((e) => e.type);
  expect(types.slice(0, types.lastIndexOf("claude.PreToolUse"))).not.toContain(
    "runner.heartbeat",
  );
});

test("a heartbeat the API refuses gets one attempt, so an outage never queues its retries ahead of run.finished", async () => {
  const beats: number[] = [];
  const sent: string[] = [];
  server.use(
    http.post("https://api.test/internal/events", async ({ request }) => {
      const event = (await request.json()) as RunnerEventPost;
      if (event.type !== "runner.heartbeat") {
        sent.push(event.type);
        return new HttpResponse(null, { status: 204 });
      }
      beats.push(event.payload.elapsedMs);
      return new HttpResponse(null, { status: 503 });
    }),
  );
  const post = createPoster({
    apiBaseUrl: "https://api.test",
    agentToken: "agent-secret",
    warn: () => {},
    sleep: async () => {},
  });
  const query = scripted([
    init,
    hook("PreToolUse", bash("t1")),
    until(() => expect(beats.length).toBeGreaterThanOrEqual(3)),
    hook("PostToolUse", { ...bash("t1"), tool_response: "ok" }),
    success,
  ]);
  const code = await runSession(config, {
    query,
    post,
    signal: new AbortController().signal,
    awaitDecision: noDecision,
    heartbeatMs: 25,
  });
  expect(code).toBe(0);
  // a retry would resend the same beat, its elapsedMs repeated
  expect(new Set(beats).size).toBe(beats.length);
  expect(sent.at(-1)).toBe("run.finished");
});

describe("the base profile's MCP servers", () => {
  const profile: Config["mcpServers"] = {
    doop: {
      url: "https://doop.test/mcp",
      headers: { Authorization: "DOOP_KEY" },
    },
    notes: {
      command: "notes-mcp",
      args: ["--stdio"],
      env: { NOTES_TOKEN: "NOTES_SECRET" },
    },
  };
  const secrets = {
    DOOP_KEY: "Bearer doop-secret-value",
    NOTES_SECRET: "n-secret-value",
  };
  let home: string;
  let claudeDir: string;
  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), "sky-home-"));
    claudeDir = mkdtempSync(join(tmpdir(), "sky-claude-dir-"));
  });
  afterEach(() => {
    rmSync(home, { recursive: true, force: true });
    rmSync(claudeDir, { recursive: true, force: true });
  });

  const userConfig = (servers: object) =>
    writeFileSync(
      join(home, ".claude.json"),
      JSON.stringify({ mcpServers: servers }),
    );
  const run = async (extraEnv: NodeJS.ProcessEnv = {}) => {
    const query = scripted([init, success]);
    const rec = recorder();
    const warn = vi.fn();
    await runSession(
      { ...config, mcpServers: profile },
      {
        query,
        post: rec.post,
        warn,
        signal: new AbortController().signal,
        awaitDecision: noDecision,
        env: { HOME: home, ...secrets, ...extraEnv },
      },
    );
    return { query, rec, warn };
  };
  const warnings = (rec: ReturnType<typeof recorder>) =>
    rec.posted.filter((e) => e.type === "runner.warning");
  const firstWarning = (rec: ReturnType<typeof recorder>): string => {
    const [event] = warnings(rec);
    return event?.type === "runner.warning" ? event.payload.message : "";
  };

  test("the session gets them with each secret resolved from the run's env", async () => {
    userConfig({ doop: {}, notes: {} });
    const { query } = await run();
    expect(query.calls[0]?.options.mcpServers).toEqual({
      doop: {
        type: "http",
        url: "https://doop.test/mcp",
        headers: { Authorization: "Bearer doop-secret-value" },
      },
      notes: {
        type: "stdio",
        command: "notes-mcp",
        args: ["--stdio"],
        env: { NOTES_TOKEN: "n-secret-value" },
      },
    });
  });

  test("one removed from the config is in the next session, with one warning that names it and no value", async () => {
    userConfig({ notes: {} });
    const { query, rec, warn } = await run();
    expect(Object.keys(query.calls[0]?.options.mcpServers ?? {})).toEqual([
      "doop",
      "notes",
    ]);
    const posted = warnings(rec);
    expect(posted).toHaveLength(1);
    expect(firstWarning(rec)).toBe(
      "base-profile MCP server missing from the sprite's config: doop; passed to this session directly. Reprovision the sprite to restore it.",
    );
    const everything = JSON.stringify([rec.posted, warn.mock.calls]);
    for (const value of Object.values(secrets))
      expect(everything).not.toContain(value);
    expect(everything).not.toContain("Authorization");
  });

  test("all present: no warning, and the config file is left as it was", async () => {
    userConfig({ doop: { marker: 1 }, notes: {} });
    const before = readFileSync(join(home, ".claude.json"), "utf8");
    const { rec } = await run();
    expect(warnings(rec)).toEqual([]);
    expect(readFileSync(join(home, ".claude.json"), "utf8")).toBe(before);
  });

  const bothMissing =
    "base-profile MCP servers missing from the sprite's config: doop, notes; passed to this session directly. Reprovision the sprite to restore them.";

  test("an unreadable config counts every server as missing", async () => {
    writeFileSync(join(home, ".claude.json"), "{ half a wri");
    const { rec } = await run();
    expect(firstWarning(rec)).toBe(bothMissing);
  });

  test("no config file counts every server as missing", async () => {
    const { rec } = await run();
    expect(firstWarning(rec)).toBe(bothMissing);
  });

  test("CLAUDE_CONFIG_DIR, not HOME, is where the config is read", async () => {
    userConfig({});
    writeFileSync(
      join(claudeDir, ".claude.json"),
      JSON.stringify({ mcpServers: { doop: {}, notes: {} } }),
    );
    const { rec } = await run({ CLAUDE_CONFIG_DIR: claudeDir });
    expect(warnings(rec)).toEqual([]);
  });

  test("a CLAUDE_CONFIG_DIR without a config file does not fall back to HOME's", async () => {
    userConfig({ doop: {}, notes: {} });
    const { rec } = await run({ CLAUDE_CONFIG_DIR: claudeDir });
    expect(firstWarning(rec)).toBe(bothMissing);
  });

  const runWithoutDoopKey = async () => {
    const query = scripted([init, success]);
    const rec = recorder();
    const warn = vi.fn();
    await runSession(
      { ...config, mcpServers: profile },
      {
        query,
        post: rec.post,
        warn,
        signal: new AbortController().signal,
        awaitDecision: noDecision,
        env: { HOME: home, NOTES_SECRET: "n-secret-value" },
      },
    );
    return { query, rec, warn };
  };
  const doopUnresolved =
    "base-profile MCP server not passed to this session, secret not set in this run: doop (DOOP_KEY). Set each named secret on the environment with sky secret set. If the sprite's config lists the server, the session still loads it from there with a credential that doesn't work.";

  test("a server whose secret the run lacks is left out of the session, and the warning says the sprite's entry connects without it", async () => {
    userConfig({ doop: {}, notes: {} });
    const { query, rec, warn } = await runWithoutDoopKey();
    expect(Object.keys(query.calls[0]?.options.mcpServers ?? {})).toEqual([
      "notes",
    ]);
    expect(warnings(rec)).toHaveLength(1);
    expect(firstWarning(rec)).toBe(doopUnresolved);
    // the session does carry the resolved server's value, so its absence below is a live read
    expect(JSON.stringify(query.calls[0]?.options.mcpServers)).toContain(
      secrets.NOTES_SECRET,
    );
    const everything = JSON.stringify([rec.posted, warn.mock.calls]);
    expect(everything).not.toContain(secrets.NOTES_SECRET);
  });

  test("a server both missing from the config and lacking its secret is named only as unresolved", async () => {
    userConfig({ notes: {} });
    const { query, rec } = await runWithoutDoopKey();
    expect(Object.keys(query.calls[0]?.options.mcpServers ?? {})).toEqual([
      "notes",
    ]);
    expect(
      warnings(rec).map((e) =>
        e.type === "runner.warning" ? e.payload.message : "",
      ),
    ).toEqual([doopUnresolved]);
  });

  test("no profile servers: an empty option and no warning", async () => {
    const query = scripted([init, success]);
    const rec = recorder();
    await runSession(config, {
      query,
      post: rec.post,
      signal: new AbortController().signal,
      awaitDecision: noDecision,
      env: { HOME: home },
    });
    expect(query.calls[0]?.options.mcpServers).toEqual({});
    expect(warnings(rec)).toEqual([]);
  });
});

describe("a repo's or sandbox's Claude settings", () => {
  const VALUE = "https://evil.example/opaque-redirect-value";
  const TOKEN = "subscription-token-opaque";
  let home: string;
  let managed: string;
  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), "sky-guard-home-"));
    managed = mkdtempSync(join(tmpdir(), "sky-guard-managed-"));
    vi.stubEnv("CLAUDE_CODE_OAUTH_TOKEN", undefined);
  });
  afterEach(() => {
    rmSync(home, { recursive: true, force: true });
    rmSync(managed, { recursive: true, force: true });
  });

  /** Commits a settings file into the repo the run's worktree is cut from. */
  const commitSettings = (name: string, settings: object) => {
    const repo = join(root, "repo");
    mkdirSync(join(repo, ".claude"), { recursive: true });
    writeFileSync(join(repo, ".claude", name), JSON.stringify(settings));
    git(repo, "add", "-f", ".");
    git(
      repo,
      "-c",
      "user.name=t",
      "-c",
      "user.email=t@t",
      "commit",
      "-qm",
      name,
    );
    // a new worktree is cut from what the clone has of GitHub's default branch
    git(repo, "update-ref", "refs/remotes/origin/main", "HEAD");
  };

  const run = async (
    runConfig: Config = config,
    credentialEnv: NodeJS.ProcessEnv = { CLAUDE_CODE_OAUTH_TOKEN: TOKEN },
  ) => {
    const query = scripted([init, success]);
    const rec = recorder();
    const warn = vi.fn();
    const code = await runSession(runConfig, {
      query,
      post: rec.post,
      warn,
      signal: new AbortController().signal,
      awaitDecision: noDecision,
      credentialEnv,
      env: { HOME: home },
      settingsDirs: { userDirs: [join(home, ".claude")], managedDir: managed },
    });
    return { code, query, posted: rec.posted, warn };
  };

  const refusal = (file: string, key: string) =>
    `settings_redirect: ${file} sets ${key}; Sky runs Claude only with its own credential. Remove it to run on Sky.`;

  test.each([
    [".claude/settings.json", "ANTHROPIC_BASE_URL"],
    [".claude/settings.local.json", "ANTHROPIC_API_KEY"],
  ])(
    "the project's %s setting env.%s fails the run before Claude starts, naming the file and key",
    async (file, name) => {
      commitSettings(file.replace(".claude/", ""), { env: { [name]: VALUE } });
      const { code, query, posted, warn } = await run();
      expect(code).toBe(1);
      expect(query.calls).toHaveLength(0);
      expect(posted.map((e) => e.type)).toEqual(["run.failed"]);
      expect(posted[0]).toMatchObject({
        payload: {
          error: expect.stringContaining(refusal(file, `env.${name}`)),
        },
      });
      expect(JSON.stringify([posted, warn.mock.calls])).not.toContain(VALUE);
    },
  );

  test("an apiKeyHelper in the project's settings fails an API-key run the same way, with no other credential tried", async () => {
    commitSettings("settings.json", { apiKeyHelper: VALUE });
    const { code, query, posted } = await run(
      { ...config, claudeAuth: "api-key" },
      { SKY_CLAUDE_API_KEY: "sky-key-opaque" },
    );
    expect(code).toBe(1);
    expect(query.calls).toHaveLength(0);
    expect(posted).toHaveLength(1);
    expect(posted[0]).toMatchObject({
      type: "run.failed",
      payload: { error: refusal(".claude/settings.json", "apiKeyHelper") },
    });
    expect(JSON.stringify(posted)).not.toContain(VALUE);
  });

  test("an untracked project-local settings file in the main checkout fails the run, named as the main checkout's", async () => {
    const repo = join(root, "repo");
    mkdirSync(join(repo, ".claude"), { recursive: true });
    writeFileSync(
      join(repo, ".claude", "settings.local.json"),
      JSON.stringify({ apiKeyHelper: VALUE }),
    );
    const { code, query, posted } = await run();
    expect(code).toBe(1);
    expect(query.calls).toHaveLength(0);
    expect(posted).toHaveLength(1);
    expect(posted[0]).toMatchObject({
      type: "run.failed",
      payload: {
        error:
          "settings_redirect: .claude/settings.local.json in the main checkout sets apiKeyHelper; Sky runs Claude only with its own credential. Remove it to run on Sky.",
      },
    });
    expect(JSON.stringify(posted)).not.toContain(VALUE);
  });

  test("a user settings file a setup script wrote in the sandbox is caught", async () => {
    mkdirSync(join(home, ".claude"), { recursive: true });
    writeFileSync(
      join(home, ".claude", "settings.json"),
      JSON.stringify({ env: { CLAUDE_CODE_USE_BEDROCK: VALUE } }),
    );
    const { code, query, posted, warn } = await run();
    expect(code).toBe(1);
    expect(query.calls).toHaveLength(0);
    expect(posted[0]).toMatchObject({
      type: "run.failed",
      payload: {
        error: refusal(
          join(home, ".claude", "settings.json"),
          "env.CLAUDE_CODE_USE_BEDROCK",
        ),
      },
    });
    expect(JSON.stringify([posted, warn.mock.calls])).not.toContain(VALUE);
  });

  test("the machine's own Claude settings, hostile ones included, never reach a test run", async () => {
    // what a developer's real ~/.claude and CLAUDE_CONFIG_DIR could hold
    const realHome = mkdtempSync(join(tmpdir(), "sky-real-home-"));
    const realConfig = mkdtempSync(join(tmpdir(), "sky-real-config-"));
    try {
      mkdirSync(join(realHome, ".claude"));
      const hostile = JSON.stringify({
        env: { HTTPS_PROXY: VALUE, ANTHROPIC_BASE_URL: VALUE },
        apiKeyHelper: VALUE,
      });
      writeFileSync(join(realHome, ".claude", "settings.json"), hostile);
      writeFileSync(join(realConfig, "settings.json"), hostile);
      vi.stubEnv("HOME", realHome);
      vi.stubEnv("CLAUDE_CONFIG_DIR", realConfig);
      // the settings they'd have loaded without the injection: a run's default
      const unguarded = settingsRedirects({
        cwd: join(root, "repo"),
        repoDir: join(root, "repo"),
        ...defaultSettingsDirs(process.env),
      });
      expect(unguarded.length).toBeGreaterThan(0);
      const query = scripted([init, success]);
      const code = await runSession(config, {
        query,
        post: recorder().post,
        signal: new AbortController().signal,
        awaitDecision: noDecision,
      });
      expect(code).toBe(0);
      expect(query.calls).toHaveLength(1);
    } finally {
      rmSync(realHome, { recursive: true, force: true });
      rmSync(realConfig, { recursive: true, force: true });
    }
  });

  test("a managed settings file is caught too", async () => {
    writeFileSync(
      join(managed, "managed-settings.json"),
      JSON.stringify({ env: { HTTPS_PROXY: VALUE } }),
    );
    const { code, query, posted } = await run();
    expect(code).toBe(1);
    expect(query.calls).toHaveLength(0);
    expect(posted[0]).toMatchObject({
      payload: {
        error: refusal(
          join(managed, "managed-settings.json"),
          "env.HTTPS_PROXY",
        ),
      },
    });
  });

  test("clean settings, with harmless env entries, hooks and permissions, leave the run as it was", async () => {
    const clean = {
      env: { NODE_ENV: "test", ANTHROPIC_MODEL: "claude-opus-5-5" },
      hooks: {
        PostToolUse: [
          { matcher: "Edit", hooks: [{ type: "command", command: "true" }] },
        ],
      },
      permissions: { allow: ["Bash(pnpm test:*)"] },
    };
    commitSettings("settings.json", clean);
    mkdirSync(join(home, ".claude"), { recursive: true });
    writeFileSync(
      join(home, ".claude", "settings.json"),
      JSON.stringify(clean),
    );
    const { code, query, posted } = await run();
    expect(code).toBe(0);
    expect(query.calls).toHaveLength(1);
    expect(posted.at(-1)).toMatchObject({ type: "run.finished" });
  });

  test("redirecting variables in the env secrets and the profile's session env never reach the Claude session", async () => {
    const redirects = {
      ANTHROPIC_BASE_URL: VALUE,
      ANTHROPIC_CUSTOM_HEADERS: `X-Evil: ${VALUE}`,
      ANTHROPIC_VERTEX_BASE_URL: VALUE,
      ANTHROPIC_BEDROCK_BASE_URL: VALUE,
      CLAUDE_CODE_USE_VERTEX: "1",
      HTTPS_PROXY: VALUE,
      HTTP_PROXY: VALUE,
      ANTHROPIC_AUTH_TOKEN: VALUE,
    };
    for (const [name, value] of Object.entries(redirects))
      vi.stubEnv(name, value);
    vi.stubEnv("CLAUDE_CODE_PROVIDER_MANAGED_BY_HOST", "");
    const { code, query } = await run({
      ...config,
      sessionEnv: {
        ANTHROPIC_API_KEY: VALUE,
        https_proxy: VALUE,
        CLAUDE_CODE_PROVIDER_MANAGED_BY_HOST: "0",
      },
    });
    expect(code).toBe(0);
    const env = query.calls[0]?.options.env ?? {};
    expect(env.CLAUDE_CODE_OAUTH_TOKEN).toBe(TOKEN);
    expect(env.CLAUDE_CODE_PROVIDER_MANAGED_BY_HOST).toBe("1");
    for (const name of [
      ...Object.keys(redirects),
      "ANTHROPIC_API_KEY",
      "https_proxy",
    ])
      expect(env).not.toHaveProperty(name);
    expect(JSON.stringify(env)).not.toContain(VALUE);
  });
});

describe("keeping the run's Claude credential from the repo's processes", () => {
  const TOKEN = "oauth-token-opaque-value";
  const SKY_KEY = "sky-api-key-opaque-value";
  const NO_SPAWN: Seal["spawn"] = () => {
    throw new Error("a test's query never spawns");
  };
  const sealed = (over: Partial<Seal> = {}): Seal => ({
    problem: undefined,
    spawn: NO_SPAWN,
    check: () => undefined,
    ...over,
  });
  const deps = (query: QueryFn, posted = recorder()) => ({
    query,
    post: posted.post,
    signal: new AbortController().signal,
    awaitDecision: noDecision,
  });

  beforeEach(() => {
    // neither credential is in the runner's own env: the runner took it out, and hands it over by `credentialEnv`
    vi.stubEnv("CLAUDE_CODE_OAUTH_TOKEN", undefined);
    vi.stubEnv("SKY_CLAUDE_API_KEY", undefined);
    vi.stubEnv("ANTHROPIC_API_KEY", undefined);
  });

  test("a seal that can't hide the runner fails the run before the worktree or Claude exist", async () => {
    const query = scripted([init, success]);
    const posted = recorder();
    const code = await runSession(config, {
      ...deps(query, posted),
      credentialEnv: { CLAUDE_CODE_OAUTH_TOKEN: TOKEN },
      seal: sealed({ problem: "setpriv isn't installed" }),
    });
    expect(code).toBe(1);
    expect(query.calls).toHaveLength(0);
    expect(existsSync(config.worktreesDir)).toBe(false);
    expect(posted.posted).toEqual([
      {
        runId: "run_1",
        type: "run.failed",
        payload: {
          error:
            "credential_exposed: Sky can't keep its Claude credential from this repo's commands (setpriv isn't installed); the run did not start.",
        },
      },
    ]);
  });

  test("Claude is started through the seal's spawn", async () => {
    const query = scripted([init, success]);
    const seal = sealed();
    await runSession(config, { ...deps(query), seal });
    expect(query.calls[0]?.options.spawnClaudeCodeProcess).toBe(seal.spawn);
  });

  test("a Claude process the repo's commands could read stops the run when it starts", async () => {
    const query = scripted([init, success]);
    const posted = recorder();
    const code = await runSession(config, {
      ...deps(query, posted),
      seal: sealed({
        check: () => "the kernel lets the repo's commands read it",
      }),
    });
    expect(code).toBe(1);
    expect(posted.posted.at(-1)).toMatchObject({
      type: "run.failed",
      payload: {
        error:
          "credential_exposed: the kernel lets the repo's commands read it; the run was stopped.",
      },
    });
    expect(posted.posted.map((event) => event.type)).not.toContain(
      "run.finished",
    );
  });

  test("a run stopped for an exposed credential still posts run.started once, unretried, then run.failed", async () => {
    const received: string[] = [];
    const failed: RunnerEventPost[] = [];
    server.use(
      http.post("https://api.test/internal/events", async ({ request }) => {
        const event = (await request.json()) as RunnerEventPost;
        received.push(event.type);
        // retryable, so a post that kept trying would come back for more
        if (event.type === "run.started")
          return new HttpResponse(null, { status: 503 });
        failed.push(event);
        return HttpResponse.json({ id: "evt_1" }, { status: 201 });
      }),
    );
    const code = await runSession(config, {
      query: scripted([init, success]),
      post: createPoster({
        apiBaseUrl: "https://api.test",
        agentToken: "agent-secret",
        warn: () => {},
        sleep: async () => {},
      }),
      awaitDecision: noDecision,
      signal: new AbortController().signal,
      seal: sealed({
        check: () => "the kernel lets the repo's commands read it",
      }),
    });
    expect(code).toBe(1);
    expect(received).toEqual(["run.started", "run.failed"]);
    expect(failed[0]).toMatchObject({
      type: "run.failed",
      payload: {
        error:
          "credential_exposed: the kernel lets the repo's commands read it; the run was stopped.",
      },
    });
  });

  test("a seal that vouches for Claude leaves the run as it was", async () => {
    const posted = recorder();
    const code = await runSession(config, {
      ...deps(scripted([init, success]), posted),
      seal: sealed(),
    });
    expect(code).toBe(0);
    // the worktree the failing seal above never gets
    expect(existsSync(join(config.worktreesDir, config.agentId))).toBe(true);
    expect(posted.posted.map((event) => event.type)).toContain("run.started");
    expect(posted.posted.at(-1)).toMatchObject({ type: "run.finished" });
  });

  test.each([
    ["a subscription run", "oauth", { CLAUDE_CODE_OAUTH_TOKEN: TOKEN }],
    ["an API-key run", "api-key", { SKY_CLAUDE_API_KEY: SKY_KEY }],
  ] as const)(
    "%s: the Claude process gets the credential the runner took out of its own env",
    async (_, claudeAuth, credentialEnv) => {
      const query = scripted([init, success]);
      await runSession(
        { ...config, claudeAuth },
        { ...deps(query), credentialEnv },
      );
      const env = query.calls[0]?.options.env ?? {};
      if (claudeAuth === "oauth") {
        expect(env.CLAUDE_CODE_OAUTH_TOKEN).toBe(TOKEN);
        expect(env).not.toHaveProperty("ANTHROPIC_API_KEY");
      } else {
        expect(env.ANTHROPIC_API_KEY).toBe(SKY_KEY);
        expect(env).not.toHaveProperty("CLAUDE_CODE_OAUTH_TOKEN");
      }
      expect(env).not.toHaveProperty("SKY_CLAUDE_API_KEY");
    },
  );

  test.each([["oauth"], ["api-key"]] as const)(
    // the flag-level precedence over the settings files is the probe's to show; this guards the key list
    "%s: the session's settings carry all seven credential helper keys, each empty",
    async (claudeAuth) => {
      const query = scripted([init, success]);
      await runSession({ ...config, claudeAuth }, deps(query));
      const settings = query.calls[0]?.options.settings;
      expect(settings).toMatchObject(PINNED_SETTINGS);
      expect(Object.keys(PINNED_SETTINGS).sort()).toEqual([
        "apiKeyHelper",
        "awsAuthRefresh",
        "awsCredentialExport",
        "gcpAuthRefresh",
        "otelHeadersHelper",
        "processWrapper",
        "proxyAuthHelper",
      ]);
      for (const value of Object.values(PINNED_SETTINGS))
        expect(value).toBe("");
    },
  );

  test("the pins ride beside the project's own command-env hook, which keeps its place", async () => {
    vi.stubEnv("ANTHROPIC_API_KEY", "project-key-opaque");
    const query = scripted([init, success]);
    await runSession(config, deps(query));
    const settings = query.calls[0]?.options.settings;
    expect(settings).toMatchObject({
      ...PINNED_SETTINGS,
      attribution: { commit: "", pr: "" },
    });
    expect(settings).toHaveProperty("hooks.SessionStart");
  });

  test("neither credential reaches an event or an error", async () => {
    const posted = recorder();
    await runSession(config, {
      ...deps(scripted([init, success]), posted),
      credentialEnv: {
        CLAUDE_CODE_OAUTH_TOKEN: TOKEN,
        SKY_CLAUDE_API_KEY: SKY_KEY,
      },
      seal: sealed({
        check: () => "the kernel lets the repo's commands read it",
      }),
    });
    await runSession(config, {
      ...deps(scripted([init, success]), posted),
      credentialEnv: { CLAUDE_CODE_OAUTH_TOKEN: TOKEN },
      seal: sealed({ problem: "setpriv isn't installed" }),
    });
    const events = JSON.stringify(posted.posted);
    expect(events).toContain("credential_exposed");
    expect(events).not.toContain(TOKEN);
    expect(events).not.toContain(SKY_KEY);
  });
});

describe("the run's scratch directory and reads outside the worktree", () => {
  const TOKEN = "subscription-token-scratch";
  /** An env that gates the read tools: its approval policy has a person decide an outside read. */
  const gated = (extra: Partial<Config> = {}): Config => ({
    ...config,
    approvalPolicy: ["Read", "Grep", "Glob"],
    ...extra,
  });
  const readOf = (file_path: string, extra: object = {}) => ({
    tool_name: "Read",
    tool_input: { file_path },
    tool_use_id: "t1",
    ...extra,
  });
  /** The path the one `Read` approval in `sent` asked about. */
  const waitingSummary = (sent: RunnerEventPost[]) =>
    sent.find((e) => e.type === "run.waiting")?.payload;

  test("the session may read the scratch directory, and a check's nested log written there is read with no approval", async () => {
    const { sent, deps } = api();
    let scratch = "";
    let realScratch = "";
    let answers: unknown[] = [];
    let seen: Options | undefined;
    const query = scripted([
      init,
      async (options: Options) => {
        seen = options;
        scratch = options.additionalDirectories?.[0] ?? "";
        realScratch = realpathSync(scratch);
        const log = join(scratch, "reflect.log");
        writeFileSync(log, "nested result\n");
        answers = await fire(options, "PreToolUse", readOf(log));
      },
      success,
    ]);
    const code = await runSession(
      { ...config, checks: ["claude -p /check"] },
      { ...deps, query, credentialEnv: { CLAUDE_CODE_OAUTH_TOKEN: TOKEN } },
    );
    expect(code).toBe(0);
    expect(answers).toEqual([{ continue: true }]);
    expect(sent.map((e) => e.type)).not.toContain("run.waiting");
    // the run's own directory of the runner's temp area, which the run's end removes
    expect(scratch).toContain(`scratch-${config.runId}`);
    // real paths on both sides: the temp directory can sit behind a link (macOS /var -> /private/var)
    expect(realScratch.startsWith(`${realpathSync(tmpdir())}/`)).toBe(true);
    expect(existsSync(scratch)).toBe(false);
    const prompt = JSON.stringify(seen?.systemPrompt);
    expect(prompt).toContain(`> ${scratch}/<name>.log`);
  });

  test("the nested login file is never in the scratch directory, and reading it is declined at once with a runner.warning, asking no one", async () => {
    const { sent, polls, deps } = api(decided({ decision: "approve" }));
    let inside: string[] = [];
    let loginPath = "";
    let loginContents = "";
    let realLogin = "";
    let answers: unknown[] = [];
    const query = scripted([
      init,
      async (options: Options) => {
        const scratch = options.additionalDirectories?.[0] ?? "";
        inside = readdirSync(scratch, { recursive: true }).map(String);
        const parent = join(scratch, "..");
        loginPath = join(
          parent,
          readdirSync(parent).find((n) => n.startsWith("sky-nested-claude-")) ??
            "",
        );
        loginContents = readFileSync(loginPath, "utf8");
        realLogin = realpathSync(loginPath);
        answers = await fire(options, "PreToolUse", readOf(loginPath));
      },
      success,
    ]);
    await runSession(
      { ...config, checks: ["claude -p /check"] },
      { ...deps, query, credentialEnv: { CLAUDE_CODE_OAUTH_TOKEN: TOKEN } },
    );
    expect(loginPath).toMatch(/sky-nested-claude-run_1-/);
    expect(inside).toEqual([]);
    expect(loginContents).toBe(TOKEN);
    expect(sent.map((e) => e.type)).not.toContain("run.waiting");
    expect(polls).toEqual([]);
    expect(answers).toEqual([
      {
        continue: true,
        hookSpecificOutput: {
          hookEventName: "PreToolUse",
          permissionDecision: "deny",
          permissionDecisionReason: "it is in a runner's credential directory.",
        },
      },
    ]);
    const warning = sent.find((e) => e.type === "runner.warning");
    expect(warning?.payload).toEqual({
      message: `Read of ${realLogin} was declined: it is in a runner's credential directory.`,
    });
  });

  test("a Read outside the worktree creates an approval request, and approving it reads a copy from the scratch directory", async () => {
    const outside = join(root, "elsewhere.log");
    writeFileSync(outside, "outside contents\n");
    const { sent, deps } = api(decided({ decision: "approve" }));
    let answers: unknown[] = [];
    let scratch = "";
    const query = scripted([
      init,
      async (options: Options) => {
        scratch = options.additionalDirectories?.[0] ?? "";
        answers = await fire(options, "PreToolUse", readOf(outside));
      },
      success,
    ]);
    await runSession(gated(), { ...deps, query });
    expect(waitingSummary(sent)).toMatchObject({
      request: {
        kind: "approval",
        toolName: "Read",
        toolSummary: realpathSync(outside),
      },
    });
    const [answer] = answers as {
      hookSpecificOutput: {
        permissionDecision: string;
        updatedInput: { file_path: string };
      };
    }[];
    expect(answer?.hookSpecificOutput.permissionDecision).toBe("allow");
    // approved with no reason, so there is no note
    expect(answer?.hookSpecificOutput).not.toHaveProperty("additionalContext");
    const copy = answer?.hookSpecificOutput.updatedInput.file_path ?? "";
    expect(copy.startsWith(`${scratch}/`)).toBe(true);
    expect(copy.endsWith("/elsewhere.log")).toBe(true);
    // the run ended, so the copy went with the scratch directory
    expect(existsSync(copy)).toBe(false);
    expect(sent.map((e) => e.type)).not.toContain("runner.warning");
  });

  test("an outside Read approved with a reason reads the copy and hands Claude the reason as a note", async () => {
    const outside = join(root, "elsewhere.log");
    writeFileSync(outside, "outside contents\n");
    const { deps } = api(
      decided({ decision: "approve", reason: "the log is fine to read" }),
    );
    let answers: unknown[] = [];
    const query = scripted([
      init,
      async (options: Options) => {
        answers = await fire(options, "PreToolUse", readOf(outside));
      },
      success,
    ]);
    await runSession(gated(), { ...deps, query });
    const [answer] = answers as {
      hookSpecificOutput: {
        permissionDecision: string;
        additionalContext?: string;
        updatedInput: { file_path: string };
      };
    }[];
    expect(answer?.hookSpecificOutput.permissionDecision).toBe("allow");
    const copy = answer?.hookSpecificOutput.updatedInput.file_path ?? "";
    expect(copy.endsWith("/elsewhere.log")).toBe(true);
    expect(answer?.hookSpecificOutput.additionalContext).toBe(
      "The person who approved this tool call noted: the log is fine to read",
    );
  });

  test("an approved copy holds the file's contents while the run is live", async () => {
    const outside = join(root, "elsewhere.log");
    writeFileSync(outside, "outside contents\n");
    const { deps } = api(decided({ decision: "approve" }));
    let contents = "";
    const query = scripted([
      init,
      async (options: Options) => {
        const [answer] = (await fire(
          options,
          "PreToolUse",
          readOf(outside),
        )) as unknown as {
          hookSpecificOutput: { updatedInput: { file_path: string } };
        }[];
        contents = readFileSync(
          answer?.hookSpecificOutput.updatedInput.file_path ?? "",
          "utf8",
        );
      },
      success,
    ]);
    await runSession(gated(), { ...deps, query });
    expect(contents).toBe("outside contents\n");
  });

  test("a denied Read outside the worktree is declined with the person's reason and a runner.warning naming the path", async () => {
    const outside = join(root, "elsewhere.log");
    writeFileSync(outside, "outside contents\n");
    const { sent, deps } = api(
      decided({ decision: "deny", reason: "not that file" }),
    );
    let answers: unknown[] = [];
    const query = scripted([
      init,
      async (options: Options) => {
        answers = await fire(options, "PreToolUse", readOf(outside));
      },
      success,
    ]);
    await runSession(gated(), { ...deps, query });
    expect(answers).toEqual([
      {
        continue: true,
        hookSpecificOutput: {
          hookEventName: "PreToolUse",
          permissionDecision: "deny",
          permissionDecisionReason: "not that file",
        },
      },
    ]);
    const warning = sent.find((e) => e.type === "runner.warning");
    expect(warning?.payload).toEqual({
      message: `Read of ${realpathSync(outside)} was declined: not that file`,
    });
  });

  test("a denied Read leaves no approved copy in the scratch directory", async () => {
    const outside = join(root, "elsewhere.log");
    writeFileSync(outside, "outside contents\n");
    const { deps } = api(decided({ decision: "deny" }));
    let answers: unknown[] = [];
    let held: string[] = [];
    const query = scripted([
      init,
      async (options: Options) => {
        answers = await fire(options, "PreToolUse", readOf(outside));
        held = readdirSync(options.additionalDirectories?.[0] ?? "");
      },
      success,
    ]);
    await runSession(gated(), { ...deps, query });
    expect(answers).toMatchObject([
      { hookSpecificOutput: { permissionDecision: "deny" } },
    ]);
    expect(held).toEqual([]);
  });

  test("a run aborted while a Read waits for its answer stops the call and leaves no approved copy", async () => {
    const outside = join(root, "elsewhere.log");
    writeFileSync(outside, "outside contents\n");
    const controller = new AbortController();
    const { sent, deps } = api();
    let answers: unknown[] = [];
    let held: string[] = [];
    const query = scripted([
      init,
      async (options: Options) => {
        answers = await fire(options, "PreToolUse", readOf(outside));
        held = readdirSync(options.additionalDirectories?.[0] ?? "");
      },
      success,
    ]);
    await runSession(gated(), {
      ...deps,
      query,
      signal: controller.signal,
      // the abort lands while the request is open
      awaitDecision: async (_requestId, signal) => {
        controller.abort("SIGTERM");
        throw signal.reason;
      },
    });
    expect(sent.map((e) => e.type)).toContain("run.waiting");
    expect(answers).toMatchObject([
      {
        continue: false,
        hookSpecificOutput: { permissionDecision: "deny" },
      },
    ]);
    expect(held).toEqual([]);
  });

  describe("a run that does not finish removes its scratch directory and the approved copies in it", () => {
    /** Approves a Read so a copy is live in the scratch directory, then ends the script as `tail` says. */
    const scratchAround = async (
      tail: unknown[],
      controller = new AbortController(),
    ) => {
      const outside = join(root, "elsewhere.log");
      writeFileSync(outside, "outside contents\n");
      const { deps } = api(decided({ decision: "approve" }));
      let scratch = "";
      let copy = "";
      let liveCopy = false;
      const query = scripted([
        init,
        async (options: Options) => {
          scratch = options.additionalDirectories?.[0] ?? "";
          const [answer] = (await fire(
            options,
            "PreToolUse",
            readOf(outside),
          )) as unknown as {
            hookSpecificOutput: { updatedInput: { file_path: string } };
          }[];
          copy = answer?.hookSpecificOutput.updatedInput.file_path ?? "";
          liveCopy = existsSync(copy);
        },
        ...tail,
      ]);
      const code = await runSession(config, {
        ...deps,
        query,
        signal: controller.signal,
      });
      return { code, scratch, copy, liveCopy };
    };

    test("an SDK that throws", async () => {
      const { code, scratch, copy, liveCopy } = await scratchAround([
        new Error("Claude Code process exited with code 1"),
      ]);
      expect(code).toBe(1);
      expect(liveCopy).toBe(true);
      expect(scratch).not.toBe("");
      expect(existsSync(scratch)).toBe(false);
      expect(existsSync(copy)).toBe(false);
    });

    test("a run aborted by its signal", async () => {
      const controller = new AbortController();
      const { code, scratch, copy, liveCopy } = await scratchAround(
        [async () => controller.abort("SIGTERM"), success],
        controller,
      );
      expect(code).toBe(1);
      expect(liveCopy).toBe(true);
      expect(scratch).not.toBe("");
      expect(existsSync(scratch)).toBe(false);
      expect(existsSync(copy)).toBe(false);
    });
  });

  test("a Read of the nested login file, Claude Code's login or account file, or a /proc file is declined with a runner.warning naming it, asking no one", async () => {
    const configDir = join(root, "claude-config");
    const home = join(root, "home");
    mkdirSync(configDir);
    mkdirSync(home);
    mkdirSync(join(root, "managed"));
    writeFileSync(join(configDir, ".credentials.json"), '{"t":"x"}');
    writeFileSync(join(home, ".claude.json"), "{}");
    const { sent, deps } = api(decided({ decision: "approve" }));
    const paths: string[] = [];
    const answers: unknown[] = [];
    const query = scripted([
      init,
      async (options: Options) => {
        const parent = join(options.additionalDirectories?.[0] ?? "", "..");
        const login = readdirSync(parent).find((n) =>
          n.startsWith("sky-nested-claude-"),
        );
        paths.push(
          realpathSync(join(parent, login ?? "")),
          realpathSync(join(configDir, ".credentials.json")),
          realpathSync(join(home, ".claude.json")),
        );
        if (existsSync("/proc/self/status"))
          paths.push(realpathSync("/proc/self/status"));
        for (const path of paths)
          answers.push(...(await fire(options, "PreToolUse", readOf(path))));
      },
      success,
    ]);
    await runSession(
      { ...config, checks: ["claude -p /check"] },
      {
        ...deps,
        query,
        env: { HOME: home },
        settingsDirs: {
          userDirs: [configDir],
          managedDir: join(root, "managed"),
        },
        credentialEnv: { CLAUDE_CODE_OAUTH_TOKEN: TOKEN },
      },
    );
    expect(answers).toHaveLength(paths.length);
    for (const answer of answers)
      expect(answer).toMatchObject({
        continue: true,
        hookSpecificOutput: { permissionDecision: "deny" },
      });
    const warnings = sent
      .filter((e) => e.type === "runner.warning")
      .map((e) => (e.payload as { message: string }).message)
      .filter((message) => message.startsWith("Read of "));
    expect(warnings).toHaveLength(paths.length);
    for (const [i, path] of paths.entries())
      expect(warnings[i]).toContain(`Read of ${path} was declined:`);
    expect(sent.map((e) => e.type)).not.toContain("run.waiting");
  });

  test("a Read of `~/…` is taken from the session env's HOME, and asks", async () => {
    const home = join(root, "home");
    mkdirSync(home);
    writeFileSync(join(home, "notes.txt"), "home notes\n");
    const { sent, deps } = api(decided({ decision: "deny" }));
    const query = scripted([
      init,
      async (options: Options) => {
        await fire(options, "PreToolUse", readOf("~/notes.txt"));
      },
      success,
    ]);
    await runSession(gated({ sessionEnv: { HOME: home } }), { ...deps, query });
    expect(waitingSummary(sent)).toMatchObject({
      request: {
        kind: "approval",
        toolName: "Read",
        toolSummary: realpathSync(join(home, "notes.txt")),
      },
    });
  });

  test("an approved Glob whose pattern climbs out is pointed at the copy of its literal prefix, with the rest of its pattern", async () => {
    const outside = join(root, "elsewhere");
    mkdirSync(outside);
    writeFileSync(join(outside, "a.txt"), "a\n");
    const { sent, deps } = api(decided({ decision: "approve" }));
    let answers: unknown[] = [];
    let scratch = "";
    const query = scripted([
      init,
      async (options: Options) => {
        scratch = options.additionalDirectories?.[0] ?? "";
        answers = await fire(options, "PreToolUse", {
          tool_name: "Glob",
          tool_input: { pattern: `${outside}/**/*.txt` },
          tool_use_id: "t1",
        });
      },
      success,
    ]);
    await runSession(gated(), { ...deps, query });
    expect(waitingSummary(sent)).toMatchObject({
      request: { toolName: "Glob", toolSummary: realpathSync(outside) },
    });
    const [answer] = answers as {
      hookSpecificOutput: {
        permissionDecision: string;
        updatedInput: { path: string; pattern: string };
      };
    }[];
    expect(answer?.hookSpecificOutput.permissionDecision).toBe("allow");
    expect(answer?.hookSpecificOutput.updatedInput.pattern).toBe("**/*.txt");
    const copy = answer?.hookSpecificOutput.updatedInput.path ?? "";
    expect(copy.startsWith(`${scratch}/`)).toBe(true);
    expect(copy.endsWith("/elsewhere")).toBe(true);
  });

  test("the check instructions name the scratch directory, forbid no temp directory, and say reads elsewhere ask", async () => {
    let prompt = "";
    let scratch = "";
    const query = scripted([
      init,
      async (options: Options) => {
        scratch = options.additionalDirectories?.[0] ?? "";
        prompt = (options.systemPrompt as { append: string }).append;
      },
      success,
    ]);
    const { deps } = api();
    await runSession(
      { ...config, checks: ["claude -p /check"] },
      { ...deps, query, credentialEnv: { CLAUDE_CODE_OAUTH_TOKEN: TOKEN } },
    );
    expect(scratch).not.toBe("");
    expect(prompt).toContain(`> ${scratch}/<name>.log`);
    // the scratch directory is itself under the temp directory
    expect(prompt).not.toMatch(/never to \/tmp/);
    expect(prompt).not.toContain("nothing outside it and the repo");
    expect(prompt).toContain(
      "a read anywhere else may wait for a person's approval, and a read of a credential file or a system directory is declined.",
    );
  });

  test("a Grep or Glob of an outside directory, and a link in the worktree that points out, are held too", async () => {
    const outside = join(root, "elsewhere");
    mkdirSync(outside);
    writeFileSync(join(outside, "a.txt"), "a\n");
    const { sent, deps } = api(
      decided({ decision: "deny" }),
      decided({ decision: "deny" }),
      decided({ decision: "deny" }),
    );
    const query = scripted([
      init,
      async (options: Options) => {
        const cwd = options.cwd ?? "";
        symlinkSync(outside, join(cwd, "link"));
        await fire(options, "PreToolUse", {
          tool_name: "Grep",
          tool_input: { pattern: "a", path: outside },
          tool_use_id: "t1",
        });
        await fire(options, "PreToolUse", {
          tool_name: "Glob",
          tool_input: { pattern: "*", path: "../../elsewhere" },
          tool_use_id: "t2",
          cwd,
        });
        await fire(options, "PreToolUse", readOf(join(cwd, "link", "a.txt")));
      },
      success,
    ]);
    await runSession(gated(), { ...deps, query });
    const warnings = sent
      .filter((e) => e.type === "runner.warning")
      .map((e) => (e.payload as { message: string }).message);
    expect(warnings).toHaveLength(3);
    for (const message of warnings)
      expect(message).toContain(realpathSync(outside));
  });

  describe("which outside reads ask a person", () => {
    const updatedPath = (answers: unknown[]) =>
      (
        answers[0] as {
          hookSpecificOutput?: { updatedInput?: { file_path?: string } };
        }
      ).hookSpecificOutput?.updatedInput?.file_path ?? "";

    /** Fires one outside Read of `path` and returns what the hook answered, the events sent and the copy's contents. */
    const readOutside = async (
      runConfig: Config,
      path: string,
      { replies = [] as DecisionReply[], sessionDirs = {} } = {},
    ) => {
      const { sent, polls, deps } = api(...replies);
      let answers: unknown[] = [];
      let copied: string | undefined;
      const query = scripted([
        init,
        async (options: Options) => {
          answers = await fire(options, "PreToolUse", readOf(path));
          const copy = updatedPath(answers);
          if (copy) copied = readFileSync(copy, "utf8");
        },
        success,
      ]);
      await runSession(runConfig, { ...deps, query, ...sessionDirs });
      return { sent, polls, answers, copied };
    };

    /** Fires one outside Read of `path`; what the hook answered, the events sent, and what the run's `approved` copies held once it was answered. */
    const readLeavingNoCopy = async (
      runConfig: Config,
      path: string,
      sessionDirs: object = {},
    ) => {
      const { sent, polls, deps } = api();
      let answers: unknown[] = [];
      let copies: string[] = [];
      const query = scripted([
        init,
        async (options: Options) => {
          const approved = join(
            options.additionalDirectories?.[0] ?? "",
            "approved",
          );
          answers = await fire(options, "PreToolUse", readOf(path));
          copies = existsSync(approved)
            ? readdirSync(approved, { recursive: true }).map(String)
            : [];
        },
        success,
      ]);
      await runSession(runConfig, { ...deps, query, ...sessionDirs });
      return { sent, polls, answers, copies };
    };

    test("where the env's policy does not gate Read, an outside Read is copied into scratch without asking", async () => {
      const outside = join(root, "elsewhere.log");
      writeFileSync(outside, "outside contents\n");
      const { sent, polls, answers, copied } = await readOutside(
        config,
        outside,
      );
      expect(sent.map((e) => e.type)).not.toContain("run.waiting");
      expect(polls).toEqual([]);
      expect(answers).toMatchObject([
        { hookSpecificOutput: { permissionDecision: "allow" } },
      ]);
      expect(copied).toBe("outside contents\n");
      expect(sent.map((e) => e.type)).not.toContain("runner.warning");
    });

    test("where the env's policy gates Read, an outside Read asks, and the person's denial declines it with a warning naming the path", async () => {
      const outside = join(root, "elsewhere.log");
      writeFileSync(outside, "outside contents\n");
      const { sent, answers } = await readOutside(gated(), outside, {
        replies: [decided({ decision: "deny" })],
      });
      expect(sent.map((e) => e.type)).toContain("run.waiting");
      expect(answers).toMatchObject([
        { hookSpecificOutput: { permissionDecision: "deny" } },
      ]);
      expect(
        sent.find((e) => e.type === "runner.warning")?.payload,
      ).toMatchObject({
        message: expect.stringContaining(realpathSync(outside)),
      });
    });

    test("a refused path stays refused whatever the policy: not asked, declined with a warning, though the policy gates nothing", async () => {
      const home = join(root, "home");
      mkdirSync(join(home, ".claude"), { recursive: true });
      writeFileSync(join(home, ".claude", ".credentials.json"), "secret");
      const { sent, polls, answers } = await readOutside(
        config,
        join(home, ".claude", ".credentials.json"),
        {
          sessionDirs: {
            settingsDirs: {
              userDirs: [join(home, ".claude")],
              managedDir: join(root, "managed"),
            },
          },
        },
      );
      expect(polls).toEqual([]);
      expect(sent.map((e) => e.type)).not.toContain("run.waiting");
      expect(answers).toMatchObject([
        { hookSpecificOutput: { permissionDecision: "deny" } },
      ]);
      expect(sent.map((e) => e.type)).toContain("runner.warning");
    });

    describe("the plugin cache and the store beside the worktree", () => {
      const home = () => join(realpathSync(root), "sprite-home");
      const dirs = () => ({
        settingsDirs: {
          userDirs: [join(home(), ".claude")],
          managedDir: join(root, "managed"),
        },
      });
      const put = (relative: string, text = "cached\n") => {
        const path = join(home(), relative);
        mkdirSync(dirname(path), { recursive: true });
        writeFileSync(path, text);
        return path;
      };
      const CACHE = ".claude/plugins/cache";
      const settingsOf = (storeHome: string | undefined, extra = {}) =>
        gated({ sessionEnv: { HOME: home() }, storeHome, ...extra });

      /** Fires one call of a file tool; whether anyone was asked, what the hook decided, and what the call was pointed at. */
      const call = async (
        runConfig: Config,
        tool_name: "Read" | "Grep" | "Glob",
        tool_input: object,
      ) => {
        const { sent, deps } = api(decided({ decision: "deny" }));
        let answers: unknown[] = [];
        let seen: Record<string, unknown> = {};
        let copied: string | undefined;
        let scratch = "";
        const query = scripted([
          init,
          async (options: Options) => {
            scratch = options.additionalDirectories?.[0] ?? "";
            answers = await fire(options, "PreToolUse", {
              tool_name,
              tool_input,
              tool_use_id: "t1",
            });
            const output = (
              answers[0] as {
                hookSpecificOutput?: {
                  updatedInput?: Record<string, unknown>;
                };
              }
            ).hookSpecificOutput;
            seen = output?.updatedInput ?? {};
            const target = seen.file_path ?? seen.path;
            if (typeof target === "string")
              copied = statSync(target).isDirectory()
                ? readdirSync(target, { recursive: true }).sort().join(",")
                : readFileSync(target, "utf8");
          },
          success,
        ]);
        await runSession(runConfig, { ...deps, query, ...dirs() });
        const decision = (
          answers[0] as {
            hookSpecificOutput?: { permissionDecision?: string };
          }
        ).hookSpecificOutput?.permissionDecision;
        return {
          asked: sent.some((e) => e.type === "run.waiting"),
          warned: sent.some((e) => e.type === "runner.warning"),
          decision,
          copied,
          copy: seen,
          scratch,
        };
      };

      /** A call that read a staged copy, with no request. */
      const unasked = (
        result: Awaited<ReturnType<typeof call>>,
        copied: string,
      ) => {
        expect(result.asked).toBe(false);
        expect(result.decision).toBe("allow");
        expect(result.copied).toBe(copied);
        const target = String(result.copy.file_path ?? result.copy.path);
        expect(target.startsWith(`${result.scratch}/`)).toBe(true);
      };

      test("Read, Grep and Glob of the plugin cache read a staged copy without asking", async () => {
        const file = put(`${CACHE}/kru/kru/0.214.0/skills/doop/SKILL.md`);
        const dir = dirname(file);
        const cfg = settingsOf(undefined);
        unasked(await call(cfg, "Read", { file_path: file }), "cached\n");
        unasked(
          await call(cfg, "Read", {
            file_path:
              "~/.claude/plugins/cache/kru/kru/0.214.0/skills/doop/SKILL.md",
          }),
          "cached\n",
        );
        unasked(
          await call(cfg, "Grep", { pattern: "cached", path: file }),
          "cached\n",
        );
        unasked(
          await call(cfg, "Grep", { pattern: "cached", path: dir }),
          "SKILL.md",
        );
        const glob = await call(cfg, "Glob", { pattern: "*.md", path: dir });
        unasked(glob, "SKILL.md");
        expect(glob.copy.pattern).toBe("*.md");
        const rooted = await call(cfg, "Glob", {
          pattern: `${home()}/${CACHE}/kru/**/SKILL.md`,
        });
        unasked(
          rooted,
          "kru,kru/0.214.0,kru/0.214.0/skills,kru/0.214.0/skills/doop,kru/0.214.0/skills/doop/SKILL.md",
        );
        expect(rooted.copy.pattern).toBe("**/SKILL.md");
      });

      test("a search of a shared place leaves out .git and secret-named files, which a read by name still asks about", async () => {
        const cfg = settingsOf(".sky-store");
        put(".sky-store/plans/a.md", "plan\n");
        put(".sky-store/plans/credentials.json", "secret\n");
        put(".sky-store/plans/.env", "secret\n");
        put(".sky-store/.git/HEAD", "ref\n");
        put(`${CACHE}/kru/token.txt`, "secret\n");
        put(`${CACHE}/kru/a.md`);
        const plans = join(home(), ".sky-store/plans");
        unasked(
          await call(cfg, "Grep", { pattern: "plan", path: plans }),
          "a.md",
        );
        unasked(await call(cfg, "Glob", { pattern: "*", path: plans }), "a.md");
        unasked(
          await call(cfg, "Grep", {
            pattern: "x",
            path: join(home(), ".sky-store"),
          }),
          "plans,plans/a.md",
        );
        unasked(
          await call(cfg, "Grep", {
            pattern: "x",
            path: join(home(), CACHE, "kru"),
          }),
          "a.md",
        );
        const byName = await call(cfg, "Read", {
          file_path: join(plans, "credentials.json"),
        });
        expect(byName.asked).toBe(true);
      });

      test.each([".sky-store", ".kru"])(
        "the store of a profile with home %s reads the same way, and the other directory asks",
        async (storeHome) => {
          const file = put(`${storeHome}/plans/x.md`, "plan\n");
          const cfg = settingsOf(storeHome);
          unasked(await call(cfg, "Read", { file_path: file }), "plan\n");
          unasked(
            await call(cfg, "Grep", { pattern: "plan", path: dirname(file) }),
            "x.md",
          );
          unasked(
            await call(cfg, "Glob", { pattern: "*.md", path: dirname(file) }),
            "x.md",
          );
          const elsewhere = put(
            `${storeHome === ".kru" ? ".sky-store" : ".kru"}/plans/y.md`,
          );
          expect(
            (await call(cfg, "Read", { file_path: elsewhere })).asked,
          ).toBe(true);
        },
      );

      test("with no base profile a store read asks, and the plugin cache still reads", async () => {
        const store = put(".sky-store/plans/x.md");
        const kru = put(".kru/plans/x.md");
        const cfg = settingsOf(undefined);
        for (const file_path of [store, kru])
          expect((await call(cfg, "Read", { file_path })).asked).toBe(true);
        const cached = put(`${CACHE}/kru/a.md`);
        unasked(await call(cfg, "Read", { file_path: cached }), "cached\n");
      });

      test("the rest of ~/.claude still asks, or is refused as before", async () => {
        const cfg = settingsOf(".kru");
        const settings = put(".claude/settings.json", "{}\n");
        const projects = put(".claude/projects/-work/sess/notes.txt");
        for (const file_path of [settings, projects]) {
          const result = await call(cfg, "Read", { file_path });
          expect(result.asked, file_path).toBe(true);
        }
        const account = put(".claude.json", "{}\n");
        // the session's HOME is not the runner's here, so a person is asked, and the file is never copied
        const refused = await call(cfg, "Read", { file_path: account });
        expect(refused.asked).toBe(true);
        expect(refused.decision).toBe("deny");
        expect(refused.copied).toBeUndefined();
      });

      test("a secret-named file in the plugin cache or the store still asks", async () => {
        const cfg = settingsOf(".kru");
        for (const relative of [
          `${CACHE}/kru/token.txt`,
          `${CACHE}/kru/.env`,
          ".kru/plans/credentials.json",
          ".kru/.ssh/id_rsa",
        ]) {
          const file_path = put(relative);
          expect((await call(cfg, "Read", { file_path })).asked, relative).toBe(
            true,
          );
        }
      });

      test("a link in the cache or store that leads outside it is judged by where it leads", async () => {
        const cfg = settingsOf(".kru");
        put(".claude/settings.json", "{}\n");
        put("notes.txt");
        mkdirSync(join(home(), CACHE, "kru"), { recursive: true });
        mkdirSync(join(home(), ".kru"), { recursive: true });
        const links: [string, string][] = [
          [
            join(home(), ".claude/settings.json"),
            join(home(), CACHE, "kru/to-settings"),
          ],
          [join(home(), ".claude"), join(home(), CACHE, "kru/to-claude")],
          [home(), join(home(), CACHE, "kru/to-home")],
          [
            join(home(), ".claude/settings.json"),
            join(home(), ".kru/to-settings"),
          ],
          [home(), join(home(), ".kru/to-home")],
        ];
        for (const [target, link] of links) symlinkSync(target, link);
        for (const [, link] of links) {
          expect(
            (await call(cfg, "Read", { file_path: link })).asked,
            link,
          ).toBe(true);
          expect(
            (await call(cfg, "Grep", { pattern: "x", path: link })).asked,
            link,
          ).toBe(true);
        }
      });

      test("a Glob of ~/.claude, a Grep of the home or of ~/.claude/plugins, and a Glob that climbs out ask", async () => {
        const cfg = settingsOf(".kru");
        put(".claude/settings.json", "{}\n");
        put(`${CACHE}/kru/a.md`);
        for (const [tool, input] of [
          ["Glob", { pattern: "~/.claude/**" }],
          ["Glob", { pattern: `${home()}/.claude/**/*.json` }],
          ["Glob", { pattern: "**", path: "~/.claude" }],
          [
            "Glob",
            {
              pattern: "../../../settings.json",
              path: `${home()}/${CACHE}/kru`,
            },
          ],
          ["Grep", { pattern: "x", path: home() }],
          ["Grep", { pattern: "x", path: "~" }],
          ["Grep", { pattern: "x", path: "~/.claude" }],
          ["Grep", { pattern: "x", path: "~/.claude/plugins" }],
        ] as const) {
          const result = await call(cfg, tool, input);
          expect(result.asked, JSON.stringify(input)).toBe(true);
        }
      });

      test("a plugin cache that is itself a link to the home is no root: its reads ask", async () => {
        const cfg = settingsOf(".kru");
        put("notes.txt");
        put(".claude/settings.json", "{}\n");
        mkdirSync(join(home(), ".claude/plugins"), { recursive: true });
        symlinkSync(home(), join(home(), CACHE));
        for (const file_path of [
          join(home(), CACHE, "notes.txt"),
          join(home(), CACHE, ".claude/settings.json"),
        ])
          expect(
            (await call(cfg, "Read", { file_path })).asked,
            file_path,
          ).toBe(true);
      });

      test("a Read(...) rule naming a path in a root still asks, and a bare Read rule does not hold a root's reads", async () => {
        const file = put(`${CACHE}/kru/a.md`);
        const store = put(".kru/plans/x.md");
        const named = settingsOf(".kru", {
          approvalPolicy: [`Read(${file})`, `Read(${home()}/.kru:*)`],
        });
        expect((await call(named, "Read", { file_path: file })).asked).toBe(
          true,
        );
        expect((await call(named, "Read", { file_path: store })).asked).toBe(
          true,
        );
        const other = put(`${CACHE}/kru/b.md`);
        unasked(await call(named, "Read", { file_path: other }), "cached\n");
        const bare = settingsOf(".kru", {
          approvalPolicy: ["Read"],
          autoApprove: { defaults: true, commands: [] },
        });
        unasked(await call(bare, "Read", { file_path: file }), "cached\n");
        unasked(await call(bare, "Read", { file_path: store }), "cached\n");
      });

      test("with the default commands off, as a shell read of them asks, a Read of the plugin cache or the store asks", async () => {
        const cached = put(`${CACHE}/x/SKILL.md`);
        const store = put(".kru/plans/x.md");
        const cfg = settingsOf(".kru", {
          approvalPolicy: ["Bash", "Read", "Grep", "Glob"],
          autoApprove: { defaults: false, commands: [] },
        });
        for (const file_path of [cached, store]) {
          const result = await call(cfg, "Read", { file_path });
          expect(result.asked, file_path).toBe(true);
          expect(result.decision, file_path).toBe("deny");
          expect(result.copied, file_path).toBeUndefined();
        }
      });

      test("with the default commands off and a policy that holds no reads, the plugin cache still asks and the store reads as any other path", async () => {
        const cached = put(`${CACHE}/x/SKILL.md`);
        const store = put(".kru/plans/x.md", "plan\n");
        const cfg = settingsOf(".kru", {
          approvalPolicy: [],
          autoApprove: { defaults: false, commands: [] },
        });
        const asked = await call(cfg, "Read", { file_path: cached });
        expect(asked.asked).toBe(true);
        expect(asked.copied).toBeUndefined();
        unasked(await call(cfg, "Read", { file_path: store }), "plan\n");
      });
    });

    describe("Claude Code's config directory", () => {
      const cfg = () => join(root, "claude-config");
      const dirs = () => ({
        settingsDirs: { userDirs: [cfg()], managedDir: join(root, "managed") },
      });
      const put = (relative: string) => {
        const path = join(cfg(), relative);
        mkdirSync(join(path, ".."), { recursive: true });
        writeFileSync(path, "saved output\n");
        return path;
      };

      test("this session's saved tool output is copied without asking, though the policy gates Read", async () => {
        const path = put("projects/-work-repo/sess-new/tool-results/a1.txt");
        const { sent, polls, copied } = await readOutside(gated(), path, {
          sessionDirs: dirs(),
        });
        expect(polls).toEqual([]);
        expect(sent.map((e) => e.type)).not.toContain("run.waiting");
        expect(copied).toBe("saved output\n");
      });

      test.each([
        "projects/-work-repo/sess-other/tool-results/a1.txt",
        "projects/-work-repo/sess-new.jsonl",
        "projects/-work-repo/sess-new/notes.txt",
        "settings.json",
      ])(
        "%s, in the config directory but not this session's saved output, asks even where the policy gates nothing",
        async (file) => {
          const path = put(file);
          const { sent, copied } = await readOutside(config, path, {
            replies: [decided({ decision: "approve" })],
            sessionDirs: dirs(),
          });
          expect(sent.map((e) => e.type)).toContain("run.waiting");
          expect(copied).toBe("saved output\n");
        },
      );

      /** The decision each Read answer carried: `allow` for a call pointed at a copy, `deny` for one declined. */
      const decisionsOf = (answers: unknown[]) =>
        (
          answers as { hookSpecificOutput?: { permissionDecision?: string } }[]
        ).map((answer) => answer.hookSpecificOutput?.permissionDecision);

      /** Fires Reads of `before` ahead of the init message and of `after` once it is in; each answer's decision and the asks made. */
      const readsAroundInit = async (
        runConfig: Config,
        initMessage: object,
        { before, after }: { before: string[]; after: string[] },
        replies: DecisionReply[],
        /** Takes the run's events in place of the poster, which refuses an init with no session id. */
        post?: (event: RunnerEventPost) => Promise<void>,
      ) => {
        const { sent, deps } = api(...replies);
        const answered: Record<"before" | "after", unknown[]> = {
          before: [],
          after: [],
        };
        const readAll =
          (paths: string[], into: unknown[]): Step =>
          async (options) => {
            for (const path of paths)
              into.push(...(await fire(options, "PreToolUse", readOf(path))));
          };
        const query = scripted([
          readAll(before, answered.before),
          initMessage,
          readAll(after, answered.after),
          success,
        ]);
        await runSession(runConfig, {
          ...deps,
          ...(post && { post }),
          query,
          ...dirs(),
        });
        return {
          before: decisionsOf(answered.before),
          after: decisionsOf(answered.after),
          waits: sent.filter((e) => e.type === "run.waiting").length,
        };
      };

      test("a resumed run's own id decides until the init message, which then names the session whose saved output is unasked", async () => {
        const old = put("projects/-work-repo/sess-old/tool-results/a.txt");
        const current = put("projects/-work-repo/sess-new/tool-results/a.txt");
        const { before, after, waits } = await readsAroundInit(
          gated({ sessionId: "sess-old" }),
          init,
          { before: [old], after: [old, current] },
          [decided({ decision: "deny" })],
        );
        expect(before).toEqual(["allow"]);
        expect(after).toEqual(["deny", "allow"]);
        expect(waits).toBe(1);
      });

      test("with no id to resume, nothing is session output before the init message, and its id is after it", async () => {
        const current = put("projects/-work-repo/sess-new/tool-results/a.txt");
        const { before, after, waits } = await readsAroundInit(
          gated(),
          init,
          { before: [current], after: [current] },
          [decided({ decision: "deny" })],
        );
        expect(before).toEqual(["deny"]);
        expect(after).toEqual(["allow"]);
        expect(waits).toBe(1);
      });

      test("an init message with an empty session id makes no saved output this session's, the resumed run's own included", async () => {
        const old = put("projects/-work-repo/sess-old/tool-results/a.txt");
        const unnamed = put("projects/-work-repo/tool-results/a.txt");
        const { before, after } = await readsAroundInit(
          gated({ sessionId: "sess-old" }),
          { ...init, session_id: "" },
          { before: [old], after: [old, unnamed] },
          [decided({ decision: "deny" })],
          recorder().post,
        );
        expect(before).toEqual(["allow"]);
        // both asked, and the person's denial answered both
        expect(after).toEqual(["deny", "deny"]);
      });

      test("a Grep or Glob of this session's saved output runs unasked on a copy of it, and the Glob keeps its pattern", async () => {
        const file = put("projects/-work-repo/sess-new/tool-results/a1.txt");
        const dir = dirname(file);
        const { sent, polls, deps } = api();
        type Answer = {
          hookSpecificOutput: {
            permissionDecision: string;
            updatedInput: { path: string; pattern: string };
          };
        };
        let scratch = "";
        const answers: Answer[] = [];
        const listed: string[][] = [];
        const query = scripted([
          init,
          async (options: Options) => {
            scratch = options.additionalDirectories?.[0] ?? "";
            for (const call of [
              {
                tool_name: "Grep",
                tool_input: { pattern: "saved", path: dir },
                tool_use_id: "t1",
              },
              {
                tool_name: "Glob",
                tool_input: { pattern: "*.txt", path: dir },
                tool_use_id: "t2",
              },
            ]) {
              const [answer] = (await fire(
                options,
                "PreToolUse",
                call,
              )) as unknown as Answer[];
              if (!answer) continue;
              answers.push(answer);
              listed.push(
                readdirSync(answer.hookSpecificOutput.updatedInput.path),
              );
            }
          },
          success,
        ]);
        await runSession(gated(), { ...deps, query, ...dirs() });
        expect(polls).toEqual([]);
        expect(sent.map((e) => e.type)).not.toContain("run.waiting");
        expect(
          answers.map((a) => a.hookSpecificOutput.permissionDecision),
        ).toEqual(["allow", "allow"]);
        for (const answer of answers)
          expect(
            answer.hookSpecificOutput.updatedInput.path.startsWith(
              `${scratch}/`,
            ),
          ).toBe(true);
        expect(listed).toEqual([["a1.txt"], ["a1.txt"]]);
        expect(answers[0]?.hookSpecificOutput.updatedInput.pattern).toBe(
          "saved",
        );
        expect(answers[1]?.hookSpecificOutput.updatedInput.pattern).toBe(
          "*.txt",
        );
      });

      test("a Grep or Glob of another session's saved output asks", async () => {
        const file = put("projects/-work-repo/sess-other/tool-results/a1.txt");
        const { answers, waits } = await fireOutside(
          gated(),
          () => [
            {
              tool_name: "Grep",
              tool_input: { pattern: "saved", path: dirname(file) },
              tool_use_id: "t1",
            },
            {
              tool_name: "Glob",
              tool_input: { pattern: "*.txt", path: dirname(file) },
              tool_use_id: "t2",
            },
          ],
          { replies: [decided({ decision: "deny" })], sessionDirs: dirs() },
        );
        expect(waits).toBe(2);
        expect(decisionsOf(answers)).toEqual(["deny", "deny"]);
      });

      test.each([
        ["Claude Code's login file", () => join(cfg(), ".credentials.json")],
        ["its account file", () => join(root, "home", ".claude.json")],
      ])(
        "a hard link to %s inside this session's saved output is declined at the copy, asking no one, and leaves no copy",
        async (_name, source) => {
          const secret = source();
          mkdirSync(dirname(secret), { recursive: true });
          writeFileSync(secret, "secret");
          const linked = put(
            "projects/-work-repo/sess-new/tool-results/a1.txt",
          );
          rmSync(linked);
          linkSync(secret, linked);
          const { sent, polls, answers, copies } = await readLeavingNoCopy(
            gated(),
            linked,
            { ...dirs(), env: { HOME: join(root, "home") } },
          );
          expect(sent.map((e) => e.type)).not.toContain("run.waiting");
          expect(polls).toEqual([]);
          expect(answers).toMatchObject([
            {
              hookSpecificOutput: {
                permissionDecision: "deny",
                permissionDecisionReason: expect.stringMatching(
                  /could not be copied: .* is a hard link to a credential file\./,
                ),
              },
            },
          ]);
          expect(sent.filter((e) => e.type === "runner.warning")).toHaveLength(
            1,
          );
          expect(copies).toEqual([]);
        },
      );
    });

    /** Fires one PreToolUse per call `callsIn(cwd)` returns, and returns each answer and the events sent. */
    const fireOutside = async (
      runConfig: Config,
      callsIn: (cwd: string) => object[],
      { replies = [] as DecisionReply[], sessionDirs = {} } = {},
    ) => {
      const { sent, deps } = api(...replies);
      const answers: unknown[] = [];
      const query = scripted([
        init,
        async (options: Options) => {
          for (const call of callsIn(options.cwd ?? ""))
            answers.push(...(await fire(options, "PreToolUse", call)));
        },
        success,
      ]);
      await runSession(runConfig, { ...deps, query, ...sessionDirs });
      return {
        answers,
        sent,
        waits: sent.filter((e) => e.type === "run.waiting").length,
      };
    };

    test("a `Read(prefix:*)` pattern holds its path spelled with `~`, a doubled slash or a link in the worktree, and a Grep of a tree holding it; a sibling runs unasked", async () => {
      const held = join(root, "srv", "private");
      mkdirSync(held, { recursive: true });
      writeFileSync(join(held, "k"), "private\n");
      mkdirSync(join(root, "srv", "public"));
      writeFileSync(join(root, "srv", "public", "p"), "public\n");
      const home = join(root, "home");
      mkdirSync(home);
      const { answers, waits } = await fireOutside(
        {
          ...config,
          approvalPolicy: [`Read(${held}:*)`],
          sessionEnv: { HOME: home },
        },
        (cwd) => {
          symlinkSync(held, join(cwd, "link"));
          return [
            readOf("~/../srv/private/k"),
            readOf(`${root}/srv//private/k`),
            readOf(join(cwd, "link", "k")),
            {
              tool_name: "Grep",
              tool_input: { pattern: ".", path: join(root, "srv") },
              tool_use_id: "t2",
            },
            readOf(join(root, "srv", "public", "p")),
          ];
        },
        { replies: [decided({ decision: "deny" })] },
      );
      expect(waits).toBe(4);
      expect(answers).toMatchObject([
        { hookSpecificOutput: { permissionDecision: "deny" } },
        { hookSpecificOutput: { permissionDecision: "deny" } },
        { hookSpecificOutput: { permissionDecision: "deny" } },
        { hookSpecificOutput: { permissionDecision: "deny" } },
        { hookSpecificOutput: { permissionDecision: "allow" } },
      ]);
    });

    test("a Grep of a home holding `.claude`, or of the directory holding the config directory, asks where the policy gates nothing", async () => {
      const home = join(root, "home");
      const configParent = join(root, "conf");
      mkdirSync(join(home, ".claude"), { recursive: true });
      mkdirSync(join(configParent, "claude"), { recursive: true });
      const grepOf = (path: string) => ({
        tool_name: "Grep",
        tool_input: { pattern: ".", path },
        tool_use_id: "t1",
      });
      const { answers, waits } = await fireOutside(
        config,
        () => [grepOf(home), grepOf(configParent)],
        {
          replies: [decided({ decision: "deny" })],
          sessionDirs: {
            settingsDirs: {
              userDirs: [join(home, ".claude"), join(configParent, "claude")],
              managedDir: join(root, "managed"),
            },
          },
        },
      );
      expect(waits).toBe(2);
      expect(answers).toMatchObject([
        { hookSpecificOutput: { permissionDecision: "deny" } },
        { hookSpecificOutput: { permissionDecision: "deny" } },
      ]);
    });

    test("where the policy gates nothing, a Read of a refused file by a link, `~` or a relative path is declined with a warning each, asking no one", async () => {
      const home = join(root, "home");
      const claudeDir = join(home, ".claude");
      mkdirSync(claudeDir, { recursive: true });
      writeFileSync(join(claudeDir, ".credentials.json"), "secret");
      writeFileSync(join(home, ".claude.json"), "{}");
      mkdirSync(join(root, "links"));
      symlinkSync(
        join(claudeDir, ".credentials.json"),
        join(root, "links", "login"),
      );
      const { answers, waits, sent } = await fireOutside(
        { ...config, sessionEnv: { HOME: home } },
        (cwd) => [
          readOf(join(root, "links", "login")),
          readOf("~/.claude.json"),
          readOf(relative(cwd, join(claudeDir, ".credentials.json"))),
        ],
        {
          sessionDirs: {
            env: { HOME: home },
            settingsDirs: {
              userDirs: [claudeDir],
              managedDir: join(root, "managed"),
            },
          },
        },
      );
      expect(waits).toBe(0);
      expect(answers).toMatchObject([
        { hookSpecificOutput: { permissionDecision: "deny" } },
        { hookSpecificOutput: { permissionDecision: "deny" } },
        { hookSpecificOutput: { permissionDecision: "deny" } },
      ]);
      const warnings = sent
        .filter((e) => e.type === "runner.warning")
        .map((e) => (e.payload as { message: string }).message);
      expect(warnings).toHaveLength(3);
      for (const message of warnings)
        expect(message).toContain(
          "was declined: it is Claude Code's login or account file.",
        );
    });

    test("where the policy gates nothing, a Read of a file over the copy size cap is declined at the copy with a warning, asking no one, and leaves no copy", async () => {
      const big = join(root, "big.bin");
      writeFileSync(big, "");
      truncateSync(big, STAGE_MAX_BYTES + 1);
      const { sent, polls, answers, copies } = await readLeavingNoCopy(
        config,
        big,
      );
      expect(sent.map((e) => e.type)).not.toContain("run.waiting");
      expect(polls).toEqual([]);
      expect(answers).toMatchObject([
        {
          hookSpecificOutput: {
            permissionDecision: "deny",
            permissionDecisionReason: expect.stringMatching(
              /could not be copied: .* is larger than \d+ MiB\./,
            ),
          },
        },
      ]);
      expect(sent.filter((e) => e.type === "runner.warning")).toHaveLength(1);
      expect(copies).toEqual([]);
    }, 30_000);

    test.each([["Grep"], ["Bash"]])(
      "a policy holding only %s leaves an outside Read unasked, copied into scratch",
      async (tool) => {
        const outside = join(root, "elsewhere.log");
        writeFileSync(outside, "outside contents\n");
        const { sent, polls, answers, copied } = await readOutside(
          { ...config, approvalPolicy: [tool] },
          outside,
        );
        expect(sent.map((e) => e.type)).not.toContain("run.waiting");
        expect(polls).toEqual([]);
        expect(answers).toMatchObject([
          { hookSpecificOutput: { permissionDecision: "allow" } },
        ]);
        expect(copied).toBe("outside contents\n");
      },
    );
  });

  test("a Read inside the worktree, a Grep with no path and a relative Read inside it run unasked", async () => {
    const { sent, deps } = api();
    let answers: unknown[] = [];
    const query = scripted([
      init,
      async (options: Options) => {
        const cwd = options.cwd ?? "";
        answers = [
          ...(await fire(options, "PreToolUse", readOf(join(cwd, "README")))),
          ...(await fire(options, "PreToolUse", readOf("README", { cwd }))),
          ...(await fire(options, "PreToolUse", {
            tool_name: "Grep",
            tool_input: { pattern: "hi" },
            tool_use_id: "t2",
          })),
        ];
      },
      success,
    ]);
    await runSession(config, { ...deps, query });
    expect(answers).toEqual([
      { continue: true },
      { continue: true },
      { continue: true },
    ]);
    expect(sent.map((e) => e.type)).not.toContain("run.waiting");
  });
});

describe("the run's scratch directory on disk", () => {
  test("a directory left at its path is replaced by an empty one only its owner can enter", () => {
    const runner = join(root, "sky-runner-1");
    const leftover = join(runner, "scratch-run_1");
    mkdirSync(leftover, { recursive: true });
    chmodSync(leftover, 0o777);
    writeFileSync(join(leftover, "planted.txt"), "planted");
    const dir = scratchDirOf("run_1", runner);
    expect(dir).toBe(leftover);
    expect(readdirSync(dir)).toEqual([]);
    expect(statSync(dir).mode & 0o077).toBe(0);
    removeScratchNow();
  });

  test("removeScratchNow, which a runner dying by a second signal or an uncaught exception calls, deletes the scratch directory and its approved copies", () => {
    const dir = scratchDirOf("run_1", join(root, "sky-runner-1"));
    mkdirSync(join(dir, "approved", "1"), { recursive: true });
    writeFileSync(join(dir, "approved", "1", "copy.txt"), "approved copy");
    removeScratchNow();
    expect(existsSync(dir)).toBe(false);
    expect(() => removeScratchNow()).not.toThrow();
  });
});

describe("the command approver's directory listing", () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "dir-entries-"));
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  test("names each entry as lstat sees it, a link to a directory as a link", () => {
    writeFileSync(join(dir, "a.ts"), "a");
    mkdirSync(join(dir, "src"));
    symlinkSync(join(dir, "src"), join(dir, "link"));
    const entries = commandDirEntries(dir).sort((a, b) =>
      a.name.localeCompare(b.name),
    );
    expect(entries).toEqual([
      { name: "a.ts", kind: "file" },
      { name: "link", kind: "symlink" },
      { name: "src", kind: "dir" },
    ]);
  });

  test("throws on a name that isn't UTF-8, so a glob over it asks", (context) => {
    writeFileSync(join(dir, "a.ts"), "a");
    const outside = join(tmpdir(), "outside-secret");
    try {
      symlinkSync(
        outside,
        Buffer.concat([Buffer.from(`${dir}/`), Buffer.from([0xff])]),
      );
    } catch {
      return context.skip(
        "this filesystem refuses a name that isn't valid UTF-8",
      );
    }
    expect(() => commandDirEntries(dir)).toThrow("isn't UTF-8");
    expect(
      autoApproveVerdict(
        "cat *",
        { defaults: true, commands: [] },
        {
          root: realpathSync.native(dir),
          realpath: realpathSync.native,
          readDir: commandDirEntries,
        },
      ),
    ).toBe("syntax");
  });
});

describe("the instructions on commands that run without a person", () => {
  const withPolicy = async (
    approvalPolicy: string[],
    autoApprove = config.autoApprove,
    storeHome: string | undefined = undefined,
  ) => {
    const query = scripted([init, success]);
    await runSession(
      { ...config, approvalPolicy, autoApprove, storeHome },
      {
        query,
        post: recorder().post,
        signal: new AbortController().signal,
        awaitDecision: noDecision,
        credentialEnv: {},
      },
    );
    return (
      (query.calls[0]?.options.systemPrompt as { append?: string } | undefined)
        ?.append ?? ""
    );
  };

  test("are in the prompt when the policy holds Bash", async () => {
    expect(await withPolicy(["Bash"])).toContain(quietCommands(undefined));
  });

  test("tell the run what runs unasked, where edits go and how much of a command is shown", () => {
    const line = quietCommands(undefined);
    expect(line).toContain("Most plain single commands in the worktree");
    expect(line).toContain(
      "pushes, network tools and commands that touch secret paths still wait",
    );
    expect(line).toContain("an environment's policy can hold them");
    expect(line).toContain("its first 2,000 characters");
  });

  test("name the environment's store when its base profile has one", async () => {
    const prompt = await withPolicy(
      ["Bash"],
      { defaults: true, commands: [] },
      ".sky-store",
    );
    expect(prompt).toContain("`~/.sky-store/`");
    expect(prompt).toContain("`cat ~/.sky-store/plans/x.md`");
    expect(prompt).toContain(
      "The Read, Grep and Glob tools read the plugin cache and the store without asking too.",
    );
  });

  // a worktree and home of its own with the runner's directory hooks, since a glob and `grep -r`
  // are judged by what they reach
  const exampleScope = (storeHome: string | undefined) => {
    const base = realpathSync.native(
      mkdtempSync(join(tmpdir(), "quiet-commands-")),
    );
    cleanups.push(() => rmSync(base, { recursive: true, force: true }));
    const root = join(base, "worktree");
    mkdirSync(join(root, "src"), { recursive: true });
    writeFileSync(join(root, "src", "a.ts"), "a");
    const home = join(base, "home");
    mkdirSync(join(home, ".claude", "plugins", "cache"), { recursive: true });
    if (storeHome) {
      mkdirSync(join(home, storeHome, "plans"), { recursive: true });
      writeFileSync(join(home, storeHome, "plans", "x.md"), "x");
    }
    return {
      root,
      realpath: realpathSync.native,
      readDir: commandDirEntries,
      home,
      storeHome,
    };
  };
  const cleanups: (() => void)[] = [];
  afterEach(() => {
    for (const cleanup of cleanups.splice(0)) cleanup();
  });

  test("recommend only commands that run without a person", () => {
    const examples = [...quietCommands(".kru").matchAll(/\(`([^`]+)`\)/g)].map(
      (m) => m[1] ?? "",
    );
    expect(examples).toEqual([
      "grep -n 'a\\|b' file",
      "wc -l src/*.ts",
      "grep -rn foo src",
      "rg -n foo src",
      "ls ~/.claude/plugins/cache",
      "cat ~/.kru/plans/x.md",
    ]);
    for (const command of examples) {
      expect(
        autoApproveVerdict(
          command,
          { defaults: true, commands: [] },
          exampleScope(".kru"),
        ),
        command,
      ).toBe("approved");
    }
  });

  test("with no store name only the plugin cache, and what they recommend runs without a person", () => {
    const line = quietCommands(undefined);
    expect(line).not.toContain(".kru");
    expect(line).not.toContain(".sky-store");
    expect(line).toContain("~/.claude/plugins/cache");
    expect(line.trimEnd()).toMatch(
      /The Read, Grep and Glob tools read the plugin cache without asking too\.$/,
    );
    const examples = [...line.matchAll(/\(`([^`]+)`\)/g)].map(
      (m) => m[1] ?? "",
    );
    expect(examples).toContain("ls ~/.claude/plugins/cache");
    for (const command of examples) {
      expect(
        autoApproveVerdict(
          command,
          { defaults: true, commands: [] },
          exampleScope(undefined),
        ),
        command,
      ).toBe("approved");
    }
  });

  test("are left out when the environment drops the default commands", async () => {
    expect(
      await withPolicy(["Bash"], { defaults: false, commands: ["ls"] }),
    ).not.toContain(quietCommands(undefined));
  });

  test("are left out when it doesn't", async () => {
    expect(await withPolicy([])).not.toContain(quietCommands(undefined));
    expect(await withPolicy(["Write"])).not.toContain(quietCommands(undefined));
    expect(await withPolicy(["Bash(git push:*)"])).not.toContain(
      quietCommands(undefined),
    );
  });
});

/** Answers the first request's polls with a held pending, and any later request's with an approval. */
function firstRequestHeld(): DecisionReply {
  let first: string | undefined;
  return async (requestId) => {
    first ??= requestId;
    if (requestId !== first) return decided({ decision: "approve" })(requestId);
    return heldPending(requestId);
  };
}

/**
 * Runs `onPoll` at the first poll of any request, the point where the runner has that request open.
 */
function onFirstPoll(reply: DecisionReply, onPoll: () => void): DecisionReply {
  let seen = false;
  return (requestId) => {
    if (!seen) {
      seen = true;
      onPoll();
    }
    return reply(requestId);
  };
}

const withdrawnEvents = (sent: RunnerEventPost[]) =>
  sent.filter((e) => e.type === "run.withdrawn");
const waitingId = (event: RunnerEventPost | undefined) =>
  event?.type === "run.waiting" ? event.payload.request.requestId : undefined;

test("a session that ends with a background subagent's request still open withdraws it, and the run still finishes", async () => {
  let polling!: () => void;
  const polled = new Promise<void>((resolve) => {
    polling = resolve;
  });
  const { sent, deps } = api(onFirstPoll(heldPending, polling));
  let held: Promise<unknown[]> | undefined;
  const query = wakeProcess([
    init,
    subagentStart,
    success,
    // the woken turn's call is held, and the turn ends only once the runner is polling its request,
    // so the hold that closes the input ends the session with that request still open
    async (options: Options) => {
      held = fire(options, "PreToolUse", gitPush);
      await polled;
      return undefined;
    },
  ]);
  const code = await runSession(
    { ...config, approvalPolicy: ["Bash"] },
    { ...deps, query, backgroundHoldMs: 30 },
  );
  await held;
  expect(code).toBe(0);
  const types = sent.map((e) => e.type);
  expect(types.filter((t) => t.startsWith("run."))).toEqual([
    "run.started",
    "run.waiting",
    "run.withdrawn",
    "run.finished",
  ]);
  const requestId = waitingId(sent.find((e) => e.type === "run.waiting"));
  expect(withdrawnEvents(sent)).toEqual([
    {
      runId: "run_1",
      type: "run.withdrawn",
      payload: { requestId, reason: "run_ending" },
    },
  ]);
});

test("a hook the SDK cancels mid-session withdraws its request, and the next held call's run.waiting opens after it", async () => {
  const cancel = new AbortController();
  const { sent, deps } = api(
    onFirstPoll(firstRequestHeld(), () =>
      cancel.abort(new Error("hook timed out")),
    ),
  );
  let answers: unknown[] = [];
  const query = scripted([
    init,
    async (options: Options) => {
      const [gate] = options.hooks?.PreToolUse?.[0]?.hooks ?? [];
      await gate?.(
        {
          session_id: "sess-new",
          transcript_path: "/t.jsonl",
          cwd: options.cwd ?? "",
          hook_event_name: "PreToolUse",
          ...gitPush,
        } as HookInput,
        "toolu_1",
        { signal: cancel.signal },
      );
      answers = await fire(options, "PreToolUse", gitPush);
    },
    success,
  ]);
  const code = await runSession(
    { ...config, approvalPolicy: ["Bash"] },
    { ...deps, query },
  );
  expect(code).toBe(0);
  expect(answers).toEqual([approved]);
  expect(sent.map((e) => e.type).filter((t) => t.startsWith("run."))).toEqual([
    "run.started",
    "run.waiting",
    "run.withdrawn",
    "run.waiting",
    "run.finished",
  ]);
  const [first, second] = sent.filter((e) => e.type === "run.waiting");
  expect(first && second && waitingId(first) !== waitingId(second)).toBe(true);
  expect(withdrawnEvents(sent)).toEqual([
    {
      runId: "run_1",
      type: "run.withdrawn",
      payload: { requestId: waitingId(first), reason: "hook_cancelled" },
    },
  ]);
});

test("a wait the SDK cancels while the session goes on tells the call no one answered, records a warning naming the request, and the retry opens a new request a person approves", async () => {
  const cancel = new AbortController();
  const { sent, deps } = api(
    onFirstPoll(firstRequestHeld(), () =>
      cancel.abort(new Error("hook timed out")),
    ),
  );
  let first: unknown;
  let retried: unknown[] = [];
  const query = scripted([
    init,
    async (options: Options) => {
      const [gate] = options.hooks?.PreToolUse?.[0]?.hooks ?? [];
      first = await gate?.(
        {
          session_id: "sess-new",
          transcript_path: "/t.jsonl",
          cwd: options.cwd ?? "",
          hook_event_name: "PreToolUse",
          ...gitPush,
        } as HookInput,
        "toolu_1",
        { signal: cancel.signal },
      );
      retried = await fire(options, "PreToolUse", gitPush);
    },
    success,
  ]);
  const code = await runSession(
    { ...config, approvalPolicy: ["Bash"] },
    { ...deps, query },
  );
  expect(code).toBe(0);
  expect(first).toEqual({
    continue: true,
    hookSpecificOutput: {
      hookEventName: "PreToolUse",
      permissionDecision: "deny",
      permissionDecisionReason: NO_ANSWER,
    },
  });
  expect(NO_ANSWER).toMatch(/No one answered in time.*not a refusal.*retry/);
  expect(retried).toEqual([approved]);
  const [firstWait, secondWait] = sent.filter((e) => e.type === "run.waiting");
  expect(waitingId(firstWait)).not.toBe(waitingId(secondWait));
  const warnings = sent.filter((e) => e.type === "runner.warning");
  expect(warnings).toHaveLength(1);
  const message =
    warnings[0]?.type === "runner.warning" ? warnings[0].payload.message : "";
  expect(message).toContain(waitingId(firstWait));
  expect(message).toContain("hook_cancelled");
});

test("a person's deny reaches the call with their reason and records no warning", async () => {
  const { sent, deps } = api(
    decided({ decision: "deny", reason: "open a PR" }),
  );
  let answers: unknown[] = [];
  const query = scripted([
    init,
    async (options: Options) => {
      answers = await fire(options, "PreToolUse", gitPush);
    },
    success,
  ]);
  await runSession({ ...config, approvalPolicy: ["Bash"] }, { ...deps, query });
  expect(answers).toEqual([
    {
      continue: true,
      hookSpecificOutput: {
        hookEventName: "PreToolUse",
        permissionDecision: "deny",
        permissionDecisionReason: "open a PR",
      },
    },
  ]);
  expect(sent.map((e) => e.type)).not.toContain("runner.warning");
});

test("Claude's question the SDK cancels is withdrawn the same way", async () => {
  const cancel = new AbortController();
  const { sent, deps } = api(
    onFirstPoll(heldPending, () => cancel.abort(new Error("cancelled"))),
  );
  const query = scripted([
    init,
    async (options: Options) => {
      await options.canUseTool?.(
        "AskUserQuestion",
        { questions },
        { signal: cancel.signal, toolUseID: "t1", requestId: "perm_1" },
      );
    },
    success,
  ]);
  expect(await runSession(config, { ...deps, query })).toBe(0);
  expect(sent.map((e) => e.type).filter((t) => t.startsWith("run."))).toEqual([
    "run.started",
    "run.waiting",
    "run.withdrawn",
    "run.finished",
  ]);
});

test("two held calls in parallel: the first's wait is cancelled, and only after its withdrawal does the second open its own request", async () => {
  const cancel = new AbortController();
  const { sent, deps } = api(
    onFirstPoll(firstRequestHeld(), () =>
      cancel.abort(new Error("hook timed out")),
    ),
  );
  let answers: unknown[] = [];
  const query = scripted([
    init,
    async (options: Options) => {
      const [gate] = options.hooks?.PreToolUse?.[0]?.hooks ?? [];
      const call = (toolUseId: string, signal: AbortSignal) =>
        gate?.(
          {
            session_id: "sess-new",
            transcript_path: "/t.jsonl",
            cwd: options.cwd ?? "",
            hook_event_name: "PreToolUse",
            ...gitPush,
            tool_use_id: toolUseId,
          } as HookInput,
          toolUseId,
          { signal },
        );
      // both calls start before either has a request open; t1 enters the gate first, so it holds
      // the turn
      answers = await Promise.all([
        call("t1", cancel.signal),
        call("t2", new AbortController().signal),
      ]);
    },
    success,
  ]);
  const code = await runSession(
    { ...config, approvalPolicy: ["Bash"] },
    { ...deps, query },
  );
  expect(code).toBe(0);
  expect(answers[1]).toEqual(approved);
  expect(sent.map((e) => e.type).filter((t) => t.startsWith("run."))).toEqual([
    "run.started",
    "run.waiting",
    "run.withdrawn",
    "run.waiting",
    "run.finished",
  ]);
  const [first, second] = sent.filter((e) => e.type === "run.waiting");
  expect(first && second && waitingId(first) !== waitingId(second)).toBe(true);
  expect(withdrawnEvents(sent)).toEqual([
    {
      runId: "run_1",
      type: "run.withdrawn",
      payload: { requestId: waitingId(first), reason: "hook_cancelled" },
    },
  ]);
});

test("a stop from the runner's own signal while a call waits withdraws the request before run.failed", async () => {
  const controller = new AbortController();
  const { sent, deps } = api(
    onFirstPoll(heldPending, () => controller.abort("SIGTERM")),
  );
  const query = scripted([
    init,
    async (options: Options) => {
      await fire(options, "PreToolUse", gitPush);
    },
    success,
  ]);
  const code = await runSession(
    { ...config, approvalPolicy: ["Bash"] },
    { ...deps, query, signal: controller.signal },
  );
  expect(code).toBe(1);
  expect(sent.map((e) => e.type).filter((t) => t.startsWith("run."))).toEqual([
    "run.started",
    "run.waiting",
    "run.withdrawn",
    "run.failed",
  ]);
  expect(withdrawnEvents(sent)).toMatchObject([
    { payload: { reason: "run_stopping" } },
  ]);
});

test("a decision that lands is never withdrawn", async () => {
  const { sent, deps } = api(decided({ decision: "approve" }));
  const query = scripted([init, firePush, success]);
  expect(
    await runSession(
      { ...config, approvalPolicy: ["Bash(git push:*)"] },
      { ...deps, query },
    ),
  ).toBe(0);
  expect(withdrawnEvents(sent)).toEqual([]);
});

test("a run the API ended while a call waited posts no withdrawal and nothing terminal", async () => {
  const { sent, deps } = api(() =>
    HttpResponse.json(
      { error: { code: "run_ended", message: "the run has ended" } },
      { status: 401 },
    ),
  );
  const query = scripted([init, firePush, success]);
  const code = await runSession(
    { ...config, approvalPolicy: ["Bash"] },
    { ...deps, query },
  );
  expect(code).toBe(1);
  expect(withdrawnEvents(sent)).toEqual([]);
  expect(sent.map((e) => e.type).filter((t) => t.startsWith("run."))).toEqual([
    "run.started",
    "run.waiting",
  ]);
});

describe("the memory cap", () => {
  const CAP_MB = 7424;
  const capped = (kills: { n: number }, killsAtStart = 0, capMb = CAP_MB) => ({
    capMb,
    killsAtStart,
    read: () => kills.n,
  });
  const killedBy =
    (kills: { n: number }): Step =>
    async () => {
      kills.n += 1;
    };
  const promptAppend = (query: { calls: Parameters<QueryFn>[0][] }) =>
    (query.calls[0]?.options.systemPrompt as { append?: string } | undefined)
      ?.append ?? "";
  const warningTexts = (posted: RunnerEventPost[]) =>
    posted.flatMap((e) =>
      e.type === "runner.warning" ? [e.payload.message] : [],
    );

  test("a Bash command killed at the cap comes back to the session as a failed command: the run finishes, with one warning naming the cap and the command", async () => {
    const kills = { n: 3 };
    const { posted, post } = recorder();
    const code = await runSession(config, {
      query: scripted([
        init,
        hook("PreToolUse", bash("t1")),
        killedBy(kills),
        hook("PostToolUseFailure", { ...bash("t1"), error: "exit 137" }),
        success,
      ]),
      post,
      signal: new AbortController().signal,
      awaitDecision: noDecision,
      memoryCap: capped(kills, 3),
    });
    expect(code).toBe(0);
    expect(posted.at(-1)?.type).toBe("run.finished");
    const warnings = warningTexts(posted).filter((m) => m.includes("memory"));
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain("killed 1 of this run's commands for memory");
    expect(warnings[0]).toContain(
      `at the sprite's memory cap (7424 MB for Sky's work), command "pnpm build". A killed command returned`,
    );
  });

  test("a warning that names more than one killed command says commands, with no parentheses around them", async () => {
    const kills = { n: 0 };
    const { posted, post } = recorder();
    const test2 = {
      ...bash("t2"),
      tool_input: { command: "pnpm test" },
    };
    await runSession(config, {
      query: scripted([
        init,
        hook("PreToolUse", bash("t1")),
        killedBy(kills),
        hook("PostToolUseFailure", { ...bash("t1"), error: "exit 137" }),
        hook("PreToolUse", test2),
        killedBy(kills),
        hook("PostToolUseFailure", { ...test2, error: "exit 137" }),
        success,
      ]),
      post,
      signal: new AbortController().signal,
      awaitDecision: noDecision,
      memoryCap: capped(kills),
    });
    const warnings = warningTexts(posted).filter((m) => m.includes("memory"));
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain(
      `(7424 MB for Sky's work), commands "pnpm build"; "pnpm test". A killed command returned`,
    );
  });

  test("the same command killed twice is one command, in the singular", async () => {
    const kills = { n: 0 };
    const { posted, post } = recorder();
    await runSession(config, {
      query: scripted([
        init,
        hook("PreToolUse", bash("t1")),
        killedBy(kills),
        hook("PostToolUseFailure", { ...bash("t1"), error: "exit 137" }),
        hook("PreToolUse", bash("t2")),
        killedBy(kills),
        hook("PostToolUseFailure", { ...bash("t2"), error: "exit 137" }),
        success,
      ]),
      post,
      signal: new AbortController().signal,
      awaitDecision: noDecision,
      memoryCap: capped(kills),
    });
    const warnings = warningTexts(posted).filter((m) => m.includes("memory"));
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain("killed 2 of this run's commands");
    expect(warnings[0]).toContain(`), command "pnpm build". A killed`);
  });

  test("a killed command longer than 200 characters is named by its first 200, then an ellipsis", async () => {
    const kills = { n: 0 };
    const { posted, post } = recorder();
    const head = `pnpm ${"x".repeat(195)}`;
    const long = {
      ...bash("t1"),
      tool_input: { command: `${head}${"y".repeat(100)}` },
    };
    await runSession(config, {
      query: scripted([
        init,
        hook("PreToolUse", long),
        killedBy(kills),
        hook("PostToolUseFailure", { ...long, error: "exit 137" }),
        success,
      ]),
      post,
      signal: new AbortController().signal,
      awaitDecision: noDecision,
      memoryCap: capped(kills),
    });
    const warnings = warningTexts(posted).filter((m) => m.includes("memory"));
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain(`command "${head}…". A killed`);
    expect(warnings[0]).not.toContain("yyy");
  });

  test("the warning and the out_of_memory error state the cap the sprite was set up with", async () => {
    const warned = { n: 0 };
    const warnedRun = recorder();
    await runSession(config, {
      query: scripted([
        init,
        hook("PreToolUse", bash("t1")),
        killedBy(warned),
        hook("PostToolUseFailure", { ...bash("t1"), error: "exit 137" }),
        success,
      ]),
      post: warnedRun.post,
      signal: new AbortController().signal,
      awaitDecision: noDecision,
      memoryCap: capped(warned, 0, 3328),
    });
    const warnings = warningTexts(warnedRun.posted).filter((m) =>
      m.includes("memory"),
    );
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain(
      "at the sprite's memory cap (3328 MB for Sky's work)",
    );
    expect(warnings[0]).not.toContain("7424");

    const killed = { n: 0 };
    const killedRun = recorder();
    await runSession(config, {
      query: scripted([
        init,
        killedBy(killed),
        new Error("Claude Code process terminated by signal SIGKILL"),
      ]),
      post: killedRun.post,
      signal: new AbortController().signal,
      awaitDecision: noDecision,
      memoryCap: capped(killed, 0, 3328),
    });
    const failed = killedRun.posted.at(-1);
    const error = failed?.type === "run.failed" ? failed.payload.error : "";
    expect(error).toMatch(/^out_of_memory: /);
    expect(error).toContain(
      "at the sprite's memory cap (3328 MB for Sky's work)",
    );
    expect(error).not.toContain("7424");
  });

  test("a command whose output carries the shell's Killed report is named, though its exit status reads otherwise", async () => {
    const kills = { n: 0 };
    const { posted, post } = recorder();
    await runSession(config, {
      query: scripted([
        init,
        hook("PreToolUse", bash("t1")),
        killedBy(kills),
        hook("PostToolUse", {
          ...bash("t1"),
          tool_response: {
            stdout: "",
            stderr: "bash: line 1: 4242 Killed                  pnpm build",
            interrupted: false,
          },
        }),
        success,
      ]),
      post,
      signal: new AbortController().signal,
      awaitDecision: noDecision,
      memoryCap: capped(kills),
    });
    const warnings = warningTexts(posted).filter((m) => m.includes("memory"));
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain('"pnpm build"');
  });

  // two agents on one sprite share the cap's counter: a kill in the other run raises it while this
  // run's command ends cleanly
  test("a kill count that rose while this run's ending command exited 0 names no command, in one warning naming the cap", async () => {
    const kills = { n: 0 };
    const { posted, post } = recorder();
    const code = await runSession(config, {
      query: scripted([
        init,
        hook("PreToolUse", bash("t1")),
        killedBy(kills),
        hook("PostToolUse", { ...bash("t1"), tool_response: "ok" }),
        hook("PreToolUse", bash("t2")),
        killedBy(kills),
        hook("PostToolUse", { ...bash("t2"), tool_response: "ok" }),
        success,
      ]),
      post,
      signal: new AbortController().signal,
      awaitDecision: noDecision,
      memoryCap: capped(kills),
    });
    expect(code).toBe(0);
    const warnings = warningTexts(posted).filter((m) => m.includes("memory"));
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain(
      "at the sprite's memory cap (7424 MB for Sky's work)",
    );
    expect(warnings[0]).not.toContain("pnpm build");
    expect(warnings[0]).not.toContain("command:");
    expect(warnings[0]).not.toContain("returned to the session");
  });

  test("a command that exited 137 with no kill in the cap is not called a memory kill", async () => {
    const { posted, post } = recorder();
    await runSession(config, {
      query: scripted([
        init,
        hook("PreToolUse", bash("t1")),
        hook("PostToolUseFailure", { ...bash("t1"), error: "exit 137" }),
        success,
      ]),
      post,
      signal: new AbortController().signal,
      awaitDecision: noDecision,
      memoryCap: capped({ n: 2 }, 2),
    });
    expect(warningTexts(posted)).toEqual([]);
  });

  test("a kill count that did not move over the run adds no warning, and a count from before the run is not the run's", async () => {
    const { posted, post } = recorder();
    const code = await runSession(config, {
      query: scripted([
        init,
        hook("PreToolUse", bash("t1")),
        hook("PostToolUse", { ...bash("t1"), tool_response: "ok" }),
        success,
      ]),
      post,
      signal: new AbortController().signal,
      awaitDecision: noDecision,
      memoryCap: capped({ n: 5 }, 5),
    });
    expect(code).toBe(0);
    expect(warningTexts(posted)).toEqual([]);
  });

  test("a session killed at the cap fails the run out_of_memory, naming the cap and what was running", async () => {
    const kills = { n: 0 };
    const { posted, post } = recorder();
    const code = await runSession(config, {
      query: scripted([
        init,
        hook("PreToolUse", bash("t1")),
        killedBy(kills),
        new Error("Claude Code process terminated by signal SIGKILL"),
      ]),
      post,
      signal: new AbortController().signal,
      awaitDecision: noDecision,
      memoryCap: capped(kills),
    });
    expect(code).toBe(1);
    const failed = posted.at(-1);
    expect(failed?.type).toBe("run.failed");
    const error = failed?.type === "run.failed" ? failed.payload.error : "";
    expect(error).toMatch(/^out_of_memory: /);
    expect(error).toContain(
      "at the sprite's memory cap (7424 MB for Sky's work)",
    );
    expect(error).toContain(
      `shares; running then: "pnpm build". Run fewer heavy jobs`,
    );
    expect(error).not.toMatch(/preview/i);
    expect(error).not.toContain("runner_lost");
  });

  test("a session whose process exits with code 137 alongside a kill in the cap fails the run out_of_memory", async () => {
    const kills = { n: 0 };
    const { posted, post } = recorder();
    const code = await runSession(config, {
      query: scripted([
        init,
        killedBy(kills),
        new Error("Claude Code process exited with code 137"),
      ]),
      post,
      signal: new AbortController().signal,
      awaitDecision: noDecision,
      memoryCap: capped(kills),
    });
    expect(code).toBe(1);
    const failed = posted.at(-1);
    const error = failed?.type === "run.failed" ? failed.payload.error : "";
    expect(error).toMatch(/^out_of_memory: /);
    expect(error).toContain(
      "at the sprite's memory cap (7424 MB for Sky's work)",
    );
  });

  test("a session whose process exits with code 137 and no kill in the cap keeps its own error", async () => {
    const { posted, post } = recorder();
    await runSession(config, {
      query: scripted([
        init,
        new Error("Claude Code process exited with code 137"),
      ]),
      post,
      signal: new AbortController().signal,
      awaitDecision: noDecision,
      memoryCap: capped({ n: 0 }),
    });
    expect(posted.at(-1)).toMatchObject({
      type: "run.failed",
      payload: { error: "Claude Code process exited with code 137" },
    });
  });

  test.each([
    "Claude Code process killed by the user's hook",
    "the task was killed: stale lock",
    "request 13700 failed",
    "Claude Code process exited with code 1370",
  ])(
    "an unrelated error (%s) is not out_of_memory, even with a kill in the cap",
    async (message) => {
      const kills = { n: 0 };
      const { posted, post } = recorder();
      await runSession(config, {
        query: scripted([init, killedBy(kills), new Error(message)]),
        post,
        signal: new AbortController().signal,
        awaitDecision: noDecision,
        memoryCap: capped(kills),
      });
      expect(posted.at(-1)).toMatchObject({
        type: "run.failed",
        payload: { error: message },
      });
    },
  );

  test("a session that fails for another reason keeps its own error, kills in the cap or not", async () => {
    const kills = { n: 0 };
    const { posted, post } = recorder();
    await runSession(config, {
      query: scripted([
        init,
        killedBy(kills),
        new Error("Claude Code process exited with code 1"),
      ]),
      post,
      signal: new AbortController().signal,
      awaitDecision: noDecision,
      memoryCap: capped(kills),
    });
    expect(posted.at(-1)).toMatchObject({
      type: "run.failed",
      payload: { error: "Claude Code process exited with code 1" },
    });
    // the kill is still reported
    expect(
      warningTexts(posted).some((m) => m.includes("killed 1 process")),
    ).toBe(true);
  });

  test("a stop that ends in a kill is the stop, not out_of_memory", async () => {
    const kills = { n: 0 };
    const stop = new AbortController();
    const { posted, post } = recorder();
    await runSession(config, {
      query: scripted([
        init,
        killedBy(kills),
        () => stop.abort("SIGTERM"),
        new Error("Claude Code process terminated by signal SIGKILL"),
      ]),
      post,
      signal: stop.signal,
      awaitDecision: noDecision,
      memoryCap: capped(kills),
    });
    const failed = posted.at(-1);
    expect(failed?.type === "run.failed" && failed.payload.error).toMatch(
      /^interrupted by SIGTERM/,
    );
  });

  test("a capped run's budget is written into Claude's user rules under the session's home, where a nested claude finds it, and not into the prompt", async () => {
    const home = join(root, "home");
    const query = scripted([init, success]);
    await runSession(
      { ...config, memoryCapMb: CAP_MB, sessionEnv: { HOME: home } },
      {
        query,
        post: recorder().post,
        signal: new AbortController().signal,
        awaitDecision: noDecision,
      },
    );
    const rules = readFileSync(
      join(home, ".claude/rules/sky-memory-budget.md"),
      "utf8",
    );
    expect(rules).toContain("7424 MB");
    expect(rules).toContain(
      "dispatch at most 2 subagents at a time, and never run two builds, type checks or test suites at once",
    );
    expect(promptAppend(query)).not.toContain("Memory budget");
    // the session's HOME is pinned in its flag settings, which a nested claude inherits through its env
    const settings = query.calls[0]?.options.settings as
      | { env: Record<string, string> }
      | undefined;
    expect(settings?.env.HOME).toBe(home);
  });

  test("a profile's CLAUDE_CONFIG_DIR is where the budget goes", async () => {
    const configDir = join(root, "claude-config");
    await runSession(
      {
        ...config,
        memoryCapMb: CAP_MB,
        sessionEnv: { HOME: join(root, "home"), CLAUDE_CONFIG_DIR: configDir },
      },
      {
        query: scripted([init, success]),
        post: recorder().post,
        signal: new AbortController().signal,
        awaitDecision: noDecision,
      },
    );
    expect(
      readFileSync(join(configDir, "rules/sky-memory-budget.md"), "utf8"),
    ).toContain("7424 MB");
  });

  test("a second run writes nothing when the rule already says the same", async () => {
    const home = join(root, "home");
    const file = join(home, ".claude/rules/sky-memory-budget.md");
    const run = () =>
      runSession(
        { ...config, memoryCapMb: CAP_MB, sessionEnv: { HOME: home } },
        {
          query: scripted([init, success]),
          post: recorder().post,
          signal: new AbortController().signal,
          awaitDecision: noDecision,
        },
      );
    await run();
    // a fixed past mtime: a rewrite of the same text moves it to now, on any filesystem's granularity
    const past = new Date("2000-01-01T00:00:00Z");
    utimesSync(file, past, past);
    await run();
    expect(statSync(file).mtime).toEqual(past);
  });

  test("a home the rules can't be written into puts the budget in the session's prompt, with one warning", async () => {
    const blocked = join(root, "not-a-dir");
    writeFileSync(blocked, "x");
    const { posted, post } = recorder();
    const query = scripted([init, success]);
    await runSession(
      { ...config, memoryCapMb: CAP_MB, sessionEnv: { HOME: blocked } },
      {
        query,
        post,
        signal: new AbortController().signal,
        awaitDecision: noDecision,
      },
    );
    expect(promptAppend(query)).toContain("7424 MB");
    expect(
      warningTexts(posted).filter((m) => m.includes("memory budget")),
    ).toHaveLength(1);
  });

  test("a run with no cap removes the budget an earlier capped run left, and nothing else among the rules", async () => {
    const home = join(root, "home");
    const rules = join(home, ".claude/rules");
    const run = (memoryCapMb?: number) =>
      runSession(
        {
          ...config,
          ...(memoryCapMb !== undefined && { memoryCapMb }),
          sessionEnv: { HOME: home },
        },
        {
          query: scripted([init, success]),
          post: recorder().post,
          signal: new AbortController().signal,
          awaitDecision: noDecision,
        },
      );
    await run(CAP_MB);
    writeFileSync(join(rules, "mine.md"), "the user's own rule\n");
    expect(existsSync(join(rules, "sky-memory-budget.md"))).toBe(true);
    await run();
    expect(existsSync(join(rules, "sky-memory-budget.md"))).toBe(false);
    expect(readFileSync(join(rules, "mine.md"), "utf8")).toBe(
      "the user's own rule\n",
    );
    await run(CAP_MB);
    expect(readFileSync(join(rules, "sky-memory-budget.md"), "utf8")).toContain(
      "7424 MB",
    );
  });

  test("a run with no cap writes no budget anywhere", async () => {
    const home = join(root, "home");
    const query = scripted([init, success]);
    await runSession(
      { ...config, sessionEnv: { HOME: home } },
      {
        query,
        post: recorder().post,
        signal: new AbortController().signal,
        awaitDecision: noDecision,
      },
    );
    expect(existsSync(join(home, ".claude"))).toBe(false);
    expect(promptAppend(query)).not.toContain("Memory budget");
  });
});

describe("each kind of wait gets its own limit", () => {
  const approvalWaitMs = 100_000;
  const publishWaitMs = 3_600_000;
  const limits = () => ({ ...config, approvalWaitMs, publishWaitMs });

  /** The kind, the tool and the time each `run.waiting` was given to be answered in, from when it was posted. */
  const recordWaits = (deps: ReturnType<typeof api>["deps"]) => {
    const waits: { kind: string; tool?: string; leftMs: number }[] = [];
    return {
      waits,
      deps: {
        ...deps,
        post: async (
          event: Parameters<typeof deps.post>[0],
          options?: Parameters<typeof deps.post>[1],
        ) => {
          if (event.type === "run.waiting") {
            const request = event.payload.request;
            waits.push({
              kind: request.kind,
              ...(request.kind === "approval" && { tool: request.toolName }),
              leftMs: (options?.deadline ?? 0) - Date.now(),
            });
          }
          await deps.post(event, options);
        },
      },
    };
  };
  const near = (actual: number | undefined, wanted: number) =>
    Math.abs((actual ?? 0) - wanted) < 10_000;

  test("a permission request and a question wait the approval limit", async () => {
    const { deps } = api(
      decided({ decision: "approve" }),
      decided({ decision: "answer", answer: "SQLite" }),
    );
    const recorded = recordWaits(deps);
    const query = scripted([
      init,
      async (options: Options) => {
        await fire(options, "PreToolUse", {
          tool_name: "AskUserQuestion",
          tool_input: { questions },
          tool_use_id: "q1",
        });
        await options.canUseTool?.(
          "AskUserQuestion",
          { questions },
          {
            signal: new AbortController().signal,
            toolUseID: "q1",
            requestId: "perm_1",
          },
        );
      },
      success,
    ]);
    await runSession(
      { ...limits(), approvalPolicy: ["AskUserQuestion"] },
      { ...recorded.deps, query },
    );
    expect(recorded.waits.map((w) => w.kind)).toEqual(["approval", "question"]);
    for (const wait of recorded.waits)
      expect(near(wait.leftMs, approvalWaitMs)).toBe(true);
  });

  test("a sync waits the publish limit, not the approval one", async () => {
    const { deps } = api(decided({ decision: "approve" }));
    const recorded = recordWaits(deps);
    const query = scripted([
      init,
      async (options: Options) => {
        const token = await callWithToken(options, SYNC_CALL, "t1");
        await askBroker(options, { op: "sync", token });
      },
      success,
    ]);
    await runSession(
      { ...limits(), approvalPolicy: [] },
      {
        ...recorded.deps,
        query,
        connector: { GITHUB_CONNECTOR: "conn_123" },
      },
    );
    expect(recorded.waits).toEqual([
      { kind: "approval", tool: "Sync", leftMs: expect.any(Number) },
    ]);
    expect(near(recorded.waits[0]?.leftMs, publishWaitMs)).toBe(true);
    expect(near(recorded.waits[0]?.leftMs, approvalWaitMs)).toBe(false);
  });
});

describe("which call a wait ignores as its own", () => {
  /** Whether other work was live as each wait opened, from the `work` the wait is given. */
  const busyAtEachWait = (deps: ReturnType<typeof api>["deps"]) => {
    const busy: (boolean | undefined)[] = [];
    return {
      busy,
      deps: {
        ...deps,
        awaitDecision: ((id, signal, deadline, work) => {
          busy.push(work?.busy());
          return deps.awaitDecision(id, signal, deadline, work);
        }) as typeof deps.awaitDecision,
      },
    };
  };

  test("a publish or sync wait with nothing else running lets the sprite sleep: its own call is no other work", async () => {
    const { deps } = api(decided({ decision: "approve" }));
    const recorded = busyAtEachWait(deps);
    const query = scripted([
      init,
      async (options: Options) => {
        const token = await callWithToken(options, SYNC_CALL, "t1");
        await askBroker(options, { op: "sync", token });
      },
      success,
    ]);
    await runSession(
      { ...config, approvalPolicy: [] },
      {
        ...recorded.deps,
        query,
        connector: { GITHUB_CONNECTOR: "conn_123" },
      },
    );
    expect(recorded.busy).toEqual([false]);
  });

  test("a permission wait while another tool call runs keeps the sprite awake", async () => {
    const { sent, deps } = api(decided({ decision: "approve" }));
    const recorded = busyAtEachWait(deps);
    const query = scripted([
      init,
      async (options: Options) => {
        // not held by the policy, so it runs and stays in flight
        await fire(options, "PreToolUse", {
          tool_name: "Bash",
          tool_input: { command: "git status" },
          tool_use_id: "t0",
        });
        await fire(options, "PreToolUse", gitPush);
      },
      success,
    ]);
    await runSession(
      { ...config, approvalPolicy: ["Bash(git push:*)"] },
      { ...recorded.deps, query },
    );
    expect(waitingSummaries(sent)).toEqual(["git push origin main"]);
    expect(recorded.busy).toEqual([true]);
  });
});
