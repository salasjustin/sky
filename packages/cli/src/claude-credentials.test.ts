import { HttpResponse, http } from "msw";
import { expect, test } from "vitest";
import { server } from "../../../test/msw.js";
import { apiUrl, runCli } from "./testing.js";

const data = [
  {
    name: "default",
    kind: "subscription",
    provider: "claude",
    renewalDay: 17,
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
    position: 1,
    weightChangedAt: "2026-11-10T09:00:00.000Z",
  },
  {
    name: "personal",
    kind: "subscription",
    provider: "claude",
    renewalDay: null,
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
    position: 3,
    weightChangedAt: null,
  },
  {
    name: "ai-gateway",
    kind: "api-key",
    provider: "gateway",
    renewalDay: null,
    environments: [
      { id: "env_5", name: "codex-one" },
      { id: "env_6", name: "codex-two" },
    ],
    outOfCredit: false,
    limitedUntil: null,
    runsToday: 0,
    usage: null,
    poolEnvironments: [],
    weight: 20,
    position: 4,
    weightChangedAt: "2026-11-11T09:00:00.000Z",
  },
  {
    name: "api-key",
    kind: "api-key",
    provider: "claude",
    renewalDay: null,
    environments: [],
    outOfCredit: false,
    limitedUntil: null,
    runsToday: 1,
    usage: null,
    poolEnvironments: [],
    weight: null,
    position: 5,
    weightChangedAt: null,
  },
  {
    name: "api-key:backup",
    kind: "api-key",
    provider: "claude",
    renewalDay: null,
    environments: [],
    outOfCredit: true,
    limitedUntil: null,
    runsToday: 3,
    usage: null,
    poolEnvironments: [],
    weight: 30,
    position: 2,
    weightChangedAt: "2026-11-11T09:00:00.000Z",
  },
];

const listed = http.get(`${apiUrl}/v1/claude-credentials`, () =>
  HttpResponse.json({ data, exhaustFirst: true }),
);

test("claude-credentials prints the pool's exhaust-first state, then each credential in order with its position, name, kind, limit, runs today and env ids", async () => {
  server.use(listed);
  const r = await runCli(["claude-credentials"]);
  expect(r.code).toBe(0);
  expect(r.stdout).toBe(
    [
      "exhaust-first=on",
      "1 default subscription - 4 env_1 5h=42% 7d=10% env_4 weight=4 renews=17",
      "2 api-key:backup api-key out-of-credit 3 - - - - weight=30 -",
      "3 personal subscription limited-until=2026-11-12T10:20:00.000Z 2 env_2,env_3 - - - weight=1 -",
      "4 ai-gateway api-key - 0 env_5,env_6 - - - weight=20 -",
      "unranked api-key api-key - 1 - - - - - -",
      "",
    ].join("\n"),
  );
});

test("claude-credentials prints exhaust-first=off, and off when an older API sends no state", async () => {
  server.use(
    http.get(`${apiUrl}/v1/claude-credentials`, () =>
      HttpResponse.json({ data: [data[0]] }),
    ),
  );
  const r = await runCli(["claude-credentials"]);
  expect(r.stdout.split("\n")[0]).toBe("exhaust-first=off");
  const json = await runCli(["claude-credentials", "--json"]);
  expect(JSON.parse(json.stdout).exhaustFirst).toBe(false);
});

test("--json passes the list through with the pool's exhaustFirst", async () => {
  server.use(listed);
  const r = await runCli(["claude-credentials", "--json"]);
  // the shared schema fills in the account email an older server omits
  expect(JSON.parse(r.stdout)).toEqual({
    data: data.map((c) => ({ ...c, email: null })),
    exhaustFirst: true,
  });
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

test("renewal puts the day, --clear deletes it, and a day outside 1 to 31, a missing name or a stray --clear is a usage error", async () => {
  const sent: { method: string; path: string; body: unknown }[] = [];
  server.use(
    http.put(
      `${apiUrl}/v1/claude-credentials/:name/renewal`,
      async ({ request }) => {
        sent.push({
          method: "PUT",
          path: new URL(request.url).pathname,
          body: await request.json(),
        });
        return HttpResponse.json({ name: "api-key:backup", renewalDay: 18 });
      },
    ),
    http.delete(
      `${apiUrl}/v1/claude-credentials/:name/renewal`,
      ({ request }) => {
        sent.push({
          method: "DELETE",
          path: new URL(request.url).pathname,
          body: null,
        });
        return HttpResponse.json({ name: "api-key:backup", renewalDay: null });
      },
    ),
  );
  const set = await runCli([
    "claude-credentials",
    "renewal",
    "api-key:backup",
    "18",
  ]);
  expect(set.code).toBe(0);
  expect(set.stdout).toBe("api-key:backup: renews on day 18 of the month\n");
  const cleared = await runCli([
    "claude-credentials",
    "renewal",
    "api-key:backup",
    "--clear",
  ]);
  expect(cleared.code).toBe(0);
  expect(cleared.stdout).toBe("api-key:backup: renewal day cleared\n");
  expect(sent).toEqual([
    {
      method: "PUT",
      path: "/v1/claude-credentials/api-key%3Abackup/renewal",
      body: { day: 18 },
    },
    {
      method: "DELETE",
      path: "/v1/claude-credentials/api-key%3Abackup/renewal",
      body: null,
    },
  ]);
  for (const bad of [
    ["renewal", "work", "0"],
    ["renewal", "work", "32"],
    ["renewal", "work", "x"],
    ["renewal", "work"],
    ["renewal"],
    ["renewal", "work", "5", "--clear"],
    ["set-weight", "work", "5", "--clear"],
  ]) {
    expect((await runCli(["claude-credentials", ...bad])).code).toBe(2);
  }
  expect(sent).toHaveLength(2);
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

test("exhaust-first on|off puts the pool setting and prints the new state; --json prints the API's answer", async () => {
  const sent: unknown[] = [];
  server.use(
    http.put(`${apiUrl}/v1/claude-credentials/pool`, async ({ request }) => {
      const body = (await request.json()) as { exhaustFirst: boolean };
      sent.push(body);
      return HttpResponse.json({ exhaustFirst: body.exhaustFirst });
    }),
  );
  const on = await runCli(["claude-credentials", "exhaust-first", "on"]);
  expect(on.code).toBe(0);
  expect(on.stdout).toBe("exhaust-first: on\n");
  const off = await runCli(["claude-credentials", "exhaust-first", "off"]);
  expect(off.stdout).toBe("exhaust-first: off\n");
  const json = await runCli([
    "claude-credentials",
    "exhaust-first",
    "on",
    "--json",
  ]);
  expect(JSON.parse(json.stdout)).toEqual({ exhaustFirst: true });
  expect(sent).toEqual([
    { exhaustFirst: true },
    { exhaustFirst: false },
    { exhaustFirst: true },
  ]);
});

test("exhaust-first without on or off, or with more, is a usage error that sends nothing", async () => {
  let calls = 0;
  server.use(
    http.put(`${apiUrl}/v1/claude-credentials/pool`, () => {
      calls++;
      return HttpResponse.json({ exhaustFirst: true });
    }),
  );
  for (const args of [[], ["yes"], ["true"], ["ON"], ["on", "extra"]]) {
    const r = await runCli(["claude-credentials", "exhaust-first", ...args]);
    expect(r.code).toBe(2);
    expect(r.stderr).toContain("on or off");
  }
  expect(calls).toBe(0);
});

test("exhaust-first refused by the API is the CLI's failure", async () => {
  server.use(
    http.put(`${apiUrl}/v1/claude-credentials/pool`, () =>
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
  const r = await runCli(["claude-credentials", "exhaust-first", "on"]);
  expect(r.code).toBe(1);
  expect(r.stderr).toContain("only the admin key");
});

test("order puts the names, top first, and prints the order; --json prints the API's answer", async () => {
  const sent: unknown[] = [];
  server.use(
    http.put(`${apiUrl}/v1/claude-credentials/order`, async ({ request }) => {
      const body = (await request.json()) as { order: string[] };
      sent.push(body);
      return HttpResponse.json({ order: body.order });
    }),
  );
  const names = ["work", "default", "api-key:backup", "api-key"];
  const r = await runCli(["claude-credentials", "order", ...names]);
  expect(r.code).toBe(0);
  expect(r.stdout).toBe(
    "order: 1 work, 2 default, 3 api-key:backup, 4 api-key\n",
  );
  const json = await runCli([
    "claude-credentials",
    "order",
    ...names,
    "--json",
  ]);
  expect(JSON.parse(json.stdout)).toEqual({ order: names });
  expect(sent).toEqual([{ order: names }, { order: names }]);
});

test("order with no names, or a name twice, is a usage error that sends nothing", async () => {
  let calls = 0;
  server.use(
    http.put(`${apiUrl}/v1/claude-credentials/order`, () => {
      calls++;
      return HttpResponse.json({ order: [] });
    }),
  );
  const none = await runCli(["claude-credentials", "order"]);
  expect(none.code).toBe(2);
  expect(none.stderr).toContain("takes credentials top first");
  const twice = await runCli(["claude-credentials", "order", "a", "b", "a"]);
  expect(twice.code).toBe(2);
  expect(twice.stderr).toContain("names a more than once");
  expect(calls).toBe(0);
});

test("order the server answers invalid_order for fails with its reason and how to list the credentials", async () => {
  server.use(
    http.put(`${apiUrl}/v1/claude-credentials/order`, () =>
      HttpResponse.json(
        {
          error: {
            code: "invalid_order",
            message:
              'the order names "spare", which this server holds no credential for; it has: default, work, api-key',
          },
        },
        { status: 400 },
      ),
    ),
  );
  const r = await runCli(["claude-credentials", "order", "work", "default"]);
  expect(r.code).toBe(1);
  expect(r.stdout).toBe("");
  expect(r.stderr).toBe(
    [
      'sky: the order names "spare", which this server holds no credential for; it has: default, work, api-key (invalid_order)',
      "  sky claude-credentials order takes credentials top first, each once, as sky claude-credentials lists them",
      "",
    ].join("\n"),
  );
  const json = await runCli([
    "claude-credentials",
    "order",
    "work",
    "default",
    "--json",
  ]);
  expect(json.code).toBe(1);
  expect(json.stdout).toBe("");
  expect(JSON.parse(json.stderr).error.code).toBe("invalid_order");
});
