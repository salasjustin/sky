import {
  type EnvironmentRow,
  GROUPS,
  type Item,
  type Mark,
  type Overview,
  type Segment,
  WINDOW_MS,
} from "./model.js";
import {
  apiKeys,
  type Credential,
  isLimited,
  MAX_WEIGHT,
  MIN_WEIGHT,
  ordinal,
  type Row,
} from "./subscriptions.js";
import { clock, dayAndTime, when } from "./time.js";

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

function svg(size: number, viewBox: string, ...paths: [string, string?][]) {
  const el = document.createElementNS(SVG, "svg");
  el.setAttribute("width", String(size));
  el.setAttribute("height", String(size));
  el.setAttribute("viewBox", viewBox);
  el.setAttribute("aria-hidden", "true");
  for (const [d, extra] of paths) {
    const path = document.createElementNS(SVG, "path");
    path.setAttribute("d", d);
    if (extra === "stroke") {
      path.setAttribute("fill", "none");
      path.setAttribute("stroke", "currentColor");
      path.setAttribute("stroke-width", "2");
    } else path.setAttribute("fill", "currentColor");
    el.append(path);
  }
  return el;
}

const logo = (size: number) =>
  svg(size, "0 0 32 32", [
    "M2.584 20A14 14 0 1 1 29.416 20Z M3.876 23H28.124A14 14 0 0 1 3.876 23Z",
  ]);
const check = () => svg(12, "0 0 12 12", ["M2 6.5 5 9.5 10 3", "stroke"]);

/** Sets the position of a lane mark from the left edge, as a share of the lane. CSSOM, since the CSP allows no style attribute. */
function place(el: HTMLElement, from: number, to: number, start: number) {
  el.style.left = `${(((from - start) / WINDOW_MS) * 100).toFixed(2)}%`;
  el.style.width = `${(((to - from) / WINDOW_MS) * 100).toFixed(2)}%`;
}

export type Tab = "environments" | "subscriptions";

export type Shell = {
  keyTail: string;
  tab: Tab;
  /** Hidden for a key that can't read credentials. */
  showSubscriptions: boolean;
  attention: number | null;
  title: string;
  stamp: string | null;
  finding: string | null;
  figures: { label: string; value: number; lead?: boolean }[] | null;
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
        class: "tab",
        "aria-current": s.tab === id ? "page" : undefined,
        "data-key": `tab-${id}`,
        click: () => s.onTab(id),
      },
      label,
      count ? h("span", { class: "am" }, ` ${count}`) : null,
    );
  return h(
    "div",
    { class: "page" },
    h(
      "header",
      { class: "band" },
      h(
        "div",
        { class: "hd" },
        h("div", { class: "brand" }, logo(24), "sky"),
        h(
          "nav",
          { class: "tabs", "aria-label": "Sections" },
          tab("environments", "Environments", s.attention),
          s.showSubscriptions ? tab("subscriptions", "Subscriptions") : null,
        ),
        h("span", { class: "sp" }),
        h("span", { class: "keytail" }, `Key ending ${s.keyTail}`),
        h(
          "button",
          {
            type: "button",
            class: "signout",
            "data-key": "signout",
            click: s.onSignOut,
          },
          "Sign out",
        ),
      ),
      h(
        "div",
        { class: "title" },
        h(
          "div",
          { class: "r" },
          h("h1", {}, s.title),
          s.stamp ? h("span", { class: "stamp" }, s.stamp) : null,
        ),
        s.finding ? h("p", { class: "finding" }, s.finding) : null,
        s.figures
          ? h(
              "dl",
              { class: "figs" },
              ...s.figures.map((f) =>
                h(
                  "div",
                  { class: f.lead ? "fig lead" : "fig" },
                  h("dt", {}, f.label),
                  h("dd", {}, String(f.value)),
                ),
              ),
            )
          : null,
      ),
    ),
    s.banner,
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
    placeholder: "sk_live_…",
  }) as HTMLInputElement;
  const form = h(
    "form",
    { class: "login" },
    h("div", { class: "brand big" }, logo(38), "sky"),
    h("h1", {}, "Sign in"),
    h("label", { for: "key" }, "Sky API key"),
    input,
    h("button", { type: "submit", disabled: o.checking }, "Sign in"),
    h(
      "p",
      { class: "help", id: "key-help", role: "status" },
      o.checking
        ? "Checking the key"
        : o.message ||
            "Paste a Sky API key. It stays in this tab until you close it or sign out.",
    ),
  ) as HTMLFormElement;
  form.addEventListener("submit", (event) => {
    event.preventDefault();
    const key = input.value.trim();
    if (key) o.onSubmit(key);
  });
  return h("div", { class: "signin" }, form);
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

export function deniedView() {
  return h("p", { class: "denied" }, "Not allowed for this key");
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
          { class: "count" },
          `Retrying in ${o.secondsLeft} ${o.secondsLeft === 1 ? "second" : "seconds"}`,
        ),
    h(
      "button",
      { type: "button", class: "btn", "data-key": "retry", click: o.onRetry },
      "Retry now",
    ),
  );
}

const LEGEND: { mark: Mark; label: string }[] = [
  { mark: "running", label: "Running" },
  { mark: "waiting", label: "Waiting on the PM" },
  { mark: "failed", label: "Failed" },
  { mark: "stalled", label: "No progress" },
  { mark: "provisioning", label: "Provisioning" },
  { mark: "finished", label: "Finished" },
];

const MARK_CLASS: Record<Mark, string> = {
  running: "bar run",
  waiting: "bar wt",
  failed: "bar fa",
  stalled: "nop",
  provisioning: "bar pv",
  finished: "bar dn",
};

/** The whole hours inside the window, as a share of its width. */
function hours(now: number) {
  const start = now - WINDOW_MS;
  const d = new Date(start);
  d.setMinutes(0, 0, 0);
  const out: { left: number; label: string }[] = [];
  for (let i = 0; i < 6; i++) {
    const at = d.getTime();
    if (at > start && at < now - 20 * 60_000)
      out.push({ left: ((at - start) / WINDOW_MS) * 100, label: clock(at) });
    d.setHours(d.getHours() + 1);
  }
  return out;
}

function lane(segments: Segment[], now: number, offline: boolean) {
  const start = now - WINDOW_MS;
  const track = h("div", { class: "tr", "aria-hidden": "true" });
  for (const tick of hours(now)) {
    const line = h("i", { class: "tick" });
    line.style.left = `${tick.left.toFixed(2)}%`;
    track.append(line);
  }
  for (const seg of segments) {
    const bar = h("div", { class: MARK_CLASS[seg.mark] });
    if (seg.mark === "stalled") {
      bar.style.left = `${(((seg.from - start) / WINDOW_MS) * 100).toFixed(2)}%`;
    } else place(bar, seg.from, seg.to, start);
    track.append(bar);
  }
  track.append(h("div", { class: offline ? "now off" : "now" }));
  return track;
}

function legend() {
  return h(
    "div",
    { class: "lg" },
    ...LEGEND.map(({ mark, label }) =>
      h("span", {}, h("i", { class: `key-${mark}` }), label),
    ),
  );
}

function axis(now: number, offline: boolean) {
  const ax = h("div", { class: "ax", "aria-hidden": "true" });
  for (const tick of hours(now)) {
    const label = h("span", {}, tick.label);
    label.style.left = `${tick.left.toFixed(2)}%`;
    ax.append(label);
  }
  ax.append(
    h(
      "span",
      { class: offline ? "end off" : "end" },
      offline ? clock(now) : "Now",
    ),
  );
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

function copyButton(item: Item, v: EnvView) {
  const state = v.copy(item.env.id);
  const copied = state === "copied";
  return h(
    "button",
    {
      type: "button",
      class: copied ? "btn" : "btn p",
      "data-key": `copy-${item.env.id}`,
      click: () => v.onCopy(item),
    },
    copied ? check() : null,
    copied ? "Copied" : "Copy message",
  );
}

function itemRow(item: Item, v: EnvView) {
  const needs = item.message !== null;
  const owner = item.owner;
  const state = v.copy(item.env.id);
  return h(
    "li",
    { class: needs ? "er needs" : "er", "data-env": item.env.id },
    h("div", { class: "c nm" }, h("b", {}, item.env.name)),
    h(
      "div",
      { class: owner ? "c pm" : "c pm none" },
      h("span", { class: "pm-d" }, owner ?? "Not set"),
      h("span", { class: "pm-m" }, owner ? `PM ${owner}` : "PM not set"),
    ),
    h(
      "div",
      { class: "c st" },
      h(
        "b",
        { class: item.tone === "wait" ? "w" : item.tone === "fail" ? "f" : "" },
        item.state,
      ),
      needs
        ? h("p", { class: "msg", "data-msg": item.env.id }, item.message ?? "")
        : null,
    ),
    lane(item.segments, v.now, v.offline),
    h(
      "div",
      { class: "c ac" },
      needs ? copyButton(item, v) : null,
      needs && state === "select" ? h("span", { class: "hint" }, v.hint) : null,
    ),
  );
}

export function environmentsView(v: EnvView) {
  const { overview } = v;
  const sections: Node[] = [];
  for (const { group, title } of GROUPS) {
    const items = overview.groups[group];
    if (items.length === 0) continue;
    sections.push(
      h(
        "section",
        { class: "grp" },
        h("h2", { class: "gh" }, title),
        h("ul", { class: "rows" }, ...items.map((item) => itemRow(item, v))),
      ),
    );
  }
  return h(
    "main",
    { class: "pg" },
    h("div", { class: "top" }, h("h2", {}, "Last four hours"), legend()),
    h(
      "div",
      { class: "er eh", "aria-hidden": "true" },
      h("span", {}, "Environment"),
      h("span", {}, "PM"),
      h("span", {}, "State"),
      axis(v.now, v.offline),
      h("span", {}),
    ),
    ...sections,
    overview.idle.length > 0 ? idleLine(overview.idle) : null,
  );
}

function idleLine(idle: EnvironmentRow[]) {
  return h(
    "div",
    { class: "idle" },
    h("b", {}, "Idle"),
    h("span", {}, idle.map((e) => e.name).join(", ")),
  );
}

export type SubsView = {
  rows: Row[];
  credentials: Credential[];
  now: number;
  offline: boolean;
  /** What the footer says and does. */
  footer:
    | { kind: "none" }
    | { kind: "edit"; summary: string; saving: boolean }
    | { kind: "saved"; at: string }
    | { kind: "failed"; message: string; saving: boolean };
  onStep: (name: string, delta: number) => void;
  onFirst: (name: string) => void;
  onCancel: () => void;
  onSave: () => void;
};

const percent = (n: number) => Math.round(n * 100);

function meter(
  label: string,
  window: { utilization: number; resetsAt: string | null } | null,
  now: number,
) {
  const reset = window?.resetsAt ? Date.parse(window.resetsAt) : null;
  const over = reset !== null && reset <= now;
  const pct = !window ? null : over ? 0 : percent(window.utilization);
  const fill = h("i", {});
  fill.style.width = `${Math.min(100, pct ?? 0)}%`;
  const full = pct !== null && pct >= 100;
  if (full) fill.classList.add("full");
  return h(
    "div",
    { class: "mt" },
    h(
      "div",
      { class: "l" },
      h("span", { class: "ml" }, label),
      h(
        "span",
        {},
        window === null
          ? "No reading yet"
          : reset === null || over
            ? ""
            : `Resets ${when(reset, now)}`,
      ),
    ),
    h(
      "div",
      {
        class: "bg",
        role: "meter",
        "aria-label": label,
        "aria-valuemin": "0",
        "aria-valuemax": "100",
        "aria-valuenow": pct === null ? undefined : String(pct),
        "aria-valuetext": pct === null ? "No reading yet" : undefined,
      },
      fill,
    ),
    h("span", { class: full ? "pct f" : "pct" }, pct === null ? "" : `${pct}%`),
  );
}

function subRow(row: Row, v: SubsView) {
  const c = row.credential;
  const locked =
    v.footer.kind === "edit" || v.footer.kind === "failed"
      ? v.footer.saving
      : false;
  const stepper = h(
    "div",
    { class: "step" },
    h(
      "button",
      {
        type: "button",
        class: "sb",
        "aria-label": `Lower the weight of ${c.name}`,
        "data-key": `down-${c.name}`,
        disabled: locked || row.weight <= MIN_WEIGHT,
        click: () => v.onStep(c.name, -1),
      },
      "−",
    ),
    h(
      "output",
      {
        class: row.changed ? "sv ch" : "sv",
        "aria-label": `Weight of ${c.name}`,
      },
      String(row.weight),
    ),
    h(
      "button",
      {
        type: "button",
        class: "sb",
        "aria-label": `Raise the weight of ${c.name}`,
        "data-key": `up-${c.name}`,
        disabled: locked || row.weight >= MAX_WEIGHT,
        click: () => v.onStep(c.name, 1),
      },
      "+",
    ),
  );
  const limited = isLimited(c, v.now);
  const status =
    limited && c.limitedUntil
      ? h(
          "span",
          { class: "f" },
          `Limited until ${dayAndTime(Date.parse(c.limitedUntil))}`,
        )
      : h("span", {}, "Available");
  const first = row.position === 1;
  return h(
    "li",
    { class: "sr-row", "data-name": c.name },
    h(
      "div",
      { class: "c ord" },
      h("b", {}, ordinal(row.position)),
      row.position !== row.savedPosition
        ? h("span", { class: "was" }, `Was ${ordinal(row.savedPosition)}`)
        : null,
    ),
    h("b", { class: "c name" }, c.name),
    h(
      "div",
      { class: "c wc" },
      h(
        "div",
        { class: "wlab" },
        h("span", { class: "wl" }, "Weight"),
        row.changed ? h("span", { class: "was" }, `Was ${row.saved}`) : null,
      ),
      stepper,
    ),
    h(
      "div",
      { class: "c m5" },
      meter("5-hour use", c.usage?.fiveHour ?? null, v.now),
    ),
    h(
      "div",
      { class: "c m7" },
      meter("7-day use", c.usage?.sevenDay ?? null, v.now),
    ),
    h("div", { class: "c status" }, status),
    h(
      "div",
      { class: "c act" },
      first
        ? h("span", { class: "g" }, "Used first")
        : h(
            "button",
            {
              type: "button",
              class: "btn",
              "data-key": `first-${c.name}`,
              "aria-label": `Use ${c.name} first`,
              disabled: locked,
              click: () => v.onFirst(c.name),
            },
            "Use first",
          ),
    ),
  );
}

function keyRow(c: Credential) {
  return h(
    "li",
    { class: "sr-row key", "data-name": c.name },
    h("b", { class: "c ord g2" }, "Last"),
    h("b", { class: "c name" }, c.name),
    h("span", { class: "c wc g" }, "No weight"),
    h(
      "span",
      { class: "c note g" },
      h(
        "span",
        { class: "dm" },
        "API key, used only when every subscription is limited.",
      ),
      h(
        "span",
        { class: "pm-m" },
        "API key with no weight. It is used only when every subscription is limited.",
      ),
    ),
    h(
      "div",
      { class: "c status" },
      c.outOfCredit
        ? h("span", { class: "f" }, "Out of credit")
        : h("span", {}, "Has credit"),
    ),
  );
}

function footer(v: SubsView) {
  const f = v.footer;
  if (f.kind === "none") return null;
  if (f.kind === "saved")
    return h(
      "p",
      { class: "foot done", role: "status" },
      check(),
      `Saved at ${f.at}`,
    );
  const failed = f.kind === "failed";
  return h(
    "div",
    { class: "foot" },
    h(
      "p",
      {
        class: failed ? "f msgline" : "msgline",
        role: failed ? "alert" : undefined,
      },
      failed ? f.message : f.summary,
    ),
    h("span", { class: "sp" }),
    h(
      "div",
      { class: "acts" },
      h(
        "button",
        {
          type: "button",
          class: "btn",
          "data-key": "cancel",
          disabled: f.saving,
          click: v.onCancel,
        },
        "Cancel",
      ),
      h(
        "button",
        {
          type: "button",
          class: "btn p",
          "data-key": "save",
          disabled: f.saving,
          click: v.onSave,
        },
        f.saving ? "Saving…" : failed ? "Retry" : "Save weights",
      ),
    ),
  );
}

export function subscriptionsView(v: SubsView) {
  const keys = apiKeys(v.credentials);
  return h(
    "main",
    { class: "pg subs" },
    h(
      "div",
      { class: "sr-row sr-head", "aria-hidden": "true" },
      h("span", {}, "Order"),
      h("span", {}, "Name"),
      h("span", {}, "Weight"),
      h("span", { class: "m5" }, "5-hour use"),
      h("span", { class: "m7" }, "7-day use"),
      h("span", {}, "Status"),
      h("span", {}),
    ),
    h(
      "ul",
      { class: "rows" },
      ...v.rows.map((row) => subRow(row, v)),
      ...keys.map(keyRow),
    ),
    footer(v),
  );
}
