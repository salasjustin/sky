import { expect, test } from "vitest";
import { ConfigError, loadConfig, longestWaitMs, waitMsFor } from "./config.js";
import { sessionMcpServers } from "./mcp.js";

const env = {
  AGENT_ID: "agt_1",
  RUN_ID: "run_1",
  PROMPT: "fix the bug",
  API_BASE_URL: "https://api.test",
  AGENT_TOKEN: "agent-secret",
  CLAUDE_CODE_OAUTH_TOKEN: "oauth-secret",
};

test("reads a run from env, defaulting the sprite paths", () => {
  expect(loadConfig(env)).toEqual({
    agentId: "agt_1",
    runId: "run_1",
    prompt: "fix the bug",
    sessionId: undefined,
    apiBaseUrl: "https://api.test",
    agentToken: "agent-secret",
    claudeAuth: "oauth",
    repoDir: "/workspace/repo",
    worktreesDir: "/workspace/worktrees",
    approvalPolicy: [],
    autoApprove: { defaults: true, commands: [] },
    sessionEnv: {},
    checks: [],
    mcpServers: {},
    approvalWaitMs: 5 * 60_000,
    publishWaitMs: 60 * 60_000,
    launchDeadlineMs: 15 * 60_000,
    storeHome: undefined,
    startBranch: undefined,
  });
});

test("reads the env's refresh script and its budget, and ignores a budget that isn't a positive number", () => {
  expect(loadConfig(env)).not.toHaveProperty("refresh");
  expect(loadConfig(env)).not.toHaveProperty("refreshTimeoutMs");
  expect(
    loadConfig({
      ...env,
      SKY_REFRESH: "git pull\nmake",
      SKY_REFRESH_TIMEOUT_SECONDS: "45",
    }),
  ).toMatchObject({ refresh: "git pull\nmake", refreshTimeoutMs: 45_000 });
  for (const bad of ["0", "-5", "soon", ""]) {
    expect(
      loadConfig({
        ...env,
        SKY_REFRESH: "x",
        SKY_REFRESH_TIMEOUT_SECONDS: bad,
      }),
    ).not.toHaveProperty("refreshTimeoutMs");
  }
});

test("reads the profile's session variables and checks, and refuses ones that aren't", () => {
  expect(
    loadConfig({
      ...env,
      SKY_SESSION_ENV: '{"A":"1"}',
      SKY_CHECKS: '["run the tests", "lint"]',
    }),
  ).toMatchObject({
    sessionEnv: { A: "1" },
    checks: ["run the tests", "lint"],
  });
  expect(() => loadConfig({ ...env, SKY_CHECKS: "run it" })).toThrow(
    "SKY_CHECKS",
  );
  expect(() => loadConfig({ ...env, SKY_SESSION_ENV: '["A"]' })).toThrow(
    "SKY_SESSION_ENV",
  );
});

test("reads the profile's MCP servers, defaults the optional parts, and refuses a malformed one", () => {
  expect(
    loadConfig({
      ...env,
      SKY_MCP_SERVERS:
        '{"doop":{"url":"https://doop.test/mcp","headers":{"Authorization":"DOOP_KEY"}}}',
    }).mcpServers,
  ).toEqual({
    doop: {
      url: "https://doop.test/mcp",
      headers: { Authorization: "DOOP_KEY" },
    },
  });
  expect(() =>
    loadConfig({ ...env, SKY_MCP_SERVERS: '{"doop":{"token":"x"}}' }),
  ).toThrow("SKY_MCP_SERVERS");
});

test("an http server without headers and a stdio server without args or env load with empty ones, which resolve with no secrets", () => {
  const { mcpServers } = loadConfig({
    ...env,
    SKY_MCP_SERVERS: '{"a":{"url":"https://x.test/mcp"},"b":{"command":"x"}}',
  });
  expect(mcpServers).toEqual({
    a: { url: "https://x.test/mcp", headers: {} },
    b: { command: "x", args: [], env: {} },
  });
  expect(sessionMcpServers(mcpServers, {})).toEqual({
    servers: {
      a: { type: "http", url: "https://x.test/mcp", headers: {} },
      b: { type: "stdio", command: "x", args: [], env: {} },
    },
    unresolved: [],
  });
});

test.each([
  ["set", "feature/login", "feature/login"],
  ["empty", "", undefined],
])("reads the start branch when %s", (_, value, expected) => {
  expect(loadConfig({ ...env, START_BRANCH: value }).startBranch).toBe(
    expected,
  );
});

test.each([
  ["set", "7424", 7424],
  ["empty", "", undefined],
])("reads the memory cap when %s", (_, value, expected) => {
  expect(loadConfig({ ...env, SKY_MEMORY_CAP_MB: value }).memoryCapMb).toBe(
    expected,
  );
});

test("a memory cap that isn't a positive whole number is refused", () => {
  expect(() => loadConfig({ ...env, SKY_MEMORY_CAP_MB: "0" })).toThrow(
    ConfigError,
  );
  expect(() => loadConfig({ ...env, SKY_MEMORY_CAP_MB: "lots" })).toThrow(
    ConfigError,
  );
});

test.each([
  ["set", ".kru", ".kru"],
  ["empty", "", undefined],
])("reads the store home when %s", (_, value, expected) => {
  expect(loadConfig({ ...env, SKY_STORE_HOME: value }).storeHome).toBe(
    expected,
  );
  expect(loadConfig(env).storeHome).toBeUndefined();
});

test("reads the approval policy and the two wait limits", () => {
  const config = loadConfig({
    ...env,
    APPROVAL_POLICY: '["Bash(git push:*)", "Write"]',
    APPROVAL_WAIT_MINUTES: "2",
    PUBLISH_WAIT_MINUTES: "20",
  });
  expect(config).toMatchObject({
    approvalPolicy: ["Bash(git push:*)", "Write"],
    approvalWaitMs: 120_000,
    publishWaitMs: 1_200_000,
  });
});

test("reads the time the launch has left, in minutes, fractions included", () => {
  expect(
    loadConfig({ ...env, LAUNCH_DEADLINE_MINUTES: "0.5" }).launchDeadlineMs,
  ).toBe(30_000);
});

test("reads the auto-approve overrides", () => {
  const config = loadConfig({
    ...env,
    AUTO_APPROVE: '{"defaults":false,"commands":["make check"]}',
  });
  expect(config.autoApprove).toEqual({
    defaults: false,
    commands: ["make check"],
  });
});

test.each([
  ["AUTO_APPROVE", "not json"],
  ["AUTO_APPROVE", '{"commands":["ls; rm x"]}'],
  ["AUTO_APPROVE", '{"defaults":"no"}'],
  ["APPROVAL_POLICY", "not json"],
  ["APPROVAL_POLICY", '"Bash"'],
  ["APPROVAL_POLICY", '["WebFetch(https:*)"]'],
  ["APPROVAL_POLICY", '["Bash("]'],
  ["APPROVAL_WAIT_MINUTES", "0"],
  ["APPROVAL_WAIT_MINUTES", "soon"],
  ["PUBLISH_WAIT_MINUTES", "0"],
  ["PUBLISH_WAIT_MINUTES", "soon"],
  ["LAUNCH_DEADLINE_MINUTES", "0"],
  ["LAUNCH_DEADLINE_MINUTES", "soon"],
  ["LAUNCH_DEADLINE_MINUTES", ""],
])("rejects %s=%s", (key, value) => {
  expect(() => loadConfig({ ...env, [key]: value })).toThrow(
    new ConfigError(`missing or invalid env: ${key}`),
  );
});

test("takes a session id to resume and path overrides", () => {
  const config = loadConfig({
    ...env,
    SESSION_ID: "sess-1",
    REPO_DIR: "/tmp/r",
    WORKTREES_DIR: "/tmp/w",
  });
  expect(config).toMatchObject({
    sessionId: "sess-1",
    repoDir: "/tmp/r",
    worktreesDir: "/tmp/w",
  });
});

test("an empty SESSION_ID is a new session", () => {
  expect(loadConfig({ ...env, SESSION_ID: "" }).sessionId).toBeUndefined();
});

test("names every bad key without echoing any value", () => {
  const error = (() => {
    try {
      loadConfig({
        ...env,
        RUN_ID: "nope",
        AGENT_TOKEN: "",
        CLAUDE_CODE_OAUTH_TOKEN: undefined,
      });
    } catch (e) {
      return e;
    }
  })();
  expect(error).toBeInstanceOf(ConfigError);
  const message = (error as Error).message;
  expect(message).toMatch(/RUN_ID/);
  expect(message).toMatch(/AGENT_TOKEN/);
  expect(message).toMatch(/CLAUDE_CODE_OAUTH_TOKEN/);
  expect(message).not.toMatch(/nope|secret/);
});

test("an API-key run needs SKY_CLAUDE_API_KEY, not the subscription token", () => {
  const { CLAUDE_CODE_OAUTH_TOKEN: _, ...withoutToken } = env;
  expect(
    loadConfig({
      ...withoutToken,
      SKY_CLAUDE_AUTH: "api-key",
      SKY_CLAUDE_API_KEY: "api-secret",
    }).claudeAuth,
  ).toBe("api-key");
  expect(() =>
    loadConfig({ ...withoutToken, SKY_CLAUDE_AUTH: "api-key" }),
  ).toThrow(/SKY_CLAUDE_API_KEY/);
  expect(() => loadConfig(withoutToken)).toThrow(/CLAUDE_CODE_OAUTH_TOKEN/);
});

test("an unknown SKY_CLAUDE_AUTH is refused, naming the variable only", () => {
  const message = (() => {
    try {
      loadConfig({ ...env, SKY_CLAUDE_AUTH: "other-secret" });
    } catch (e) {
      return (e as Error).message;
    }
    return "";
  })();
  expect(message).toContain("SKY_CLAUDE_AUTH");
  // anywhere in the message, before or after the name
  expect(message).not.toContain("other-secret");
});

test("waitMsFor gives a publish or sync the publish limit and every other request the approval limit", () => {
  const limits = { approvalWaitMs: 300_000, publishWaitMs: 3_600_000 };
  expect(waitMsFor(limits, { kind: "question" })).toBe(300_000);
  expect(waitMsFor(limits, { kind: "approval", toolName: "Bash" })).toBe(
    300_000,
  );
  expect(waitMsFor(limits, { kind: "approval", toolName: "Publish" })).toBe(
    3_600_000,
  );
  expect(waitMsFor(limits, { kind: "approval", toolName: "Sync" })).toBe(
    3_600_000,
  );
  expect(longestWaitMs(limits)).toBe(3_600_000);
});

test("longestWaitMs is the approval limit when an operator sets it above the publish limit", () => {
  const config = loadConfig({
    ...env,
    APPROVAL_WAIT_MINUTES: "10",
    PUBLISH_WAIT_MINUTES: "2",
  });
  expect(waitMsFor(config, { kind: "question" })).toBe(600_000);
  expect(waitMsFor(config, { kind: "approval", toolName: "Sync" })).toBe(
    120_000,
  );
  expect(longestWaitMs(config)).toBe(600_000);
});
