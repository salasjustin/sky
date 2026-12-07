import { HttpResponse, http } from "msw";
import { expect, test } from "vitest";
import { server } from "../../../test/msw.js";
import { apiUrl, runCli } from "./testing.js";

const data = [
  {
    name: "default",
    kind: "subscription",
    outOfCredit: false,
    environments: [{ id: "env_1", name: "web" }],
    limitedUntil: null,
    runsToday: 4,
    usage: {
      fiveHour: { utilization: 0.42, resetsAt: "2026-11-12T13:00:00.000Z" },
      sevenDay: { utilization: 0.1, resetsAt: null },
      probedAt: "2026-11-12T08:00:00.000Z",
    },
    poolEnvironments: [{ id: "env_4", name: "pooled" }],
    weight: 4,
    weightChangedAt: "2026-11-10T09:00:00.000Z",
  },
  {
    name: "personal",
    kind: "subscription",
    outOfCredit: false,
    environments: [
      { id: "env_2", name: "api" },
      { id: "env_3", name: "docs" },
    ],
    limitedUntil: "2026-11-12T10:20:00.000Z",
    runsToday: 2,
    usage: null,
    poolEnvironments: [],
    weight: 1,
    weightChangedAt: null,
  },
  {
    name: "api-key",
    kind: "api-key",
    environments: [],
    outOfCredit: false,
    limitedUntil: null,
    runsToday: 1,
    usage: null,
    poolEnvironments: [],
    weight: null,
    weightChangedAt: null,
  },
  {
    name: "api-key:backup",
    kind: "api-key",
    environments: [],
    outOfCredit: true,
    limitedUntil: null,
    runsToday: 3,
    usage: null,
    poolEnvironments: [],
    weight: null,
    weightChangedAt: null,
  },
];

const listed = http.get(`${apiUrl}/v1/claude-credentials`, () =>
  HttpResponse.json({ data }),
);

test("claude-credentials prints name, kind, limit, runs today and env ids per credential", async () => {
  server.use(listed);
  const r = await runCli(["claude-credentials"]);
  expect(r.code).toBe(0);
  expect(r.stdout).toBe(
    [
      "default subscription - 4 env_1 5h=42% 7d=10% env_4 weight=4",
      "personal subscription limited-until=2026-11-12T10:20:00.000Z 2 env_2,env_3 - - - weight=1",
      "api-key api-key - 1 - - - - -",
      "api-key:backup api-key out-of-credit 3 - - - - -",
      "",
    ].join("\n"),
  );
});

test("--json passes the list through", async () => {
  server.use(listed);
  const r = await runCli(["claude-credentials", "--json"]);
  expect(JSON.parse(r.stdout)).toEqual({ data });
});

test("a runs key's 403 is the CLI's failure", async () => {
  server.use(
    http.get(`${apiUrl}/v1/claude-credentials`, () =>
      HttpResponse.json(
        {
          error: {
            code: "forbidden",
            message: "only the admin key can do this",
          },
        },
        { status: 403 },
      ),
    ),
  );
  const r = await runCli(["claude-credentials"]);
  expect(r.code).toBe(1);
  expect(r.stderr).toContain("only the admin key");
});

test("an argument is a usage error", async () => {
  expect((await runCli(["claude-credentials", "extra"])).code).toBe(2);
  expect((await runCli(["claude-credentials", "clear-credit"])).code).toBe(2);
  expect(
    (await runCli(["claude-credentials", "clear-credit", "a", "b"])).code,
  ).toBe(2);
});

test("clear-credit posts the key's name, URL-encoded, and prints what it cleared", async () => {
  const paths: string[] = [];
  server.use(
    http.post(
      `${apiUrl}/v1/claude-credentials/:name/clear-credit`,
      ({ request }) => {
        paths.push(new URL(request.url).pathname);
        return HttpResponse.json({
          name: "api-key:backup",
          outOfCredit: false,
          wasOutOfCredit: true,
        });
      },
    ),
  );
  const r = await runCli([
    "claude-credentials",
    "clear-credit",
    "api-key:backup",
  ]);
  expect(r.code).toBe(0);
  expect(paths).toEqual([
    "/v1/claude-credentials/api-key%3Abackup/clear-credit",
  ]);
  expect(r.stdout).toBe("api-key:backup: out-of-credit mark cleared\n");
  const json = await runCli([
    "claude-credentials",
    "clear-credit",
    "backup",
    "--json",
  ]);
  expect(JSON.parse(json.stdout)).toEqual({
    name: "api-key:backup",
    outOfCredit: false,
    wasOutOfCredit: true,
  });
});

test("clear-credit on a key the server doesn't hold is the CLI's failure", async () => {
  server.use(
    http.post(`${apiUrl}/v1/claude-credentials/:name/clear-credit`, () =>
      HttpResponse.json(
        { error: { code: "not_found", message: "this server holds no key" } },
        { status: 404 },
      ),
    ),
  );
  const r = await runCli(["claude-credentials", "clear-credit", "nope"]);
  expect(r.code).toBe(1);
  expect(r.stderr).toContain("this server holds no key");
});

test("set-weight puts the weight and prints it; a weight outside 1 to 100 or not whole is a usage error", async () => {
  const sent: { path: string; body: unknown }[] = [];
  server.use(
    http.put(
      `${apiUrl}/v1/claude-credentials/:name/weight`,
      async ({ request }) => {
        sent.push({
          path: new URL(request.url).pathname,
          body: await request.json(),
        });
        return HttpResponse.json({ name: "work", weight: 4, wasSet: true });
      },
    ),
  );
  const r = await runCli(["claude-credentials", "set-weight", "work", "4"]);
  expect(r.code).toBe(0);
  expect(r.stdout).toBe("work: weight 4\n");
  expect(sent).toEqual([
    { path: "/v1/claude-credentials/work/weight", body: { weight: 4 } },
  ]);
  for (const bad of ["0", "101", "2.5", "x", "-1"]) {
    expect(
      (await runCli(["claude-credentials", "set-weight", "work", bad])).code,
    ).toBe(2);
  }
  expect(
    (await runCli(["claude-credentials", "set-weight", "work"])).code,
  ).toBe(2);
  expect(sent).toHaveLength(1);
});

test("set-weight accepts the bounds 1 and 100, and extra arguments are a usage error for set-weight and clear-weight", async () => {
  const sent: unknown[] = [];
  server.use(
    http.put(
      `${apiUrl}/v1/claude-credentials/:name/weight`,
      async ({ request }) => {
        sent.push(await request.json());
        return HttpResponse.json({ name: "work", weight: 1, wasSet: true });
      },
    ),
  );
  for (const weight of ["1", "100"]) {
    expect(
      (await runCli(["claude-credentials", "set-weight", "work", weight])).code,
    ).toBe(0);
  }
  expect(sent).toEqual([{ weight: 1 }, { weight: 100 }]);
  expect(
    (await runCli(["claude-credentials", "set-weight", "work", "4", "extra"]))
      .code,
  ).toBe(2);
  expect(
    (await runCli(["claude-credentials", "clear-weight", "work", "extra"]))
      .code,
  ).toBe(2);
  expect(sent).toHaveLength(2);
});

test("set-weight and clear-weight URL-encode the name, and set-weight --json prints the API's answer", async () => {
  const paths: string[] = [];
  server.use(
    http.put(`${apiUrl}/v1/claude-credentials/:name/weight`, ({ request }) => {
      paths.push(new URL(request.url).pathname);
      return HttpResponse.json({ name: "a:b", weight: 4, wasSet: true });
    }),
    http.delete(
      `${apiUrl}/v1/claude-credentials/:name/weight`,
      ({ request }) => {
        paths.push(new URL(request.url).pathname);
        return HttpResponse.json({ name: "a:b", weight: 1, wasSet: true });
      },
    ),
  );
  const set = await runCli([
    "claude-credentials",
    "set-weight",
    "a:b",
    "4",
    "--json",
  ]);
  expect(set.code).toBe(0);
  expect(JSON.parse(set.stdout)).toEqual({
    name: "a:b",
    weight: 4,
    wasSet: true,
  });
  await runCli(["claude-credentials", "clear-weight", "a:b"]);
  expect(paths).toEqual([
    "/v1/claude-credentials/a%3Ab/weight",
    "/v1/claude-credentials/a%3Ab/weight",
  ]);
});

test("clear-weight deletes the weight and says whether one was set", async () => {
  let wasSet = true;
  server.use(
    http.delete(`${apiUrl}/v1/claude-credentials/:name/weight`, () =>
      HttpResponse.json({ name: "work", weight: 1, wasSet }),
    ),
  );
  const r = await runCli(["claude-credentials", "clear-weight", "work"]);
  expect(r.code).toBe(0);
  expect(r.stdout).toBe("work: weight cleared, back to 1\n");
  wasSet = false;
  expect(
    (await runCli(["claude-credentials", "clear-weight", "work"])).stdout,
  ).toBe("work: had no weight set, so it counts as 1\n");
  expect((await runCli(["claude-credentials", "clear-weight"])).code).toBe(2);
});

test("set-weight on a name the server holds no subscription for is the CLI's failure", async () => {
  server.use(
    http.put(`${apiUrl}/v1/claude-credentials/:name/weight`, () =>
      HttpResponse.json(
        { error: { code: "not_found", message: "this server holds no sub" } },
        { status: 404 },
      ),
    ),
  );
  const r = await runCli(["claude-credentials", "set-weight", "nope", "2"]);
  expect(r.code).toBe(1);
  expect(r.stderr).toContain("this server holds no sub");
});

test("an unknown subcommand is a usage error", async () => {
  expect((await runCli(["claude-credentials", "reset"])).code).toBe(2);
});

test("a value in the API's answer never reaches the output: only the fields the CLI knows are read", async () => {
  server.use(
    http.get(`${apiUrl}/v1/claude-credentials`, () =>
      HttpResponse.json({
        data: [{ ...data[0], token: "sk-ant-oat01-should-never-print" }],
      }),
    ),
  );
  const r = await runCli(["claude-credentials"]);
  expect(r.stdout).not.toContain("should-never-print");
});
