// @vitest-environment happy-dom
import { afterEach, expect, test } from "vitest";
import { watchStyleAttribute } from "./csp.testing.js";

const SVG = "http://www.w3.org/2000/svg";
const elements = () => [
  document.createElement("div"),
  document.createElementNS(SVG, "svg"),
];

let stop: (() => void) | undefined;
afterEach(() => stop?.());

function watch() {
  const spy = watchStyleAttribute();
  stop = spy.stop;
  return spy;
}

// the page's CSP tests read `writes` equal to [], which a spy that never fires also gives: these are its positive controls
test("the style spy records a direct setAttribute of style, on an HTML and an SVG element", () => {
  const spy = watch();
  for (const el of elements()) el.setAttribute("style", "color: red");
  expect(spy.writes).toEqual(["color: red", "color: red"]);
});

test("the style spy ignores writes through the element's style object, on an HTML and an SVG element", () => {
  const spy = watch();
  for (const el of elements()) {
    (el as HTMLElement).style.left = "1px";
    (el as HTMLElement).style.setProperty("top", "2px");
    (el as HTMLElement).style.removeProperty("left");
  }
  expect(spy.writes).toEqual([]);
});

test("the style spy records a style attribute removed, a style node set and a style toggled, and no other attribute", () => {
  const spy = watch();
  const el = document.createElement("div");
  el.removeAttribute("style");
  expect(spy.writes).toEqual(["(removed)"]);

  const node = document.createAttribute("style");
  node.value = "top: 1px";
  el.setAttributeNode(node);
  expect(spy.writes).toContain("top: 1px");

  const before = spy.writes.length;
  el.toggleAttribute("style");
  expect(spy.writes.length).toBeGreaterThan(before);

  const others = spy.writes.length;
  el.setAttribute("class", "a");
  el.setAttribute("data-style", "x");
  el.toggleAttribute("hidden");
  el.setAttributeNode(document.createAttribute("title"));
  expect(spy.writes).toHaveLength(others);
});

test("the style spy stops recording, and puts the element methods back, on stop", () => {
  const original = Element.prototype.setAttribute;
  const spy = watch();
  expect(Element.prototype.setAttribute).not.toBe(original);
  spy.stop();
  expect(Element.prototype.setAttribute).toBe(original);
  document.createElement("div").setAttribute("style", "color: red");
  expect(spy.writes).toEqual([]);
});
