import { reducedMotion } from "./motion.js";

/** How a drop was made: a pointer drop says where the lifted row stood as it was let go. */
export type Drop = { via: "pointer"; from: DOMRect } | { via: "keyboard" };

/** Moves rows of the credential list by pointer (from the handle only) or by keyboard (on the handle). */
export type DragHost = {
  /** The list element; its `.srow` children each carry `data-name`, `data-label` and a `.grip` handle. */
  list: HTMLElement;
  /** The order of names after a drop that changed it, the name that moved, and how. */
  onDrop: (order: string[], moved: string, how: Drop) => void;
  /** Text for the live region. */
  announce: (text: string) => void;
  /** True while a row is held, so the page doesn't rebuild the list under it. */
  onActive: (active: boolean) => void;
};

/** A pointer must move this far from where it went down before the row lifts. */
export const DRAG_THRESHOLD = 4;
/** A finger held still on the handle this long lifts the row. */
export const HOLD_MS = 150;
/** Within this many pixels of the window's top or bottom edge, the page scrolls. */
const EDGE = 80;
const SCROLL_STEP = 14;

const rowsOf = (list: HTMLElement) =>
  [...list.children].filter((el): el is HTMLElement =>
    el.classList.contains("srow"),
  );

const nameOf = (row: HTMLElement) => row.dataset.name ?? "";
/** What a person hears a row called: its label, else its name. */
const labelOf = (row: HTMLElement) => row.dataset.label ?? nameOf(row);

/**
 * Lets `change` move rows, then slides each row that moved from where it stood to its new slot.
 * Under reduced motion the rows jump.
 */
function glide(rows: HTMLElement[], change: () => void) {
  if (reducedMotion()) return change();
  const before = new Map(rows.map((r) => [r, r.getBoundingClientRect().top]));
  change();
  for (const [row, top] of before) {
    const dy = top - row.getBoundingClientRect().top;
    if (Math.abs(dy) < 0.5 || typeof row.animate !== "function") continue;
    row.animate([{ transform: `translateY(${dy}px)` }, { transform: "none" }], {
      duration: 200,
      easing: "cubic-bezier(0.77, 0, 0.175, 1)",
    });
  }
}

/** The index a held row's centre falls at among the rows that stay put, by their midpoints. */
export function targetIndex(centre: number, mids: number[]) {
  let index = 0;
  for (const mid of mids) if (mid < centre) index++;
  return index;
}

type Pointer = {
  row: HTMLElement;
  grip: HTMLElement;
  pointerId: number;
  startY: number;
  offsetY: number;
  lastY: number;
  started: boolean;
  placeholder?: HTMLElement;
  switchEl?: HTMLElement | null;
  home?: HTMLElement | null;
  before?: string[];
  frame?: number;
  hold?: ReturnType<typeof setTimeout>;
};

type Held = {
  row: HTMLElement;
  switchEl: HTMLElement | null;
  home: HTMLElement | null;
  before: string[];
  nextSibling: Element | null;
};

export function attachDrag(host: DragHost) {
  const { list } = host;
  let pointer: Pointer | undefined;
  let held: Held | undefined;
  let active = false;
  const setActive = (next: boolean) => {
    if (active === next) return;
    active = next;
    host.onActive(next);
  };

  /** The switch belongs to the top position: it moves to whichever slot is first. */
  function pin(switchEl: HTMLElement | null | undefined) {
    if (!switchEl) return;
    const first = [...list.children].find(
      (el) =>
        (el.classList.contains("srow") || el.classList.contains("ph")) &&
        !el.classList.contains("lift"),
    );
    first?.querySelector(".swc")?.append(switchEl);
  }

  // pointer ------------------------------------------------------------------

  function lift(p: Pointer) {
    const rect = p.row.getBoundingClientRect();
    p.started = true;
    p.before = rowsOf(list).map(nameOf);
    p.offsetY = p.startY - rect.top;
    const placeholder = document.createElement("li");
    placeholder.className = "ph sgrid srow-ph";
    // as tall as the row it holds the place of, open or closed
    placeholder.style.minHeight = `${rect.height}px`;
    const slot = document.createElement("div");
    slot.className = "swc";
    placeholder.append(slot);
    p.row.before(placeholder);
    p.placeholder = placeholder;
    p.switchEl = list.querySelector<HTMLElement>(".ex");
    p.home = p.switchEl?.parentElement ?? null;
    p.row.classList.add("lift");
    // the lifted card spans the header's name, summary and status, so the switch left in the slot stays in view
    const head = p.row.querySelector<HTMLElement>(":scope > .shd > .acc");
    const headBox = head?.getBoundingClientRect();
    const right = headBox && headBox.width > 0 ? headBox.right : rect.right;
    p.row.style.left = `${rect.left - 12}px`;
    p.row.style.width = `${right - rect.left + 24}px`;
    p.row.style.top = `${rect.top}px`;
    list.classList.add("dragging");
    pin(p.switchEl);
    setActive(true);
  }

  function place(p: Pointer) {
    if (!p.placeholder) return;
    const top = p.lastY - p.offsetY;
    p.row.style.top = `${top}px`;
    const height = p.row.getBoundingClientRect().height;
    const others = rowsOf(list).filter((r) => r !== p.row);
    const mids = others.map((r) => {
      const rect = r.getBoundingClientRect();
      return rect.top + rect.height / 2;
    });
    const index = targetIndex(top + height / 2, mids);
    const next = others[index];
    const placeholder = p.placeholder;
    // the other rows slide to open the gap where the held row would land
    if (next) {
      if (placeholder.nextElementSibling !== next)
        glide(others, () => next.before(placeholder));
    } else if (others.length > 0) {
      const last = others[others.length - 1] as HTMLElement;
      if (last.nextElementSibling !== placeholder)
        glide(others, () => last.after(placeholder));
    }
    pin(p.switchEl);
  }

  /** The names in the order the list shows, the held row standing where its placeholder is. */
  function namesNow(p: Pointer) {
    const names: string[] = [];
    for (const el of list.children) {
      if (el === p.placeholder) names.push(nameOf(p.row));
      else if (el === p.row) continue;
      else if (el.classList.contains("srow"))
        names.push(nameOf(el as HTMLElement));
    }
    return names;
  }

  function release(p: Pointer) {
    clearTimeout(p.hold);
    cancelAnimationFrame(p.frame ?? 0);
    p.placeholder?.remove();
    p.row.classList.remove("lift");
    p.row.style.left = "";
    p.row.style.width = "";
    p.row.style.top = "";
    list.classList.remove("dragging");
    document.removeEventListener("pointermove", onMove);
    document.removeEventListener("pointerup", onUp);
    document.removeEventListener("pointercancel", onCancel);
    document.removeEventListener("keydown", onEscape);
    try {
      p.grip.releasePointerCapture?.(p.pointerId);
    } catch {
      // the pointer is already gone
    }
  }

  function putBack(p: Pointer) {
    if (p.switchEl) p.home?.append(p.switchEl);
    release(p);
    pointer = undefined;
    setActive(false);
  }

  function scrollLoop(p: Pointer) {
    const step = () => {
      if (pointer !== p || !p.started) return;
      let by = 0;
      if (p.lastY < EDGE) by = -SCROLL_STEP;
      else if (p.lastY > window.innerHeight - EDGE) by = SCROLL_STEP;
      if (by !== 0) {
        window.scrollBy(0, by);
        place(p);
      }
      p.frame = requestAnimationFrame(step);
    };
    p.frame = requestAnimationFrame(step);
  }

  function onMove(e: PointerEvent) {
    const p = pointer;
    if (!p || e.pointerId !== p.pointerId) return;
    p.lastY = e.clientY;
    if (!p.started) {
      if (Math.abs(e.clientY - p.startY) < DRAG_THRESHOLD) return;
      start(p);
    }
    place(p);
  }

  function start(p: Pointer) {
    clearTimeout(p.hold);
    lift(p);
    scrollLoop(p);
  }

  function onUp(e: PointerEvent) {
    const p = pointer;
    if (!p || e.pointerId !== p.pointerId) return;
    if (!p.started) {
      release(p);
      pointer = undefined;
      return;
    }
    const box = list.getBoundingClientRect();
    const inside =
      e.clientX >= box.left &&
      e.clientX <= box.right &&
      e.clientY >= box.top &&
      e.clientY <= box.bottom;
    const names = namesNow(p);
    const changed = names.some((n, i) => n !== p.before?.[i]);
    // a drop outside the list, or one that changes nothing, puts the row back
    if (!inside || !changed) return putBack(p);
    const from = p.row.getBoundingClientRect();
    release(p);
    pointer = undefined;
    setActive(false);
    host.onDrop(names, nameOf(p.row), { via: "pointer", from });
  }

  function onCancel(e: PointerEvent) {
    const p = pointer;
    if (p && e.pointerId === p.pointerId && p.started) putBack(p);
    else if (p) {
      release(p);
      pointer = undefined;
    }
  }

  function onEscape(e: KeyboardEvent) {
    if (e.key === "Escape" && pointer?.started) {
      e.preventDefault();
      putBack(pointer);
    }
  }

  function onDown(e: PointerEvent) {
    if (e.button !== 0 || pointer || held) return;
    const grip = (e.target as Element | null)?.closest<HTMLElement>(".grip");
    const row = grip?.closest<HTMLElement>(".srow");
    if (!grip || !row || row.parentElement !== list) return;
    const p: Pointer = {
      row,
      grip,
      pointerId: e.pointerId,
      startY: e.clientY,
      lastY: e.clientY,
      offsetY: 0,
      started: false,
    };
    pointer = p;
    if (e.pointerType === "touch")
      p.hold = setTimeout(() => {
        if (pointer !== p || p.started) return;
        start(p);
        place(p);
      }, HOLD_MS);
    try {
      grip.setPointerCapture?.(e.pointerId);
    } catch {
      // capture is a nicety: the document listeners carry the drag without it
    }
    document.addEventListener("pointermove", onMove);
    document.addEventListener("pointerup", onUp);
    document.addEventListener("pointercancel", onCancel);
    document.addEventListener("keydown", onEscape);
  }

  // keyboard ------------------------------------------------------------------

  const position = (row: HTMLElement) => rowsOf(list).indexOf(row) + 1;

  function endHold(restore: boolean) {
    const h = held;
    if (!h) return;
    held = undefined;
    h.row.classList.remove("held");
    h.row.querySelector(".grip")?.removeAttribute("aria-pressed");
    if (restore) {
      if (h.nextSibling) h.nextSibling.before(h.row);
      else list.append(h.row);
      if (h.switchEl) h.home?.append(h.switchEl);
    }
    setActive(false);
  }

  function onKey(e: KeyboardEvent) {
    const grip = (e.target as Element | null)?.closest<HTMLElement>(".grip");
    const row = grip?.closest<HTMLElement>(".srow");
    if (!grip || !row || row.parentElement !== list || pointer) return;
    const name = labelOf(row);
    const total = rowsOf(list).length;
    if (!held) {
      if (e.key !== " " && e.key !== "Enter") return;
      e.preventDefault();
      const switchEl = list.querySelector<HTMLElement>(".ex");
      held = {
        row,
        home: switchEl?.parentElement ?? null,
        switchEl,
        before: rowsOf(list).map(nameOf),
        nextSibling: row.nextElementSibling,
      };
      row.classList.add("held");
      grip.setAttribute("aria-pressed", "true");
      setActive(true);
      host.announce(
        `Lifted ${name}, position ${position(row)} of ${total}. Use the arrow keys to move it, Space to drop it, Escape to cancel.`,
      );
      return;
    }
    if (held.row !== row) return;
    if (e.key === "ArrowUp" || e.key === "ArrowDown") {
      e.preventDefault();
      const sibling =
        e.key === "ArrowUp"
          ? row.previousElementSibling
          : row.nextElementSibling;
      if (!sibling?.classList.contains("srow")) return;
      // move the neighbour past the row: re-inserting the focused row would drop its focus
      if (e.key === "ArrowUp") row.after(sibling);
      else row.before(sibling);
      pin(held.switchEl);
      grip.focus();
      host.announce(`${name} moved to position ${position(row)} of ${total}`);
    } else if (e.key === " " || e.key === "Enter") {
      e.preventDefault();
      const after = rowsOf(list).map(nameOf);
      const changed = after.some((n, i) => n !== held?.before[i]);
      endHold(!changed);
      host.announce(
        changed
          ? `Dropped ${name} at position ${position(row)} of ${total}`
          : `Dropped ${name} where it was, position ${position(row)} of ${total}`,
      );
      if (changed) host.onDrop(after, nameOf(row), { via: "keyboard" });
    } else if (e.key === "Escape") {
      e.preventDefault();
      const h = held;
      endHold(true);
      host.announce(
        `Put ${name} back at position ${h.before.indexOf(nameOf(row)) + 1} of ${total}`,
      );
      grip.focus();
    }
  }

  function onFocusOut(e: FocusEvent) {
    const grip = (e.target as Element | null)?.closest<HTMLElement>(".grip");
    if (held && grip && held.row.contains(grip)) {
      // focus moving away drops the hold where it began
      const to = e.relatedTarget as Element | null;
      if (to && grip.contains(to)) return;
      endHold(true);
    }
  }

  list.addEventListener("pointerdown", onDown);
  list.addEventListener("keydown", onKey);
  list.addEventListener("focusout", onFocusOut);
  return () => {
    list.removeEventListener("pointerdown", onDown);
    list.removeEventListener("keydown", onKey);
    list.removeEventListener("focusout", onFocusOut);
    if (pointer?.started) putBack(pointer);
    else if (pointer) release(pointer);
    pointer = undefined;
    endHold(true);
  };
}
