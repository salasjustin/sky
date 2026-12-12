/**
 * Brings a live tree in line with a freshly built one without replacing what is already there, so
 * focus, hover, a text selection, a running CSS animation and a held row survive an update. Children
 * pair up by key (`data-key`, `data-env`, `data-name`), else by place and tag.
 *
 * `data-fx-*` attributes belong to the page's animations, not the tree: a patch keeps them. A node
 * carrying `data-fx-leave` is on its way out; a patch neither matches, moves nor removes it.
 */

export type Hooks = {
  /** An element's attributes changed (`before` null), or its text child did (`before` the old text). */
  changed?: (el: Element, before: string | null) => void;
  /** A node the new tree brought, about to go into `parent`. */
  inserted?: (node: Node, parent: Node) => void;
  /** A node the new tree dropped; return true to take over its removal. */
  removing?: (node: Node) => boolean;
};

const FX = "data-fx-";
const leaving = (node: Node) =>
  node instanceof Element && node.hasAttribute(`${FX}leave`);

const handlers = new WeakMap<EventTarget, Map<string, EventListener>>();

// one listener per element and type, which calls whatever the latest tree gave that element
function dispatch(event: Event) {
  const target = event.currentTarget;
  if (target) handlers.get(target)?.get(event.type)?.call(target, event);
}

/** Listens on `el` in a way `patch` can later point at another function. */
export function listen(el: Element, type: string, fn: EventListener) {
  let map = handlers.get(el);
  if (!map) {
    map = new Map();
    handlers.set(el, map);
  }
  map.set(type, fn);
  el.addEventListener(type, dispatch);
}

const keyOf = (node: Node) =>
  node instanceof Element
    ? (node.getAttribute("data-key") ??
      node.getAttribute("data-env") ??
      node.getAttribute("data-name"))
    : null;

const same = (a: Node, b: Node) =>
  a.nodeType === b.nodeType &&
  (!(a instanceof Element) ||
    (b instanceof Element &&
      a.tagName === b.tagName &&
      a.namespaceURI === b.namespaceURI));

type Movable = Node & { moveBefore?: (node: Node, ref: Node | null) => void };

/** Puts `node` before `ref`, keeping a node already in `parent` focused where the browser can. */
function place(parent: Movable, node: Node, ref: Node | null) {
  if (node.parentNode === parent && parent.moveBefore)
    parent.moveBefore(node, ref);
  else parent.insertBefore(node, ref);
}

type Styled = HTMLElement | SVGElement;
const styled = (el: Element): el is Styled =>
  el instanceof HTMLElement || el instanceof SVGElement;

/**
 * A running CSS animation's delay is read once, when the animation starts (the node went in, or its
 * class changed): a later render's delay would only move it off the beat it started on.
 */
function keepDelay(el: Element, next: Element) {
  if (!styled(el) || !styled(next)) return;
  const started = el.style.animationDelay;
  // the attribute, not className: an SVG element's className is an object
  const same = el.getAttribute("class") === next.getAttribute("class");
  if (started && next.style.animationDelay && same)
    next.style.animationDelay = started;
}

/**
 * Brings `el`'s inline style in line with `next`'s one property at a time, through the CSSOM: a page
 * under `style-src 'self'` refuses a written `style` attribute, which would leave the old values in
 * place. Returns whether anything changed.
 */
function style(el: Styled, next: Styled) {
  const from = el.style;
  const to = next.style;
  let changed = false;
  for (let i = from.length - 1; i >= 0; i--) {
    const name = from.item(i);
    if (to.getPropertyValue(name) === "") {
      from.removeProperty(name);
      changed = true;
    }
  }
  for (let i = 0; i < to.length; i++) {
    const name = to.item(i);
    const value = to.getPropertyValue(name);
    const priority = to.getPropertyPriority(name);
    if (
      from.getPropertyValue(name) !== value ||
      from.getPropertyPriority(name) !== priority
    ) {
      from.setProperty(name, value, priority);
      changed = true;
    }
  }
  return changed;
}

function attributes(el: Element, next: Element, hooks: Hooks) {
  keepDelay(el, next);
  let changed = styled(el) && styled(next) && style(el, next);
  for (const { name } of [...el.attributes])
    if (!next.hasAttribute(name) && !name.startsWith(FX) && name !== "style") {
      el.removeAttribute(name);
      changed = true;
    }
  for (const { name, value } of next.attributes)
    if (name !== "style" && el.getAttribute(name) !== value) {
      el.setAttribute(name, value);
      changed = true;
    }
  if (changed) hooks.changed?.(el, null);
  const fresh = handlers.get(next);
  if (fresh)
    for (const type of fresh.keys()) el.addEventListener(type, dispatch);
  handlers.set(el, fresh ?? new Map());
}

function children(parent: Node, next: Node, hooks: Hooks) {
  const old = [...parent.childNodes].filter((n) => !leaving(n));
  const keyed = new Map<string, Node>();
  for (const node of old) {
    const key = keyOf(node);
    if (key !== null) keyed.set(key, node);
  }
  const used = new Set<Node>();
  const nodes: Node[] = [];
  let cursor = 0;
  for (const want of [...next.childNodes]) {
    const key = keyOf(want);
    let match: Node | undefined;
    if (key !== null) {
      const found = keyed.get(key);
      if (found && !used.has(found) && same(found, want)) match = found;
    } else {
      while (cursor < old.length) {
        const candidate = old[cursor++] as Node;
        if (keyOf(candidate) !== null || used.has(candidate)) continue;
        if (same(candidate, want)) match = candidate;
        break;
      }
    }
    if (match) {
      used.add(match);
      patchNode(match, want, hooks);
    } else hooks.inserted?.(want, parent);
    nodes.push(match ?? want);
  }
  for (const node of old)
    if (!used.has(node) && !hooks.removing?.(node)) parent.removeChild(node);
  // the child holding focus stays put and the rest move around it: a moved node loses focus
  const focused = parent.ownerDocument?.activeElement;
  const anchor = focused
    ? nodes.findIndex((n) => n.parentNode === parent && n.contains(focused))
    : -1;
  for (let i = anchor - 1; i >= 0; i--) {
    const node = nodes[i] as Node;
    const before = nodes[i + 1] as Node;
    let after = node.nextSibling;
    while (after && leaving(after)) after = after.nextSibling;
    if (after !== before) place(parent, node, before);
  }
  let prev: Node | null = anchor >= 0 ? (nodes[anchor] as Node) : null;
  for (let i = anchor + 1; i < nodes.length; i++) {
    const node = nodes[i] as Node;
    let at = prev ? prev.nextSibling : parent.firstChild;
    while (at && leaving(at)) at = at.nextSibling;
    if (node !== at) place(parent, node, at);
    prev = node;
  }
}

function patchNode(node: Node, next: Node, hooks: Hooks) {
  if (node instanceof Element && next instanceof Element) {
    attributes(node, next, hooks);
    children(node, next, hooks);
  } else if (node.nodeValue !== next.nodeValue) {
    const before = node.nodeValue;
    node.nodeValue = next.nodeValue;
    if (node.parentElement) hooks.changed?.(node.parentElement, before);
  }
}

/** Makes `target`'s attributes and children match `next`'s; `next` is consumed. */
export function patch(target: Element, next: Element, hooks: Hooks = {}) {
  patchNode(target, next, hooks);
}
