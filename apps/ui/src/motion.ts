import type { Hooks } from "./patch.js";

/**
 * The page's motion: what an update marks for the stylesheet to animate. A mark is a `data-fx-<name>`
 * attribute whose `@keyframes fx-<name>` (or `fx-<name>--<kind>`) runs once; `endFx` takes it off
 * when that animation ends.
 * Which update caused a render decides what moves: motion is for changes the person didn't make.
 */

/**
 * Why the page is rendering: a person's action, new data, the connection lost or back (which rewrites
 * every duration without changing a row), the minute, or a recompute nobody sees.
 */
export type Cause = "user" | "data" | "link" | "tick" | "silent";

/** A node on its way out is removed after this, should its exit animation never end. */
const LEAVE_MS = 1_000;

/** A live run glyph's cycle: `--duration-run` and `--duration-wait` in the stylesheet. */
const LIVE_PERIOD = { running: 2_000, waiting: 3_600 } as const;

// the one clock every live glyph keeps time by, started once when the page loads
const LIVE_ORIGIN = performance.now();

/**
 * The `animation-delay` for a live glyph made now: negative, so it starts at the point in its cycle
 * every glyph of its state made earlier has reached, and all of them pulse as one.
 */
export function livePhase(state: keyof typeof LIVE_PERIOD) {
  const period = LIVE_PERIOD[state];
  const into = (((performance.now() - LIVE_ORIGIN) % period) + period) % period;
  return `${-into}ms`;
}

/**
 * Puts every live glyph's pulse in `scope` on the page's one clock. The delay `livePhase` gives times
 * a glyph from when it was built, but its animation starts when it goes into the page (a panel's
 * glyphs later than the render that built them), and starts over when it is moved where the browser
 * has no `moveBefore`; so after each render the animation itself is set on the clock. Under reduced
 * motion a glyph has no animation, and nothing is done.
 */
export function alignLive(scope: ParentNode) {
  for (const el of scope.querySelectorAll(".ic.running, .ic.waiting"))
    for (const anim of el.getAnimations?.() ?? []) {
      if (!(anim as CSSAnimation).animationName?.startsWith("live-")) continue;
      const delay = Number(anim.effect?.getTiming().delay ?? 0);
      // its active time, `now - startTime - delay`, becomes `now - LIVE_ORIGIN`: the clock's own
      const start = LIVE_ORIGIN - delay;
      // one already on the clock is left alone: a write re-times a running animation
      if (
        anim.startTime === null ||
        Math.abs(Number(anim.startTime) - start) >= 1
      )
        anim.startTime = start;
    }
}

export const reducedMotion = () =>
  typeof matchMedia === "function" &&
  matchMedia("(prefers-reduced-motion: reduce)").matches;

/** Sets `data-fx-<name>`, restarting its animation when it is already running. */
export function mark(el: Element, name: string) {
  const attr = `data-fx-${name}`;
  if (el.hasAttribute(attr)) {
    el.removeAttribute(attr);
    // a style read between the two writes is what makes the browser start the animation again
    void (el as HTMLElement).offsetWidth;
  }
  el.setAttribute(attr, "");
}

/**
 * Marks `node` as leaving: patching leaves it alone, and it goes when its exit ends. It can't be
 * reached meanwhile, none of its controls answer to their key, and it gives up its ids to whatever
 * takes its place during the exit. Where no exit animation runs (reduced to nothing, or no animation
 * support) it goes at once.
 */
function leave(node: Element) {
  node.setAttribute("data-fx-leave", "");
  node.setAttribute("inert", "");
  node.setAttribute("aria-hidden", "true");
  for (const keyed of node.querySelectorAll("[data-key]"))
    keyed.removeAttribute("data-key");
  node.removeAttribute("id");
  for (const named of node.querySelectorAll("[id]"))
    named.removeAttribute("id");
  if (!(node.getAnimations?.().length ?? 0)) {
    node.remove();
    return;
  }
  setTimeout(() => node.remove(), LEAVE_MS);
}

/** An `animationend`: a leaving node goes; `fx-<mark>` or a variant `fx-<mark>--<kind>` takes its mark off. */
export function endFx(event: AnimationEvent, target = event.target) {
  if (!(target instanceof Element)) return;
  if (target.hasAttribute("data-fx-leave")) target.remove();
  else if (event.animationName.startsWith("fx-"))
    target.removeAttribute(`data-${event.animationName.split("--")[0]}`);
}

/** A copy of `node` laid over where it stood, fading out, so the page can move on underneath it. */
function ghost(node: Element, into: Element, extra?: (g: HTMLElement) => void) {
  const box = node.getBoundingClientRect();
  if (box.width === 0 && box.height === 0) return;
  const g = node.cloneNode(true) as HTMLElement;
  for (const attr of ["data-env", "data-key", "data-name", "id"])
    g.removeAttribute(attr);
  g.classList.add("fx-ghost");
  g.setAttribute("aria-hidden", "true");
  g.style.left = `${box.left}px`;
  g.style.top = `${box.top}px`;
  g.style.width = `${box.width}px`;
  extra?.(g);
  into.append(g);
  leave(g);
}

const ROW = "[data-env]";
const GROUP = '[data-key="blocked"], [data-key="running"]';

export function motionHooks(
  cause: Cause,
  o: {
    /** Whether Saved and Undo reveal: after a pointer drop, not a keyboard one. */
    reveal: boolean;
    /** Where exit copies go: outside what the patch owns. */
    ghosts: Element;
  },
): Hooks {
  const marked = new Map<Element, Set<string>>();
  // once per element and name in one update, however many of its parts changed
  const once = (el: Element | null, name: string) => {
    if (!el) return;
    const names = marked.get(el) ?? new Set<string>();
    if (names.has(name)) return;
    names.add(name);
    marked.set(el, names);
    mark(el, name);
  };
  const quiet = cause === "silent";
  return {
    changed(el, before) {
      if (quiet) return;
      // a chip's count that moved under it flashes the chip, not its row
      const chip = el.closest(".cnt");
      if (chip) {
        if (cause === "data") once(chip, "flash");
        return;
      }
      const live = el.closest(".live");
      if (live) return once(live, "fade");
      if (el.matches(".pill b")) {
        if (before === null) return;
        const rose = Number(el.textContent) > Number(before);
        el.removeAttribute(`data-fx-count-${rose ? "down" : "up"}`);
        once(el, rose ? "count-up" : "count-down");
        ghost(el, o.ghosts, (g) => {
          const style = getComputedStyle(el);
          g.style.font = style.font;
          g.style.color = style.color;
          g.textContent = before;
          g.setAttribute("data-fx-count-out", rose ? "up" : "down");
        });
        return;
      }
      if (el.matches(".lb") && el.closest(".act")) {
        once(el, "fade");
        once(el.parentElement?.querySelector("svg") ?? null, "icon");
        return;
      }
      if (el.matches(".pc") || el.matches(".an")) {
        // a row's own account line fades on a change; a change from elsewhere flashes the row too
        if (cause !== "data") return once(el, "fade");
        if (el.matches(".pc")) return once(el, "fade");
      }
      if (el.matches(".lt") && (cause === "tick" || cause === "data"))
        return once(el, "tick");
      const status = el.closest(".srow .stt");
      if (status && (cause === "data" || cause === "tick")) {
        once(status, "fade");
        once(status.closest(".srow"), "flash");
        return;
      }
      // what the clock moves (how long, where the lane's bars and hours sit) is no change to the row
      if (cause === "data" && !el.closest(".for, .lane")) {
        const row = el.closest(ROW);
        if (!row) return;
        once(row, "flash");
        if (before !== null && el !== row) once(el, "fade");
      }
    },
    inserted(node, parent) {
      if (quiet || !(node instanceof Element)) return;
      // a new run's bar in a lane is a change to its row; an hour's tick arriving is the clock's
      if (cause === "data" && node.matches(".b") && parent instanceof Element) {
        once(parent.closest(ROW), "flash");
        return;
      }
      if (node.matches(".lostwrap, .pnw")) mark(node, "enter");
      else if (cause === "data" && node.matches(".cnt")) mark(node, "flash");
      // what an answer brings into a panel (its first items, an item, a title or a state where a skeleton was) fades in
      else if (
        cause === "data" &&
        node.matches(".bl, .bi, .pr, .bps") &&
        parent instanceof Element &&
        parent.closest(".pn")
      )
        mark(node, "fade");
      else if (node.matches(".cfw")) {
        if (o.reveal) mark(node, "enter");
      } else if (cause === "data" && node.matches(`${ROW}, ${GROUP}`))
        mark(node, "enter");
    },
    removing(node) {
      if (!(node instanceof Element)) return false;
      if (node.matches(".lostwrap, .cfw, .ctlw, .pnw")) {
        if (quiet) return false;
        leave(node);
        return true;
      }
      if (cause === "data" && node.matches(`${ROW}, ${GROUP}`))
        ghost(node, o.ghosts);
      return false;
    },
  };
}

/** Where each keyed row stands now, to slide it from there after an update moves it. */
export function measure(scope: Element) {
  const at = new Map<string, number>();
  for (const row of scope.querySelectorAll<HTMLElement>(ROW))
    at.set(row.dataset.env ?? "", row.getBoundingClientRect().top);
  return at;
}

/** Slides each row that an update moved from where `before` saw it to its new slot. */
export function flip(scope: Element, before: Map<string, number>) {
  if (reducedMotion()) return;
  for (const row of scope.querySelectorAll<HTMLElement>(ROW)) {
    const top = before.get(row.dataset.env ?? "");
    if (top === undefined || typeof row.animate !== "function") continue;
    const dy = top - row.getBoundingClientRect().top;
    if (Math.abs(dy) < 0.5) continue;
    row.animate([{ transform: `translateY(${dy}px)` }, { transform: "none" }], {
      duration: 240,
      easing: "cubic-bezier(0.77, 0, 0.175, 1)",
    });
  }
}

/** A dropped row travels from where it was let go to its slot, then its highlight fades. */
export function settle(row: HTMLElement, from: DOMRect) {
  mark(row, "settle");
  if (reducedMotion() || typeof row.animate !== "function") return;
  const box = row.getBoundingClientRect();
  const dx = from.left - box.left;
  const dy = from.top - box.top;
  if (Math.abs(dx) < 0.5 && Math.abs(dy) < 0.5) return;
  // the spring's CSS fallback: ease-out over 260ms
  row.animate(
    [{ transform: `translate(${dx}px, ${dy}px)` }, { transform: "none" }],
    { duration: 260, easing: "cubic-bezier(0.23, 1, 0.32, 1)" },
  );
}
