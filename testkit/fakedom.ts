// Test-kit only: just enough of a DOM to render the browser modules in Node. It records what was built; it has no layout,
// no styles and no markup parser, so it cannot show how anything looks. Real appearance is checked in a real browser.

export class FakeText {
  nodeValue: string;
  constructor(value: string) { this.nodeValue = value; }
  get textContent(): string { return this.nodeValue; }
}

export type FakeChild = FakeElement | FakeText;
type Listener = (event: { currentTarget: FakeElement; key?: string; preventDefault(): void }) => void;

export class FakeElement {
  readonly tagName: string;
  className = "";
  id = "";
  title = "";
  hidden = false;
  disabled = false;
  open = false;
  value = "";
  children: FakeChild[] = [];
  attributes = new Map<string, string>();
  #listeners = new Map<string, Listener[]>();

  constructor(tagName: string) { this.tagName = tagName.toLowerCase(); }
  append(...nodes: FakeChild[]): void { this.children.push(...nodes); }
  replaceChildren(...nodes: FakeChild[]): void { this.children = [...nodes]; }
  setAttribute(name: string, value: string): void { this.attributes.set(name, String(value)); }
  getAttribute(name: string): string | null { return this.attributes.get(name) ?? null; }
  addEventListener(type: string, listener: Listener): void { this.#listeners.set(type, [...(this.#listeners.get(type) ?? []), listener]); }
  dispatch(type: string, key?: string): void {
    for (const l of this.#listeners.get(type) ?? []) l({ currentTarget: this, key, preventDefault: () => {} });
  }
  /** As a browser does: a disabled control ignores clicks. */
  click(): void { if (!this.disabled) this.dispatch("click"); }
  get textContent(): string { return this.children.map((c) => c.textContent).join(""); }
  set textContent(value: string) { this.children = value === "" ? [] : [new FakeText(value)]; }
}

export function installFakeDom(): void {
  Object.assign(globalThis, { document: { createElement: (tag: string) => new FakeElement(tag), createTextNode: (text: string) => new FakeText(text) } });
}

export function findAll(roots: unknown, match: (e: FakeElement) => boolean): FakeElement[] {
  const out: FakeElement[] = [];
  const visit = (n: unknown): void => {
    if (n instanceof FakeElement) {
      if (match(n)) out.push(n);
      n.children.forEach(visit);
    } else if (Array.isArray(n)) n.forEach(visit);
  };
  visit(roots);
  return out;
}
export const byTag = (roots: unknown, tag: string): FakeElement[] => findAll(roots, (e) => e.tagName === tag);
export const byClass = (roots: unknown, name: string): FakeElement[] => findAll(roots, (e) => e.className.split(" ").includes(name));
export const textOf = (nodes: unknown): string => (Array.isArray(nodes) ? nodes.map(textOf).join(" ") : nodes instanceof FakeElement || nodes instanceof FakeText ? nodes.textContent : "");
