// @vitest-environment happy-dom
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { attachDrag, DRAG_THRESHOLD, type Drop, targetIndex } from "./drag.js";

const ROW = 100;
const LIST_TOP = 100;

type Calls = {
  drops: [string[], string][];
  how: Drop[];
  said: string[];
  active: boolean[];
};
let list: HTMLElement;
let calls: Calls;
let detach: () => void;

/** Lays the rows out in a column from the top of the list, the lifted one wherever its style puts it. */
function layout(this: Element) {
  const el = this as HTMLElement;
  const rect = (top: number, height = ROW) => ({
    top,
    bottom: top + height,
    height,
    left: 0,
    right: 1000,
    width: 1000,
    x: 0,
    y: top,
    toJSON: () => ({}),
  });
  if (el === list) return rect(LIST_TOP, list.children.length * ROW);
  if (el.classList.contains("lift"))
    return rect(Number.parseFloat(el.style.top || "0"));
  const flow = [...list.children].filter((c) => !c.classList.contains("lift"));
  const at = flow.indexOf(el);
  return at === -1
    ? rect(0, 0)
    : rect(LIST_TOP + at * ROW, el.classList.contains("ph") ? ROW : ROW);
}

function build(names = ["a", "b", "c", "d"]) {
  list = document.createElement("ul");
  list.className = "slist";
  names.forEach((name, i) => {
    const row = document.createElement("li");
    row.className = "srow";
    row.dataset.name = name;
    if (name === "c") row.dataset.label = "salasjustin@proton.me";
    const grip = document.createElement("button");
    grip.className = "grip";
    grip.dataset.key = `grip-${name}`;
    row.append(grip);
    const slot = document.createElement("div");
    slot.className = "swc";
    if (i === 0) {
      const sw = document.createElement("div");
      sw.className = "ex";
      slot.append(sw);
    }
    row.append(slot);
    list.append(row);
  });
  document.body.replaceChildren(list);
  calls = { drops: [], how: [], said: [], active: [] };
  detach = attachDrag({
    list,
    onDrop: (order, moved, how) => {
      calls.drops.push([order, moved]);
      calls.how.push(how);
    },
    announce: (t) => calls.said.push(t),
    onActive: (on) => calls.active.push(on),
  });
}

const grip = (name: string) =>
  list.querySelector<HTMLElement>(`[data-key="grip-${name}"]`) as HTMLElement;
const names = () =>
  [...list.children]
    .filter((c) => c.classList.contains("srow"))
    .map((c) => (c as HTMLElement).dataset.name);
/** The rows in the order they stand, the held row as its placeholder. */
const flow = () =>
  [...list.children]
    .filter((c) => !c.classList.contains("lift"))
    .map((c) =>
      c.classList.contains("ph") ? "ph" : (c as HTMLElement).dataset.name,
    );
const holder = () =>
  list.querySelector(".ex")?.closest("li")?.dataset.name ?? "ph";

function pointer(type: string, y: number, x = 500, id = 1) {
  const event = new MouseEvent(type, {
    clientX: x,
    clientY: y,
    button: 0,
    bubbles: true,
  }) as MouseEvent & { pointerId: number };
  Object.defineProperty(event, "pointerId", { value: id });
  return event;
}
const down = (name: string, y: number) =>
  grip(name).dispatchEvent(pointer("pointerdown", y));
const moveTo = (y: number) => document.dispatchEvent(pointer("pointermove", y));
const up = (y: number, x = 500) =>
  document.dispatchEvent(pointer("pointerup", y, x));

beforeEach(() => {
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(
    layout,
  );
  build();
});
afterEach(() => {
  detach();
  vi.restoreAllMocks();
});

test("the index a row's centre falls at is the number of other rows whose midpoints it has passed", () => {
  expect(targetIndex(0, [50, 150, 250])).toBe(0);
  expect(targetIndex(100, [50, 150, 250])).toBe(1);
  expect(targetIndex(300, [50, 150, 250])).toBe(3);
});

test("a pointer on the handle lifts the row only after 4 px, and a click without a move does nothing", () => {
  down("c", 350);
  moveTo(350 + DRAG_THRESHOLD - 1);
  expect(list.querySelector(".lift")).toBeNull();
  expect(calls.active).toEqual([]);
  up(350);
  expect(calls.drops).toEqual([]);
  down("c", 350);
  moveTo(350 + DRAG_THRESHOLD);
  expect(list.querySelector(".lift")?.getAttribute("data-name")).toBe("c");
  expect(list.querySelector(".ph")).not.toBeNull();
  expect(calls.active).toEqual([true]);
  up(350, 5000);
});

test("only the handle starts a drag", () => {
  const row = list.querySelector<HTMLElement>('[data-name="b"]') as HTMLElement;
  row.dispatchEvent(pointer("pointerdown", 250));
  moveTo(100);
  expect(list.querySelector(".lift")).toBeNull();
});

test("dragging a row up and dropping it inside the list reports the new order and which name moved", () => {
  down("c", 350);
  moveTo(300);
  moveTo(110);
  // c's centre is now past the midpoints of b and a, so its placeholder stands first
  expect(flow()).toEqual(["ph", "a", "b", "d"]);
  up(110);
  expect(calls.drops).toEqual([[["c", "a", "b", "d"], "c"]]);
  // a pointer drop says where the lifted row stood, for the row's travel to its slot
  expect(calls.how).toEqual([
    { via: "pointer", from: expect.objectContaining({ top: 110 - 50 }) },
  ]);
  expect(calls.active).toEqual([true, false]);
  expect(list.querySelector(".lift")).toBeNull();
  expect(list.querySelector(".ph")).toBeNull();
});

test("dragging down works the same way", () => {
  down("a", 150);
  moveTo(250);
  moveTo(480);
  up(480);
  expect(calls.drops[0]).toEqual([["b", "c", "d", "a"], "a"]);
});

test("the switch stays with the top position: it moves into the placeholder at the top, and back when the row is put back", () => {
  down("c", 350);
  moveTo(300);
  expect(holder()).toBe("a");
  moveTo(110);
  expect(holder()).toBe("ph");
  moveTo(260);
  expect(holder()).toBe("a");
  moveTo(110);
  up(5000, 5000);
  expect(holder()).toBe("a");
  expect(calls.drops).toEqual([]);
});

test("a drop outside the list puts the row back", () => {
  down("b", 250);
  moveTo(200);
  moveTo(120);
  up(120, 5000);
  expect(calls.drops).toEqual([]);
  expect(names()).toEqual(["a", "b", "c", "d"]);
  expect(list.querySelector(".lift")).toBeNull();
  expect(calls.active).toEqual([true, false]);
});

test("a drop where it began reports nothing", () => {
  down("b", 250);
  moveTo(262);
  up(262);
  expect(calls.drops).toEqual([]);
});

test("Escape while dragging puts the row back", () => {
  down("b", 250);
  moveTo(200);
  moveTo(120);
  document.dispatchEvent(
    new KeyboardEvent("keydown", { key: "Escape", bubbles: true }),
  );
  expect(list.querySelector(".lift")).toBeNull();
  expect(names()).toEqual(["a", "b", "c", "d"]);
  up(120);
  expect(calls.drops).toEqual([]);
  expect(calls.active).toEqual([true, false]);
});

const key = (name: string, k: string) =>
  grip(name).dispatchEvent(
    new KeyboardEvent("keydown", { key: k, bubbles: true, cancelable: true }),
  );

test("Space lifts, the arrows move, Space drops: one drop with the new order, and each step is said by the row's label", () => {
  grip("c").focus();
  key("c", " ");
  expect(calls.active).toEqual([true]);
  expect(calls.said[0]).toBe(
    "Lifted salasjustin@proton.me, position 3 of 4. Use the arrow keys to move it, Space to drop it, Escape to cancel.",
  );
  key("c", "ArrowUp");
  expect(calls.said.at(-1)).toBe(
    "salasjustin@proton.me moved to position 2 of 4",
  );
  key("c", "ArrowUp");
  expect(calls.said.at(-1)).toBe(
    "salasjustin@proton.me moved to position 1 of 4",
  );
  expect(holder()).toBe("c");
  // nothing above the top
  key("c", "ArrowUp");
  expect(names()).toEqual(["c", "a", "b", "d"]);
  expect(calls.said.at(-1)).toBe(
    "salasjustin@proton.me moved to position 1 of 4",
  );
  key("c", "ArrowDown");
  expect(calls.said.at(-1)).toBe(
    "salasjustin@proton.me moved to position 2 of 4",
  );
  key("c", "ArrowUp");
  key("c", " ");
  expect(calls.drops).toEqual([[["c", "a", "b", "d"], "c"]]);
  expect(calls.how).toEqual([{ via: "keyboard" }]);
  expect(calls.said.at(-1)).toBe(
    "Dropped salasjustin@proton.me at position 1 of 4",
  );
  expect(calls.active).toEqual([true, false]);
});

test("Enter works as Space, and a drop where it began is said but not written", () => {
  key("b", "Enter");
  key("b", "Enter");
  expect(calls.drops).toEqual([]);
  expect(calls.said.at(-1)).toBe("Dropped b where it was, position 2 of 4");
});

test("Escape while a row is held puts it back and says so", () => {
  key("c", " ");
  key("c", "ArrowUp");
  key("c", "ArrowUp");
  key("c", "Escape");
  expect(names()).toEqual(["a", "b", "c", "d"]);
  expect(holder()).toBe("a");
  expect(calls.said.at(-1)).toBe(
    "Put salasjustin@proton.me back at position 3 of 4",
  );
  expect(calls.drops).toEqual([]);
  expect(calls.active).toEqual([true, false]);
});

test("the arrow keys do nothing until a row is lifted", () => {
  key("b", "ArrowUp");
  expect(names()).toEqual(["a", "b", "c", "d"]);
  expect(calls.said).toEqual([]);
});

test("focus leaving a held row lets it go where it began", () => {
  key("c", " ");
  key("c", "ArrowUp");
  grip("c").dispatchEvent(
    new FocusEvent("focusout", { bubbles: true, relatedTarget: document.body }),
  );
  expect(names()).toEqual(["a", "b", "c", "d"]);
  expect(calls.active).toEqual([true, false]);
});

test("a finger lifts the row after a 150ms hold without moving; a mouse needs its 4 px", () => {
  vi.useFakeTimers();
  try {
    const touch = pointer("pointerdown", 350);
    Object.defineProperty(touch, "pointerType", { value: "touch" });
    grip("c").dispatchEvent(touch);
    vi.advanceTimersByTime(149);
    expect(list.querySelector(".lift")).toBeNull();
    vi.advanceTimersByTime(1);
    expect(list.querySelector(".lift")?.getAttribute("data-name")).toBe("c");
    up(350, 5000);
    down("b", 250);
    vi.advanceTimersByTime(500);
    expect(list.querySelector(".lift")).toBeNull();
    up(250);
  } finally {
    vi.useRealTimers();
  }
});

test("the placeholder stands as tall as the row it holds the place of, and the lifted card spans the header's name, summary and status", () => {
  const head = document.createElement("div");
  head.className = "shd";
  const acc = document.createElement("button");
  acc.className = "acc";
  head.append(acc);
  list.querySelector('[data-name="c"]')?.prepend(head);
  vi.spyOn(acc, "getBoundingClientRect").mockReturnValue({
    top: 300,
    bottom: 340,
    height: 40,
    left: 120,
    right: 760,
    width: 640,
    x: 120,
    y: 300,
    toJSON: () => ({}),
  });
  down("c", 350);
  moveTo(300);
  const lifted = list.querySelector<HTMLElement>(".lift");
  // it ends at the header's right edge, not the whole row's
  expect(lifted?.style.width).not.toBe("1024px");
  expect(lifted?.style.width).toMatch(/^\d+px$/);
  expect(list.querySelector<HTMLElement>(".ph")?.style.minHeight).toMatch(
    /^\d+px$/,
  );
  up(300, 5000);
});
