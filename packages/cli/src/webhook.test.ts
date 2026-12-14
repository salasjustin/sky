import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { HttpResponse, http } from "msw";
import { beforeEach, expect, test } from "vitest";
import { server } from "../../../test/msw.js";
import { apiUrl, runCli } from "./testing.js";

const secret = `whsec_${Buffer.from("0123456789abcdef0123456789abcdef").toString("base64")}`;
const posts: unknown[] = [];

const created = {
  id: "whk_1",
  url: "https://hooks.example.com/x",
  eventTypes: ["run.waiting"],
  format: "standard",
  environmentIds: ["env_1"],
};
const envRow = {
  id: "env_1",
  name: "web",
  repo: "acme/web",
  setup: "",
  status: "ready",
  spriteName: "s",
  checkpointId: null,
  concurrency: 3,
  approvalPolicy: [],
  autoApprove: { defaults: true, commands: [] },
  failure: null,
};
const handlers = [
  http.get(`${apiUrl}/v1/environments`, () =>
    HttpResponse.json({ data: [envRow] }),
  ),
  http.post(`${apiUrl}/v1/webhooks`, async ({ request }) => {
    const body = (await request.json()) as { format: string };
    posts.push(body);
    return HttpResponse.json(
      { ...created, format: body.format },
      { status: 201 },
    );
  }),
];
// installed for every test, so one that expects nothing sent fails if the CLI does post
beforeEach(() => {
  posts.length = 0;
  server.use(...handlers);
});

const add = [
  "webhook",
  "add",
  "https://hooks.example.com/x",
  "--events=run.waiting",
];

test("webhook add sends a standard webhook with its secret read from a file and the env name resolved", async () => {
  const file = join(mkdtempSync(join(tmpdir(), "sky-wh-")), "secret");
  writeFileSync(file, `${secret}\n`);
  const r = await runCli([
    ...add,
    "--format=standard",
    `--secret=@${file}`,
    "--env=web",
  ]);
  expect(r.code).toBe(0);
  expect(posts).toEqual([
    {
      url: "https://hooks.example.com/x",
      eventTypes: ["run.waiting"],
      format: "standard",
      secret,
      environmentIds: ["env_1"],
    },
  ]);
  expect(r.stdout).toBe(
    "whk_1 standard https://hooks.example.com/x run.waiting env_1\n",
  );
  expect(r.stdout + r.stderr).not.toContain(secret);
});

test("--secret=- reads the secret from stdin", async () => {
  const r = await runCli([...add, "--format=standard", "--secret=-"], {
    stdin: { readAll: async () => `${secret}\n` },
  });
  expect(r.code).toBe(0);
  expect(posts[0]).toMatchObject({ secret });
});

test("--secret=- on a terminal prompts for the secret without echoing it", async () => {
  const prompts: string[] = [];
  const r = await runCli([...add, "--format=standard", "--secret=-"], {
    stderrIsTTY: true,
    stdin: {
      isTTY: true,
      readAll: async () => {
        throw new Error("read a terminal stdin instead of prompting");
      },
      promptHidden: async (p) => {
        prompts.push(p);
        return secret;
      },
    },
  });
  expect(r.code).toBe(0);
  expect(prompts).toEqual(["Secret for https://hooks.example.com/x: "]);
  expect(posts[0]).toMatchObject({ secret });
  expect(r.stdout + r.stderr).not.toContain(secret);
});

test("webhook add sends an openbot webhook with a non-base64 secret, never printing it", async () => {
  const openbotSecret = "whsec_not+base64/but-fine";
  const file = join(mkdtempSync(join(tmpdir(), "sky-wh-")), "secret");
  writeFileSync(file, `${openbotSecret}\n`);
  const r = await runCli([
    ...add,
    "--format=openbot",
    `--secret=@${file}`,
    "--env=web",
  ]);
  expect(r.code).toBe(0);
  expect(posts).toEqual([
    {
      url: "https://hooks.example.com/x",
      eventTypes: ["run.waiting"],
      format: "openbot",
      secret: openbotSecret,
      environmentIds: ["env_1"],
    },
  ]);
  expect(r.stdout).toBe(
    "whk_1 openbot https://hooks.example.com/x run.waiting env_1\n",
  );
  expect(r.stdout + r.stderr).not.toContain(openbotSecret);
});

const sentinel = "OB-7f3q-sentinel";
type Source = "file" | "stdin";
const sources: Source[] = ["file", "stdin"];

async function addOpenBot(source: Source, content: string) {
  if (source === "stdin") {
    return runCli([...add, "--format=openbot", "--secret=-"], {
      stdin: { readAll: async () => content },
    });
  }
  const file = join(mkdtempSync(join(tmpdir(), "sky-wh-")), "secret");
  writeFileSync(file, content);
  return runCli([...add, "--format=openbot", `--secret=@${file}`]);
}

const accepted = sources.flatMap((source): [Source, string, string][] => [
  [source, `${sentinel}\n`, sentinel],
  [source, `${sentinel}\r\n`, sentinel],
  [source, `in ${sentinel} side\n`, `in ${sentinel} side`],
]);
test.each(accepted)("openbot %s %j sends %j", async (src, raw, sent) => {
  const r = await addOpenBot(src, raw);
  expect(r.code).toBe(0);
  expect(posts).toEqual([
    expect.objectContaining({ format: "openbot", secret: sent }),
  ]);
});

const padded = "an openbot secret has no leading or trailing whitespace";
const refused: [string, Source, string, string][] = [
  ...sources.flatMap((source): [string, Source, string, string][] => [
    ["a leading space", source, ` ${sentinel}\n`, padded],
    ["a trailing space", source, `${sentinel} \n`, padded],
    ["two trailing newlines", source, `${sentinel}\n\n`, padded],
    [
      "257 characters",
      source,
      `${sentinel}${"a".repeat(257 - sentinel.length)}\n`,
      "an openbot secret is at most 256 characters",
    ],
  ]),
  ["a byte order mark", "file", `\uFEFF${sentinel}\n`, padded],
];
test.each(refused)("openbot refuses %s from %s", async (_, src, raw, rule) => {
  const r = await addOpenBot(src, raw);
  expect(r.code).toBe(2);
  expect(r.stderr).toContain(`sky: ${rule}\n`);
  expect(r.stdout + r.stderr).not.toContain(sentinel);
  expect(posts).toEqual([]);
});

test("an openbot secret given as the argument value is refused without echoing it", async () => {
  const r = await runCli([...add, "--format=openbot", `--secret=${sentinel}`]);
  expect(r.code).toBe(2);
  expect(r.stderr).toContain(
    "--secret takes @<file> or - (stdin), not the secret itself",
  );
  expect(r.stdout + r.stderr).not.toContain(sentinel);
  expect(posts).toEqual([]);
});

test.each([
  ["--format=nope", "--format is sky, standard or openbot"],
  ["--format=", "--format is sky, standard or openbot"],
  ["--format=openbot", "--format=openbot needs --secret=@file|-"],
  ["--secret=-", "--secret only goes with --format=standard or openbot"],
])("webhook add %s exits 2 with its usage message", async (flag, message) => {
  const r = await runCli([...add, flag]);
  expect(r.code).toBe(2);
  expect(r.stderr).toBe(`sky: ${message}\nRun 'sky --help' for usage.\n`);
  expect(posts).toEqual([]);
});

test.each([
  ["stderr is not a terminal", { stderrIsTTY: false }],
  ["CI is set", { stderrIsTTY: true, env: { CI: "true" } }],
])("--secret=- on a terminal stdin where %s exits 2", async (_, opts) => {
  const r = await runCli([...add, "--format=standard", "--secret=-"], {
    ...opts,
    stdin: { isTTY: true },
  });
  expect(r.code).toBe(2);
  expect(r.stderr).toMatch(/pipe the secret on stdin/);
  expect(posts).toEqual([]);
});

const blanks = ["", "\n", "  \n"];
const formats = ["standard", "openbot"];
const empties = formats.flatMap((f) => blanks.map((input) => [f, input]));
test.each(empties)("%s stdin %j exits 2 as empty", async (format, input) => {
  const r = await runCli([...add, `--format=${format}`, "--secret=-"], {
    stdin: { readAll: async () => input },
  });
  expect(r.code).toBe(2);
  expect(r.stderr).toMatch(/the secret from stdin is empty/);
  expect(r.stderr).not.toMatch(/must be whsec_|whitespace/);
  expect(posts).toEqual([]);
});

test("an empty secret file exits 2 naming the file", async () => {
  const file = join(mkdtempSync(join(tmpdir(), "sky-wh-")), "secret");
  writeFileSync(file, "\n");
  const r = await runCli([...add, "--format=standard", `--secret=@${file}`]);
  expect(r.code).toBe(2);
  expect(r.stderr).toContain(`the secret in ${file} is empty`);
  expect(posts).toEqual([]);
});

test("a secret given as the argument value is refused without echoing it", async () => {
  const r = await runCli([...add, "--format=standard", `--secret=${secret}`]);
  expect(r.code).toBe(2);
  expect(r.stderr + r.stdout).not.toContain(secret);
  expect(posts).toEqual([]);
});

test.each([
  ["a malformed secret", [...add, "--format=standard", "--secret=-"]],
  ["standard without a secret", [...add, "--format=standard"]],
  ["no --events", ["webhook", "add", "https://hooks.example.com/x"]],
  [
    "an unknown event type",
    ["webhook", "add", "https://x.test", "--events=nope"],
  ],
])("%s exits 2 and sends nothing", async (_, argv) => {
  const r = await runCli(argv, { stdin: { readAll: async () => "whsec_%%%" } });
  expect(r.code).toBe(2);
  expect(posts).toEqual([]);
});

test("an unknown --env exits 1 and sends nothing", async () => {
  const r = await runCli([...add, "--env=nope"]);
  expect(r.code).toBe(1);
  expect(posts).toEqual([]);
});

test("webhook list prints one line per webhook and delete removes one", async () => {
  const deleted: string[] = [];
  server.use(
    http.get(`${apiUrl}/v1/webhooks`, () =>
      HttpResponse.json({ data: [created] }),
    ),
    http.delete(`${apiUrl}/v1/webhooks/:id`, ({ params }) => {
      deleted.push(String(params.id));
      return new HttpResponse(null, { status: 204 });
    }),
  );
  const list = await runCli(["webhook", "list"]);
  expect(list.stdout).toBe(
    "whk_1 standard https://hooks.example.com/x run.waiting env_1\n",
  );
  const del = await runCli(["webhook", "delete", "whk_1"]);
  expect(del.code).toBe(0);
  expect(deleted).toEqual(["whk_1"]);
});

test("webhook list shows the last attempt, the failed streak and the failing flag", async () => {
  server.use(
    http.get(`${apiUrl}/v1/webhooks`, () =>
      HttpResponse.json({
        data: [
          {
            ...created,
            failing: true,
            failedStreak: 13,
            lastAttempt: {
              at: "2026-11-21T09:30:00.000Z",
              status: 401,
              error: null,
              attempt: 30,
            },
          },
          {
            ...created,
            id: "whk_2",
            failedStreak: 1,
            lastAttempt: {
              at: "2026-11-21T09:31:00.000Z",
              status: null,
              error: "timeout",
              attempt: 2,
            },
          },
          { ...created, id: "whk_3" },
        ],
      }),
    ),
  );
  const list = await runCli(["webhook", "list"]);
  expect(list.stdout).toBe(
    [
      "whk_1 standard https://hooks.example.com/x run.waiting env_1 | FAILING, last 401 at 2026-11-21T09:30:00.000Z (attempt 30), 13 failed in a row",
      "whk_2 standard https://hooks.example.com/x run.waiting env_1 | last timeout at 2026-11-21T09:31:00.000Z (attempt 2), 1 failed in a row",
      "whk_3 standard https://hooks.example.com/x run.waiting env_1",
      "",
    ].join("\n"),
  );
});

test("webhook list prints FAILING beside a last 2xx with no count when the streak is 0", async () => {
  server.use(
    http.get(`${apiUrl}/v1/webhooks`, () =>
      // a runner.warning give-up always flags, even after another type went through
      HttpResponse.json({
        data: [
          {
            ...created,
            failing: true,
            failedStreak: 0,
            lastAttempt: {
              at: "2026-11-21T09:30:00.000Z",
              status: 200,
              error: null,
              attempt: 1,
            },
          },
        ],
      }),
    ),
  );
  const list = await runCli(["webhook", "list"]);
  expect(list.stdout).toBe(
    "whk_1 standard https://hooks.example.com/x run.waiting env_1 | FAILING, last 200 at 2026-11-21T09:30:00.000Z (attempt 1)\n",
  );
});

const delivery = {
  id: 7,
  eventType: "run.finished",
  runId: "run_1",
  status: "failed",
  attempts: 30,
  lastStatus: 401,
  lastError: null,
  lastErrorKind: null,
  createdAt: "2026-11-20T09:00:00.000Z",
  lastAttemptAt: "2026-11-21T09:30:00.000Z",
  nextAttemptAt: null,
};

test("webhook deliveries prints one line per delivery and points at the next page", async () => {
  const queries: string[] = [];
  server.use(
    http.get(`${apiUrl}/v1/webhooks/whk_1/deliveries`, ({ request }) => {
      queries.push(new URL(request.url).search);
      return HttpResponse.json({
        data: [
          delivery,
          {
            ...delivery,
            id: 6,
            status: "pending",
            attempts: 2,
            lastStatus: null,
            lastError:
              "TypeError: fetch failed: connect ECONNREFUSED 10.0.0.1:443",
            lastErrorKind: "connection_refused",
          },
          // dropped after one attempt with no status; the line prints its error, not its kind
          {
            ...delivery,
            id: 5,
            eventType: "run.waiting",
            status: "failed",
            attempts: 1,
            lastStatus: null,
            lastError:
              "stale: request req_1 is closed, not sent; last: timed out after 30s",
            lastErrorKind: "timeout",
          },
        ],
        nextCursor: "5",
      });
    }),
  );
  const r = await runCli(["webhook", "deliveries", "whk_1", "--limit=3"]);
  expect(r.code).toBe(0);
  expect(queries).toEqual(["?limit=3"]);
  expect(r.stdout).toBe(
    [
      "2026-11-20T09:00:00.000Z failed run.finished run_1 attempts 30 last 401",
      "2026-11-20T09:00:00.000Z pending run.finished run_1 attempts 2 last connection_refused (TypeError: fetch failed: connect ECONNREFUSED 10.0.0.1:443)",
      "2026-11-20T09:00:00.000Z failed run.waiting run_1 attempts 1 stale: request req_1 is closed, not sent; last: timed out after 30s",
      "",
    ].join("\n"),
  );
  expect(r.stderr).toContain("--cursor=5");
  // the stale row's kind is set but unprinted: its line carries the error text instead
  expect(r.stdout).not.toContain("last timeout");
});

test("webhook deliveries refuses a bad id, limit or cursor with exit 2 and a stray flag elsewhere", async () => {
  const queries: string[] = [];
  server.use(
    http.get(`${apiUrl}/v1/webhooks/whk_1/deliveries`, ({ request }) => {
      queries.push(new URL(request.url).search);
      return HttpResponse.json({ data: [] });
    }),
  );
  // the bounds themselves are accepted
  expect(
    (await runCli(["webhook", "deliveries", "whk_1", "--limit=100"])).code,
  ).toBe(0);
  expect(
    (await runCli(["webhook", "deliveries", "whk_1", "--cursor=5"])).code,
  ).toBe(0);
  expect(queries).toEqual(["?limit=100", "?cursor=5"]);
  queries.length = 0;
  for (const args of [
    ["webhook", "deliveries"],
    ["webhook", "deliveries", "whk_1", "--limit=101"],
    ["webhook", "deliveries", "whk_1", "--limit=0"],
    ["webhook", "deliveries", "whk_1", "--limit=x"],
    ["webhook", "deliveries", "whk_1", "--cursor="],
    ["webhook", "list", "--limit=5"],
  ]) {
    expect((await runCli(args)).code).toBe(2);
  }
  // refused before any request
  expect(queries).toEqual([]);
});

test("--help documents webhook deliveries and the list summary", async () => {
  const r = await runCli(["--help"]);
  const text = r.stdout.replace(/\s+/g, " ");
  expect(text).toContain(
    "sky webhook deliveries <id> [--limit=<1-100>] [--cursor=<cursor>]",
  );
  expect(text).toContain(
    'webhook deliveries: the page {"data": [deliveries], "nextCursor"?: …}',
  );
  expect(text).toContain(
    '"| FAILING, last 503 at 2026-11-21T09:30:00.000Z (attempt 9), 13 failed in a row"',
  );
  expect(text).toContain(
    "a script reads lastAttempt, failedStreak and failing from --json",
  );
  expect(text).toContain(
    'A delivery dropped before its next attempt ends "[last <status>] stale: <why>" instead, with "; last: <error>" when its last attempt got no status.',
  );
  expect(text).toContain(
    "or when it is dropped (more than 6 hours after its event, or once its run.waiting request closed when its own last attempt didn't get a 429) with a failed attempt behind it and nothing of its type delivered since its last attempt; run.resumed, run.withdrawn, run.finished, run.stopped and run.failed are never dropped for age. A run.waiting delivery whose own last attempt got a 429 is not given up when its request closes before its 30th attempt. A short Retry-After can reach that 30th attempt first, and that give-up always sets FAILING; and once its event is more than 6 hours old it is dropped as aged, which gives up unless its type was delivered since its last attempt. A 429 that arrives after the 30-second timeout is recorded as a timeout, not a 429. A give-up on a runner.warning delivery always sets FAILING, as no warning can be sent about it; any other drop's give-up sets it only when nothing of any type was delivered since that attempt, so a delivery of another type between that attempt and the drop leaves FAILING off.",
  );
  expect(text).toContain(
    "FAILING can sit beside a last 2xx with no count after a runner.warning drop's give-up, which sets it even when another type went through since, as no warning can be sent about it.",
  );
  expect(text).toContain(
    'or "... [last <error kind> (<error>)]" when its last attempt got no response',
  );
});

test("webhook deliveries prints a dropped row's stale reason, after the status its last attempt kept", async () => {
  server.use(
    http.get(`${apiUrl}/v1/webhooks/whk_1/deliveries`, () =>
      HttpResponse.json({
        data: [
          {
            ...delivery,
            eventType: "claude.Message",
            attempts: 14,
            lastStatus: 503,
            lastError: "stale: event older than 6h, not sent",
            lastErrorKind: null,
          },
          {
            ...delivery,
            id: 6,
            eventType: "claude.Message",
            attempts: 0,
            lastStatus: null,
            lastError: "stale: event older than 6h, not sent",
            lastErrorKind: null,
            lastAttemptAt: null,
          },
        ],
      }),
    ),
  );
  const r = await runCli(["webhook", "deliveries", "whk_1"]);
  expect(r.code).toBe(0);
  expect(r.stdout).toBe(
    [
      "2026-11-20T09:00:00.000Z failed claude.Message run_1 attempts 14 last 503 stale: event older than 6h, not sent",
      "2026-11-20T09:00:00.000Z failed claude.Message run_1 attempts 0 stale: event older than 6h, not sent",
      "",
    ].join("\n"),
  );
});
