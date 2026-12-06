import {
  type Api,
  ApiError,
  type Credential,
  createApi,
  type RunSummary,
} from "./api.js";
import { keyStore } from "./auth.js";
import {
  type AgentRow,
  applyEvent,
  type EnvironmentRow,
  type Filters,
  matches,
  mergeList,
  newestFirst,
  type StateFilter,
  type StreamEvent,
} from "./model.js";
import { type FeedStatus, followStream } from "./sse.js";
import {
  attentionStrip,
  h,
  overview,
  RunFeed,
  runHeader,
  subscriptionsPanel,
} from "./view.js";

export type AppDeps = {
  storage?: Storage;
  fetch?: typeof fetch;
  now?: () => number;
  /** Shortens the waits a test would otherwise sit through. */
  pollMs?: number;
  baseDelayMs?: number;
};

const STATE_OPTIONS: [StateFilter, string][] = [
  ["recent", "Everything but finished over 24 h ago"],
  ["all", "All states"],
  ["running", "Running"],
  ["waiting", "Waiting on a person"],
  ["finished", "Finished"],
  ["failed", "Failed or stopped"],
  ["idle", "Idle"],
];

const INDICATOR_TEXT: Record<FeedStatus, string> = {
  live: "live",
  reconnecting: "reconnecting",
  polling: "polling",
};

/** Mounts the dashboard in `root`; returns a function that tears it down. */
export function mountApp(root: HTMLElement, deps: AppDeps = {}) {
  const store = keyStore(deps.storage);
  const now = deps.now ?? (() => Date.now());
  const doFetch: typeof fetch = deps.fetch ?? ((...args) => fetch(...args));
  const stops: (() => void)[] = [];
  const stopAll = () => {
    for (const stop of stops.splice(0)) stop();
  };

  function signOut(message?: string) {
    removeHash();
    stopAll();
    store.clear();
    showLogin(message);
  }

  function showLogin(message?: string) {
    stopAll();
    const input = h("input", {
      type: "password",
      name: "key",
      autocomplete: "off",
      required: true,
      "aria-label": "Sky API key",
      placeholder: "Sky API key",
    }) as HTMLInputElement;
    const error = h("p", { class: "error", role: "alert" }, message);
    const form = h(
      "form",
      { class: "login card" },
      h("h1", {}, "Sky"),
      h(
        "p",
        { class: "muted" },
        "Paste a Sky API key. It stays in this tab until you close it or sign out.",
      ),
      input,
      h("button", { type: "submit" }, "Sign in"),
      error,
    ) as HTMLFormElement;
    form.addEventListener("submit", (event) => {
      event.preventDefault();
      const key = input.value.trim();
      if (!key) return;
      error.textContent = "Checking the key…";
      const api = createApi(key, () => {}, doFetch);
      api
        .environments()
        .catch((err: unknown) => {
          // a key that can't list environments is still a key; the page says so where it matters
          if (err instanceof ApiError && err.notAllowed) return;
          throw err;
        })
        .then(() => {
          store.save(key);
          showDashboard(key);
        })
        .catch((err: unknown) => {
          error.textContent =
            err instanceof ApiError && err.status === 401
              ? "That key was not accepted."
              : "Could not reach the API.";
        });
    });
    root.replaceChildren(form);
  }

  function showDashboard(key: string) {
    stopAll();
    const api = createApi(
      key,
      () => signOut("The key was refused. Sign in again."),
      doFetch,
    );
    const indicator = h("span", { class: "indicator", role: "status" }, "");
    const setIndicator = (s: FeedStatus | "") => {
      indicator.textContent = s ? INDICATOR_TEXT[s] : "";
      indicator.className = `indicator indicator-${s || "none"}`;
    };
    const page = h("main", { id: "page" });
    root.replaceChildren(
      h(
        "header",
        { class: "top" },
        h("a", { class: "title", href: "#/" }, "Sky"),
        indicator,
        h(
          "button",
          { type: "button", class: "ghost", click: () => signOut() },
          "Sign out",
        ),
      ),
      page,
    );
    const route = () => {
      stopAll();
      setIndicator("");
      const match = /^#\/agent\/([^/]+)(?:\/([^/]+))?$/.exec(location.hash);
      const ctx: Ctx = {
        api,
        page,
        setIndicator,
        stops,
        now,
        doFetch,
        key,
        deps,
        signOut,
      };
      // the hash holds each id percent-encoded; decode once here so every later use encodes once
      if (match?.[1])
        runPage(
          ctx,
          fromHash(match[1]),
          match[2] ? fromHash(match[2]) : undefined,
        );
      else overviewPage(ctx);
    };
    window.addEventListener("hashchange", route);
    // the listener outlives a route's own stops, so sign-out and unmount remove it
    removeHash = () => window.removeEventListener("hashchange", route);
    route();
  }

  let removeHash = () => {};
  const existing = store.load();
  if (existing) showDashboard(existing);
  else showLogin();
  return () => {
    removeHash();
    stopAll();
  };
}

type Ctx = {
  api: Api;
  page: HTMLElement;
  setIndicator: (s: FeedStatus | "") => void;
  stops: (() => void)[];
  now: () => number;
  doFetch: typeof fetch;
  key: string;
  deps: AppDeps;
  signOut: (message?: string) => void;
};

function overviewPage({
  api,
  page,
  setIndicator,
  stops,
  now,
  doFetch,
  key,
  deps,
  signOut,
}: Ctx) {
  let envs: EnvironmentRow[] = [];
  let rows: AgentRow[] = [];
  let creds: Credential[] | null = null;
  let envsDenied = false;
  let agentsDenied = false;
  const changes = new Map<string, string>();
  const asked = new Set<string>();
  const filters: Filters = { env: "", state: "recent", text: "" };

  const attentionEl = h("div", {});
  const filtersEl = h("div", { class: "filters" });
  const overviewEl = h("div", {});
  const subsEl = h("div", {});
  page.replaceChildren(attentionEl, filtersEl, overviewEl, subsEl);

  const envSelect = h("select", {
    "aria-label": "Environment",
  }) as HTMLSelectElement;
  const stateSelect = h(
    "select",
    { "aria-label": "State" },
    ...STATE_OPTIONS.map(([value, label]) => h("option", { value }, label)),
  ) as HTMLSelectElement;
  const search = h("input", {
    type: "search",
    placeholder: "Search environment, agent or branch",
    "aria-label": "Search",
  }) as HTMLInputElement;
  filtersEl.append(envSelect, stateSelect, search);
  const onFilter = () => {
    filters.env = envSelect.value;
    filters.state = stateSelect.value as StateFilter;
    filters.text = search.value;
    render();
    void lookups();
  };
  envSelect.addEventListener("change", onFilter);
  stateSelect.addEventListener("change", onFilter);
  search.addEventListener("input", onFilter);

  function render() {
    const t = now();
    if (agentsDenied) {
      attentionEl.replaceChildren(
        h("p", { class: "muted" }, "Agents: not allowed for this key"),
      );
    } else {
      attentionEl.replaceChildren(attentionStrip(rows, t));
    }
    const current = envSelect.value;
    envSelect.replaceChildren(
      h("option", { value: "" }, "All environments"),
      ...envs.map((e) => h("option", { value: e.id }, e.name)),
    );
    envSelect.value = envs.some((e) => e.id === current) ? current : "";
    const visible = newestFirst(rows.filter((r) => matches(r, filters, t)));
    const shownEnvs = envs.filter((e) => !filters.env || e.id === filters.env);
    overviewEl.replaceChildren(
      overview({
        envs: shownEnvs,
        rows,
        visible,
        now: t,
        changes,
        denied: envsDenied,
      }),
    );
    if (creds) subsEl.replaceChildren(subscriptionsPanel(creds));
    else subsEl.replaceChildren();
  }

  /** What the list doesn't carry: the open request of a waiting agent, and the link of an ended run. */
  async function lookups() {
    const t = now();
    const wanted = rows.filter((r) => matches(r, filters, t));
    const jobs: (() => Promise<void>)[] = [];
    for (const row of wanted) {
      const run = row.run;
      if (!run) continue;
      const waiting =
        run.state === "waiting_approval" || run.state === "waiting_answer";
      if (waiting && !run.pending) {
        jobs.push(async () => {
          const list = await api.runs(row.id);
          const found = list.find((r) => r.id === run.id)?.pendingRequest;
          if (!found) return;
          rows = rows.map((r) =>
            r.id === row.id && r.run?.id === run.id
              ? { ...r, run: { ...r.run, pending: found } }
              : r,
          );
        });
      } else if (run.endedAt && !asked.has(run.id)) {
        asked.add(run.id);
        jobs.push(async () => {
          const found = (await api.runs(row.id)).find((r) => r.id === run.id);
          if (found?.compareUrl && found.rollup?.published)
            changes.set(run.id, found.compareUrl);
        });
      }
    }
    // a few at a time, so a long list doesn't open a burst of requests
    const queue = jobs.slice();
    await Promise.all(
      Array.from({ length: Math.min(4, queue.length) }, async () => {
        for (let job = queue.shift(); job; job = queue.shift()) {
          try {
            await job();
          } catch {
            // a row without its extra stays without it
          }
        }
      }),
    );
    if (jobs.length > 0) render();
  }

  async function refresh() {
    const [e, a, c] = await Promise.allSettled([
      api.environments(),
      api.agents(),
      api.credentials(),
    ]);
    if (e.status === "fulfilled") {
      envs = e.value;
      envsDenied = false;
    } else envsDenied = e.reason instanceof ApiError && e.reason.notAllowed;
    if (a.status === "fulfilled") {
      rows = mergeList(rows, a.value);
      agentsDenied = false;
    } else agentsDenied = a.reason instanceof ApiError && a.reason.notAllowed;
    // the panel is for admin keys: any other key hides it
    creds = c.status === "fulfilled" ? c.value : null;
    render();
    await lookups();
  }

  let refreshTimer: ReturnType<typeof setTimeout> | undefined;
  const scheduleRefresh = () => {
    clearTimeout(refreshTimer);
    refreshTimer = setTimeout(() => void refresh(), 400);
  };

  const tick = setInterval(render, 30_000);
  const slow = setInterval(
    () =>
      void api
        .environments()
        .then((v) => {
          envs = v;
          render();
        })
        .catch(() => {}),
    60_000,
  );
  stops.push(() => {
    clearInterval(tick);
    clearInterval(slow);
    clearTimeout(refreshTimer);
  });

  let wasPolling = false;
  void refresh();
  stops.push(
    followStream({
      path: "/v1/stream",
      key,
      fetch: doFetch,
      pollMs: deps.pollMs ?? 15_000,
      baseDelayMs: deps.baseDelayMs ?? 1_000,
      poll: refresh,
      onUnauthorized: () => signOut("The key was refused. Sign in again."),
      onStatus: (s) => {
        setIndicator(s);
        // what happened while the stream was down is one read away
        if (s === "live" && wasPolling) scheduleRefresh();
        wasPolling = s === "polling";
      },
      onFrame: (frame) => {
        let event: StreamEvent;
        try {
          event = JSON.parse(frame.data) as StreamEvent;
        } catch {
          return;
        }
        if (!event.agentId) return;
        const next = applyEvent(rows, event);
        rows = next.rows;
        render();
        if (next.refetch) scheduleRefresh();
        else if (event.type === "run.waiting") void lookups();
        return undefined;
      },
    }),
  );
}

function fromHash(segment: string) {
  try {
    return decodeURIComponent(segment);
  } catch {
    return segment;
  }
}

function runPage(
  { api, page, setIndicator, stops, doFetch, key, deps, signOut }: Ctx,
  agentId: string,
  runId: string | undefined,
) {
  const headerEl = h("div", { class: "run-header" });
  const feed = new RunFeed();
  const follow = h("input", {
    type: "checkbox",
    checked: true,
    id: "follow",
  }) as HTMLInputElement;
  follow.checked = true;
  follow.addEventListener("change", () => {
    feed.follow = follow.checked;
    if (feed.follow) feed.scrollToEnd();
  });
  const picker = h("select", { "aria-label": "Run" }) as HTMLSelectElement;
  const summaryEl = h("div", {});
  page.replaceChildren(
    h("p", {}, h("a", { href: "#/" }, "← All environments")),
    h("h2", {}, agentId),
    h(
      "div",
      { class: "run-controls" },
      picker,
      h("label", { class: "follow" }, follow, " Follow"),
    ),
    headerEl,
    summaryEl,
    feed.el,
  );

  let runs: RunSummary[] = [];
  let current: string | undefined = runId;

  function renderHeader() {
    const run = runs.find((r) => r.id === current);
    if (!run) {
      headerEl.replaceChildren(h("p", { class: "muted" }, "No such run."));
      return;
    }
    headerEl.replaceChildren(runHeader(run, feed.prUrl));
    if (run.error) headerEl.append(h("p", { class: "error" }, run.error));
    if (run.summary && !feed.summary)
      summaryEl.replaceChildren(h("p", { class: "msg wrap" }, run.summary));
  }

  async function load() {
    try {
      runs = await api.runs(agentId);
    } catch (err) {
      headerEl.replaceChildren(
        h(
          "p",
          { class: "muted" },
          err instanceof ApiError && err.notAllowed
            ? "Not allowed for this key"
            : "Could not read this agent's runs.",
        ),
      );
      return false;
    }
    const first = runs[0];
    current ??= first?.id;
    picker.replaceChildren(
      ...runs.map((r, i) =>
        h(
          "option",
          { value: r.id },
          `${i === 0 ? "latest · " : ""}${new Date(r.createdAt).toLocaleString()} · ${r.status}`,
        ),
      ),
    );
    if (current) picker.value = current;
    renderHeader();
    return true;
  }

  picker.addEventListener("change", () => {
    location.hash = `#/agent/${encodeURIComponent(agentId)}/${encodeURIComponent(picker.value)}`;
  });

  void load().then((ok) => {
    if (!ok || !current) return;
    const run = current;
    stops.push(
      followStream({
        path: `/v1/agents/${encodeURIComponent(agentId)}/runs/${encodeURIComponent(run)}/stream`,
        key,
        fetch: doFetch,
        pollMs: deps.pollMs ?? 15_000,
        baseDelayMs: deps.baseDelayMs ?? 1_000,
        poll: async () => {
          await load();
        },
        onStatus: setIndicator,
        onUnauthorized: () => signOut("The key was refused. Sign in again."),
        onFrame: (frame) => {
          try {
            feed.add(JSON.parse(frame.data) as StreamEvent);
          } catch {
            return undefined;
          }
          if (feed.ended) {
            void load();
            return true;
          }
          return undefined;
        },
      }),
    );
    // the run's cost and state change as it goes
    const refresh = setInterval(() => void load(), 30_000);
    stops.push(() => clearInterval(refresh));
  });
}
