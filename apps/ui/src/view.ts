import type { AgentState, BuildingItem, PullRequestState } from "@sky/shared";
import {
  markOf,
  type Option,
  optionsFor,
  POOL,
  type ProviderMark,
  pinnedOf,
  poolUsesKeys,
  providerFor,
  ranOn,
  runtimeMark,
  selectedValue,
} from "./accounts.js";
import type { EnvironmentRow } from "./model.js";
import { livePhase } from "./motion.js";
import type { Item, Mark, Overview, Segment } from "./overview.js";
import { WINDOW_MS } from "./overview.js";
import { listen } from "./patch.js";
import {
  accountName,
  type Credential,
  isLimited,
  leftOf,
  leftTone,
  providerOf,
  rowName,
  statusOf,
  summaryLabel,
  type UsageWindow,
  windowsOf,
} from "./subscriptions.js";
import { ago, clock, renewal, resetsIn, when } from "./time.js";

type Child = Node | string | null | undefined | false;
type Attrs = Record<string, string | boolean | EventListener | undefined>;

/** Builds an element from text and nodes only; nothing here parses markup, so API text can't inject any. */
export function h(tag: string, attrs: Attrs = {}, ...children: Child[]) {
  const el = document.createElement(tag);
  for (const [name, value] of Object.entries(attrs)) {
    if (value === undefined || value === false) continue;
    if (typeof value === "function") listen(el, name, value);
    else if (value === true) el.setAttribute(name, "");
    // through the CSSOM: the page's `style-src 'self'` refuses a written style attribute
    else if (name === "style") el.style.cssText = value;
    else el.setAttribute(name, value);
  }
  for (const child of children) {
    if (child === null || child === undefined || child === false) continue;
    el.append(child);
  }
  return el;
}

const SVG = "http://www.w3.org/2000/svg";

/** Tabler icons (MIT), as the path data the canvas uses. */
const ICONS = {
  clock: ["M3 12a9 9 0 1 0 18 0a9 9 0 0 0-18 0", "M12 7v5l3 3"],
  "circle-x": ["M3 12a9 9 0 1 0 18 0a9 9 0 1 0-18 0m7-2l4 4m0-4l-4 4"],
  hourglass: [
    "M6 20v-2a6 6 0 1 1 12 0v2a1 1 0 0 1-1 1H7a1 1 0 0 1-1-1",
    "M6 4v2a6 6 0 1 0 12 0V4a1 1 0 0 0-1-1H7a1 1 0 0 0-1 1",
  ],
  play: ["M7 4v16l13-8z"],
  copy: [
    "M7 9.667A2.667 2.667 0 0 1 9.667 7h8.666A2.667 2.667 0 0 1 21 9.667v8.666A2.667 2.667 0 0 1 18.333 21H9.667A2.667 2.667 0 0 1 7 18.333z",
    "M4.012 16.737A2 2 0 0 1 3 15V5c0-1.1.9-2 2-2h10c.75 0 1.158.385 1.5 1",
  ],
  check: ["m5 12l5 5L20 7"],
  chevron: ["m6 9l6 6l6-6"],
  grip: [
    "M8 5a1 1 0 1 0 2 0a1 1 0 1 0-2 0m0 7a1 1 0 1 0 2 0a1 1 0 1 0-2 0m0 7a1 1 0 1 0 2 0a1 1 0 1 0-2 0m6-14a1 1 0 1 0 2 0a1 1 0 1 0-2 0m0 7a1 1 0 1 0 2 0a1 1 0 1 0-2 0m0 7a1 1 0 1 0 2 0a1 1 0 1 0-2 0",
  ],
  "git-branch": [
    "M5 18a2 2 0 1 0 4 0a2 2 0 1 0-4 0M5 6a2 2 0 1 0 4 0a2 2 0 1 0-4 0m10 0a2 2 0 1 0 4 0a2 2 0 1 0-4 0M7 8v8m2 2h6a2 2 0 0 0 2-2v-5",
    "m14 14l3-3l3 3",
  ],
  "git-pull-request": [
    "M4 18a2 2 0 1 0 4 0a2 2 0 1 0-4 0M4 6a2 2 0 1 0 4 0a2 2 0 1 0-4 0m12 12a2 2 0 1 0 4 0a2 2 0 1 0-4 0M6 8v8",
    "M11 6h5a2 2 0 0 1 2 2v8",
    "m14 9l-3-3l3-3",
  ],
  "git-pull-request-draft": [
    "M4 18a2 2 0 1 0 4 0a2 2 0 1 0-4 0M4 6a2 2 0 1 0 4 0a2 2 0 1 0-4 0m12 12a2 2 0 1 0 4 0a2 2 0 1 0-4 0M6 8v8m12-5h.01M18 6h.01",
  ],
  "git-pull-request-closed": [
    "M4 18a2 2 0 1 0 4 0a2 2 0 1 0-4 0M4 6a2 2 0 1 0 4 0a2 2 0 1 0-4 0m12 12a2 2 0 1 0 4 0a2 2 0 1 0-4 0M6 8v8m12-5v5M16 4l4 4m0-4l-4 4",
  ],
  "git-merge": [
    "M5 18a2 2 0 1 0 4 0a2 2 0 1 0-4 0M5 6a2 2 0 1 0 4 0a2 2 0 1 0-4 0m10 6a2 2 0 1 0 4 0a2 2 0 1 0-4 0M7 8v8",
    "M7 8a4 4 0 0 0 4 4h4",
  ],
  refresh: [
    "M20 11A8.1 8.1 0 0 0 4.5 9M4 5v4h4m-4 4a8.1 8.1 0 0 0 15.5 2m.5 4v-4h-4",
  ],
  "alert-triangle": [
    "M12 9v4m-1.637-9.409L2.257 17.125a1.914 1.914 0 0 0 1.636 2.871h16.214a1.914 1.914 0 0 0 1.636-2.87L13.637 3.59a1.914 1.914 0 0 0-3.274 0M12 16h.01",
  ],
  "player-stop": [
    "M5 7a2 2 0 0 1 2-2h10a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2z",
  ],
} as const;
export type IconName = keyof typeof ICONS;

/** A glyph that is live: running pulses, waiting breathes, spin turns; the stylesheet stops each under reduced motion. */
export type Live = "running" | "waiting" | "spin";

export function icon(name: IconName, size?: number, live?: Live) {
  const el = document.createElementNS(SVG, "svg");
  el.setAttribute("viewBox", "0 0 24 24");
  el.setAttribute("class", `ic i-${name}${live ? ` ${live}` : ""}`);
  el.setAttribute("aria-hidden", "true");
  if (live === "running" || live === "waiting")
    el.style.animationDelay = livePhase(live);
  if (size) {
    el.setAttribute("width", String(size));
    el.setAttribute("height", String(size));
  }
  for (const d of ICONS[name]) {
    const path = document.createElementNS(SVG, "path");
    path.setAttribute("d", d);
    el.append(path);
  }
  return el;
}

export type Tab = "environments" | "subscriptions";

export type Shell = {
  tab: Tab;
  /** Hidden for a key that can't read credentials. */
  showSubscriptions: boolean;
  /** The blocked count on the Environments tab. */
  blocked: number | null;
  /** Whether the stream is open: Live, else Reconnecting; null before it first answers. */
  live: boolean | null;
  heading: Node;
  banner: Node | null;
  body: Node;
  onTab: (tab: Tab) => void;
  onSignOut: () => void;
};

export function shell(s: Shell) {
  const tab = (id: Tab, label: string, count?: number | null) =>
    h(
      "button",
      {
        type: "button",
        "aria-current": s.tab === id ? "page" : undefined,
        "data-key": `tab-${id}`,
        click: () => s.onTab(id),
      },
      label,
      count ? h("b", { class: "fig" }, String(count)) : null,
    );
  return h(
    "div",
    { class: "page" },
    h(
      "header",
      { class: "top" },
      h("img", { class: "lock", src: "/ui/sky-light.svg", alt: "sky" }),
      h(
        "nav",
        { class: "nav", "aria-label": "Sections" },
        tab("environments", "Environments", s.blocked),
        s.showSubscriptions ? tab("subscriptions", "Subscriptions") : null,
      ),
      h(
        "div",
        { class: "rt" },
        h(
          "span",
          {
            class: s.live === null ? "live wait" : s.live ? "live" : "live off",
            "aria-hidden": s.live === null ? "true" : undefined,
          },
          h("i", { class: "dot", "aria-hidden": "true" }),
          s.live === false ? "Reconnecting" : "Live",
        ),
        h(
          "button",
          {
            type: "button",
            class: "out",
            "data-key": "signout",
            click: s.onSignOut,
          },
          "Sign out",
        ),
      ),
    ),
    s.banner,
    s.heading,
    s.body,
  );
}

export function loginView(o: {
  message: string;
  checking: boolean;
  onSubmit: (key: string) => void;
}) {
  const input = h("input", {
    type: "password",
    id: "key",
    name: "key",
    autocomplete: "off",
    required: true,
    disabled: o.checking,
    "aria-describedby": "key-help",
  }) as HTMLInputElement;
  const form = h(
    "form",
    { class: "login" },
    h("h1", { class: "sr" }, "Sign in"),
    h("label", { for: "key" }, "Key"),
    input,
    h("button", { type: "submit", disabled: o.checking }, "Sign in"),
    h(
      "p",
      { class: "help", id: "key-help", role: "status" },
      o.checking ? "Checking the key" : o.message,
    ),
  ) as HTMLFormElement;
  form.addEventListener("submit", (event) => {
    event.preventDefault();
    const key = input.value.trim();
    if (key) o.onSubmit(key);
  });
  return h(
    "div",
    { class: "signin" },
    h(
      "div",
      { class: "top" },
      h("img", { class: "lock", src: "/ui/sky-dark.svg", alt: "sky" }),
    ),
    form,
  );
}

export function deniedView() {
  return h("p", { class: "denied" }, "Not allowed for this key");
}

export function errorView(message: string, onRetry: () => void) {
  return h(
    "div",
    { class: "denied" },
    h("p", {}, message),
    h(
      "button",
      {
        type: "button",
        class: "btn",
        "data-key": "retry-read",
        click: onRetry,
      },
      "Retry",
    ),
  );
}

export function offlineBanner(o: {
  lastAt: string | null;
  secondsLeft: number | null;
  onRetry: () => void;
}) {
  // the wrapper's one grid row is what opens and closes the banner's height
  return h(
    "div",
    { class: "lostwrap", "data-key": "banner" },
    h(
      "div",
      { class: "lost" },
      h("b", {}, "Offline"),
      h(
        "span",
        { class: "why" },
        o.lastAt === null
          ? "Could not reach Sky."
          : `Lost the connection to Sky. This page shows what it had at ${o.lastAt}.`,
      ),
      h("span", { class: "sp" }),
      o.secondsLeft === null
        ? null
        : h(
            "span",
            { class: "count fig" },
            `Retrying in ${o.secondsLeft} ${o.secondsLeft === 1 ? "second" : "seconds"}`,
          ),
      h(
        "button",
        { type: "button", class: "btn", "data-key": "retry", click: o.onRetry },
        "Retry now",
      ),
    ),
  );
}

// environments ----------------------------------------------------------------

const BAR: Record<Mark, string> = {
  running: "b run",
  past: "b past",
  waiting: "b wait",
  failed: "b fail",
  stalled: "b stall",
  provisioning: "b prov",
};

/**
 * The whole hours inside the window, as a share of its width; none near either edge, where its label
 * would crowd the edge or "Now". `clearMs` is how far before now an hour must be to keep its label.
 */
function hours(now: number, clearMs = 20 * 60_000) {
  const start = now - WINDOW_MS;
  const d = new Date(start);
  d.setMinutes(0, 0, 0);
  const out: { left: number; label: string }[] = [];
  for (let i = 0; i < 6; i++) {
    const at = d.getTime();
    if (at > start + 0.06 * WINDOW_MS && at < now - clearMs)
      out.push({ left: ((at - start) / WINDOW_MS) * 100, label: clock(at) });
    d.setHours(d.getHours() + 1);
  }
  return out;
}

const pct = (value: number) => `${value.toFixed(2)}%`;

function lane(segments: Segment[], now: number, offline: boolean) {
  const start = now - WINDOW_MS;
  // hours and bars in separate runs, so an hour arriving never shifts which bar is which
  const ticks = h("span", { class: "ticks" });
  for (const tick of hours(now)) {
    const line = h("i", { class: "tick" });
    line.style.left = pct(tick.left);
    ticks.append(line);
  }
  const bars = h("span", { class: "bars" });
  for (const seg of segments) {
    const bar = h("i", { class: BAR[seg.mark] });
    bar.style.left = pct(((seg.from - start) / WINDOW_MS) * 100);
    if (seg.mark === "failed") {
      // a failure is a short cap starting where the run ended
      bar.style.width = "2.5%";
    } else {
      bar.style.width = pct(((seg.to - seg.from) / WINDOW_MS) * 100);
    }
    bars.append(bar);
  }
  return h(
    "div",
    { class: "lane", "aria-hidden": "true" },
    ticks,
    bars,
    h("i", { class: offline ? "now off" : "now" }),
  );
}

function axis(now: number, offline: boolean, cls: string, clearMs?: number) {
  const ax = h("div", { class: cls, "aria-hidden": "true" });
  for (const tick of hours(now, clearMs)) {
    const label = h("i", {}, tick.label);
    label.style.left = pct(tick.left);
    ax.append(label);
  }
  ax.append(h("i", { class: "n" }, offline ? clock(now) : "Now"));
  return ax;
}

export type CopyState = "idle" | "copied" | "select";

/** A pill of the strip: the one group the page shows alone while it is pressed. */
export type Filter = "blocked" | "running" | "idle";

/** How the subscription control last wrote: nothing yet, saved, or not saved. */
export type ControlState = "none" | "saved" | "failed";

export type EnvView = {
  overview: Overview;
  now: number;
  offline: boolean;
  copy: (envId: string) => CopyState;
  hint: string;
  onCopy: (item: Item) => void;
  filter: Filter | null;
  onFilter: (filter: Filter) => void;
  /** Every account, for the names and marks the rows and the control show. */
  creds: Credential[];
  /** The environment whose subscription control is open, and how its last write went. */
  control: { envId: string; state: ControlState } | null;
  onOpenControl: (envId: string) => void;
  onCloseControl: () => void;
  /** A pick writes at once: `pool`, `default` or an account's name. */
  onPick: (env: EnvironmentRow, value: string) => void;
  onPoolKeys: (env: EnvironmentRow, on: boolean) => void;
  onRetryControl: () => void;
  /** The open building panels, by environment id; one or several, as the person chooses. */
  building: ReadonlyMap<string, BuildingPanel>;
  /** The figure an environment's chip shows: the last answer's count, else the row's own. */
  countOf: (env: EnvironmentRow) => number;
  onToggleBuilding: (envId: string) => void;
  /** The `data-key` of the control holding focus: a count chip at zero stays while it holds it. */
  focusKey?: string;
  /** Asks again: the refresh glyph and Try again (GitHub's, or Sky's, which starts over from Sky's own read). */
  onCheckBuilding: (envId: string) => void;
};

/**
 * One open panel. `checking` while a GitHub lookup is out, its items Sky's own until it answers
 * (null before the first answer); then how the lookup went: `failed` is GitHub's failure (an answer
 * whose lookup failed, or a lookup call that errored after Sky's own read), `unloaded` Sky's own
 * (Sky's own read errored, so there are no items).
 */
export type BuildingPanel = {
  status: "checking" | "checked" | "failed" | "unloaded" | "no-connector";
  items: BuildingItem[] | null;
  /** The last good lookup's time, for "Last known". */
  lookedUpAt: string | null;
  /** When this page's last lookup answered, for "Checked just now". */
  checkedAt: number | null;
};

/** A provider's image or its inline, current-colour Vercel triangle, named for a screen reader. */
const logo = (
  mark: ProviderMark,
  size: number,
  cls = "lg",
  decorative = false,
) => {
  if ("inline" in mark) {
    const el = document.createElementNS(SVG, "svg");
    el.setAttribute("viewBox", "0 0 256 222");
    el.setAttribute("class", cls);
    el.setAttribute("width", String(size));
    el.setAttribute("height", String(size));
    if (decorative) el.setAttribute("aria-hidden", "true");
    else {
      el.setAttribute("role", "img");
      el.setAttribute("aria-label", mark.name);
    }
    const path = document.createElementNS(SVG, "path");
    path.setAttribute("d", "M128 0 256 222H0Z");
    path.setAttribute("fill", "currentColor");
    el.append(path);
    return el;
  }
  return h("img", {
    class: cls,
    src: mark.src,
    alt: decorative ? "" : mark.name,
    width: String(size),
    height: String(size),
  });
};

/** An account's line under an environment name: its mark, its name, and a clock when it is limited. */
function accountLine(c: Credential, now: number, cls = "sub") {
  return h(
    "div",
    { class: cls },
    logo(markOf(providerOf(c)), 14, "lm"),
    h("span", { class: "an" }, accountName(c)),
    isLimited(c, now)
      ? h(
          "span",
          { class: "lim", role: "img", "aria-label": "Limited" },
          icon("clock", 14),
        )
      : null,
  );
}

/** The figure beside an option: a clock for a limited account, the lowest share left otherwise, coloured as the page colours use. */
function optionDetail(c: Credential, now: number) {
  const status = statusOf(c, now);
  if (status.kind === "limited")
    return h(
      "span",
      { class: "dt wait", role: "img", "aria-label": "Limited" },
      icon("clock"),
    );
  if (status.kind === "no-credit")
    return h(
      "span",
      { class: "dt fail", role: "img", "aria-label": "Out of credit" },
      icon("circle-x"),
    );
  const left = windowsOf(c).map((w) => leftOf(w.window, now));
  if (left.length === 0) return null;
  const lowest = Math.min(...left);
  const tone = leftTone(lowest);
  return h(
    "span",
    {
      class: `dt fig ${tone === "low" ? "fail" : tone === "mid" ? "wait" : "ok"}`,
    },
    `${lowest}% left`,
  );
}

const STEPS: Record<string, number> = {
  ArrowDown: 1,
  ArrowRight: 1,
  ArrowUp: -1,
  ArrowLeft: -1,
};

/**
 * Keys on an option. A native radio checks, and fires `change` for, every option an arrow passes,
 * and each `change` is a write; so arrows only move focus here, wrapping at the ends, and Enter
 * picks the focused option as Space and a press already do.
 */
function moveOrPick(event: KeyboardEvent) {
  const input = event.currentTarget as HTMLInputElement;
  if (event.key === "Enter") {
    event.preventDefault();
    if (!input.checked) input.click();
    return;
  }
  const step = STEPS[event.key];
  if (step === undefined || event.altKey || event.ctrlKey || event.metaKey)
    return;
  event.preventDefault();
  const box = input.closest('[role="radiogroup"]');
  if (!box) return;
  const group = [...box.querySelectorAll<HTMLInputElement>("input")];
  const at = group.indexOf(input);
  group[(at + step + group.length) % group.length]?.focus();
}

function optionRow(
  env: EnvironmentRow,
  option: Option,
  checked: boolean,
  v: EnvView,
) {
  const key = option.kind === "pool" ? POOL : option.credential.name;
  const input = h("input", {
    type: "radio",
    name: `sub-${env.id}`,
    value: option.value,
    checked,
    "data-key": `opt-${key}`,
    change: () => v.onPick(env, option.value),
    keydown: (event) => moveOrPick(event as KeyboardEvent),
  }) as HTMLInputElement;
  // the attribute alone doesn't move a radio the user has since picked
  input.checked = checked;
  const c = option.kind === "account" ? option.credential : null;
  return h(
    "label",
    { class: checked ? "opt on" : "opt" },
    input,
    h("i", { class: "rd", "aria-hidden": "true" }),
    c ? logo(markOf(providerOf(c)), 16, "lm") : null,
    h(
      "span",
      { class: "nm" },
      c ? rowName(c) : "Pool",
      c?.kind === "api-key" ? h("span", { class: "tag" }, "API key") : null,
    ),
    c ? optionDetail(c, v.now) : null,
  );
}

/**
 * The control for an environment's subscription: Pool, then every account that fits its runtime in
 * weight order. A popover under the name at desktop width, a bottom sheet on a phone. Each pick
 * writes at once; Done closes.
 */
function control(env: EnvironmentRow, v: EnvView) {
  const options = optionsFor(env, v.creds);
  const selected = selectedValue(env);
  const pinned =
    selected === null || selected === POOL
      ? null
      : (v.creds.find((c) => c.name === selected) ?? null);
  const state = v.control?.state ?? "none";
  const keys = poolUsesKeys(env);
  return h(
    "div",
    { class: "ctlw" },
    h("div", {
      class: "scrim",
      "data-key": "scrim",
      "aria-hidden": "true",
      click: v.onCloseControl,
    }),
    h(
      "div",
      {
        class: "ctl",
        role: "dialog",
        "aria-label": `Subscription for ${env.name}`,
        "data-key": "control",
      },
      h("h2", {}, `Subscription for ${env.name}`),
      h(
        "div",
        { role: "radiogroup", "aria-label": "Subscription", class: "opts" },
        ...options.map((o) =>
          optionRow(
            env,
            o,
            o.kind === "pool" ? selected === POOL : o.value === selected,
            v,
          ),
        ),
      ),
      pinned
        ? h(
            "div",
            { class: "chain", role: "group", "aria-label": "Order of use" },
            h(
              "span",
              { class: "it" },
              logo(markOf(providerOf(pinned)), 14, "lm", true),
              accountName(pinned),
            ),
            icon("chevron", 14),
            h("span", { class: "it" }, "Pool"),
          )
        : null,
      h(
        "div",
        { class: "sw" },
        h(
          "button",
          {
            type: "button",
            class: "swr",
            role: "switch",
            "aria-checked": String(keys),
            "data-key": "pool-keys",
            click: () => v.onPoolKeys(env, !keys),
          },
          h("span", { class: "tg" }, h("i", {})),
          h("span", { class: "swl" }, "Pool may use API keys"),
        ),
      ),
      h(
        "div",
        { class: "pf" },
        state === "saved"
          ? h(
              "span",
              { class: "sd", "data-fx-fade": "" },
              icon("check"),
              "Saved",
            )
          : state === "failed"
            ? h(
                "span",
                { class: "cs" },
                h("span", { class: "sd f" }, "Couldn't save"),
                h(
                  "button",
                  {
                    type: "button",
                    class: "btn",
                    "data-key": "retry-control",
                    click: v.onRetryControl,
                  },
                  "Try again",
                ),
              )
            : null,
        h(
          "button",
          {
            type: "button",
            class: "btn pri",
            "data-key": "control-done",
            click: v.onCloseControl,
          },
          "Done",
        ),
      ),
    ),
  );
}

/** An environment's name: a button that opens its subscription control when its runtime takes an account, with its runtime's mark after it. */
function envName(env: EnvironmentRow, v: EnvView) {
  const open = v.control?.envId === env.id;
  const name = h("span", { class: "envn" }, env.name);
  const mark = runtimeMark(env);
  return h(
    "span",
    { class: "en" },
    providerFor(env)
      ? h(
          "button",
          {
            type: "button",
            class: open ? "nb open" : "nb",
            "aria-expanded": String(open),
            "aria-haspopup": "dialog",
            "aria-label": `${env.name}, subscription`,
            "data-key": `env-${env.id}`,
            click: () => (open ? v.onCloseControl() : v.onOpenControl(env.id)),
          },
          name,
          icon("chevron", 14),
        )
      : name,
    mark ? logo(mark, 16, "rtm") : null,
    countChip(env, v),
  );
}

/** Environment ids hold only letters, digits and `_`, which an id reference takes as they are. */
export const panelId = (envId: string) => `bld-${envId}`;

/**
 * The building count after a name: a disclosure for its panel. A zero shows nothing, unless its panel
 * is open or the chip holds focus, as it does just after closing that panel.
 */
function countChip(env: EnvironmentRow, v: EnvView) {
  const open = v.building.has(env.id);
  const count = v.countOf(env);
  const key = `cnt-${env.id}`;
  if (count === 0 && !open && v.focusKey !== key) return null;
  return h(
    "button",
    {
      type: "button",
      class: "cnt fig",
      "aria-expanded": String(open),
      "aria-controls": panelId(env.id),
      "aria-label": `${count} building on ${env.name}`,
      "data-key": key,
      click: () => v.onToggleBuilding(env.id),
    },
    icon("git-branch"),
    String(count),
  );
}

type Glyphed = { label: string; glyph: IconName };

const RUN: Record<
  AgentState,
  Glyphed & { tone?: "wait" | "fail"; live?: Live }
> = {
  queued: { label: "Queued", glyph: "hourglass" },
  starting: { label: "Starting", glyph: "hourglass" },
  running: { label: "Running", glyph: "play", live: "running" },
  waiting_approval: {
    label: "Waiting on approval",
    glyph: "clock",
    tone: "wait",
    live: "waiting",
  },
  waiting_answer: {
    label: "Waiting on answer",
    glyph: "clock",
    tone: "wait",
    live: "waiting",
  },
  finished: { label: "Finished", glyph: "check" },
  failed: { label: "Failed", glyph: "circle-x", tone: "fail" },
  stopped: { label: "Stopped", glyph: "player-stop" },
};

const PR_STATE: Record<PullRequestState, Glyphed> = {
  open: { label: "Open", glyph: "git-pull-request" },
  draft: { label: "Draft", glyph: "git-pull-request-draft" },
  merged: { label: "Merged", glyph: "git-merge" },
  closed: { label: "Closed", glyph: "git-pull-request-closed" },
};

// the authority must be literally `github.com`: no userinfo, no port, no case or trailing-dot variant
const GITHUB_ORIGIN = /^https:\/\/github\.com(?:[/?#]|$)/;
// the URL parser drops tabs and newlines, trims edge controls and reads `\` as `/`, so any of them can move the host it reports
const UNSAFE_IN_URL = /[\s\p{Cc}\\]/u;

/** Whether `githubHrefOf` in `@sky/shared` serves `url`; that package can't be bundled into the page, as it also holds Node-only code. */
export function isGithubUrl(url: string) {
  return (
    GITHUB_ORIGIN.test(url) && !UNSAFE_IN_URL.test(url) && URL.canParse(url)
  );
}

/** A link to GitHub, opened in a new tab; any other URL leaves the same text unlinked, untitled: no keyboard or touch reaches a span's title. */
const gitHubLink = (
  cls: string,
  href: string,
  title: string | undefined,
  ...children: Child[]
) =>
  isGithubUrl(href)
    ? h(
        "a",
        {
          class: cls,
          href,
          title,
          target: "_blank",
          rel: "noopener noreferrer",
        },
        ...children,
      )
    : h("span", { class: cls }, ...children);

const skeleton = (cls: string) =>
  h("i", { class: `sk ${cls}`, "aria-hidden": "true" });

/**
 * `el`, keyed by its column and item: cells pair by key, so one whose tag changes can't shift the rest
 * onto the wrong cell.
 */
const cell = <E extends Element>(key: string, el: E) => {
  el.setAttribute("data-key", key);
  return el;
};

/**
 * One item: branch, pull request, its state, the run's state, and when. While GitHub is being asked,
 * or for a pull request no lookup has seen, the number alone is the link.
 */
function buildingItem(it: BuildingItem, checking: boolean, now: number) {
  const pr = it.pr;
  const titled = pr !== null && pr.title !== null && !checking;
  const run = RUN[it.run.state];
  // a landed item's time is when it landed
  const at = Date.parse(
    (it.landed ? (pr?.mergedAt ?? pr?.closedAt) : null) ?? it.run.changedAt,
  );
  const prState = pr?.state ? PR_STATE[pr.state] : null;
  const id = it.agentId;
  return h(
    "li",
    {
      class: `bi${it.landed ? " ld" : ""}${pr ? "" : " np"}`,
      "data-key": `it-${id}`,
    },
    cell(
      `br-${id}`,
      gitHubLink(
        "br",
        it.branchUrl,
        undefined,
        icon("git-branch"),
        h("span", { class: "tx", title: it.branch }, it.branch),
      ),
    ),
    pr === null
      ? null
      : titled
        ? cell(
            `pr-${id}`,
            gitHubLink(
              "pr",
              pr.url,
              `#${pr.number} ${pr.title}`,
              h("span", { class: "n fig" }, `#${pr.number}`),
              "\u00a0",
              h("span", { class: "t" }, pr.title),
            ),
          )
        : // the number link carries the titled link's key: focus on it moves to that link when the title lands
          cell(
            `prw-${id}`,
            h(
              "span",
              { class: "pr wt" },
              cell(
                `pr-${id}`,
                gitHubLink("n fig", pr.url, undefined, `#${pr.number}`),
              ),
              checking ? skeleton("sk-t") : null,
            ),
          ),
    pr === null
      ? null
      : checking
        ? // keyed apart from the state it waits for, so the answer's state comes in as a new node
          h("span", { class: "bps", "data-key": "ps-wait" }, skeleton("sk-s"))
        : prState
          ? h(
              "span",
              { class: "bps", "data-key": `ps-${id}` },
              icon(prState.glyph),
              prState.label,
            )
          : null,
    h(
      "span",
      { class: run.tone ? `brs ${run.tone}` : "brs", "data-key": `rs-${id}` },
      icon(run.glyph, undefined, run.live),
      run.label,
    ),
    cell(`at-${id}`, timed("when", ago(now - at), when(at, now))),
  );
}

const CHECKING = "Checking GitHub";
const GITHUB_FAILED = "Couldn't reach GitHub";
const SKY_FAILED = "Couldn't load this from Sky";

/**
 * What a panel's live line says. A reader speaks a live region's text when it changes, not when the
 * region arrives already holding it, so the line is empty until Sky's first answer and "Checking
 * GitHub" comes in as a change. A checked panel's line clears: its time moves with the clock.
 */
function spoken(p: BuildingPanel) {
  switch (p.status) {
    case "checking":
      return p.items === null ? "" : CHECKING;
    case "failed":
      return GITHUB_FAILED;
    case "unloaded":
      return SKY_FAILED;
    default:
      return "";
  }
}

/**
 * The line at the top of every panel: how fresh its items are, and the way to ask again. Its
 * checking and failure words are the live line's to speak, so a reader hears them once.
 */
function statusLine(env: EnvironmentRow, p: BuildingPanel, v: EnvView) {
  const again = () => v.onCheckBuilding(env.id);
  if (p.status === "checking")
    return h(
      "div",
      { class: "pst" },
      h(
        "span",
        { class: "lbl", "aria-hidden": "true" },
        icon("refresh", undefined, "spin"),
        CHECKING,
      ),
    );
  if (p.status === "no-connector")
    return h(
      "div",
      { class: "pst" },
      h(
        "span",
        { class: "lbl" },
        icon("git-pull-request"),
        "PR details need the GitHub connector",
      ),
    );
  if (p.status === "failed" || p.status === "unloaded") {
    // only GitHub's failure has a last good lookup to show
    const last =
      p.status === "unloaded" || p.lookedUpAt === null
        ? null
        : Date.parse(p.lookedUpAt);
    return h(
      "div",
      { class: "pst f" },
      h(
        "div",
        { class: "m" },
        h(
          "span",
          { class: "lbl", "aria-hidden": "true" },
          icon("alert-triangle"),
          p.status === "unloaded" ? SKY_FAILED : GITHUB_FAILED,
        ),
        last === null
          ? null
          : h(
              "span",
              { class: "lk" },
              "Last known ",
              timed("at", ago(v.now - last), when(last, v.now)),
            ),
      ),
      h(
        "button",
        {
          type: "button",
          class: "btn",
          "data-key": `retry-${env.id}`,
          click: again,
        },
        icon("refresh"),
        "Try again",
      ),
    );
  }
  return h(
    "div",
    { class: "pst" },
    h(
      "span",
      { class: "fig" },
      p.checkedAt === null ? "Checked" : `Checked ${ago(v.now - p.checkedAt)}`,
    ),
    h(
      "button",
      {
        type: "button",
        class: "gb",
        "aria-label": "Refresh from GitHub",
        "data-key": `check-${env.id}`,
        click: again,
      },
      icon("refresh"),
    ),
  );
}

/**
 * An environment's open panel: a region named for it, its status line, then its items as the API
 * orders them, as a list of their own. Landed ones wait for GitHub's answer; an answer with nothing
 * says so. Under a table row (`columns` given) it is a row whose one cell spans every column, so it
 * reads as its own content rather than as table data; in the idle names it is a plain block. The
 * wrapper's one grid row is what opens and closes its height.
 */
function buildingPanel(env: EnvironmentRow, v: EnvView, columns?: number) {
  const p = v.building.get(env.id);
  if (!p) return null;
  const checking = p.status === "checking";
  const items = (p.items ?? []).filter((i) => !(checking && i.landed));
  const inRow = columns !== undefined;
  return h(
    inRow ? "li" : "div",
    {
      class: "pnw",
      role: inRow ? "row" : undefined,
      "data-key": `pn-${env.id}`,
    },
    h(
      "div",
      {
        class: "pni",
        role: inRow ? "cell" : undefined,
        "aria-colspan": inRow ? String(columns) : undefined,
      },
      h(
        "section",
        {
          class: "pn",
          id: panelId(env.id),
          role: "region",
          "aria-label": `Building on ${env.name}`,
        },
        // one live line for the panel's life, outside the busy list: its text changes, the node stays
        h(
          "span",
          {
            class: "sr",
            role: "status",
            "aria-live": "polite",
            "data-key": `say-${env.id}`,
          },
          spoken(p),
        ),
        statusLine(env, p, v),
        p.items !== null && !checking && items.length === 0
          ? h("p", { class: "nil" }, "Nothing building")
          : null,
        // role="list" kept explicit: Safari drops list semantics from a list styled without markers
        items.length > 0
          ? h(
              "ul",
              {
                class: "bl",
                role: "list",
                "aria-busy": checking ? "true" : undefined,
              },
              ...items.map((i) => buildingItem(i, checking, v.now)),
            )
          : null,
      ),
    ),
  );
}

function strip(v: EnvView) {
  const counts: Record<Filter, number> = {
    blocked: v.overview.blocked.length,
    running: v.overview.running.length,
    idle: v.overview.idle.length,
  };
  const pill = (id: Filter, label: string) => {
    const pressed = v.filter === id;
    return h(
      "button",
      {
        type: "button",
        class: id === "blocked" && counts.blocked > 0 ? "pill hot" : "pill",
        "aria-pressed": String(pressed),
        // an empty group has nothing to show alone; a pressed one stays pressable, to clear it
        disabled: counts[id] === 0 && !pressed,
        "data-key": `pill-${id}`,
        click: () => v.onFilter(id),
      },
      label,
      h("b", { class: "fig" }, String(counts[id])),
    );
  };
  return h(
    "div",
    { class: "strip", role: "group", "aria-label": "Show" },
    pill("blocked", "Blocked"),
    pill("running", "Running"),
    pill("idle", "Idle"),
  );
}

/** The environment column: its name (a control when its runtime takes an account), the account it is pinned to, and its open control. */
function envCell(env: EnvironmentRow, v: EnvView) {
  const pinned = pinnedOf(env, v.creds);
  return h(
    "div",
    { class: "env", role: "cell" },
    h(
      "div",
      { class: "envc" },
      envName(env, v),
      pinned ? accountLine(pinned, v.now) : null,
      v.control?.envId === env.id ? control(env, v) : null,
    ),
  );
}

function itemRow(item: Item, v: EnvView) {
  const owner = item.owner;
  const ranAccount = ranOn(item.env, item.credential, v.creds);
  const state = v.copy(item.env.id);
  const copied = state === "copied";
  const button = item.blocked
    ? h(
        "button",
        {
          type: "button",
          class: copied ? "btn ok" : "btn",
          "data-key": `copy-${item.env.id}`,
          click: () => v.onCopy(item),
        },
        icon(copied ? "check" : "copy"),
        h("span", { class: "lb" }, copied ? "Copied" : "Copy message"),
      )
    : null;
  return h(
    "li",
    {
      class: item.blocked ? "row grid" : "row sm grid",
      "data-env": item.env.id,
      role: "row",
    },
    envCell(item.env, v),
    h(
      "div",
      { class: owner ? "pm" : "pm none", role: "cell" },
      owner ?? "Not set",
    ),
    h(
      "div",
      { class: `st ${item.tone}`, role: "cell" },
      icon(
        item.icon,
        undefined,
        item.kind === "running"
          ? "running"
          : item.kind === "waiting"
            ? "waiting"
            : undefined,
      ),
      h(
        "div",
        {},
        h("b", {}, item.state),
        item.detail ? h("small", {}, item.detail) : null,
        // the account the run is on, when it isn't the one the environment is pinned to
        item.kind === "running" && ranAccount
          ? accountLine(ranAccount, v.now, "small acct")
          : null,
        item.blocked && state === "select"
          ? h(
              "p",
              { class: "msg", "data-msg": item.env.id },
              item.message ?? "",
            )
          : null,
      ),
    ),
    h("div", { class: "for fig", role: "cell" }, item.forText),
    lane(item.segments, v.now, v.offline),
    h(
      "div",
      { class: "act", role: "cell" },
      button,
      item.blocked && state === "select"
        ? h("span", { class: "hint" }, v.hint)
        : null,
    ),
  );
}

export function environmentsView(v: EnvView) {
  const { overview } = v;
  if (overview.total === 0)
    return h(
      "main",
      { class: "envs" },
      h(
        "p",
        { class: "denied" },
        "Describe an environment in an env.yaml and run sky apply to create it.",
      ),
    );
  const shows = (group: Filter) => v.filter === null || v.filter === group;
  const showBlocked = shows("blocked") && overview.blocked.length > 0;
  const showRunning = shows("running") && overview.running.length > 0;
  const group = (title: string) => h("div", { class: "gl" }, title);
  // a table for a screen reader: the column names are read with each cell, the groups are row groups,
  // and the lane (a drawing) stays out of it, its header too
  const head = (text: string, cls = "") =>
    h("div", { class: cls, role: "columnheader" }, text);
  const heads = [
    head("Environment"),
    head("PM"),
    head("State"),
    head("For", "r"),
    h("div", { "aria-hidden": "true" }, axis(v.now, v.offline, "axis")),
    head("Actions", "sr"),
  ];
  // what an open panel's one cell spans
  const columns = heads.filter(
    (e) => e.getAttribute("role") === "columnheader",
  ).length;
  const table =
    showBlocked || showRunning
      ? h(
          "div",
          { role: "table", "aria-label": "Environments", "data-key": "table" },
          h("div", { class: "grid cols", role: "row" }, ...heads),
          showBlocked
            ? h(
                "ul",
                {
                  class: "rows",
                  role: "rowgroup",
                  "aria-label": "Blocked or not running",
                  "data-key": "blocked",
                },
                ...overview.blocked.flatMap((i) => [
                  itemRow(i, v),
                  buildingPanel(i.env, v, columns),
                ]),
              )
            : null,
          showRunning
            ? h(
                "section",
                {
                  role: "rowgroup",
                  "aria-label": `Running, ${overview.running.length}`,
                  "data-key": "running",
                },
                h("div", { "aria-hidden": "true" }, group("Running")),
                h(
                  "ul",
                  { class: "rows", role: "presentation" },
                  ...overview.running.flatMap((i) => [
                    itemRow(i, v),
                    buildingPanel(i.env, v, columns),
                  ]),
                ),
              )
            : null,
        )
      : null;
  return h(
    "main",
    { class: "envs" },
    strip(v),
    // the phone's axis is a third as wide, so an hour needs more room before Now
    table ? axis(v.now, v.offline, "axis axis-m", 45 * 60_000) : null,
    table,
    shows("idle") && overview.idle.length > 0
      ? h(
          "div",
          { class: "idle", "data-key": "idle" },
          group("Idle"),
          h(
            "div",
            { class: "names" },
            // an open panel follows its name, breaking the names' flow
            ...overview.idle.flatMap((e) => [
              h(
                "span",
                { class: "idl", "data-key": `idle-${e.id}` },
                h(
                  "span",
                  { class: "envc" },
                  envName(e, v),
                  v.control?.envId === e.id ? control(e, v) : null,
                ),
              ),
              buildingPanel(e, v),
            ]),
          ),
        )
      : null,
  );
}

// subscriptions ---------------------------------------------------------------

/** What the row (or the switch) shows after a write. */
export type Feedback =
  | { kind: "none" }
  | { kind: "saved"; undo: boolean }
  | { kind: "failed" };

export type SubsView = {
  /** Every credential in the order shown. */
  rows: Credential[];
  exhaustFirst: boolean;
  now: number;
  /** The rows whose details are open; every row starts closed, and none is remembered across a reload. */
  open: ReadonlySet<string>;
  onToggleRow: (name: string) => void;
  /** The row the order feedback belongs to, and what it says. */
  rowFeedback: { name: string; feedback: Feedback } | null;
  switchFeedback: Feedback;
  onToggle: () => void;
  onUndo: () => void;
  onRetry: () => void;
  onRetrySwitch: () => void;
};

/** A time that shows its exact day and clock on hover or focus: the text, and the tooltip a reader gets too. */
const timed = (cls: string, text: string, exact: string) =>
  h(
    "span",
    { class: `${cls} tt fig`, tabindex: "0" },
    h("span", { class: "lt" }, text),
    h("span", { class: "tip", role: "tooltip" }, exact),
  );

/**
 * The same time inside a button: no tab stop of its own, which would nest one control in another.
 * Its tip shows on hover and while the button has focus, and is out of the button's name; the
 * button takes its exact time as its description through `id`.
 */
const timedIn = (cls: string, text: string, exact: string, id: string) =>
  h(
    "span",
    { class: `${cls} tt fig` },
    h("span", { class: "lt" }, text),
    h("span", { class: "tip", id, "aria-hidden": "true" }, exact),
  );

/** One usage window: its label, when it resets, a meter coloured by how much is left, and the percent. */
function meter(w: UsageWindow, now: number) {
  const reset = w.window.resetsAt ? Date.parse(w.window.resetsAt) : null;
  const running = reset !== null && reset > now;
  const value = leftOf(w.window, now);
  const fill = h("i", { class: leftTone(value) });
  // one fill across the whole track, clipped back from the right by the share used
  fill.style.setProperty("clip-path", `inset(0 ${100 - value}% 0 0 round 4px)`);
  return h(
    "div",
    { class: `use ${w.key}` },
    h("span", { class: "lab" }, w.label),
    running
      ? timed("left", resetsIn(reset - now), when(reset, now))
      : h("span", { class: "left" }),
    h(
      "div",
      {
        class: "meter",
        role: "meter",
        "aria-label": `${w.label} left`,
        "aria-valuemin": "0",
        "aria-valuemax": "100",
        "aria-valuenow": String(value),
      },
      fill,
    ),
    h("span", { class: "pc fig" }, `${value}% left`),
  );
}

/** The empty dashed track of an account that reports no usage; its title and name say so. */
const notReported = () =>
  h(
    "div",
    {
      class: "use none",
      role: "img",
      "aria-label": "Usage not reported",
      title: "Usage not reported",
    },
    h("div", { class: "meter dash" }),
  );

/** The small summary of a closed row: one short bar per window, coloured as the open meters are, and no text. */
function summary(c: Credential, now: number) {
  const windows = windowsOf(c);
  // spans: the summary sits inside the row's button, which takes phrasing content only
  return h(
    "span",
    { class: "sumw" },
    // the inner box is what clips as the row opens, so the padding of the summary can close with it
    h(
      "span",
      { class: "sumi" },
      h(
        "span",
        { class: "sum", role: "img", "aria-label": summaryLabel(c, now) },
        ...(windows.length === 0
          ? [h("i", { class: "sb none" })]
          : windows.map((w) => {
              const value = leftOf(w.window, now);
              const fill = h("i", {});
              fill.style.setProperty("width", `${value}%`);
              return h("i", { class: `sb ${leftTone(value)}` }, fill);
            })),
      ),
    ),
  );
}

/**
 * "Limited" with its glyph, "Out of credit" likewise; nothing for an account that is available.
 * `tipId` is given when the status sits inside the row's button, for that button's description.
 */
function statusEl(c: Credential, now: number, tipId?: string) {
  const s = statusOf(c, now);
  if (s.kind === "limited") {
    // "Back in" is added only when the limit lifts at none of the resets the row already shows
    const shown = windowsOf(c).flatMap((w) =>
      w.window.resetsAt ? [Date.parse(w.window.resetsAt)] : [],
    );
    const apart = shown.every((at) => Math.abs(at - s.until) > 60_000);
    const back = resetsIn(s.until - now).replace(/^Resets/, "Back");
    const exact = when(s.until, now);
    return h(
      "span",
      { class: "stt wait" },
      icon("clock"),
      h(
        "span",
        { class: "sw" },
        h("b", {}, "Limited"),
        apart
          ? tipId
            ? timedIn("rem", back, exact, tipId)
            : timed("rem", back, exact)
          : null,
      ),
    );
  }
  if (s.kind === "no-credit")
    return h(
      "span",
      { class: "stt fail" },
      icon("circle-x"),
      h("span", { class: "sw" }, h("b", {}, "Out of credit")),
    );
  return null;
}

function feedbackEl(
  fb: Feedback,
  actions: { undo?: () => void; retry: () => void },
  cls = "cf",
  retryKey = "retry-save",
) {
  if (fb.kind === "none") return null;
  if (fb.kind === "saved")
    return h(
      "div",
      { class: cls },
      h("span", { class: "sd" }, icon("check"), "Saved"),
      fb.undo
        ? h(
            "button",
            {
              type: "button",
              class: "btn",
              "data-key": "undo",
              click: actions.undo,
            },
            "Undo",
          )
        : null,
    );
  return h(
    "div",
    { class: cls },
    h("span", { class: "sd f" }, "Couldn't save"),
    h(
      "button",
      {
        type: "button",
        class: "btn",
        "data-key": retryKey,
        click: actions.retry,
      },
      "Try again",
    ),
  );
}

/**
 * An id built from an account's name, which may hold a space, brackets or an `@`: a character an id
 * reference can't hold becomes `_` and its code point in hex, and `_` itself too, so no two names meet.
 */
export const safeId = (prefix: string, name: string) =>
  `${prefix}-${[...name]
    .map((ch) =>
      /[A-Za-z0-9-]/.test(ch)
        ? ch
        : `_${(ch.codePointAt(0) ?? 0).toString(16)}_`,
    )
    .join("")}`;

/** How a handle names its row: an API key says so, since its email may also name a subscription. */
const moveName = (c: Credential) =>
  c.kind === "api-key" && c.email ? `API key ${c.email}` : accountName(c);

function subRow(
  c: Credential,
  index: number,
  total: number,
  top: boolean,
  v: SubsView,
) {
  const isKey = c.kind === "api-key";
  const fb = v.rowFeedback?.name === c.name ? v.rowFeedback.feedback : null;
  const windows = windowsOf(c);
  const day = c.renewalDay ?? null;
  // an environment with no account set counts under `default` for the server, but it chose nothing: no chip for it
  const chips = c.name === "default" ? [] : (c.environments ?? []);
  // an API key with no renewal day, no environment and no switch has no details to open
  const detailed = !isKey || day !== null || chips.length > 0 || top;
  const open = detailed && v.open.has(c.name);
  const bodyId = safeId("body", c.name);
  const accId = safeId("acc", c.name);
  const title = h(
    "span",
    { class: "ttl" },
    h(
      "span",
      { class: "nm" },
      rowName(c),
      isKey ? h("span", { class: "tag" }, "API key") : null,
    ),
    detailed ? icon("chevron", 16) : null,
  );
  const tipId = safeId("back", c.name);
  const status = statusEl(c, v.now, detailed ? tipId : undefined);
  const describedBy = status?.querySelector(".tip") ? tipId : undefined;
  const headParts = [title, isKey ? null : summary(c, v.now), status];
  const head = detailed
    ? h(
        "button",
        {
          type: "button",
          class: "acc",
          id: accId,
          "aria-expanded": String(open),
          "aria-controls": bodyId,
          "aria-describedby": describedBy,
          "data-key": `acc-${c.name}`,
          click: () => v.onToggleRow(c.name),
        },
        ...headParts,
      )
    : h("div", { class: "acc plain" }, ...headParts);
  const renews = day === null ? null : renewal(day, v.now);
  return h(
    "li",
    {
      class: open ? "srow open" : "srow",
      "data-name": c.name,
      "data-label": moveName(c),
    },
    h(
      "div",
      { class: "shd sgrid", "data-key": "head" },
      h(
        "button",
        {
          type: "button",
          class: "grip",
          "data-key": `grip-${c.name}`,
          "aria-label": `Move ${moveName(c)}, position ${index + 1} of ${total}`,
        },
        icon("grip"),
      ),
      logo(markOf(providerOf(c)), 16),
      head,
    ),
    // the wrapper's one grid row is what opens Saved and Undo under the name
    fb && fb.kind !== "none"
      ? h(
          "div",
          { class: "cfw", "data-key": "feedback" },
          feedbackEl(fb, { undo: v.onUndo, retry: v.onRetry }),
        )
      : null,
    detailed
      ? h(
          "div",
          {
            class: "sbody",
            "data-key": "body",
            id: bodyId,
            role: "group",
            "aria-labelledby": accId,
          },
          h(
            "div",
            { class: "sbin sgrid" },
            h(
              "div",
              { class: "sinfo" },
              renews ? timed("rn", renews.text, renews.exact) : null,
              chips.length > 0
                ? h(
                    "div",
                    { class: "chips" },
                    ...chips.map((e) => h("span", { class: "tag c" }, e.name)),
                  )
                : null,
            ),
            ...(isKey
              ? []
              : windows.length === 0
                ? [notReported()]
                : windows.map((w) => meter(w, v.now))),
            h(
              "div",
              { class: "swc" },
              top
                ? h(
                    "div",
                    { class: "ex" },
                    h(
                      "div",
                      { class: "swline" },
                      h(
                        "button",
                        {
                          type: "button",
                          class: "swr",
                          role: "switch",
                          "aria-checked": String(v.exhaustFirst),
                          "data-key": "switch",
                          click: v.onToggle,
                        },
                        h("span", { class: "tg" }, h("i", {})),
                        h("span", { class: "swl" }, "Use up before the others"),
                      ),
                      feedbackEl(
                        v.switchFeedback,
                        { retry: v.onRetrySwitch },
                        "cf bare",
                        "retry-switch",
                      ),
                    ),
                  )
                : null,
            ),
          ),
        )
      : null,
  );
}

export function subscriptionsView(v: SubsView) {
  const first = v.rows[0];
  return h(
    "main",
    { class: "subsmain" },
    h(
      "ul",
      { class: "slist", "data-key": "accounts" },
      ...v.rows.map((c, i) => subRow(c, i, v.rows.length, c === first, v)),
    ),
  );
}
