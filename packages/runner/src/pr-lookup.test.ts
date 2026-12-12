import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { delay, HttpResponse, http } from "msw";
import { afterEach, beforeEach, expect, test } from "vitest";
import { server } from "../../../test/msw.js";
import { prLookupMain } from "./pr-lookup.js";

const GATEWAY = "https://gateway.test/v1/gateway/github";
const CONNECTOR = "conn_123";
const REPO = `${GATEWAY}/${CONNECTOR}/repos/acme/private`;
const ENV = { GITHUB_CONNECTOR: CONNECTOR, GITHUB_GATEWAY_URL: GATEWAY };

let root: string;
let repoDir: string;
let requests: string[];
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "runner-pr-lookup-"));
  repoDir = join(root, "repo");
  execFileSync("git", ["init", "-q", "-b", "main", repoDir]);
  execFileSync("git", [
    "-C",
    repoDir,
    "remote",
    "add",
    "origin",
    "https://github.com/acme/private.git",
  ]);
  requests = [];
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

/** A pull request as GitHub's REST API answers it, open and ready unless overridden. */
const pull = (number: number, fields: Record<string, unknown> = {}) => ({
  number,
  html_url: `https://github.com/acme/private/pull/${number}`,
  title: `PR ${number}`,
  state: "open",
  draft: false,
  merged_at: null,
  closed_at: null,
  ...fields,
});

/** GitHub with these pull requests, each with the head branch it was opened from. */
const github = (pulls: { head: string; body: ReturnType<typeof pull> }[]) =>
  server.use(
    http.get(`${REPO}/pulls/:number`, ({ params }) => {
      requests.push(`GET /pulls/${params.number}`);
      const found = pulls.find((p) => String(p.body.number) === params.number);
      return found
        ? HttpResponse.json(found.body)
        : HttpResponse.json({ message: "Not Found" }, { status: 404 });
    }),
    http.get(`${REPO}/pulls`, ({ request }) => {
      const query = new URL(request.url).searchParams;
      requests.push(`GET /pulls?${query}`);
      // newest first, as `sort=created&direction=desc` asks
      const matching = pulls
        .filter((p) => `acme:${p.head}` === query.get("head"))
        .map((p) => p.body)
        .sort((a, b) => b.number - a.number);
      return HttpResponse.json(
        matching.slice(0, Number(query.get("per_page"))),
      );
    }),
  );

const lookup = async (
  input: unknown,
  env: NodeJS.ProcessEnv = ENV,
  argv?: string[],
) => {
  const file = join(root, "input.json");
  writeFileSync(
    file,
    typeof input === "string" ? input : JSON.stringify(input),
  );
  const io = { out: "", err: "" };
  const code = await prLookupMain(
    argv ?? [file],
    { REPO_DIR: repoDir, ...env },
    {
      stdout: (s) => {
        io.out += s;
      },
      stderr: (s) => {
        io.err += s;
      },
    },
  );
  return { code, ...io };
};

/** The one line of JSON on stdout. */
const resultsOf = (out: string) => {
  expect(out.endsWith("\n") && out.indexOf("\n") === out.length - 1).toBe(true);
  return JSON.parse(out);
};

test("an item with a number is looked up by that number and found", async () => {
  github([{ head: "feature/a", body: pull(12, { title: "Add a" }) }]);
  const { code, out, err } = await lookup({
    items: [{ key: "agt_1", number: 12, branch: "feature/a" }],
  });
  expect({ code, err }).toEqual({ code: 0, err: "" });
  expect(resultsOf(out)).toEqual({
    results: [
      {
        key: "agt_1",
        status: "found",
        number: 12,
        url: "https://github.com/acme/private/pull/12",
        title: "Add a",
        state: "open",
        mergedAt: null,
        closedAt: null,
      },
    ],
  });
  expect(requests).toEqual(["GET /pulls/12"]);
});

test("an item without a number is looked up by its head branch, newest first; a branch with none is none", async () => {
  github([
    {
      head: "feature/b",
      body: pull(3, { state: "closed", closed_at: "2026-11-01T00:00:00Z" }),
    },
    { head: "feature/b", body: pull(9) },
  ]);
  const { code, out } = await lookup({
    items: [
      { key: "agt_1", number: null, branch: "feature/b" },
      { key: "agt_2", number: null, branch: "feature/none" },
    ],
  });
  expect(code).toBe(0);
  expect(resultsOf(out).results).toEqual([
    {
      key: "agt_1",
      status: "found",
      number: 9,
      url: "https://github.com/acme/private/pull/9",
      title: "PR 9",
      state: "open",
      mergedAt: null,
      closedAt: null,
    },
    { key: "agt_2", status: "none" },
  ]);
  expect(requests.sort()).toEqual([
    "GET /pulls?state=all&head=acme%3Afeature%2Fb&sort=created&direction=desc&per_page=1",
    "GET /pulls?state=all&head=acme%3Afeature%2Fnone&sort=created&direction=desc&per_page=1",
  ]);
});

test("a found pull request carries GitHub's creation time when GitHub sends one, so the API can tell an older one on a reused branch", async () => {
  github([
    {
      head: "feature/c",
      body: pull(4, { created_at: "2026-11-02T08:00:00Z" }),
    },
  ]);
  const { code, out } = await lookup({
    items: [
      { key: "agt_1", number: null, branch: "feature/c" },
      { key: "agt_2", number: 4, branch: "feature/c" },
    ],
  });
  expect(code).toBe(0);
  for (const result of resultsOf(out).results) {
    expect(result).toMatchObject({
      status: "found",
      number: 4,
      createdAt: "2026-11-02T08:00:00Z",
    });
  }
});

test("an open draft reads draft, a merged one merged with both times, and a closed one closed", async () => {
  github([
    { head: "a", body: pull(1, { draft: true }) },
    {
      head: "b",
      body: pull(2, {
        state: "closed",
        merged_at: "2026-11-02T10:00:00Z",
        closed_at: "2026-11-02T10:00:00Z",
      }),
    },
    {
      head: "c",
      body: pull(3, { state: "closed", closed_at: "2026-11-03T10:00:00Z" }),
    },
    // GitHub keeps `draft` on a pull request closed while still a draft
    {
      head: "d",
      body: pull(4, {
        state: "closed",
        draft: true,
        closed_at: "2026-11-04T10:00:00Z",
      }),
    },
  ]);
  const { code, out } = await lookup({
    items: [1, 2, 3, 4].map((number) => ({
      key: `k${number}`,
      number,
      branch: "x",
    })),
  });
  expect(code).toBe(0);
  expect(
    resultsOf(out).results.map(
      ({ key, state, mergedAt, closedAt }: Record<string, unknown>) => ({
        key,
        state,
        mergedAt,
        closedAt,
      }),
    ),
  ).toEqual([
    { key: "k1", state: "draft", mergedAt: null, closedAt: null },
    {
      key: "k2",
      state: "merged",
      mergedAt: "2026-11-02T10:00:00Z",
      closedAt: "2026-11-02T10:00:00Z",
    },
    {
      key: "k3",
      state: "closed",
      mergedAt: null,
      closedAt: "2026-11-03T10:00:00Z",
    },
    {
      key: "k4",
      state: "closed",
      mergedAt: null,
      closedAt: "2026-11-04T10:00:00Z",
    },
  ]);
});

test("an item GitHub refuses is an error for that item alone, named on stderr, and the rest still read", async () => {
  github([{ head: "feature/a", body: pull(12) }]);
  server.use(
    http.get(`${REPO}/pulls`, () =>
      HttpResponse.json({ message: "Validation Failed" }, { status: 422 }),
    ),
  );
  const { code, out, err } = await lookup({
    items: [
      { key: "agt_1", number: 12, branch: "feature/a" },
      { key: "agt_2", number: 99, branch: "feature/gone" },
      { key: "agt_3", number: null, branch: "feature/c" },
    ],
  });
  expect(code).toBe(0);
  const { results } = resultsOf(out);
  expect(results[0].status).toBe("found");
  expect(results.slice(1)).toEqual([
    { key: "agt_2", status: "error" },
    { key: "agt_3", status: "error" },
  ]);
  // one line per failed item, in the order the calls ended
  expect(err.endsWith("\n")).toBe(true);
  expect(err.trimEnd().split("\n").sort()).toEqual([
    "pr-lookup: agt_2: GitHub gateway: GET /repos/acme/private/pulls/99 returned 404: Not Found",
    "pr-lookup: agt_3: GitHub gateway: GET /repos/acme/private/pulls?state=all&head=acme%3Afeature%2Fc&sort=created&direction=desc&per_page=1 returned 422: Validation Failed",
  ]);
});

test("when every item errors, GitHub unreachable, it still prints each item's result and exits 1", async () => {
  server.use(http.get(`${REPO}/*`, () => HttpResponse.error()));
  const { code, out, err } = await lookup({
    items: [
      { key: "agt_1", number: 12, branch: "feature/a" },
      { key: "agt_2", number: null, branch: "feature/b" },
    ],
  });
  expect(code).toBe(1);
  expect(resultsOf(out)).toEqual({
    results: [
      { key: "agt_1", status: "error" },
      { key: "agt_2", status: "error" },
    ],
  });
  expect(err.split("\n")).toHaveLength(3);
});

test("neither the connector nor the gateway URL's credentials reach stdout or stderr, even in a failure that quotes the URL", async () => {
  const { code, out, err } = await lookup(
    { items: [{ key: "agt_1", number: 12, branch: "feature/a" }] },
    {
      GITHUB_CONNECTOR: CONNECTOR,
      GITHUB_GATEWAY_URL:
        "https://sky:s3cret-pass@gateway.test/v1/gateway/github",
    },
  );
  expect(code).toBe(1);
  expect(resultsOf(out)).toEqual({
    results: [{ key: "agt_1", status: "error" }],
  });
  expect(err).toMatch(/^pr-lookup: agt_1: .+\n$/);
  // fetch refuses the credentialed URL and quotes it: the message is there, with both taken out
  expect(err).toContain("https://[redacted]@gateway.test/");
  expect(err).toContain("/github/[redacted]/repos/acme/private/pulls/12");
  for (const secret of ["s3cret-pass", CONNECTOR, "sky:"]) {
    expect(out + err).not.toContain(secret);
  }
});

const USAGE = "usage: pr-lookup [--deadline-ms <ms>] <inputFile>\n";
const item = { key: "agt_1", number: 1, branch: "a" };

test.each([
  ["no file", { items: [item] }, ENV, [], USAGE],
  ["two files", { items: [item] }, ENV, ["a", "b"], USAGE],
  [
    "more than 50 items",
    { items: Array.from({ length: 51 }, () => item) },
    ENV,
    undefined,
    `pr-lookup: the input file isn't {"items":[{"key","number","branch"}]} of at most 50 items\n${USAGE}`,
  ],
  [
    "input that isn't JSON",
    "{",
    ENV,
    undefined,
    `pr-lookup: the input file isn't {"items":[{"key","number","branch"}]} of at most 50 items\n${USAGE}`,
  ],
  [
    "an item with no branch",
    { items: [{ key: "agt_1", number: null }] },
    ENV,
    undefined,
    `pr-lookup: the input file isn't {"items":[{"key","number","branch"}]} of at most 50 items\n${USAGE}`,
  ],
  [
    "a deadline that isn't whole milliseconds",
    { items: [item] },
    ENV,
    ["--deadline-ms", "5s", "input.json"],
    `pr-lookup: --deadline-ms is a whole number of milliseconds\n${USAGE}`,
  ],
  [
    "no connector",
    { items: [item] },
    {},
    undefined,
    "pr-lookup: GITHUB_CONNECTOR is not set\n",
  ],
] as const)(
  "%s is a usage error: exit 2, nothing on stdout, nothing asked of GitHub",
  async (_, input, env, argv, stderr) => {
    expect(await lookup(input, env, argv && [...argv])).toEqual({
      code: 2,
      out: "",
      err: stderr,
    });
  },
);

test("an input file that can't be read exits 1, asking GitHub nothing", async () => {
  expect(await lookup({ items: [] }, ENV, [join(root, "absent.json")])).toEqual(
    {
      code: 1,
      out: "",
      err: `pr-lookup: can't read ${join(root, "absent.json")} (ENOENT)\n`,
    },
  );
});

test("at most four GitHub calls are in flight at once, and the results keep the input's order", async () => {
  let inFlight = 0;
  let most = 0;
  server.use(
    http.get(`${REPO}/pulls/:number`, async ({ params }) => {
      inFlight++;
      most = Math.max(most, inFlight);
      // the later items answer first
      await delay(60 - Number(params.number) * 5);
      inFlight--;
      return HttpResponse.json(pull(Number(params.number)));
    }),
  );
  const numbers = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10];
  const { code, out } = await lookup({
    items: numbers.map((number) => ({
      key: `k${number}`,
      number,
      branch: "x",
    })),
  });
  expect(code).toBe(0);
  expect(
    resultsOf(out).results.map((r: { key: string; number: number }) => [
      r.key,
      r.number,
    ]),
  ).toEqual(numbers.map((n) => [`k${n}`, n]));
  expect(most).toBe(4);
});

test("a GitHub call still unanswered at the deadline is cut: that item errors and the command ends, no sooner than the 1 s floor", async () => {
  github([{ head: "feature/a", body: pull(12) }]);
  server.use(http.get(`${REPO}/pulls/13`, () => delay("infinite")));
  const file = join(root, "input.json");
  writeFileSync(
    file,
    JSON.stringify({
      items: [
        { key: "agt_1", number: 12, branch: "feature/a" },
        { key: "agt_2", number: 13, branch: "feature/b" },
      ],
    }),
  );
  let out = "";
  let err = "";
  const started = Date.now();
  // the API hands over what is left of its budget, which can be next to nothing
  const code = await prLookupMain(
    ["--deadline-ms", "5", file],
    { REPO_DIR: repoDir, ...ENV },
    { stdout: (s) => (out += s), stderr: (s) => (err += s) },
  );
  const took = Date.now() - started;
  expect(took).toBeGreaterThanOrEqual(950);
  expect(took).toBeLessThan(3000);
  expect(code).toBe(0);
  expect(
    resultsOf(out).results.map((r: { status: string }) => r.status),
  ).toEqual(["found", "error"]);
  expect(err).toMatch(
    /^pr-lookup: agt_2: GitHub gateway: GET \/repos\/acme\/private\/pulls\/13 failed: .+\n$/,
  );
});

test.each([
  ["the budget it's given", ["--deadline-ms", "7000"], "7 s"],
  ["at most 18 s, however much it's given", ["--deadline-ms", "60000"], "18 s"],
  ["18 s when given none", [], "18 s"],
] as const)(
  "a GitHub wait past the deadline fails at once, the deadline %s",
  async (_, flags, budget) => {
    server.use(
      http.get(
        `${REPO}/pulls/12`,
        () =>
          new HttpResponse(null, {
            status: 429,
            headers: { "retry-after": "30" },
          }),
      ),
    );
    const { code, out, err } = await lookup(
      { items: [{ key: "agt_1", number: 12, branch: "feature/a" }] },
      ENV,
      [...flags, join(root, "input.json")],
    );
    expect(code).toBe(1);
    expect(resultsOf(out)).toEqual({
      results: [{ key: "agt_1", status: "error" }],
    });
    expect(err).toBe(
      `pr-lookup: agt_1: GitHub asked for a 30 s wait, past pr-lookup's ${budget}\n`,
    );
  },
);

test("a clone whose origin isn't a GitHub repo exits 1, asking GitHub nothing", async () => {
  execFileSync("git", [
    "-C",
    repoDir,
    "remote",
    "set-url",
    "origin",
    "https://example.com/acme/private.git",
  ]);
  expect(await lookup({ items: [item] })).toEqual({
    code: 1,
    out: "",
    err: "pr-lookup: origin is not a GitHub repo: https://example.com/acme/private.git\n",
  });
});

test("a pull request GitHub answers without the fields the lookup reports is an error for that item, in one line", async () => {
  server.use(
    http.get(`${REPO}/pulls/5`, () => HttpResponse.json({ number: 5 })),
  );
  const { code, out, err } = await lookup({ items: [{ ...item, number: 5 }] });
  expect({ code, err }).toEqual({
    code: 1,
    err: "pr-lookup: agt_1: GitHub answered /pulls/5 with a pull request it can't read\n",
  });
  expect(resultsOf(out)).toEqual({
    results: [{ key: "agt_1", status: "error" }],
  });
});
