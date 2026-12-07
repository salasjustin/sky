import { type Api, ApiError, createApi } from "./api.js";
import { keyStore } from "./auth.js";
import {
  type AgentRow,
  applyEvent,
  type EnvironmentRow,
  type Item,
  mergeList,
  overview,
  type StreamEvent,
} from "./model.js";
import { followStream } from "./sse.js";
import {
  type Credential,
  clampWeight,
  lastWeightChange,
  saveSummary,
  finding as subscriptionFinding,
  subscriptionRows,
  useFirstWeight,
} from "./subscriptions.js";
import { clock, clockSeconds } from "./time.js";
import {
  type CopyState,
  deniedView,
  environmentsView,
  errorView,
  h,
  loginView,
  offlineBanner,
  shell,
  subscriptionsView,
  type Tab,
} from "./view.js";

export type AppDeps = {
  storage?: Storage;
  fetch?: typeof fetch;
  now?: () => number;
  clipboard?: { writeText: (text: string) => Promise<void> } | undefined;
  /** Whether to say Cmd rather than Ctrl when copying by hand. */
  mac?: boolean;
  /** Shortens the waits a test would otherwise sit through. */
  pollMs?: number;
  baseDelayMs?: number;
};

const COPIED_MS = 2_000;
const SELECT_MS = 10_000;

/** Mounts the dashboard in `root`; returns a function that tears it down. */
export function mountApp(root: HTMLElement, deps: AppDeps = {}) {
  const store = keyStore(deps.storage);
  const now = deps.now ?? (() => Date.now());
  const doFetch: typeof fetch = deps.fetch ?? ((...args) => fetch(...args));
  const stops: (() => void)[] = [];
  const stopAll = () => {
    for (const stop of stops.splice(0)) stop();
  };

  // what a screen reader hears when a button changes; it lives outside what render replaces
  const live = h("div", { class: "sr", role: "status" });
  const screen = h("div", { class: "screen" });
  root.replaceChildren(screen, live);

  function signOut(message?: string) {
    stopAll();
    store.clear();
    // the next key starts on Environments, not where this one left off
    history.replaceState(null, "", location.pathname + location.search);
    showLogin(message);
  }

  function showLogin(message = "", checking = false) {
    stopAll();
    document.title = "Sky";
    screen.replaceChildren(
      loginView({
        message,
        checking,
        onSubmit: (key) => {
          showLogin("", true);
          void createApi(key, () => {}, doFetch)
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
              showLogin(
                err instanceof ApiError && err.status === 401
                  ? "That key was not accepted."
                  : "Could not reach Sky.",
              );
            });
        },
      }),
    );
  }

  function showDashboard(key: string) {
    stopAll();
    const api = createApi(
      key,
      () => signOut("The key was refused. Sign in again."),
      doFetch,
    );
    stops.push(dashboard(key, api));
  }

  function dashboard(key: string, api: Api) {
    let envs: EnvironmentRow[] = [];
    let agents: AgentRow[] = [];
    let creds: Credential[] = [];
    let envsDenied = false;
    let agentsDenied = false;
    let credsState: "loading" | "ok" | "denied" | "error" = "loading";
    let loaded = false;
    let updatedAt: number | null = null;
    let offlineAt: number | null = null;
    let nextAttemptAt: number | null = null;
    // whether the stream is open and healthy, which counts as knowing the page is current
    let streamLive = false;

    const copies = new Map<string, CopyState>();
    const copyTimers = new Map<string, ReturnType<typeof setTimeout>>();
    let selected: string | null = null;

    const edits = new Map<string, number>();
    let saving = false;
    let failure: string | null = null;
    let savedAt: number | null = null;

    const tabFromHash = (): Tab =>
      location.hash === "#/subscriptions" ? "subscriptions" : "environments";

    let stopped = false;

    function render() {
      if (stopped) return;
      const t = now();
      const clockNow = offlineAt ?? t;
      let tab = tabFromHash();
      if (tab === "subscriptions" && credsState === "denied") {
        // a key that can't read subscriptions has no such tab; send it to Environments
        tab = "environments";
        history.replaceState(null, "", location.pathname + location.search);
      }
      const view = overview(envs, agents, {
        now: clockNow,
        offlineAt: offlineAt ?? undefined,
      });
      const denied = envsDenied || agentsDenied;
      document.title =
        !denied && view.attention > 0 ? `(${view.attention}) Sky` : "Sky";
      const offline = offlineAt !== null;
      const banner = offline
        ? offlineBanner({
            lastAt: updatedAt === null ? null : clockSeconds(updatedAt),
            secondsLeft:
              nextAttemptAt === null
                ? null
                : Math.max(0, Math.ceil((nextAttemptAt - t) / 1000)),
            onRetry: retryNow,
          })
        : null;
      const stamp = loaded ? stampText() : null;
      const base = {
        keyTail: key.slice(-4),
        tab,
        showSubscriptions: credsState === "ok",
        attention: denied || !loaded ? null : view.attention,
        banner,
        onTab: (next: Tab) => {
          location.hash = next === "subscriptions" ? "#/subscriptions" : "#/";
          render();
        },
        onSignOut: () => signOut(),
      };
      let page: Node;
      if (tab === "subscriptions") {
        const rows = subscriptionRows(creds, edits, clockNow);
        page = shell({
          ...base,
          title: "Subscriptions",
          stamp: null,
          finding:
            credsState === "ok"
              ? subscriptionFinding(
                  subscriptionRows(creds, new Map(), clockNow),
                  clockNow,
                )
              : null,
          figures: null,
          body:
            credsState === "denied"
              ? deniedView()
              : credsState === "loading"
                ? h("p", { class: "denied" }, "Loading subscriptions")
                : credsState === "error"
                  ? errorView(
                      "Could not read subscriptions.",
                      () => void refresh(),
                    )
                  : subscriptionsView({
                      rows,
                      credentials: creds,
                      now: clockNow,
                      offline,
                      footer: footerState(rows),
                      onStep: step,
                      onFirst: useFirst,
                      onCancel: cancel,
                      onSave: () => void save(),
                    }),
        });
      } else {
        page = shell({
          ...base,
          title: "Environments",
          stamp,
          finding: denied || !loaded ? null : view.finding,
          figures:
            denied || !loaded
              ? null
              : [
                  {
                    label: "Needs attention",
                    value: view.attention,
                    lead: true,
                  },
                  { label: "Working", value: view.working },
                  { label: "Idle", value: view.idle.length },
                  { label: "Environments", value: view.total },
                ],
          body: denied
            ? deniedView()
            : !loaded
              ? h("p", { class: "denied" }, "Loading environments")
              : environmentsView({
                  overview: view,
                  now: clockNow,
                  offline,
                  copy: (id) => copies.get(id) ?? "idle",
                  hint: `Press ${(deps.mac ?? isMac()) ? "Cmd" : "Ctrl"}+C to copy`,
                  onCopy: (item) => void copy(item),
                }),
        });
      }
      // a re-render keeps the keyboard where it was
      const active = document.activeElement as HTMLElement | null;
      const focusKey = active?.dataset?.key;
      screen.replaceChildren(page);
      if (focusKey)
        for (const el of screen.querySelectorAll<HTMLElement>("[data-key]"))
          if (el.dataset.key === focusKey && !el.hasAttribute("disabled")) {
            el.focus();
            break;
          }
      if (selected) selectMessage(selected);
    }

    /** The last moment the page knew it was current: now, while the stream is open and healthy. */
    const currentAt = () => (streamLive ? now() : updatedAt);

    function stampText() {
      const at = currentAt();
      return at === null
        ? null
        : `${offlineAt !== null ? "Last update" : "Updated"} ${clockSeconds(at)}`;
    }

    function selectMessage(envId: string) {
      for (const el of screen.querySelectorAll("[data-msg]"))
        if (el.getAttribute("data-msg") === envId) {
          const range = document.createRange();
          range.selectNodeContents(el);
          const sel = window.getSelection();
          sel?.removeAllRanges();
          sel?.addRange(range);
        }
    }

    function setCopy(envId: string, state: CopyState, ms: number) {
      clearTimeout(copyTimers.get(envId));
      copies.set(envId, state);
      selected = state === "select" ? envId : null;
      copyTimers.set(
        envId,
        setTimeout(() => {
          copies.delete(envId);
          if (selected === envId) selected = null;
          render();
        }, ms),
      );
      render();
    }

    async function copy(item: Item) {
      const text = item.message;
      if (text === null) return;
      const clipboard =
        "clipboard" in deps ? deps.clipboard : navigator.clipboard;
      try {
        if (!clipboard) throw new Error("no clipboard");
        await clipboard.writeText(text);
        live.textContent = "Message copied";
        setCopy(item.env.id, "copied", COPIED_MS);
      } catch {
        // without permission, the text is selected for the person to copy
        setCopy(item.env.id, "select", SELECT_MS);
      }
    }

    function footerState(rows: ReturnType<typeof subscriptionRows>) {
      const changed = rows.some((r) => r.changed);
      if (failure !== null)
        return { kind: "failed", message: failure, saving } as const;
      if (changed)
        return { kind: "edit", summary: saveSummary(rows), saving } as const;
      if (savedAt !== null)
        return { kind: "saved", at: clock(savedAt) } as const;
      return { kind: "none" } as const;
    }

    const rowsNow = () => subscriptionRows(creds, edits, offlineAt ?? now());

    function setEdit(name: string, weight: number) {
      const saved = creds.find((c) => c.name === name)?.weight ?? 1;
      if (weight === saved) edits.delete(name);
      else edits.set(name, weight);
      failure = null;
      savedAt = null;
      render();
    }

    function step(name: string, delta: number) {
      const row = rowsNow().find((r) => r.credential.name === name);
      if (row) setEdit(name, clampWeight(row.weight + delta));
    }

    function useFirst(name: string) {
      setEdit(name, useFirstWeight(rowsNow(), name));
    }

    function cancel() {
      edits.clear();
      failure = null;
      render();
    }

    async function save() {
      const changed = rowsNow().filter((r) => r.changed);
      if (changed.length === 0 || saving) return;
      saving = true;
      render();
      const results = await Promise.allSettled(
        changed.map((r) => api.setWeight(r.credential.name, r.weight)),
      );
      // read the server again, so the page never claims a change that didn't land
      let reread = true;
      try {
        creds = await api.credentials();
      } catch {
        reread = false;
      }
      saving = false;
      for (const name of [...edits.keys()]) {
        const c = creds.find((x) => x.name === name);
        if (!c || c.weight === edits.get(name)) edits.delete(name);
      }
      const rows = rowsNow();
      const left = rows.filter((r) => r.changed).length;
      const failed = results.some((r) => r.status === "rejected");
      if (reread && !failed && left === 0) {
        failure = null;
        savedAt = now();
      } else {
        const firstNow = subscriptionRows(creds, new Map(), now()).find(
          (r) =>
            !r.credential.limitedUntil ||
            Date.parse(r.credential.limitedUntil) <= now(),
        );
        const landed = changed.length - left;
        const lastChange = lastWeightChange(creds);
        const first = firstNow?.credential.name;
        failure = !reread
          ? "Couldn't save the weights, and couldn't read them back, so what this page shows may be out of date."
          : landed === 0
            ? `Couldn't save the weights. Nothing changed${first ? `, and ${first} still goes first` : ""}.${lastChange === null ? "" : ` Last saved at ${clock(lastChange)}.`}`
            : `Couldn't save every weight. ${landed} of ${changed.length} saved${first ? `, and ${first} goes first now` : ""}.`;
      }
      render();
    }

    /** One read of what the page shows. A key without access to a part is told so; a failed read keeps what the page had. */
    async function refresh() {
      const [e, a, c] = await Promise.allSettled([
        api.environments(),
        api.agents(),
        api.credentials(),
      ]);
      const t = now();
      const failed = (r: PromiseSettledResult<unknown>) =>
        r.status === "rejected" &&
        !(r.reason instanceof ApiError && r.reason.notAllowed);
      if (e.status === "fulfilled") {
        envs = e.value;
        envsDenied = false;
      } else envsDenied = e.reason instanceof ApiError && e.reason.notAllowed;
      if (a.status === "fulfilled") {
        agents = mergeList(agents, a.value);
        agentsDenied = false;
      } else agentsDenied = a.reason instanceof ApiError && a.reason.notAllowed;
      // the tab is for admin keys: any other key doesn't see it
      if (c.status === "fulfilled") {
        if (!saving) creds = c.value;
        credsState = "ok";
      } else if (c.reason instanceof ApiError && c.reason.notAllowed)
        credsState = "denied";
      else if (credsState === "loading") credsState = "error";
      if (failed(e) || failed(a)) {
        updatedAt = currentAt() ?? updatedAt;
        offlineAt ??= updatedAt ?? t;
      } else {
        loaded = true;
        updatedAt = t;
        offlineAt = null;
        nextAttemptAt = null;
      }
      render();
    }

    function retryNow() {
      feed.retryNow();
      void refresh();
    }

    let refreshTimer: ReturnType<typeof setTimeout> | undefined;
    const scheduleRefresh = () => {
      clearTimeout(refreshTimer);
      refreshTimer = setTimeout(() => void refresh(), 400);
    };

    // durations move a minute at a time; the offline countdown moves each second
    let ticks = 0;
    const tick = setInterval(() => {
      ticks++;
      if (offlineAt !== null || ticks % 30 === 0) render();
      else {
        // the time moves each second; the rest of the page only when it changes
        const text = stampText();
        const el = screen.querySelector(".stamp");
        if (el && text) el.textContent = text;
      }
    }, 1_000);
    const onHash = () => render();
    window.addEventListener("hashchange", onHash);

    let wasDown = false;
    const feed = followStream({
      path: "/v1/stream",
      key,
      fetch: doFetch,
      pollMs: deps.pollMs ?? 15_000,
      baseDelayMs: deps.baseDelayMs ?? 1_000,
      poll: refresh,
      onUnauthorized: () => signOut("The key was refused. Sign in again."),
      onWait: (ms) => {
        nextAttemptAt = now() + ms;
        if (offlineAt !== null) render();
      },
      onStatus: (s) => {
        if (s === "live") {
          streamLive = true;
          // what happened while the stream was down is one read away
          if (wasDown) scheduleRefresh();
          nextAttemptAt = null;
          wasDown = false;
        } else {
          // the page was current while the stream was open; from here it only knows what it had
          if (streamLive) updatedAt = now();
          streamLive = false;
          wasDown = true;
          // the stream may only have dropped: a read tells that from a lost connection
          void refresh();
        }
      },
      onFrame: (frame) => {
        let event: StreamEvent;
        try {
          event = JSON.parse(frame.data) as StreamEvent;
        } catch {
          return;
        }
        if (!event.agentId) return;
        const next = applyEvent(agents, event);
        agents = next.rows;
        updatedAt = now();
        if (offlineAt !== null) {
          offlineAt = null;
          nextAttemptAt = null;
        }
        render();
        if (next.refetch) scheduleRefresh();
        return undefined;
      },
    });
    void refresh();
    render();
    return () => {
      stopped = true;
      feed();
      clearInterval(tick);
      clearTimeout(refreshTimer);
      for (const timer of copyTimers.values()) clearTimeout(timer);
      window.removeEventListener("hashchange", onHash);
    };
  }

  const existing = store.load();
  if (existing) showDashboard(existing);
  else showLogin();
  return stopAll;
}

function isMac() {
  return /Mac|iPhone|iPad/.test(navigator.platform || navigator.userAgent);
}
