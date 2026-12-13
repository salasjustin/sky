// @vitest-environment happy-dom
import {
  afterEach,
  beforeEach,
  expect,
  onTestFinished,
  test,
  vi,
} from "vitest";
import { type AppDeps, mountApp } from "./app.js";
import { watchStyleAttribute } from "./csp.testing.js";
import { clock } from "./time.js";

const KEY = "sky-secret-key-0123456789abcdef0123456789";
const NOW = new Date(2026, 11, 6, 10, 44, 12).getTime();
const MIN = 60_000;
const ago = (min: number) => new Date(NOW - min * MIN).toISOString();

const json = (data: unknown, status = 200) =>
  new Response(JSON.stringify(data), {
    status,
    headers: { "content-type": "application/json" },
  });

const MESSAGE =
  "Pia, design-system has waited 42 minutes on an approval. Please pick it up.";

type Pipe = { push: (text: string) => void; close: () => void };

type World = {
  order: string[];
  exhaustFirst: boolean;
  /** Order and pool writes answer 500 while set. */
  failWrites: boolean;
  /** When set, the next order write waits for this promise before it lands. */
  holdNext: Promise<void> | undefined;
  /** After an order write lands, the server holds this order instead, as if another admin saved in the gap. */
  rewriteAfterPut: string[] | undefined;
  down: boolean;
  deny: Set<string>;
  expire: boolean;
  gate: Promise<void> | undefined;
  agents: unknown[];
  envs: unknown[];
  lanes: unknown[];
  failCreds: boolean;
  /** Environment writes answer 500 while set. */
  failEnvWrite: boolean;
  streamOn: boolean;
  pipes: Pipe[];
  /** What `GET /v1/environments/:id/building` answers; a throw is a 500, a `TypeError` the network failing, a thrown `Response` that response. */
  building?: (id: string, wait: boolean) => unknown;
};

const envs = [
  {
    id: "env_a",
    name: "design-system",
    status: "ready",
    owner: "Pia",
    createdAt: ago(9e5),
  },
  {
    id: "env_b",
    name: "bg-app",
    status: "ready",
    owner: null,
    createdAt: ago(9e5),
  },
  {
    id: "env_c",
    name: "trail",
    status: "ready",
    owner: null,
    createdAt: ago(9e5),
  },
];

function makeWorld(): World {
  return {
    order: ["default (hi@)", "proton", "work", "api-key"],
    exhaustFirst: true,
    failWrites: false,
    holdNext: undefined,
    rewriteAfterPut: undefined,
    down: false,
    deny: new Set(),
    expire: false,
    gate: undefined,
    envs,
    lanes: [],
    failCreds: false,
    failEnvWrite: false,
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
          createdAt: ago(90),
          lastEventAt: ago(42),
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
          createdAt: ago(80),
          lastEventAt: ago(51),
          endedAt: null,
        },
      },
    ],
  };
}

const INFO: Record<string, object> = {
  "default (hi@)": {
    kind: "subscription",
    email: "justin@better.giving",
    limitedUntil: null,
    usage: {
      fiveHour: {
        utilization: 0.63,
        resetsAt: new Date(NOW + 160 * MIN).toISOString(),
      },
      sevenDay: {
        utilization: 0.41,
        resetsAt: new Date(NOW + 3 * 24 * 60 * MIN).toISOString(),
      },
    },
  },
  default: {
    kind: "subscription",
    email: "hi@justinsalas.dev",
    limitedUntil: null,
    usage: null,
  },
  proton: { kind: "subscription", limitedUntil: null, usage: null },
  work: {
    kind: "subscription",
    limitedUntil: new Date(NOW + 700 * MIN).toISOString(),
    usage: null,
  },
  "api-key": {
    kind: "api-key",
    limitedUntil: null,
    outOfCredit: true,
    usage: null,
  },
};

const credentials = (w: World) =>
  w.order.map((name, i) => ({
    name,
    email: null,
    outOfCredit: false,
    ...INFO[name],
    position: i + 1,
  }));

type Call = {
  path: string;
  method: string;
  body: string | undefined;
  headers: Headers;
};

function fakeFetch(w: World) {
  const calls: Call[] = [];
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
      if (path.startsWith("/v1/environments/") && method === "PATCH") {
        if (w.failEnvWrite)
          return json({ error: { code: "boom", message: "no" } }, 500);
        const id = decodeURIComponent(path.slice("/v1/environments/".length));
        const patch = JSON.parse(String(init?.body)) as Record<string, unknown>;
        if (patch.claudeCredential === "default") patch.claudeCredential = null;
        const at = (w.envs as { id: string }[]).findIndex((e) => e.id === id);
        const row = { ...(w.envs[at] as object), ...patch };
        w.envs = w.envs.map((e, i) => (i === at ? row : e));
        return json(row);
      }
      const building =
        /^\/v1\/environments\/([^/]+)\/building\?wait=(true|false)(&refresh=true)?$/.exec(
          path,
        );
      if (building && w.building) {
        try {
          return json(
            await w.building(
              decodeURIComponent(building[1] ?? ""),
              building[2] === "true",
            ),
          );
        } catch (e) {
          if (e instanceof Response) return e;
          if (e instanceof TypeError) throw e;
          return json({ error: { code: "boom", message: "no" } }, 500);
        }
      }
      if (path.startsWith("/v1/agents?")) return json({ data: w.agents });
      if (path === "/v1/lanes") return json({ data: w.lanes });
      if (path === "/v1/claude-credentials")
        return w.failCreds
          ? json({ error: { code: "boom", message: "no" } }, 500)
          : json({ data: credentials(w), exhaustFirst: w.exhaustFirst });
      if (path === "/v1/claude-credentials/order" && method === "PUT") {
        const held = w.holdNext;
        w.holdNext = undefined;
        await held;
        if (w.failWrites)
          return json({ error: { code: "boom", message: "no" } }, 500);
        const { order } = JSON.parse(String(init?.body)) as { order: string[] };
        w.order = w.rewriteAfterPut ?? order;
        return json({ order });
      }
      if (path === "/v1/claude-credentials/pool" && method === "PUT") {
        if (w.failWrites)
          return json({ error: { code: "boom", message: "no" } }, 500);
        const { exhaustFirst } = JSON.parse(String(init?.body)) as {
          exhaustFirst: boolean;
        };
        w.exhaustFirst = exhaustFirst;
        return json({ exhaustFirst });
      }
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
  vi.useRealTimers();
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

// sign-in and the key ---------------------------------------------------------

test("signing in keeps the key in sessionStorage only, never in localStorage, a cookie, the URL or the log, and sends it as a bearer on every /v1 call", async () => {
  const logs = vi.spyOn(console, "log");
  const warns = vi.spyOn(console, "warn");
  const errors = vi.spyOn(console, "error");
  const calls = signIn(makeWorld());
  await vi.waitFor(() => expect(text()).toContain("Idle"));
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
  await vi.waitFor(() => expect(text()).toContain("Idle"));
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
  await vi.waitFor(() => expect(text()).toContain("Idle"));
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
});

// environments ----------------------------------------------------------------

test("the home screen counts what is blocked in the pills, the Environments tab and the page title, under a hidden heading", async () => {
  signedIn(makeWorld());
  await vi.waitFor(() =>
    expect(key("tab-environments")?.textContent).toContain("2"),
  );
  expect(document.title).toBe("(2) Sky");
  expect(q("h1")?.textContent).toBe("Environments");
  expect(q("h1")?.className).toBe("sr");
  expect(
    [...root.querySelectorAll(".strip .pill")].map((p) => p.textContent),
  ).toEqual(["Blocked2", "Running0", "Idle1"]);
  expect(key("pill-blocked")?.className).toBe("pill hot");
  expect(q(".stamp")).toBeNull();
  const labels = [...root.querySelectorAll(".gl")].map((e) => e.textContent);
  expect(labels).toEqual(["Idle"]);
  // blocked first: the PM's wait, then the stall
  expect(
    [...root.querySelectorAll("[data-env]")].map((r) =>
      r.getAttribute("data-env"),
    ),
  ).toEqual(["env_a", "env_b"]);
});

test("with nothing to attend to, Blocked reads 0 in a tint pill and no blocked rows show", async () => {
  const w = makeWorld();
  w.agents = [];
  signedIn(w);
  await vi.waitFor(() =>
    expect(key("pill-blocked")?.textContent).toBe("Blocked0"),
  );
  expect(key("pill-blocked")?.className).toBe("pill");
  expect(root.querySelectorAll("[data-env]")).toHaveLength(0);
  expect(document.title).toBe("Sky");
});

test("a failed run shows why in plain words and never the code", async () => {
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
        createdAt: ago(70),
        lastEventAt: ago(27),
        endedAt: ago(27),
        errorCode: "runner_killed",
      },
    },
  ];
  signedIn(w);
  await vi.waitFor(() => expect(text()).toContain("Ran out of memory"));
  expect(q('[data-env="env_c"] .st b')?.textContent).toBe("Failed");
  expect(text()).not.toContain("runner_killed");
});

test("a provisioning failure shows the time the API gives, as a failed mark in the lane", async () => {
  const w = makeWorld();
  w.envs = [
    {
      id: "env_p",
      name: "raincheck-ph",
      status: "failed",
      owner: null,
      createdAt: ago(9e5),
      statusChangedAt: ago(18),
    },
  ];
  w.agents = [];
  signedIn(w);
  await vi.waitFor(() => expect(text()).toContain("Provisioning failed"));
  expect(q('[data-env="env_p"] .for')?.textContent).toBe("18 min");
  expect(q('[data-env="env_p"] .b.fail')).not.toBeNull();
});

test("the lane draws the runs the history lists as hollow bars before the current one", async () => {
  const w = makeWorld();
  w.lanes = [
    {
      environmentId: "env_a",
      runs: [
        {
          runId: "run_old",
          agentId: "agt_a",
          startedAt: ago(220),
          endedAt: ago(180),
          outcome: "finished",
          errorCode: null,
          waitingSince: null,
        },
      ],
    },
  ];
  signedIn(w);
  await vi.waitFor(() =>
    expect(q('[data-env="env_a"] .b.past')).not.toBeNull(),
  );
  const bars = [...root.querySelectorAll('[data-env="env_a"] .b')].map(
    (b) => b.className,
  );
  expect(bars).toEqual(["b past", "b run", "b wait"]);
});

test("a server without the lanes route still draws each latest run", async () => {
  const w = makeWorld();
  w.deny = new Set(["/v1/lanes"]);
  signedIn(w);
  await vi.waitFor(() => expect(q('[data-env="env_a"] .b.run')).not.toBeNull());
  expect(q('[data-env="env_a"] .b.past')).toBeNull();
});

// copy message ----------------------------------------------------------------

test("Copy message puts the message on the clipboard, reads Copied with a check for about 2 seconds, then returns", async () => {
  const clipboard = { writeText: vi.fn(async (_: string) => {}) };
  signedIn(makeWorld(), { clipboard });
  await vi.waitFor(() => expect(key("copy-env_a")).not.toBeNull());
  expect(key("copy-env_a")?.textContent).toBe("Copy message");
  // the 2 seconds are the page's own timer, so it runs on a fake clock from here
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  click("copy-env_a");
  expect(clipboard.writeText).toHaveBeenCalledWith(MESSAGE);
  await vi.advanceTimersByTimeAsync(0);
  expect(key("copy-env_a")?.textContent).toBe("Copied");
  expect(key("copy-env_a")?.querySelector("svg")).not.toBeNull();
  expect(key("copy-env_a")?.className).toBe("btn ok");
  // another item's button is untouched
  expect(key("copy-env_b")?.textContent).toBe("Copy message");
  await vi.advanceTimersByTimeAsync(1_900);
  expect(key("copy-env_a")?.textContent).toBe("Copied");
  await vi.advanceTimersByTimeAsync(200);
  expect(key("copy-env_a")?.textContent).toBe("Copy message");
});

test("without a PM the message has no name", async () => {
  const clipboard = { writeText: vi.fn(async (_: string) => {}) };
  signedIn(makeWorld(), { clipboard });
  await vi.waitFor(() => expect(key("copy-env_b")).not.toBeNull());
  click("copy-env_b");
  expect(clipboard.writeText).toHaveBeenCalledWith(
    "The bg-app environment has made no progress for 51 minutes. Please take a look.",
  );
  expect(q('[data-env="env_b"] .pm')?.textContent).toBe("Not set");
});

test.each([
  [false, "Press Ctrl+C to copy"],
  [true, "Press Cmd+C to copy"],
])(
  "without clipboard permission the message is shown and selected, and the page says how to copy it (mac: %s)",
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
    expect(q('[data-msg="env_a"]')?.textContent).toBe(MESSAGE);
    expect(window.getSelection()?.toString()).toBe(MESSAGE);
    expect(key("copy-env_a")?.textContent).toBe("Copy message");
  },
);

test("with no clipboard at all, it falls back the same way", async () => {
  signedIn(makeWorld(), { clipboard: undefined, mac: false });
  await vi.waitFor(() => expect(key("copy-env_a")).not.toBeNull());
  click("copy-env_a");
  await vi.waitFor(() => expect(text()).toContain("Press Ctrl+C to copy"));
});

// subscriptions ---------------------------------------------------------------

async function onSubscriptions(w: World, deps: AppDeps = {}) {
  location.hash = "#/subscriptions";
  const calls = signedIn(w, deps);
  await vi.waitFor(() => expect(key("grip-proton")).not.toBeNull());
  return calls;
}

const rowNames = () =>
  [...root.querySelectorAll(".srow")].map((r) => r.getAttribute("data-name"));
const grip = (name: string) => key(`grip-${name}`) as HTMLElement;
const press = (name: string, k: string) =>
  grip(name).dispatchEvent(
    new KeyboardEvent("keydown", { key: k, bubbles: true, cancelable: true }),
  );
const orderPuts = (calls: Call[]) =>
  calls
    .filter((c) => c.path === "/v1/claude-credentials/order")
    .map((c) => JSON.parse(String(c.body)).order);

/** Lifts a row with the keyboard, moves it up by `steps`, and drops it. */
function moveUp(name: string, steps: number) {
  grip(name).focus();
  press(name, " ");
  for (let i = 0; i < steps; i++) press(name, "ArrowUp");
  press(name, " ");
}

test("the Subscriptions tab lists every credential in the order Sky uses them, the API key too, with no weight anywhere", async () => {
  signedIn(makeWorld());
  await vi.waitFor(() => expect(key("tab-subscriptions")).not.toBeNull());
  click("tab-subscriptions");
  await vi.waitFor(() => expect(rowNames()).toHaveLength(4));
  expect(rowNames()).toEqual(["default (hi@)", "proton", "work", "api-key"]);
  // the first row says which is used first, so the heading is for a reader only
  expect(q("h1")?.textContent).toBe("Subscriptions");
  expect(q("h1")?.className).toBe("sr");
  expect(q('[data-name="default (hi@)"] .nm')?.textContent).toBe(
    "justin@better.giving",
  );
  expect(q('[data-name="work"] .stt b')?.textContent).toBe("Limited");
  expect(q('[data-name="api-key"]')?.textContent).toContain("Out of credit");
  expect(text()).not.toMatch(/Weight|1st|2nd|Save weights|Use first/);
  expect(grip("proton").getAttribute("aria-label")).toBe(
    "Move proton, position 2 of 4",
  );
});

test("every row starts closed, opens on its toggle with aria-expanded, shows its details, and closes again; nothing is remembered across a reload", async () => {
  signedIn(makeWorld());
  await vi.waitFor(() => expect(key("tab-subscriptions")).not.toBeNull());
  click("tab-subscriptions");
  await vi.waitFor(() => expect(rowNames()).toHaveLength(4));
  const toggle = () => key("acc-default (hi@)") as HTMLElement;
  expect(toggle().getAttribute("aria-expanded")).toBe("false");
  expect(q('[data-name="default (hi@)"]')?.className).toBe("srow");
  // closed, the row shows its summary: one bar per window, named by its windows and what is left
  expect(
    q('[data-name="default (hi@)"] .sum')?.getAttribute("aria-label"),
  ).toBe("5-hour 37% left, 7-day 59% left");
  toggle().click();
  expect(toggle().getAttribute("aria-expanded")).toBe("true");
  expect(q('[data-name="default (hi@)"]')?.className).toBe("srow open");
  expect(q('[data-name="default (hi@)"] .use.m5 .lab')?.textContent).toBe(
    "5-hour",
  );
  // one row opening leaves the others as they were
  expect((key("acc-proton") as HTMLElement).getAttribute("aria-expanded")).toBe(
    "false",
  );
  toggle().click();
  expect(toggle().getAttribute("aria-expanded")).toBe("false");
  toggle().click();
  expect(toggle().getAttribute("aria-expanded")).toBe("true");
  // a reload starts closed again
  unmount?.();
  root.replaceChildren();
  location.hash = "#/subscriptions";
  signedIn(makeWorld());
  await vi.waitFor(() => expect(key("acc-default (hi@)")).not.toBeNull());
  expect(
    (key("acc-default (hi@)") as HTMLElement).getAttribute("aria-expanded"),
  ).toBe("false");
  expect(JSON.stringify({ ...localStorage, ...sessionStorage })).not.toContain(
    "acc-",
  );
});

// the environment's subscription control -----------------------------------------

const envWrites = (calls: Call[]) =>
  calls
    .filter(
      (c) => c.path.startsWith("/v1/environments/") && c.method === "PATCH",
    )
    .map((c) => ({ path: c.path, body: JSON.parse(String(c.body)) }));
const radio = (value: string) =>
  q(`.ctl input[value="${value}"]`) as HTMLInputElement;
const pick = (value: string) => {
  const input = radio(value);
  input.checked = true;
  input.dispatchEvent(new Event("change", { bubbles: true }));
};

async function openControl(w = makeWorld()) {
  w.order = ["default", "proton", "work", "api-key"];
  const calls = signedIn(w);
  await vi.waitFor(() => expect(key("env-env_a")).not.toBeNull());
  click("env-env_a");
  await vi.waitFor(() => expect(q(".ctl")).not.toBeNull());
  return { w, calls };
}

test("an environment's name opens its subscription control, with the default subscription checked when none is set, and Escape closes it and returns focus to the name", async () => {
  await openControl();
  expect(key("env-env_a")?.getAttribute("aria-expanded")).toBe("true");
  expect(q(".ctl")?.getAttribute("aria-label")).toBe(
    "Subscription for design-system",
  );
  expect(
    [...root.querySelectorAll(".ctl .opt .nm")].map((n) => n.textContent),
  ).toEqual(["Pool", "hi@justinsalas.dev", "proton", "work", "DefaultAPI key"]);
  // null is the default subscription, not the pool
  expect(radio("default").checked).toBe(true);
  expect(radio("pool").checked).toBe(false);
  // no pinned line: nothing was chosen
  expect(q('[data-env="env_a"] .sub')).toBeNull();
  expect(document.activeElement).toBe(radio("default"));
  document.dispatchEvent(
    new KeyboardEvent("keydown", { key: "Escape", bubbles: true }),
  );
  expect(q(".ctl")).toBeNull();
  expect(document.activeElement).toBe(key("env-env_a"));
});

test("each pick writes at once with no Save: the account shows under the name, the control says Saved, and Done closes it", async () => {
  const { calls } = await openControl();
  pick("proton");
  // shown before the answer lands
  expect(q('[data-env="env_a"] .sub')?.textContent).toBe("proton");
  await vi.waitFor(() => expect(q(".ctl .pf .sd")?.textContent).toBe("Saved"));
  expect(envWrites(calls)).toEqual([
    { path: "/v1/environments/env_a", body: { claudeCredential: "proton" } },
  ]);
  expect(text()).not.toContain("Save ");
  expect(radio("proton").checked).toBe(true);
  expect(radio("default").checked).toBe(false);
  click("control-done");
  expect(q(".ctl")).toBeNull();
  expect(document.activeElement).toBe(key("env-env_a"));
  // the pin stays after the control closes
  expect(q('[data-env="env_a"] .sub')?.textContent).toBe("proton");
});

test("Pool and the default subscription are their own writes: pool, and default, which the server stores as null and the control reads back as checked", async () => {
  const { w, calls } = await openControl();
  pick("pool");
  await vi.waitFor(() => expect(envWrites(calls)).toHaveLength(1));
  expect(radio("pool").checked).toBe(true);
  expect(q('[data-env="env_a"] .sub')).toBeNull();
  pick("default");
  await vi.waitFor(() => expect(envWrites(calls)).toHaveLength(2));
  expect(envWrites(calls).map((c) => c.body)).toEqual([
    { claudeCredential: "pool" },
    { claudeCredential: "default" },
  ]);
  await vi.waitFor(() =>
    expect((w.envs[0] as { claudeCredential: unknown }).claudeCredential).toBe(
      null,
    ),
  );
  expect(radio("default").checked).toBe(true);
  expect(q('[data-env="env_a"] .sub')).toBeNull();
});

test("Pool may use API keys writes the fallback at once: off is none, on is api-key", async () => {
  const { calls } = await openControl();
  const sw = () => q('.ctl [role="switch"]');
  expect(sw()?.getAttribute("aria-checked")).toBe("true");
  click("pool-keys");
  expect(sw()?.getAttribute("aria-checked")).toBe("false");
  await vi.waitFor(() => expect(q(".ctl .pf .sd")?.textContent).toBe("Saved"));
  click("pool-keys");
  await vi.waitFor(() => expect(envWrites(calls)).toHaveLength(2));
  expect(envWrites(calls).map((c) => c.body)).toEqual([
    { claudeFallback: "none" },
    { claudeFallback: "api-key" },
  ]);
  expect(sw()?.getAttribute("aria-checked")).toBe("true");
});

test("a pick that fails goes back to what was checked, says Couldn't save, and Try again writes it once more", async () => {
  const { w, calls } = await openControl();
  w.failEnvWrite = true;
  pick("work");
  await vi.waitFor(() =>
    expect(q(".ctl .pf .sd.f")?.textContent).toBe("Couldn't save"),
  );
  expect(radio("default").checked).toBe(true);
  expect(radio("work").checked).toBe(false);
  expect(q('[data-env="env_a"] .sub')).toBeNull();
  w.failEnvWrite = false;
  click("retry-control");
  await vi.waitFor(() => expect(q(".ctl .pf .sd")?.textContent).toBe("Saved"));
  expect(envWrites(calls).map((c) => c.body)).toEqual([
    { claudeCredential: "work" },
    { claudeCredential: "work" },
  ]);
  expect(radio("work").checked).toBe(true);
});

const pressOpt = (value: string, k: string) => {
  const event = new KeyboardEvent("keydown", {
    key: k,
    bubbles: true,
    cancelable: true,
  });
  radio(value).dispatchEvent(event);
  return event;
};

test("arrow keys on the options move focus around the group, wrapping, without checking or writing anything", async () => {
  const { calls } = await openControl();
  expect(document.activeElement).toBe(radio("default"));
  expect(pressOpt("default", "ArrowDown").defaultPrevented).toBe(true);
  expect(document.activeElement).toBe(radio("proton"));
  pressOpt("proton", "ArrowRight");
  expect(document.activeElement).toBe(radio("work"));
  pressOpt("work", "ArrowUp");
  expect(document.activeElement).toBe(radio("proton"));
  pressOpt("proton", "ArrowLeft");
  expect(document.activeElement).toBe(radio("default"));
  pressOpt("default", "ArrowUp");
  expect(document.activeElement).toBe(radio("pool"));
  pressOpt("pool", "ArrowUp");
  expect(document.activeElement).toBe(radio("api-key"));
  pressOpt("api-key", "ArrowDown");
  expect(document.activeElement).toBe(radio("pool"));
  // the focus passed over every option and checked none of them
  expect(radio("default").checked).toBe(true);
  expect(radio("proton").checked).toBe(false);
  expect(envWrites(calls)).toEqual([]);
});

test("Enter on the checked option writes nothing, and on an unchecked one saves it exactly once", async () => {
  const { calls } = await openControl();
  expect(pressOpt("default", "Enter").defaultPrevented).toBe(true);
  expect(envWrites(calls)).toEqual([]);
  radio("proton").focus();
  pressOpt("proton", "Enter");
  await vi.waitFor(() => expect(q(".ctl .pf .sd")?.textContent).toBe("Saved"));
  expect(envWrites(calls)).toEqual([
    { path: "/v1/environments/env_a", body: { claudeCredential: "proton" } },
  ]);
  expect(radio("proton").checked).toBe(true);
  // Enter on it again is on the checked option now
  pressOpt("proton", "Enter");
  expect(envWrites(calls)).toHaveLength(1);
});

test("Space on an unchecked option is left to the browser's own press and saves exactly once", async () => {
  const { calls } = await openControl();
  const space = pressOpt("work", " ");
  // not taken over: the browser's activation of a radio is what checks it
  expect(space.defaultPrevented).toBe(false);
  expect(envWrites(calls)).toEqual([]);
  radio("work").click();
  await vi.waitFor(() => expect(q(".ctl .pf .sd")?.textContent).toBe("Saved"));
  expect(envWrites(calls).map((c) => c.body)).toEqual([
    { claudeCredential: "work" },
  ]);
});

test("after Try again in the control the keyboard is on the option it writes, or on the Pool keys switch", async () => {
  const { w } = await openControl();
  w.failEnvWrite = true;
  pick("work");
  await vi.waitFor(() =>
    expect(q(".ctl .pf .sd.f")?.textContent).toBe("Couldn't save"),
  );
  key("retry-control")?.focus();
  w.failEnvWrite = false;
  click("retry-control");
  await vi.waitFor(() => expect(q(".ctl .pf .sd")?.textContent).toBe("Saved"));
  expect(document.activeElement).toBe(key("opt-work"));

  w.failEnvWrite = true;
  click("pool-keys");
  await vi.waitFor(() =>
    expect(q(".ctl .pf .sd.f")?.textContent).toBe("Couldn't save"),
  );
  key("retry-control")?.focus();
  w.failEnvWrite = false;
  click("retry-control");
  await vi.waitFor(() => expect(q(".ctl .pf .sd")?.textContent).toBe("Saved"));
  expect(document.activeElement).toBe(key("pool-keys"));
});

/**
 * Stands in for the stylesheet's 907px breakpoint: `phone` says which side of it the window is on,
 * and `cross` moves the window across it, telling whoever listens as a browser would.
 */
function viewport(phone: boolean) {
  const listeners = new Set<() => void>();
  const breakpoint = {
    get matches() {
      return phone;
    },
    media: "(max-width: 907px)",
    addEventListener: (_: string, fn: () => void) => listeners.add(fn),
    removeEventListener: (_: string, fn: () => void) => listeners.delete(fn),
  };
  vi.spyOn(window, "matchMedia").mockImplementation(
    (query: string) =>
      (query.includes("max-width: 907px")
        ? breakpoint
        : {
            matches: false,
            media: query,
            addEventListener: () => {},
            removeEventListener: () => {},
          }) as unknown as MediaQueryList,
  );
  return {
    listeners,
    cross(to: boolean) {
      phone = to;
      for (const fn of listeners) fn();
    },
  };
}

/** Elements made inert other than a node on its way out, which `leave()` makes inert itself. */
const held = () => [...root.querySelectorAll("[inert]:not([data-fx-leave])")];

const pressEscape = () =>
  document.dispatchEvent(
    new KeyboardEvent("keydown", { key: "Escape", bubbles: true }),
  );

test("at phone width the sheet is modal: the page behind it is inert while it is open, Escape closes it, and focus returns to the name", async () => {
  viewport(true);
  await openControl();
  const inert = (selector: string) => q(selector)?.hasAttribute("inert");
  // the header, the pill strip and the rows around the sheet's own row are all out of reach
  expect(inert(".top")).toBe(true);
  expect(inert(".strip")).toBe(true);
  expect(inert('[data-env="env_b"]')).toBe(true);
  // the sheet, and the branch it sits in, are live
  expect(q(".ctl")?.closest("[inert]")).toBeNull();
  expect(inert('[data-env="env_a"]')).toBe(false);
  document.dispatchEvent(
    new KeyboardEvent("keydown", { key: "Escape", bubbles: true }),
  );
  expect(q(".ctl")).toBeNull();
  expect(root.querySelector("[inert]")).toBeNull();
  expect(document.activeElement).toBe(key("env-env_a"));
});

test("a sheet closing while its exit animation runs leaves the page live and focus on the name", async () => {
  viewport(true);
  // as in a browser with the stylesheet, the sheet stays on the page through its exit
  vi.spyOn(Element.prototype, "getAnimations").mockReturnValue([
    {} as Animation,
  ]);
  await openControl();
  expect(q(".top")?.hasAttribute("inert")).toBe(true);
  pressEscape();
  expect(q(".ctlw[data-fx-leave]")).not.toBeNull();
  expect(held()).toEqual([]);
  expect(q("[data-held]")).toBeNull();
  expect(document.activeElement).toBe(key("env-env_a"));
});

test("a pick while the sheet is open keeps the page behind it inert, and Done then lets it all go", async () => {
  viewport(true);
  await openControl();
  pick("proton");
  await vi.waitFor(() => expect(q(".ctl .pf .sd")?.textContent).toBe("Saved"));
  expect(q(".top")?.hasAttribute("inert")).toBe(true);
  expect(q('[data-env="env_b"]')?.hasAttribute("inert")).toBe(true);
  expect(q(".ctl")?.closest("[inert]")).toBeNull();
  click("control-done");
  expect(held()).toEqual([]);
  expect(q("[data-held]")).toBeNull();
  expect(document.activeElement).toBe(key("env-env_a"));
});

test("a press outside the sheet closes it with nothing behind it left inert", async () => {
  viewport(true);
  await openControl();
  document.body.dispatchEvent(new MouseEvent("pointerdown", { bubbles: true }));
  expect(q(".ctl")).toBeNull();
  expect(held()).toEqual([]);
  expect(q("[data-held]")).toBeNull();
});

test("the window widening past the breakpoint with the sheet open lets the page go, and narrowing again holds it", async () => {
  const width = viewport(true);
  await openControl();
  width.cross(false);
  expect(held()).toEqual([]);
  expect(q(".ctl")).not.toBeNull();
  width.cross(true);
  expect(q(".top")?.hasAttribute("inert")).toBe(true);
  expect(q(".ctl")?.closest("[inert]")).toBeNull();
});

test("tearing the page down with the sheet open leaves nothing inert and stops listening for the breakpoint", async () => {
  const width = viewport(true);
  await openControl();
  expect(width.listeners.size).toBe(1);
  unmount?.();
  unmount = undefined;
  expect(root.querySelector("[inert]")).toBeNull();
  expect(q("[data-held]")).toBeNull();
  expect(width.listeners.size).toBe(0);
});

/** The stylesheet's place for the popover against its name, which a slide is added to. */
function popoverLeft(px: number) {
  const style = document.createElement("style");
  style.textContent = `.ctl { position: absolute; left: ${px}px; }`;
  document.head.append(style);
  onTestFinished(() => style.remove());
}

/** Makes `.ctl` and its row's box stand where the test says, whatever the layout engine would do. */
function placeAt(ctl: DOMRect | object, trigger: DOMRect | object) {
  const rect = (r: object) => ({ x: 0, y: 0, toJSON: () => ({}), ...r });
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(
    function (this: Element) {
      if (this.classList.contains("ctl")) return rect(ctl) as DOMRect;
      if (this.classList.contains("envc")) return rect(trigger) as DOMRect;
      return rect({
        left: 0,
        top: 0,
        right: 0,
        bottom: 0,
        width: 0,
        height: 0,
      }) as DOMRect;
    },
  );
}

test("the desktop popover slides left when its right edge would pass the window's, and stays where it is when it fits", async () => {
  const wide = document.documentElement.clientWidth || window.innerWidth;
  placeAt(
    {
      left: wide - 100,
      right: wide + 320,
      width: 420,
      top: 200,
      bottom: 400,
      height: 200,
    },
    {
      top: 150,
      bottom: 180,
      left: wide - 108,
      right: wide - 20,
      width: 88,
      height: 30,
    },
  );
  popoverLeft(-10);
  await openControl();
  // 12px of margin from the right edge, from where the stylesheet puts it
  const shift = wide - 12 - (wide + 320);
  expect(q(".ctl")?.style.left).toBe(`${-10 + shift}px`);
  expect(q(".ctl")?.style.top).toBe("");
});

test("a popover slid on desktop goes back to the sheet's own place when the window narrows past the breakpoint", async () => {
  const wide = document.documentElement.clientWidth || window.innerWidth;
  const width = viewport(false);
  popoverLeft(-8);
  placeAt(
    {
      left: wide - 100,
      right: wide + 320,
      width: 420,
      top: 200,
      bottom: 400,
      height: 200,
    },
    { top: 150, bottom: 180, left: wide - 108, right: wide - 20 },
  );
  await openControl();
  expect(q(".ctl")?.style.left).not.toBe("");
  width.cross(true);
  expect(q(".ctl")?.style.left).toBe("");
  expect(q(".ctl")?.style.top).toBe("");
  expect(q(".ctl")?.style.bottom).toBe("");
});

test("the desktop popover opens above its name when its bottom would pass the window's and there is room above", async () => {
  const high = window.innerHeight;
  placeAt(
    {
      left: 40,
      right: 460,
      width: 420,
      top: high - 100,
      bottom: high + 300,
      height: 400,
    },
    {
      top: high - 130,
      bottom: high - 100,
      left: 48,
      right: 200,
      width: 150,
      height: 30,
    },
  );
  await openControl();
  expect(q(".ctl")?.style.top).toBe("auto");
  expect(q(".ctl")?.style.bottom).toBe("calc(100% + 8px)");
});

test("with no room above its name, the page scrolls just the rest of the popover into view, 12px clear of the bottom", async () => {
  const high = window.innerHeight;
  const scroll = vi.spyOn(window, "scrollBy").mockImplementation(() => {});
  placeAt(
    {
      left: 40,
      right: 460,
      width: 420,
      top: high - 100,
      bottom: high + 50,
      height: 150,
    },
    { top: 20, bottom: 50, left: 48, right: 200, width: 150, height: 30 },
  );
  await openControl();
  expect(q(".ctl")?.style.top).toBe("");
  // 50px past the bottom edge, plus the 12px margin
  expect(scroll).toHaveBeenLastCalledWith(0, 62);
});

test("a popover taller than the window scrolls only as far as its own top, 12px clear of the window's", async () => {
  const high = window.innerHeight;
  const scroll = vi.spyOn(window, "scrollBy").mockImplementation(() => {});
  placeAt(
    {
      left: 40,
      right: 460,
      width: 420,
      top: 60,
      bottom: high + 300,
      height: high + 240,
    },
    { top: 20, bottom: 50, left: 48, right: 200, width: 150, height: 30 },
  );
  await openControl();
  // its bottom would need 312px; its heading leaves the window past 48
  expect(scroll).toHaveBeenLastCalledWith(0, 48);
});

test("on a wide screen nothing is made inert behind the popover", async () => {
  viewport(false);
  await openControl();
  expect(root.querySelector("[inert]")).toBeNull();
});

test("a press outside the control closes it, and a press on the name closes it too", async () => {
  await openControl();
  document.body.dispatchEvent(new MouseEvent("pointerdown", { bubbles: true }));
  expect(q(".ctl")).toBeNull();
  click("env-env_a");
  await vi.waitFor(() => expect(q(".ctl")).not.toBeNull());
  click("env-env_a");
  expect(q(".ctl")).toBeNull();
});

test("a run that fell through to another account shows it under Running beside the pinned account", async () => {
  const w = makeWorld();
  w.order = ["default", "proton", "work", "api-key"];
  w.envs = [
    { ...(envs[1] as object), claudeCredential: "work" },
    ...envs.slice(0, 1),
    ...envs.slice(2),
  ];
  const run = (w.agents[1] as { run: Record<string, unknown> }).run;
  run.claudeCredential = "proton";
  // making progress, so the row is a running one and not a stalled one
  run.lastEventAt = ago(1);
  signedIn(w);
  await vi.waitFor(() => expect(q('[data-env="env_b"]')).not.toBeNull());
  await vi.waitFor(() =>
    expect(q('[data-env="env_b"] .env .sub')?.textContent).toBe("work"),
  );
  expect(q('[data-env="env_b"] .st .acct')?.textContent).toBe("proton");
  // the pinned account is limited: its line carries the clock
  expect(
    q('[data-env="env_b"] .env .sub .lim')?.getAttribute("aria-label"),
  ).toBe("Limited");
});

test("a toggle keeps keyboard focus on itself, and the drag handle is a different control", async () => {
  signedIn(makeWorld());
  await vi.waitFor(() => expect(key("tab-subscriptions")).not.toBeNull());
  click("tab-subscriptions");
  await vi.waitFor(() => expect(rowNames()).toHaveLength(4));
  const toggle = key("acc-proton") as HTMLElement;
  toggle.focus();
  toggle.click();
  expect(document.activeElement).toBe(key("acc-proton"));
  expect(toggle.contains(grip("proton"))).toBe(false);
});

test("a keyboard drop writes the whole order in one request, shows Saved with Undo, and Undo writes the previous order back", async () => {
  const w = makeWorld();
  const calls = await onSubscriptions(w);
  moveUp("proton", 1);
  await vi.waitFor(() => expect(text()).toContain("Saved"));
  expect(orderPuts(calls)).toEqual([
    ["proton", "default (hi@)", "work", "api-key"],
  ]);
  expect(rowNames()).toEqual(["proton", "default (hi@)", "work", "api-key"]);
  expect(q('[data-name="proton"] [data-key="undo"]')?.textContent).toBe("Undo");
  expect(q('[data-name="proton"] .cf')?.textContent).toContain("Saved");
  expect(w.order[0]).toBe("proton");
  click("undo");
  await vi.waitFor(() => expect(rowNames()[0]).toBe("default (hi@)"));
  await vi.waitFor(() => expect(key("undo")).toBeNull());
  expect(orderPuts(calls)).toEqual([
    ["proton", "default (hi@)", "work", "api-key"],
    ["default (hi@)", "proton", "work", "api-key"],
  ]);
  expect(text()).toContain("Saved");
});

test("a failed write says Couldn't save, puts the list back, and Try again writes the move once more", async () => {
  const w = makeWorld();
  const calls = await onSubscriptions(w);
  w.failWrites = true;
  moveUp("proton", 1);
  await vi.waitFor(() => expect(text()).toContain("Couldn't save"));
  expect(rowNames()).toEqual(["default (hi@)", "proton", "work", "api-key"]);
  expect(q('[data-name="proton"] [data-key="retry-save"]')?.textContent).toBe(
    "Try again",
  );
  w.failWrites = false;
  click("retry-save");
  await vi.waitFor(() => expect(text()).toContain("Saved"));
  expect(rowNames()[0]).toBe("proton");
  expect(orderPuts(calls)).toEqual([
    ["proton", "default (hi@)", "work", "api-key"],
    ["proton", "default (hi@)", "work", "api-key"],
  ]);
});

test("a pointer drop writes the order the same way", async () => {
  const w = makeWorld();
  const calls = await onSubscriptions(w);
  const ROW = 100;
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(
    function (this: Element) {
      const el = this as HTMLElement;
      const list = q(".slist") as HTMLElement;
      const rect = (top: number, height = ROW) => ({
        top,
        bottom: top + height,
        height,
        left: 0,
        right: 1000,
        width: 1000,
        x: 0,
        y: top,
        toJSON: () => ({}),
      });
      if (el === list) return rect(100, list.children.length * ROW);
      if (el.classList.contains("lift"))
        return rect(Number.parseFloat(el.style.top || "0"));
      const flow = [...list.children].filter(
        (c) => !c.classList.contains("lift"),
      );
      const at = flow.indexOf(el);
      return at === -1 ? rect(0, 0) : rect(100 + at * ROW);
    },
  );
  const event = (type: string, y: number) => {
    const e = new MouseEvent(type, {
      clientX: 500,
      clientY: y,
      button: 0,
      bubbles: true,
    }) as MouseEvent & { pointerId: number };
    Object.defineProperty(e, "pointerId", { value: 1 });
    return e;
  };
  grip("work").dispatchEvent(event("pointerdown", 350));
  document.dispatchEvent(event("pointermove", 300));
  document.dispatchEvent(event("pointermove", 120));
  document.dispatchEvent(event("pointerup", 120));
  await vi.waitFor(() => expect(text()).toContain("Saved"));
  expect(orderPuts(calls)).toEqual([
    ["work", "default (hi@)", "proton", "api-key"],
  ]);
  expect(rowNames()[0]).toBe("work");
});

test("Escape while a row is held writes nothing, and the page doesn't rebuild the list under the held row", async () => {
  const w = makeWorld();
  const calls = await onSubscriptions(w);
  grip("proton").focus();
  press("proton", " ");
  press("proton", "ArrowUp");
  press("proton", "Escape");
  expect(orderPuts(calls)).toEqual([]);
  expect(rowNames()).toEqual(["default (hi@)", "proton", "work", "api-key"]);
});

test("two writes that cross: the page keeps the newer move's answer, and shows what the server holds once both have landed", async () => {
  const w = makeWorld();
  const calls = await onSubscriptions(w);
  let release: () => void = () => {};
  w.holdNext = new Promise((resolve) => {
    release = resolve;
  });
  moveUp("proton", 1);
  // the first write is still waiting; the second is made and lands
  await vi.waitFor(() => expect(orderPuts(calls)).toHaveLength(1));
  moveUp("work", 2);
  await vi.waitFor(() => expect(orderPuts(calls)).toHaveLength(2));
  await vi.waitFor(() => expect(text()).toContain("Saved"));
  expect(rowNames()).toEqual(["work", "proton", "default (hi@)", "api-key"]);
  // the older write lands last, so the server ends on it; the page follows the next read
  release();
  await vi.waitFor(() =>
    expect(w.order).toEqual(["proton", "default (hi@)", "work", "api-key"]),
  );
  await vi.waitFor(() => expect(rowNames()).toEqual(w.order));
});

test("the switch applies at once, Saved shows beside it, and the write is one pool request", async () => {
  const w = makeWorld();
  const calls = await onSubscriptions(w);
  expect(q('[role="switch"]')?.getAttribute("aria-checked")).toBe("true");
  click("switch");
  expect(q('[role="switch"]')?.getAttribute("aria-checked")).toBe("false");
  await vi.waitFor(() =>
    expect(q('[data-name="default (hi@)"] .cf')?.textContent).toContain(
      "Saved",
    ),
  );
  expect(q('[role="switch"]')?.getAttribute("aria-checked")).toBe("false");
  expect(
    calls
      .filter((c) => c.path === "/v1/claude-credentials/pool")
      .map((c) => c.body),
  ).toEqual([JSON.stringify({ exhaustFirst: false })]);
  expect(w.exhaustFirst).toBe(false);
});

test("a failed switch goes back, says Couldn't save beside it, and Try again writes it once more", async () => {
  const w = makeWorld();
  await onSubscriptions(w);
  w.failWrites = true;
  click("switch");
  await vi.waitFor(() => expect(text()).toContain("Couldn't save"));
  expect(q('[role="switch"]')?.getAttribute("aria-checked")).toBe("true");
  w.failWrites = false;
  click("retry-switch");
  await vi.waitFor(() =>
    expect(q('[role="switch"]')?.getAttribute("aria-checked")).toBe("false"),
  );
  await vi.waitFor(() => expect(text()).toContain("Saved"));
  expect(w.exhaustFirst).toBe(false);
});

test("the switch stays with the top position when the order changes", async () => {
  await onSubscriptions(makeWorld());
  moveUp("proton", 1);
  await vi.waitFor(() => expect(text()).toContain("Saved"));
  expect(q('[data-name="proton"] [role="switch"]')).not.toBeNull();
  expect(q('[data-name="default (hi@)"] [role="switch"]')).toBeNull();
});

test("a key that can't read subscriptions, opened on #/subscriptions, lands on Environments with the hash cleared", async () => {
  const w = makeWorld();
  w.deny = new Set(["/v1/claude-credentials"]);
  location.hash = "#/subscriptions";
  signedIn(w);
  await vi.waitFor(() => expect(q('[data-env="env_a"]')).not.toBeNull());
  expect(key("tab-subscriptions")).toBeNull();
  expect(location.hash).toBe("");
});

test("signing out clears the hash, so the next key starts on Environments", async () => {
  location.hash = "#/subscriptions";
  signedIn(makeWorld());
  await vi.waitFor(() => expect(key("grip-proton")).not.toBeNull());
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
  await vi.waitFor(() => expect(key("grip-proton")).not.toBeNull());
});

// the stream and the connection -----------------------------------------------

const sse = (event: object, id = "1") =>
  `id: ${id}\ndata: ${JSON.stringify(event)}\n\n`;

test("the stream: a frame moves an agent into the blocked rows, and the top bar says Live while it is open", async () => {
  const w = makeWorld();
  w.streamOn = true;
  signedIn(w);
  await vi.waitFor(() => expect(w.pipes.length).toBe(1));
  await vi.waitFor(() => expect(q(".live")?.textContent).toBe("Live"));
  expect(q(".live")?.className).toBe("live");
  expect(text()).not.toContain("Offline");
  // bg-app was stalled; its run asks for an approval, so it moves to waiting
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
    expect(q('[data-env="env_b"] .st b')?.textContent).toBe(
      "Waiting on approval",
    ),
  );
});

test("the stream dropping with the API gone shows Offline with a countdown and Reconnecting in the top bar; the time freezes; Retry now recovers", async () => {
  const w = makeWorld();
  w.streamOn = true;
  let t = NOW;
  signedIn(w, { now: () => t, baseDelayMs: 20_000 });
  await vi.waitFor(() => expect(w.pipes.length).toBe(1));
  await vi.waitFor(() => expect(q(".live")?.textContent).toBe("Live"));
  t += 7 * MIN;
  w.down = true;
  w.pipes[0]?.close();
  await vi.waitFor(() => expect(text()).toContain("Offline"));
  // frozen at the moment the stream stopped being current
  expect(text()).toContain(
    `This page shows what it had at ${clock(NOW + 7 * MIN)}.`,
  );
  expect(text()).toContain("Retrying in 20 seconds");
  expect(q(".live")?.textContent).toBe("Reconnecting");
  expect(q(".live")?.className).toBe("live off");
  // the durations turned to "since", but no row changed: none flashes
  expect(root.querySelector("[data-env][data-fx-flash]")).toBeNull();
  expect(q(".lostwrap")?.hasAttribute("data-fx-enter")).toBe(true);
  // what it had is still there, with durations as "since"
  expect(q('[data-env="env_a"] .for')?.textContent).toBe(
    `since ${clock(NOW - 42 * MIN)}`,
  );
  t += 5_000;
  await vi.waitFor(() => expect(text()).toContain("Retrying in 15 seconds"), {
    timeout: 3_000,
  });
  w.down = false;
  click("retry");
  await vi.waitFor(() => expect(text()).not.toContain("Offline"));
  await vi.waitFor(() => expect(w.pipes.length).toBe(2));
  await vi.waitFor(() => expect(q(".live")?.textContent).toBe("Live"));
});

test("an unreachable API at the start shows the offline banner rather than a blank page", async () => {
  const w = makeWorld();
  w.down = true;
  signedIn(w);
  await vi.waitFor(() => expect(text()).toContain("Offline"));
  expect(text()).toContain("Could not reach Sky.");
});

test("with no environments the page says so and how to make one, with no table", async () => {
  const w = makeWorld();
  w.envs = [];
  w.agents = [];
  signedIn(w);
  await vi.waitFor(() => expect(text()).toContain("run sky apply"));
  expect(q(".cols")).toBeNull();
  expect(document.title).toBe("Sky");
});

const liveText = () => root.querySelector("[aria-live]")?.textContent;

test("a switch change that saved is announced, and one that failed says it went back", async () => {
  const w = makeWorld();
  await onSubscriptions(w);
  click("switch");
  await vi.waitFor(() =>
    expect(liveText()).toBe("Saved, use up before the others is off"),
  );
  w.failWrites = true;
  click("switch");
  await vi.waitFor(() =>
    expect(liveText()).toBe(
      "Couldn't save the switch, it is back where it was",
    ),
  );
  // back at the stored value, and the list reads the server again
  expect(q('[role="switch"]')?.getAttribute("aria-checked")).toBe("false");
});

test("after a failed switch write the switch shows what the server holds, even when that moved meanwhile", async () => {
  const w = makeWorld();
  const calls = await onSubscriptions(w);
  const reads = () =>
    calls.filter(
      (c) => c.path === "/v1/claude-credentials" && c.method === "GET",
    ).length;
  const before = reads();
  w.failWrites = true;
  click("switch");
  await vi.waitFor(() =>
    expect(liveText()).toBe(
      "Couldn't save the switch, it is back where it was",
    ),
  );
  await vi.waitFor(() => expect(reads()).toBeGreaterThan(before));
});

test("after a failed write the list shows what the server holds, even when that moved meanwhile", async () => {
  const w = makeWorld();
  const calls = await onSubscriptions(w);
  w.failWrites = true;
  moveUp("proton", 1);
  const reads = () =>
    calls.filter(
      (c) => c.path === "/v1/claude-credentials" && c.method === "GET",
    ).length;
  const before = reads();
  await vi.waitFor(() => expect(text()).toContain("Couldn't save"));
  w.order = ["work", "default (hi@)", "proton", "api-key"];
  await vi.waitFor(() => expect(reads()).toBeGreaterThan(before));
  await vi.waitFor(() =>
    expect(rowNames()).toEqual(["work", "default (hi@)", "proton", "api-key"]),
  );
});

test("while offline the page is not rebuilt each second: only the countdown changes", async () => {
  const w = makeWorld();
  w.streamOn = true;
  let t = NOW;
  signedIn(w, { now: () => t, baseDelayMs: 20_000 });
  await vi.waitFor(() => expect(w.pipes.length).toBe(1));
  await vi.waitFor(() => expect(q(".live")?.textContent).toBe("Live"));
  w.down = true;
  w.pipes[0]?.close();
  await vi.waitFor(() => expect(text()).toContain("Retrying in 20 seconds"));
  const heading = q("h1");
  const banner = q(".lost");
  t += 3_000;
  await vi.waitFor(() => expect(text()).toContain("Retrying in 17 seconds"), {
    timeout: 3_000,
  });
  expect(q("h1")).toBe(heading);
  expect(q(".lost")).toBe(banner);
});

const active = () =>
  (document.activeElement as HTMLElement | null)?.dataset?.key;

test("after Undo the keyboard is on the moved row's handle", async () => {
  await onSubscriptions(makeWorld());
  moveUp("proton", 1);
  await vi.waitFor(() => expect(key("undo")).not.toBeNull());
  key("undo")?.focus();
  click("undo");
  await vi.waitFor(() => expect(rowNames()[0]).toBe("default (hi@)"));
  expect(active()).toBe("grip-proton");
});

test("after Try again on a row the keyboard is on its handle, and after Try again on the switch it is on the switch", async () => {
  const w = makeWorld();
  await onSubscriptions(w);
  w.failWrites = true;
  moveUp("proton", 1);
  await vi.waitFor(() => expect(key("retry-save")).not.toBeNull());
  key("retry-save")?.focus();
  w.failWrites = false;
  click("retry-save");
  await vi.waitFor(() => expect(text()).toContain("Saved"));
  expect(active()).toBe("grip-proton");
  w.failWrites = true;
  click("switch");
  await vi.waitFor(() => expect(key("retry-switch")).not.toBeNull());
  // the row's and the switch's Try again are different controls
  expect(key("retry-save")).toBeNull();
  key("retry-switch")?.focus();
  w.failWrites = false;
  click("retry-switch");
  await vi.waitFor(() =>
    expect(q('[role="switch"]')?.getAttribute("aria-checked")).toBe("false"),
  );
  expect(active()).toBe("switch");
});

test("after a save the page shows the order the server holds, not its local copy", async () => {
  const w = makeWorld();
  await onSubscriptions(w);
  // another admin saved a different order in the gap, so the read after this save sees theirs
  w.rewriteAfterPut = ["work", "proton", "default (hi@)", "api-key"];
  moveUp("proton", 1);
  await vi.waitFor(() =>
    expect(rowNames()).toEqual(["work", "proton", "default (hi@)", "api-key"]),
  );
});

test("the Environments table gives each cell its column name for a screen reader", async () => {
  signedIn(makeWorld());
  await vi.waitFor(() => expect(q('[data-env="env_a"]')).not.toBeNull());
  const table = q('[role="table"]');
  expect(table?.getAttribute("aria-label")).toBe("Environments");
  const heads = [
    ...(table?.querySelectorAll('[role="columnheader"]') ?? []),
  ].map((c) => c.textContent);
  expect(heads).toEqual(["Environment", "PM", "State", "For", "Actions"]);
  const row = q('[data-env="env_a"]');
  expect(row?.getAttribute("role")).toBe("row");
  const cells = [...(row?.querySelectorAll('[role="cell"]') ?? [])];
  // the same five columns as the headers; the lane is a drawing and stays out of the table
  expect(cells).toHaveLength(5);
  expect(cells.map((c) => c.textContent).slice(0, 2)).toEqual([
    "design-system",
    "Pia",
  ]);
  expect(row?.querySelector(".lane")?.getAttribute("aria-hidden")).toBe("true");
  expect(table?.querySelectorAll('[role="rowgroup"]').length).toBeGreaterThan(
    0,
  );
});

// live state frames, and updates that keep the page in place ------------------

/** A state frame as the stream sends it: no id, its type as the SSE event. */
const liveFrame = (event: { type: string; [field: string]: unknown }) =>
  `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`;

async function streaming(w: World, deps: AppDeps = {}) {
  w.streamOn = true;
  const calls = signedIn(w, deps);
  await vi.waitFor(() => expect(w.pipes.length).toBe(1));
  await vi.waitFor(() => expect(q('[data-env="env_a"]')).not.toBeNull());
  return calls;
}

test("environment frames add, change and remove an environment in place, and the pills follow", async () => {
  const w = makeWorld();
  await streaming(w);
  const rowA = q('[data-env="env_a"]');
  w.pipes[0]?.push(
    liveFrame({
      type: "environment.created",
      environmentId: "env_d",
      environment: {
        id: "env_d",
        name: "kru-docs",
        status: "ready",
        owner: null,
        createdAt: ago(1),
      },
    }),
  );
  await vi.waitFor(() =>
    expect(q(".names")?.textContent).toContain("kru-docs"),
  );
  expect(key("pill-idle")?.textContent).toBe("Idle2");
  w.pipes[0]?.push(
    liveFrame({
      type: "environment.updated",
      environmentId: "env_a",
      environment: { ...envs[0], owner: "Marcus" },
    }),
  );
  await vi.waitFor(() =>
    expect(q('[data-env="env_a"] .pm')?.textContent).toBe("Marcus"),
  );
  // the row that changed is the same row, patched
  expect(q('[data-env="env_a"]')).toBe(rowA);
  w.pipes[0]?.push(
    liveFrame({
      type: "environment.deleted",
      environmentId: "env_d",
      environment: null,
    }),
  );
  await vi.waitFor(() =>
    expect(q(".names")?.textContent).not.toContain("kru-docs"),
  );
  expect(key("pill-idle")?.textContent).toBe("Idle1");
});

test("a credentials frame replaces the list: names, order and the switch follow at once", async () => {
  const w = makeWorld();
  w.streamOn = true;
  location.hash = "#/subscriptions";
  signedIn(w);
  await vi.waitFor(() => expect(w.pipes.length).toBe(1));
  await vi.waitFor(() => expect(key("grip-proton")).not.toBeNull());
  w.order = ["proton", "default (hi@)", "work", "api-key"];
  w.exhaustFirst = false;
  const data = credentials(w).map((c) =>
    c.name === "proton" ? { ...c, email: "salasjustin@proton.me" } : c,
  );
  w.pipes[0]?.push(
    liveFrame({
      type: "claude_credentials.changed",
      reason: "order",
      data: { data, exhaustFirst: false },
    }),
  );
  await vi.waitFor(() =>
    expect(rowNames()).toEqual(["proton", "default (hi@)", "work", "api-key"]),
  );
  expect(q('[data-name="proton"] .nm')?.textContent).toBe(
    "salasjustin@proton.me",
  );
  expect(q('[data-name="proton"] [role="switch"]')).not.toBeNull();
  expect(q('[role="switch"]')?.getAttribute("aria-checked")).toBe("false");
});

test("a credentials frame doesn't rebuild the list under a held row, and keeps a move whose write is still out", async () => {
  const w = makeWorld();
  w.streamOn = true;
  location.hash = "#/subscriptions";
  signedIn(w);
  await vi.waitFor(() => expect(w.pipes.length).toBe(1));
  await vi.waitFor(() => expect(key("grip-proton")).not.toBeNull());
  const frame = () =>
    liveFrame({
      type: "claude_credentials.changed",
      reason: "usage",
      data: { data: credentials(w), exhaustFirst: true },
    });
  // held: the frame waits for the drop
  grip("proton").focus();
  press("proton", " ");
  press("proton", "ArrowUp");
  w.pipes[0]?.push(frame());
  await new Promise((r) => setTimeout(r, 20));
  expect(rowNames()).toEqual(["proton", "default (hi@)", "work", "api-key"]);
  press("proton", "Escape");
  expect(rowNames()).toEqual(["default (hi@)", "proton", "work", "api-key"]);
  // a write in flight: the server's older order in a frame doesn't undo the move on screen
  let release: () => void = () => {};
  w.holdNext = new Promise((resolve) => {
    release = resolve;
  });
  moveUp("work", 1);
  await vi.waitFor(() =>
    expect(rowNames()).toEqual(["default (hi@)", "work", "proton", "api-key"]),
  );
  w.pipes[0]?.push(frame());
  await new Promise((r) => setTimeout(r, 20));
  expect(rowNames()).toEqual(["default (hi@)", "work", "proton", "api-key"]);
  release();
  await vi.waitFor(() => expect(text()).toContain("Saved"));
});

test("on each wall-clock minute the durations move in place: the same nodes, new text", async () => {
  const w = makeWorld();
  let t = NOW;
  signedIn(w, { now: () => t });
  await vi.waitFor(() =>
    expect(q('[data-env="env_a"] .for')?.textContent).toBe("42 min"),
  );
  const cell = q('[data-env="env_a"] .for');
  const textNode = cell?.firstChild;
  const row = q('[data-env="env_a"]');
  t += 60_000;
  await vi.waitFor(() => expect(cell?.textContent).toBe("43 min"), {
    timeout: 3_000,
  });
  expect(cell?.firstChild).toBe(textNode);
  expect(q('[data-env="env_a"]')).toBe(row);
  expect(q('[data-env="env_a"] .for')).toBe(cell);
});

test("a subscription's time left counts down on the minute, in place", async () => {
  let t = NOW;
  await onSubscriptions(makeWorld(), { now: () => t });
  const left = q('[data-name="default (hi@)"] .m5 .left .lt');
  expect(left?.textContent).toBe("Resets in 2h 40m");
  t += 60_000;
  await vi.waitFor(() => expect(left?.textContent).toBe("Resets in 2h 39m"), {
    timeout: 3_000,
  });
  expect(q('[data-name="default (hi@)"] .m5 .left .lt')).toBe(left);
});

test("a stream update keeps the focused control and the rows it didn't change as the same nodes", async () => {
  const w = makeWorld();
  await streaming(w);
  const button = key("copy-env_a") as HTMLElement;
  button.focus();
  const header = q(".top");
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
    expect(q('[data-env="env_b"] .st b')?.textContent).toBe(
      "Waiting on approval",
    ),
  );
  expect(key("copy-env_a")).toBe(button);
  expect(document.activeElement).toBe(button);
  expect(q(".top")).toBe(header);
});

test("a pill filters the page to its group and pressing it again clears it", async () => {
  signedIn(makeWorld());
  await vi.waitFor(() => expect(key("pill-blocked")).not.toBeNull());
  click("pill-idle");
  expect(key("pill-idle")?.getAttribute("aria-pressed")).toBe("true");
  expect(q('[data-env="env_a"]')).toBeNull();
  expect(q(".names")?.textContent).toBe("trail");
  click("pill-blocked");
  expect(key("pill-idle")?.getAttribute("aria-pressed")).toBe("false");
  expect(key("pill-blocked")?.getAttribute("aria-pressed")).toBe("true");
  expect(q('[data-env="env_a"]')).not.toBeNull();
  expect(q(".names")).toBeNull();
  click("pill-blocked");
  expect(key("pill-blocked")?.getAttribute("aria-pressed")).toBe("false");
  expect(q(".names")).not.toBeNull();
});

test("a pressed pill whose group empties goes back to every group", async () => {
  const w = makeWorld();
  await streaming(w);
  click("pill-idle");
  expect(key("pill-idle")?.getAttribute("aria-pressed")).toBe("true");
  expect(q('[data-env="env_a"]')).toBeNull();
  // trail is the only idle environment: deleting it empties the pressed group
  w.pipes[0]?.push(
    liveFrame({
      type: "environment.deleted",
      environmentId: "env_c",
      environment: null,
    }),
  );
  await vi.waitFor(() => expect(q('[data-env="env_a"]')).not.toBeNull());
  expect(key("pill-idle")?.getAttribute("aria-pressed")).toBe("false");
  expect(key("pill-blocked")?.getAttribute("aria-pressed")).toBe("false");
  expect(q('[data-env="env_b"]')).not.toBeNull();
});

test("a frame that is not JSON is ignored, and the next real frame still lands", async () => {
  const w = makeWorld();
  await streaming(w);
  const rows = q(".rows")?.innerHTML;
  w.pipes[0]?.push("event: environment.updated\ndata: {not json\n\n");
  await new Promise((r) => setTimeout(r, 20));
  expect(q(".rows")?.innerHTML).toBe(rows);
  w.pipes[0]?.push(
    liveFrame({
      type: "environment.updated",
      environmentId: "env_a",
      environment: { ...envs[0], owner: "Marcus" },
    }),
  );
  await vi.waitFor(() =>
    expect(q('[data-env="env_a"] .pm')?.textContent).toBe("Marcus"),
  );
});

test("an update for an environment the page doesn't hold adds it, and leaves the others as they were", async () => {
  const w = makeWorld();
  await streaming(w);
  const rowA = q('[data-env="env_a"]');
  w.pipes[0]?.push(
    liveFrame({
      type: "environment.updated",
      environmentId: "env_z",
      environment: {
        id: "env_z",
        name: "late-arrival",
        status: "ready",
        owner: null,
        createdAt: ago(1),
      },
    }),
  );
  await vi.waitFor(() =>
    expect(q(".names")?.textContent).toContain("late-arrival"),
  );
  expect(q('[data-env="env_a"]')).toBe(rowA);
  expect(q('[data-env="env_b"]')).not.toBeNull();
});

test("a credentials frame while on the Environments tab leaves the page as it was, and is there on the Subscriptions tab", async () => {
  const w = makeWorld();
  await streaming(w);
  const rows = q(".rows")?.innerHTML;
  w.order = ["proton", "default (hi@)", "work", "api-key"];
  w.pipes[0]?.push(
    liveFrame({
      type: "claude_credentials.changed",
      reason: "order",
      data: { data: credentials(w), exhaustFirst: true },
    }),
  );
  await new Promise((r) => setTimeout(r, 20));
  expect(q(".rows")?.innerHTML).toBe(rows);
  expect(q('[data-env="env_a"]')).not.toBeNull();
  click("tab-subscriptions");
  await vi.waitFor(() => expect(key("grip-proton")).not.toBeNull());
  expect(
    [...root.querySelectorAll("[data-name]")].map((r) =>
      r.getAttribute("data-name"),
    ),
  ).toEqual(["proton", "default (hi@)", "work", "api-key"]);
});

// motion ----------------------------------------------------------------------

const ended = (el: Element, animationName: string) =>
  el.dispatchEvent(
    Object.assign(new Event("animationend", { bubbles: true }), {
      animationName,
    }),
  );

const waiting = () =>
  sse({
    id: "e1",
    agentId: "agt_b",
    environmentId: "env_b",
    runId: "run_b",
    ts: new Date(NOW).toISOString(),
    type: "run.waiting",
    payload: { request: { kind: "approval" } },
  });

test("a stream update flashes the row it changed, and the mark comes off when the flash ends", async () => {
  const w = makeWorld();
  await streaming(w);
  w.pipes[0]?.push(waiting());
  await vi.waitFor(() =>
    expect(q('[data-env="env_b"]')?.hasAttribute("data-fx-flash")).toBe(true),
  );
  expect(q('[data-env="env_a"]')?.hasAttribute("data-fx-flash")).toBe(false);
  ended(q('[data-env="env_b"]') as HTMLElement, "fx-flash");
  expect(q('[data-env="env_b"]')?.hasAttribute("data-fx-flash")).toBe(false);
});

test("a hidden tab pauses the ring and takes updates without motion", async () => {
  const w = makeWorld();
  await streaming(w);
  const hidden = vi.spyOn(document, "hidden", "get").mockReturnValue(true);
  document.dispatchEvent(new Event("visibilitychange"));
  expect(root.hasAttribute("data-hidden")).toBe(true);
  w.pipes[0]?.push(waiting());
  await vi.waitFor(() =>
    expect(q('[data-env="env_b"] .st b')?.textContent).toBe(
      "Waiting on approval",
    ),
  );
  expect(
    root.querySelector("[data-env][data-fx-flash], [data-env] [data-fx-fade]"),
  ).toBeNull();
  hidden.mockReturnValue(false);
  document.dispatchEvent(new Event("visibilitychange"));
  expect(root.hasAttribute("data-hidden")).toBe(false);
});

test("a keyboard drop shows Saved and Undo at once, with no reveal and no settle", async () => {
  await onSubscriptions(makeWorld());
  moveUp("proton", 1);
  await vi.waitFor(() => expect(q(".cfw")).not.toBeNull());
  expect(q(".cfw")?.hasAttribute("data-fx-enter")).toBe(false);
  expect(q('[data-name="proton"]')?.hasAttribute("data-fx-settle")).toBe(false);
  // what is said names the row as it is shown
  expect(liveText()).toContain("proton");
});

test("a pointer drop settles the row and reveals Saved and Undo under its name", async () => {
  const w = makeWorld();
  await onSubscriptions(w);
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(
    function (this: Element) {
      const el = this as HTMLElement;
      const list = q(".slist") as HTMLElement;
      const rect = (top: number, height = 100) => ({
        top,
        bottom: top + height,
        height,
        left: 0,
        right: 1000,
        width: 1000,
        x: 0,
        y: top,
        toJSON: () => ({}),
      });
      if (el === list) return rect(100, list.children.length * 100);
      if (el.classList.contains("lift"))
        return rect(Number.parseFloat(el.style.top || "0"));
      const flow = [...list.children].filter(
        (c) => !c.classList.contains("lift"),
      );
      const at = flow.indexOf(el);
      return at === -1 ? rect(0, 0) : rect(100 + at * 100);
    },
  );
  const event = (type: string, y: number) =>
    Object.assign(
      new MouseEvent(type, {
        clientX: 500,
        clientY: y,
        button: 0,
        bubbles: true,
      }),
      { pointerId: 1 },
    );
  grip("work").dispatchEvent(event("pointerdown", 350));
  document.dispatchEvent(event("pointermove", 300));
  document.dispatchEvent(event("pointermove", 120));
  document.dispatchEvent(event("pointerup", 120));
  await vi.waitFor(() =>
    expect(q('[data-name="work"] .cfw')?.hasAttribute("data-fx-enter")).toBe(
      true,
    ),
  );
  expect(q('[data-name="work"]')?.hasAttribute("data-fx-settle")).toBe(true);
});

// what each environment is building -------------------------------------------

const prItem = (
  n: number,
  state: string,
  pr: object | null,
  landed = false,
) => ({
  agentId: `agt_${n}`,
  branch: `bgp-${n}/work`,
  branchUrl: `https://github.com/o/r/tree/bgp-${n}/work`,
  run: { state, changedAt: ago(6 * n) },
  pr:
    pr === null
      ? null
      : {
          number: 350 + n,
          url: `https://github.com/o/r/pull/${350 + n}`,
          title: `Title ${n}`,
          state: "open",
          mergedAt: null,
          closedAt: null,
          ...pr,
        },
  landed,
});

const building = (
  items: object[],
  lookup = "ok",
  lookedUpAt: string | null = ago(15),
) => ({
  items,
  lookedUpAt,
  lookup,
});

/** The world with counts on design-system (3) and trail (2, idle); `answer` is what each lookup gives. */
function countedWorld(answer: (id: string, wait: boolean) => unknown) {
  const w = makeWorld();
  w.envs = envs.map((e) => ({
    ...e,
    buildingCount: e.id === "env_a" ? 3 : e.id === "env_c" ? 2 : 0,
    hasGithub: true,
  }));
  w.building = answer;
  return w;
}

const lookups = (calls: Call[]) =>
  calls
    .filter((c) => c.path.includes("/building"))
    .map((c) => c.path.replace("/v1/environments/", ""));

const panel = (id: string) => q(`#bld-${id}:not([aria-hidden])`);

test("a chip opens its panel: Sky's answer at once with GitHub still checking, then GitHub's, which sets the chip's count", async () => {
  let release: () => void = () => {};
  const held = new Promise<void>((r) => {
    release = r;
  });
  const items = [
    prItem(1, "waiting_approval", {}),
    prItem(2, "running", { state: "draft" }),
    prItem(4, "finished", { state: "merged", mergedAt: ago(180) }, true),
  ];
  const w = countedWorld(async (_id, wait) => {
    if (wait) await held;
    return building(items);
  });
  const calls = signedIn(w);
  await vi.waitFor(() => expect(key("cnt-env_a")?.textContent).toBe("3"));
  expect(key("cnt-env_a")?.getAttribute("aria-expanded")).toBe("false");
  click("cnt-env_a");
  expect(key("cnt-env_a")?.getAttribute("aria-expanded")).toBe("true");
  await vi.waitFor(() =>
    expect(panel("env_a")?.querySelectorAll(".bi")).toHaveLength(2),
  );
  expect(panel("env_a")?.querySelector(".pst")?.textContent).toBe(
    "Checking GitHub",
  );
  expect(lookups(calls)).toEqual([
    "env_a/building?wait=false",
    "env_a/building?wait=true",
  ]);
  release();
  await vi.waitFor(() =>
    expect(panel("env_a")?.querySelector(".pst")?.textContent).toBe(
      "Checked just now",
    ),
  );
  // the landed item comes in below, and the chip counts what isn't landed
  expect(panel("env_a")?.querySelectorAll(".bi")).toHaveLength(3);
  expect(key("cnt-env_a")?.textContent).toBe("2");
  expect(key("cnt-env_a")?.getAttribute("aria-label")).toBe(
    "2 building on design-system",
  );
  click("cnt-env_a");
  expect(panel("env_a")).toBeNull();
  expect(key("cnt-env_a")?.getAttribute("aria-expanded")).toBe("false");
  expect(key("cnt-env_a")?.textContent).toBe("2");
});

test("panels open one or several at a time, as the person chooses", async () => {
  const w = countedWorld(() => building([prItem(1, "running", {})]));
  signedIn(w);
  await vi.waitFor(() => expect(key("cnt-env_c")).not.toBeNull());
  click("cnt-env_a");
  click("cnt-env_c");
  await vi.waitFor(() =>
    expect(panel("env_c")?.querySelector(".pst")?.textContent).toBe(
      "Checked just now",
    ),
  );
  expect(panel("env_a")).not.toBeNull();
  // the idle panel follows its name
  expect(key("idle-env_c")?.nextElementSibling?.querySelector("section")).toBe(
    panel("env_c"),
  );
});

test.each([
  ["wide", false],
  ["phone", true],
])(
  "at %s width a panel is a region holding its own list, spanning the table under a row",
  async (_, phone) => {
    viewport(phone);
    const w = countedWorld(() =>
      building([prItem(1, "running", {}), prItem(2, "finished", {})]),
    );
    signedIn(w);
    await vi.waitFor(() => expect(key("cnt-env_c")).not.toBeNull());
    click("cnt-env_a");
    click("cnt-env_c");
    await vi.waitFor(() =>
      expect(panel("env_c")?.querySelectorAll(".bi")).toHaveLength(2),
    );
    for (const id of ["env_a", "env_c"]) {
      const region = panel(id);
      expect(region?.getAttribute("role")).toBe("region");
      expect(region?.getAttribute("aria-label")).toMatch(/^Building on /);
      expect(key(`cnt-${id}`)?.getAttribute("aria-controls")).toBe(region?.id);
      expect(region?.querySelectorAll('[role="list"] > li.bi')).toHaveLength(2);
    }
    const cell = panel("env_a")?.parentElement;
    expect(cell?.getAttribute("role")).toBe("cell");
    expect(cell?.getAttribute("aria-colspan")).toBe(
      String(document.querySelectorAll('[role="columnheader"]').length),
    );
    expect(panel("env_c")?.closest('[role="row"], [role="cell"]')).toBeNull();
  },
);

test("GitHub unreachable keeps the last known items with their time, and Try again asks again", async () => {
  let fail = true;
  const w = countedWorld((_id, wait) =>
    building(
      [prItem(1, "running", {})],
      wait && fail ? "failed" : "ok",
      ago(15),
    ),
  );
  const calls = signedIn(w);
  await vi.waitFor(() => expect(key("cnt-env_a")).not.toBeNull());
  click("cnt-env_a");
  await vi.waitFor(() =>
    expect(panel("env_a")?.querySelector(".pst .m")?.textContent).toContain(
      "Couldn't reach GitHub",
    ),
  );
  expect(panel("env_a")?.querySelector(".pst .m")?.textContent).toContain(
    "Last known 15 min ago",
  );
  expect(panel("env_a")?.textContent).not.toContain("from Sky");
  fail = false;
  click("retry-env_a");
  await vi.waitFor(() =>
    expect(panel("env_a")?.querySelector(".pst")?.textContent).toBe(
      "Checked just now",
    ),
  );
  expect(lookups(calls).filter((l) => l.endsWith("true"))).toHaveLength(2);
  // the press took its button away; the keyboard lands back on the chip
  expect(document.activeElement).toBe(key("cnt-env_a"));
});

const failures = [
  ["an HTTP error", () => new Error("down")],
  ["a network error", () => new TypeError("fetch failed")],
] as const;

const SKY_LINE = "Couldn't load this from Sky";

test.each(failures)(
  "Sky's own read failing with %s says Sky couldn't load it, waits for nothing from GitHub, and Try again starts over from Sky's read",
  async (_, error) => {
    let fail = true;
    const w = countedWorld((_id, wait) => {
      if (fail && !wait) throw error();
      return building([prItem(1, "running", {})]);
    });
    const calls = signedIn(w);
    await vi.waitFor(() => expect(key("cnt-env_a")).not.toBeNull());
    click("cnt-env_a");
    await vi.waitFor(() =>
      expect(panel("env_a")?.querySelector(".pst .m")?.textContent).toBe(
        SKY_LINE,
      ),
    );
    expect(panel("env_a")?.textContent).not.toContain("GitHub");
    expect(key("retry-env_a")?.textContent).toBe("Try again");
    expect(lookups(calls)).toEqual(["env_a/building?wait=false"]);
    fail = false;
    click("retry-env_a");
    await vi.waitFor(() =>
      expect(panel("env_a")?.querySelector(".pst")?.textContent).toBe(
        "Checked just now",
      ),
    );
    expect(lookups(calls)).toEqual([
      "env_a/building?wait=false",
      "env_a/building?wait=false",
      "env_a/building?wait=true",
    ]);
    expect(panel("env_a")?.querySelectorAll(".bi")).toHaveLength(1);
  },
);

test.each(failures)(
  "the lookup call failing with %s after Sky's own read is GitHub's failure over Sky's items, and Try again asks GitHub again",
  async (_, error) => {
    let fail = true;
    const w = countedWorld((_id, wait) => {
      if (fail && wait) throw error();
      return building([prItem(1, "running", {})]);
    });
    const calls = signedIn(w);
    await vi.waitFor(() => expect(key("cnt-env_a")).not.toBeNull());
    click("cnt-env_a");
    await vi.waitFor(() =>
      expect(panel("env_a")?.querySelector(".pst .m")?.textContent).toContain(
        "Couldn't reach GitHub",
      ),
    );
    expect(panel("env_a")?.textContent).not.toContain(SKY_LINE);
    // what Sky already had stays
    expect(panel("env_a")?.querySelectorAll(".bi")).toHaveLength(1);
    fail = false;
    click("retry-env_a");
    await vi.waitFor(() =>
      expect(panel("env_a")?.querySelector(".pst")?.textContent).toBe(
        "Checked just now",
      ),
    );
    expect(lookups(calls)).toEqual([
      "env_a/building?wait=false",
      "env_a/building?wait=true",
      "env_a/building?wait=true&refresh=true",
    ]);
  },
);

test("the refresh button and Try again after a failed lookup ask past Sky's stored answer; opening a panel does not", async () => {
  let fail = false;
  const w = countedWorld((_id, wait) =>
    building([prItem(1, "running", {})], wait && fail ? "failed" : "ok"),
  );
  const calls = signedIn(w);
  await vi.waitFor(() => expect(key("cnt-env_a")).not.toBeNull());
  click("cnt-env_a");
  await vi.waitFor(() => expect(key("check-env_a")).not.toBeNull());
  expect(lookups(calls)).toEqual([
    "env_a/building?wait=false",
    "env_a/building?wait=true",
  ]);
  fail = true;
  click("check-env_a");
  await vi.waitFor(() => expect(key("retry-env_a")).not.toBeNull());
  fail = false;
  click("retry-env_a");
  await vi.waitFor(() => expect(key("check-env_a")).not.toBeNull());
  expect(lookups(calls).slice(2)).toEqual([
    "env_a/building?wait=true&refresh=true",
    "env_a/building?wait=true&refresh=true",
  ]);
});

test("a key refused while a panel asks Sky returns to sign-in, not to a panel saying Sky failed", async () => {
  const w = countedWorld((_id, wait) => {
    if (wait)
      throw json({ error: { code: "unauthorized", message: "no" } }, 401);
    return building([prItem(1, "running", {})]);
  });
  signedIn(w);
  await vi.waitFor(() => expect(key("cnt-env_a")).not.toBeNull());
  click("cnt-env_a");
  await vi.waitFor(() =>
    expect(text()).toContain("The key was refused. Sign in again."),
  );
  expect(q("input[type=password]")).not.toBeNull();
  expect(text()).not.toContain("Couldn't");
});

test("the panel's live line is one node from Checking GitHub to its failure, outside the busy list", async () => {
  let release: () => void = () => {};
  const held = new Promise<void>((r) => {
    release = r;
  });
  const w = countedWorld(async (_id, wait) => {
    if (wait) await held;
    return building([prItem(1, "running", {})], wait ? "failed" : "ok");
  });
  signedIn(w);
  await vi.waitFor(() => expect(key("cnt-env_a")).not.toBeNull());
  click("cnt-env_a");
  const line = () => panel("env_a")?.querySelector('[role="status"]');
  await vi.waitFor(() => expect(line()?.textContent).toBe("Checking GitHub"));
  const first = line();
  expect(first?.closest("[aria-busy]")).toBeNull();
  release();
  await vi.waitFor(() =>
    expect(line()?.textContent).toBe("Couldn't reach GitHub"),
  );
  expect(line()).toBe(first);
  expect(panel("env_a")?.querySelectorAll('[role="status"]')).toHaveLength(1);
});

test("an environment with no connector asks GitHub nothing, and says what it needs", async () => {
  const w = countedWorld(() =>
    building([prItem(1, "running", null)], "no-connector", null),
  );
  const calls = signedIn(w);
  await vi.waitFor(() => expect(key("cnt-env_a")).not.toBeNull());
  click("cnt-env_a");
  await vi.waitFor(() =>
    expect(panel("env_a")?.querySelector(".pst")?.textContent).toBe(
      "PR details need the GitHub connector",
    ),
  );
  expect(lookups(calls)).toEqual(["env_a/building?wait=false"]);
});

test("a count that fell to nothing reads 0 while its panel is open, and the row is quiet once it closes", async () => {
  const w = countedWorld(() => building([]));
  signedIn(w);
  await vi.waitFor(() => expect(key("cnt-env_a")).not.toBeNull());
  click("cnt-env_a");
  await vi.waitFor(() =>
    expect(panel("env_a")?.querySelector(".nil")?.textContent).toBe(
      "Nothing building",
    ),
  );
  expect(key("cnt-env_a")?.textContent).toBe("0");
  click("cnt-env_a");
  expect(key("cnt-env_a")).toBeNull();
});

test("a panel reopened while its last one is still fading out is the only element with its id", async () => {
  // the stylesheet's exit runs, so a closed panel stays a while on its way out
  vi.spyOn(Element.prototype, "getAnimations").mockReturnValue([
    {} as Animation,
  ]);
  const w = countedWorld(() => building([prItem(1, "running", {})]));
  signedIn(w);
  await vi.waitFor(() => expect(key("cnt-env_a")).not.toBeNull());
  click("cnt-env_a");
  await vi.waitFor(() => expect(q("#bld-env_a .bi")).not.toBeNull());
  click("cnt-env_a");
  expect(root.querySelector(".pnw[data-fx-leave]")).not.toBeNull();
  click("cnt-env_a");
  const named = root.querySelectorAll("#bld-env_a");
  expect(named).toHaveLength(1);
  expect(named[0]?.closest("[data-fx-leave]")).toBeNull();
  expect(key("cnt-env_a")?.getAttribute("aria-controls")).toBe("bld-env_a");
});

test("closing a panel from its zero chip keeps focus on the chip, which goes once focus moves on", async () => {
  const w = countedWorld(() => building([]));
  signedIn(w);
  await vi.waitFor(() => expect(key("cnt-env_a")).not.toBeNull());
  click("cnt-env_a");
  await vi.waitFor(() => expect(key("cnt-env_a")?.textContent).toBe("0"));
  const chip = key("cnt-env_a") as HTMLElement;
  chip.focus();
  chip.click();
  expect(panel("env_a")).toBeNull();
  expect(key("cnt-env_a")).toBe(chip);
  expect(document.activeElement).toBe(chip);
  expect(chip.getAttribute("aria-expanded")).toBe("false");
  // another chip pressed from the keyboard takes focus; the next render drops the zero one
  const other = key("cnt-env_c") as HTMLElement;
  other.focus();
  other.click();
  expect(key("cnt-env_a")).toBeNull();
  expect(document.activeElement).toBe(other);
});

test("a pull request's number focused while GitHub is checked keeps focus on its link when the answer lands", async () => {
  let release: () => void = () => {};
  const held = new Promise<void>((r) => {
    release = r;
  });
  const w = countedWorld(async (_id, wait) => {
    if (wait) await held;
    return building([prItem(1, "running", {})]);
  });
  signedIn(w);
  await vi.waitFor(() => expect(key("cnt-env_a")).not.toBeNull());
  click("cnt-env_a");
  const number = () => panel("env_a")?.querySelector<HTMLElement>(".pr.wt a.n");
  await vi.waitFor(() => expect(number()).not.toBeNull());
  number()?.focus();
  release();
  await vi.waitFor(() =>
    expect(panel("env_a")?.querySelector("a.pr .t")?.textContent).toBe(
      "Title 1",
    ),
  );
  expect(document.activeElement).toBe(panel("env_a")?.querySelector("a.pr"));
});

test("a run ending re-reads the environments, so the chip follows its new count", async () => {
  const w = countedWorld(() => building([]));
  await streaming(w);
  await vi.waitFor(() => expect(key("cnt-env_a")?.textContent).toBe("3"));
  w.envs = (w.envs as object[]).map((e) =>
    (e as { id: string }).id === "env_a" ? { ...e, buildingCount: 2 } : e,
  );
  w.pipes[0]?.push(
    sse({
      id: "e9",
      agentId: "agt_a",
      environmentId: "env_a",
      runId: "run_a",
      ts: new Date(NOW).toISOString(),
      type: "run.finished",
      payload: {},
    }),
  );
  await vi.waitFor(() => expect(key("cnt-env_a")?.textContent).toBe("2"));
});

test("a live count change flashes the chip once and refreshes its open panel from Sky", async () => {
  let items = [prItem(1, "running", {}), prItem(2, "running", {})];
  const w = countedWorld(() => building(items));
  const calls = await streaming(w);
  click("cnt-env_a");
  await vi.waitFor(() =>
    expect(panel("env_a")?.querySelector(".pst")?.textContent).toBe(
      "Checked just now",
    ),
  );
  items = [prItem(1, "running", {})];
  w.pipes[0]?.push(
    liveFrame({
      type: "environment.updated",
      environmentId: "env_a",
      environment: { ...(w.envs[0] as object), buildingCount: 1 },
    }),
  );
  await vi.waitFor(() =>
    expect(panel("env_a")?.querySelectorAll(".bi")).toHaveLength(1),
  );
  expect(key("cnt-env_a")?.textContent).toBe("1");
  expect(key("cnt-env_a")?.hasAttribute("data-fx-flash")).toBe(true);
  // Sky's own answer, without asking GitHub again; the line still says when GitHub was asked
  expect(lookups(calls).slice(-1)).toEqual(["env_a/building?wait=false"]);
  expect(panel("env_a")?.querySelector(".pst")?.textContent).toBe(
    "Checked just now",
  );
});

test("on a phone an opened panel brings its row to the top of the window; on a wide screen nothing scrolls", async () => {
  const scrolled: string[] = [];
  vi.spyOn(HTMLElement.prototype, "scrollIntoView").mockImplementation(
    function (this: HTMLElement, arg?: boolean | ScrollIntoViewOptions) {
      expect(arg).toMatchObject({ block: "start" });
      scrolled.push(this.dataset.env ?? this.dataset.key ?? "");
    },
  );
  const phone = viewport(true);
  signedIn(countedWorld(() => building([])));
  await vi.waitFor(() => expect(key("cnt-env_c")).not.toBeNull());
  click("cnt-env_a");
  click("cnt-env_c");
  expect(scrolled).toEqual(["env_a", "idle-env_c"]);
  phone.cross(false);
  click("cnt-env_a");
  click("cnt-env_a");
  expect(scrolled).toHaveLength(2);
});

test("no render or re-render of the page writes a style attribute, which the page's CSP refuses", async () => {
  const style = watchStyleAttribute();
  onTestFinished(style.stop);
  let t = NOW;
  const w = countedWorld(() =>
    building([
      prItem(1, "running", {}),
      prItem(2, "waiting_approval", { state: "draft" }),
    ]),
  );
  signedIn(w, { now: () => t });
  await vi.waitFor(() => expect(key("cnt-env_a")).not.toBeNull());
  const bar = q('[data-env="env_a"] .b');
  const left = bar?.style.left;
  click("cnt-env_a");
  await vi.waitFor(() =>
    expect(panel("env_a")?.querySelector(".pst")?.textContent).toBe(
      "Checked just now",
    ),
  );
  // the minute moves every bar and hour mark along its lane, in place
  t += 60_000;
  await vi.waitFor(() => expect(bar?.style.left).not.toBe(left), {
    timeout: 3_000,
  });
  expect(q('[data-env="env_a"] .b')).toBe(bar);
  expect(style.writes).toEqual([]);
});

test("after every render each live glyph's pulse, a panel's too, is set on the page's one clock", async () => {
  const anims = new Map<Element, Animation>();
  vi.spyOn(Element.prototype, "getAnimations").mockImplementation(function (
    this: Element,
  ) {
    if (!this.matches(".ic.running, .ic.waiting")) return [];
    let anim = anims.get(this);
    if (!anim) {
      const delay = Number.parseFloat(
        (this as SVGElement).style.animationDelay,
      );
      anim = {
        animationName: this.matches(".running") ? "live-run" : "live-wait",
        startTime: performance.now(),
        effect: { getTiming: () => ({ delay }) },
      } as unknown as Animation;
      anims.set(this, anim);
    }
    return [anim];
  });
  const w = countedWorld(() =>
    building([
      prItem(1, "running", {}),
      prItem(2, "waiting_approval", { state: "draft" }),
    ]),
  );
  signedIn(w);
  await vi.waitFor(() => expect(key("cnt-env_a")).not.toBeNull());
  click("cnt-env_a");
  await vi.waitFor(() =>
    expect(panel("env_a")?.querySelector(".pst")?.textContent).toBe(
      "Checked just now",
    ),
  );
  const glyphs = [...root.querySelectorAll(".ic.running, .ic.waiting")];
  expect(panel("env_a")?.querySelectorAll(".ic.running")).toHaveLength(1);
  expect(panel("env_a")?.querySelectorAll(".ic.waiting")).toHaveLength(1);
  // where each pulse's cycle began, which is the clock's start for every one on the beat
  const origins = glyphs.map((g) => {
    const anim = anims.get(g);
    return Number(anim?.startTime) + Number(anim?.effect?.getTiming().delay);
  });
  expect(origins.every(Number.isFinite)).toBe(true);
  // alignLive leaves a pulse within 1ms of the clock where it is, and `start + delay` rounds as a float, so equal means within 2ms
  expect(Math.max(...origins) - Math.min(...origins)).toBeLessThan(2);
});
