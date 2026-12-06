// @vitest-environment happy-dom
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { mountApp } from "./app.js";

const KEY = "sky-secret-key-0123456789abcdef0123456789";

const json = (data: unknown, status = 200) =>
  new Response(JSON.stringify(data), {
    status,
    headers: { "content-type": "application/json" },
  });

const env = {
  id: "env_1",
  name: "web",
  repo: "o/r",
  status: "ready",
  runtime: null,
  claudeCredential: null,
  health: null,
};
const listed = {
  id: "agt_a",
  envId: "env_1",
  envName: "web",
  branch: "claude/agt_a",
  remoteBranch: null,
  createdAt: "2026-12-06T08:00:00.000Z",
  archivedAt: null,
  run: {
    id: "run_a",
    status: "waiting",
    state: "waiting_approval",
    createdAt: "2026-12-06T09:00:00.000Z",
    lastEventAt: "2026-12-06T09:30:00.000Z",
    endedAt: null,
    openRequests: 1,
  },
};

type Handler = (path: string, headers: Headers) => Response | undefined;
function fakeFetch(extra: Handler = () => undefined) {
  const calls: { path: string; headers: Headers }[] = [];
  const fn = vi.fn(
    async (input: string | URL | Request, init?: RequestInit) => {
      const path = String(input);
      const headers = new Headers(init?.headers);
      calls.push({ path, headers });
      const custom = extra(path, headers);
      if (custom) return custom;
      if (headers.get("authorization") !== `Bearer ${KEY}`)
        return json({ error: { code: "unauthorized", message: "no" } }, 401);
      if (path === "/v1/environments") return json({ data: [env] });
      if (path.startsWith("/v1/agents?")) return json({ data: [listed] });
      if (path === "/v1/agents/agt_a/runs")
        return json({
          data: [
            {
              id: "run_a",
              status: "waiting",
              summary: null,
              usage: null,
              error: null,
              claudeCredential: null,
              createdAt: listed.run.createdAt,
              compareUrl: null,
              rollup: null,
              pendingRequest: {
                kind: "approval",
                requestId: "req_1",
                toolName: "Bash",
                toolSummary: "ls",
              },
            },
          ],
        });
      if (path === "/v1/claude-credentials")
        return json({
          data: [
            {
              name: "work",
              kind: "subscription",
              limitedUntil: null,
              outOfCredit: false,
              runsToday: 1,
              weight: 1,
              usage: null,
            },
          ],
        });
      // the stream is down, so the page runs on its list reads
      return new Response("no", { status: 503 });
    },
  );
  return { fn: fn as unknown as typeof fetch, calls };
}

let root: HTMLElement;
let unmount: (() => void) | undefined;
beforeEach(() => {
  sessionStorage.clear();
  localStorage.clear();
  location.hash = "";
  root = document.createElement("div");
  document.body.replaceChildren(root);
});
afterEach(() => {
  unmount?.();
  unmount = undefined;
  vi.restoreAllMocks();
});

async function signIn(fetchFn: typeof fetch) {
  unmount = mountApp(root, { fetch: fetchFn, baseDelayMs: 5, pollMs: 50 });
  const input = root.querySelector("input[type=password]") as HTMLInputElement;
  input.value = KEY;
  root
    .querySelector("form")
    ?.dispatchEvent(new Event("submit", { cancelable: true }));
}

test("signing in keeps the key in sessionStorage only, never in localStorage, a cookie, the URL or the log, and sends it as a bearer on every /v1 call", async () => {
  const logs = vi.spyOn(console, "log");
  const warns = vi.spyOn(console, "warn");
  const errors = vi.spyOn(console, "error");
  const { fn, calls } = fakeFetch();
  await signIn(fn);
  await vi.waitFor(() =>
    expect(root.textContent).toContain("Needs attention (1)"),
  );
  expect(sessionStorage.getItem("sky.api-key")).toBe(KEY);
  expect(localStorage.length).toBe(0);
  expect(document.cookie).not.toContain(KEY);
  expect(location.href).not.toContain(KEY);
  expect(location.hash).not.toContain(KEY);
  expect(calls.length).toBeGreaterThan(0);
  for (const call of calls) {
    expect(call.path).not.toContain(KEY);
    expect(call.path.startsWith("/v1/")).toBe(true);
    expect(call.headers.get("authorization")).toBe(`Bearer ${KEY}`);
  }
  // the stream is asked for the same way, with a header an EventSource couldn't send
  expect(calls.some((c) => c.path === "/v1/stream")).toBe(true);
  for (const spy of [logs, warns, errors])
    expect(JSON.stringify(spy.mock.calls)).not.toContain(KEY);
  // the open request of the waiting agent was read from its run
  await vi.waitFor(() =>
    expect(root.textContent).toContain("sky approve agt_a req_1"),
  );
});

test("a key the API refuses is not stored, and says so", async () => {
  const { fn } = fakeFetch((_p, h) =>
    h.get("authorization") === `Bearer ${KEY}`
      ? undefined
      : json({ error: { code: "unauthorized", message: "no" } }, 401),
  );
  unmount = mountApp(root, { fetch: fn });
  (root.querySelector("input[type=password]") as HTMLInputElement).value =
    "wrong-key";
  root
    .querySelector("form")
    ?.dispatchEvent(new Event("submit", { cancelable: true }));
  await vi.waitFor(() => expect(root.textContent).toContain("not accepted"));
  expect(sessionStorage.length).toBe(0);
  expect(localStorage.length).toBe(0);
});

test("sign out clears the key and returns to the sign-in form", async () => {
  await signIn(fakeFetch().fn);
  await vi.waitFor(() => expect(root.textContent).toContain("Sign out"));
  const out = [...root.querySelectorAll("button")].find(
    (b) => b.textContent === "Sign out",
  );
  out?.click();
  expect(sessionStorage.length).toBe(0);
  expect(root.querySelector("input[type=password]")).not.toBeNull();
});

test("a section the key can't read says so in place, and the subscriptions panel is hidden for it", async () => {
  const { fn } = fakeFetch((path, h) =>
    h.get("authorization") === `Bearer ${KEY}` &&
    (path === "/v1/claude-credentials" || path === "/v1/environments")
      ? json({ error: { code: "forbidden", message: "no" } }, 403)
      : undefined,
  );
  await signIn(fn);
  await vi.waitFor(() =>
    expect(root.textContent).toContain(
      "Environments: not allowed for this key",
    ),
  );
  expect(root.querySelector("#subs")).toBeNull();
});

test("the subscriptions panel shows for a key that can read it", async () => {
  await signIn(fakeFetch().fn);
  await vi.waitFor(() => expect(root.querySelector("#subs")).not.toBeNull());
  expect(root.querySelector("#subs")?.textContent).toContain("work");
});

test("an agent id from the URL is encoded into every /v1 path, so it can't reach another route", async () => {
  const evil = "..%2F..%2Fadmin";
  const encoded = encodeURIComponent(evil);
  location.hash = `#/agent/${evil}/run_x`;
  const { fn, calls } = fakeFetch((path, h) =>
    h.get("authorization") === `Bearer ${KEY}` &&
    path === `/v1/agents/${encoded}/runs`
      ? json({
          data: [
            {
              id: "run_x",
              status: "running",
              summary: null,
              usage: null,
              error: null,
              claudeCredential: null,
              createdAt: "2026-12-06T09:00:00.000Z",
              compareUrl: null,
              rollup: null,
              pendingRequest: null,
            },
          ],
        })
      : undefined,
  );
  await signIn(fn);
  await vi.waitFor(() =>
    expect(
      calls.some((c) => c.path === `/v1/agents/${encoded}/runs/run_x/stream`),
    ).toBe(true),
  );
  const paths = calls.map((c) => c.path);
  expect(paths).toContain(`/v1/agents/${encoded}/runs`);
  for (const path of paths) {
    expect(path).not.toContain("/../");
    expect(path).not.toContain("..%2F");
    // the id stays one path segment, whatever it holds
    if (path.includes("%252F")) {
      expect(path.split("/")[3]).toBe(encoded);
    }
  }
});
