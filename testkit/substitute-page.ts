// Test-kit only: the page of the substitute browser (substitute-browser.ts). A page is a JSON description of boxes that
// can move, be replaced or be covered, with just enough of a DOM around it to run the expressions NEXUS asks a page. It is
// not HTML, not a layout engine and not how any browser behaves.
import { createContext, runInContext } from "node:vm";

export type Box = [x: number, y: number, width: number, height: number];
export type Action =
  | ["set", id: string, text: string] | ["move", id: string, box: Box] | ["remove", id: string] | ["replace", id: string]
  | ["navigate", url: string] | ["load", page: Fixture] | ["log", text: string] | ["crash"] | ["flood", bytes: number];

export interface ElementFixture {
  id: string;
  tag?: string;
  text?: string;
  box: Box;
  type?: string;
  value?: string;
  disabled?: boolean;
  hidden?: boolean;
  editable?: boolean;
  onclick?: Action[];
  /** Run when the pointer arrives over the element: the first time only, unless `again` is set. */
  onhover?: Action[];
  /** Run after each character put into the element. */
  oninput?: Action[];
  /** Run when Enter is pressed while the element has the focus. */
  onenter?: Action[];
  /** Positions taken on successive animation frames; the last one stays. */
  slides?: Box[];
  /** Moves between `box` and this one at every animation frame, for ever. */
  restless?: Box;
  again?: boolean;
}
export interface Fixture {
  title?: string;
  elements?: ElementFixture[];
  console?: Array<[type: string, text: string]>;
  /** Addresses the page asks for when it has loaded. */
  requests?: string[];
  /** Actions run at the given animation frame. */
  frames?: Array<{ at: number; do: Action[] }>;
}

export interface PageHooks {
  navigate(url: string): void;
  log(text: string): void;
  crash(): void;
  flood(bytes: number): void;
}

interface Listener { type: string; run(event: PageEvent): void }
export interface PageEvent {
  type: string; target: Node_; isTrusted: boolean; defaultPrevented: boolean; stopped: boolean;
  composedPath(): unknown[];
  preventDefault(): void;
  stopPropagation(): void;
  stopImmediatePropagation(): void;
}

class Node_ {
  parentNode: Node_ | null = null;
  children: Node_[] = [];
  contains(other: Node_ | null): boolean {
    for (let n = other; n; n = n.parentNode) if (n === this) return true;
    return false;
  }
  get isConnected(): boolean { return this.parentNode !== null && this.parentNode.isConnected; }
  get textContent(): string { return this.children.map((c) => c.textContent).join(""); }
}

class Root extends Node_ { override get isConnected(): boolean { return true; } }

export class Element_ extends Node_ {
  id: string;
  tagName: string;
  text: string;
  value: string;
  type: string;
  disabled: boolean;
  readOnly = false;
  hidden: boolean;
  isContentEditable: boolean;
  box: Box;
  selected = false;
  hovered = false;
  fixture: ElementFixture;
  page: Page;

  constructor(fixture: ElementFixture, page: Page) {
    super();
    this.fixture = fixture;
    this.page = page;
    this.id = fixture.id;
    this.tagName = (fixture.tag ?? "div").toUpperCase();
    this.text = fixture.text ?? "";
    this.value = fixture.value ?? "";
    this.type = fixture.type ?? "text";
    this.disabled = fixture.disabled === true;
    this.hidden = fixture.hidden === true;
    this.isContentEditable = fixture.editable === true;
    this.box = [...fixture.box];
  }

  override get textContent(): string { return this.text; }
  override set textContent(text: string) { this.text = String(text); }
  getBoundingClientRect(): { left: number; top: number; width: number; height: number } {
    const [left, top, width, height] = this.box;
    return { left, top, width, height };
  }
  getClientRects(): Array<{ left: number; top: number; width: number; height: number }> {
    return this.hidden ? [] : [this.getBoundingClientRect()];
  }
  scrollIntoView(): void { /* everything is in view */ }
  focus(): void { if (!this.disabled) this.page.active = this; }
  select(): void { this.selected = true; }
}
class HTMLInputElement extends Element_ {}
class HTMLTextAreaElement extends Element_ {}

export class Page {
  title: string;
  active: Element_ | null = null;
  frame = 0;
  viewport = { width: 1280, height: 800 };
  #root = new Root();
  #html: Node_ = new Node_();
  #body: Node_ = new Node_();
  #listeners: Listener[] = [];
  #context: object;
  #fixture: Fixture;
  #hooks: PageHooks;
  #pressed: Element_ | Node_ | null = null;

  constructor(fixture: Fixture, hooks: PageHooks, viewport?: { width: number; height: number }) {
    this.#fixture = fixture;
    this.#hooks = hooks;
    this.title = fixture.title ?? "";
    if (viewport) this.viewport = viewport;
    this.#append(this.#root, this.#html);
    this.#append(this.#html, this.#body);
    for (const e of fixture.elements ?? []) this.#append(this.#body, this.#element(e));
    this.#context = createContext(this.#globals());
  }

  #element(fixture: ElementFixture): Element_ {
    const kind = fixture.tag === "input" ? HTMLInputElement : fixture.tag === "textarea" ? HTMLTextAreaElement : Element_;
    return new kind(fixture, this);
  }

  #append(parent: Node_, child: Node_): void {
    child.parentNode = parent;
    parent.children.push(child);
  }

  elements(): Element_[] { return this.#body.children as Element_[]; }

  byId(id: string): Element_ | null { return this.elements().find((e) => e.id === id) ?? null; }

  #query(selector: string): Node_ | null {
    if (selector === "body") return this.#body;
    if (/^#[\w-]+$/.test(selector)) return this.byId(selector.slice(1));
    if (/^[a-z]+$/.test(selector)) return this.elements().find((e) => e.tagName === selector.toUpperCase()) ?? null;
    throw new SyntaxError(`'${selector}' is not a valid selector`);
  }

  elementFromPoint(x: number, y: number): Node_ | null {
    if (x < 0 || y < 0 || x > this.viewport.width || y > this.viewport.height) return null;
    const hit = [...this.elements()].reverse().find((e) => {
      const [left, top, width, height] = e.box;
      return !e.hidden && x >= left && x <= left + width && y >= top && y <= top + height;
    });
    return hit ?? this.#body;
  }

  #globals(): Record<string, unknown> {
    const page = this;
    const document = {
      querySelector: (s: string) => page.#query(s),
      elementFromPoint: (x: number, y: number) => page.elementFromPoint(x, y),
      get activeElement() { return page.active ?? page.#body; },
      get title() { return page.title; },
      body: this.#body,
    };
    const window: Record<string, unknown> = {
      document,
      addEventListener: (type: string, run: (e: PageEvent) => void) => { page.#listeners.push({ type, run }); },
      removeEventListener: (type: string, run: (e: PageEvent) => void) => {
        page.#listeners = page.#listeners.filter((l) => l.type !== type || l.run !== run);
      },
      requestAnimationFrame: (done: (time: number) => void) => { setTimeout(() => { page.tick(); done(page.frame * 16); }, 2); return 1; },
      setTimeout, clearTimeout,
      getComputedStyle: (e: Element_) => ({ visibility: e.hidden ? "hidden" : "visible" }),
      getSelection: () => ({ selectAllChildren: (e: Element_) => { e.selected = true; } }),
      HTMLInputElement, HTMLTextAreaElement,
    };
    window.window = window;
    return window;
  }

  /** One animation frame: what is moving moves. */
  tick(): void {
    this.frame++;
    for (const e of this.elements()) {
      const { slides, restless, box } = e.fixture;
      if (slides) e.box = [...slides[Math.min(this.frame, slides.length) - 1]!];
      if (restless) e.box = [...(this.frame % 2 === 0 ? box : restless)];
    }
    for (const step of this.#fixture.frames ?? []) if (step.at === this.frame) this.run(step.do);
  }

  run(actions: Action[]): void {
    for (const action of actions) {
      const [what] = action;
      if (what === "set") { const e = this.byId(action[1]); if (e) e.text = action[2]; }
      else if (what === "move") { const e = this.byId(action[1]); if (e) e.box = [...action[2]]; }
      else if (what === "remove" || what === "replace") {
        const old = this.byId(action[1]);
        if (!old) continue;
        const at = this.#body.children.indexOf(old);
        old.parentNode = null;
        if (this.active === old) this.active = null;
        if (what === "remove") this.#body.children.splice(at, 1);
        else {
          const fresh = this.#element({ ...old.fixture, box: old.box, onhover: undefined });
          fresh.parentNode = this.#body;
          this.#body.children[at] = fresh;
        }
      } else if (what === "navigate") this.#hooks.navigate(action[1]);
      else if (what === "load") this.#hooks.navigate(`load:${JSON.stringify(action[1])}`);
      else if (what === "log") this.#hooks.log(action[1]);
      else if (what === "crash") this.#hooks.crash();
      else this.#hooks.flood(action[1]);
    }
  }

  async evaluate(expression: string): Promise<unknown> {
    return await (runInContext(expression, this.#context, { timeout: 2000 }) as unknown);
  }

  /** Listeners of the window first (capture), then what the element itself does unless one of them stopped the event. */
  #dispatch(type: string, target: Node_): PageEvent {
    const path: unknown[] = [];
    for (let n: Node_ | null = target; n; n = n.parentNode) path.push(n);
    const event: PageEvent = {
      type, target, isTrusted: true, defaultPrevented: false, stopped: false,
      composedPath: () => path,
      preventDefault() { this.defaultPrevented = true; },
      stopPropagation() { this.stopped = true; },
      stopImmediatePropagation() { this.stopped = true; },
    };
    for (const l of [...this.#listeners]) if (l.type === type) l.run(event);
    return event;
  }

  mouse(type: "mouseMoved" | "mousePressed" | "mouseReleased", x: number, y: number): void {
    const hit = this.elementFromPoint(x, y);
    if (!hit) return;
    const element = hit instanceof Element_ ? hit : null;
    if (type === "mouseMoved") {
      this.tick(); // time passes on the way there
      if (element?.fixture.onhover && (!element.hovered || element.fixture.again)) {
        element.hovered = true;
        this.run(element.fixture.onhover);
      }
      return;
    }
    if (element?.disabled) return; // as browsers do with a disabled control, roughly: nothing is heard
    if (type === "mousePressed") {
      this.#pressed = hit;
      this.#dispatch("pointerdown", hit);
      if (!this.#dispatch("mousedown", hit).defaultPrevented) element?.focus();
      return;
    }
    this.#dispatch("pointerup", hit);
    this.#dispatch("mouseup", hit);
    if (hit !== this.#pressed) return;
    const click = this.#dispatch("click", hit);
    if (!click.stopped && element?.fixture.onclick) this.run(element.fixture.onclick);
  }

  key(type: string, key: string, text: string | undefined): void {
    this.#dispatch(type === "keyUp" ? "keyup" : "keydown", this.active ?? this.#body);
    const e = this.active;
    if (type === "keyUp" || !e) return;
    if (key === "Delete") { if (e.selected) this.#put(e, ""); }
    else if (text === "\r") {
      if (e.tagName === "TEXTAREA") this.#put(e, (e.selected ? "" : e.value) + "\n");
      else if (e.fixture.onenter) this.run(e.fixture.onenter);
    } else if (text !== undefined) {
      this.#put(e, (e.selected ? "" : e.isContentEditable ? e.text : e.value) + text);
      if (e.fixture.oninput) this.run(e.fixture.oninput);
    }
  }

  #put(e: Element_, value: string): void {
    if (e.isContentEditable) e.text = value;
    else e.value = value;
    e.selected = false;
  }
}
