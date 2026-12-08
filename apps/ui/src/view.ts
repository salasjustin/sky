import type { Item, Mark, Overview, Segment } from "./overview.js";
import { WINDOW_MS } from "./overview.js";
import {
  type Credential,
  displayName,
  heading,
  statusOf,
  switchNote,
} from "./subscriptions.js";
import { clock, when } from "./time.js";

type Child = Node | string | null | undefined | false;
type Attrs = Record<string, string | boolean | EventListener | undefined>;

/** Builds an element from text and nodes only; nothing here parses markup, so API text can't inject any. */
export function h(tag: string, attrs: Attrs = {}, ...children: Child[]) {
  const el = document.createElement(tag);
  for (const [name, value] of Object.entries(attrs)) {
    if (value === undefined || value === false) continue;
    if (typeof value === "function") el.addEventListener(name, value);
    else if (value === true) el.setAttribute(name, "");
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
  grip: [
    "M8 5a1 1 0 1 0 2 0a1 1 0 1 0-2 0m0 7a1 1 0 1 0 2 0a1 1 0 1 0-2 0m0 7a1 1 0 1 0 2 0a1 1 0 1 0-2 0m6-14a1 1 0 1 0 2 0a1 1 0 1 0-2 0m0 7a1 1 0 1 0 2 0a1 1 0 1 0-2 0m0 7a1 1 0 1 0 2 0a1 1 0 1 0-2 0",
  ],
} as const;
export type IconName = keyof typeof ICONS;

export function icon(name: IconName, size?: number) {
  const el = document.createElementNS(SVG, "svg");
  el.setAttribute("viewBox", "0 0 24 24");
  el.setAttribute("class", "ic");
  el.setAttribute("aria-hidden", "true");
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
  title: string;
  stamp: string | null;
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
    { class: s.tab === "subscriptions" ? "page subs" : "page" },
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
    s.banner,
    h(
      "div",
      { class: "head" },
      h("h1", {}, s.title),
      s.stamp ? h("span", { class: "stamp fig" }, s.stamp) : null,
    ),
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
  return h(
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

/** The whole hours inside the window, as a share of its width; none near either edge, where its label would crowd the edge or "Now". */
function hours(now: number) {
  const start = now - WINDOW_MS;
  const d = new Date(start);
  d.setMinutes(0, 0, 0);
  const out: { left: number; label: string }[] = [];
  for (let i = 0; i < 6; i++) {
    const at = d.getTime();
    if (at > start + 0.06 * WINDOW_MS && at < now - 20 * 60_000)
      out.push({ left: ((at - start) / WINDOW_MS) * 100, label: clock(at) });
    d.setHours(d.getHours() + 1);
  }
  return out;
}

const pct = (value: number) => `${value.toFixed(2)}%`;

function lane(segments: Segment[], now: number, offline: boolean) {
  const start = now - WINDOW_MS;
  const track = h("div", { class: "lane", "aria-hidden": "true" });
  for (const tick of hours(now)) {
    const line = h("i", { class: "tick" });
    line.style.left = pct(tick.left);
    track.append(line);
  }
  for (const seg of segments) {
    const bar = h("i", { class: BAR[seg.mark] });
    bar.style.left = pct(((seg.from - start) / WINDOW_MS) * 100);
    if (seg.mark === "failed") {
      // a failure is a short cap starting where the run ended
      bar.style.width = "2.5%";
    } else {
      bar.style.width = pct(((seg.to - seg.from) / WINDOW_MS) * 100);
    }
    track.append(bar);
  }
  track.append(h("i", { class: offline ? "now off" : "now" }));
  return track;
}

function axis(now: number, offline: boolean, cls: string) {
  const ax = h("div", { class: cls, "aria-hidden": "true" });
  for (const tick of hours(now)) {
    const label = h("i", {}, tick.label);
    label.style.left = pct(tick.left);
    ax.append(label);
  }
  ax.append(h("i", { class: "n" }, offline ? clock(now) : "Now"));
  return ax;
}

export type CopyState = "idle" | "copied" | "select";

export type EnvView = {
  overview: Overview;
  now: number;
  offline: boolean;
  copy: (envId: string) => CopyState;
  hint: string;
  onCopy: (item: Item) => void;
};

function itemRow(item: Item, v: EnvView) {
  const owner = item.owner;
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
        copied ? "Copied" : "Copy message",
      )
    : null;
  return h(
    "li",
    {
      class: item.blocked ? "row grid" : "row sm grid",
      "data-env": item.env.id,
      role: "row",
    },
    h("div", { class: "env", role: "cell" }, item.env.name),
    h(
      "div",
      { class: owner ? "pm" : "pm none", role: "cell" },
      owner ?? "Not set",
    ),
    h(
      "div",
      { class: `st ${item.tone}`, role: "cell" },
      icon(item.icon),
      h(
        "div",
        {},
        h("b", {}, item.state),
        item.detail ? h("small", {}, item.detail) : null,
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
  const group = (title: string, count: number) =>
    h(
      "div",
      { class: "gl" },
      title,
      h("span", { class: "fig" }, String(count)),
    );
  // a table for a screen reader: the column names are read with each cell, the groups are row groups,
  // and the lane (a drawing) stays out of it, its header too
  const head = (text: string, cls = "") =>
    h("div", { class: cls, role: "columnheader" }, text);
  return h(
    "main",
    { class: "envs" },
    axis(v.now, v.offline, "axis axis-m"),
    h(
      "div",
      { role: "table", "aria-label": "Environments" },
      h(
        "div",
        { class: "grid cols", role: "row" },
        head("Environment"),
        head("PM"),
        head("State"),
        head("For", "r"),
        h("div", { "aria-hidden": "true" }, axis(v.now, v.offline, "axis")),
        head("Actions", "sr"),
      ),
      overview.blocked.length > 0
        ? h(
            "ul",
            {
              class: "rows",
              role: "rowgroup",
              "aria-label": "Blocked or not running",
            },
            ...overview.blocked.map((i) => itemRow(i, v)),
          )
        : null,
      overview.running.length > 0
        ? h(
            "section",
            {
              role: "rowgroup",
              "aria-label": `Running, ${overview.running.length}`,
            },
            h(
              "div",
              { "aria-hidden": "true" },
              group("Running", overview.running.length),
            ),
            h(
              "ul",
              { class: "rows", role: "presentation" },
              ...overview.running.map((i) => itemRow(i, v)),
            ),
          )
        : null,
    ),
    overview.idle.length > 0
      ? h(
          "div",
          { class: "idle" },
          group("Idle", overview.idle.length),
          h(
            "div",
            { class: "names" },
            ...overview.idle.map((e) => h("span", {}, e.name)),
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
  /** The row the order feedback belongs to, and what it says. */
  rowFeedback: { name: string; feedback: Feedback } | null;
  switchFeedback: Feedback;
  onToggle: () => void;
  onUndo: () => void;
  onRetry: () => void;
  onRetrySwitch: () => void;
};

const percent = (n: number) => Math.round(n * 100);

function meter(
  label: string,
  cls: string,
  window: { utilization: number; resetsAt: string | null } | null,
  now: number,
  show: boolean,
) {
  if (!show) return h("div", { class: `use ${cls}` });
  const reset = window?.resetsAt ? Date.parse(window.resetsAt) : null;
  const over = reset !== null && reset <= now;
  const value = !window ? null : over ? 0 : percent(window.utilization);
  const fill = h("i", {});
  fill.style.width = `${Math.min(100, value ?? 0)}%`;
  return h(
    "div",
    { class: `use ${cls}` },
    h("span", { class: "lab" }, label),
    h(
      "span",
      { class: "pc fig" },
      value === null ? "No reading yet" : `${value}%`,
    ),
    h(
      "div",
      {
        class: "meter",
        role: "meter",
        "aria-label": label,
        "aria-valuemin": "0",
        "aria-valuemax": "100",
        "aria-valuenow": value === null ? undefined : String(value),
        "aria-valuetext": value === null ? "No reading yet" : undefined,
      },
      fill,
    ),
    window && reset !== null && !over
      ? h("span", { class: "rs fig" }, `Resets ${when(reset, now)}`)
      : null,
  );
}

function statusEl(c: Credential, now: number, cls = "") {
  const s = statusOf(c, now);
  if (s.kind === "limited")
    return h(
      "div",
      { class: `stt wait ${cls}` },
      icon("clock"),
      h("b", {}, `Limited until ${s.until}`),
    );
  if (s.kind === "no-credit")
    return h(
      "div",
      { class: `stt fail ${cls}` },
      icon("circle-x"),
      h("b", {}, "Out of credit"),
    );
  return h("div", { class: `stt ok ${cls}` }, h("b", {}, "Available"));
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

function subRow(c: Credential, index: number, v: SubsView) {
  const top = index === 0;
  const total = v.rows.length;
  const name = displayName(c);
  const hasUse = c.kind === "subscription";
  const fb = v.rowFeedback?.name === c.name ? v.rowFeedback.feedback : null;
  return h(
    "li",
    { class: "srow sgrid", "data-name": c.name },
    h(
      "button",
      {
        type: "button",
        class: "grip",
        "data-key": `grip-${c.name}`,
        "aria-label": `Move ${name}, position ${index + 1} of ${total}`,
      },
      icon("grip"),
    ),
    h(
      "div",
      { class: "nmc" },
      h("div", { class: "nm" }, name),
      statusEl(c, v.now, "in-name"),
      fb ? feedbackEl(fb, { undo: v.onUndo, retry: v.onRetry }) : null,
    ),
    meter("5-hour use", "m5", c.usage?.fiveHour ?? null, v.now, hasUse),
    meter("7-day use", "m7", c.usage?.sevenDay ?? null, v.now, hasUse),
    statusEl(c, v.now),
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
            h("p", { class: "sx" }, switchNote(c, v.exhaustFirst)),
          )
        : null,
    ),
  );
}

export function subscriptionsView(v: SubsView) {
  return h(
    "main",
    { class: "subsmain" },
    h(
      "div",
      { class: "sgrid scols", "aria-hidden": "true" },
      h("div", {}),
      h("div", {}, "Subscription"),
      h("div", {}, "5-hour use"),
      h("div", {}, "7-day use"),
      h("div", {}, "Status"),
      h("div", {}),
    ),
    h("ul", { class: "slist" }, ...v.rows.map((c, i) => subRow(c, i, v))),
  );
}

export { heading };
