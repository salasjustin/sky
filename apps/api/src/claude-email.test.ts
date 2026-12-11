import { claudeAccountEmails, type Db, migrate, openDb } from "@sky/db";
import { HttpResponse, http } from "msw";
import { afterEach, beforeEach, expect, test } from "vitest";
import { server } from "../../../test/msw.js";
import {
  createAccountEmails,
  EMAIL_FOUND_TTL_MS,
  EMAIL_MISSING_TTL_MS,
  PROFILE_URL,
} from "./claude-email.js";
import type { Config } from "./config.js";
import { type LiveSignal, liveEvents } from "./live-events.js";
import { testConfig } from "./testing/sprites.js";

const WORK_TOKEN = "work-subscription-opaque-1";

let db: Db;
let lines: string[];
/** What the stand-in for Anthropic's profile endpoint was asked, by bearer token. */
let asked: { token: string | undefined; beta: string | null }[];

const answerProfile = (answer: (token: string) => Response) =>
  server.use(
    http.get(PROFILE_URL, ({ request }) => {
      const token = request.headers
        .get("authorization")
        ?.replace(/^Bearer /, "");
      asked.push({ token, beta: request.headers.get("anthropic-beta") });
      return answer(token ?? "");
    }),
  );

const profile = (email: string | undefined) =>
  HttpResponse.json({
    account: { uuid: "acc-1", ...(email && { email }) },
    organization: { uuid: "org-1" },
  });

const resolver = (over: Partial<Config> = {}) =>
  createAccountEmails({
    db,
    config: testConfig({ claudeOauthTokens: { work: WORK_TOKEN }, ...over }),
    log: (line) => lines.push(line),
  });

const cache = (credential: string, email: string | null, checkedAt: Date) =>
  db
    .insert(claudeAccountEmails)
    .values({ credential, email, checkedAt: checkedAt.toISOString() })
    .run();

const cached = (credential: string) =>
  db
    .select()
    .from(claudeAccountEmails)
    .all()
    .find((row) => row.credential === credential);

beforeEach(() => {
  db = openDb(":memory:");
  migrate(db);
  lines = [];
  asked = [];
});
afterEach(() => {
  db.$client.close();
});

test("a subscription's profile email is looked up in the background and cached", async () => {
  answerProfile(() => profile("work@example.com"));
  const emails = resolver();
  // nothing cached yet: the read answers at once, and the lookup runs behind it
  expect(emails.emailOf("work")).toBeNull();
  await emails.refresh("work");
  expect(emails.emailOf("work")).toBe("work@example.com");
  expect(asked).toEqual([{ token: WORK_TOKEN, beta: "oauth-2025-04-20" }]);
  expect(cached("work")).toMatchObject({ email: "work@example.com" });
});

test("a fresh cached email is served without asking again", async () => {
  answerProfile(() => profile("other@example.com"));
  cache("work", "work@example.com", new Date());
  const emails = resolver();
  expect(emails.emailOf("work")).toBe("work@example.com");
  await emails.refresh("work");
  expect(asked).toEqual([]);
});

test("an email cached a day ago is looked up again, and serves until the answer lands", async () => {
  answerProfile(() => profile("renamed@example.com"));
  cache(
    "work",
    "work@example.com",
    new Date(Date.now() - EMAIL_FOUND_TTL_MS - 1000),
  );
  const emails = resolver();
  expect(emails.emailOf("work")).toBe("work@example.com");
  await emails.refresh("work");
  expect(emails.emailOf("work")).toBe("renamed@example.com");
});

test("a token without the profile scope (401, 403) caches no email, and is asked again only after an hour", async () => {
  answerProfile(() =>
    HttpResponse.json(
      { type: "error", error: { type: "permission_error" } },
      { status: 403 },
    ),
  );
  const emails = resolver();
  await emails.refresh("work");
  expect(cached("work")).toMatchObject({ email: null });
  await emails.refresh("work");
  expect(asked).toHaveLength(1);
  const anHourOn = new Date(Date.now() + EMAIL_MISSING_TTL_MS + 1000);
  await emails.refresh("work", anHourOn);
  expect(asked).toHaveLength(2);
});

test("a 401 replaces an email found before: the token no longer reads that account", async () => {
  answerProfile(() => new HttpResponse(null, { status: 401 }));
  const stale = new Date(Date.now() - EMAIL_FOUND_TTL_MS - 1000);
  cache("work", "work@example.com", stale);
  const emails = resolver();
  await emails.refresh("work");
  expect(emails.emailOf("work")).toBeNull();
});

test("a failed lookup keeps the email found before and records the attempt, never naming the token", async () => {
  answerProfile(() => new HttpResponse("upstream down", { status: 502 }));
  const stale = new Date(Date.now() - EMAIL_FOUND_TTL_MS - 1000);
  cache("work", "work@example.com", stale);
  const emails = resolver();
  await emails.refresh("work");
  expect(emails.emailOf("work")).toBe("work@example.com");
  expect(Date.parse(cached("work")?.checkedAt ?? "")).toBeGreaterThan(
    stale.getTime(),
  );
  expect(lines.join("\n")).toContain("work");
  expect(lines.join("\n")).not.toContain(WORK_TOKEN);
});

test("an answer without an email caches none", async () => {
  answerProfile(() => profile(undefined));
  const emails = resolver();
  await emails.refresh("work");
  expect(cached("work")).toMatchObject({ email: null });
});

test("a lookup that stores a new or changed email publishes the credentials change; one that changes nothing doesn't", async () => {
  const signals: LiveSignal[] = [];
  const unsubscribe = liveEvents.subscribe((s) => signals.push(s));
  try {
    let email = "work@example.com";
    answerProfile(() => profile(email));
    const emails = resolver();
    await emails.refresh("work");
    expect(signals).toEqual([{ kind: "credentials", reason: "email" }]);

    const stale = new Date(Date.now() - EMAIL_FOUND_TTL_MS - 1000);
    db.update(claudeAccountEmails)
      .set({ checkedAt: stale.toISOString() })
      .run();
    await emails.refresh("work");
    expect(signals).toHaveLength(1);

    email = "moved@example.com";
    db.update(claudeAccountEmails)
      .set({ checkedAt: stale.toISOString() })
      .run();
    await emails.refresh("work");
    expect(signals).toHaveLength(2);
  } finally {
    unsubscribe();
  }
});

test("a failed lookup publishes nothing", async () => {
  const signals: LiveSignal[] = [];
  const unsubscribe = liveEvents.subscribe((s) => signals.push(s));
  try {
    answerProfile(() => new HttpResponse("upstream down", { status: 502 }));
    await resolver().refresh("work");
    expect(signals).toEqual([]);
  } finally {
    unsubscribe();
  }
});

test("lookups for one subscription share one request", async () => {
  answerProfile(() => profile("work@example.com"));
  const emails = resolver();
  await Promise.all([emails.refresh("work"), emails.refresh("work")]);
  expect(asked).toHaveLength(1);
});

test("an email set in the env wins over the cache and is never looked up", async () => {
  answerProfile(() => profile("looked-up@example.com"));
  cache("work", "cached@example.com", new Date());
  const emails = resolver({
    accountEmails: { work: "set@example.com", default: "me@example.com" },
  });
  expect(emails.emailOf("work")).toBe("set@example.com");
  expect(emails.emailOf("default")).toBe("me@example.com");
  await emails.refresh("work");
  await emails.refresh("default");
  expect(asked).toEqual([]);
});

test("the default subscription is looked up with CLAUDE_CODE_OAUTH_TOKEN", async () => {
  answerProfile(() => profile("me@example.com"));
  const emails = resolver();
  await emails.refresh("default");
  expect(asked[0]?.token).toBe(testConfig().claudeOauthToken);
  expect(emails.emailOf("default")).toBe("me@example.com");
});

test("an API key's email is only ever the one set in the env", async () => {
  answerProfile(() => profile("never@example.com"));
  const emails = resolver({
    anthropicApiKey: "key-opaque",
    anthropicApiKeys: { backup: "backup-opaque", spare: "spare-opaque" },
    accountEmails: {
      "api-key": "billing@example.com",
      "api-key:backup": "backup@example.com",
    },
  });
  expect(emails.emailOf("api-key")).toBe("billing@example.com");
  expect(emails.emailOf("api-key:backup")).toBe("backup@example.com");
  expect(emails.emailOf("api-key:spare")).toBeNull();
  await emails.refresh("api-key:spare");
  expect(asked).toEqual([]);
});

test("a profile lookup that gets no answer is a failure: the attempt is recorded and the log names the credential, not the token", async () => {
  answerProfile(() => HttpResponse.error());
  const emails = resolver();
  await emails.refresh("work");
  expect(cached("work")).toMatchObject({ email: null });
  expect(lines).toHaveLength(1);
  expect(lines[0]).toContain("no answer from the profile lookup");
  expect(lines[0]).toContain("work");
  expect(lines[0]).not.toContain(WORK_TOKEN);
});

test("a 200 that is not JSON is a failure that caches no email", async () => {
  answerProfile(
    () => new HttpResponse("<html>gateway</html>", { status: 200 }),
  );
  const emails = resolver();
  await emails.refresh("work");
  expect(emails.emailOf("work")).toBeNull();
  expect(cached("work")).toMatchObject({ email: null });
  expect(lines.join("\n")).toContain("answered with no JSON");
});

test("a failure with nothing cached records the attempt, and the next lookup waits the missing-email hour", async () => {
  answerProfile(() => new HttpResponse("upstream down", { status: 502 }));
  const emails = resolver();
  await emails.refresh("work");
  expect(cached("work")).toMatchObject({ email: null });
  await emails.refresh(
    "work",
    new Date(Date.now() + EMAIL_MISSING_TTL_MS - 60_000),
  );
  expect(asked).toHaveLength(1);
  await emails.refresh(
    "work",
    new Date(Date.now() + EMAIL_MISSING_TTL_MS + 60_000),
  );
  expect(asked).toHaveLength(2);
});

test("a failed lookup frees its slot, so a later refresh asks again", async () => {
  let up = false;
  answerProfile(() =>
    up
      ? profile("work@example.com")
      : new HttpResponse("upstream down", { status: 502 }),
  );
  const emails = resolver();
  await emails.refresh("work");
  up = true;
  await emails.refresh(
    "work",
    new Date(Date.now() + EMAIL_MISSING_TTL_MS + 60_000),
  );
  expect(asked).toHaveLength(2);
  expect(emails.emailOf("work")).toBe("work@example.com");
});

test("a subscription with no token starts no lookup and caches nothing", async () => {
  answerProfile(() => profile("work@example.com"));
  const emails = resolver({ claudeOauthTokens: {} });
  expect(emails.emailOf("work")).toBeNull();
  await emails.refresh("work");
  expect(asked).toEqual([]);
  expect(cached("work")).toBeUndefined();
});
