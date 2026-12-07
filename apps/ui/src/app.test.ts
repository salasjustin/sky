// @vitest-environment happy-dom
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { type AppDeps, mountApp } from "./app.js";
import { clock, clockSeconds } from "./time.js";

const KEY = "sky-secret-key-0123456789abcdef0123456789";
const NOW = new Date(2026, 11, 6, 10, 44, 12).getTime();
const MIN = 60_000;
const ago = (ms: number) => new Date(NOW - ms).toISOString();

const json = (data: unknown, status = 200) =>
  new Response(JSON.stringify(data), {
    status,
    headers: { "content-type": "application/json" },
  });

const MESSAGE =
  "Pia, design-system has waited 42 minutes on an approval. Please pick it up.";

type World = {
  weights: Record<string, number>;
  /** PUT answers: "ok" writes the weight, "fail" refuses it. */
  put: "ok" | "fail";
  /** Subscriptions whose PUT is refused, whatever `put` says. */
  failFor: Set<string>;
  down: boolean;
  deny: Set<string>;
  expire: boolean;
  gate: Promise<void> | undefined;
  agents: unknown[];
  envs: unknown[];
  /** Credentials answer 500 while set. */
  failCreds: boolean;
  /** When each weight was last set, by name. */
  changed: Record<string, string>;
  /** The account stream stays open and these write to it; none while it answers 503. */
  streamOn: boolean;
  pipes: { push: (text: string) => void; close: () => void }[];
};

function makeWorld(): World {
  return {
    weights: { "default (hi@)": 5, proton: 4, work: 3 },
    put: "ok",
    failFor: new Set(),
    down: false,
    deny: new Set(),
    expire: false,
    gate: undefined,
    envs,
    failCreds: false,
    changed: {},
    streamOn: false,
    pipes: [],
    agents: [
      {
        id: "agt_a",
        envId: "env_a",
        archivedAt: null,
        run: {
          id: "run_a",
          status: "waiting",
          state: "waiting_approval",
          createdAt: ago(90 * MIN),
          lastEventAt: ago(42 * MIN),
          endedAt: null,
        },
      },
      {
        id: "agt_b",
        envId: "env_b",
        archivedAt: null,
        run: {
          id: "run_b",
          status: "running",
          state: "running",
          createdAt: ago(80 * MIN),
          lastEventAt: ago(51 * MIN),
          endedAt: null,
        },
      },
    ],
  };
}

const envs = [
  {
    id: "env_a",
    name: "design-system",
    status: "ready",
    owner: "Pia",
    createdAt: ago(9e9),
  },
  {
    id: "env_b",
    name: "bg-app",
    status: "ready",
    owner: null,
    createdAt: ago(9e9),
  },
  {
    id: "env_c",
    name: "trail",
    status: "ready",
    owner: null,
    createdAt: ago(9e9),
  },
];

function credentials(w: World) {
  const sub = (name: string, limited: boolean) => ({
    name,
    kind: "subscription",
    limitedUntil: limited ? new Date(NOW + 60 * MIN).toISOString() : null,
    outOfCredit: false,
    weight: w.weights[name],
    weightChangedAt: w.changed[name] ?? null,
    usage: null,
  });
  return [
    sub("default (hi@)", false),
    sub("proton", false),
    sub("work", true),
    {
      name: "api",
      kind: "api-key",
      limitedUntil: null,
      outOfCredit: true,
      weight: null,
      usage: null,
    },
  ];
}

function fakeFetch(w: World) {
  const calls: {
    path: string;
    method: string;
    body: string | undefined;
    headers: Headers;
  }[] = [];
  const fn = vi.fn(
    async (input: string | URL | Request, init?: RequestInit) => {
      const path = String(input);
      const headers = new Headers(init?.headers);
      const method = init?.method ?? "GET";
      calls.push({
        path,
        method,
        body: init?.body as string | undefined,
        headers,
      });
      if (w.down) throw new TypeError("fetch failed");
      await w.gate;
      if (headers.get("authorization") !== `Bearer ${KEY}`)
        return json({ error: { code: "unauthorized", message: "no" } }, 401);
      if (w.expire)
        return json({ error: { code: "unauthorized", message: "no" } }, 401);
      if (w.deny.has(path.split("?")[0] ?? path))
        return json({ error: { code: "forbidden", message: "no" } }, 403);
      if (path === "/v1/environments") return json({ data: w.envs });
      if (path.startsWith("/v1/agents?")) return json({ data: w.agents });
      if (path === "/v1/claude-credentials")
        return w.failCreds
          ? json({ error: { code: "boom", message: "no" } }, 500)
          : json({ data: credentials(w) });
      if (path === "/v1/stream" && w.streamOn) {
        const enc = new TextEncoder();
        const body = new ReadableStream<Uint8Array>({
          start(c) {
            w.pipes.push({
              push: (text) => c.enqueue(enc.encode(text)),
              close: () => c.close(),
            });
          },
        });
        return new Response(body, {
          status: 200,
          headers: { "content-type": "text/event-stream" },
        });
      }
      const put = /^\/v1\/claude-credentials\/([^/]+)\/weight$/.exec(path);
      if (put && method === "PUT") {
        const name = decodeURIComponent(put[1] ?? "");
        if (w.put === "fail" || w.failFor.has(name))
          return json({ error: { code: "boom", message: "no" } }, 500);
        const { weight } = JSON.parse(String(init?.body)) as { weight: number };
        w.weights[name] = weight;
        return json({ name, weight, wasSet: true });
      }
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

const q = (selector: string) => root.querySelector<HTMLElement>(selector);
const text = () => root.textContent ?? "";
const key = (k: string) => q(`[data-key="${k}"]`);
const click = (k: string) => key(k)?.click();

function start(w: World, deps: AppDeps = {}) {
  const { fn, calls } = fakeFetch(w);
  unmount = mountApp(root, {
    fetch: fn,
    now: () => NOW,
    baseDelayMs: 5,
    pollMs: 40,
    ...deps,
  });
  return calls;
}

function signIn(w: World, deps: AppDeps = {}) {
  const calls = start(w, deps);
  (q("input[type=password]") as HTMLInputElement).value = KEY;
  q("form")?.dispatchEvent(new Event("submit", { cancelable: true }));
  return calls;
}

function signedIn(w: World, deps: AppDeps = {}) {
  sessionStorage.setItem("sky.api-key", KEY);
  return start(w, deps);
}

test("signing in keeps the key in sessionStorage only, never in localStorage, a cookie, the URL or the log, and sends it as a bearer on every /v1 call", async () => {
  const logs = vi.spyOn(console, "log");
  const warns = vi.spyOn(console, "warn");
  const errors = vi.spyOn(console, "error");
  const calls = signIn(makeWorld());
  await vi.waitFor(() => expect(text()).toContain("Waiting on the PM"));
  expect(sessionStorage.getItem("sky.api-key")).toBe(KEY);
  expect(localStorage.length).toBe(0);
  expect(document.cookie).not.toContain(KEY);
  expect(location.href).not.toContain(KEY);
  expect(location.hash).not.toContain(KEY);
  for (const call of calls) {
    expect(call.path).not.toContain(KEY);
    expect(call.path.startsWith("/v1/")).toBe(true);
    expect(call.headers.get("authorization")).toBe(`Bearer ${KEY}`);
  }
  // the stream is asked for the same way, with a header an EventSource couldn't send
  expect(calls.some((c) => c.path === "/v1/stream")).toBe(true);
  // the page shows the end of the key and never the key
  expect(text()).toContain(`Key ending ${KEY.slice(-4)}`);
  expect(text()).not.toContain(KEY);
  for (const spy of [logs, warns, errors])
    expect(JSON.stringify(spy.mock.calls)).not.toContain(KEY);
});

test("a key the API refuses is not stored, and the helper line says so", async () => {
  start(makeWorld());
  (q("input[type=password]") as HTMLInputElement).value = "wrong-key";
  q("form")?.dispatchEvent(new Event("submit", { cancelable: true }));
  await vi.waitFor(() =>
    expect(text()).toContain("That key was not accepted."),
  );
  expect(sessionStorage.length).toBe(0);
  expect(localStorage.length).toBe(0);
});

test("while the key is checked, the input and the button are disabled and the helper line says so", async () => {
  const w = makeWorld();
  let open: () => void = () => {};
  w.gate = new Promise((resolve) => {
    open = resolve;
  });
  signIn(w);
  await vi.waitFor(() => expect(text()).toContain("Checking the key"));
  expect(q("input")?.hasAttribute("disabled")).toBe(true);
  expect(q("button[type=submit]")?.hasAttribute("disabled")).toBe(true);
  open();
  await vi.waitFor(() => expect(text()).toContain("Waiting on the PM"));
});

test("sign out clears the key and returns to the sign-in form", async () => {
  signedIn(makeWorld());
  await vi.waitFor(() => expect(key("signout")).not.toBeNull());
  click("signout");
  expect(sessionStorage.length).toBe(0);
  expect(q("input[type=password]")).not.toBeNull();
});

test("a 401 mid-session returns to sign-in saying the key was refused", async () => {
  const w = makeWorld();
  signedIn(w);
  await vi.waitFor(() => expect(text()).toContain("Waiting on the PM"));
  w.expire = true;
  await vi.waitFor(() =>
    expect(text()).toContain("The key was refused. Sign in again."),
  );
  expect(q("input[type=password]")).not.toBeNull();
  expect(sessionStorage.length).toBe(0);
});

test("a key without access says so in place of the content, and a key that can't read credentials has no Subscriptions tab", async () => {
  const w = makeWorld();
  w.deny = new Set(["/v1/environments", "/v1/claude-credentials"]);
  signedIn(w);
  await vi.waitFor(() => expect(text()).toContain("Not allowed for this key"));
  expect(key("tab-subscriptions")).toBeNull();
  expect(q(".figs")).toBeNull();
});

test("the Environments tab carries the count of what needs attention, and so does the page title", async () => {
  signedIn(makeWorld());
  await vi.waitFor(() =>
    expect(key("tab-environments")?.textContent).toContain("2"),
  );
  expect(document.title).toBe("(2) Sky");
  expect(text()).toContain("Two environments need attention.");
  expect(text()).toContain(`Updated ${clockSeconds(NOW)}`);
  // waiting first, then stuck, then idle as a line of names
  const headings = [...root.querySelectorAll("h2")].map((e) => e.textContent);
  expect(headings.indexOf("Waiting on the PM")).toBeLessThan(
    headings.indexOf("Stuck"),
  );
  expect(q(".idle")?.textContent).toBe("Idletrail");
});

test("with nothing to attend to, the finding says so and the groups above Working are hidden", async () => {
  const w = makeWorld();
  w.agents = [];
  signedIn(w);
  await vi.waitFor(() => expect(text()).toContain("Nothing needs attention."));
  expect([...root.querySelectorAll(".gh")].map((e) => e.textContent)).toEqual(
    [],
  );
  expect(document.title).toBe("Sky");
});

test("Copy message puts the message on the clipboard, reads Copied with a check for about 2 seconds, then returns", async () => {
  const clipboard = { writeText: vi.fn(async (_: string) => {}) };
  signedIn(makeWorld(), { clipboard });
  await vi.waitFor(() => expect(key("copy-env_a")).not.toBeNull());
  expect(key("copy-env_a")?.textContent).toBe("Copy message");
  // the 2 seconds are the page's own timer, so it runs on a fake clock from here
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  try {
    click("copy-env_a");
    expect(clipboard.writeText).toHaveBeenCalledWith(MESSAGE);
    await vi.advanceTimersByTimeAsync(0);
    expect(key("copy-env_a")?.textContent).toBe("Copied");
    expect(key("copy-env_a")?.querySelector("svg")).not.toBeNull();
    // another item's button is untouched
    expect(key("copy-env_b")?.textContent).toBe("Copy message");
    await vi.advanceTimersByTimeAsync(1_900);
    expect(key("copy-env_a")?.textContent).toBe("Copied");
    await vi.advanceTimersByTimeAsync(200);
    expect(key("copy-env_a")?.textContent).toBe("Copy message");
  } finally {
    vi.useRealTimers();
  }
});

test("the message shown is the message copied, and without a PM it has no name", async () => {
  const clipboard = { writeText: vi.fn(async (_: string) => {}) };
  signedIn(makeWorld(), { clipboard });
  await vi.waitFor(() => expect(key("copy-env_b")).not.toBeNull());
  const shown = q('[data-msg="env_b"]')?.textContent;
  expect(shown).toBe(
    "The bg-app environment has made no progress for 51 minutes. Please take a look.",
  );
  click("copy-env_b");
  expect(clipboard.writeText).toHaveBeenCalledWith(shown);
  expect(q('[data-msg="env_a"]')?.textContent).toBe(MESSAGE);
  expect(q('[data-env="env_b"] .pm')?.textContent).toContain("Not set");
});

test.each([
  [false, "Press Ctrl+C to copy"],
  [true, "Press Cmd+C to copy"],
])(
  "without clipboard permission the message is selected and the page says how to copy it (mac: %s)",
  async (mac, hint) => {
    const clipboard = {
      writeText: vi.fn(async (_: string) => {
        throw new DOMException("denied", "NotAllowedError");
      }),
    };
    signedIn(makeWorld(), { clipboard, mac });
    await vi.waitFor(() => expect(key("copy-env_a")).not.toBeNull());
    click("copy-env_a");
    await vi.waitFor(() => expect(text()).toContain(hint));
    expect(key("copy-env_a")?.textContent).toBe("Copy message");
    expect(window.getSelection()?.toString()).toBe(MESSAGE);
  },
);

test("with no clipboard at all, it falls back the same way", async () => {
  signedIn(makeWorld(), { clipboard: undefined, mac: false });
  await vi.waitFor(() => expect(key("copy-env_a")).not.toBeNull());
  click("copy-env_a");
  await vi.waitFor(() => expect(text()).toContain("Press Ctrl+C to copy"));
});

test("the Subscriptions tab lists them in order, then the API key last with no weight", async () => {
  signedIn(makeWorld());
  await vi.waitFor(() => expect(key("tab-subscriptions")).not.toBeNull());
  click("tab-subscriptions");
  await vi.waitFor(() => expect(q(".sr-row.key")).not.toBeNull());
  const names = [...root.querySelectorAll(".sr-row[data-name]")].map((r) =>
    r.getAttribute("data-name"),
  );
  expect(names).toEqual(["default (hi@)", "proton", "work", "api"]);
  expect(q('[data-name="default (hi@)"]')?.textContent).toContain("Used first");
  expect(q('[data-name="work"]')?.textContent).toContain("Limited until");
  expect(q('[data-name="api"]')?.textContent).toContain("No weight");
  expect(q('[data-name="api"]')?.textContent).toContain("Out of credit");
  expect(text()).toContain("The default (hi@) subscription is used first.");
});

async function onSubscriptions(w: World) {
  location.hash = "#/subscriptions";
  const calls = signedIn(w);
  await vi.waitFor(() => expect(key("up-proton")).not.toBeNull());
  return calls;
}

const weightOf = (name: string) =>
  q(`[data-name="${name}"] output`)?.textContent;

test("the stepper edits a weight between 1 and 100, shows the old one, and the footer says what saving does", async () => {
  await onSubscriptions(makeWorld());
  click("up-proton");
  click("up-proton");
  expect(weightOf("proton")).toBe("6");
  expect(q('[data-name="proton"]')?.textContent).toContain("Was 4");
  expect(q('[data-name="proton"]')?.textContent).toContain("1st");
  expect(q('[data-name="proton"]')?.textContent).toContain("Was 2nd");
  expect(text()).toContain(
    "Saving makes the proton subscription first, then default (hi@).",
  );
  expect(key("save")?.textContent).toBe("Save weights");
  // back to the saved weight is no change at all
  click("down-proton");
  click("down-proton");
  expect(key("save")).toBeNull();
  for (let i = 0; i < 5; i++) click("down-work");
  expect(weightOf("work")).toBe("1");
  expect(key("down-work")?.hasAttribute("disabled")).toBe(true);
});

test("Use first sets the weight to the highest plus one and opens the edit, and the first row says Used first instead", async () => {
  await onSubscriptions(makeWorld());
  expect(key("first-default (hi@)")).toBeNull();
  click("first-proton");
  expect(weightOf("proton")).toBe("6");
  expect(q('[data-name="proton"]')?.textContent).toContain("Was 4");
  expect(q('[data-name="proton"]')?.textContent).toContain("Used first");
  expect(key("save")).not.toBeNull();
  click("cancel");
  expect(weightOf("proton")).toBe("4");
  expect(key("save")).toBeNull();
});

test("Use first stops at 100", async () => {
  const w = makeWorld();
  w.weights = { "default (hi@)": 100, proton: 4, work: 3 };
  await onSubscriptions(w);
  click("first-proton");
  expect(weightOf("proton")).toBe("100");
  click("cancel");
});

test("Use first from 99 is 100", async () => {
  const w = makeWorld();
  w.weights = { "default (hi@)": 99, proton: 4, work: 3 };
  await onSubscriptions(w);
  click("first-proton");
  expect(weightOf("proton")).toBe("100");
});

test("Save weights calls PUT once for each changed row and no other, then reads Saved at with the time", async () => {
  const w = makeWorld();
  const calls = await onSubscriptions(w);
  click("first-proton");
  click("save");
  await vi.waitFor(() => expect(text()).toContain(`Saved at ${clock(NOW)}`));
  const puts = calls.filter((c) => c.method === "PUT");
  expect(puts.map((c) => [c.path, c.body])).toEqual([
    ["/v1/claude-credentials/proton/weight", JSON.stringify({ weight: 6 })],
  ]);
  expect(puts[0]?.headers.get("authorization")).toBe(`Bearer ${KEY}`);
  expect(w.weights.proton).toBe(6);
  expect(key("save")).toBeNull();
  expect(text()).toContain("The proton subscription is used first.");
  expect(q('[data-name="proton"]')?.textContent).toContain("Used first");
});

test("several changed rows are one PUT each", async () => {
  const calls = await onSubscriptions(makeWorld());
  click("up-default (hi@)");
  click("down-work");
  click("save");
  await vi.waitFor(() => expect(text()).toContain("Saved at"));
  expect(
    calls
      .filter((c) => c.method === "PUT")
      .map((c) => c.path)
      .sort(),
  ).toEqual(
    [
      "/v1/claude-credentials/default%20(hi%40)/weight",
      "/v1/claude-credentials/work/weight",
    ].sort(),
  );
});

test("a failed save keeps the edits, says nothing changed, reads the server again, and Retry saves them", async () => {
  const w = makeWorld();
  const calls = await onSubscriptions(w);
  click("first-proton");
  w.put = "fail";
  const before = calls.filter(
    (c) => c.path === "/v1/claude-credentials",
  ).length;
  click("save");
  await vi.waitFor(() =>
    expect(text()).toContain(
      "Couldn't save the weights. Nothing changed, and default (hi@) still goes first.",
    ),
  );
  // the edit is still there, and the server was read again
  expect(weightOf("proton")).toBe("6");
  expect(key("save")?.textContent).toBe("Retry");
  expect(
    calls.filter((c) => c.path === "/v1/claude-credentials").length,
  ).toBeGreaterThan(before);
  expect(text()).not.toContain("Saved at");
  w.put = "ok";
  click("save");
  await vi.waitFor(() => expect(text()).toContain("Saved at"));
  expect(w.weights.proton).toBe(6);
});

test("when only some weights land, the page says how many, from what the server now holds", async () => {
  const w = makeWorld();
  await onSubscriptions(w);
  click("first-proton");
  click("down-work");
  w.failFor = new Set(["work"]);
  click("save");
  await vi.waitFor(() =>
    expect(text()).toContain(
      "Couldn't save every weight. 1 of 2 saved, and proton goes first now.",
    ),
  );
  // the one that landed is no longer an edit; the one that didn't still is
  expect(w.weights.proton).toBe(6);
  expect(weightOf("work")).toBe("2");
  expect(q('[data-name="proton"]')?.textContent).not.toContain("Was 4");
  expect(q('[data-name="work"]')?.textContent).toContain("Was 3");
});

test("a lost connection keeps what the page had, says when that was, and Retry now reads again at once", async () => {
  const w = makeWorld();
  signedIn(w);
  await vi.waitFor(() => expect(text()).toContain("Waiting on the PM"));
  w.down = true;
  await vi.waitFor(() => expect(text()).toContain("Offline"));
  expect(text()).toContain(
    `Lost the connection to Sky. This page shows what it had at ${clockSeconds(NOW)}.`,
  );
  expect(text()).toContain(`Last update ${clockSeconds(NOW)}`);
  // what it had is still there, with times as "since"
  expect(text()).toContain("design-system");
  expect(text()).toContain(
    `Waiting on an approval since ${clock(NOW - 42 * MIN)}`,
  );
  expect(text()).toContain(
    "Two environments needed attention at the last update.",
  );
  w.down = false;
  click("retry");
  await vi.waitFor(() => expect(text()).not.toContain("Offline"));
  expect(text()).toContain("Waiting on an approval, 42 minutes");
});

test("an unreachable API at the start shows the offline banner rather than a blank page", async () => {
  const w = makeWorld();
  w.down = true;
  signedIn(w);
  await vi.waitFor(() => expect(text()).toContain("Offline"));
  expect(text()).toContain("Could not reach Sky.");
});

const sse = (event: object, id = "1") =>
  `id: ${id}\ndata: ${JSON.stringify(event)}\n\n`;

test("a key that can't read subscriptions, opened on #/subscriptions, lands on Environments with the hash cleared", async () => {
  const w = makeWorld();
  w.deny = new Set(["/v1/claude-credentials"]);
  location.hash = "#/subscriptions";
  signedIn(w);
  await vi.waitFor(() => expect(q("h1")?.textContent).toBe("Environments"));
  expect(key("tab-subscriptions")).toBeNull();
  expect(location.hash).toBe("");
  expect(text()).not.toContain("Not allowed for this key");
});

test("signing out clears the hash, so the next key starts on Environments", async () => {
  location.hash = "#/subscriptions";
  signedIn(makeWorld());
  await vi.waitFor(() => expect(key("up-proton")).not.toBeNull());
  click("signout");
  expect(location.hash).toBe("");
  expect(q("input[type=password]")).not.toBeNull();
});

test("a failed credentials read on a #/subscriptions deep link shows an error with Retry, not Loading for good", async () => {
  const w = makeWorld();
  w.failCreds = true;
  location.hash = "#/subscriptions";
  signedIn(w);
  await vi.waitFor(() =>
    expect(text()).toContain("Could not read subscriptions."),
  );
  expect(text()).not.toContain("Loading subscriptions");
  w.failCreds = false;
  click("retry-read");
  await vi.waitFor(() => expect(key("up-proton")).not.toBeNull());
});

test("a failed run shows why, in plain words and never the code", async () => {
  const w = makeWorld();
  w.agents = [
    {
      id: "agt_c",
      envId: "env_c",
      archivedAt: null,
      run: {
        id: "run_c",
        status: "failed",
        state: "failed",
        createdAt: ago(70 * MIN),
        lastEventAt: ago(47 * MIN),
        endedAt: ago(47 * MIN),
        errorCode: "runner_killed",
      },
    },
  ];
  signedIn(w);
  const at = clock(NOW - 47 * MIN);
  await vi.waitFor(() =>
    expect(text()).toContain(`Failed at ${at}, out of memory`),
  );
  expect(text()).toContain(
    `The trail environment failed at ${at} because it ran out of memory. Please take a look.`,
  );
  expect(text()).not.toContain("runner_killed");
});

test("a provisioning failure shows the time the API gives, in the state, the message and the lane", async () => {
  const w = makeWorld();
  w.envs = [
    {
      id: "env_p",
      name: "raincheck-ph",
      status: "failed",
      owner: null,
      createdAt: ago(9e9),
      statusChangedAt: ago(24 * MIN),
    },
  ];
  w.agents = [];
  signedIn(w);
  const at = clock(NOW - 24 * MIN);
  await vi.waitFor(() =>
    expect(text()).toContain(`Provisioning failed at ${at}`),
  );
  expect(text()).toContain(
    `The raincheck-ph environment could not start its sprite at ${at}. Please take a look.`,
  );
  expect(q('[data-env="env_p"] .bar.fa')).not.toBeNull();
});

test("a failed save ends with Last saved at, from the newest time the server holds for a weight", async () => {
  const w = makeWorld();
  w.changed = {
    "default (hi@)": ago(120 * MIN),
    proton: ago(5 * MIN),
  };
  await onSubscriptions(w);
  click("first-proton");
  w.put = "fail";
  click("save");
  await vi.waitFor(() =>
    expect(text()).toContain(
      `Nothing changed, and default (hi@) still goes first. Last saved at ${clock(NOW - 5 * MIN)}.`,
    ),
  );
});

test("when the server can't be read back after a save, the page says so and keeps the edits", async () => {
  const w = makeWorld();
  await onSubscriptions(w);
  click("first-proton");
  w.failCreds = true;
  click("save");
  await vi.waitFor(() =>
    expect(text()).toContain(
      "Couldn't save the weights, and couldn't read them back, so what this page shows may be out of date.",
    ),
  );
  expect(weightOf("proton")).toBe("6");
  expect(text()).not.toContain("Saved at");
});

test("the stream: a frame moves an agent, and Updated follows the clock while the stream is open", async () => {
  const w = makeWorld();
  w.streamOn = true;
  let t = NOW;
  signedIn(w, { now: () => t });
  await vi.waitFor(() => expect(w.pipes.length).toBe(1));
  await vi.waitFor(() => expect(text()).toContain("Waiting on the PM"));
  expect(text()).not.toContain("Offline");
  // bg-app was stuck; its run asks for an approval, so it moves to the PM's group
  w.pipes[0]?.push(
    sse({
      id: "e1",
      agentId: "agt_b",
      environmentId: "env_b",
      runId: "run_b",
      ts: new Date(NOW).toISOString(),
      type: "run.waiting",
      payload: { request: { kind: "approval" } },
    }),
  );
  await vi.waitFor(() =>
    expect(text()).toContain("Waiting on an approval, less than a minute"),
  );
  expect(text()).not.toContain("No progress for 51 minutes");
  // five quiet seconds later the stream is still open, so the page knew it was current just now
  t += 5_000;
  await vi.waitFor(
    () => expect(q(".stamp")?.textContent).toBe(`Updated ${clockSeconds(t)}`),
    { timeout: 3_000 },
  );
});

test("the stream dropping with the API gone shows Offline with a countdown; the time freezes; Retry now recovers", async () => {
  const w = makeWorld();
  w.streamOn = true;
  let t = NOW;
  signedIn(w, { now: () => t, baseDelayMs: 20_000 });
  await vi.waitFor(() => expect(w.pipes.length).toBe(1));
  await vi.waitFor(() => expect(text()).toContain("Updated"));
  t += 7_000;
  w.down = true;
  w.pipes[0]?.close();
  await vi.waitFor(() => expect(text()).toContain("Offline"));
  // frozen at the moment the stream stopped being current
  expect(text()).toContain(
    `This page shows what it had at ${clockSeconds(NOW + 7_000)}.`,
  );
  expect(text()).toContain("Retrying in 20 seconds");
  t += 5_000;
  await vi.waitFor(() => expect(text()).toContain("Retrying in 15 seconds"), {
    timeout: 3_000,
  });
  w.down = false;
  click("retry");
  await vi.waitFor(() => expect(text()).not.toContain("Offline"));
  await vi.waitFor(() => expect(w.pipes.length).toBe(2));
});
