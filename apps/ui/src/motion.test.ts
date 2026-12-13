// @vitest-environment happy-dom
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { alignLive, type Cause, endFx, motionHooks } from "./motion.js";
import { patch } from "./patch.js";
import { h, icon } from "./view.js";

let root: HTMLElement;
beforeEach(() => {
  root = h("div");
  document.body.replaceChildren(root);
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

const envRow = (forText: string, state = "Running") =>
  h(
    "ul",
    { class: "rows", "data-key": "running" },
    h(
      "li",
      { class: "row", "data-env": "env_a" },
      h("div", { class: "st" }, h("b", {}, state)),
      h("div", { class: "for" }, forText),
    ),
  );

/** Patches the root's children to `next`. */
function update(next: Node | Node[], cause: Cause, reveal = false) {
  const kids = Array.isArray(next) ? next : [next];
  patch(
    root,
    h("div", {}, ...kids),
    motionHooks(cause, { reveal, ghosts: root }),
  );
}

const has = (selector: string, name: string) =>
  root.querySelector(selector)?.hasAttribute(`data-fx-${name}`) ?? false;

test("a stream update flashes the row it changed and cross-fades the text that changed", () => {
  root.append(envRow("42 min"));
  update(envRow("42 min", "Waiting on approval"), "data");
  expect(has('[data-env="env_a"]', "flash")).toBe(true);
  expect(has(".st b", "fade")).toBe(true);
  expect(has(".for", "fade")).toBe(false);
});

test("the person's own action and a silent recompute mark nothing", () => {
  for (const cause of ["user", "silent"] as const) {
    root.replaceChildren(envRow("42 min"));
    update(envRow("43 min", "Waiting on approval"), cause);
    expect(root.querySelector("[data-fx-flash], [data-fx-fade]")).toBeNull();
  }
});

test("the minute tick slides in a new time left, flashes no row, and a limit that ends cross-fades the status and flashes its row", () => {
  const sub = (left: string, status: string) =>
    h(
      "li",
      { class: "srow", "data-name": "a" },
      h("span", { class: "left" }, h("span", { class: "lt" }, left)),
      h("div", { class: "stt" }, h("b", {}, status)),
    );
  root.append(envRow("42 min"), sub("Resets in 42m", "Limited"));
  update([envRow("43 min"), sub("Resets in 41m", "Limited")], "tick");
  expect(has(".lt", "tick")).toBe(true);
  expect(has('[data-env="env_a"]', "flash")).toBe(false);
  expect(has(".srow", "flash")).toBe(false);
  root.replaceChildren(sub("Resets in 1m", "Limited"));
  update(sub("", "Available"), "tick");
  expect(has(".stt", "fade")).toBe(true);
  expect(has(".srow", "flash")).toBe(true);
});

test("a pill count slides up when it rises and down when it falls", () => {
  const pill = (n: string) =>
    h("button", { class: "pill" }, "Blocked", h("b", { class: "fig" }, n));
  root.append(pill("1"));
  update(pill("2"), "data");
  expect(has(".pill b", "count-up")).toBe(true);
  update(pill("0"), "data");
  expect(has(".pill b", "count-down")).toBe(true);
  expect(has(".pill b", "count-up")).toBe(false);
});

test("Live to Reconnecting cross-fades the indicator", () => {
  const live = (on: boolean) =>
    h(
      "span",
      { class: on ? "live" : "live off" },
      on ? "Live" : "Reconnecting",
    );
  root.append(live(true));
  update(live(false), "data");
  expect(has(".live", "fade")).toBe(true);
});

test("Copy message to Copied cross-fades the label and morphs the icon, even as the person's own action", () => {
  const button = (copied: boolean) =>
    h(
      "div",
      { class: "act" },
      h(
        "button",
        { class: copied ? "btn ok" : "btn" },
        h("svg", {}),
        h("span", { class: "lb" }, copied ? "Copied" : "Copy message"),
      ),
    );
  root.append(button(false));
  update(button(true), "user");
  expect(has(".lb", "fade")).toBe(true);
  expect(has(".act svg", "icon")).toBe(true);
});

test("a changed percentage cross-fades", () => {
  root.append(h("span", { class: "pc" }, "12% left"));
  update(h("span", { class: "pc" }, "13% left"), "data");
  expect(has(".pc", "fade")).toBe(true);
});

test("the account line under a name cross-fades when it changes, as the person's own pick or from elsewhere", () => {
  const line = (name: string) =>
    h(
      "li",
      { class: "row", "data-env": "env_a" },
      h("div", { class: "sub" }, h("span", { class: "an" }, name)),
    );
  for (const cause of ["user", "data"] as const) {
    root.replaceChildren(line("work"));
    update(line("proton"), cause);
    expect(has(".an", "fade")).toBe(true);
  }
  // a change from elsewhere flashes the row too; the person's own pick doesn't
  expect(has('[data-env="env_a"]', "flash")).toBe(true);
  root.replaceChildren(line("work"));
  update(line("proton"), "user");
  expect(has('[data-env="env_a"]', "flash")).toBe(false);
});

/** Lets an exit animation run on every element, as a browser with the stylesheet would. */
const animating = () =>
  vi
    .spyOn(Element.prototype, "getAnimations")
    .mockReturnValue([{} as Animation]);

test("the offline banner enters, and on its way out stays until its exit animation ends", () => {
  animating();
  const banner = () => h("div", { class: "lostwrap", "data-key": "banner" });
  update([banner(), h("h1")], "data");
  expect(has(".lostwrap", "enter")).toBe(true);
  const node = root.querySelector(".lostwrap") as HTMLElement;
  update([h("h1")], "data");
  expect(node.isConnected).toBe(true);
  expect(node.hasAttribute("data-fx-leave")).toBe(true);
  endFx(
    Object.assign(new Event("animationend"), {
      animationName: "fx-leave",
    }) as AnimationEvent,
    node,
  );
  expect(node.isConnected).toBe(false);
});

test("the subscription control stays through its exit animation, then goes; the person's own close is not silent", () => {
  animating();
  const control = () => h("div", { class: "ctlw" }, h("div", { class: "ctl" }));
  update([control(), h("h1")], "user");
  const node = root.querySelector(".ctlw") as HTMLElement;
  update([h("h1")], "user");
  expect(node.isConnected).toBe(true);
  expect(node.hasAttribute("data-fx-leave")).toBe(true);
  endFx(
    Object.assign(new Event("animationend"), {
      animationName: "fx-leave",
    }) as AnimationEvent,
    node,
  );
  expect(node.isConnected).toBe(false);
});

test("a node on its way out goes after a while even when no animation ends", () => {
  animating();
  vi.useFakeTimers();
  try {
    update(h("div", { class: "lostwrap", "data-key": "banner" }), "data");
    const node = root.querySelector(".lostwrap") as HTMLElement;
    update([], "data");
    expect(node.isConnected).toBe(true);
    vi.advanceTimersByTime(1_000);
    expect(node.isConnected).toBe(false);
  } finally {
    vi.useRealTimers();
    vi.restoreAllMocks();
  }
});

test("with no exit animation to run, a leaving node goes at once and its controls lose their keys", () => {
  update(
    h(
      "div",
      { class: "lostwrap", "data-key": "banner" },
      h("button", { "data-key": "retry" }),
    ),
    "data",
  );
  const node = root.querySelector(".lostwrap") as HTMLElement;
  const button = node.querySelector("button") as HTMLElement;
  update([], "data");
  expect(node.isConnected).toBe(false);
  expect(button.hasAttribute("data-key")).toBe(false);
});

test("Saved and Undo reveal after a pointer drop, and appear without it after a keyboard one", () => {
  const row = (saved: boolean) =>
    h(
      "div",
      { class: "nmc" },
      h("div", { class: "nm" }, "a"),
      saved ? h("div", { class: "cfw" }) : null,
    );
  root.append(row(false));
  update(row(true), "user", true);
  expect(has(".cfw", "enter")).toBe(true);
  root.replaceChildren(row(false));
  update(row(true), "user", false);
  expect(has(".cfw", "enter")).toBe(false);
});

test("an ended animation takes its mark off the element", () => {
  const p = h("p", { "data-fx-flash": "" });
  endFx(
    Object.assign(new Event("animationend"), {
      animationName: "fx-flash",
    }) as AnimationEvent,
    p,
  );
  expect(p.hasAttribute("data-fx-flash")).toBe(false);
  // a variant of a mark's animation, for one kind of element, takes the same mark off
  p.setAttribute("data-fx-enter", "");
  endFx(
    Object.assign(new Event("animationend"), {
      animationName: "fx-enter--banner",
    }) as AnimationEvent,
    p,
  );
  expect(p.hasAttribute("data-fx-enter")).toBe(false);
});

test("a connection lost or back moves the banner and the indicator, not the rows whose durations it rewrites", () => {
  root.append(envRow("42 min"), h("span", { class: "live" }, "Live"));
  update(
    [
      h("div", { class: "lostwrap", "data-key": "banner" }),
      envRow("since 11:51"),
      h("span", { class: "live off" }, "Reconnecting"),
    ],
    "link",
  );
  expect(has(".lostwrap", "enter")).toBe(true);
  expect(has(".live", "fade")).toBe(true);
  expect(has('[data-env="env_a"]', "flash")).toBe(false);
  expect(has(".for", "fade")).toBe(false);
});

test("in a stream update the clock's own work (For, the lane sliding, an hour tick) flashes nothing, and a new run's bar does", () => {
  const row = (forText: string, left: string, bars: string[]) =>
    h(
      "ul",
      { class: "rows", "data-key": "running" },
      h(
        "li",
        { class: "row", "data-env": "env_a" },
        h("div", { class: "for" }, forText),
        h(
          "div",
          { class: "lane" },
          h(
            "span",
            { class: "ticks" },
            ...bars
              .filter((b) => b === "tick")
              .map(() => h("i", { class: "tick" })),
          ),
          h(
            "span",
            { class: "bars" },
            ...bars
              .filter((b) => b !== "tick")
              .map((b) => h("i", { class: b, style: `left:${left}` })),
          ),
        ),
      ),
    );
  root.append(row("42 min", "10%", ["tick", "b run"]));
  update(row("49 min", "8%", ["tick", "tick", "b run"]), "data");
  expect(root.querySelector("[data-fx-flash], [data-fx-fade]")).toBeNull();
  update(row("49 min", "8%", ["tick", "tick", "b past", "b run"]), "data");
  expect(has('[data-env="env_a"]', "flash")).toBe(true);
});

const chipRow = (count: string, panel?: Node) =>
  h(
    "ul",
    { class: "rows", "data-key": "running" },
    h(
      "li",
      { class: "row", "data-env": "env_a" },
      h(
        "div",
        { class: "env" },
        h("button", { class: "cnt", "data-key": "cnt-env_a" }, count),
      ),
    ),
    panel ?? null,
  );

const panelOf = (...items: Node[]) =>
  h(
    "li",
    { class: "pnw", "data-key": "pn-env_a" },
    h("div", { class: "pni" }, h("section", { class: "pn" }, ...items)),
  );

test("a chip's count that changes with new data flashes the chip and not its row; a person's own press does neither", () => {
  update(chipRow("3"), "data");
  update(chipRow("2"), "user");
  expect(has(".cnt", "flash")).toBe(false);
  update(chipRow("1"), "data");
  expect(has(".cnt", "flash")).toBe(true);
  expect(has('[data-env="env_a"]', "flash")).toBe(false);
});

test("a panel enters on its own grid row and leaves the same way; what an answer brings into it fades in", () => {
  update(chipRow("3"), "data");
  update(chipRow("3", panelOf()), "user");
  expect(has(".pnw", "enter")).toBe(true);
  const item = (n: number) =>
    h("li", { class: "bi", "data-key": `it-agt_${n}` }, "item");
  // the first answer brings the list itself; a later one, an item into it
  update(chipRow("3", panelOf(h("ul", { class: "bl" }, item(1)))), "data");
  expect(has(".bl", "fade")).toBe(true);
  update(
    chipRow("3", panelOf(h("ul", { class: "bl" }, item(1), item(2)))),
    "data",
  );
  expect(has('[data-key="it-agt_2"]', "fade")).toBe(true);
  // the closing panel stays for its exit, out of reach
  vi.spyOn(Element.prototype, "getAnimations").mockReturnValue([
    {} as Animation,
  ]);
  update(chipRow("3"), "user");
  const leaving = root.querySelector(".pnw");
  expect(leaving?.hasAttribute("data-fx-leave")).toBe(true);
  expect(leaving?.hasAttribute("inert")).toBe(true);
});

// live glyphs on one beat ----------------------------------------------------

/**
 * A browser's CSS animation for each live glyph, as `getAnimations` gives it: it starts on the
 * document's timeline when its glyph goes into the page, and starts over when it is put back in.
 */
function fakeLiveAnimations() {
  const anims = new Map<Element, Animation & { animationName: string }>();
  const start = (el: Element) => {
    const name = el.classList.contains("running") ? "live-run" : "live-wait";
    const delay = Number.parseFloat((el as SVGElement).style.animationDelay);
    anims.set(el, {
      animationName: name,
      startTime: performance.now(),
      effect: { getTiming: () => ({ delay }) },
    } as unknown as Animation & { animationName: string });
  };
  const insert = Node.prototype.insertBefore;
  vi.spyOn(Node.prototype, "insertBefore").mockImplementation(function <
    T extends Node,
  >(this: Node, node: T, ref: Node | null) {
    const out = insert.call(this, node, ref) as T;
    const glyphs =
      node instanceof Element ? [node, ...node.querySelectorAll(".ic")] : [];
    for (const el of glyphs)
      if (el.matches(".ic.running, .ic.waiting")) start(el);
    return out;
  });
  vi.spyOn(Element.prototype, "getAnimations").mockImplementation(function (
    this: Element,
  ) {
    const anim = anims.get(this);
    return anim ? [anim] : [];
  });
  /** How far into its cycle `el`'s pulse is now. */
  return (el: Element, period: number) => {
    const anim = anims.get(el);
    if (!anim) throw new Error("no animation");
    const delay = Number(anim.effect?.getTiming().delay);
    const into = performance.now() - Number(anim.startTime) - delay;
    return ((into % period) + period) % period;
  };
}

const glyphRow = (key: string, glyph: Element) =>
  h("li", { "data-key": key }, glyph);

test("a live glyph put in 200ms after it was made pulses with one put in as it was made", () => {
  vi.useFakeTimers({ toFake: ["performance"] });
  const phase = fakeLiveAnimations();
  vi.advanceTimersByTime(700);
  const running = icon("play", undefined, "running");
  const lateRunning = icon("play", undefined, "running");
  const waiting = icon("clock", undefined, "waiting");
  const lateWaiting = icon("clock", undefined, "waiting");
  const list = h("ul");
  root.append(list);
  list.insertBefore(glyphRow("a", running), null);
  list.insertBefore(glyphRow("b", waiting), null);
  alignLive(root);
  // the panel's glyphs were built, then went in once it opened
  vi.advanceTimersByTime(200);
  list.insertBefore(glyphRow("c", lateRunning), null);
  list.insertBefore(glyphRow("d", lateWaiting), null);
  alignLive(root);
  vi.advanceTimersByTime(1_234);
  expect(phase(lateRunning, 2_000)).toBeCloseTo(phase(running, 2_000));
  expect(phase(lateWaiting, 3_600)).toBeCloseTo(phase(waiting, 3_600));
});

/** A live glyph in `root` whose `getAnimations` answers `anims`. */
function glyphAnimating(anims: unknown[]) {
  const glyph = icon("play", undefined, "running");
  root.append(glyph);
  vi.spyOn(glyph, "getAnimations").mockReturnValue(anims as Animation[]);
  return glyph;
}

const anim = (animationName: string, startTime: number | null) => ({
  animationName,
  startTime,
  effect: { getTiming: () => ({ delay: 0 }) },
});

test("alignLive retimes only the live-* pulse, not another animation on the same glyph", () => {
  const far = -1e6;
  const entering = anim("fx-enter", far);
  const pulse = anim("live-run", far);
  glyphAnimating([entering, pulse]);
  alignLive(root);
  expect(entering.startTime).toBe(far);
  expect(pulse.startTime).not.toBe(far);
  expect(Number.isFinite(pulse.startTime)).toBe(true);
});

test("alignLive leaves a pulse within 1ms of the clock alone, and moves one 1ms or more off it", () => {
  const pulse = anim("live-run", null);
  glyphAnimating([pulse]);
  alignLive(root);
  const onClock = Number(pulse.startTime);
  expect(Number.isFinite(onClock)).toBe(true);
  for (const near of [onClock + 0.5, onClock - 0.5]) {
    pulse.startTime = near;
    alignLive(root);
    expect(pulse.startTime).toBe(near);
  }
  for (const off of [onClock + 1.5, onClock - 1.5]) {
    pulse.startTime = off;
    alignLive(root);
    expect(pulse.startTime).toBe(onClock);
  }
});

test("alignLive puts a pending pulse, which has no start time yet, on the clock", () => {
  const pending = anim("live-wait", null);
  glyphAnimating([pending]);
  alignLive(root);
  expect(typeof pending.startTime).toBe("number");
  expect(Number.isFinite(pending.startTime)).toBe(true);
});

test("a row moved where the browser has no moveBefore starts its pulse over, and goes back on the beat", () => {
  vi.useFakeTimers({ toFake: ["performance"] });
  const phase = fakeLiveAnimations();
  const order = (keys: string[]) =>
    h(
      "div",
      {},
      h(
        "ul",
        {},
        ...keys.map((k) => glyphRow(k, icon("play", undefined, "running"))),
      ),
    );
  root.insertBefore(order(["a", "b"]).firstChild as Node, null);
  alignLive(root);
  const [a, b] = [...root.querySelectorAll("svg")] as Element[];
  vi.advanceTimersByTime(900);
  expect("moveBefore" in root).toBe(false);
  patch(root, order(["b", "a"]));
  expect(root.querySelector("svg")).toBe(b);
  alignLive(root);
  vi.advanceTimersByTime(300);
  expect(phase(b as Element, 2_000)).toBeCloseTo(phase(a as Element, 2_000));
});
