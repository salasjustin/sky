import { type Api, ApiError, createApi } from "./api.js";
import { keyStore } from "./auth.js";
import { attachDrag } from "./drag.js";
import {
  type AgentRow,
  applyEvent,
  type EnvironmentRow,
  type LaneEnv,
  mergeList,
  type StreamEvent,
} from "./model.js";
import { type Item, overview } from "./overview.js";
import { followStream } from "./sse.js";
import {
  type Credential,
  heading,
  inOrder,
  sameOrder,
} from "./subscriptions.js";
import { clock } from "./time.js";
import {
  type CopyState,
  deniedView,
  environmentsView,
  errorView,
  type Feedback,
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

  // what a screen reader hears; it lives outside what render replaces
  const live = h("div", { class: "sr", role: "status", "aria-live": "polite" });
  const announce = (text: string) => {
    live.textContent = "";
    // a changed node is what makes a reader speak the same words twice
    queueMicrotask(() => {
      live.textContent = text;
    });
  };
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
    let lanes: LaneEnv[] = [];
    let creds: Credential[] = [];
    let serverExhaust = false;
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

    // the credential order the page shows: the server's until a move is made
    let localOrder: string[] | null = null;
    let localExhaust: boolean | null = null;
    let seq = 0;
    let switchSeq = 0;
    // what Try again beside the switch writes
    let retrySwitch: boolean | null = null;
    let rowFeedback: { name: string; feedback: Feedback } | null = null;
    let switchFeedback: Feedback = { kind: "none" };
    // what Undo and Try again write
    let undo: { order: string[]; was: string[]; name: string } | null = null;
    let retry: { order: string[]; was: string[]; name: string } | null = null;
    let dragging = false;
    let renderDeferred = false;
    // the control to put keyboard focus on after the next render, when the one pressed is gone
    let pendingFocus: string | null = null;

    const tabFromHash = (): Tab =>
      location.hash === "#/subscriptions" ? "subscriptions" : "environments";

    let stopped = false;

    const orderedNames = () => {
      const server = inOrder(creds).map((c) => c.name);
      if (!localOrder) return server;
      // a credential the server has since added or dropped joins or leaves the local order
      const known = localOrder.filter((n) => server.includes(n));
      return [...known, ...server.filter((n) => !known.includes(n))];
    };
    const exhaustNow = () => localExhaust ?? serverExhaust;

    function render() {
      if (stopped) return;
      if (dragging) {
        renderDeferred = true;
        return;
      }
      renderDeferred = false;
      const t = now();
      const clockNow = offlineAt ?? t;
      let tab = tabFromHash();
      if (tab === "subscriptions" && credsState === "denied") {
        // a key that can't read subscriptions has no such tab; send it to Environments
        tab = "environments";
        history.replaceState(null, "", location.pathname + location.search);
      }
      const view = overview(envs, agents, lanes, {
        now: clockNow,
        offlineAt: offlineAt ?? undefined,
      });
      const denied = envsDenied || agentsDenied;
      const blocked = denied || !loaded ? null : view.blocked.length;
      document.title = blocked ? `(${blocked}) Sky` : "Sky";
      const offline = offlineAt !== null;
      const banner = offline
        ? offlineBanner({
            lastAt: updatedAt === null ? null : clock(updatedAt),
            secondsLeft:
              nextAttemptAt === null
                ? null
                : Math.max(0, Math.ceil((nextAttemptAt - t) / 1000)),
            onRetry: retryNow,
          })
        : null;
      const base = {
        tab,
        showSubscriptions: credsState === "ok",
        blocked,
        banner,
        onTab: (next: Tab) => {
          location.hash = next === "subscriptions" ? "#/subscriptions" : "#/";
          rowFeedback = null;
          switchFeedback = { kind: "none" };
          render();
        },
        onSignOut: () => signOut(),
      };
      let page: Node;
      if (tab === "subscriptions") {
        const byName = new Map(creds.map((c) => [c.name, c]));
        const rows = orderedNames().flatMap((n) => byName.get(n) ?? []);
        page = shell({
          ...base,
          title:
            credsState === "ok" ? heading(rows, exhaustNow()) : "Subscriptions",
          stamp: null,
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
                      exhaustFirst: exhaustNow(),
                      now: clockNow,
                      rowFeedback,
                      switchFeedback,
                      onToggle: () => void toggle(),
                      onUndo: () => {
                        if (!undo) return;
                        pendingFocus = `grip-${undo.name}`;
                        void writeOrder(undo.order, undo.was, undo.name, false);
                      },
                      onRetry: () => {
                        if (!retry) return;
                        pendingFocus = `grip-${retry.name}`;
                        void writeOrder(
                          retry.order,
                          retry.was,
                          retry.name,
                          true,
                        );
                      },
                      onRetrySwitch: () => {
                        if (retrySwitch === null) return;
                        pendingFocus = "switch";
                        void toggle(retrySwitch);
                      },
                    }),
        });
      } else {
        page = shell({
          ...base,
          title: denied || !loaded ? "Environments" : view.finding,
          stamp: loaded && !denied ? stampText() : null,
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
      detachDrag?.();
      screen.replaceChildren(page);
      const list = screen.querySelector<HTMLElement>(".slist");
      detachDrag = list
        ? attachDrag({
            list,
            announce,
            onActive: (on) => {
              dragging = on;
              if (on) {
                rowFeedback = null;
                switchFeedback = { kind: "none" };
              } else if (renderDeferred) render();
            },
            onDrop: (order, moved) =>
              void writeOrder(order, orderedNames(), moved, true),
          })
        : undefined;
      const wanted = pendingFocus ?? focusKey;
      if (wanted)
        for (const el of screen.querySelectorAll<HTMLElement>("[data-key]"))
          if (el.dataset.key === wanted && !el.hasAttribute("disabled")) {
            el.focus();
            if (wanted === pendingFocus) pendingFocus = null;
            break;
          }
      if (selected) selectMessage(selected);
    }
    let detachDrag: (() => void) | undefined;

    const countdownText = (s: number) =>
      `Retrying in ${s} ${s === 1 ? "second" : "seconds"}`;

    /** The last moment the page knew it was current: now, while the stream is open and healthy. */
    const currentAt = () => (streamLive ? now() : updatedAt);

    function stampText() {
      const at = currentAt();
      return at === null
        ? null
        : `${offlineAt !== null ? "Last update" : "Updated"} ${clock(at)}`;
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
        announce("Message copied");
        setCopy(item.env.id, "copied", COPIED_MS);
      } catch {
        // without permission, the text is selected for the person to copy
        setCopy(item.env.id, "select", SELECT_MS);
      }
    }

    /**
     * One move: show it at once, write the whole order, and say how it went. A write that fails puts
     * the list back, unless a newer move has been made since.
     */
    async function writeOrder(
      order: string[],
      was: string[],
      name: string,
      canUndo: boolean,
    ) {
      const mine = ++seq;
      localOrder = order;
      rowFeedback = { name, feedback: { kind: "none" } };
      retry = null;
      render();
      try {
        await api.setOrder(order);
      } catch {
        if (mine !== seq) return;
        // back to what the server holds, which a read confirms
        localOrder = null;
        void readCredentials();
        retry = { order, was, name };
        undo = null;
        rowFeedback = { name, feedback: { kind: "failed" } };
        announce(`Couldn't save the order, ${name} is back where it was`);
        render();
        return;
      }
      if (mine !== seq) return;
      undo = canUndo ? { order: was, was: order, name } : null;
      rowFeedback = { name, feedback: { kind: "saved", undo: canUndo } };
      announce(
        `Saved the new order, ${name} is at position ${order.indexOf(name) + 1} of ${order.length}`,
      );
      render();
      // what the server holds now, which another admin's save in the gap may have changed: it replaces the local copy
      try {
        const list = await api.credentials();
        if (mine !== seq) return;
        creds = list.data;
        serverExhaust = list.exhaustFirst ?? false;
        localOrder = null;
        render();
      } catch {
        // the next read tries again
      }
    }

    /** Switches "use up before the others" to `want` (the opposite of what shows, unless retrying a failed change). */
    async function toggle(want = !exhaustNow()) {
      const mine = ++switchSeq;
      localExhaust = want;
      switchFeedback = { kind: "none" };
      retrySwitch = null;
      render();
      try {
        await api.setExhaustFirst(want);
      } catch {
        if (mine !== switchSeq) return;
        // back to what the server holds
        localExhaust = null;
        retrySwitch = want;
        switchFeedback = { kind: "failed" };
        announce("Couldn't save the switch, it is back where it was");
        render();
        // what the server holds may differ from what this page last read (a crossing write, the CLI)
        void readCredentials();
        return;
      }
      if (mine !== switchSeq) return;
      serverExhaust = want;
      localExhaust = null;
      switchFeedback = { kind: "saved", undo: false };
      announce(`Saved, use up before the others is ${want ? "on" : "off"}`);
      render();
    }

    async function readCredentials() {
      try {
        const list = await api.credentials();
        applyCredentials(list.data, list.exhaustFirst ?? false);
        render();
      } catch {
        // the next read tries again
      }
    }

    function applyCredentials(data: Credential[], exhaustFirst: boolean) {
      creds = data;
      serverExhaust = exhaustFirst;
      // the server holds the truth once no write is waiting on an answer
      if (
        localOrder &&
        sameOrder(
          localOrder,
          inOrder(data).map((c) => c.name),
        )
      )
        localOrder = null;
    }

    /** One read of what the page shows. A key without access to a part is told so; a failed read keeps what the page had. */
    async function refresh() {
      const [e, a, c, l] = await Promise.allSettled([
        api.environments(),
        api.agents(),
        api.credentials(),
        api.lanes(),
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
      // an older server has no history: the lanes then draw each agent's latest run alone
      if (l.status === "fulfilled") lanes = l.value;
      // the tab is for admin keys: any other key doesn't see it
      if (c.status === "fulfilled") {
        applyCredentials(c.value.data, c.value.exhaustFirst ?? false);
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
      if (offlineAt !== null) {
        // only the countdown moves; rebuilding the page each second would have a reader announce it again
        const el = screen.querySelector(".count");
        if (el && nextAttemptAt !== null)
          el.textContent = countdownText(
            Math.max(0, Math.ceil((nextAttemptAt - now()) / 1000)),
          );
      } else if (ticks % 30 === 0) render();
      else {
        // the time moves; the rest of the page only when it changes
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
        // a run beginning or ending changes the lanes' history, which the stream doesn't carry
        if (
          next.refetch ||
          /^run\.(started|finished|failed|stopped)$/.test(event.type)
        )
          scheduleRefresh();
        return undefined;
      },
    });
    void refresh();
    render();
    return () => {
      stopped = true;
      detachDrag?.();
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
