import { expect, test } from "vitest";
import { parseSpec, specHash } from "./spec.js";

test("parses a spec and fills the schema defaults", () => {
  const result = parseSpec(
    "name: web\nrepo: acme/web\nsetup: |\n  pnpm install\n",
    "env.yaml",
  );
  expect(result).toEqual({
    ok: true,
    spec: {
      name: "web",
      repo: "acme/web",
      setup: "pnpm install\n",
      base: null,
      concurrency: 3,
      memoryMb: null,
      isolation: "shared",
      approvalPolicy: [],
      autoApprove: { defaults: true, commands: [] },
    },
  });
});

test("names the bad field and its line", () => {
  const result = parseSpec(
    "name: web\nrepo: not a repo\nsetup: x\n",
    "env.yaml",
  );
  expect(result.ok).toBe(false);
  if (result.ok) return;
  expect(result.errors).toEqual([
    "env.yaml:2: repo: expected a GitHub repo as owner/name",
  ]);
});

test("names the line of an unknown key", () => {
  const result = parseSpec(
    "name: web\nrepo: acme/web\nsetup: x\napiKey: sk-123\n",
    "env.yaml",
  );
  expect(result.ok).toBe(false);
  if (result.ok) return;
  expect(result.errors).toHaveLength(1);
  expect(result.errors[0]).toMatch(/^env\.yaml:4: apiKey: /);
});

test("names the line of a bad array item", () => {
  const result = parseSpec(
    "name: web\nrepo: acme/web\nsetup: x\napprovalPolicy:\n  - Bash\n  - ''\n",
    "env.yaml",
  );
  expect(result.ok).toBe(false);
  if (result.ok) return;
  expect(result.errors[0]).toMatch(/^env\.yaml:6: approvalPolicy\.1: /);
});

test("a missing field has no line to point at", () => {
  const result = parseSpec("name: web\nrepo: acme/web\n", "env.yaml");
  expect(result.ok).toBe(false);
  if (result.ok) return;
  expect(result.errors).toEqual([expect.stringMatching(/^env\.yaml: setup: /)]);
});

test("a YAML syntax error carries its line and column", () => {
  const result = parseSpec("name: web\nrepo: [acme\n", "env.yaml");
  expect(result.ok).toBe(false);
  if (result.ok) return;
  expect(result.errors[0]).toMatch(/^env\.yaml:\d+:\d+: /);
});

test("a document that isn't a mapping is rejected", () => {
  const result = parseSpec("- a\n- b\n", "env.yaml");
  expect(result.ok).toBe(false);
});

test("the hash ignores key order and formatting", () => {
  const a = parseSpec("name: web\nrepo: acme/web\nsetup: x\n", "e");
  const b = parseSpec(
    "setup: x\nconcurrency: 3\nrepo: acme/web\nname: web\n",
    "e",
  );
  if (!a.ok || !b.ok) throw new Error("fixture invalid");
  expect(specHash(a.spec)).toBe(specHash(b.spec));
  expect(specHash(a.spec)).toMatch(/^sha256:[0-9a-f]{64}$/);
});

test("reads autoApprove overrides and names the line of a bad command", () => {
  const base = "name: web\nrepo: acme/web\nsetup: x\n";
  const ok = parseSpec(
    `${base}autoApprove:\n  defaults: false\n  commands:\n    - make check\n`,
    "env.yaml",
  );
  expect(ok).toMatchObject({
    ok: true,
    spec: { autoApprove: { defaults: false, commands: ["make check"] } },
  });
  const bad = parseSpec(
    `${base}autoApprove:\n  commands:\n    - "ls; rm x"\n`,
    "env.yaml",
  );
  expect(bad.ok).toBe(false);
  if (bad.ok) return;
  expect(bad.errors[0]).toMatch(/^env\.yaml:6: autoApprove\.commands\.0: /);
});

test("reads a base profile's name, and refuses a name the API would", () => {
  expect(
    parseSpec("name: web\nrepo: acme/web\nsetup: x\nbase: acme\n", "env.yaml"),
  ).toMatchObject({ ok: true, spec: { base: "acme" } });
  const bad = parseSpec(
    "name: web\nrepo: acme/web\nsetup: x\nbase: not a name\n",
    "env.yaml",
  );
  expect(bad).toMatchObject({ ok: false });
  expect(bad.ok ? [] : bad.errors[0]).toContain("env.yaml:4: base:");
});

test("a spec's hash changes with its base", () => {
  const base = {
    name: "web",
    repo: "acme/web",
    setup: "x",
    refresh: "",
    concurrency: 3,
    memoryMb: null,
    isolation: "shared" as const,
    approvalPolicy: [],
    autoApprove: { defaults: true, commands: [] },
  };
  expect(specHash({ ...base, base: null })).not.toBe(
    specHash({ ...base, base: "acme" }),
  );
});

test("refresh stays absent when the file omits it, and an empty one is kept", () => {
  const omitted = parseSpec(
    "name: web\nrepo: acme/web\nsetup: x\n",
    "env.yaml",
  );
  expect(omitted.ok && "refresh" in omitted.spec).toBe(false);
  const empty = parseSpec(
    'name: web\nrepo: acme/web\nsetup: x\nrefresh: ""\n',
    "env.yaml",
  );
  expect(empty.ok && empty.spec.refresh).toBe("");
});

test("the Claude fields stay absent when the file omits them, and are read when it names them", () => {
  const omitted = parseSpec(
    "name: web\nrepo: acme/web\nsetup: x\n",
    "env.yaml",
  );
  expect(omitted.ok && Object.keys(omitted.spec)).not.toContain(
    "claudeCredential",
  );
  const named = parseSpec(
    "name: web\nrepo: acme/web\nsetup: x\nclaudeCredential: pool\nclaudePool: [work]\nclaudeFallback: none\n",
    "env.yaml",
  );
  expect(named).toMatchObject({
    ok: true,
    spec: {
      claudeCredential: "pool",
      claudePool: ["work"],
      claudeFallback: "none",
    },
  });
});

test("a file may name its Sprites generation and v2 size, which are no default when left out", () => {
  const given = parseSpec(
    "name: web\nrepo: acme/web\nsetup: x\nsprites: v2\nmemoryGb: 24\ncpus: 4\n",
    "env.yaml",
  );
  expect(given.ok && given.spec).toMatchObject({
    sprites: "v2",
    memoryGb: 24,
    cpus: 4,
  });
  const omitted = parseSpec(
    "name: web\nrepo: acme/web\nsetup: x\n",
    "env.yaml",
  );
  expect(omitted.ok && "sprites" in omitted.spec).toBe(false);
  const bad = parseSpec(
    "name: web\nrepo: acme/web\nsetup: x\nsprites: v3\ncpus: 64\n",
    "env.yaml",
  );
  expect(bad.ok).toBe(false);
});

test("an owner is trimmed, a blank one reads as null, and one past 60 characters is refused at its line", () => {
  const head = "name: web\nrepo: acme/web\nsetup: x\n";
  expect(
    parseSpec(`${head}owner: "  Ada Lovelace "\n`, "env.yaml"),
  ).toMatchObject({ ok: true, spec: { owner: "Ada Lovelace" } });
  expect(parseSpec(`${head}owner: "  "\n`, "env.yaml")).toMatchObject({
    ok: true,
    spec: { owner: null },
  });
  expect(parseSpec(`${head}owner: ${"a".repeat(60)}\n`, "env.yaml").ok).toBe(
    true,
  );
  const long = parseSpec(`${head}owner: ${"a".repeat(61)}\n`, "env.yaml");
  expect(long.ok ? [] : long.errors[0]).toMatch(/^env\.yaml:4: owner: /);
});

test("isolation is shared when absent, and a file may set per-agent", () => {
  const head = "name: web\nrepo: acme/web\nsetup: x\n";
  expect(parseSpec(head, "env.yaml")).toMatchObject({
    ok: true,
    spec: { isolation: "shared" },
  });
  expect(parseSpec(`${head}isolation: per-agent\n`, "env.yaml")).toMatchObject({
    ok: true,
    spec: { isolation: "per-agent" },
  });
  const bad = parseSpec(`${head}isolation: fork\n`, "env.yaml");
  expect(bad.ok ? [] : bad.errors[0]).toContain("env.yaml:4: isolation:");
});

test("memoryMb is none when absent, and a file may set one of at least 1024", () => {
  const head = "name: web\nrepo: acme/web\nsetup: x\n";
  expect(parseSpec(head, "env.yaml")).toMatchObject({
    ok: true,
    spec: { memoryMb: null },
  });
  expect(parseSpec(`${head}memoryMb: 16384\n`, "env.yaml")).toMatchObject({
    ok: true,
    spec: { memoryMb: 16384 },
  });
  for (const bad of ["512", "1023", "8192.5", "lots"]) {
    const result = parseSpec(`${head}memoryMb: ${bad}\n`, "env.yaml");
    expect(result.ok).toBe(false);
    expect(result.ok ? [] : result.errors[0]).toContain(
      "env.yaml:4: memoryMb:",
    );
  }
});
