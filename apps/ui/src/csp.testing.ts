import { vi } from "vitest";

/**
 * Records every write to an element's `style` attribute until `stop`, which a page under
 * `style-src 'self'` refuses. happy-dom carries its own CSSOM writes (`el.style.left = …`) through
 * `setAttribute("style", …)`, which a browser does not, so those are left out.
 */
export function watchStyleAttribute() {
  const writes: string[] = [];
  const record = (name: string, value?: string) => {
    if (name.toLowerCase() !== "style") return;
    if (new Error().stack?.includes("CSSStyleDeclaration")) return;
    writes.push(value ?? "(removed)");
  };
  const set = Element.prototype.setAttribute;
  const remove = Element.prototype.removeAttribute;
  const spySet = vi
    .spyOn(Element.prototype, "setAttribute")
    .mockImplementation(function (this: Element, name, value) {
      record(name, value);
      set.call(this, name, value);
    });
  const spyRemove = vi
    .spyOn(Element.prototype, "removeAttribute")
    .mockImplementation(function (this: Element, name) {
      record(name);
      remove.call(this, name);
    });
  return {
    writes,
    stop() {
      spySet.mockRestore();
      spyRemove.mockRestore();
    },
  };
}
