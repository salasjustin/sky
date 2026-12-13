// @vitest-environment happy-dom
import { beforeEach, expect, test } from "vitest";
import { watchStyleAttribute } from "./csp.testing.js";
import { patch } from "./patch.js";
import { h } from "./view.js";

let root: HTMLElement;
beforeEach(() => {
  root = h("div");
  document.body.replaceChildren(root);
});

const list = (names: string[], label = "") =>
  h(
    "ul",
    {},
    ...names.map((n) =>
      h(
        "li",
        { "data-key": n },
        h("button", { type: "button", "data-key": `b-${n}` }, `${label}${n}`),
      ),
    ),
  );

test("a changed text is written into the Text node already there, and the element around it stays", () => {
  root.append(h("p", { class: "for" }, "42 min"));
  const p = root.firstElementChild;
  const textNode = p?.firstChild;
  patch(root, h("div", {}, h("p", { class: "for" }, "43 min")));
  expect(root.firstElementChild).toBe(p);
  expect(p?.firstChild).toBe(textNode);
  expect(p?.textContent).toBe("43 min");
});

test("attributes follow the new tree: changed, added and removed", () => {
  root.append(h("i", { class: "b run", title: "x" }));
  const i = root.firstElementChild as HTMLElement;
  const next = h("i", { class: "b wait", "aria-hidden": "true" });
  next.style.left = "12.50%";
  patch(root, h("div", {}, next));
  expect(root.firstElementChild).toBe(i);
  expect(i.className).toBe("b wait");
  expect(i.getAttribute("aria-hidden")).toBe("true");
  expect(i.hasAttribute("title")).toBe(false);
  expect(i.style.left).toBe("12.50%");
});

test("a style is brought in line property by property, never through the style attribute a strict CSP blocks", () => {
  const tick = (left: string, width?: string) => {
    const i = h("i", { class: "t" });
    i.style.left = left;
    if (width) i.style.width = width;
    return i;
  };
  root.append(tick("7.08%", "2.5%"));
  const i = root.firstElementChild as HTMLElement;
  const style = watchStyleAttribute();
  patch(root, h("div", {}, tick("7.45%")));
  style.stop();
  expect(style.writes).toEqual([]);
  expect(root.firstElementChild).toBe(i);
  expect(i.style.left).toBe("7.45%");
  expect(i.style.width).toBe("");
});

test("keyed children are matched by key, so a reorder moves the same nodes and a focused one keeps focus", () => {
  root.append(list(["a", "b", "c"]));
  const [a, b, c] = [...root.querySelectorAll("li")];
  const focused = b?.querySelector("button") as HTMLElement;
  focused.focus();
  patch(root, h("div", {}, list(["c", "b", "a"])));
  const after = [...root.querySelectorAll("li")];
  expect(after).toEqual([c, b, a]);
  expect(document.activeElement).toBe(focused);
});

test("a key that is gone is removed and a new key is added", () => {
  root.append(list(["a", "b"]));
  const a = root.querySelector('[data-key="a"]');
  patch(root, h("div", {}, list(["a", "d"])));
  expect(root.querySelector('[data-key="a"]')).toBe(a);
  expect(root.querySelector('[data-key="b"]')).toBeNull();
  expect(root.querySelector('[data-key="d"]')?.textContent).toBe("d");
});

test("a different tag in the same place is replaced", () => {
  root.append(h("p", {}, "x"));
  patch(root, h("div", {}, h("section", {}, "x")));
  expect(root.firstElementChild?.tagName).toBe("SECTION");
});

test("a patched element runs the listener the new tree gave it, not the old one", () => {
  const calls: string[] = [];
  root.append(h("button", { click: () => calls.push("old") }, "Go"));
  const button = root.firstElementChild as HTMLElement;
  patch(
    root,
    h("div", {}, h("button", { click: () => calls.push("new") }, "Go")),
  );
  button.click();
  expect(calls).toEqual(["new"]);
  // a listener the new tree doesn't give is gone
  patch(root, h("div", {}, h("button", {}, "Go")));
  button.click();
  expect(calls).toEqual(["new"]);
});

test("the hooks hear each changed element with its old text, each inserted node, and each removal", () => {
  root.append(list(["a", "b"]), h("p", { class: "n" }, "1"));
  const changed: [string, string | null][] = [];
  const inserted: string[] = [];
  const removed: string[] = [];
  patch(root, h("div", {}, list(["a", "c"]), h("p", { class: "n x" }, "2")), {
    changed: (el, before) => changed.push([el.className || el.tagName, before]),
    inserted: (node) =>
      inserted.push((node as Element).getAttribute("data-key") ?? ""),
    removing: (node) => {
      removed.push((node as Element).getAttribute("data-key") ?? "");
      return false;
    },
  });
  expect(inserted).toEqual(["c"]);
  expect(removed).toEqual(["b"]);
  // the class changed (no old text) and the text changed (old text "1")
  expect(changed).toEqual([
    ["n x", null],
    ["n x", "1"],
  ]);
});

test("a node the removing hook keeps stays where it is, out of matching, until it removes itself", () => {
  root.append(list(["a", "b"]));
  const b = root.querySelector('[data-key="b"]') as HTMLElement;
  patch(root, h("div", {}, list(["a"])), {
    removing: (node) => {
      (node as Element).setAttribute("data-fx-leave", "");
      return true;
    },
  });
  expect(b.isConnected).toBe(true);
  // a later patch leaves it alone, even one that brings the key back
  patch(root, h("div", {}, list(["a", "b"])));
  expect(b.isConnected).toBe(true);
  expect(root.querySelectorAll('[data-key="b"]')).toHaveLength(2);
});

test("an animation attribute the page set survives a patch", () => {
  root.append(h("p", { class: "for" }, "1"));
  const p = root.firstElementChild as HTMLElement;
  p.setAttribute("data-fx-flash", "");
  patch(root, h("div", {}, h("p", { class: "for" }, "2")));
  expect(p.hasAttribute("data-fx-flash")).toBe(true);
});

test("an element keeps the animation delay it started with while its class stays, and takes the new one when its class changes", () => {
  const glyph = (cls: string, delay: string, left: string) => {
    // an SVG glyph, as the live run glyphs are
    const el = document.createElementNS("http://www.w3.org/2000/svg", "svg");
    el.setAttribute("class", cls);
    el.style.animationDelay = delay;
    el.style.left = left;
    return h("div", {}, el);
  };
  root.append(glyph("ic running", "-400ms", "1%").firstChild as Node);
  const i = root.firstElementChild as SVGElement;
  // a later render computes a later delay: applying it would put a running animation off its beat
  patch(root, glyph("ic running", "-900ms", "2%"));
  expect(root.firstElementChild).toBe(i);
  expect(i.style.animationDelay).toBe("-400ms");
  expect(i.style.left).toBe("2%");
  // a new class starts a new animation, which the new delay times
  patch(root, glyph("ic waiting", "-1500ms", "2%"));
  expect(i.style.animationDelay).toBe("-1500ms");
});
