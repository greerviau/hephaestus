import { runInNewContext } from "node:vm";
import { describe, expect, it } from "vitest";
import { SUGGEST_SCRIPT, SUGGEST_SCRIPT_PATH } from "../../src/web/suggest.js";

interface FakeEvent {
  type: string;
  key?: string;
  target?: El;
  defaultPrevented: boolean;
  propagationStopped: boolean;
  preventDefault(): void;
  stopPropagation(): void;
}

function event(type: string, extra: { key?: string; target?: El } = {}): FakeEvent {
  return {
    type,
    ...extra,
    defaultPrevented: false,
    propagationStopped: false,
    preventDefault() {
      this.defaultPrevented = true;
    },
    stopPropagation() {
      this.propagationStopped = true;
    },
  };
}

class El {
  id = "";
  className = "";
  hidden = false;
  value = "";
  textContent_ = "";
  parentNode: El | null = null;
  list: { options: { value: string }[] } | null = null;
  children: El[] = [];
  readonly attributes = new Map<string, string>();
  readonly listeners: Record<string, ((event: FakeEvent) => void)[]> = {};
  readonly dispatched: string[] = [];

  constructor(readonly tagName: string) {}

  get textContent(): string {
    return this.textContent_;
  }
  set textContent(text: string) {
    this.textContent_ = text;
    if (text === "") this.children = [];
  }
  setAttribute(name: string, value: string): void {
    this.attributes.set(name, value);
  }
  getAttribute(name: string): string | null {
    return this.attributes.get(name) ?? null;
  }
  removeAttribute(name: string): void {
    this.attributes.delete(name);
  }
  hasAttribute(name: string): boolean {
    return this.attributes.has(name);
  }
  appendChild(child: El): void {
    child.parentNode?.children.splice(child.parentNode.children.indexOf(child), 1);
    child.parentNode = this;
    this.children.push(child);
  }
  insertBefore(child: El, before: El): void {
    child.parentNode = this;
    this.children.splice(this.children.indexOf(before), 0, child);
  }
  closest(tag: string): El | null {
    return this.tagName === tag.toUpperCase() ? this : null;
  }
  addEventListener(type: string, listener: (event: FakeEvent) => void): void {
    (this.listeners[type] ??= []).push(listener);
  }
  dispatchEvent(fired: { type: string }): void {
    this.dispatched.push(fired.type);
  }
  fire(type: string, extra: { key?: string; target?: El } = {}): FakeEvent {
    const fired = event(type, extra);
    for (const listener of this.listeners[type] ?? []) listener(fired);
    return fired;
  }
  /** Types into the input as a browser does: the value changes, then an input event. */
  type(text: string): void {
    this.value = text;
    this.fire("input");
  }
}

function boot(values: string[], withList = true) {
  const field = new El("DIV");
  const input = new El("INPUT");
  input.id = "repo";
  input.setAttribute("list", "repos");
  input.list = withList ? { options: values.map((value) => ({ value })) } : null;
  field.appendChild(input);
  runInNewContext(SUGGEST_SCRIPT, {
    document: {
      querySelectorAll: () => [input],
      createElement: (tag: string) => new El(tag.toUpperCase()),
    },
    Event: class {
      constructor(readonly type: string) {}
    },
  });
  const wrap = field.children[0];
  const box = wrap?.children[1];
  if (withList && (wrap === undefined || box === undefined)) throw new Error("not enhanced");
  const shown = (): string[] =>
    box?.hidden === false ? box.children.map((li) => li.textContent) : [];
  const active = (): string | undefined =>
    box?.children.find((li) => li.hasAttribute("data-active"))?.textContent;
  const checked = (): string[] =>
    (box?.children ?? [])
      .filter((li) => li.getAttribute("aria-selected") === "true")
      .map((li) => li.textContent);
  return { field, input, wrap, box, shown, active, checked };
}

const REPOS = ["octo/app", "octo/lib", "acme/site"];

describe("the suggestion list script", () => {
  it("is served from a script address", () => {
    expect(SUGGEST_SCRIPT_PATH).toBe("/assets/suggest.js");
  });

  it("swaps the browser's datalist popup for a list in a wrapper the input's width", () => {
    const page = boot(REPOS);

    expect(page.wrap?.className).toBe("suggest");
    expect(page.wrap?.children[0]).toBe(page.input);
    expect(page.box?.className).toBe("suggest-list");
    expect(page.box?.getAttribute("role")).toBe("listbox");
    expect(page.box?.hidden).toBe(true);
    expect(page.input.hasAttribute("list")).toBe(false);
    expect(page.input.getAttribute("role")).toBe("combobox");
    expect(page.input.getAttribute("aria-controls")).toBe(page.box?.id);
  });

  it("leaves an input whose datalist is missing alone", () => {
    const page = boot(REPOS, false);

    expect(page.field.children).toEqual([page.input]);
    expect(page.input.hasAttribute("list")).toBe(true);
  });

  it("filters the list as the owner types, ignoring case", () => {
    const page = boot(REPOS);

    page.input.type("OCTO");
    expect(page.shown()).toEqual(["octo/app", "octo/lib"]);
    expect(page.input.getAttribute("aria-expanded")).toBe("true");

    page.input.type("site");
    expect(page.shown()).toEqual(["acme/site"]);

    page.input.type("nothing");
    expect(page.shown()).toEqual([]);
    expect(page.input.getAttribute("aria-expanded")).toBe("false");
  });

  it("opens on a click and checks the value already in the input", () => {
    const page = boot(REPOS);
    page.input.value = "octo/lib";

    page.input.fire("click");

    expect(page.shown()).toEqual(["octo/lib"]);
    expect(page.checked()).toEqual(["octo/lib"]);
  });

  it("moves through the list with the arrow keys and picks with Enter", () => {
    const page = boot(REPOS);

    const down = page.input.fire("keydown", { key: "ArrowDown" });
    expect(down.defaultPrevented).toBe(true);
    expect(page.shown()).toEqual(REPOS);
    expect(page.active()).toBe("octo/app");

    page.input.fire("keydown", { key: "ArrowDown" });
    page.input.fire("keydown", { key: "ArrowDown" });
    page.input.fire("keydown", { key: "ArrowDown" });
    expect(page.active()).toBe("acme/site");
    page.input.fire("keydown", { key: "ArrowUp" });
    expect(page.active()).toBe("octo/lib");
    expect(page.input.getAttribute("aria-activedescendant")).toBe(page.box?.children[1]?.id);

    const enter = page.input.fire("keydown", { key: "Enter" });
    expect(enter.defaultPrevented).toBe(true);
    expect(page.input.value).toBe("octo/lib");
    expect(page.input.dispatched).toEqual(["change"]);
    expect(page.shown()).toEqual([]);
  });

  it("lets Enter submit the form when no suggestion is highlighted", () => {
    const page = boot(REPOS);
    page.input.type("octo");

    const enter = page.input.fire("keydown", { key: "Enter" });

    expect(enter.defaultPrevented).toBe(false);
    expect(page.input.value).toBe("octo");
  });

  it("closes only the list on Escape, so the dialog around it stays open", () => {
    const page = boot(REPOS);
    page.input.type("octo");

    const first = page.input.fire("keydown", { key: "Escape" });
    expect(first.defaultPrevented).toBe(true);
    expect(first.propagationStopped).toBe(true);
    expect(page.shown()).toEqual([]);

    const second = page.input.fire("keydown", { key: "Escape" });
    expect(second.defaultPrevented).toBe(false);
    expect(second.propagationStopped).toBe(false);
  });

  it("highlights the row under the pointer and picks it on a press", () => {
    const page = boot(REPOS);
    page.input.type("");
    const row = page.box?.children[2];
    if (row === undefined) throw new Error("no row");

    page.box?.fire("mouseover", { target: row });
    expect(page.active()).toBe("acme/site");
    const press = page.box?.fire("mousedown", { target: row });

    expect(press?.defaultPrevented).toBe(true);
    expect(page.input.value).toBe("acme/site");
    expect(page.shown()).toEqual([]);
  });

  it("closes when the input loses focus", () => {
    const page = boot(REPOS);
    page.input.type("octo");

    page.input.fire("blur");

    expect(page.shown()).toEqual([]);
  });
});
