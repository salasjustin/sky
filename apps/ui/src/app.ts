import type { EnvironmentBuilding, LiveEvent } from "@sky/shared";
import { POOL, selectedValue } from "./accounts.js";
import { type Api, ApiError, createApi } from "./api.js";
import { keyStore } from "./auth.js";
import { attachDrag, type Drop } from "./drag.js";
import {
  type AgentRow,
  applyEvent,
  type EnvironmentRow,
  type LaneEnv,
  mergeList,
  type StreamEvent,
} from "./model.js";
import {
  alignLive,
  type Cause,
  endFx,
  flip,
  measure,
  motionHooks,
  reducedMotion,
  settle,
} from "./motion.js";
import { type Item, overview } from "./overview.js";
import { patch } from "./patch.js";
import { followStream } from "./sse.js";
import { type Credential, inOrder, sameOrder } from "./subscriptions.js";
import { clock } from "./time.js";
import {
  type BuildingPanel,
  type ControlState,
  type CopyState,
  deniedView,
  environmentsView,
  errorView,
  type Feedback,
  type Filter,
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

/** One write of the subscription control: an account for the environment's runs, or whether its pool may reach API keys. */
type EnvWrite =
  | { claudeCredential: string }
  | { claudeFallback: "api-key" | "none" };

const COPIED_MS = 2_000;
const MINUTE_MS = 60_000;

/** An open building panel, with which of its GitHub lookups is the latest and the row count it last followed. */
type Panel = BuildingPanel & { asks: number; base: number };

/** The names in the order the page shows them: one list across providers, in Sky's order. */
const shownOrder = (list: Credential[]) => inOrder(list).map((c) => c.name);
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
  // the page's marks come off as their animations end, exit copies included, which sit outside the screen
  const onAnimationEnd = (event: AnimationEvent) => endFx(event);
  root.addEventListener("animationend", onAnimationEnd);
  // a hidden tab pauses the Live ring, and its updates recompute without moving anything
  const onVisibility = () =>
    root.toggleAttribute("data-hidden", document.hidden);
  document.addEventListener("visibilitychange", onVisibility);
  onVisibility();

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
    // whether the stream is open and healthy, which counts as knowing the page is current; null before it first answers
    let streamLive: boolean | null = null;
    let filter: Filter | null = null;
    // the first render replaces whatever the screen held; every later one patches it in place
    let painted = false;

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
    // what a render held back by a drag was for, played once the row is let go
    let deferred: Cause | null = null;
    let wasOffline = false;
    // the last pointer drop, for the row's travel to its slot
    let drop: (Drop & { name: string }) | null = null;
    // Saved and Undo reveal, except after a keyboard drop, where they appear at once
    let reveal = true;
    // the control to put keyboard focus on after the next render, when the one pressed is gone
    let pendingFocus: string | null = null;
    // the account rows whose details are open: every row starts closed and none outlives a reload
    const openRows = new Set<string>();
    // the environment whose subscription control is open, and how its last write went
    let controlEnv: string | null = null;
    let controlState: ControlState = "none";
    // the stylesheet's breakpoint: at or under it the control is a modal sheet, over it a popover
    const phoneQuery = window.matchMedia("(max-width: 907px)");
    // what a pick has written and the server hasn't yet confirmed: shown at once, dropped on an answer
    const overrides = new Map<string, Partial<EnvironmentRow>>();
    let envSeq = 0;
    // what Try again in the control writes
    let retryEnv: { id: string; body: EnvWrite } | null = null;
    // the open building panels, one or several, by environment id; none outlives a reload
    const panels = new Map<string, Panel>();
    // each chip's count from its last answer, held while the row's own count is the one it answered against
    const answered = new Map<string, { count: number; base: number }>();
    // the row a panel just opened for, which a phone scrolls to the top
    let scrollTo: string | null = null;

    const tabFromHash = (): Tab =>
      location.hash === "#/subscriptions" ? "subscriptions" : "environments";

    let stopped = false;

    const orderedNames = () => {
      const server = shownOrder(creds);
      if (!localOrder) return server;
      // a credential the server has since added or dropped joins or leaves the local order
      const known = localOrder.filter((n) => server.includes(n));
      return [...known, ...server.filter((n) => !known.includes(n))];
    };
    const exhaustNow = () => localExhaust ?? serverExhaust;

    function render(why: Cause = "user") {
      if (stopped) return;
      // a hidden tab catches up without moving anything; it is seen on its return
      let cause: Cause = document.hidden ? "silent" : why;
      if (dragging) {
        deferred = deferred === null || deferred === "user" ? cause : deferred;
        return;
      }
      deferred = null;
      // patching keeps focus where it was; a control the update replaced, or one an action names, gets it by its key
      const active = document.activeElement as HTMLElement | null;
      const focusKey = active?.dataset?.key;
      const t = now();
      const clockNow = offlineAt ?? t;
      let tab = tabFromHash();
      if (tab === "subscriptions" && credsState === "denied") {
        // a key that can't read subscriptions has no such tab; send it to Environments
        tab = "environments";
        history.replaceState(null, "", location.pathname + location.search);
      }
      const shownEnvs = envs.map((e) => ({ ...e, ...overrides.get(e.id) }));
      // an environment that has since gone takes its control with it
      if (controlEnv && !envs.some((e) => e.id === controlEnv)) {
        controlEnv = null;
        controlState = "none";
      }
      const view = overview(shownEnvs, agents, lanes, {
        now: clockNow,
        offlineAt: offlineAt ?? undefined,
      });
      const denied = envsDenied || agentsDenied;
      const blocked = denied || !loaded ? null : view.blocked.length;
      document.title = blocked ? `(${blocked}) Sky` : "Sky";
      const offline = offlineAt !== null;
      // going offline or coming back turns every duration to "since" and back: no row changed
      if (cause === "data" && offline !== wasOffline) cause = "link";
      wasOffline = offline;
      // a pressed pill whose group has emptied shows nothing; the page goes back to every group
      if (filter && view[filter].length === 0) filter = null;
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
        // the ring stops while offline, as it does while reconnecting
        live: offline ? false : streamLive,
        banner,
        onTab: (next: Tab) => {
          location.hash = next === "subscriptions" ? "#/subscriptions" : "#/";
          rowFeedback = null;
          switchFeedback = { kind: "none" };
          render();
        },
        onSignOut: () => signOut(),
      };
      let page: HTMLElement;
      if (tab === "subscriptions") {
        const byName = new Map(creds.map((c) => [c.name, c]));
        const rows = orderedNames().flatMap((n) => byName.get(n) ?? []);
        page = shell({
          ...base,
          // the first row says which account is used first, so the heading is for a reader only
          heading: h("h1", { class: "sr" }, "Subscriptions"),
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
                      open: openRows,
                      onToggleRow: (name) => {
                        if (!openRows.delete(name)) openRows.add(name);
                        pendingFocus = `acc-${name}`;
                        render();
                      },
                      rowFeedback,
                      switchFeedback,
                      onToggle: () => void toggle(),
                      onUndo: () => {
                        if (!undo) return;
                        reveal = true;
                        pendingFocus = `grip-${undo.name}`;
                        void writeOrder(undo.order, undo.was, undo.name, false);
                      },
                      onRetry: () => {
                        if (!retry) return;
                        reveal = true;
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
          heading: h("h1", { class: "sr" }, "Environments"),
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
                  filter,
                  onFilter: (next) => {
                    filter = filter === next ? null : next;
                    render();
                  },
                  creds,
                  control: controlEnv
                    ? { envId: controlEnv, state: controlState }
                    : null,
                  onOpenControl: (id) => {
                    const env = shownEnvs.find((e) => e.id === id);
                    controlEnv = id;
                    controlState = "none";
                    retryEnv = null;
                    pendingFocus = `opt-${(env && selectedValue(env)) ?? POOL}`;
                    render();
                  },
                  onCloseControl: closeControl,
                  onPick: (env, value) =>
                    void writeEnv(env.id, { claudeCredential: value }),
                  onPoolKeys: (env, on) =>
                    void writeEnv(env.id, {
                      claudeFallback: on ? "api-key" : "none",
                    }),
                  building: panels,
                  // a chip closed from the keyboard keeps focus, even at zero
                  focusKey,
                  countOf: (env) => {
                    const last = answered.get(env.id);
                    const base = env.buildingCount ?? 0;
                    return last && last.base === base ? last.count : base;
                  },
                  onToggleBuilding: (id) => {
                    if (panels.delete(id)) render();
                    else void openBuilding(id);
                  },
                  onCheckBuilding: (id) => {
                    // the press takes its own button away while Sky and GitHub are asked
                    pendingFocus = `cnt-${id}`;
                    const p = panels.get(id);
                    // after Sky's own failure it starts over as an open does; otherwise GitHub is asked even within a minute of the last lookup
                    if (p?.status === "unloaded") void readBuilding(id, p);
                    else void checkBuilding(id, true);
                  },
                  onRetryControl: () => {
                    if (!retryEnv) return;
                    // the retry's render removes Try again; focus moves to the choice it writes
                    const { body } = retryEnv;
                    pendingFocus =
                      "claudeCredential" in body
                        ? `opt-${body.claudeCredential}`
                        : "pool-keys";
                    void writeEnv(retryEnv.id, body);
                  },
                }),
        });
      }
      detachDrag?.();
      const before = cause === "data" ? measure(screen) : null;
      const settling = drop;
      drop = null;
      if (painted)
        patch(
          screen,
          h("div", { class: "screen" }, page),
          motionHooks(cause, {
            reveal,
            ghosts: root,
          }),
        );
      else screen.replaceChildren(page);
      painted = true;
      alignLive(screen);
      if (before) flip(screen, before);
      if (settling?.via === "pointer") {
        const row = [...screen.querySelectorAll<HTMLElement>(".srow")].find(
          (r) => r.dataset.name === settling.name,
        );
        if (row) settle(row, settling.from);
      }
      placeChip();
      // a radio the person has picked keeps its own checked state through a patch; the tree says which is right
      for (const radio of screen.querySelectorAll<HTMLInputElement>(
        'input[type="radio"]',
      ))
        radio.checked = radio.hasAttribute("checked");
      holdPageBehindSheet();
      keepPopoverInView();
      scrollToOpened();
      const drags = [...screen.querySelectorAll<HTMLElement>(".slist")].map(
        (list) =>
          attachDrag({
            list,
            announce,
            onActive: (on) => {
              dragging = on;
              if (on) {
                rowFeedback = null;
                switchFeedback = { kind: "none" };
              } else if (deferred) render(deferred);
            },
            // one list across providers: a row moves among all of them
            onDrop: (order, moved, how) => {
              drop = { ...how, name: moved };
              reveal = how.via === "pointer";
              void writeOrder(order, orderedNames(), moved, true);
            },
          }),
      );
      detachDrag = () => {
        for (const detach of drags) detach();
      };
      const wanted = pendingFocus ?? focusKey;
      const target = wanted
        ? [...screen.querySelectorAll<HTMLElement>("[data-key]")].find(
            (el) => el.dataset.key === wanted && !el.hasAttribute("disabled"),
          )
        : undefined;
      if (target) {
        if (document.activeElement !== target) target.focus();
        if (wanted === pendingFocus) pendingFocus = null;
      }
      if (selected) selectMessage(selected);
    }
    let detachDrag: (() => void) | undefined;

    /**
     * Puts the tab chip under the current tab; it slides there when the tab changes. Its place lives
     * on the mount root, which no patch rewrites, and it only slides once it has first been placed.
     */
    function placeChip() {
      const nav = screen.querySelector<HTMLElement>(".nav");
      const tab = nav?.querySelector<HTMLElement>('[aria-current="page"]');
      if (!nav || !tab) return;
      root.style.setProperty("--chip-l", `${tab.offsetLeft}px`);
      root.style.setProperty(
        "--chip-r",
        `${nav.clientWidth - tab.offsetLeft - tab.offsetWidth}px`,
      );
      if (!root.hasAttribute("data-chip"))
        requestAnimationFrame(() => root.setAttribute("data-chip", ""));
    }

    const countdownText = (s: number) =>
      `Retrying in ${s} ${s === 1 ? "second" : "seconds"}`;

    /** The last moment the page knew it was current: now, while the stream is open and healthy. */
    const currentAt = () => (streamLive ? now() : updatedAt);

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
        render("data");
      } catch {
        // the next read tries again
      }
    }

    /**
     * At phone width the control is a modal bottom sheet: everything else on the page, which the
     * scrim covers, is inert while it is open, so neither a keyboard nor a screen reader reaches
     * behind it. Marked again after every patch, which drops attributes the new tree lacks.
     */
    function holdPageBehindSheet() {
      releaseHolds();
      // a sheet on its way out is no longer open: holding the page for it would strand focus
      const sheet = screen.querySelector(".ctlw:not([data-fx-leave])");
      if (!sheet || !phoneQuery.matches) return;
      // every sibling along the way from the sheet up to the screen: the sheet's own branch stays live
      for (let at: Element | null = sheet; at && at !== screen; ) {
        const parent: Element | null = at.parentElement;
        for (const other of parent?.children ?? []) {
          if (other === at) continue;
          other.setAttribute("inert", "");
          other.setAttribute("data-held", "");
        }
        at = parent;
      }
    }

    function releaseHolds() {
      for (const held of screen.querySelectorAll("[data-held]")) {
        held.removeAttribute("inert");
        held.removeAttribute("data-held");
      }
    }

    /**
     * Keeps the desktop popover inside the window: slid left when its right edge would pass the
     * window's, opened above the name when its bottom would pass the window's and there is room above,
     * else the page scrolls the rest of it into view, never past its top. The phone's sheet sits on
     * the bottom edge itself.
     */
    function keepPopoverInView() {
      const ctl = screen.querySelector<HTMLElement>(
        ".ctlw:not([data-fx-leave]) .ctl",
      );
      if (!ctl) return;
      ctl.style.removeProperty("left");
      ctl.style.removeProperty("top");
      ctl.style.removeProperty("bottom");
      if (phoneQuery.matches) return;
      const margin = 12;
      const wide = document.documentElement.clientWidth || window.innerWidth;
      const high = window.innerHeight;
      const box = ctl.getBoundingClientRect();
      if (box.width === 0 && box.height === 0) return;
      let shift = 0;
      if (box.right > wide - margin) shift = wide - margin - box.right;
      if (box.left + shift < margin) shift = margin - box.left;
      // the shift is on top of where the stylesheet puts the popover against its name
      if (shift !== 0)
        ctl.style.left = `${parseFloat(getComputedStyle(ctl).left) + shift}px`;
      if (box.bottom <= high - margin) return;
      const trigger = ctl.closest(".envc")?.getBoundingClientRect();
      const room = trigger ? trigger.top - 8 - margin : 0;
      if (trigger && room >= box.height) {
        ctl.style.top = "auto";
        ctl.style.bottom = "calc(100% + 8px)";
      }
      // a popover taller than the window keeps its heading in view rather than its last line
      else
        window.scrollBy(
          0,
          Math.min(box.bottom - high + margin, box.top - margin),
        );
    }

    /** On a phone a panel that just opened brings its row to the top of the window. */
    function scrollToOpened() {
      const id = scrollTo;
      scrollTo = null;
      if (!id || !phoneQuery.matches) return;
      const row = [...screen.querySelectorAll<HTMLElement>("[data-env]")].find(
        (r) => r.dataset.env === id,
      );
      const target =
        row ??
        [...screen.querySelectorAll<HTMLElement>(".idl")].find(
          (r) => r.dataset.key === `idle-${id}`,
        );
      target?.scrollIntoView?.({
        block: "start",
        behavior: reducedMotion() ? "auto" : "smooth",
      });
    }

    const rowCount = (id: string) =>
      envs.find((e) => e.id === id)?.buildingCount ?? 0;

    /** An answer's items go into its panel, and the chip counts what isn't landed. */
    function take(p: Panel, id: string, answer: EnvironmentBuilding) {
      p.items = answer.items;
      p.lookedUpAt = answer.lookedUpAt ?? p.lookedUpAt;
      answered.set(id, {
        count: answer.items.filter((i) => !i.landed).length,
        base: rowCount(id),
      });
    }

    /**
     * An environment's building answer, or null when the call failed. A refused key has already
     * signed out by then (`createApi`'s `onUnauthorized`), and render stops with the dashboard.
     */
    const askSky = (id: string, wait: boolean, refresh = false) =>
      api.building(id, wait, refresh).catch(() => null);

    /** Opens a panel and reads it. */
    function openBuilding(id: string) {
      const p: Panel = {
        status: "checking",
        items: null,
        lookedUpAt: null,
        checkedAt: null,
        asks: 0,
        base: rowCount(id),
      };
      panels.set(id, p);
      scrollTo = id;
      return readBuilding(id, p);
    }

    /**
     * Sky's own answer first, so the branches, run states and numbers show at once, then GitHub's.
     * An environment with no connector is never sent to GitHub, and a panel Sky couldn't answer
     * waits for nothing more.
     */
    async function readBuilding(id: string, p: Panel) {
      const mine = ++p.asks;
      p.status = "checking";
      render();
      const first = await askSky(id, false);
      if (panels.get(id) !== p || p.asks !== mine) return;
      if (!first) {
        p.status = "unloaded";
        render("data");
        return;
      }
      take(p, id, first);
      if (first.lookup === "no-connector") {
        p.status = "no-connector";
        render("data");
        return;
      }
      render("data");
      await checkBuilding(id);
    }

    /**
     * Asks GitHub through Sky, once Sky's own read has answered; the panel says how that went. An
     * answer whose lookup failed and a call that errored both leave Sky's items showing, so both are
     * GitHub's failure, with Try again asking GitHub again. Only the latest ask lands. With `refresh`,
     * GitHub is asked even when Sky looked it up within the last minute.
     */
    async function checkBuilding(id: string, refresh = false) {
      const p = panels.get(id);
      if (!p) return;
      const mine = ++p.asks;
      p.status = "checking";
      render();
      const answer = await askSky(id, true, refresh);
      if (panels.get(id) !== p || p.asks !== mine) return;
      if (answer) take(p, id, answer);
      p.status =
        answer === null || answer.lookup === "failed"
          ? "failed"
          : answer.lookup === "no-connector"
            ? "no-connector"
            : "checked";
      if (p.status === "checked") p.checkedAt = now();
      render("data");
    }

    /** An open panel whose row count moved reads Sky's answer again, without asking GitHub. */
    function followCounts() {
      for (const [id, p] of panels) {
        const count = rowCount(id);
        if (count === p.base) continue;
        p.base = count;
        const asks = p.asks;
        void askSky(id, false).then((answer) => {
          if (!answer || panels.get(id) !== p || p.asks !== asks) return;
          take(p, id, answer);
          render("data");
        });
      }
    }

    /** Closes the subscription control and puts focus back on the name that opened it. */
    function closeControl() {
      if (!controlEnv) return;
      pendingFocus = `env-${controlEnv}`;
      controlEnv = null;
      controlState = "none";
      retryEnv = null;
      render();
    }

    /**
     * One pick in the control: shown at once, written at once, and reported in the control. A write that
     * fails puts the choice back, unless a newer one has been made since.
     */
    async function writeEnv(id: string, body: EnvWrite) {
      const mine = ++envSeq;
      const shown: Partial<EnvironmentRow> =
        "claudeCredential" in body
          ? {
              claudeCredential:
                body.claudeCredential === "default"
                  ? null
                  : body.claudeCredential,
            }
          : { claudeFallback: body.claudeFallback };
      overrides.set(id, { ...overrides.get(id), ...shown });
      controlState = "none";
      retryEnv = null;
      render();
      try {
        const row = await api.setEnvironment(id, body);
        if (mine !== envSeq) return;
        envs = envs.map((e) => (e.id === id ? { ...e, ...row } : e));
        overrides.delete(id);
        controlState = "saved";
        announce("Saved");
      } catch {
        if (mine !== envSeq) return;
        overrides.delete(id);
        retryEnv = { id, body };
        controlState = "failed";
        announce("Couldn't save, the choice is back where it was");
      }
      render();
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
        render("data");
      } catch {
        // the next read tries again
      }
    }

    function applyCredentials(data: Credential[], exhaustFirst: boolean) {
      creds = data;
      serverExhaust = exhaustFirst;
      // the server holds the truth once no write is waiting on an answer
      if (localOrder && sameOrder(localOrder, shownOrder(data)))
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
        followCounts();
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
      render("data");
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

    // durations, time left and the lanes move on each wall-clock minute; the offline countdown each second
    let minute = Math.floor(now() / MINUTE_MS);
    const tick = setInterval(() => {
      if (offlineAt !== null) {
        const el = screen.querySelector(".count");
        if (el && nextAttemptAt !== null)
          el.textContent = countdownText(
            Math.max(0, Math.ceil((nextAttemptAt - now()) / 1000)),
          );
      }
      const at = Math.floor(now() / MINUTE_MS);
      if (at !== minute) {
        minute = at;
        render("tick");
      }
    }, 1_000);
    const onHash = () => render();
    window.addEventListener("hashchange", onHash);
    // the control closes on Escape, and on a press outside it that isn't on the name that opened it
    const onControlKey = (event: KeyboardEvent) => {
      if (event.key === "Escape" && controlEnv) {
        event.preventDefault();
        closeControl();
      }
    };
    const onControlPress = (event: PointerEvent) => {
      if (!controlEnv) return;
      const at = event.target as Element | null;
      if (at?.closest(".ctl, .nb")) return;
      closeControl();
    };
    document.addEventListener("keydown", onControlKey);
    document.addEventListener("pointerdown", onControlPress);
    window.addEventListener("resize", placeChip);
    // crossing the breakpoint turns the popover into the sheet and back, which holds the page differently
    const onBreakpoint = () => {
      holdPageBehindSheet();
      keepPopoverInView();
    };
    phoneQuery.addEventListener("change", onBreakpoint);
    // back in view, the page catches up at once and without motion
    const onShow = () => {
      if (!document.hidden) render("silent");
    };
    document.addEventListener("visibilitychange", onShow);

    /** A frame arrived: the page is current, and a lost connection is back. */
    function current() {
      updatedAt = now();
      if (offlineAt !== null) {
        offlineAt = null;
        nextAttemptAt = null;
      }
    }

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
        if (offlineAt !== null) render("data");
      },
      onStatus: (s) => {
        if (s === "live") {
          streamLive = true;
          // what happened while the stream was down is one read away
          if (wasDown) scheduleRefresh();
          nextAttemptAt = null;
          wasDown = false;
          render("data");
        } else {
          // the page was current while the stream was open; from here it only knows what it had
          if (streamLive) updatedAt = now();
          streamLive = false;
          wasDown = true;
          render("data");
          // the stream may only have dropped: a read tells that from a lost connection
          void refresh();
        }
      },
      onFrame: (frame) => {
        let event: StreamEvent | LiveEvent;
        try {
          event = JSON.parse(frame.data) as StreamEvent | LiveEvent;
        } catch {
          return;
        }
        if ("agentId" in event && event.agentId) {
          const next = applyEvent(agents, event);
          agents = next.rows;
          current();
          render("data");
          // a run beginning or ending changes the lanes' history, which the stream doesn't carry
          if (
            next.refetch ||
            /^run\.(started|finished|failed|stopped)$/.test(event.type)
          )
            scheduleRefresh();
          return undefined;
        }
        const live = event as LiveEvent;
        if (live.type === "claude_credentials.changed") {
          applyCredentials(live.data.data, live.data.exhaustFirst);
          credsState = "ok";
        } else if (live.type === "environment.deleted") {
          envs = envs.filter((e) => e.id !== live.environmentId);
          panels.delete(live.environmentId);
        } else if (
          live.type === "environment.created" ||
          live.type === "environment.updated"
        ) {
          const at = envs.findIndex((e) => e.id === live.environmentId);
          envs =
            at === -1
              ? [...envs, live.environment]
              : envs.map((e, i) => (i === at ? live.environment : e));
          followCounts();
        } else return undefined;
        current();
        render("data");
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
      document.removeEventListener("keydown", onControlKey);
      document.removeEventListener("pointerdown", onControlPress);
      window.removeEventListener("resize", placeChip);
      phoneQuery.removeEventListener("change", onBreakpoint);
      document.removeEventListener("visibilitychange", onShow);
      releaseHolds();
    };
  }

  const existing = store.load();
  if (existing) showDashboard(existing);
  else showLogin();
  return () => {
    stopAll();
    root.removeEventListener("animationend", onAnimationEnd);
    document.removeEventListener("visibilitychange", onVisibility);
  };
}

function isMac() {
  return /Mac|iPhone|iPad/.test(navigator.platform || navigator.userAgent);
}
