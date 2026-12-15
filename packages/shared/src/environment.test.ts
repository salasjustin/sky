import { expect, test } from "vitest";
import { Environment, isolationProblem, Runtime } from "./environment.js";

const env = {
  id: "env_1",
  name: "kru",
  repo: "ap-justin/kru",
  setup: "pnpm install",
  status: "ready",
  statusChangedAt: "2026-12-01T10:00:00.000Z",
  spriteName: "sky-kru",
  checkpointId: "cp_abc",
};

test("accepts an environment and defaults its cap and approval policy", () => {
  expect(Environment.parse(env)).toEqual({
    ...env,
    refresh: "",
    base: null,
    sprites: "v1",
    memoryGb: null,
    cpus: null,
    concurrency: 3,
    memoryMb: null,
    isolation: "shared",
    approvalPolicy: [],
    autoApprove: { defaults: true, commands: [] },
    claudeCredential: null,
    claudePool: null,
    claudeFallback: "api-key",
    runtime: null,
    codexAccount: null,
    owner: null,
    webhook: null,
  });
});

test("a v2 size stays within Fly's limits, and the generation is v1 or v2", () => {
  const ok = (over: Record<string, unknown>) =>
    Environment.safeParse({ ...env, ...over }).success;
  expect(ok({ sprites: "v2", memoryGb: 32, cpus: 16 })).toBe(true);
  expect(ok({ memoryGb: 33 })).toBe(false);
  expect(ok({ memoryGb: 0 })).toBe(false);
  expect(ok({ cpus: 17 })).toBe(false);
  expect(ok({ sprites: "v3" })).toBe(false);
});

test("keeps an explicit cap and approval policy", () => {
  const parsed = Environment.parse({
    ...env,
    concurrency: 5,
    approvalPolicy: ["Bash", "mcp__github__*"],
  });
  expect(parsed.concurrency).toBe(5);
  expect(parsed.approvalPolicy).toEqual(["Bash", "mcp__github__*"]);
});

test("defaulted approval policies are not one shared array", () => {
  const a = Environment.parse(env);
  a.approvalPolicy.push("Bash");
  expect(Environment.parse(env).approvalPolicy).toEqual([]);
});

test("rejects a malformed repo, a zero cap and an unknown status", () => {
  expect(
    Environment.safeParse({ ...env, repo: "https://github.com/a/b; rm -rf /" })
      .success,
  ).toBe(false);
  expect(Environment.safeParse({ ...env, concurrency: 0 }).success).toBe(false);
  expect(Environment.safeParse({ ...env, status: "booting" }).success).toBe(
    false,
  );
});

test("a runtime is Claude Code, Codex, fx or agy and nothing else", () => {
  expect(Runtime.parse("claude-code")).toBe("claude-code");
  expect(Runtime.parse("codex")).toBe("codex");
  expect(Runtime.parse("fx")).toBe("fx");
  expect(Runtime.parse("agy")).toBe("agy");
  expect(Runtime.safeParse("gpt").success).toBe(false);
});

test("an environment keeps its Codex, fx or agy runtime and rejects an unknown one", () => {
  expect(Environment.parse({ ...env, runtime: "codex" }).runtime).toBe("codex");
  expect(Environment.parse({ ...env, runtime: "fx" }).runtime).toBe("fx");
  expect(Environment.parse({ ...env, runtime: "agy" }).runtime).toBe("agy");
  expect(Environment.safeParse({ ...env, runtime: "gpt" }).success).toBe(false);
});

test("an owner is trimmed, a blank one is null, and past 60 characters it is rejected", () => {
  const owner = (value: unknown) =>
    Environment.parse({ ...env, owner: value }).owner;
  expect(owner("  Ada Lovelace ")).toBe("Ada Lovelace");
  expect(owner("")).toBeNull();
  expect(owner("   ")).toBeNull();
  expect(owner(null)).toBeNull();
  expect(owner(` ${"x".repeat(60)} `)).toBe("x".repeat(60));
  expect(Environment.safeParse({ ...env, owner: "x".repeat(61) }).success).toBe(
    false,
  );
});

test("a non-string owner is rejected", () => {
  expect(Environment.safeParse({ ...env, owner: 5 }).success).toBe(false);
  expect(Environment.safeParse({ ...env, owner: {} }).success).toBe(false);
});

test("a provisioning environment has no checkpoint yet", () => {
  expect(
    Environment.parse({ ...env, status: "provisioning", checkpointId: null })
      .checkpointId,
  ).toBeNull();
});

test("autoApprove can add to the defaults, replace them or turn them off", () => {
  const parse = (autoApprove: unknown) =>
    Environment.parse({ ...env, autoApprove }).autoApprove;
  expect(parse({})).toEqual({ defaults: true, commands: [] });
  expect(parse({ commands: ["make check"] })).toEqual({
    defaults: true,
    commands: ["make check"],
  });
  expect(parse({ defaults: false, commands: ["make check"] })).toEqual({
    defaults: false,
    commands: ["make check"],
  });
  expect(parse({ defaults: false })).toEqual({ defaults: false, commands: [] });
});

test.each([
  { commands: ["ls; rm x"] },
  { commands: ["cat $(id)"] },
  { commands: ["FOO=1 ls"] },
  { commands: [""] },
  { commands: "ls" },
  { defaults: "no" },
  { extra: true },
])("rejects autoApprove %j", (autoApprove) => {
  expect(Environment.safeParse({ ...env, autoApprove }).success).toBe(false);
});

test.each([
  ["./scripts/check.sh", /program name, not a path/],
  ["-v", /program name, not an option/],
  ["'git log'", /one quoted word/],
  ["pnpm --filter api test", /pnpm workspace options/],
  ["pnpm test --fix", /pnpm workspace options|refused/],
  ["git -c", /`-c` is refused/],
  ["grep --rec", /`--rec` is refused/],
  ["find . -delete", /`-delete` is refused/],
  ["git branch -d", /`-d` is refused/],
  ["sed -n w", /`w` is refused/],
  ["node script.js", /`script.js` is refused/],
])(
  "rejects the never-matching command entry %j with a reason",
  (entry, message) => {
    const result = Environment.safeParse({
      ...env,
      autoApprove: { commands: [entry] },
    });
    expect(result.error?.issues.map((i) => i.message)).toEqual([
      expect.stringMatching(message),
    ]);
  },
);

test("accepts entries a longer command can still complete", () => {
  const commands = [
    "sed -n",
    "git branch feature",
    "node",
    "make check",
    "git tag --list",
  ];
  expect(
    Environment.parse({ ...env, autoApprove: { commands } }).autoApprove
      .commands,
  ).toEqual(commands);
});

test("caps the number and length of command entries", () => {
  const parse = (commands: string[]) =>
    Environment.safeParse({ ...env, autoApprove: { commands } }).success;
  expect(parse(Array.from({ length: 64 }, (_, i) => `make t${i}`))).toBe(true);
  expect(parse(Array.from({ length: 65 }, (_, i) => `make t${i}`))).toBe(false);
  expect(parse([`make ${"x".repeat(195)}`])).toBe(true);
  expect(parse([`make ${"x".repeat(196)}`])).toBe(false);
});

test("memoryMb is absent as null, a positive integer of at least 1024 when set", () => {
  expect(Environment.parse(env).memoryMb).toBeNull();
  expect(Environment.parse({ ...env, memoryMb: 16384 }).memoryMb).toBe(16384);
  expect(Environment.parse({ ...env, memoryMb: 1024 }).memoryMb).toBe(1024);
  for (const memoryMb of [1023, 0, -8192, 8192.5, "8192"]) {
    expect(Environment.safeParse({ ...env, memoryMb }).success).toBe(false);
  }
});

test("isolation defaults to shared and takes shared or per-agent", () => {
  expect(Environment.parse(env).isolation).toBe("shared");
  expect(Environment.parse({ ...env, isolation: "per-agent" }).isolation).toBe(
    "per-agent",
  );
  expect(Environment.safeParse({ ...env, isolation: "fork" }).success).toBe(
    false,
  );
});

test("per-agent isolation is refused on Sprites 1, and either value is fine on Sprites 2", () => {
  expect(isolationProblem("v1", "per-agent")).toMatch(/needs Sprites 2/);
  expect(isolationProblem("v1", "shared")).toBeNull();
  expect(isolationProblem("v2", "per-agent")).toBeNull();
  expect(isolationProblem("v2", "shared")).toBeNull();
});
