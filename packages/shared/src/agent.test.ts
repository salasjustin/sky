import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { expect, test } from "vitest";
import { Agent, agentBranch, BranchName, githubHrefOf } from "./agent.js";

const agent = {
  id: "agt_7",
  envId: "env_1",
  sessionId: null,
  branch: "claude/agt_7",
  status: "idle",
  archivedAt: null,
  remoteBranch: null,
  pullRequest: null,
};

test("accepts an agent on its own branch", () => {
  expect(Agent.parse(agent)).toEqual(agent);
  expect(
    Agent.parse({ ...agent, sessionId: "8f2c-session", status: "running" })
      .sessionId,
  ).toBe("8f2c-session");
});

test("agentBranch names the agent's branch", () => {
  expect(agentBranch("agt_7")).toBe("claude/agt_7");
});

test("rejects a branch that isn't claude/<agentId>", () => {
  const result = Agent.safeParse({ ...agent, branch: "claude/agt_8" });
  expect(result.success).toBe(false);
  expect(result.error?.issues[0]?.path).toEqual(["branch"]);
  expect(Agent.safeParse({ ...agent, branch: "main" }).success).toBe(false);
});

test("archivedAt is null or a UTC ISO timestamp", () => {
  const archivedAt = "2026-10-29T12:00:00.000Z";
  expect(Agent.parse({ ...agent, archivedAt }).archivedAt).toBe(archivedAt);
  expect(Agent.safeParse({ ...agent, archivedAt: "yesterday" }).success).toBe(
    false,
  );
  const { archivedAt: _, ...unarchived } = agent;
  expect(Agent.safeParse(unarchived).success).toBe(false);
});

test("remoteBranch is null or an existing branch name, beside its own branch", () => {
  const onPr = Agent.parse({ ...agent, remoteBranch: "feature/login" });
  expect(onPr.remoteBranch).toBe("feature/login");
  expect(onPr.branch).toBe("claude/agt_7");
  const bad = Agent.safeParse({ ...agent, remoteBranch: "a..b" });
  expect(bad.error?.issues[0]?.path).toEqual(["remoteBranch"]);
  const { remoteBranch: _, ...withoutField } = agent;
  expect(Agent.safeParse(withoutField).success).toBe(false);
});

test("pullRequest is null or the number and url of the agent's pull request", () => {
  const pullRequest = { number: 42, url: "https://github.com/o/r/pull/42" };
  expect(Agent.parse({ ...agent, pullRequest }).pullRequest).toEqual(
    pullRequest,
  );
  expect(
    Agent.safeParse({ ...agent, pullRequest: { number: 0, url: "x" } }).success,
  ).toBe(false);
  const { pullRequest: _, ...withoutField } = agent;
  expect(Agent.safeParse(withoutField).success).toBe(false);
});

test("a pull request's url is a https://github.com one, so no other href is ever served", () => {
  for (const url of [
    "javascript:alert(1)",
    "http://github.com/o/r/pull/42",
    "https://github.com.evil.io/o/r/pull/42",
    "https://evil.io/github.com/o/r/pull/42",
    "data:text/html,hi",
  ]) {
    expect(
      Agent.safeParse({ ...agent, pullRequest: { number: 42, url } }).success,
    ).toBe(false);
  }
});

// each one reads as github.com to a lax parser or a human, and none is a plain https://github.com link
const NOT_PLAIN_GITHUB_URLS = [
  "https://github.com\\@evil.com/x",
  "https:github.com/x",
  "https://evil.com@github.com/x",
  "https://u@github.com/x",
  "https://@github.com/x",
  "https://github.com:8443/x",
  "https://github.com:443/x",
  " https://github.com/x",
  "https://github.com/x ",
  "\thttps://github.com/x",
  "https://github.com/x\n",
  "https://git\thub.com/x",
  "https://github.com/\nx",
  "https://github.com/a b",
  "HTTPS://github.com/x",
  "https://GitHub.com/x",
  "https://github.com./x",
];

test.each(NOT_PLAIN_GITHUB_URLS)("githubHrefOf refuses %j", (raw) => {
  expect(githubHrefOf(raw)).toBeNull();
});

test.each(NOT_PLAIN_GITHUB_URLS)(
  "a pull request url of %j fails the Agent schema",
  (url) => {
    expect(
      Agent.safeParse({ ...agent, pullRequest: { number: 7, url } }).success,
    ).toBe(false);
  },
);

test.each([
  ["https://github.com/org/repo/pull/7", "https://github.com/org/repo/pull/7"],
  ["https://github.com", "https://github.com/"],
  ["https://github.com/o/r/../x", "https://github.com/o/x"],
  ["https://github.com?q=1", "https://github.com/?q=1"],
])("githubHrefOf serves %j as %j", (raw, href) => {
  expect(githubHrefOf(raw)).toBe(href);
  expect(
    Agent.parse({ ...agent, pullRequest: { number: 7, url: raw } })
      .pullRequest,
  ).toEqual({ number: 7, url: href });
});

// git is the oracle: outside any repo, so `@{-1}`-style names can't expand to a real branch
const gitAccepts = (name: string) =>
  spawnSync("git", ["check-ref-format", "--branch", name], {
    cwd: tmpdir(),
  }).status === 0;

test.each([
  "main",
  "feature/login",
  "claude/agt_7",
  "fix-123_v2.1",
  "user@host",
  "a.lockb",
  "a.lock.b/c",
  "feat/x.y",
  "x".repeat(255),
  "",
  "my branch",
  "a\tb",
  "a\u0001b",
  "a\u007fb",
  "a~1",
  "a^2",
  "a:b",
  "a?",
  "a*",
  "a[b",
  "a\\b",
  "a..b",
  "a@{1}",
  "-main",
  "/main",
  "main/",
  "main.",
  "main.lock",
  "a//b",
  ".hidden",
  "feat/.x",
  "a.lock/b",
  "feat/a.lock/b",
  "HEAD",
])("BranchName agrees with git check-ref-format --branch on %j", (name) => {
  expect(BranchName.safeParse(name).success).toBe(gitAccepts(name));
});

// where git is laxer than a branch the API can start an agent on
test.each([
  ["a full ref, not a branch name", "refs/heads/main"],
  ["over the 255-char cap", "x".repeat(256)],
  ["Unicode whitespace", "feat x"],
  ["exactly @, which git reads as HEAD inside a repo", "@"],
])("BranchName rejects %s, which git accepts", (_, name) => {
  expect(gitAccepts(name)).toBe(true);
  expect(BranchName.safeParse(name).success).toBe(false);
});

test("BranchName names the rule it enforces", () => {
  expect(BranchName.safeParse("a..b").error?.issues[0]?.message).toMatch(
    /git branch name/,
  );
});
