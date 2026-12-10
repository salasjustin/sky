import { execFileSync } from "node:child_process";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { HttpResponse, http } from "msw";
import {
  afterEach,
  beforeEach,
  expect,
  onTestFinished,
  test,
  vi,
} from "vitest";
import { hashedCommit } from "../../../test/commit-sha.js";
import { server } from "../../../test/msw.js";
import {
  configuredIdentity,
  GatewayError,
  PUBLISH_USAGE,
  PublishError,
  publish,
  publishMain,
  stripAttribution,
} from "./publish.js";

const GATEWAY = "https://gateway.test/v1/gateway/github";
const CONNECTOR = "conn_123";
const REPO = `${GATEWAY}/${CONNECTOR}/repos/acme/widgets`;

const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", args, { cwd, encoding: "utf8" }).trim();

let root: string;
let work: string;
let baseSha: string;

// the host's own git identity must not override the -c identity below
const withoutHostIdentity = () => {
  const env = { ...process.env };
  for (const key of [
    "GIT_AUTHOR_NAME",
    "GIT_AUTHOR_EMAIL",
    "GIT_COMMITTER_NAME",
    "GIT_COMMITTER_EMAIL",
  ]) {
    delete env[key];
  }
  return env;
};

const commit = (message: string, date = "2026-10-30T12:00:00+02:00") => {
  git(work, "add", "--all");
  execFileSync(
    "git",
    [
      "-c",
      "user.name=Claude",
      "-c",
      "user.email=noreply@anthropic.com",
      "commit",
      "-qm",
      message,
    ],
    {
      cwd: work,
      env: {
        ...withoutHostIdentity(),
        GIT_AUTHOR_DATE: date,
        GIT_COMMITTER_DATE: date,
      },
    },
  );
  return git(work, "rev-parse", "HEAD");
};

// amends HEAD as `commit` makes commits: CI has no git identity of its own
const amend = (message: string) =>
  execFileSync(
    "git",
    [
      "-c",
      "user.name=Claude",
      "-c",
      "user.email=noreply@anthropic.com",
      "commit",
      "-q",
      "--amend",
      "-m",
      message,
    ],
    { cwd: work, env: withoutHostIdentity() },
  );

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "runner-publish-"));
  // every git here, the runner's included, inherits process.env: the host's global and system
  // config (signing, hooks, templates, merge.ff) and its attributes file must not reach it
  vi.stubEnv("GIT_CONFIG_GLOBAL", "/dev/null");
  vi.stubEnv("GIT_CONFIG_NOSYSTEM", "1");
  vi.stubEnv("HOME", root);
  vi.stubEnv("XDG_CONFIG_HOME", join(root, ".config"));
  const origin = join(root, "origin");
  work = join(root, "repo");
  execFileSync("git", ["init", "-q", "-b", "main", origin]);
  writeFileSync(join(origin, "README"), "hi\n");
  writeFileSync(join(origin, "old.txt"), "going away\n");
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
  execFileSync("git", ["clone", "-q", origin, work]);
  git(
    work,
    "remote",
    "set-url",
    "origin",
    "https://github.com/acme/widgets.git",
  );
  git(work, "checkout", "-qb", "claude/agt_1");
  baseSha = git(work, "rev-parse", "HEAD");
});
afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true });
});

type Pull = { number: number; html_url: string; head: string; base: string };

/** GitHub's git data and pulls API behind the gateway, recording every request it answers. */
function fakeGitHub(
  options: {
    ref?: string;
    pulls?: Pull[];
    /** Blob shas GitHub already holds. */
    blobs?: string[];
    /** Trees of commits GitHub holds that this clone doesn't, by commit sha. */
    commitTrees?: Record<string, string>;
    /** Parents of those commits; a commit not listed sits directly on the base. */
    commitParents?: Record<string, string[]>;
    /** Whether a PATCH to a pull is expected; otherwise GitHub refuses it and the test fails. */
    allowPullUpdates?: boolean;
    /** A repo holding objects GitHub has that this clone doesn't, served by the trees and blobs routes. */
    objectsFrom?: string;
    /** The GitHub branch published to; the worktree's own, claude/agt_1, unless given. */
    branch?: string;
    /** Answers the nth created commit with this sha instead of the hash of what was sent. */
    commitAnswer?: (n: number) => string;
  } = {},
) {
  const remoteBranch = options.branch ?? "claude/agt_1";
  const state = {
    ref: options.ref,
    allowPullUpdates: options.allowPullUpdates ?? false,
    pulls: options.pulls ?? [],
    blobs: [] as { content: string; encoding: string }[],
    trees: [] as { base_tree: string; tree: unknown[] }[],
    commits: [] as {
      message: string;
      tree: string;
      parents: string[];
      author: unknown;
      committer: unknown;
    }[],
    /** The sha GitHub answered each created commit with, in order. */
    landed: [] as string[],
    refWrites: [] as { method: string; body: unknown }[],
    pullCreates: [] as unknown[],
    pullUpdates: [] as { number: string; body: Record<string, unknown> }[],
    authorization: [] as (string | null)[],
    /** The path of every GET answered, in order. */
    gets: [] as string[],
  };
  const seen = (request: Request) => {
    state.authorization.push(request.headers.get("authorization"));
    if (request.method === "GET") {
      state.gets.push(new URL(request.url).pathname);
    }
  };
  // a repo that isn't there would read as GitHub not holding any blob or tree, and fail far from the cause
  if (options.objectsFrom) git(options.objectsFrom, "rev-parse", "--git-dir");
  server.use(
    http.get(REPO, ({ request }) => {
      seen(request);
      return HttpResponse.json({ full_name: "acme/widgets" });
    }),
    // the base is as the clone has it: nothing to refresh
    http.get(`${REPO}/git/ref/heads/main`, ({ request }) => {
      seen(request);
      return HttpResponse.json({ object: { sha: baseSha } });
    }),
    http.get(`${REPO}/git/blobs/:sha`, ({ request, params }) => {
      seen(request);
      const sha = String(params.sha);
      if (options.objectsFrom) {
        try {
          const content = execFileSync("git", ["cat-file", "blob", sha], {
            cwd: options.objectsFrom,
            stdio: ["ignore", "pipe", "ignore"],
          });
          return HttpResponse.json({
            sha,
            content: content.toString("base64"),
            encoding: "base64",
          });
        } catch {
          // a blob that repo lacks: GitHub's 404 below, as for any blob it doesn't hold
        }
      }
      return options.blobs?.includes(sha)
        ? HttpResponse.json({ sha })
        : HttpResponse.json({ message: "Not Found" }, { status: 404 });
    }),
    http.get(`${REPO}/git/trees/:sha`, ({ request, params }) => {
      seen(request);
      if (!options.objectsFrom) {
        return HttpResponse.json({ message: "Not Found" }, { status: 404 });
      }
      const recursive = new URL(request.url).searchParams.has("recursive");
      const out = execFileSync(
        "git",
        ["ls-tree", "-z", ...(recursive ? ["-r"] : []), String(params.sha)],
        { cwd: options.objectsFrom, encoding: "utf8" },
      );
      const tree = out
        .split("\0")
        .filter(Boolean)
        .map((line) => {
          const [meta = "", path = ""] = line.split("\t");
          const [mode, type, sha] = meta.split(" ");
          return { path, mode, type, sha };
        });
      return HttpResponse.json({ sha: params.sha, tree, truncated: false });
    }),
    http.get(`${REPO}/git/commits/:sha`, ({ request, params }) => {
      seen(request);
      const tree = options.commitTrees?.[String(params.sha)];
      return tree
        ? HttpResponse.json({
            sha: params.sha,
            tree: { sha: tree },
            parents: (
              options.commitParents?.[String(params.sha)] ?? [baseSha]
            ).map((sha) => ({ sha })),
          })
        : HttpResponse.json({ message: "Not Found" }, { status: 404 });
    }),
    http.post(`${REPO}/git/blobs`, async ({ request }) => {
      seen(request);
      state.blobs.push((await request.json()) as never);
      return HttpResponse.json(
        { sha: `blob${state.blobs.length}` },
        { status: 201 },
      );
    }),
    http.post(`${REPO}/git/trees`, async ({ request }) => {
      seen(request);
      state.trees.push((await request.json()) as never);
      return HttpResponse.json(
        { sha: `tree${state.trees.length}` },
        { status: 201 },
      );
    }),
    http.post(`${REPO}/git/commits`, async ({ request }) => {
      seen(request);
      const body = (await request.json()) as (typeof state.commits)[number];
      state.commits.push(body);
      // GitHub names a commit by the hash of what it stores, its dates in UTC
      const sha = options.commitAnswer
        ? options.commitAnswer(state.commits.length)
        : hashedCommit(body as Parameters<typeof hashedCommit>[0]);
      state.landed.push(sha);
      return HttpResponse.json({ sha }, { status: 201 });
    }),
    http.get(`${REPO}/git/ref/heads/${remoteBranch}`, ({ request }) => {
      seen(request);
      return state.ref
        ? HttpResponse.json({
            ref: `refs/heads/${remoteBranch}`,
            object: { sha: state.ref, type: "commit" },
          })
        : HttpResponse.json({ message: "Not Found" }, { status: 404 });
    }),
    http.post(`${REPO}/git/refs`, async ({ request }) => {
      seen(request);
      const body = (await request.json()) as { sha: string };
      state.refWrites.push({ method: "POST", body });
      state.ref = body.sha;
      return HttpResponse.json({ object: { sha: body.sha } }, { status: 201 });
    }),
    http.patch(
      `${REPO}/git/refs/heads/${remoteBranch}`,
      async ({ request }) => {
        seen(request);
        const body = (await request.json()) as { sha: string };
        state.refWrites.push({ method: "PATCH", body });
        state.ref = body.sha;
        return HttpResponse.json({ object: { sha: body.sha } });
      },
    ),
    http.get(`${REPO}/pulls`, ({ request }) => {
      seen(request);
      const url = new URL(request.url);
      expect(url.searchParams.get("state")).toBe("open");
      const head = url.searchParams.get("head");
      return HttpResponse.json(
        state.pulls.filter((p) => `acme:${p.head}` === head),
      );
    }),
    http.patch(`${REPO}/pulls/:number`, async ({ request, params }) => {
      seen(request);
      state.pullUpdates.push({
        number: String(params.number),
        body: (await request.json()) as Record<string, unknown>,
      });
      return state.allowPullUpdates
        ? HttpResponse.json({ number: Number(params.number) })
        : HttpResponse.json(
            { message: "unexpected PATCH to a pull" },
            { status: 500 },
          );
    }),
    http.post(`${REPO}/pulls`, async ({ request }) => {
      seen(request);
      const body = (await request.json()) as { head: string; base: string };
      state.pullCreates.push(body);
      const pull = {
        number: 7,
        html_url: "https://github.com/acme/widgets/pull/7",
        head: body.head,
        base: body.base,
      };
      state.pulls.push(pull);
      return HttpResponse.json(pull, { status: 201 });
    }),
  );
  return state;
}

const run = (extra: Partial<Parameters<typeof publish>[0]> = {}) =>
  publish({
    cwd: work,
    gatewayUrl: GATEWAY,
    connectorId: CONNECTOR,
    title: "Add widgets",
    ...extra,
  });

const b64 = (s: string) => Buffer.from(s).toString("base64");

test("a new branch: each commit becomes blobs, a tree on the base tree and a commit, then the ref is created and a PR opened", async () => {
  const gh = fakeGitHub();
  writeFileSync(join(work, "a.txt"), "first\n");
  commit("Add a\n\nWith a body.");
  writeFileSync(join(work, "run.sh"), "#!/bin/sh\necho hi\n");
  chmodSync(join(work, "run.sh"), 0o755);
  symlinkSync("a.txt", join(work, "link"));
  commit("Add a script and a link", "2026-10-30T13:00:00+00:00");

  const result = await run({ body: "Details here." });

  expect(gh.blobs).toEqual([
    { content: b64("first\n"), encoding: "base64" },
    { content: b64("a.txt"), encoding: "base64" },
    { content: b64("#!/bin/sh\necho hi\n"), encoding: "base64" },
  ]);
  const baseTree = git(work, "rev-parse", `${baseSha}^{tree}`);
  expect(gh.trees).toEqual([
    {
      base_tree: baseTree,
      tree: [{ path: "a.txt", mode: "100644", type: "blob", sha: "blob1" }],
    },
    {
      base_tree: "tree1",
      tree: expect.arrayContaining([
        { path: "link", mode: "120000", type: "blob", sha: "blob2" },
        { path: "run.sh", mode: "100755", type: "blob", sha: "blob3" },
      ]),
    },
  ]);
  const author = {
    name: "Claude",
    email: "noreply@anthropic.com",
    date: "2026-10-30T10:00:00Z",
  };
  expect(gh.commits).toEqual([
    {
      message: "Add a\n\nWith a body.\n",
      tree: "tree1",
      parents: [baseSha],
      author,
      committer: author,
    },
    {
      message: "Add a script and a link\n",
      tree: "tree2",
      parents: [gh.landed[0]],
      author: { ...author, date: "2026-10-30T13:00:00Z" },
      committer: { ...author, date: "2026-10-30T13:00:00Z" },
    },
  ]);
  expect(gh.refWrites).toEqual([
    {
      method: "POST",
      body: { ref: "refs/heads/claude/agt_1", sha: gh.landed[1] },
    },
  ]);
  expect(gh.pullCreates).toEqual([
    {
      title: "Add widgets",
      body: "Details here.",
      head: "claude/agt_1",
      base: "main",
    },
  ]);
  expect(result).toEqual({
    branch: "claude/agt_1",
    base: "main",
    sha: gh.landed[1],
    created: true,
    updated: false,
    pullRequest: { number: 7, url: "https://github.com/acme/widgets/pull/7" },
  });
});

test("no request carries a credential: the gateway injects it", async () => {
  const gh = fakeGitHub();
  writeFileSync(join(work, "a.txt"), "first\n");
  commit("Add a");
  await run();
  expect(gh.authorization.length).toBeGreaterThan(0);
  expect(new Set(gh.authorization)).toEqual(new Set([null]));
});

test("an existing ref is fast-forwarded with force off, replaying only the commits GitHub lacks", async () => {
  writeFileSync(join(work, "a.txt"), "first\n");
  const first = commit("Add a");
  writeFileSync(join(work, "b.txt"), "second\n");
  commit("Add b");
  const gh = fakeGitHub({ ref: first });

  const result = await run();

  expect(gh.blobs).toEqual([{ content: b64("second\n"), encoding: "base64" }]);
  expect(gh.trees).toEqual([
    {
      base_tree: git(work, "rev-parse", `${first}^{tree}`),
      tree: [{ path: "b.txt", mode: "100644", type: "blob", sha: "blob1" }],
    },
  ]);
  expect(gh.commits.map((c) => c.parents)).toEqual([[first]]);
  expect(gh.refWrites).toEqual([
    { method: "PATCH", body: { sha: gh.landed[0], force: false } },
  ]);
  expect(result.sha).toBe(gh.landed[0]);
});

test("an open PR for the branch is returned, not duplicated", async () => {
  const gh = fakeGitHub({
    pulls: [
      {
        number: 3,
        html_url: "https://github.com/acme/widgets/pull/3",
        head: "claude/agt_1",
        base: "main",
      },
    ],
  });
  writeFileSync(join(work, "a.txt"), "first\n");
  commit("Add a");

  const result = await run({ title: undefined });

  expect(gh.pullCreates).toEqual([]);
  expect(result).toMatchObject({
    created: false,
    pullRequest: { number: 3, url: "https://github.com/acme/widgets/pull/3" },
  });
});

const OPEN_PR: Pull = {
  number: 3,
  html_url: "https://github.com/acme/widgets/pull/3",
  head: "claude/agt_1",
  base: "main",
};

const publishWithoutTitle = (body?: string) =>
  publish({
    cwd: work,
    gatewayUrl: GATEWAY,
    connectorId: CONNECTOR,
    ...(body !== undefined && { body }),
  });

test("an open PR gets the title and body given, through a PATCH", async () => {
  const gh = fakeGitHub({ pulls: [OPEN_PR], allowPullUpdates: true });
  writeFileSync(join(work, "a.txt"), "first\n");
  commit("Add a");

  const result = await run({ title: "New title", body: "New body" });

  expect(gh.pullUpdates).toEqual([
    { number: "3", body: { title: "New title", body: "New body" } },
  ]);
  expect(result).toMatchObject({ created: false, updated: true });
});

test("an open PR given only a body gets only the body", async () => {
  const gh = fakeGitHub({ pulls: [OPEN_PR], allowPullUpdates: true });
  writeFileSync(join(work, "a.txt"), "first\n");
  commit("Add a");

  await publishWithoutTitle("Only body");

  expect(gh.pullUpdates).toEqual([
    { number: "3", body: { body: "Only body" } },
  ]);
});

test("an open PR given only a title gets only the title", async () => {
  const gh = fakeGitHub({ pulls: [OPEN_PR], allowPullUpdates: true });
  writeFileSync(join(work, "a.txt"), "first\n");
  commit("Add a");

  await run({ title: "Only title" });

  expect(gh.pullUpdates).toEqual([
    { number: "3", body: { title: "Only title" } },
  ]);
});

test("an open PR's body is stripped of Claude Code's attribution before the PATCH", async () => {
  const gh = fakeGitHub({ pulls: [OPEN_PR], allowPullUpdates: true });
  writeFileSync(join(work, "a.txt"), "first\n");
  commit("Add a");

  await run({
    title: "Add widgets",
    body: "## Summary\n\nFixed review notes.\n\n🤖 Generated with [Claude Code](https://claude.com/claude-code)\n",
  });

  expect(gh.pullUpdates).toEqual([
    {
      number: "3",
      body: {
        title: "Add widgets",
        body: "## Summary\n\nFixed review notes.\n",
      },
    },
  ]);
});

test("an open PR given neither title nor body is sent no PATCH", async () => {
  const gh = fakeGitHub({ pulls: [OPEN_PR] });
  writeFileSync(join(work, "a.txt"), "first\n");
  commit("Add a");

  const result = await publishWithoutTitle();

  expect(result).toMatchObject({ created: false, updated: false });
  expect(gh.pullUpdates).toEqual([]);
});

test("an open PR's title and body are refreshed even when its branch is already at HEAD on GitHub", async () => {
  writeFileSync(join(work, "a.txt"), "first\n");
  const head = commit("Add a");
  const gh = fakeGitHub({
    ref: head,
    pulls: [OPEN_PR],
    allowPullUpdates: true,
  });

  const result = await run({ title: "Reworded", body: "Fresh body" });

  expect(gh.refWrites).toEqual([]);
  expect(gh.pullUpdates).toEqual([
    { number: "3", body: { title: "Reworded", body: "Fresh body" } },
  ]);
  expect(result).toMatchObject({ sha: head, created: false, updated: true });
});

test("a GitHub error on the PR update surfaces as a GatewayError naming the call", async () => {
  fakeGitHub({ pulls: [OPEN_PR] });
  server.use(
    http.patch(`${REPO}/pulls/3`, () =>
      HttpResponse.json({ message: "Validation Failed" }, { status: 422 }),
    ),
  );
  writeFileSync(join(work, "a.txt"), "first\n");
  commit("Add a");

  const error = await run({ title: "New title" }).catch((e: unknown) => e);

  expect(error).toBeInstanceOf(GatewayError);
  expect((error as GatewayError).status).toBe(422);
  expect((error as Error).message).toBe(
    "GitHub gateway: PATCH /repos/acme/widgets/pulls/3 returned 422: Validation Failed",
  );
});

test("a new PR is created with the title and body given", async () => {
  const gh = fakeGitHub();
  writeFileSync(join(work, "a.txt"), "first\n");
  commit("Add a");

  await run({ body: "Why" });

  expect(gh.pullUpdates).toEqual([]);
  expect(gh.pullCreates).toEqual([
    { title: "Add widgets", body: "Why", head: "claude/agt_1", base: "main" },
  ]);
});

test("Claude Code's footer and Co-Authored-By trailers are stripped from PR bodies and commit messages", async () => {
  const gh = fakeGitHub();
  writeFileSync(join(work, "a.txt"), "first\n");
  commit(
    "Add a\n\nKeeps this line.\n\nCo-Authored-By: Claude Sonnet 5.5 <noreply@anthropic.com>",
  );

  await run({
    body: "## Summary\n\nWhy.\n\n🤖 Generated with [Claude Code](https://claude.com/claude-code)\n",
  });

  expect(gh.commits[0]?.message).toBe("Add a\n\nKeeps this line.\n");
  expect(gh.pullCreates).toMatchObject([{ body: "## Summary\n\nWhy.\n" }]);
});

test("every co-author trailer is stripped from commit messages and PR bodies, whoever the co-author", async () => {
  const gh = fakeGitHub();
  writeFileSync(join(work, "a.txt"), "first\n");
  commit(
    "Add a\n\nSigned-off-by: Ada <ada@example.com>\nco-authored-by: Ada <ada@example.com>\nCo-Authored-By: Claude Shannon <claude@example.com>\n",
  );

  await run({ body: "Why.\n\nCo-authored-by: Grace <grace@example.com>\n" });

  expect(gh.commits[0]?.message).toBe(
    "Add a\n\nSigned-off-by: Ada <ada@example.com>\n",
  );
  expect(gh.pullCreates).toMatchObject([{ body: "Why.\n" }]);
});

test("attribution quoted in a fenced block or mid-text is left in PR bodies and commit messages", async () => {
  const gh = fakeGitHub();
  const fenced =
    "Strip the trailer:\n\n```\nCo-Authored-By: Claude <noreply@anthropic.com>\n```\n";
  const midText =
    "Drops the footer\n🤖 Generated with [Claude Code](https://claude.com/claude-code)\nfrom PR bodies.\n";
  writeFileSync(join(work, "a.txt"), "first\n");
  commit(`Add a\n\n${midText}`);

  await run({ body: fenced });

  expect(gh.commits[0]?.message).toBe(`Add a\n\n${midText}`);
  expect(gh.pullCreates).toMatchObject([{ body: fenced }]);
});

test("stripAttribution drops co-authors and the footer from the trailing block only", () => {
  expect(
    stripAttribution(
      "Fix\n\nSigned-off-by: Ada <ada@example.com>\nco-authored-by: Fable 2 <noreply@anthropic.com>\n",
    ),
  ).toBe("Fix\n\nSigned-off-by: Ada <ada@example.com>\n");
  expect(
    stripAttribution(
      "Fix\n\n🤖 Generated with [Claude Code](https://claude.com/claude-code)\n\nCo-Authored-By: Ada <ada@example.com>\n",
    ),
  ).toBe("Fix\n");
  const prose = "Co-authored-by: Ada <a@b.c>\n\nThen prose.";
  expect(stripAttribution(prose)).toBe(prose);
});

test("a deleted file is a tree entry with a null sha", async () => {
  const gh = fakeGitHub();
  unlinkSync(join(work, "old.txt"));
  commit("Remove old");

  await run();

  expect(gh.blobs).toEqual([]);
  expect(gh.trees[0]?.tree).toEqual([
    { path: "old.txt", mode: "100644", type: "blob", sha: null },
  ]);
});

test("a gateway error names the call, the status and GitHub's message", async () => {
  fakeGitHub();
  server.use(
    http.post(`${REPO}/git/blobs`, () =>
      HttpResponse.json(
        { message: "Resource not accessible by integration" },
        { status: 403 },
      ),
    ),
  );
  writeFileSync(join(work, "a.txt"), "first\n");
  commit("Add a");

  const error = await run().catch((e: unknown) => e);
  expect(error).toBeInstanceOf(GatewayError);
  expect((error as Error).message).toBe(
    "GitHub gateway: POST /repos/acme/widgets/git/blobs returned 403: Resource not accessible by integration",
  );
});

test("a branch with no commits past its base, or with uncommitted changes, publishes nothing", async () => {
  await expect(run()).rejects.toThrow(/no commits on claude\/agt_1 past main/);
  writeFileSync(join(work, "a.txt"), "draft\n");
  await expect(run()).rejects.toThrow(/uncommitted changes/);
});

test("a rebase left in progress by a killed run is named with its way out, not as a detached HEAD", async () => {
  const gh = fakeGitHub();
  writeFileSync(join(work, "README"), "mine\n");
  const mine = commit("Edit README");
  git(work, "checkout", "-q", "-b", "elsewhere", baseSha);
  writeFileSync(join(work, "README"), "theirs\n");
  const theirs = commit("Edit README too");
  git(work, "checkout", "-q", "claude/agt_1");
  // stops on the conflict with HEAD detached, as a run killed mid-rebase leaves it
  expect(() =>
    execFileSync("git", ["rebase", "--quiet", theirs], {
      cwd: work,
      stdio: "pipe",
    }),
  ).toThrow();

  const failure = run();

  await expect(failure).rejects.toThrow(
    /a rebase of claude\/agt_1 is in progress here.*git rebase --abort/,
  );
  await expect(failure).rejects.not.toThrow(/detached/);
  expect(gh.authorization).toEqual([]);
  git(work, "rebase", "--abort");
  expect(git(work, "rev-parse", "HEAD")).toBe(mine);
});

test("the publish command prints the PR URL, and without a connector exits 2 naming the secret to set", async () => {
  fakeGitHub();
  writeFileSync(join(work, "a.txt"), "first\n");
  commit("Add a");
  const out: string[] = [];
  const err: string[] = [];
  const io = {
    cwd: work,
    stdout: (s: string) => void out.push(s),
    stderr: (s: string) => void err.push(s),
  };

  expect(await publishMain(["--title", "Add a"], {}, io)).toBe(2);
  expect(err.join("")).toContain(
    "sky secret set <env> GITHUB_CONNECTOR --connector=<connection id>",
  );

  const env = { GITHUB_CONNECTOR: CONNECTOR, GITHUB_GATEWAY_URL: GATEWAY };
  expect(await publishMain(["--title", "Add a"], env, io)).toBe(0);
  expect(out).toEqual(["https://github.com/acme/widgets/pull/7\n"]);
});

test("the publish command says an open PR was updated only when its title or body was sent", async () => {
  const gh = fakeGitHub({
    pulls: [
      {
        number: 3,
        html_url: "https://github.com/acme/widgets/pull/3",
        head: "claude/agt_1",
        base: "main",
      },
    ],
  });
  writeFileSync(join(work, "a.txt"), "first\n");
  commit("Add a");
  const err: string[] = [];
  const io = {
    cwd: work,
    stdout: () => {},
    stderr: (s: string) => void err.push(s),
  };
  const env = { GITHUB_CONNECTOR: CONNECTOR, GITHUB_GATEWAY_URL: GATEWAY };

  expect(await publishMain([], env, io)).toBe(0);
  expect(gh.pullUpdates).toEqual([]);
  expect(err.join("")).toMatch(
    /^sky publish: pull request #3 was already open; /,
  );

  err.length = 0;
  gh.ref = undefined;
  gh.allowPullUpdates = true;
  expect(await publishMain(["--title", "Add a"], env, io)).toBe(0);
  expect(err.join("")).toMatch(
    /^sky publish: pull request #3 was already open and updated; /,
  );
});

test("a re-publish whose earlier commits GitHub holds under other shas resumes from the one with the same tree", async () => {
  writeFileSync(join(work, "a.txt"), "first\n");
  const first = commit("Add a");
  writeFileSync(join(work, "b.txt"), "second\n");
  commit("Add b");
  const firstTree = git(work, "rev-parse", `${first}^{tree}`);
  const gh = fakeGitHub({
    ref: "gh_first",
    commitTrees: { gh_first: firstTree },
  });

  await run();

  expect(gh.trees).toEqual([
    {
      base_tree: firstTree,
      tree: [{ path: "b.txt", mode: "100644", type: "blob", sha: "blob1" }],
    },
  ]);
  expect(gh.commits.map((c) => c.parents)).toEqual([["gh_first"]]);
  expect(gh.refWrites).toEqual([
    { method: "PATCH", body: { sha: gh.landed[0], force: false } },
  ]);
});

test("a head GitHub holds with this branch's tree but on a base that has since moved is replaced, not built upon, so no stale history stays under the new commits", async () => {
  writeFileSync(join(work, "a.txt"), "first\n");
  const first = commit("Add a");
  const firstTree = git(work, "rev-parse", `${first}^{tree}`);
  const gh = fakeGitHub({
    ref: "gh_stale",
    commitTrees: { gh_stale: firstTree, gh_old_base: firstTree },
    commitParents: { gh_stale: ["gh_old_base"], gh_old_base: [] },
  });

  await run();

  expect(gh.commits.map((c) => c.parents)).toEqual([[baseSha]]);
  expect(gh.refWrites).toEqual([
    { method: "PATCH", body: { sha: gh.landed[0], force: true } },
  ]);
});

test("a blob GitHub already holds is not uploaded again", async () => {
  writeFileSync(join(work, "a.txt"), "first\n");
  writeFileSync(join(work, "b.txt"), "second\n");
  commit("Add a and b");
  const aSha = git(work, "rev-parse", "HEAD:a.txt");
  const gh = fakeGitHub({ blobs: [aSha] });

  await run();

  expect(gh.blobs).toEqual([{ content: b64("second\n"), encoding: "base64" }]);
  expect(gh.trees[0]?.tree).toEqual([
    { path: "a.txt", mode: "100644", type: "blob", sha: aSha },
    { path: "b.txt", mode: "100644", type: "blob", sha: "blob1" },
  ]);
});

test("a branch already at HEAD on GitHub moves no ref and returns its open PR", async () => {
  writeFileSync(join(work, "a.txt"), "first\n");
  const head = commit("Add a");
  const gh = fakeGitHub({
    ref: head,
    pulls: [
      {
        number: 3,
        html_url: "https://github.com/acme/widgets/pull/3",
        head: "claude/agt_1",
        base: "main",
      },
    ],
  });

  const result = await run({ title: undefined });

  expect(gh.blobs).toEqual([]);
  expect(gh.commits).toEqual([]);
  expect(gh.refWrites).toEqual([]);
  expect(result).toMatchObject({ sha: head, created: false });
});

test("a ref GitHub refuses to fast-forward says the history was rewritten", async () => {
  writeFileSync(join(work, "a.txt"), "first\n");
  const first = commit("Add a");
  writeFileSync(join(work, "b.txt"), "second\n");
  commit("Add b");
  fakeGitHub({ ref: first });
  server.use(
    http.patch(`${REPO}/git/refs/heads/claude/agt_1`, () =>
      HttpResponse.json(
        { message: "Update is not a fast forward" },
        { status: 422 },
      ),
    ),
  );

  await expect(run()).rejects.toThrow(
    "claude/agt_1 on GitHub isn't an ancestor of this branch and holds a commit this branch never had, as when someone pushed there; it can't be fast-forwarded and isn't overwritten (GitHub gateway: PATCH /repos/acme/widgets/git/refs/heads/claude/agt_1 returned 422: Update is not a fast forward)",
  );
});

test("publishes to the start branch and skips the base rebase", async () => {
  // someone's branch, with their commit, that this agent continues on claude/agt_1
  git(work, "config", "branch.claude/agt_1.sky-remote-branch", "feature/x");
  writeFileSync(join(work, "theirs.txt"), "theirs\n");
  const theirs = commit("Their change");
  writeFileSync(join(work, "mine.txt"), "mine\n");
  commit("Agent change");
  const gh = fakeGitHub({
    pulls: [
      {
        number: 4,
        html_url: "https://github.com/acme/widgets/pull/4",
        head: "feature/x",
        base: "main",
      },
    ],
  });
  let remoteRef = theirs;
  const refWrites: unknown[] = [];
  server.use(
    // the base moved on GitHub; a rebase onto it would fetch the new head and fail on it here
    http.get(`${REPO}/git/ref/heads/main`, () =>
      HttpResponse.json({ object: { sha: "e".repeat(40) } }),
    ),
    http.get(`${REPO}/git/ref/heads/feature/x`, () =>
      HttpResponse.json({ object: { sha: remoteRef } }),
    ),
    http.patch(`${REPO}/git/refs/heads/feature/x`, async ({ request }) => {
      const body = (await request.json()) as { sha: string };
      refWrites.push(body);
      remoteRef = body.sha;
      return HttpResponse.json({ object: { sha: body.sha } });
    }),
  );

  const result = await run({ title: undefined });

  expect(gh.commits.map((c) => [c.message, c.parents])).toEqual([
    ["Agent change\n", [theirs]],
  ]);
  expect(refWrites).toEqual([{ sha: gh.landed[0], force: false }]);
  expect(gh.refWrites).toEqual([]);
  expect(result).toEqual({
    branch: "feature/x",
    base: "main",
    sha: gh.landed[0],
    created: false,
    updated: false,
    pullRequest: { number: 4, url: "https://github.com/acme/widgets/pull/4" },
  });
  expect(git(work, "rev-parse", "--abbrev-ref", "HEAD")).toBe("claude/agt_1");
});

test("with no open PR and no title, nothing is written", async () => {
  const gh = fakeGitHub();
  writeFileSync(join(work, "a.txt"), "first\n");
  commit("Add a");

  await expect(run({ title: undefined })).rejects.toThrow(
    "a title is needed to open the pull request",
  );
  expect(gh.blobs).toEqual([]);
  expect(gh.refWrites).toEqual([]);
});

test("a failed ref lookup surfaces instead of reading as a new branch", async () => {
  const gh = fakeGitHub();
  server.use(
    http.get(`${REPO}/git/ref/heads/claude/agt_1`, () =>
      HttpResponse.json({ message: "Server Error" }, { status: 501 }),
    ),
  );
  writeFileSync(join(work, "a.txt"), "first\n");
  commit("Add a");

  await expect(run()).rejects.toThrow(
    "GitHub gateway: GET /repos/acme/widgets/git/ref/heads/claude/agt_1 returned 501: Server Error",
  );
  expect(gh.refWrites).toEqual([]);
});

test("a repo the connector can't see names the connector, not the branch", async () => {
  fakeGitHub();
  server.use(
    http.get(REPO, () =>
      HttpResponse.json({ message: "Not Found" }, { status: 404 }),
    ),
  );
  writeFileSync(join(work, "a.txt"), "first\n");
  commit("Add a");

  await expect(run()).rejects.toThrow(
    "the connector in GITHUB_CONNECTOR can't see acme/widgets; check its connection id and the repos it grants (GitHub gateway: GET /repos/acme/widgets returned 404: Not Found)",
  );
});

test("a rate-limit pause GitHub asks for is waited out, then the call goes on", async () => {
  const gh = fakeGitHub();
  let refused = 0;
  server.use(
    http.post(
      `${REPO}/git/blobs`,
      () => {
        refused++;
        return HttpResponse.json(
          { message: "You have exceeded a secondary rate limit" },
          { status: 403, headers: { "retry-after": "0" } },
        );
      },
      { once: true },
    ),
  );
  writeFileSync(join(work, "a.txt"), "first\n");
  commit("Add a");

  await run();

  expect(refused).toBe(1);
  expect(gh.blobs).toEqual([{ content: b64("first\n"), encoding: "base64" }]);
});

test("a spent rate limit that resets within the wait is waited out until x-ratelimit-reset, then the call goes on", async () => {
  const gh = fakeGitHub();
  let refused = 0;
  const reset = Math.floor(Date.now() / 1000) + 1;
  server.use(
    http.post(
      `${REPO}/git/blobs`,
      () => {
        refused++;
        return HttpResponse.json(
          { message: "API rate limit exceeded" },
          {
            status: 403,
            headers: {
              "x-ratelimit-remaining": "0",
              "x-ratelimit-reset": String(reset),
            },
          },
        );
      },
      { once: true },
    ),
  );
  writeFileSync(join(work, "a.txt"), "first\n");
  commit("Add a");

  const before = Date.now();
  await run();

  expect(refused).toBe(1);
  expect(Date.now()).toBeGreaterThanOrEqual(reset * 1000);
  expect(Date.now() - before).toBeLessThan(10_000);
  expect(gh.blobs).toEqual([{ content: b64("first\n"), encoding: "base64" }]);
});

test("a spent rate limit that resets later than the wait allows fails naming the reset time, with no raw 403", async () => {
  fakeGitHub();
  const reset = Math.floor(Date.now() / 1000) + 3000;
  server.use(
    http.post(`${REPO}/git/blobs`, () =>
      HttpResponse.json(
        { message: "API rate limit exceeded" },
        {
          status: 403,
          headers: {
            "x-ratelimit-remaining": "0",
            "x-ratelimit-reset": String(reset),
          },
        },
      ),
    ),
  );
  writeFileSync(join(work, "a.txt"), "first\n");
  commit("Add a");

  const error = await run().catch((e: Error) => e);

  expect((error as Error).message).toContain(
    `github_rate_limited: GitHub's hourly API limit is used up until ${new Date(reset * 1000).toISOString()}`,
  );
  expect((error as Error).message).not.toContain("API rate limit exceeded");
});

test("--branch sends the commits to the named GitHub branch and opens the PR from it, while the worktree keeps its own branch", async () => {
  const gh = fakeGitHub({ branch: "feature/widgets" });
  writeFileSync(join(work, "a.txt"), "first\n");
  commit("Add a");

  const result = await run({ branch: "feature/widgets" });

  expect(gh.refWrites).toEqual([
    {
      method: "POST",
      body: { ref: "refs/heads/feature/widgets", sha: gh.landed[0] },
    },
  ]);
  expect(gh.pullCreates).toMatchObject([
    { head: "feature/widgets", base: "main" },
  ]);
  expect(result.branch).toBe("feature/widgets");
  expect(git(work, "symbolic-ref", "--short", "HEAD")).toBe("claude/agt_1");
});

test("--branch finds the open PR for the named branch and updates it instead of opening another", async () => {
  const gh = fakeGitHub({
    branch: "feature/widgets",
    allowPullUpdates: true,
    pulls: [
      {
        number: 3,
        html_url: "https://github.com/acme/widgets/pull/3",
        head: "feature/widgets",
        base: "main",
      },
    ],
  });
  writeFileSync(join(work, "a.txt"), "first\n");
  commit("Add a");

  const result = await run({ branch: "feature/widgets", title: "Renamed" });

  expect(gh.pullCreates).toEqual([]);
  expect(gh.pullUpdates).toMatchObject([
    { number: "3", body: { title: "Renamed" } },
  ]);
  expect(result).toMatchObject({ created: false, updated: true });
});

test("--branch after the local history was amended force-updates the named branch", async () => {
  writeFileSync(join(work, "a.txt"), "first\n");
  const old = commit("Add a");
  const gh = fakeGitHub({
    branch: "feature/widgets",
    ref: old,
    commitTrees: { [old]: git(work, "rev-parse", `${old}^{tree}`) },
  });
  writeFileSync(join(work, "a.txt"), "first, amended\n");
  git(work, "add", "--all");
  git(
    work,
    "-c",
    "user.name=Claude",
    "-c",
    "user.email=noreply@anthropic.com",
    "commit",
    "-q",
    "--amend",
    "--no-edit",
  );

  await run({ branch: "feature/widgets" });

  expect(gh.refWrites.at(-1)).toMatchObject({
    method: "PATCH",
    body: { force: true },
  });
});

test("--branch must be a valid branch name other than the base, refused before anything reaches GitHub", async () => {
  const gh = fakeGitHub();
  writeFileSync(join(work, "a.txt"), "first\n");
  commit("Add a");
  const refused = [
    ["main", "main is the base branch; publish to a branch of its own"],
    ["bad name", "bad name is not a valid branch name"],
    ["a..b", "a..b is not a valid branch name"],
    ["-x", "-x is not a valid branch name"],
    ["ends.lock", "ends.lock is not a valid branch name"],
  ] as const;
  for (const [branch, message] of refused) {
    await expect(run({ branch })).rejects.toThrow(message);
  }
  // the default branch stays off limits when --base names another
  await expect(run({ branch: "main", base: "develop" })).rejects.toThrow(
    "main is the base branch",
  );
  expect(gh.authorization).toEqual([]);
  expect(gh.blobs).toEqual([]);
  expect(gh.commits).toEqual([]);
  expect(gh.refWrites).toEqual([]);
  expect(gh.pullCreates).toEqual([]);
});

test("--branch refuses HEAD and a ref path or remote prefix, before anything reaches GitHub", async () => {
  const gh = fakeGitHub();
  writeFileSync(join(work, "a.txt"), "first\n");
  commit("Add a");
  for (const branch of [
    "HEAD",
    "refs/heads/feature",
    "refs/feature",
    "origin/feature",
  ]) {
    await expect(run({ branch })).rejects.toThrow(
      `${branch} is not a valid branch name`,
    );
  }
  expect(gh.authorization).toEqual([]);
  expect(gh.refWrites).toEqual([]);
  expect(gh.pullCreates).toEqual([]);
});

const publishEnv = { GITHUB_CONNECTOR: CONNECTOR, GITHUB_GATEWAY_URL: GATEWAY };

const publishMainWith = async (args: string[], env: Record<string, string>) => {
  let stdout = "";
  let stderr = "";
  const status = await publishMain(
    args,
    { ...publishEnv, ...env },
    {
      cwd: work,
      stdout: (s) => {
        stdout += s;
      },
      stderr: (s) => {
        stderr += s;
      },
    },
  );
  return { status, stdout, stderr };
};

test("--body @path reads the pull request body from that file", async () => {
  const gh = fakeGitHub();
  writeFileSync(join(work, "a.txt"), "first\n");
  commit("Add a");
  const file = join(root, "pr-body.md");
  writeFileSync(file, "## Summary\n\nFrom a file.\n");

  const { status } = await publishMainWith(
    ["--title", "T", "--body", `@${file}`],
    {},
  );

  expect(status).toBe(0);
  expect(gh.pullCreates).toMatchObject([
    { body: "## Summary\n\nFrom a file.\n" },
  ]);
});

test("--body @path that can't be read exits 2 naming the file, and publishes nothing", async () => {
  const gh = fakeGitHub();
  writeFileSync(join(work, "a.txt"), "first\n");
  commit("Add a");
  const file = join(root, "missing.md");

  const { status, stderr } = await publishMainWith(
    ["--title", "T", "--body", `@${file}`],
    {},
  );

  expect(status).toBe(2);
  expect(stderr).toContain(`cannot read the --body file ${file} (ENOENT)`);
  expect(stderr).toContain(`usage: ${PUBLISH_USAGE}`);
  expect(gh.authorization).toEqual([]);
  expect(gh.pullCreates).toEqual([]);
  expect(gh.refWrites).toEqual([]);
});

test("--body @path with a relative path is read from the command's working directory", async () => {
  const gh = fakeGitHub();
  // committed with the rest: an untracked file would trip the clean-worktree check
  writeFileSync(join(work, "pr-body.md"), "## Summary\n\nRelative.\n");
  commit("Add the body file");

  const { status } = await publishMainWith(
    ["--title", "T", "--body", "@pr-body.md"],
    {},
  );

  expect(status).toBe(0);
  expect(gh.pullCreates).toMatchObject([{ body: "## Summary\n\nRelative.\n" }]);
});

test("a --body without @ is published as given", async () => {
  const gh = fakeGitHub();
  writeFileSync(join(work, "a.txt"), "first\n");
  commit("Add a");

  const { status } = await publishMainWith(
    ["--title", "T", "--body", "Why.\n"],
    {},
  );

  expect(status).toBe(0);
  expect(gh.pullCreates).toMatchObject([{ body: "Why.\n" }]);
});

test("SKY_PUBLISH_BRANCH is the command's default branch", async () => {
  const gh = fakeGitHub({ branch: "from/env" });
  writeFileSync(join(work, "a.txt"), "first\n");
  commit("Add a");

  const { status } = await publishMainWith(["--title", "T"], {
    SKY_PUBLISH_BRANCH: "from/env",
  });

  expect(status).toBe(0);
  expect(gh.pullCreates).toMatchObject([{ head: "from/env" }]);
});

test("--branch outranks SKY_PUBLISH_BRANCH", async () => {
  const gh = fakeGitHub({ branch: "cli/branch" });
  writeFileSync(join(work, "a.txt"), "first\n");
  commit("Add a");

  const { status } = await publishMainWith(
    ["--title", "T", "--branch", "cli/branch"],
    { SKY_PUBLISH_BRANCH: "from/env" },
  );

  expect(status).toBe(0);
  expect(gh.refWrites).toMatchObject([
    { body: { ref: "refs/heads/cli/branch" } },
  ]);
  expect(gh.pullCreates).toMatchObject([{ head: "cli/branch" }]);
});

test.each([
  ["the started-on branch outranks SKY_PUBLISH_BRANCH", [], "cfg/branch"],
  [
    "--branch outranks the started-on branch",
    ["--branch", "cli/branch"],
    "cli/branch",
  ],
])("%s", async (_, flags, expected) => {
  const gh = fakeGitHub({ branch: expected });
  git(work, "config", "branch.claude/agt_1.sky-remote-branch", "cfg/branch");
  writeFileSync(join(work, "a.txt"), "first\n");
  commit("Add a");

  const { status } = await publishMainWith(["--title", "T", ...flags], {
    SKY_PUBLISH_BRANCH: "from/env",
  });

  expect(status).toBe(0);
  expect(gh.pullCreates).toMatchObject([{ head: expected }]);
});

test("--branch over a continued branch sends every commit onto the base as a new branch, with no base rebase", async () => {
  git(work, "config", "branch.claude/agt_1.sky-remote-branch", "feature/x");
  writeFileSync(join(work, "theirs.txt"), "theirs\n");
  commit("Their change");
  writeFileSync(join(work, "mine.txt"), "mine\n");
  commit("Agent change");
  const gh = fakeGitHub({ branch: "cli/branch" });
  // the base moved on GitHub; a rebase onto it would fetch this head, which the fake doesn't hold
  server.use(
    http.get(`${REPO}/git/ref/heads/main`, () =>
      HttpResponse.json({ object: { sha: "e".repeat(40) } }),
    ),
  );

  const { status } = await publishMainWith(
    ["--title", "T", "--branch", "cli/branch"],
    {},
  );

  expect(status).toBe(0);
  expect(gh.commits.map((c) => [c.message, c.parents])).toEqual([
    ["Their change\n", [baseSha]],
    ["Agent change\n", [gh.landed[0]]],
  ]);
  expect(gh.refWrites).toMatchObject([
    {
      method: "POST",
      body: { ref: "refs/heads/cli/branch", sha: gh.landed[1] },
    },
  ]);
  expect(gh.pullCreates).toMatchObject([{ head: "cli/branch", base: "main" }]);
});

test("an empty SKY_PUBLISH_BRANCH falls back to the worktree's branch", async () => {
  const gh = fakeGitHub();
  writeFileSync(join(work, "a.txt"), "first\n");
  commit("Add a");

  const { status } = await publishMainWith(["--title", "T"], {
    SKY_PUBLISH_BRANCH: "",
  });

  expect(status).toBe(0);
  expect(gh.pullCreates).toMatchObject([{ head: "claude/agt_1" }]);
});

test("a configured author replaces the identity on every recreated commit, the committer defaulting to it and the dates kept", async () => {
  const gh = fakeGitHub();
  writeFileSync(join(work, "a.txt"), "first\n");
  commit("Add a");
  const io = { cwd: work, stdout: () => {}, stderr: () => {} };

  const status = await publishMain(
    ["--title", "T"],
    {
      GITHUB_CONNECTOR: CONNECTOR,
      GITHUB_GATEWAY_URL: GATEWAY,
      GIT_AUTHOR_NAME: "Dev Person",
      GIT_AUTHOR_EMAIL: "dev@example.com",
    },
    io,
  );

  expect(status).toBe(0);
  const dev = {
    name: "Dev Person",
    email: "dev@example.com",
    date: "2026-10-30T10:00:00Z",
  };
  expect(gh.commits).toMatchObject([{ author: dev, committer: dev }]);
});

test("a configured committer differs from the author when GIT_COMMITTER_* are set", async () => {
  const gh = fakeGitHub();
  writeFileSync(join(work, "a.txt"), "first\n");
  commit("Add a");
  const io = { cwd: work, stdout: () => {}, stderr: () => {} };

  await publishMain(
    ["--title", "T"],
    {
      GITHUB_CONNECTOR: CONNECTOR,
      GITHUB_GATEWAY_URL: GATEWAY,
      GIT_AUTHOR_NAME: "A",
      GIT_AUTHOR_EMAIL: "a@example.com",
      GIT_COMMITTER_NAME: "C",
      GIT_COMMITTER_EMAIL: "c@example.com",
    },
    io,
  );

  expect(gh.commits[0]).toMatchObject({
    author: { name: "A", email: "a@example.com" },
    committer: { name: "C", email: "c@example.com" },
  });
});

const CLAUDE = { name: "Claude", email: "noreply@anthropic.com" };

const identityCases: {
  name: string;
  env: Record<string, string>;
  author: { name: string; email: string };
  committer: { name: string; email: string };
}[] = [
  {
    name: "no identity variables at all",
    env: {},
    author: CLAUDE,
    committer: CLAUDE,
  },
  {
    name: "an author name without an email",
    env: { GIT_AUTHOR_NAME: "Dev Person" },
    author: CLAUDE,
    committer: CLAUDE,
  },
  {
    name: "an author email without a name",
    env: { GIT_AUTHOR_EMAIL: "dev@example.com" },
    author: CLAUDE,
    committer: CLAUDE,
  },
  {
    name: "a committer without any author",
    env: { GIT_COMMITTER_NAME: "C", GIT_COMMITTER_EMAIL: "c@example.com" },
    author: CLAUDE,
    committer: CLAUDE,
  },
  {
    name: "an author and only a committer name",
    env: {
      GIT_AUTHOR_NAME: "A",
      GIT_AUTHOR_EMAIL: "a@example.com",
      GIT_COMMITTER_NAME: "C",
    },
    author: { name: "A", email: "a@example.com" },
    committer: { name: "C", email: "a@example.com" },
  },
  {
    name: "an author and only a committer email",
    env: {
      GIT_AUTHOR_NAME: "A",
      GIT_AUTHOR_EMAIL: "a@example.com",
      GIT_COMMITTER_EMAIL: "c@example.com",
    },
    author: { name: "A", email: "a@example.com" },
    committer: { name: "A", email: "c@example.com" },
  },
];

test.each(identityCases)(
  "identity: $name",
  async ({ env, author, committer }) => {
    const gh = fakeGitHub();
    writeFileSync(join(work, "a.txt"), "first\n");
    commit("Add a");

    const { status } = await publishMainWith(["--title", "T"], env);

    expect(status).toBe(0);
    expect(gh.commits[0]).toMatchObject({
      author: { ...author, date: "2026-10-30T10:00:00Z" },
      committer: { ...committer, date: "2026-10-30T10:00:00Z" },
    });
  },
);

// the base as GitHub holds it, with workflow files already on it
const baseWithWorkflows = () => {
  mkdirSync(join(work, ".github/workflows"), { recursive: true });
  writeFileSync(join(work, ".github/workflows/ci.yml"), "name: ci\non: push\n");
  writeFileSync(join(work, ".github/workflows/old.yml"), "name: old\n");
  baseSha = commit("Base with CI");
  git(work, "update-ref", "refs/remotes/origin/main", baseSha);
};

const treePaths = (gh: ReturnType<typeof fakeGitHub>) =>
  gh.trees.flatMap((t) => (t.tree as { path: string }[]).map((e) => e.path));

const expectNothingSent = (gh: ReturnType<typeof fakeGitHub>) => {
  expect(gh.blobs).toEqual([]);
  expect(gh.trees).toEqual([]);
  expect(gh.commits).toEqual([]);
  expect(gh.refWrites).toEqual([]);
  expect(gh.pullCreates).toEqual([]);
  expect(gh.pullUpdates).toEqual([]);
};

const WORKFLOWS = ".github/workflows";

/** The paths a publish's tree requests send, and those they delete. */
const sentPaths = (gh: ReturnType<typeof fakeGitHub>) =>
  gh.trees
    .flatMap((t) => t.tree as { path: string; sha: string | null }[])
    .filter((e) => e.sha !== null)
    .map((e) => e.path)
    .sort();

const deletedPaths = (gh: ReturnType<typeof fakeGitHub>) =>
  gh.trees
    .flatMap((t) => t.tree as { path: string; sha: string | null }[])
    .filter((e) => e.sha === null)
    .map((e) => e.path)
    .sort();

const WORKFLOW_CHANGES = [
  {
    name: "an added workflow",
    change: () =>
      writeFileSync(join(work, WORKFLOWS, "new.yml"), "name: new\n"),
    sent: [`${WORKFLOWS}/new.yml`],
    deleted: [],
  },
  {
    name: "an edited workflow",
    change: () =>
      writeFileSync(join(work, WORKFLOWS, "ci.yml"), "name: edited\n"),
    sent: [`${WORKFLOWS}/ci.yml`],
    deleted: [],
  },
  {
    name: "a deleted workflow",
    change: () => rmSync(join(work, WORKFLOWS, "old.yml")),
    sent: [],
    deleted: [`${WORKFLOWS}/old.yml`],
  },
  {
    name: "a renamed workflow",
    change: () =>
      git(work, "mv", `${WORKFLOWS}/old.yml`, `${WORKFLOWS}/renamed.yml`),
    sent: [`${WORKFLOWS}/renamed.yml`],
    deleted: [`${WORKFLOWS}/old.yml`],
  },
];

test.each(WORKFLOW_CHANGES)(
  "$name is published with the branch's other files",
  async ({ change, sent, deleted }) => {
    baseWithWorkflows();
    const gh = fakeGitHub();
    writeFileSync(join(work, "a.txt"), "first\n");
    change();
    const tip = commit("Add a and change workflows");

    await run();

    expect(sentPaths(gh)).toEqual(["a.txt", ...sent].sort());
    expect(deletedPaths(gh)).toEqual(deleted);
    // the local branch is as it was
    expect(git(work, "rev-parse", "HEAD")).toBe(tip);
    expect(git(work, "status", "--porcelain")).toBe("");
  },
);

test.each(WORKFLOW_CHANGES)(
  "a branch whose only change is $name is published",
  async ({ change, sent, deleted }) => {
    baseWithWorkflows();
    const gh = fakeGitHub();
    change();
    commit("Change workflows");

    const result = await run();

    expect(sentPaths(gh)).toEqual(sent);
    expect(deletedPaths(gh)).toEqual(deleted);
    expect(gh.commits).toHaveLength(1);
    expect(gh.refWrites).toEqual([
      {
        method: "POST",
        body: { ref: "refs/heads/claude/agt_1", sha: gh.landed[0] },
      },
    ]);
    expect(result.created).toBe(true);
  },
);

test("every commit of a branch is sent with the workflows it has, in the order made", async () => {
  baseWithWorkflows();
  const gh = fakeGitHub();
  writeFileSync(join(work, "a.txt"), "first\n");
  writeFileSync(join(work, WORKFLOWS, "new.yml"), "name: new\n");
  commit("Add a and a workflow");
  rmSync(join(work, WORKFLOWS, "new.yml"));
  writeFileSync(join(work, "b.txt"), "second\n");
  commit("Add b, drop the workflow");

  await run();

  expect(gh.commits.map((c) => c.message)).toEqual([
    "Add a and a workflow\n",
    "Add b, drop the workflow\n",
  ]);
  expect(
    gh.trees.map((t) => (t.tree as { path: string }[]).map((e) => e.path)),
  ).toEqual([
    [`${WORKFLOWS}/new.yml`, "a.txt"],
    [`${WORKFLOWS}/new.yml`, "b.txt"],
  ]);
});

test("publishing from a subdirectory sends workflows as from the root", async () => {
  baseWithWorkflows();
  const gh = fakeGitHub();
  mkdirSync(join(work, "sub"));
  writeFileSync(join(work, "sub/a.txt"), "first\n");
  writeFileSync(join(work, WORKFLOWS, "ci.yml"), "name: changed\n");
  commit("Add a, change CI");

  await run({ cwd: join(work, "sub") });

  expect(sentPaths(gh)).toEqual([`${WORKFLOWS}/ci.yml`, "sub/a.txt"]);
});

test("a re-publish to a branch GitHub already holds with the workflow changes sends nothing", async () => {
  baseWithWorkflows();
  writeFileSync(join(work, "a.txt"), "first\n");
  writeFileSync(join(work, WORKFLOWS, "ci.yml"), "name: changed\n");
  commit("Add a, change CI");
  const gh = fakeGitHub({
    ref: "gh_head",
    commitTrees: { gh_head: git(work, "rev-parse", "HEAD^{tree}") },
    pulls: [OPEN_PR],
  });

  const result = await run({ title: undefined });

  expectNothingSent(gh);
  expect(result).toMatchObject({
    sha: "gh_head",
    created: false,
    updated: false,
    pullRequest: { number: 3, url: "https://github.com/acme/widgets/pull/3" },
  });
});

test("the tree sent sits on the base's own tree and carries the workflow change", async () => {
  baseWithWorkflows();
  const gh = fakeGitHub();
  writeFileSync(join(work, "a.txt"), "first\n");
  writeFileSync(join(work, WORKFLOWS, "ci.yml"), "name: changed\n");
  commit("Add a, change CI");

  await run();

  expect(gh.trees).toEqual([
    {
      base_tree: git(work, "rev-parse", `${baseSha}^{tree}`),
      tree: [
        {
          path: `${WORKFLOWS}/ci.yml`,
          mode: "100644",
          type: "blob",
          sha: "blob1",
        },
        { path: "a.txt", mode: "100644", type: "blob", sha: "blob2" },
      ],
    },
  ]);
});

test("on a base with no .github/workflows, a workflow the branch adds is sent", async () => {
  const gh = fakeGitHub();
  mkdirSync(join(work, WORKFLOWS), { recursive: true });
  writeFileSync(join(work, WORKFLOWS, "ci.yml"), "name: ci\n");
  writeFileSync(join(work, "a.txt"), "first\n");
  commit("Add a and CI");

  await run();

  expect(sentPaths(gh)).toEqual([`${WORKFLOWS}/ci.yml`, "a.txt"]);
  expect(gh.trees[0]?.base_tree).toBe(
    git(work, "rev-parse", `${baseSha}^{tree}`),
  );
});

test("a file moved into .github/workflows is deleted where it was and sent as an addition", async () => {
  writeFileSync(join(work, "deploy.yml"), "name: deploy\n");
  baseWithWorkflows();
  const gh = fakeGitHub();
  git(work, "mv", "deploy.yml", `${WORKFLOWS}/deploy.yml`);
  commit("Move deploy into workflows");

  await run();

  expect(deletedPaths(gh)).toEqual(["deploy.yml"]);
  expect(sentPaths(gh)).toEqual([`${WORKFLOWS}/deploy.yml`]);
});

test("a file moved out of .github/workflows is sent where it landed and deleted where it was", async () => {
  baseWithWorkflows();
  const gh = fakeGitHub();
  git(work, "mv", `${WORKFLOWS}/old.yml`, "old.yml");
  commit("Move old out of workflows");

  await run();

  expect(gh.blobs).toEqual([
    { content: b64("name: old\n"), encoding: "base64" },
  ]);
  expect(sentPaths(gh)).toEqual(["old.yml"]);
  expect(deletedPaths(gh)).toEqual([`${WORKFLOWS}/old.yml`]);
});

/** What someone pushes to the branch from outside the sandbox: `files` on top of the base. */
const pmPush = (files: Record<string, string>) => {
  const pm = join(root, "pm");
  execFileSync("git", ["clone", "-q", work, pm]);
  git(pm, "checkout", "-q", baseSha);
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(pm, path)), { recursive: true });
    writeFileSync(join(pm, path), content);
  }
  git(pm, "add", "--all");
  git(
    pm,
    "-c",
    "user.name=PM",
    "-c",
    "user.email=pm@example.com",
    "commit",
    "-qm",
    "Push from outside",
  );
  return { dir: pm, tree: git(pm, "rev-parse", "HEAD^{tree}") };
};

test("continuing a branch whose GitHub commits already change workflows sends the new work on GitHub's tree", async () => {
  baseWithWorkflows();
  git(work, "config", "branch.claude/agt_1.sky-remote-branch", "feature/x");
  writeFileSync(join(work, "theirs.txt"), "theirs\n");
  writeFileSync(join(work, WORKFLOWS, "ci.yml"), "name: theirs\n");
  const theirs = commit("Their change, with CI");
  writeFileSync(join(work, "mine.txt"), "mine\n");
  commit("Agent change");
  const gh = fakeGitHub({
    ref: theirs,
    branch: "feature/x",
    pulls: [{ ...OPEN_PR, head: "feature/x" }],
    allowPullUpdates: true,
  });

  await run();

  expect(treePaths(gh)).toEqual(["mine.txt"]);
  expect(gh.trees[0]).toMatchObject({
    base_tree: git(work, "rev-parse", `${theirs}^{tree}`),
  });
  expect(gh.commits.map((c) => c.parents)).toEqual([[theirs]]);
  expect(gh.refWrites).toEqual([
    { method: "PATCH", body: { sha: gh.landed[0], force: false } },
  ]);
});

test("a rewrite over a head that carries workflow changes the amended history lacks is force-updated", async () => {
  baseWithWorkflows();
  writeFileSync(join(work, "a.txt"), "first\n");
  const old = commit("Add a");
  // GitHub holds the head this branch had before an amend, plus a workflow someone pushed, on a
  // history that doesn't pass through the base
  const pm = pmPush({
    "a.txt": "first\n",
    [`${WORKFLOWS}/new.yml`]: "name: new\n",
  });
  amend("Add a, amended");
  const gh = fakeGitHub({
    ref: old,
    commitTrees: { [old]: pm.tree, elsewhere: pm.tree },
    commitParents: { [old]: ["elsewhere"], elsewhere: [] },
  });

  await run();

  expect(gh.commits.map((c) => c.parents)).toEqual([[baseSha]]);
  expect(sentPaths(gh)).toEqual(["a.txt"]);
  expect(gh.refWrites).toEqual([
    { method: "PATCH", body: { sha: gh.landed[0], force: true } },
  ]);
});

test("a head this branch held before an amend, with workflow changes the amended history lacks, is force-updated", async () => {
  baseWithWorkflows();
  writeFileSync(join(work, "a.txt"), "first\n");
  const old = commit("Add a");
  // GitHub holds that head with a workflow added, on the base; the amend then changes a.txt, so no
  // current commit matches it and only the reflog still knows it
  const pm = pmPush({
    "a.txt": "first\n",
    [`${WORKFLOWS}/new.yml`]: "name: new\n",
  });
  writeFileSync(join(work, "a.txt"), "first, amended\n");
  git(work, "add", "--all");
  amend("Add a, amended");
  const gh = fakeGitHub({
    ref: old,
    commitTrees: { [old]: pm.tree },
  });

  await run();

  expect(sentPaths(gh)).toEqual(["a.txt"]);
  expect(gh.refWrites).toEqual([
    { method: "PATCH", body: { sha: gh.landed[0], force: true } },
  ]);
});

/** The fields GitHub's commit API gives for a commit here: dates in UTC, the message less its final newline. */
const apiCommit = (sha: string) => {
  const person = (who: "a" | "c") => {
    const [name = "", email = "", at = "0"] = git(
      work,
      "show",
      "-s",
      `--format=%${who}n%x00%${who}e%x00%${who}d`,
      "--date=unix",
      sha,
    ).split("\0");
    return {
      name,
      email,
      date: new Date(Number(at) * 1000).toISOString().replace(".000Z", "Z"),
    };
  };
  return {
    sha,
    tree: { sha: git(work, "rev-parse", `${sha}^{tree}`) },
    parents: git(work, "rev-list", "--parents", "-n1", sha)
      .split(" ")
      .slice(1)
      .map((p) => ({ sha: p })),
    author: person("a"),
    committer: person("c"),
    message: git(work, "show", "-s", "--format=%B", sha).replace(/\n+$/, ""),
    verification: { verified: false, signature: null, payload: null },
  };
};

/** A commit on top of the base with `files` written, made here off the branch, which stays checked out. */
const nextBase = (files: Record<string, string>) => {
  git(work, "checkout", "-q", "--detach", baseSha);
  for (const [path, content] of Object.entries(files)) {
    writeFileSync(join(work, path), content);
  }
  const next = commit("Base moves");
  git(work, "checkout", "-q", "claude/agt_1");
  return next;
};

/**
 * The base moves on GitHub to `sha`, served with its tree as the commit and trees APIs give them, so
 * publish rebases onto it. After `fakeGitHub`, whose routes would otherwise answer first.
 */
const baseMovesTo = (sha: string) => {
  baseSha = sha;
  const tree = git(work, "rev-parse", `${sha}^{tree}`);
  server.use(
    http.get(`${REPO}/git/commits/${sha}`, () =>
      HttpResponse.json(apiCommit(sha)),
    ),
    http.get(`${REPO}/git/trees/${tree}`, () => {
      const listing = git(work, "ls-tree", "-r", "-z", tree)
        .split("\0")
        .filter(Boolean)
        .map((line) => {
          const [meta = "", path = ""] = line.split("\t");
          const [mode, type, entrySha] = meta.split(" ");
          return { path, mode, type, sha: entrySha };
        });
      return HttpResponse.json({ sha: tree, tree: listing, truncated: false });
    }),
  );
};

test("the base changes a workflow between two publishes of a branch that changes none: the rewrite force-updates onto the new base's workflows", async () => {
  baseWithWorkflows();
  const oldBase = baseSha;
  fakeGitHub();
  writeFileSync(join(work, "a.txt"), "first\n");
  const first = commit("Add a");
  await run();
  const newBase = nextBase({ [`${WORKFLOWS}/ci.yml`]: "name: ci v2\n" });
  const gh = fakeGitHub({
    ref: "commit1",
    commitTrees: {
      commit1: git(work, "rev-parse", `${first}^{tree}`),
      // the walk from GitHub's head stops at the old base
      [oldBase]: git(work, "rev-parse", `${oldBase}^{tree}`),
    },
    commitParents: { commit1: [oldBase], [oldBase]: [] },
    pulls: [OPEN_PR],
    allowPullUpdates: true,
  });
  baseMovesTo(newBase);

  await run();

  // on the new base's own tree, with only the branch's own file sent
  expect(gh.trees).toEqual([
    {
      base_tree: git(work, "rev-parse", `${newBase}^{tree}`),
      tree: [{ path: "a.txt", mode: "100644", type: "blob", sha: "blob1" }],
    },
  ]);
  expect(gh.commits.map((c) => c.parents)).toEqual([[newBase]]);
  expect(gh.refWrites).toEqual([
    { method: "PATCH", body: { sha: gh.landed[0], force: true } },
  ]);
});

test("a branch with a workflow change, re-published after the base moves, force-updates its rewritten history and sends the change", async () => {
  baseWithWorkflows();
  const oldBase = baseSha;
  fakeGitHub();
  writeFileSync(join(work, "a.txt"), "first\n");
  writeFileSync(join(work, WORKFLOWS, "ci.yml"), "name: changed\n");
  const first = commit("Add a, change CI");
  await run();
  const newBase = nextBase({ README: "hi again\n" });
  const gh = fakeGitHub({
    ref: "commit1",
    commitTrees: { commit1: git(work, "rev-parse", `${first}^{tree}`) },
    commitParents: { commit1: [oldBase] },
    pulls: [OPEN_PR],
    allowPullUpdates: true,
  });
  baseMovesTo(newBase);

  await run();

  expect(gh.refWrites).toEqual([
    { method: "PATCH", body: { sha: gh.landed[0], force: true } },
  ]);
  expect(gh.trees[0]).toMatchObject({
    base_tree: git(work, "rev-parse", `${newBase}^{tree}`),
  });
  expect(sentPaths(gh)).toEqual([`${WORKFLOWS}/ci.yml`, "a.txt"]);
  expect(gh.commits.map((c) => c.parents)).toEqual([[newBase]]);
});

test("a GitHub head on the base with this branch's tree plus a workflow file it lacks is someone else's, not resumed from", async () => {
  baseWithWorkflows();
  writeFileSync(join(work, "a.txt"), "first\n");
  commit("Add a");
  // base + a.txt + new.yml: it equals the branch's tree only once workflow files are left out of
  // both, and it is in no reflog here
  const theirs = pmPush({
    "a.txt": "first\n",
    [`${WORKFLOWS}/new.yml`]: "name: new\n",
  });
  const gh = fakeGitHub({
    ref: "their_head",
    commitTrees: { their_head: theirs.tree },
  });

  await expect(run()).rejects.toThrow(
    "claude/agt_1 on GitHub isn't an ancestor of this branch and holds a commit this branch never had, as when someone pushed there; it can't be fast-forwarded and isn't overwritten, so nothing was sent",
  );
  expectNothingSent(gh);
});

test("a GitHub head that is someone else's, neither this branch's history nor the base's, is refused before anything is sent", async () => {
  baseWithWorkflows();
  writeFileSync(join(work, "a.txt"), "first\n");
  writeFileSync(join(work, WORKFLOWS, "ci.yml"), "name: changed\n");
  commit("Add a, change CI");
  // a branch of the same name someone else pushed, with a tree this branch never had
  const theirs = pmPush({ "theirs.txt": "theirs\n" });
  const gh = fakeGitHub({
    ref: "their_head",
    commitTrees: { their_head: theirs.tree },
  });

  await expect(run()).rejects.toThrow(
    "claude/agt_1 on GitHub isn't an ancestor of this branch and holds a commit this branch never had, as when someone pushed there; it can't be fast-forwarded and isn't overwritten, so nothing was sent",
  );
  expectNothingSent(gh);
});

/** Merges `shas` into the branch, as `commit` makes commits. */
const merge = (...shas: string[]) => {
  execFileSync(
    "git",
    [
      "-c",
      "user.name=Claude",
      "-c",
      "user.email=noreply@anthropic.com",
      "merge",
      "-q",
      "--no-edit",
      ...shas,
    ],
    {
      cwd: work,
      env: {
        ...withoutHostIdentity(),
        GIT_AUTHOR_DATE: "2026-10-30T14:00:00+00:00",
        GIT_COMMITTER_DATE: "2026-10-30T14:00:00+00:00",
      },
    },
  );
  return git(work, "rev-parse", "HEAD");
};

/** The base moves to a new commit, here as fetched (`origin/main`) and on GitHub. */
const baseMoves = (files: Record<string, string>) => {
  const next = nextBase(files);
  git(work, "update-ref", "refs/remotes/origin/main", next);
  baseMovesTo(next);
  return next;
};

test("a merge of the base GitHub holds is sent with the base tip as its second parent, so the base is an ancestor of the published head", async () => {
  writeFileSync(join(work, "a.txt"), "first\n");
  const first = commit("Add a");
  const gh = fakeGitHub({ ref: first });
  const base = baseMoves({ "b.txt": "from main\n" });
  merge(base);

  const result = await run();

  expect(gh.commits.map((c) => c.parents)).toEqual([[first, base]]);
  expect(gh.refWrites).toEqual([
    { method: "PATCH", body: { sha: gh.landed[0], force: false } },
  ]);
  expect(result.sha).toBe(gh.landed[0]);
});

test("an octopus merge of commits GitHub holds keeps every parent, in order", async () => {
  writeFileSync(join(work, "a.txt"), "first\n");
  commit("Add a");
  const gh = fakeGitHub();
  // another branch's head on GitHub
  const other = nextBase({ "x.txt": "from another branch\n" });
  const lookedUp: string[] = [];
  server.use(
    http.get(`${REPO}/git/commits/${other}`, () => {
      lookedUp.push(other);
      return HttpResponse.json(apiCommit(other));
    }),
  );
  const base = baseMoves({ "b.txt": "from main\n" });
  merge(base, other);

  await run();

  // the parent is looked up on GitHub by its own sha, not assumed held
  expect(lookedUp).toEqual([other]);
  expect(gh.commits.map((c) => c.parents)).toEqual([
    [base],
    [gh.landed[0], base, other],
  ]);
  expect(gh.refWrites).toEqual([
    {
      method: "POST",
      body: { ref: "refs/heads/claude/agt_1", sha: gh.landed[1] },
    },
  ]);
});

test("a merge of a branch only this clone has is refused, naming the merge, before anything is sent", async () => {
  // a branch made here and never pushed
  const side = nextBase({ "s.txt": "local only\n" });
  writeFileSync(join(work, "a.txt"), "first\n");
  commit("Add a");
  const gh = fakeGitHub();
  const merged = merge(side);

  const error = await run().catch((e: unknown) => e);

  expect(String(error)).toContain(
    `commit ${merged} on claude/agt_1 merges ${side}, which GitHub doesn't have`,
  );
  expect(String(error)).toMatch(
    /merge only branches GitHub has, or replace the merge with its commits: `git rebase [0-9a-f]{40}`/,
  );
  expectNothingSent(gh);
});

test("a GitHub error other than not-found on a merge's parent lookup is raised as it is, not read as the parent missing", async () => {
  writeFileSync(join(work, "a.txt"), "first\n");
  commit("Add a");
  const gh = fakeGitHub();
  const other = nextBase({ "x.txt": "from another branch\n" });
  server.use(
    http.get(`${REPO}/git/commits/${other}`, () =>
      HttpResponse.json({ message: "Server Error" }, { status: 501 }),
    ),
  );
  merge(other);

  const error = await run().catch((e: unknown) => e);

  expect(String(error)).toContain(
    `GET /repos/acme/widgets/git/commits/${other} returned 501: Server Error`,
  );
  expect(String(error)).not.toContain("doesn't have");
  expectNothingSent(gh);
});

test("an octopus merge with one parent GitHub holds and one it doesn't is refused, naming the missing one, before anything is sent", async () => {
  writeFileSync(join(work, "a.txt"), "first\n");
  commit("Add a");
  const gh = fakeGitHub();
  const held = nextBase({ "x.txt": "on GitHub\n" });
  const missing = nextBase({ "y.txt": "only here\n" });
  server.use(
    http.get(`${REPO}/git/commits/${held}`, () =>
      HttpResponse.json(apiCommit(held)),
    ),
  );
  const merged = merge(held, missing);

  const error = await run().catch((e: unknown) => e);

  expect(String(error)).toContain(
    `commit ${merged} on claude/agt_1 merges ${missing}, which GitHub doesn't have`,
  );
  expect(String(error)).not.toContain(`merges ${held}`);
  expectNothingSent(gh);
});

test("history without a merge sends one parent per commit and looks up no commit on GitHub", async () => {
  writeFileSync(join(work, "a.txt"), "first\n");
  commit("Add a");
  writeFileSync(join(work, "b.txt"), "second\n");
  commit("Add b");
  const gh = fakeGitHub();

  await run();

  expect(gh.commits.map((c) => c.parents)).toEqual([[baseSha], [gh.landed[0]]]);
  expect(gh.gets.filter((path) => path.includes("/git/commits/"))).toEqual([]);
});

test("a merge of the base after a workflow change keeps both parents and sends the change", async () => {
  baseWithWorkflows();
  const gh = fakeGitHub();
  writeFileSync(join(work, "a.txt"), "first\n");
  writeFileSync(join(work, WORKFLOWS, "ci.yml"), "name: changed\n");
  commit("Add a, change CI");
  const base = baseMoves({ "b.txt": "from main\n" });
  merge(base);

  await run();

  expect(gh.commits.map((c) => c.parents)).toEqual([
    [base],
    [gh.landed[0], base],
  ]);
  expect(sentPaths(gh)).toContain(`${WORKFLOWS}/ci.yml`);
});

test("a merge bringing in the base's workflow changes is published, with those changes in the merge's tree", async () => {
  baseWithWorkflows();
  const gh = fakeGitHub();
  writeFileSync(join(work, "a.txt"), "first\n");
  commit("Add a");
  const base = baseMoves({ [`${WORKFLOWS}/ci.yml`]: "name: ci v2\n" });
  merge(base);

  await run();

  expect(gh.commits.map((c) => c.parents)).toEqual([
    [base],
    [gh.landed[0], base],
  ]);
  // the merge's tree brings ci.yml to the base's version
  expect(gh.trees[1]?.tree).toEqual([
    { path: `${WORKFLOWS}/ci.yml`, mode: "100644", type: "blob", sha: "blob3" },
  ]);
  expect(gh.refWrites).toHaveLength(1);
});

test("a branch already on GitHub that merges a base which since changed a workflow is sent with both parents", async () => {
  baseWithWorkflows();
  writeFileSync(join(work, "a.txt"), "first\n");
  const first = commit("Add a");
  const gh = fakeGitHub({ ref: first });
  const base = baseMoves({ [`${WORKFLOWS}/ci.yml`]: "name: ci v2\n" });
  merge(base);

  await run();

  expect(gh.commits.map((c) => c.parents)).toEqual([[first, base]]);
  expect(sentPaths(gh)).toEqual([`${WORKFLOWS}/ci.yml`]);
  expect(gh.refWrites).toEqual([
    { method: "PATCH", body: { sha: gh.landed[0], force: false } },
  ]);
});

test("a branch already on GitHub that merges a base whose workflows haven't changed is sent with both parents", async () => {
  baseWithWorkflows();
  writeFileSync(join(work, "a.txt"), "first\n");
  const first = commit("Add a");
  const gh = fakeGitHub({ ref: first });
  const base = baseMoves({ "b.txt": "from main\n" });
  merge(base);

  await run();

  expect(gh.commits.map((c) => c.parents)).toEqual([[first, base]]);
  expect(treePaths(gh)).toEqual(["b.txt"]);
  expect(gh.refWrites).toEqual([
    { method: "PATCH", body: { sha: gh.landed[0], force: false } },
  ]);
});

test("a branch published before, whose head GitHub holds under another sha, merges the moved base and is sent on top of that head, not rewritten", async () => {
  const oldBase = baseSha;
  writeFileSync(join(work, "a.txt"), "first\n");
  const first = commit("Add a");
  // what the earlier publish made of `first`, on the base as it was then
  const gh = fakeGitHub({
    ref: "gh_first",
    commitTrees: { gh_first: git(work, "rev-parse", `${first}^{tree}`) },
    commitParents: { gh_first: [oldBase] },
  });
  const base = baseMoves({ "b.txt": "from main\n" });
  merge(base);

  await run();

  expect(gh.commits.map((c) => c.parents)).toEqual([["gh_first", base]]);
  expect(gh.refWrites).toEqual([
    { method: "PATCH", body: { sha: gh.landed[0], force: false } },
  ]);
});

test("a continued branch whose head GitHub holds under another sha merges the moved base and is sent on top of that head, not refused", async () => {
  const oldBase = baseSha;
  git(work, "config", "branch.claude/agt_1.sky-remote-branch", "feature/x");
  writeFileSync(join(work, "a.txt"), "first\n");
  const first = commit("Add a");
  const gh = fakeGitHub({
    ref: "gh_first",
    branch: "feature/x",
    pulls: [{ ...OPEN_PR, head: "feature/x" }],
    allowPullUpdates: true,
    commitTrees: { gh_first: git(work, "rev-parse", `${first}^{tree}`) },
    commitParents: { gh_first: [oldBase] },
  });
  const base = baseMoves({ "b.txt": "from main\n" });
  merge(base);

  await run();

  expect(gh.commits.map((c) => c.parents)).toEqual([["gh_first", base]]);
  expect(gh.refWrites).toEqual([
    { method: "PATCH", body: { sha: gh.landed[0], force: false } },
  ]);
});

test("a continued branch with its own workflow changes merges an unchanged base and is sent with both parents", async () => {
  baseWithWorkflows();
  git(work, "config", "branch.claude/agt_1.sky-remote-branch", "feature/x");
  writeFileSync(join(work, "theirs.txt"), "theirs\n");
  writeFileSync(join(work, WORKFLOWS, "ci.yml"), "name: theirs\n");
  const theirs = commit("Their change, with CI");
  const gh = fakeGitHub({
    ref: theirs,
    branch: "feature/x",
    pulls: [{ ...OPEN_PR, head: "feature/x" }],
    allowPullUpdates: true,
  });
  // the base's workflows are still the ones their branch changed
  const base = baseMoves({ "b.txt": "from main\n" });
  merge(base);

  await run();

  expect(gh.commits.map((c) => c.parents)).toEqual([[theirs, base]]);
  expect(treePaths(gh)).toEqual(["b.txt"]);
  expect(gh.refWrites).toEqual([
    { method: "PATCH", body: { sha: gh.landed[0], force: false } },
  ]);
});

const REF_PATCH = `${REPO}/git/refs/heads/claude/agt_1`;

const answer = (
  method: "post" | "patch",
  url: string,
  status: number,
  message: string,
  headers: Record<string, string> = {},
) =>
  server.use(
    http[method](url, () =>
      HttpResponse.json({ message }, { status, headers }),
    ),
  );

const EDIT_CI = () =>
  writeFileSync(join(work, WORKFLOWS, "ci.yml"), "name: ci v2\n");

/** A branch with a workflow change as `change` makes it, which GitHub doesn't hold yet. */
const newWorkflowBranch = (change = EDIT_CI) => {
  baseWithWorkflows();
  const gh = fakeGitHub();
  writeFileSync(join(work, "a.txt"), "first\n");
  change();
  commit("Add a and change workflows");
  return gh;
};

/** A branch published once, then given a commit that changes workflows, so its ref update is a fast-forward. */
const fastForwardWithWorkflows = async (change = EDIT_CI) => {
  baseWithWorkflows();
  fakeGitHub();
  writeFileSync(join(work, "a.txt"), "first\n");
  const first = commit("Add a");
  await run();
  change();
  commit("Change workflows");
  return fakeGitHub({
    ref: "gh_first",
    commitTrees: { gh_first: git(work, "rev-parse", `${first}^{tree}`) },
    pulls: [OPEN_PR],
    allowPullUpdates: true,
  });
};

/** A branch published once, then amended to change workflows, so its ref update is forced. */
const rewriteWithWorkflows = async (change = EDIT_CI) => {
  baseWithWorkflows();
  fakeGitHub();
  writeFileSync(join(work, "a.txt"), "first\n");
  const first = commit("Add a");
  await run();
  change();
  git(work, "add", "--all");
  amend("Add a, amended");
  return fakeGitHub({
    ref: "commit1",
    commitTrees: { commit1: git(work, "rev-parse", `${first}^{tree}`) },
    pulls: [OPEN_PR],
    allowPullUpdates: true,
  });
};

const blocked = (gatewayError: string, files = `${WORKFLOWS}/ci.yml`) =>
  `workflow_files_blocked: GitHub refused to update claude/agt_1 to commits that change ${files}, and that update needs the \`workflow\` scope, which Sky's GitHub connector may lack; give the connector the \`workflow\` scope, then publish again (${gatewayError})`;

const REFUSALS = [
  { status: 404, message: "Not Found" },
  { status: 403, message: "Resource not accessible by integration" },
];

test.each(REFUSALS)(
  "a $status on creating a ref for a branch that changes workflows names the files and keeps GitHub's error",
  async ({ status, message }) => {
    const gh = newWorkflowBranch();
    answer("post", `${REPO}/git/refs`, status, message);

    const error = await run().catch((e: unknown) => e);

    expect(error).toBeInstanceOf(PublishError);
    expect((error as Error).message).toBe(
      blocked(
        `GitHub gateway: POST /repos/acme/widgets/git/refs returned ${status}: ${message}`,
      ),
    );
    // the object writes went through; only the ref was refused
    expect(gh.commits).toHaveLength(1);
  },
);

test.each(REFUSALS)(
  "a $status on a fast-forward that changes workflows names the files, past the fast-forward's own 422 handling",
  async ({ status, message }) => {
    await fastForwardWithWorkflows();
    answer("patch", REF_PATCH, status, message);

    const error = await run().catch((e: unknown) => e);

    expect(error).toBeInstanceOf(PublishError);
    expect((error as Error).message).toBe(
      blocked(
        `GitHub gateway: PATCH /repos/acme/widgets/git/refs/heads/claude/agt_1 returned ${status}: ${message}`,
      ),
    );
  },
);

test.each(REFUSALS)(
  "a $status on the forced ref update of a rewrite that changes workflows names the files and keeps GitHub's error",
  async ({ status, message }) => {
    await rewriteWithWorkflows();
    answer("patch", REF_PATCH, status, message);

    const error = await run().catch((e: unknown) => e);

    expect(error).toBeInstanceOf(PublishError);
    expect((error as Error).message).toBe(
      blocked(
        `GitHub gateway: PATCH /repos/acme/widgets/git/refs/heads/claude/agt_1 returned ${status}: ${message}`,
      ),
    );
  },
);

test("the files named are every workflow path the sent commits change: an edit, an add, and both ends of a rename", async () => {
  newWorkflowBranch(() => {
    EDIT_CI();
    writeFileSync(join(work, WORKFLOWS, "new.yml"), "name: new\n");
    git(work, "mv", `${WORKFLOWS}/old.yml`, `${WORKFLOWS}/renamed.yml`);
  });
  answer("post", `${REPO}/git/refs`, 404, "Not Found");

  const error = await run().catch((e: unknown) => e);

  expect((error as Error).message).toBe(
    blocked(
      "GitHub gateway: POST /repos/acme/widgets/git/refs returned 404: Not Found",
      `${WORKFLOWS}/ci.yml, ${WORKFLOWS}/new.yml, ${WORKFLOWS}/old.yml, ${WORKFLOWS}/renamed.yml`,
    ),
  );
});

test.each(REFUSALS)(
  "a $status on creating a ref for a branch that adds the first workflow file to a base with none names it",
  async ({ status, message }) => {
    const gh = fakeGitHub();
    mkdirSync(join(work, WORKFLOWS), { recursive: true });
    writeFileSync(join(work, WORKFLOWS, "ci.yml"), "name: ci\n");
    commit("Add CI");
    answer("post", `${REPO}/git/refs`, status, message);

    const error = await run().catch((e: unknown) => e);

    expect(error).toBeInstanceOf(PublishError);
    expect((error as Error).message).toBe(
      blocked(
        `GitHub gateway: POST /repos/acme/widgets/git/refs returned ${status}: ${message}`,
      ),
    );
    expect(gh.commits).toHaveLength(1);
  },
);

const EDIT_B = () => writeFileSync(join(work, "b.txt"), "second\n");

// the same three ref writes as above, for branches whose commits change no workflow
const REF_WRITES = [
  {
    site: "ref create",
    setup: async () => {
      baseWithWorkflows();
      fakeGitHub();
      writeFileSync(join(work, "a.txt"), "first\n");
      commit("Add a");
    },
    method: "post" as const,
    url: `${REPO}/git/refs`,
    where: "POST /repos/acme/widgets/git/refs",
  },
  {
    site: "fast-forward",
    setup: async () => {
      await fastForwardWithWorkflows(EDIT_B);
    },
    method: "patch" as const,
    url: REF_PATCH,
    where: "PATCH /repos/acme/widgets/git/refs/heads/claude/agt_1",
  },
  {
    site: "forced update",
    setup: async () => {
      await rewriteWithWorkflows(EDIT_B);
    },
    method: "patch" as const,
    url: REF_PATCH,
    where: "PATCH /repos/acme/widgets/git/refs/heads/claude/agt_1",
  },
];

test.each(
  REF_WRITES.flatMap((write) =>
    REFUSALS.map((refusal) => ({ ...write, ...refusal })),
  ),
)(
  "a $status on a $site for a branch that changes no workflow stays GitHub's own error",
  async ({ setup, method, url, where, status, message }) => {
    await setup();
    answer(method, url, status, message);

    const error = await run().catch((e: unknown) => e);

    expect(error).toBeInstanceOf(GatewayError);
    expect((error as Error).message).toBe(
      `GitHub gateway: ${where} returned ${status}: ${message}`,
    );
  },
);

const objectWriteSetups = [
  {
    name: "a new branch whose commit changes a workflow",
    setup: async () => {
      newWorkflowBranch();
    },
  },
  {
    name: "a rewrite that changes a workflow",
    setup: async () => {
      await rewriteWithWorkflows();
    },
  },
];

test.each(objectWriteSetups)(
  "a 404 on a blob write stays GitHub's own error, for $name",
  async ({ setup }) => {
    await setup();
    answer("post", `${REPO}/git/blobs`, 404, "Not Found");

    const error = await run().catch((e: unknown) => e);

    expect(error).toBeInstanceOf(GatewayError);
    expect((error as Error).message).toBe(
      "GitHub gateway: POST /repos/acme/widgets/git/blobs returned 404: Not Found",
    );
  },
);

test.each(objectWriteSetups)(
  "a 403 on a commit write stays GitHub's own error, for $name",
  async ({ setup }) => {
    await setup();
    answer(
      "post",
      `${REPO}/git/commits`,
      403,
      "Resource not accessible by integration",
    );

    const error = await run().catch((e: unknown) => e);

    expect(error).toBeInstanceOf(GatewayError);
    expect((error as Error).message).toBe(
      "GitHub gateway: POST /repos/acme/widgets/git/commits returned 403: Resource not accessible by integration",
    );
  },
);

test("the primary rate limit on a ref update that changes workflows is reported as the rate limit", async () => {
  await rewriteWithWorkflows();
  answer("patch", REF_PATCH, 403, "API rate limit exceeded", {
    "x-ratelimit-remaining": "0",
    "x-ratelimit-reset": String(Math.floor(Date.now() / 1000) + 3600),
  });

  const error = await run().catch((e: unknown) => e);

  expect(error).toBeInstanceOf(GatewayError);
  expect((error as GatewayError).rateLimited).toBe(true);
  expect((error as Error).message).not.toMatch(/workflow_files_blocked/);
  expect((error as Error).message).toMatch(/^github_rate_limited: /);
});

test.each<{
  how: string;
  status: number;
  message: string;
  headers: Record<string, string>;
}>([
  {
    how: "a retry-after past what is waited out",
    status: 403,
    message: "Forbidden",
    headers: { "retry-after": "120" },
  },
  {
    // a 429 is a rate limit whatever its headers; the retry-after is past the wait, so none is waited
    how: "a 429 with a retry-after past what is waited out",
    status: 429,
    message: "Too Many Requests",
    headers: { "retry-after": "120" },
  },
])(
  "the secondary rate limit, known by $how, on a ref update that changes workflows stays GitHub's own error",
  async ({ status, message, headers }) => {
    await rewriteWithWorkflows();
    answer("patch", REF_PATCH, status, message, headers);

    const error = await run().catch((e: unknown) => e);

    expect(error).toBeInstanceOf(GatewayError);
    expect((error as GatewayError).rateLimited).toBe(true);
    expect((error as Error).message).toBe(
      `GitHub gateway: PATCH /repos/acme/widgets/git/refs/heads/claude/agt_1 returned ${status}: ${message}`,
    );
  },
);

test("the command prints only the pull request's URL on stdout for a branch that changes workflows", async () => {
  baseWithWorkflows();
  fakeGitHub();
  writeFileSync(join(work, "a.txt"), "first\n");
  writeFileSync(join(work, WORKFLOWS, "ci.yml"), "name: changed\n");
  commit("Add a and change CI");

  const { status, stdout, stderr } = await publishMainWith(
    ["--title", "T"],
    {},
  );

  expect(status).toBe(0);
  expect(stdout).toBe("https://github.com/acme/widgets/pull/7\n");
  expect(stderr).toBe("sky publish: opened pull request #7\n");
});

test("the command prints a refused ref update's workflow_files_blocked on stderr and exits 1", async () => {
  await rewriteWithWorkflows();
  answer("patch", REF_PATCH, 404, "Not Found");

  const { status, stderr } = await publishMainWith(["--title", "T"], {});

  expect(status).toBe(1);
  expect(stderr).toBe(
    `sky publish: ${blocked("GitHub gateway: PATCH /repos/acme/widgets/git/refs/heads/claude/agt_1 returned 404: Not Found")}\n`,
  );
});

/** A run whose retry pauses are recorded, not waited, and whose progress lines are kept. */
const retryRun = (extra: Partial<Parameters<typeof publish>[0]> = {}) => {
  const sleeps: number[] = [];
  const lines: string[] = [];
  const result = run({
    progress: (line) => lines.push(line),
    rateLimit: {
      sleep: async (ms) => {
        sleeps.push(ms);
      },
    },
    ...extra,
  });
  return { result, sleeps, lines };
};

const badGateway = (status = 502) =>
  HttpResponse.json({ message: "Bad Gateway" }, { status });

test.each(
  [500, 502, 503, 504].flatMap((status) =>
    (
      [
        ["POST", "/git/blobs"],
        ["POST", "/git/trees"],
        ["POST", "/git/commits"],
        ["POST", "/git/refs"],
      ] as const
    ).map(([method, path]) => [status, method, path] as const),
  ),
)(
  "a %s on %s %s is retried once and the publish succeeds, the retry in progress",
  async (status, method, path) => {
    const gh = fakeGitHub();
    writeFileSync(join(work, "a.txt"), "first\n");
    commit("Add a");
    server.use(
      http.post(`${REPO}${path}`, () => badGateway(status), { once: true }),
    );

    const { result, sleeps, lines } = retryRun();

    expect((await result).created).toBe(true);
    expect(sleeps).toEqual([1000]);
    expect(lines).toEqual([
      `GitHub gateway: ${method} /repos/acme/widgets${path} answered ${status}; retrying in 1 s (retry 1/3)`,
    ]);
    expect(gh.refWrites).toHaveLength(1);
  },
);

const spriteIdentity404 = () =>
  HttpResponse.json(
    { error: "could not verify sprite identity" },
    { status: 404 },
  );

test.each([
  ["GET", ""],
  ["POST", "/git/blobs"],
] as const)(
  "a sprite-identity 404 on %s %s is retried and the publish succeeds",
  async (method, path) => {
    const gh = fakeGitHub();
    writeFileSync(join(work, "a.txt"), "first\n");
    commit("Add a");
    server.use(
      (method === "GET" ? http.get : http.post)(
        `${REPO}${path}`,
        () => spriteIdentity404(),
        { once: true },
      ),
    );

    const { result, sleeps, lines } = retryRun();

    expect((await result).created).toBe(true);
    expect(sleeps).toEqual([1000]);
    expect(lines).toEqual([
      `GitHub gateway: ${method} /repos/acme/widgets${path} could not verify sprite identity; retrying in 1 s (retry 1/3)`,
    ]);
    expect(gh.refWrites).toHaveLength(1);
  },
);

test("a sprite-identity 404 that persists fails as a gateway error after retries, never as a missing repo", async () => {
  fakeGitHub();
  writeFileSync(join(work, "a.txt"), "first\n");
  commit("Add a");
  server.use(http.get(`${REPO}`, () => spriteIdentity404()));

  const { result, sleeps } = retryRun();

  await expect(result).rejects.toThrow(
    'GitHub gateway: GET /repos/acme/widgets returned 404: {"error":"could not verify sprite identity"} (after 3 retries)',
  );
  expect(sleeps).toEqual([1000, 3000, 9000]);
});

const refused = () =>
  HttpResponse.json({ message: "Bad credentials" }, { status: 401 });

/** Answers the first `refusals` GETs of `path` with a 401, then lets the route `fakeGitHub` made answer. */
const refuseRead = (path: string, refusals: number) => {
  const seen = { calls: 0 };
  server.use(
    http.get(`${REPO}${path}`, () => {
      seen.calls++;
      if (seen.calls <= refusals) return refused();
      return undefined;
    }),
  );
  return seen;
};

const REMEDY =
  "the connection's GitHub grant may be gone, or GITHUB_CONNECTOR may name the wrong connection: re-authorize the connector in the Sprites org if its grant is gone, then point the environment at the right connection with `sky secret set <env> GITHUB_CONNECTOR --connector=<connection id>`";

test.each([
  ["the repo probe", "", "GET /repos/acme/widgets"],
  [
    "the base's ref read",
    "/git/ref/heads/main",
    "GET /repos/acme/widgets/git/ref/heads/main",
  ],
  [
    "the open pull request lookup",
    "/pulls",
    "GET /repos/acme/widgets/pulls?state=open&head=acme%3Aclaude%2Fagt_1",
  ],
])(
  "a 401 on %s is retried once after a pause and the publish succeeds, the retry reported",
  async (_name, path, where) => {
    const gh = fakeGitHub();
    writeFileSync(join(work, "a.txt"), "first\n");
    commit("Add a");
    const seen = refuseRead(path, 1);
    const warned: string[] = [];

    const { result, sleeps, lines } = retryRun({
      warn: (message) => warned.push(message),
    });

    expect((await result).created).toBe(true);
    expect(seen.calls).toBe(2);
    expect(sleeps).toEqual([1000]);
    expect(lines).toEqual([
      `GitHub gateway: ${where} answered 401; retrying once in 1 s`,
    ]);
    expect(warned).toEqual([
      `GitHub gateway: ${where} answered 401 (Bad credentials) and then succeeded on one retry; the connector's credential is working, so this was a one-off refusal`,
    ]);
    expect(gh.refWrites).toHaveLength(1);
  },
);

test("a 401 retried successfully with no warn callback is told to progress instead", async () => {
  fakeGitHub();
  writeFileSync(join(work, "a.txt"), "first\n");
  commit("Add a");
  refuseRead("/git/ref/heads/main", 1);

  const { result, lines } = retryRun();

  await result;
  expect(lines).toHaveLength(2);
  expect(lines[1]).toContain("then succeeded on one retry");
});

test("a read refused with a 401 twice fails naming the connector remedy, after exactly one retry and with nothing written", async () => {
  const gh = fakeGitHub();
  writeFileSync(join(work, "a.txt"), "first\n");
  commit("Add a");
  const seen = refuseRead("/git/ref/heads/main", 2);
  const warned: string[] = [];

  const { result, sleeps } = retryRun({
    warn: (message) => warned.push(message),
  });

  await expect(result).rejects.toThrow(
    `GitHub gateway: GET /repos/acme/widgets/git/ref/heads/main returned 401: Bad credentials (after 1 retry); ${REMEDY}`,
  );
  await expect(result).rejects.toMatchObject({ status: 401 });
  expect(seen.calls).toBe(2);
  expect(sleeps).toEqual([1000]);
  expect(warned).toEqual([]);
  expect(gh.refWrites).toEqual([]);
  expect(gh.blobs).toEqual([]);
});

test.each([
  ["POST", "/git/blobs"],
  ["POST", "/git/trees"],
  ["POST", "/git/commits"],
  ["POST", "/git/refs"],
  ["POST", "/pulls"],
])(
  "a 401 on the write %s %s is not retried: it fails as GitHub sent it, with no remedy and no pause",
  async (_method, path) => {
    fakeGitHub();
    writeFileSync(join(work, "a.txt"), "first\n");
    commit("Add a");
    let calls = 0;
    server.use(
      http.post(`${REPO}${path}`, () => {
        calls++;
        return refused();
      }),
    );
    const warned: string[] = [];

    const { result, sleeps, lines } = retryRun({
      warn: (message) => warned.push(message),
    });

    const error = await result.then(
      () => undefined,
      (thrown: unknown) => thrown,
    );
    expect(error).toBeInstanceOf(GatewayError);
    expect((error as GatewayError).status).toBe(401);
    expect((error as GatewayError).message).toBe(
      `GitHub gateway: POST /repos/acme/widgets${path} returned 401: Bad credentials`,
    );
    expect((error as GatewayError).message).not.toContain("sky secret set");
    expect(calls).toBe(1);
    expect(sleeps).toEqual([]);
    expect(lines).toEqual([]);
    expect(warned).toEqual([]);
  },
);

test("a 401 on an open pull request's update is not retried either", async () => {
  fakeGitHub({ pulls: [OPEN_PR], allowPullUpdates: true });
  writeFileSync(join(work, "a.txt"), "first\n");
  commit("Add a");
  let calls = 0;
  server.use(
    http.patch(`${REPO}/pulls/3`, () => {
      calls++;
      return refused();
    }),
  );

  const { result, sleeps } = retryRun({ title: "New title" });

  await expect(result).rejects.toThrow(
    "GitHub gateway: PATCH /repos/acme/widgets/pulls/3 returned 401: Bad credentials",
  );
  expect(calls).toBe(1);
  expect(sleeps).toEqual([]);
});

test("a 401 on the ref update is not retried either", async () => {
  writeFileSync(join(work, "a.txt"), "first\n");
  const first = commit("Add a");
  writeFileSync(join(work, "b.txt"), "second\n");
  commit("Add b");
  fakeGitHub({ ref: first });
  let calls = 0;
  server.use(
    http.patch(`${REPO}/git/refs/heads/claude/agt_1`, () => {
      calls++;
      return refused();
    }),
  );

  const { result, sleeps } = retryRun();

  await expect(result).rejects.toThrow(
    "GitHub gateway: PATCH /repos/acme/widgets/git/refs/heads/claude/agt_1 returned 401: Bad credentials",
  );
  expect(calls).toBe(1);
  expect(sleeps).toEqual([]);
});

test("a 401 does not reach the transient 5xx retries: a 502 after it is retried on its own count", async () => {
  fakeGitHub();
  writeFileSync(join(work, "a.txt"), "first\n");
  commit("Add a");
  let calls = 0;
  server.use(
    http.get(`${REPO}/git/ref/heads/main`, () => {
      calls++;
      if (calls === 1) return refused();
      if (calls === 2) return badGateway();
      return undefined;
    }),
  );

  const { result, sleeps } = retryRun();

  expect((await result).created).toBe(true);
  expect(calls).toBe(3);
  expect(sleeps).toEqual([1000, 1000]);
});

test("a 502 on the fast-forward of an existing ref is retried and succeeds", async () => {
  writeFileSync(join(work, "a.txt"), "first\n");
  const first = commit("Add a");
  writeFileSync(join(work, "b.txt"), "second\n");
  commit("Add b");
  const gh = fakeGitHub({ ref: first });
  server.use(
    http.patch(`${REPO}/git/refs/heads/claude/agt_1`, () => badGateway(), {
      once: true,
    }),
  );

  const { result, lines } = retryRun();

  expect((await result).sha).toBe(gh.landed[0]);
  expect(lines).toHaveLength(1);
  expect(gh.refWrites).toEqual([
    { method: "PATCH", body: { sha: gh.landed[0], force: false } },
  ]);
});

/** A branch GitHub holds on a base that has since moved, so publishing it is a forced update. */
const rewrittenBranch = () => {
  writeFileSync(join(work, "a.txt"), "first\n");
  const first = commit("Add a");
  const firstTree = git(work, "rev-parse", `${first}^{tree}`);
  return fakeGitHub({
    ref: "gh_stale",
    commitTrees: { gh_stale: firstTree, gh_old_base: firstTree },
    commitParents: { gh_stale: ["gh_old_base"], gh_old_base: [] },
  });
};

test("a forced update answered 502 is not sent again once the branch has moved on GitHub", async () => {
  const gh = rewrittenBranch();
  let patches = 0;
  server.use(
    http.patch(`${REPO}/git/refs/heads/claude/agt_1`, async ({ request }) => {
      patches++;
      if (patches === 1) {
        // not made, and someone pushes during the pause
        gh.ref = "theirs";
        return badGateway();
      }
      gh.ref = ((await request.json()) as { sha: string }).sha;
      return HttpResponse.json({ object: { sha: gh.ref } });
    }),
  );

  const { result, sleeps, lines } = retryRun();

  await expect(result).rejects.toThrow(
    "claude/agt_1 moved on GitHub to theirs while this publish ran; nothing was overwritten, publish again",
  );
  expect(patches).toBe(1);
  expect(gh.ref).toBe("theirs");
  expect(sleeps).toEqual([1000]);
  expect(lines).toEqual([
    "GitHub gateway: PATCH /repos/acme/widgets/git/refs/heads/claude/agt_1 answered 502; retrying in 1 s (retry 1/3)",
  ]);
});

test("a forced update made but answered 502 is found made on the read after the pause, not sent again", async () => {
  const gh = rewrittenBranch();
  let patches = 0;
  server.use(
    http.patch(`${REPO}/git/refs/heads/claude/agt_1`, async ({ request }) => {
      patches++;
      gh.ref = ((await request.json()) as { sha: string }).sha;
      return badGateway();
    }),
  );

  const { result, sleeps } = retryRun();

  expect((await result).sha).toBe(gh.landed[0]);
  expect(patches).toBe(1);
  expect(sleeps).toEqual([1000]);
});

test("a forced update answered 502 and not made is sent again once the ref is read still at the found head", async () => {
  const gh = rewrittenBranch();
  let patches = 0;
  server.use(
    http.patch(`${REPO}/git/refs/heads/claude/agt_1`, async ({ request }) => {
      patches++;
      if (patches === 1) return badGateway();
      gh.ref = ((await request.json()) as { sha: string }).sha;
      return HttpResponse.json({ object: { sha: gh.ref } });
    }),
  );

  const { result, sleeps, lines } = retryRun();

  expect((await result).sha).toBe(gh.landed[0]);
  expect(patches).toBe(2);
  expect(gh.ref).toBe(gh.landed[0]);
  expect(sleeps).toEqual([1000]);
  expect(lines).toEqual([
    "GitHub gateway: PATCH /repos/acme/widgets/git/refs/heads/claude/agt_1 answered 502; retrying in 1 s (retry 1/3)",
  ]);
});

test("a forced update whose ref read fails after the pause ends with that failure, without another PATCH", async () => {
  const gh = rewrittenBranch();
  let patches = 0;
  server.use(
    http.patch(`${REPO}/git/refs/heads/claude/agt_1`, () => {
      patches++;
      return badGateway();
    }),
    // the reads before the forced update answer; every read after its first PATCH is a 502
    http.get(`${REPO}/git/ref/heads/claude/agt_1`, () =>
      patches === 0
        ? HttpResponse.json({ object: { sha: gh.ref, type: "commit" } })
        : badGateway(),
    ),
  );

  const { result, sleeps } = retryRun();

  await expect(result).rejects.toThrow(
    "GitHub gateway: GET /repos/acme/widgets/git/ref/heads/claude/agt_1 returned 502: Bad Gateway (after 3 retries)",
  );
  expect(patches).toBe(1);
  // the forced update's own pause, then the read's three
  expect(sleeps).toEqual([1000, 1000, 3000, 9000]);
});

test("a forced update answered 502 on every attempt with the ref unmoved fails after three retries", async () => {
  rewrittenBranch();
  let patches = 0;
  server.use(
    http.patch(`${REPO}/git/refs/heads/claude/agt_1`, () => {
      patches++;
      return badGateway();
    }),
  );

  const { result, sleeps, lines } = retryRun();

  await expect(result).rejects.toThrow(
    "GitHub gateway: PATCH /repos/acme/widgets/git/refs/heads/claude/agt_1 returned 502: Bad Gateway (after 3 retries)",
  );
  expect(patches).toBe(4);
  expect(sleeps).toEqual([1000, 3000, 9000]);
  expect(lines).toHaveLength(3);
});

test("a 502 on a GET is retried", async () => {
  fakeGitHub();
  writeFileSync(join(work, "a.txt"), "first\n");
  commit("Add a");
  server.use(http.get(`${REPO}/pulls`, () => badGateway(), { once: true }));

  const { result, lines } = retryRun();

  expect((await result).created).toBe(true);
  expect(lines[0]).toContain("GET /repos/acme/widgets/pulls?");
});

test("a connection closed by the other side is retried", async () => {
  fakeGitHub();
  writeFileSync(join(work, "a.txt"), "first\n");
  commit("Add a");
  const real = globalThis.fetch;
  let dropped = false;
  const fetchSpy = vi.spyOn(globalThis, "fetch");
  onTestFinished(() => fetchSpy.mockRestore());
  fetchSpy.mockImplementation(async (input, init) => {
    if (
      !dropped &&
      init?.method === "POST" &&
      String(input).endsWith("/git/trees")
    ) {
      dropped = true;
      throw new TypeError("terminated", {
        cause: Object.assign(new Error("other side closed"), {
          code: "UND_ERR_SOCKET",
        }),
      });
    }
    return real(input, init);
  });

  const { result, sleeps, lines } = retryRun();

  expect((await result).created).toBe(true);
  expect(dropped).toBe(true);
  expect(sleeps).toEqual([1000]);
  expect(lines).toEqual([
    "GitHub gateway: POST /repos/acme/widgets/git/trees lost the connection; retrying in 1 s (retry 1/3)",
  ]);
});

test("a 502 on every attempt fails after three retries, naming the last status", async () => {
  fakeGitHub();
  writeFileSync(join(work, "a.txt"), "first\n");
  commit("Add a");
  let attempts = 0;
  server.use(
    http.post(`${REPO}/git/blobs`, () => {
      attempts++;
      return badGateway();
    }),
  );

  const { result, sleeps, lines } = retryRun();

  await expect(result).rejects.toThrow(
    "GitHub gateway: POST /repos/acme/widgets/git/blobs returned 502: Bad Gateway (after 3 retries)",
  );
  expect(attempts).toBe(4);
  expect(sleeps).toEqual([1000, 3000, 9000]);
  expect(lines).toHaveLength(3);
});

test("a pull request made but answered 502 is found on the retry, not opened twice", async () => {
  const gh = fakeGitHub();
  writeFileSync(join(work, "a.txt"), "first\n");
  commit("Add a");
  let creates = 0;
  // GitHub makes the pull request, loses the answer, and refuses a second one for the same head
  server.use(
    http.post(`${REPO}/pulls`, async ({ request }) => {
      const body = (await request.json()) as { head: string; base: string };
      if (++creates > 1) {
        return HttpResponse.json(
          { message: "Validation Failed" },
          { status: 422 },
        );
      }
      gh.pullCreates.push(body);
      gh.pulls.push({
        number: 7,
        html_url: "https://github.com/acme/widgets/pull/7",
        head: body.head,
        base: body.base,
      });
      return badGateway();
    }),
  );

  const { result } = retryRun();

  expect(await result).toMatchObject({
    created: true,
    pullRequest: { number: 7, url: "https://github.com/acme/widgets/pull/7" },
  });
  expect(creates).toBe(2);
  expect(gh.pullCreates).toHaveLength(1);
  expect(gh.pulls).toHaveLength(1);
});

test("a ref created but answered 502 is accepted on the retry's 422 when it holds the commit", async () => {
  const gh = fakeGitHub();
  writeFileSync(join(work, "a.txt"), "first\n");
  commit("Add a");
  let creates = 0;
  server.use(
    http.post(`${REPO}/git/refs`, async ({ request }) => {
      const body = (await request.json()) as { sha: string };
      if (++creates > 1) {
        return HttpResponse.json(
          { message: "Reference already exists" },
          { status: 422 },
        );
      }
      gh.ref = body.sha;
      return badGateway();
    }),
  );

  const { result } = retryRun();

  expect((await result).created).toBe(true);
  expect(creates).toBe(2);
});

test("a ref that exists at another commit is still refused", async () => {
  const gh = fakeGitHub();
  writeFileSync(join(work, "a.txt"), "first\n");
  commit("Add a");
  server.use(
    http.post(`${REPO}/git/refs`, () => {
      gh.ref = "someone-else";
      return HttpResponse.json(
        { message: "Reference already exists" },
        { status: 422 },
      );
    }),
  );

  const { result, sleeps } = retryRun();

  await expect(result).rejects.toThrow("returned 422");
  expect(sleeps).toEqual([]);
});

test("a pull request refused with a 422 while none is open for the head fails with that 422", async () => {
  fakeGitHub();
  writeFileSync(join(work, "a.txt"), "first\n");
  commit("Add a");
  server.use(
    http.post(`${REPO}/pulls`, () =>
      HttpResponse.json({ message: "Validation Failed" }, { status: 422 }),
    ),
  );

  const { result } = retryRun();

  await expect(result).rejects.toThrow(
    "GitHub gateway: POST /repos/acme/widgets/pulls returned 422: Validation Failed",
  );
});

/** A fast-forward GitHub answers 502 after moving the ref to `landsAt`, then refuses the retry with 422. */
const fastForwardLostAnswer = (landsAt: (sent: string) => string) => {
  writeFileSync(join(work, "a.txt"), "first\n");
  const first = commit("Add a");
  writeFileSync(join(work, "b.txt"), "second\n");
  commit("Add b");
  const gh = fakeGitHub({ ref: first });
  let patches = 0;
  server.use(
    http.patch(`${REPO}/git/refs/heads/claude/agt_1`, async ({ request }) => {
      const body = (await request.json()) as { sha: string };
      if (++patches > 1) {
        return HttpResponse.json(
          { message: "Update is not a fast forward" },
          { status: 422 },
        );
      }
      gh.ref = landsAt(body.sha);
      return badGateway();
    }),
  );
  const { result } = retryRun();
  return { result, patches: () => patches, gh };
};

test("a fast-forward made but answered 502 is accepted on the retry's 422 when the ref holds the commit", async () => {
  const { result, patches, gh } = fastForwardLostAnswer((sent) => sent);

  expect((await result).sha).toBe(gh.landed[0]);
  expect(patches()).toBe(2);
});

test("a fast-forward answered 502 with the ref elsewhere is still refused as not a fast-forward on the retry's 422", async () => {
  const { result, patches } = fastForwardLostAnswer(() => "someone-else");

  const error = await result.catch((e: unknown) => e);

  expect(error).toBeInstanceOf(PublishError);
  expect((error as Error).message).toContain(
    "isn't an ancestor of this branch",
  );
  expect(patches()).toBe(2);
});

test.each([
  [404, "Not Found"],
  [422, "Validation Failed"],
])("a %s is not retried", async (status, message) => {
  fakeGitHub();
  writeFileSync(join(work, "a.txt"), "first\n");
  commit("Add a");
  let attempts = 0;
  server.use(
    http.post(`${REPO}/git/blobs`, () => {
      attempts++;
      return HttpResponse.json({ message }, { status });
    }),
  );

  const { result, sleeps, lines } = retryRun();

  await expect(result).rejects.toThrow(`returned ${status}: ${message}`);
  expect(attempts).toBe(1);
  expect(sleeps).toEqual([]);
  expect(lines).toEqual([]);
});

const SESSION_ENV = {
  GIT_AUTHOR_NAME: "Claude",
  GIT_AUTHOR_EMAIL: "noreply@anthropic.com",
};

const footed = (subject: string) =>
  `${subject}\n\n🤖 Generated with [Claude Code](https://claude.com/claude-code)\n\nCo-Authored-By: Claude <noreply@anthropic.com>\n`;

test("the head on the approval is the head the branch lands on, with the session's identity applied and the footer stripped", async () => {
  const gh = fakeGitHub();
  writeFileSync(join(work, "a.txt"), "first\n");
  commit(footed("Add a"));
  writeFileSync(join(work, "b.txt"), "second\n");
  commit(footed("Add b"));
  const local = git(work, "rev-parse", "HEAD");
  const plans: Parameters<
    NonNullable<Parameters<typeof publish>[0]["review"]>
  >[0][] = [];

  const result = await run({
    identity: configuredIdentity({
      GIT_AUTHOR_NAME: "Dana",
      GIT_AUTHOR_EMAIL: "dana@example.com",
    }),
    review: async (plan) => {
      plans.push(plan);
      // nothing is on the branch while the ask is open
      expect(gh.refWrites).toEqual([]);
    },
  });

  expect(plans).toHaveLength(1);
  expect(plans[0]?.head).not.toBe(local);
  expect(plans[0]?.head).toBe(gh.ref);
  expect(plans[0]?.head).toBe(result.sha);
  expect(plans[0]?.commits).toEqual([
    { sha: gh.landed[0], subject: "Add a" },
    { sha: gh.landed[1], subject: "Add b" },
  ]);
  expect(gh.commits.map((c) => c.author)).toEqual([
    expect.objectContaining({ name: "Dana", email: "dana@example.com" }),
    expect.objectContaining({ name: "Dana", email: "dana@example.com" }),
  ]);
  for (const sent of gh.commits) {
    expect(sent.message).not.toMatch(/Claude Code|Co-Authored-By/i);
  }
});

test("with no identity set and no footer the commits keep their shas, and the reviewed head is the local one", async () => {
  const gh = fakeGitHub();
  writeFileSync(join(work, "a.txt"), "first\n");
  // the same date's UTC form: a recreated commit keeps its sha only when the offset is +0000
  commit("Add a\n", "2026-10-30T12:00:00+00:00");
  const local = git(work, "rev-parse", "HEAD");
  // GitHub names a tree by its content, as git does: the one tree sent is this commit's own
  server.use(
    http.post(`${REPO}/git/trees`, () =>
      HttpResponse.json(
        { sha: git(work, "rev-parse", `${local}^{tree}`) },
        { status: 201 },
      ),
    ),
  );
  let reviewed = "";

  const result = await run({
    review: async (plan) => {
      reviewed = plan.head;
    },
  });

  expect(reviewed).toBe(local);
  expect(gh.ref).toBe(local);
  expect(result.sha).toBe(local);
});

test("a declined review leaves the remote branch, the refs and the pull requests as they were", async () => {
  const gh = fakeGitHub();
  writeFileSync(join(work, "a.txt"), "first\n");
  commit(footed("Add a"));

  await expect(
    run({
      identity: configuredIdentity(SESSION_ENV),
      review: async () => {
        throw new Error("declined");
      },
    }),
  ).rejects.toThrow("declined");

  expect(gh.refWrites).toEqual([]);
  expect(gh.ref).toBeUndefined();
  expect(gh.pullCreates).toEqual([]);
  expect(gh.pullUpdates).toEqual([]);
});

test("a commit GitHub creates under another sha fails the publish and updates no ref", async () => {
  const gh = fakeGitHub({ commitAnswer: () => "f".repeat(40) });
  writeFileSync(join(work, "a.txt"), "first\n");
  const local = commit("Add a\n");
  const reviewed = vi.fn();

  const error = await run({ review: reviewed }).catch((e: unknown) => e);

  expect(error).toBeInstanceOf(PublishError);
  expect((error as Error).message).toContain("f".repeat(40));
  expect((error as Error).message).toContain(local);
  expect((error as Error).message).toContain(
    "no branch or pull request was changed",
  );
  expect(reviewed).not.toHaveBeenCalled();
  expect(gh.refWrites).toEqual([]);
  expect(gh.pullCreates).toEqual([]);
});

test("a base that moved on GitHub while the publish waited is refused, and no ref is updated", async () => {
  const gh = fakeGitHub();
  writeFileSync(join(work, "a.txt"), "first\n");
  commit("Add a\n");

  const error = await run({
    review: async () => {
      server.use(
        http.get(`${REPO}/git/ref/heads/main`, () =>
          HttpResponse.json({ object: { sha: "a".repeat(40) } }),
        ),
      );
    },
  }).catch((e: unknown) => e);

  expect(error).toBeInstanceOf(PublishError);
  expect((error as Error).message).toContain("moved on GitHub");
  expect(gh.refWrites).toEqual([]);
  expect(gh.pullCreates).toEqual([]);
});
