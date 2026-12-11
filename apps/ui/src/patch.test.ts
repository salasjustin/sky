// @vitest-environment happy-dom
import { beforeEach, expect, test } from "vitest";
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
